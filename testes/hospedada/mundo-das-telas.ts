// O Hub e os dois sistemas de pé, cada um sobre o banco de verdade dele, para andar pelas telas como a pessoa. Só o Auth é
// de mentira (servidores.ts). Serve aos testes das telas e a quem quiser abri-las num navegador, sem Docker.
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import type { PGlite } from "@electric-sql/pglite";
import { PORTAS, retornoDoSistema, urlApi, type Sistema } from "../../src/config.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { Navegador, type OpcoesDeVisita, type Visita } from "../../src/prova/navegador.ts";
import { criarHub } from "../../src/web/hub.ts";
import { criarSistema } from "../../src/web/sistema.ts";
import { bancoComConvivencia, bancoDoHub } from "../sql/apoio.ts";
import { SupabaseLocal, chaveDaPagina, codigoDaChave, ponte } from "./servidores.ts";

/** A senha com que toda pessoa daqui é cadastrada. */
export const CADASTRO = "velha-senha-1";
const FORA_DO_AR = "http://127.0.0.1:1";

export interface PessoaDaTela {
  id: string;
  nick: string;
}

/** `portasFixas`: a volta do login no Sistema A atende no endereço cadastrado, como um navegador de verdade precisa. */
export async function subirMundo(op: { nomes?: Record<Sistema, string>; portasFixas?: boolean } = {}) {
  const nomes = op.nomes ?? { a: "Sistema A", b: "Sistema B" };
  const servidores: Server[] = [];
  const parar: (() => void)[] = [];
  const escutar = async (s: Server, porta = 0) => {
    servidores.push(s);
    await new Promise<void>((ok) => s.listen(porta, "127.0.0.1", () => ok()));
    return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  };
  const [h, a, b] = await Promise.all([bancoDoHub(), bancoComConvivencia(), bancoComConvivencia()]);
  const H = new SupabaseLocal(h);
  const S: Record<Sistema, SupabaseLocal> = { a: new SupabaseLocal(a), b: new SupabaseLocal(b) };
  H.api = await escutar(ponte((u, i) => H.buscar(u, i)));
  for (const s of ["a", "b"] as const) S[s].api = await escutar(ponte((u, i) => S[s].buscar(u, i)), op.portasFixas ? PORTAS[s].api : 0);

  const web = { hub: "", a: "", b: "" };
  const cfgHub = { api: H.api, web: "", anon: "sb_p", servico: "sb_s", hubParaSistema: { a: "do-hub-a", b: "do-hub-b" }, webDoSistema: { a: "", b: "" }, modoTeste: true };
  for (const s of ["a", "b"] as const) {
    const cliente = (await h.query<{ c: string }>("insert into sistemas (id, nome, client_id, chave_hash) values ($1, $2, gen_random_uuid(), $3) returning client_id c", [s, nomes[s], hashDaChave(`chave-${s}`)])).rows[0]!.c;
    S[s].hub = { auth: H, cliente, volta: retornoDoSistema(s) };
    const cfg = { sistema: s, nome: nomes[s], api: S[s].api, web: "", anon: "sb_p", servico: "sb_s", hubApi: H.api, hubAnon: "sb_p", chaveSistema: `chave-${s}`, segredoDoHub: `do-hub-${s}`, modoTeste: true, vigiaS: 3600 };
    const app = criarSistema(cfg);
    parar.push(app.parar);
    web[s] = cfg.web = cfgHub.webDoSistema[s] = await escutar(app.servidor);
  }
  const hub = criarHub(cfgHub);
  parar.push(hub.parar);
  web.hub = cfgHub.web = H.web = await escutar(hub.servidor);

  const um = async <T>(db: PGlite, sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;

  /** Segue os redirecionamentos. O endereço de volta cadastrado no Hub é o fixo da prova: aqui ele vira o da ponte. */
  async function ir(nav: Navegador, endereco: string, o: OpcoesDeVisita = {}): Promise<Visita> {
    const volta = (d: string) => (["a", "b"] as const).find((s) => d.startsWith(retornoDoSistema(s)));
    let v = await nav.ir(endereco, { ...o, pararEm: (d) => volta(d) !== undefined || o.pararEm?.(d) === true });
    while (v.destino && volta(v.destino)) v = await nav.ir(v.destino.replace(urlApi(volta(v.destino)!), S[volta(v.destino)!].api), { pararEm: (d) => volta(d) !== undefined || o.pararEm?.(d) === true });
    return v;
  }
  const aviso = (s: Sistema, id: string) => new Navegador().ir(`${web[s]}/api/hub/aviso`, { metodo: "POST", json: { hub_sub: id }, cabecalhos: { authorization: `Bearer do-hub-${s}` } });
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
        await S[s].db.exec("delete from auth.users; delete from auth.sessions; delete from hub_sessao; update hub_reserva set ligado = false, encerrada_em = null");
      }
      await h.exec("delete from auditoria; delete from enderecos_autorizados; delete from fila_avisos; delete from acessos; delete from contas_ligadas; delete from pessoas; delete from auth.oauth_authorizations; delete from auth.oauth_consents; delete from auth.users; delete from auth.sessions");
    },
    fechar(): void {
      for (const p of parar) p();
      for (const s of servidores) {
        s.close();
        s.closeAllConnections();
      }
    },
  };
}
export type MundoDasTelas = Awaited<ReturnType<typeof subirMundo>>;
