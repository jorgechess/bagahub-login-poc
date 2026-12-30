// O Hub e os dois sistemas de pé, cada um sobre o banco de verdade dele, para andar pelas telas como a pessoa. Só o Auth é
// de mentira (servidores.ts). Serve aos testes das telas e a quem quiser abri-las num navegador, sem Docker.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import bcrypt from "bcryptjs";
import type { PGlite } from "@electric-sql/pglite";
import { PORTAS, retornoDoSistema, urlApi, type Sistema } from "../../src/config.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { Navegador, type OpcoesDeVisita, type Visita } from "../../src/prova/navegador.ts";
import { criarHub, type ConfigHub } from "../../src/web/hub.ts";
import { visitanteDaVercel } from "../../src/web/freio.ts";
import { criarSistema, type ConfigSistema } from "../../src/web/sistema.ts";
import { bancoComConvivencia, bancoDoHub } from "../sql/apoio.ts";
import { SupabaseLocal, chaveDaPagina, codigoDaChave, ponte } from "./servidores.ts";

/** A senha com que toda pessoa daqui é cadastrada. */
export const CADASTRO = "velha-senha-1";
const FORA_DO_AR = "http://127.0.0.1:1";

export interface PessoaDaTela {
  id: string;
  nick: string;
}

/** Um servidor de páginas: o que importa aqui é atender um pedido e parar. */
export interface Copia {
  servidor: Pick<Server, "emit">;
  parar: () => void;
}
export type Fabrica = { hub: (cfg: ConfigHub) => Copia | Promise<Copia>; sistema: (cfg: ConfigSistema) => Copia | Promise<Copia> };

/**
 * `copias`: quantas cópias de cada servidor. Atendem uma depois da outra, no mesmo endereço: dois pedidos seguidos da mesma
 * pessoa nunca caem na mesma. `sessao`: "memoria" é cada cópia com a sua, como era antes. `fabrica`: de onde vêm as cópias.
 * `voltaDeVerdade`: o Auth de cada sistema volta no endereço dele, como no ar. Sem ela, no endereço fixo da prova.
 * `borda`: faz o papel da borda da Vercel: troca o cabeçalho do endereço pelo de quem se conectou, que o teste diz em
 * x-teste-endereco. Os outros cabeçalhos passam como vieram. `freio`: liga o freio por endereço nos servidores locais.
 * `portasFixas`: a volta do login no Sistema A atende no endereço cadastrado, como um navegador de verdade precisa. */
export async function subirMundo(op: { nomes?: Record<Sistema, string>; portasFixas?: boolean; copias?: number; sessao?: "memoria"; fabrica?: Fabrica; chavesLongas?: boolean; voltaDeVerdade?: boolean; borda?: boolean; freio?: boolean } = {}) {
  const fim = op.chavesLongas ? "-de-mentira-longa" : "";
  const fabrica = op.fabrica ?? { hub: criarHub, sistema: criarSistema };
  const chaveDaSessao = op.sessao === "memoria" ? undefined : randomBytes(32);
  const copias: Record<"hub" | Sistema, { todas: Copia[]; nova: () => Copia | Promise<Copia> }> = {} as never;
  /** Abre o endereço antes de as cópias existirem: elas precisam saber qual é. */
  async function abrirFrente(papel: "hub" | Sistema): Promise<string> {
    let vez = 0;
    let doHub = 0;
    return escutar(createServer((req, res) => {
      const { todas } = copias[papel];
      if (op.borda) req.headers["x-vercel-forwarded-for"] = String(req.headers["x-teste-endereco"] ?? "198.51.100.1");
      // Os pedidos do Hub ao sistema têm a conta deles: não podem acertar, por acaso, o passo de quem navega.
      const n = req.url?.startsWith("/api/hub/") ? doHub++ : vez++;
      todas[n % todas.length]!.servidor.emit("request", req, res);
    }));
  }
  async function subirCopias(papel: "hub" | Sistema, nova: () => Copia | Promise<Copia>): Promise<void> {
    copias[papel] = { todas: [], nova };
    for (let i = 0; i < (op.copias ?? 1); i++) copias[papel].todas.push(await nova());
  }
  const nomes = op.nomes ?? { a: "Sistema A", b: "Sistema B" };
  const servidores: Server[] = [];
  const escutar = async (s: Server, porta = 0) => {
    servidores.push(s);
    await new Promise<void>((ok) => s.listen(porta, "127.0.0.1", () => ok()));
    return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  };
  const [h, a, b] = await Promise.all([bancoDoHub(), bancoComConvivencia(), bancoComConvivencia()]);
  const H = new SupabaseLocal(h, `sb_s${fim}`);
  const S: Record<Sistema, SupabaseLocal> = { a: new SupabaseLocal(a, `sb_s${fim}`), b: new SupabaseLocal(b, `sb_s${fim}`) };
  H.api = await escutar(ponte((u, i) => H.buscar(u, i)));
  for (const s of ["a", "b"] as const) S[s].api = await escutar(ponte((u, i) => S[s].buscar(u, i)), op.portasFixas ? PORTAS[s].api : 0);

  const web = { hub: "", a: "", b: "" };
  const visitante = op.freio ? visitanteDaVercel : undefined;
  const cfgHub = { api: H.api, web: "", anon: "sb_p", servico: `sb_s${fim}`, hubParaSistema: { a: `do-hub-a${fim}`, b: `do-hub-b${fim}` }, webDoSistema: { a: "", b: "" }, voltaDoSistema: {} as Partial<Record<Sistema, string>>, modoTeste: true, chaveDaSessao, visitante };
  for (const s of ["a", "b"] as const) {
    const cliente = (await h.query<{ c: string }>("insert into sistemas (id, nome, client_id, chave_hash) values ($1, $2, gen_random_uuid(), $3) returning client_id c", [s, nomes[s], hashDaChave(`chave-${s}${fim}`)])).rows[0]!.c;
    const volta = op.voltaDeVerdade ? `${S[s].api}/auth/v1/callback` : retornoDoSistema(s);
    if (op.voltaDeVerdade) cfgHub.voltaDoSistema[s] = volta;
    S[s].hub = { auth: H, cliente, volta };
    web[s] = cfgHub.webDoSistema[s] = await abrirFrente(s);
    const cfg = { sistema: s, nome: nomes[s], api: S[s].api, web: web[s], anon: "sb_p", servico: `sb_s${fim}`, hubApi: H.api, hubAnon: "sb_p", chaveSistema: `chave-${s}${fim}`, segredoDoHub: `do-hub-${s}${fim}`, modoTeste: true, vigiaS: 3600, chaveDaSessao, visitante };
    await subirCopias(s, () => fabrica.sistema(cfg));
  }
  web.hub = cfgHub.web = H.web = await abrirFrente("hub");
  await subirCopias("hub", () => fabrica.hub(cfgHub));

  const um = async <T>(db: PGlite, sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;

  /** Segue os redirecionamentos. O endereço de volta cadastrado no Hub é o fixo da prova: aqui ele vira o da ponte. */
  async function ir(nav: Navegador, endereco: string, o: OpcoesDeVisita = {}): Promise<Visita> {
    const volta = (d: string) => (["a", "b"] as const).find((s) => d.startsWith(retornoDoSistema(s)));
    let v = await nav.ir(endereco, { ...o, pararEm: (d) => volta(d) !== undefined || o.pararEm?.(d) === true });
    while (v.destino && volta(v.destino)) v = await nav.ir(v.destino.replace(urlApi(volta(v.destino)!), S[volta(v.destino)!].api), { pararEm: (d) => volta(d) !== undefined || o.pararEm?.(d) === true });
    return v;
  }
  const aviso = (s: Sistema, id: string) => new Navegador().ir(`${web[s]}/api/hub/aviso`, { metodo: "POST", json: { hub_sub: id }, cabecalhos: { authorization: `Bearer do-hub-${s}${fim}` } });
  /**
   * Alguém cadastrado, com a senha do cadastro. `conta`: "de sempre" (já usava o sistema com um login de lá), "nova" (o Hub
   * mandou criar) ou nenhuma. `aberta`: o sistema já abriu a entrada pelo Hub para ela. `criouSenha`: não tem troca pendente.
   */
  async function pessoa(nick: string, o: { conta?: Partial<Record<Sistema, "de sempre" | "nova">>; aberta?: boolean; criouSenha?: boolean } = {}): Promise<PessoaDaTela> {
    const hash = bcrypt.hashSync(CADASTRO, 4);
    const email = `${nick.toLowerCase()}@contas.interno.test`;
    const id = await um<string>(h, "insert into auth.users (email, encrypted_password) values ($1, $2) returning id", [email, hash]);
    await h.query("insert into pessoas (id, nick, trocar_senha) values ($1, $2, $3)", [id, nick, o.criouSenha !== true]);
    for (const s of ["a", "b"] as const) {
      const tipo = o.conta?.[s];
      if (!tipo) continue;
      let conta: string | null = null;
      if (tipo === "de sempre") {
        conta = await um<string>(S[s].db, "insert into auth.users (email, email_confirmed_at, encrypted_password) values ($1, now(), $2) returning id", [email, hash]);
        await S[s].db.query("insert into perfis (id, nick) values ($1, $2)", [conta, nick]);
        await S[s].db.query("insert into registros (dono, texto) values ($1, $2)", [conta, `registro de ${nick}`]);
      }
      await h.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, $2, $3, $4, $1)", [id, s, conta, conta ? "confirmada" : "a_criar"]);
      await h.query("insert into auditoria (quem, o_que, alvo) values ($1, 'ligacao', $2)", [id, JSON.stringify({ pessoa: id, sistema: s, aCriar: conta === null })]);
      await h.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, $2, 'jogador', $1)", [id, s]);
      const r = await aviso(s, id);
      if (r.status !== 200) throw new Error(`o sistema ${s} não soube de ${nick} (${r.status})`);
      if (conta && o.aberta !== false && (await um<string>(S[s].db, "select public.liberar_para_o_hub($1)", [conta])) !== "liberado") throw new Error(`${nick} não foi liberada em ${s}`);
    }
    return { id, nick };
  }

  /** Alguém da equipe, com senha própria, o celular ligado pelas páginas e o papel dado como o painel do banco daria. */
  async function daEquipe(nick: string, papel: "equipe" | "dono" = "equipe"): Promise<{ p: PessoaDaTela; nav: Navegador; codigo: string }> {
    const p = await pessoa(nick, { criouSenha: true });
    const nav = new Navegador();
    await ir(nav, `${web.hub}/login`, { metodo: "POST", formulario: { nick, senha: CADASTRO, next: "/" } });
    const codigo = codigoDaChave(chaveDaPagina((await ir(nav, `${web.hub}/conta/duas-etapas/ligar`, { metodo: "POST", formulario: {} })).texto));
    await ir(nav, `${web.hub}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { codigo } });
    if (papel === "dono") await h.query("select public.nomear_dono_pelo_painel($1)", [p.id]);
    else await h.query("select public.autorizar_fator($1, null), public.por_papel($1, 'equipe')", [p.id]);
    return { p, nav, codigo };
  }
  /** Uma conta que só existe no sistema, com o login de sempre: ninguém do Hub está ligado a ela. */
  async function contaDeSempre(s: Sistema, nick: string): Promise<string> {
    const conta = await um<string>(S[s].db, "insert into auth.users (email, email_confirmed_at, encrypted_password) values ($1, now(), $2) returning id", [`${nick.toLowerCase()}@contas.interno.test`, bcrypt.hashSync(CADASTRO, 4)]);
    await S[s].db.query("insert into perfis (id, nick) values ($1, $2)", [conta, nick]);
    await S[s].db.query("insert into registros (dono, texto) values ($1, $2)", [conta, `registro de ${nick}`]);
    return conta;
  }

  return {
    daEquipe,
    contaDeSempre,
    H,
    S,
    web,
    um,
    ir,
    pessoa,
    /** Uma cópia para e outra nasce no lugar dela, sem nada na memória. */
    async reiniciar(papel: "hub" | Sistema, qual: number): Promise<void> {
      copias[papel].todas[qual]!.parar();
      copias[papel].todas[qual] = await copias[papel].nova();
    },
    /** Tira ou devolve o caminho do Hub até um sistema. */
    caminho: (s: Sistema, deUmSo: "aberto" | "cortado") => void (cfgHub.webDoSistema[s] = deUmSo === "aberto" ? web[s] : FORA_DO_AR),
    reserva: (s: Sistema, ligado: boolean) => S[s].db.query("update hub_reserva set ligado = $1, expira_em = now() + interval '1 hour'", [ligado]),
    /** A equipe pôs uma provisória: a senha passa a ser `senha`, e a mudança fica no histórico. */
    async provisoria(p: PessoaDaTela, senha: string): Promise<void> {
      await h.query("select public.gravar_senha($1, $2, false, null)", [p.id, bcrypt.hashSync(senha, 4)]);
      await h.query("insert into auditoria (quem, o_que, alvo) values ($1, 'troca_exigida', $2)", [p.id, JSON.stringify({ pessoa: p.id, provisoria: true })]);
    },
    entrar: (nav: Navegador, nick: string, senha: string, next = "/") => ir(nav, `${web.hub}/login`, { metodo: "POST", formulario: { nick, senha, next } }),
    trocar: (nav: Navegador, corpo: Record<string, string>, next = "/") => ir(nav, `${web.hub}/trocar-senha`, { metodo: "POST", formulario: { next, ...corpo } }),
    async limpar(): Promise<void> {
      for (const p of [H, S.a, S.b]) {
        p.tropeco = null;
        p.maximoDeLinhas = 1000;
        p.noAr = true;
      }
      for (const s of ["a", "b"] as const) {
        cfgHub.webDoSistema[s] = web[s];
        await h.query("update sistemas set nome = $2, ativo = true where id = $1", [s, nomes[s]]);
        await S[s].db.exec("delete from auth.users; delete from auth.sessions; delete from hub_sessao; delete from paginas_sessoes; delete from paginas_vezes; delete from paginas_freio; update hub_reserva set ligado = false, encerrada_em = null; delete from pools_daqui; delete from nicks_com_permissao");
      }
      await h.exec("delete from paginas_sessoes; delete from paginas_freio; delete from auditoria; delete from enderecos_autorizados; delete from fila_avisos; delete from acessos; delete from contas_ligadas; delete from pessoas; delete from nicks_usados; delete from origem_do_cadastro; delete from pools_nos_sistemas; delete from pools; delete from auth.oauth_authorizations; delete from auth.oauth_consents; delete from auth.users; delete from auth.sessions");
    },
    fechar(): void {
      for (const { todas } of Object.values(copias)) for (const c of todas) c.parar();
      for (const s of servidores) {
        s.close();
        s.closeAllConnections();
      }
    },
  };
}
export type MundoDasTelas = Awaited<ReturnType<typeof subirMundo>>;
