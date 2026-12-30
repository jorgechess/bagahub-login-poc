// A pool e o nick, do botão do dono até a conta em cada sistema: o servidor do Hub, os dos dois sistemas e o vigia, de verdade, cada
// um sobre o banco de verdade dele. Só o Auth é de mentira (servidores.ts). Duas cópias de cada servidor.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sistema } from "../../src/config.ts";
import { Navegador, type Visita } from "../../src/prova/navegador.ts";
import { criarVigiaDoHub } from "../../src/vigia/hub.ts";
import { criarVigiaDoSistema } from "../../src/vigia/sistema.ts";
import { CADASTRO, subirMundo, type MundoDasTelas, type PessoaDaTela } from "./mundo-das-telas.ts";

const NOVA = "barco-verde-22";
const D = "/equipe-e-donos";
const solta = (t: string) => t.replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n)));
const lido = (v: Visita) => solta((/<main>([\s\S]*)<\/main>/.exec(v.texto)?.[1] ?? "").replace(/<\/(p|dd|dt|h1|h2|h3|li|a|span|strong|button|label)>/g, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").replace(/ ([.,?:])/g, "$1").trim();
const titulo = (v: Visita) => solta(/<h1[^>]*>([^<]*)<\/h1>/.exec(v.texto)?.[1] ?? "");
/** O que o formulário da página enviaria, sem ninguém mexer. */
function campos(v: Visita): Record<string, string> {
  const saida: Record<string, string> = {};
  for (const [i] of v.texto.matchAll(/<input [^>]*>/g)) {
    const de = (a: string) => solta(new RegExp(` ${a}="([^"]*)"`).exec(i)?.[1] ?? "");
    if (["checkbox", "radio"].includes(de("type")) && !/ checked/.test(i)) continue;
    if (de("name")) saida[de("name")] = de("value");
  }
  return saida;
}
/** O valor da opção com este texto. */
const opcaoDe = (v: Visita, texto: string) => new RegExp(`value="([^"]*)"[^>]*>${texto}</label>`).exec(v.texto)?.[1];

describe("a pool e o nick, em duas cópias", { timeout: 60_000 }, () => {
  let m: MundoDasTelas;
  let registros: string[] = [];
  let dono: { p: PessoaDaTela; nav: Navegador };
  /** As pools de cada sistema, pelo nome. */
  let la: Record<Sistema, Record<string, string>>;
  beforeAll(async () => {
    m = await subirMundo({ copias: 2 });
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => void registros.push(x.join(" ")));
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    m.fechar();
  });
  beforeEach(async () => {
    registros = [];
    await m.limpar();
    dono = await m.daEquipe("dono_teste", "dono");
    await sql("select public.definir_origem_do_cadastro('a')");
    la = { a: {}, b: {} };
    for (const s of ["a", "b"] as const) for (const nome of ["Norte", "Sul"]) la[s][nome] = await m.um<string>(m.S[s].db, "insert into pools_daqui (nome) values ($1) returning id", [`${nome} de lá`]);
  });

  const sql = <T,>(q: string, p: unknown[] = []) => m.um<T>(m.H.db, q, p);
  const abrir = (caminho: string, nav = dono.nav) => m.ir(nav, `${m.web.hub}${caminho}`);
  const enviar = (caminho: string, formulario: Record<string, string>, nav = dono.nav) => m.ir(nav, `${m.web.hub}${caminho}`, { metodo: "POST", formulario });
  const seguir = (v: Visita, caminho: string, mudar: Record<string, string> = {}) => enviar(caminho, { ...campos(v), ...mudar });
  const contaEm = (s: Sistema, p: PessoaDaTela) => sql<string>("select conta_ref from contas_ligadas where pessoa_id = $1 and sistema_id = $2", [p.id, s]);
  const perfil = async (s: Sistema, p: PessoaDaTela) => (await m.S[s].db.query<{ nick: string; pool: string | null }>("select nick, (select nome from pools_daqui o where o.id = pool_id) pool from perfis where id = $1", [await contaEm(s, p)])).rows[0];
  const noHub = async (p: PessoaDaTela) => (await m.H.db.query<{ nick: string; pool: string | null; pm: boolean; nm: boolean }>("select p.nick, o.nome pool, pool_manda_desde is not null pm, nick_manda_desde is not null nm from pessoas p left join pools o on o.id = p.pool_id where p.id = $1", [p.id])).rows[0]!;
  const ate = async (o: () => Promise<unknown>, valor: unknown) => {
    for (let i = 0; i < 80; i++) {
      if (JSON.stringify(await o()) === JSON.stringify(valor)) break;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    expect(await o()).toEqual(valor);
  };
  const vigiaDoHub = () => criarVigiaDoHub({ api: m.H.api, servico: "sb_s", hubParaSistema: { a: "do-hub-a", b: "do-hub-b" }, webDoSistema: { a: m.web.a, b: m.web.b } });
  const vigiaDoSistema = (s: Sistema) => criarVigiaDoSistema({ sistema: s, api: m.S[s].api, servico: "sb_s", hubApi: m.H.api, hubAnon: "sb_p", chaveSistema: `chave-${s}` });
  /** A pessoa cria a senha e entra nos sistemas pelo Hub: vira. */
  async function vira(p: PessoaDaTela, ...onde: Sistema[]): Promise<Navegador> {
    const nav = new Navegador();
    await m.entrar(nav, p.nick, CADASTRO);
    await m.trocar(nav, { senha: NOVA, repetir: NOVA });
    for (const s of onde) {
      await m.ir(nav, `${m.web[s]}/entrar`);
      expect(await m.um(m.S[s].db, "select public.situacao_da_conta($1)", [await contaEm(s, p)])).toBe("virou");
    }
    return nav;
  }
  /** Viram sem origem definida: ninguém entra na lista da cópia. O Hub do teste também tem um vigia, a cada 30 segundos, e ele copiaria. */
  async function virarAntesDaOrigem(...quem: PessoaDaTela[]): Promise<void> {
    await sql("select public.definir_origem_do_cadastro(null)");
    for (const p of quem) await vira(p, "a");
    await sql("select public.definir_origem_do_cadastro('a')");
  }
  const quemJoga = async (nick: string, conta: Partial<Record<Sistema, "de sempre" | "nova">> = { a: "de sempre", b: "de sempre" }) => {
    const p = await m.pessoa(nick, { conta });
    if (conta.a === "de sempre") await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [await contaEm("a", p), la.a.Norte]);
    return p;
  };
  /** Cria uma pool no Hub e diz qual é nos sistemas, pelas telas. */
  async function poolNoHub(nome: string, pares: Partial<Record<Sistema, string>>): Promise<string> {
    const v = await enviar(`${D}/pools`, { nome });
    expect(titulo(v)).toBe(nome);
    const id = new URL(v.url).searchParams.get("id")!;
    for (const [s, deLa] of Object.entries(pares)) {
      const qual = await abrir(`${D}/pool/par?id=${id}&sistema=${s}`);
      const certa = await seguir(qual, `${D}/pool/par`, { ref: opcaoDe(qual, deLa)! });
      expect([titulo(certa), lido(certa).includes(`${nome}, daqui, é ${deLa}`)]).toEqual(["É esta?", true]);
      expect(lido(await seguir(certa, `${D}/pool/par`))).toContain(`É a pool ${deLa}`);
    }
    return id;
  }
  const mudarPool = async (p: PessoaDaTela, nome: string) => {
    const v = await abrir(`${D}/cadastro/pool?id=${p.id}`);
    return seguir(await seguir(v, `${D}/cadastro/pool`, { pool: opcaoDe(v, nome)! }), `${D}/cadastro/pool`);
  };
  const trocarNick = async (p: PessoaDaTela, nick: string) => seguir(await abrir(`${D}/cadastro/nick?id=${p.id}`), `${D}/cadastro/nick`, { nick });

  it("só um dono, com o código do celular, e nunca em si: nenhuma tela nem envio passa por outra pessoa", async () => {
    const ana = await quemJoga("ana_teste");
    await vira(ana, "a");
    const pool = await poolNoHub("Azul", { a: "Norte de lá" });
    const equipe = await m.daEquipe("time_teste");
    const semCodigo = new Navegador();
    await m.entrar(semCodigo, "dono_teste", CADASTRO);
    const jogador = new Navegador();
    await m.entrar(jogador, "ana_teste", NOVA);
    const foto = () => sql<string>("select md5(concat((select string_agg(concat(id, nick, pool_id, cadastro_versao), ',' order by id) from pessoas), (select string_agg(o::text, ',' order by id) from pools o), (select string_agg(x::text, ',' order by pool_id, sistema_id) from pools_nos_sistemas x)))");
    const antes = await foto();
    const paginas = [`${D}/pools`, `${D}/pool?id=${pool}`, `${D}/pool/par?id=${pool}&sistema=a`, `${D}/trazer`, ...["", "/pool", "/nick"].map((x) => `${D}/cadastro${x}?id=${ana.id}`)];
    const envios: [string, Record<string, string>][] = [
      [`${D}/pools`, { nome: "Rosa" }], [`${D}/pool`, { id: pool, nome: "Rosa" }], [`${D}/pool/par`, { id: pool, sistema: "a", ref: "", vista: la.a.Norte!, certo: "sim" }], [`${D}/trazer`, { [`t_${ana.id}`]: "sim" }],
      [`${D}/cadastro/pool`, { id: ana.id, pool, versao: "0", certo: "sim" }], [`${D}/cadastro/nick`, { id: ana.id, nick: "ana_nova", versao: "0" }], [`${D}/cadastro/de-novo`, { id: ana.id }],
    ];
    for (const caminho of paginas) {
      expect(new URL((await abrir(caminho, new Navegador())).url).pathname, caminho).toBe("/login");
      expect([titulo(await abrir(caminho, jogador)), titulo(await abrir(caminho, semCodigo)), titulo(await abrir(caminho, equipe.nav))], caminho).toEqual(["Esta área é da equipe", "Código do celular", "Só um dono abre isto"]);
    }
    for (const [caminho, f] of envios) {
      expect(new URL((await enviar(caminho, f, new Navegador())).url).pathname, caminho).toBe("/login");
      for (const nav of [jogador, semCodigo, equipe.nav]) expect((await enviar(caminho, f, nav)).status, caminho).toBe(403);
    }
    for (const x of ["/pool", "/nick"]) expect(titulo(await abrir(`${D}/cadastro${x}?id=${dono.p.id}`))).toBe("Este é você");
    for (const [caminho, f] of envios.slice(4)) expect((await enviar(caminho, { ...f, id: dono.p.id.toUpperCase() })).status, caminho).toBe(409);
    expect(await foto()).toBe(antes);
    // A equipe nem vê a porta; o dono vê. Na própria página, a porta é só para ver.
    expect((await abrir(`/jogador?id=${ana.id}`, equipe.nav)).texto).not.toContain("Pool e nick");
    expect((await abrir(`/jogador?id=${dono.p.id}`)).texto).toContain("Ver a minha pool e o meu nick");
    expect((await abrir(`/jogador?id=${ana.id}`)).texto).toContain(`${D}/cadastro?id=${ana.id}`);
    for (const caminho of paginas) expect((await abrir(caminho)).status, caminho).toBe(200);
  });

  it("o dono único vê os próprios, com o motivo de uma recusa, e sem botão nenhum; com outro dono, a página manda pedir a ele", async () => {
    await poolNoHub("Azul", { a: "Norte de lá" });
    const id = dono.p.id;
    const conta = await m.contaDeSempre("a", "dono_teste");
    await m.H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','jogador',$1)", [id]);
    await m.H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por, ligado_em) values ($1,'a',$2,'confirmada',$1,now())", [id, conta]);
    await m.H.db.query("update pessoas set pool_id = (select id from pools), pool_manda_desde = now() where id = $1", [id]);
    expect(await sql("select public.dizer_cadastro('a','chave-a',$1,(select cadastro_versao from pessoas where id = $1),'sem_perfil')", [id])).toBe(true);
    const v = await abrir(`${D}/cadastro?id=${id.toUpperCase()}`);
    expect([v.status, titulo(v)]).toEqual([200, "dono_teste"]);
    for (const t of ["hoje não há outro dono para mudar", "siga o roteiro 8, em roteiros/equipe.md", "Azul", "O Sistema A não achou o perfil dele lá, e nada foi gravado."]) expect(lido(v)).toContain(t);
    const miolo = /<main>([\s\S]*)<\/main>/.exec(v.texto)![1]!;
    expect(miolo).not.toMatch(/<form|<button|\/cadastro\/(pool|nick)/);
    expect((await enviar(`${D}/cadastro/de-novo`, { id })).status).toBe(409);
    await m.daEquipe("dono_dois", "dono");
    expect(lido(await abrir(`${D}/cadastro?id=${id}`))).toContain("peça a outro dono.");
  });

  it("uma conta que o sistema não consegue ler não segura a cópia das outras", async () => {
    await poolNoHub("Azul", { a: "Norte de lá" });
    const [ana, bia] = [await quemJoga("ana_teste"), await quemJoga("bia_teste")];
    const ruim = await contaEm("a", ana);
    m.S.a.tropeco = (c, corpo) => (c.endsWith("/rpc/cadastro_da_conta") && corpo.p_user === ruim ? new Response("{}", { status: 500 }) : null);
    for (const p of [ana, bia]) await vira(p, "a");
    await vigiaDoHub().vigiar();
    await ate(async () => (await noHub(bia)).pm, true);
    expect([await noHub(ana), await noHub(bia)]).toMatchObject([{ pm: false, nm: false }, { pool: "Azul", pm: true, nm: true }]);
    m.S.a.tropeco = null;
    await vigiaDoHub().vigiar(); // a que falhou continuou na lista
    await ate(async () => (await noHub(ana)).pm, true);
    expect(await noHub(ana)).toMatchObject({ pool: "Azul", pm: true, nm: true });
  });

  it("enquanto ninguém decidiu, nada muda em sistema nenhum: nem na virada, nem com avisos, nem com o vigia", async () => {
    await sql("select public.definir_origem_do_cadastro(null)"); // sem origem, também não há cópia
    const ana = await quemJoga("ana_teste");
    await m.S.b.db.query("update perfis set nick = 'ana_do_b' where id = $1", [await contaEm("b", ana)]);
    await vira(ana, "a", "b");
    await vigiaDoHub().vigiar();
    for (const s of ["a", "b"] as const) expect(await vigiaDoSistema(s).sincronizar(ana.id, "aviso")).toEqual({ hubRespondeu: true, resultado: "gravado" });
    expect([await perfil("a", ana), await perfil("b", ana)]).toEqual([{ nick: "ana_teste", pool: "Norte de lá" }, { nick: "ana_do_b", pool: null }]);
    expect(await noHub(ana)).toEqual({ nick: "ana_teste", pool: null, pm: false, nm: false });
    expect(lido(await abrir(`${D}/cadastro?id=${ana.id}`))).toContain("ainda não manda na pool dele: vale a de cada sistema.");
  });

  it("quem vira: o vigia traz a pool do sistema-origem e o nick igual, uma vez, e leva aos outros", async () => {
    await poolNoHub("Azul", { a: "Norte de lá", b: "Sul de lá" });
    const ana = await quemJoga("ana_teste");
    await vira(ana, "b");
    await vigiaDoHub().vigiar();
    expect(await noHub(ana)).toMatchObject({ pm: false, nm: false }); // virou só no B: espera a origem
    await vira2(ana);
    await vigiaDoHub().vigiar();
    expect(await noHub(ana)).toEqual({ nick: "ana_teste", pool: "Azul", pm: true, nm: true });
    await ate(() => perfil("b", ana), { nick: "ana_teste", pool: "Sul de lá" });
    expect(await perfil("a", ana)).toEqual({ nick: "ana_teste", pool: "Norte de lá" });
    expect(lido(await abrir(`/jogador?id=${ana.id}`))).toMatch(/O \S.* trouxe a pool Azul e o nick do (Sistema )?A/);
    // Alguém mexeu lá depois: a cópia não se repete.
    await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [await contaEm("a", ana), la.a.Sul]);
    await vigiaDoHub().vigiar();
    expect((await noHub(ana)).pool).toBe("Azul");
  });
  /** Entra no A quem já criou a senha. */
  async function vira2(p: PessoaDaTela): Promise<void> {
    const nav = new Navegador();
    await m.entrar(nav, p.nick, NOVA);
    await m.ir(nav, `${m.web.a}/entrar`);
  }

  it("mudar a pool: de X para Y, com os sistemas que mudam; chega aos dois, e a página diz que chegou", async () => {
    await poolNoHub("Azul", { a: "Norte de lá", b: "Norte de lá" });
    await poolNoHub("Verde", { a: "Sul de lá", b: "Sul de lá" });
    const ana = await quemJoga("ana_teste");
    const bia = await quemJoga("bia_teste");
    await vira(ana, "a", "b");
    await vira(bia, "a");
    await vigiaDoHub().vigiar();
    const v = await abrir(`${D}/cadastro/pool?id=${ana.id}`);
    const certa = await seguir(v, `${D}/cadastro/pool`, { pool: opcaoDe(v, "Verde")! });
    expect(lido(certa)).toMatch(/^Mudar a pool\? ana_teste, de Azul para Verde\. Onde muda No Sistema A e no Sistema B, em instantes\./);
    expect((await noHub(ana)).pool).toBe("Azul"); // perguntar não muda
    expect(titulo(await seguir(certa, `${D}/cadastro/pool`))).toBe("ana_teste");
    for (const s of ["a", "b"] as const) await ate(async () => (await perfil(s, ana))?.pool, "Sul de lá");
    expect((await perfil("a", bia))?.pool).toBe("Norte de lá");
    await ate(async () => (lido(await abrir(`${D}/cadastro?id=${ana.id}`)).match(/Igual ao daqui\./g) ?? []).length, 2);
    // O mesmo envio de novo, e um com a página velha.
    expect(titulo(await seguir(certa, `${D}/cadastro/pool`))).toBe("ana_teste");
    expect(await sql("select count(*)::int from auditoria where o_que = 'pool'")).toBe(1);
    const velha = await abrir(`${D}/cadastro/pool?id=${ana.id}`);
    await mudarPool(ana, "Azul");
    expect(titulo(await enviar(`${D}/cadastro/pool`, { ...campos(velha), pool: "nenhuma", certo: "sim" }))).toBe("Algo mudou enquanto você olhava");
    expect((await noHub(ana)).pool).toBe("Azul");
    // Sem pool, escolhido.
    await mudarPool(ana, "Sem pool");
    await ate(async () => (await perfil("a", ana))?.pool, null);
  });

  it("trocar o nick: entra no Hub com o novo, o velho para, e os sistemas seguem; a reserva deles também", async () => {
    const ana = await quemJoga("ana_teste");
    await vira(ana, "a", "b");
    await vigiaDoHub().vigiar();
    expect(titulo(await trocarNick(ana, "ana_nova"))).toBe("ana_nova");
    for (const s of ["a", "b"] as const) await ate(async () => (await perfil(s, ana))?.nick, "ana_nova");
    expect((await m.entrar(new Navegador(), "ana_teste", NOVA)).status).toBe(401);
    expect((await m.entrar(new Navegador(), "ANA_nova", NOVA)).status).toBe(200);
    await m.reserva("a", true);
    const naReserva = await m.ir(new Navegador(), `${m.web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "ana_nova", senha: NOVA } });
    expect(naReserva.texto).toContain("registro de ana_teste");
    // O velho não serve para mais ninguém: nem trocando, nem cadastrando.
    const bia = await quemJoga("bia_teste");
    expect(lido(await trocarNick(bia, "Ana_Teste"))).toContain("Esse nick é, ou já foi, de outra pessoa.");
    const cadastro = await abrir("/jogadores/cadastrar");
    expect(lido(await seguir(cadastro, "/jogadores/cadastrar", { nick: "ana_teste", entra_a: "" }))).toContain("Esse nick já foi de outra pessoa");
  });

  it("antes de trocar o nick, pergunta a cada sistema: um que recusa, ou não responde, segura a troca inteira", async () => {
    const ana = await quemJoga("ana_teste");
    await vira(ana, "a", "b");
    await vigiaDoHub().vigiar();
    const antes = await noHub(ana);
    await m.contaDeSempre("b", "nick_do_b");
    await m.S.a.db.exec("insert into nicks_com_permissao values ('chefe_do_a')");
    expect(lido(await trocarNick(ana, "Nick_do_B"))).toContain("O Sistema B recusou: outra conta de lá já tem esse nick.");
    expect(lido(await trocarNick(ana, "chefe_do_a"))).toContain("O Sistema A recusou: lá, esse nick dá uma permissão que ele não tinha.");
    m.caminho("b", "cortado");
    expect(lido(await trocarNick(ana, "ana_nova"))).toContain("O Sistema B não respondeu, e sem ele não dá para trocar.");
    m.caminho("b", "aberto");
    for (const n of ["ab", "com espaço"]) expect((await trocarNick(ana, n)).status, n).toBe(400);
    expect(await noHub(ana)).toEqual(antes);
    expect([await perfil("a", ana), await perfil("b", ana)]).toMatchObject([{ nick: "ana_teste" }, { nick: "ana_teste" }]);
  });

  it("o nick é tomado lá no meio da troca: o sistema recusa, fica com os dois de antes, e o dono vê o motivo e manda de novo", async () => {
    await poolNoHub("Azul", { a: "Norte de lá" });
    await poolNoHub("Verde", { a: "Sul de lá" });
    const ana = await quemJoga("ana_teste", { a: "de sempre" });
    await vira(ana, "a");
    await vigiaDoHub().vigiar();
    const outra = await m.contaDeSempre("a", "ana_nova"); // depois de o Hub perguntar: aqui, direto no banco do Hub
    await m.H.db.query("update pessoas set nick = 'ana_nova', pool_id = (select id from pools where nome = 'Verde') where id = $1", [ana.id]);
    await vigiaDoHub().vigiar();
    expect(await perfil("a", ana)).toEqual({ nick: "ana_teste", pool: "Norte de lá" }); // tudo ou nada
    const v = await abrir(`${D}/cadastro?id=${ana.id}`);
    expect(lido(v)).toContain("O Sistema A recusou: outra conta de lá já tem esse nick.");
    await m.S.a.db.query("update perfis set nick = 'outro_nick' where id = $1", [outra]);
    await seguir(v, `${D}/cadastro/de-novo`);
    await ate(() => perfil("a", ana), { nick: "ana_nova", pool: "Sul de lá" });
  });

  it("quem cuida de outros num sistema: a pool que veio sozinha não entra lá até um dono escolher; o papel não muda", async () => {
    await poolNoHub("Azul", { a: "Norte de lá", b: "Norte de lá" });
    const ana = await quemJoga("ana_teste");
    await m.S.b.db.query("update perfis set cuida_da_pool = true, pool_id = $2 where id = $1", [await contaEm("b", ana), la.b.Sul]);
    await vira(ana, "a", "b");
    await vigiaDoHub().vigiar();
    await ate(async () => lido(await abrir(`${D}/cadastro?id=${ana.id}`)).includes("No Sistema B ele cuida de outros jogadores"), true);
    expect((await perfil("b", ana))?.pool).toBe("Sul de lá");
    expect(titulo(await mudarPool(ana, "Azul"))).toBe("ana_teste");
    await ate(async () => (await perfil("b", ana))?.pool, "Norte de lá");
    expect(await m.um(m.S.b.db, "select cuida_da_pool from perfis where id = $1", [await contaEm("b", ana)])).toBe(true);
  });

  it("sistema fora do ar: o Hub muda, a página diz que não chegou, e a fila leva quando ele volta", async () => {
    await poolNoHub("Azul", { a: "Norte de lá", b: "Norte de lá" });
    await poolNoHub("Verde", { a: "Sul de lá", b: "Sul de lá" });
    const ana = await quemJoga("ana_teste");
    await vira(ana, "a", "b");
    await vigiaDoHub().vigiar();
    await ate(async () => (await perfil("b", ana))?.pool, "Norte de lá");
    m.caminho("b", "cortado");
    await mudarPool(ana, "Verde");
    await ate(async () => (await perfil("a", ana))?.pool, "Sul de lá");
    expect((await perfil("b", ana))?.pool).toBe("Norte de lá");
    expect(lido(await abrir(`${D}/cadastro?id=${ana.id}`))).toContain("Ainda não chegou ao Sistema B.");
    m.caminho("b", "aberto");
    await m.H.db.exec("update fila_avisos set proxima_em = now()");
    await vigiaDoHub().vigiar();
    expect((await perfil("b", ana))?.pool).toBe("Sul de lá");
  });

  it("pool sem par num sistema: a tela avisa antes, ele não muda nada, e definir o par leva a todos dela", async () => {
    await poolNoHub("Azul", { a: "Norte de lá", b: "Norte de lá" });
    const verde = await poolNoHub("Verde", { a: "Sul de lá" });
    const ana = await quemJoga("ana_teste");
    await vira(ana, "a", "b");
    await vigiaDoHub().vigiar();
    await ate(async () => (await perfil("b", ana))?.pool, "Norte de lá");
    const v = await abrir(`${D}/cadastro/pool?id=${ana.id}`);
    const certa = await seguir(v, `${D}/cadastro/pool`, { pool: opcaoDe(v, "Verde")! });
    expect(lido(certa)).toContain("Falta dizer qual é a pool Verde no Sistema B.");
    await seguir(certa, `${D}/cadastro/pool`);
    await ate(async () => lido(await abrir(`${D}/cadastro?id=${ana.id}`)).includes("Falta dizer qual é a pool dele no Sistema B."), true);
    expect((await perfil("b", ana))?.pool).toBe("Norte de lá");
    expect(lido(await trocarNick(ana, "ana_nova"))).toContain("Antes, diga qual é a pool Verde no Sistema B, em Pools.");
    expect((await noHub(ana)).nick).toBe("ana_teste");
    // Definido o par, chega sozinho. A que já é par de outra não aparece para escolher.
    const qual = await abrir(`${D}/pool/par?id=${verde}&sistema=b`);
    expect([opcaoDe(qual, "Norte de lá"), opcaoDe(qual, "Sul de lá")]).toEqual([undefined, la.b.Sul]);
    const esta = await seguir(qual, `${D}/pool/par`);
    expect(lido(esta)).toContain("1 pessoa passa para ela no Sistema B");
    await seguir(esta, `${D}/pool/par`);
    await ate(async () => (await perfil("b", ana))?.pool, "Sul de lá");
  });

  it("trazer quem já tinha virado: um dono confirma, uma vez; nick diferente e pool sem par ficam para ele decidir", async () => {
    const ana = await quemJoga("ana_teste");
    const bia = await quemJoga("bia_teste");
    const caio = await quemJoga("caio_teste");
    await virarAntesDaOrigem(ana, bia, caio);
    await m.S.a.db.query("update perfis set nick = 'bia_de_la' where id = $1", [await contaEm("a", bia)]);
    await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [await contaEm("a", caio), la.a.Sul]);
    await poolNoHub("Azul", { a: "Norte de lá" });
    await vigiaDoHub().vigiar();
    expect(await noHub(ana)).toMatchObject({ pm: false, nm: false }); // sozinho, ninguém traz
    const v = await abrir(`${D}/trazer`);
    expect(lido(v)).toContain("Pool: Norte de lá, que aqui é Azul.");
    expect(lido(v)).toContain("Nick diferente: bia_teste aqui, bia_de_la no Sistema A.");
    expect(lido(v)).toContain("Pool: Sul de lá, que ainda não tem par aqui.");
    expect(lido(await seguir(v, `${D}/trazer`, { [`t_${bia.id}`]: "" }))).toContain("2 pessoas passaram a ter a pool e o nick daqui.");
    expect([await noHub(ana), await noHub(bia), await noHub(caio)]).toEqual([
      { nick: "ana_teste", pool: "Azul", pm: true, nm: true },
      { nick: "bia_teste", pool: null, pm: false, nm: false },
      { nick: "caio_teste", pool: null, pm: false, nm: true },
    ]);
    await seguir(await abrir(`${D}/trazer`), `${D}/trazer`);
    expect(await noHub(bia)).toEqual({ nick: "bia_teste", pool: "Azul", pm: true, nm: false });
    expect(await perfil("a", bia)).toEqual({ nick: "bia_de_la", pool: "Norte de lá" }); // o nick de lá não mudou, nem o login daqui
    // O dono escolhe qual fica: o do Hub.
    await trocarNick(bia, "bia_teste");
    await ate(async () => (await perfil("a", bia))?.nick, "bia_teste");
    expect(await sql("select count(*)::int from auditoria where o_que = 'cadastro_copiado' and quem = $1", [dono.p.id])).toBe(3);
  });

  describe("trazer grava só o que o dono viu", () => {
    /** Ana e Bia já viraram, as duas na Norte, e a página está aberta. */
    async function aberta() {
      await poolNoHub("Azul", { a: "Norte de lá" });
      await poolNoHub("Verde", { a: "Sul de lá" });
      const [ana, bia] = [await quemJoga("ana_teste"), await quemJoga("bia_teste")];
      await virarAntesDaOrigem(ana, bia);
      const v = await abrir(`${D}/trazer`);
      expect(lido(v)).toMatch(/(Pool: Norte de lá, que aqui é Azul\. Nick: o mesmo\.).*\1/);
      return { ana, bia, v, conta: await contaEm("a", ana) };
    }
    const NADA = { pool: null, pm: false, nm: false };
    it.each<[string, (conta: string, ana: PessoaDaTela) => Promise<unknown>]>([
      ["a pool na origem", (conta) => m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, la.a.Sul])],
      ["a pool na origem, para uma sem par", async (conta) => m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, await m.um(m.S.a.db, "insert into pools_daqui (nome) values ('Nova') returning id")])],
      ["o nick na origem", (conta) => m.S.a.db.query("update perfis set nick = 'ana_de_la' where id = $1", [conta])],
      ["o nick no Hub", (_conta, ana) => m.H.db.query("update pessoas set nick = 'ana_nova' where id = $1", [ana.id])],
      ["ela saiu do grupo na origem", (conta) => m.um(m.S.a.db, "select public.tirar_do_grupo($1, 'ativa')", [conta])],
    ])("mudou entre a página e o clique: %s. Dela nada se grava, e a outra segue", async (_nome, mudar) => {
      const { ana, bia, v, conta } = await aberta();
      await mudar(conta, ana);
      const r = await seguir(v, `${D}/trazer`);
      expect([r.status, titulo(r)]).toEqual([409, "Algo mudou enquanto você olhava"]);
      expect(lido(r)).toMatch(/1 veio\. Nada foi gravado de: ana_(teste|nova)\./);
      expect([await noHub(ana), await noHub(bia)]).toMatchObject([NADA, { pool: "Azul", pm: true, nm: true }]);
      expect(await sql("select count(*)::int from auditoria where o_que = 'cadastro_copiado'")).toBe(1);
    });
    it("o par mudou entre a página e o clique: nada se grava, e quem abre de novo vê a certa e confirma", async () => {
      const { ana, bia, v } = await aberta();
      await m.H.db.query("update pools_nos_sistemas set ref = case ref when $1 then 'x' else $1 end", [la.a.Norte]);
      await m.H.db.query("update pools_nos_sistemas set ref = $1 where ref = 'x'", [la.a.Sul]);
      expect(lido(await seguir(v, `${D}/trazer`))).toContain("Nenhum veio. Nada foi gravado de: ana_teste, bia_teste.");
      expect([await noHub(ana), await noHub(bia)]).toMatchObject([NADA, NADA]);
      const outra = await abrir(`${D}/trazer`);
      expect(lido(outra)).toContain("Pool: Norte de lá, que aqui é Verde.");
      await seguir(outra, `${D}/trazer`);
      expect((await noHub(ana)).pool).toBe("Verde");
    });
    it("formulário adulterado: não grava pool nem nick que a origem não diz", async () => {
      const { ana, bia, v, conta } = await aberta();
      const nome = `t_${ana.id}`;
      const verde = await sql<number>("select id from pools where nome = 'Verde'");
      // O que a página diria se ela estivesse na Sul: um valor bem formado, e de outra hora.
      await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, la.a.Sul]);
      const daSul = campos(await abrir(`${D}/trazer`))[nome]!;
      await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, la.a.Norte]);
      for (const valor of [daSul, campos(v)[`t_${bia.id}`]!, "sim", "x", la.a.Sul!, String(verde)]) {
        const r = await enviar(`${D}/trazer`, { [nome]: valor, pool: String(verde), ref: la.a.Sul!, nick: "chefe_teste", p_ref: la.a.Sul! });
        expect(r.status, valor).toBe(409);
        expect(await noHub(ana), valor).toMatchObject({ nick: "ana_teste", ...NADA });
      }
      // Com o valor certo, campos a mais não mudam o que se grava: é o que a origem diz.
      await enviar(`${D}/trazer`, { [nome]: campos(v)[nome]!, pool: String(verde), ref: la.a.Sul!, nick: "chefe_teste" });
      expect(await noHub(ana)).toEqual({ nick: "ana_teste", pool: "Azul", pm: true, nm: true });
      expect(await noHub(bia)).toMatchObject(NADA); // não estava marcada
    });
  });

  describe("sair do grupo e voltar", () => {
    async function dentro(): Promise<{ ana: PessoaDaTela; conta: string }> {
      await poolNoHub("Azul", { a: "Norte de lá", b: "Norte de lá" });
      await poolNoHub("Verde", { a: "Sul de lá", b: "Sul de lá" });
      const ana = await quemJoga("ana_teste");
      await vira(ana, "a", "b");
      await vigiaDoHub().vigiar();
      await ate(async () => (await perfil("b", ana))?.pool, "Norte de lá");
      return { ana, conta: await contaEm("a", ana) };
    }
    const sair = (conta: string) => m.um<string>(m.S.a.db, "select public.tirar_do_grupo($1, 'ativa')", [conta]); // pelo painel: ninguém avisou o Hub
    const voltar = async (ana: PessoaDaTela, conta: string) => {
      expect(await m.um(m.S.a.db, "select public.liberar_para_o_hub($1)", [conta])).toBe("liberado");
      await m.S.a.db.exec("delete from hub_quarentena; delete from hub_credencial");
      await vira2(ana);
      expect(await m.um(m.S.a.db, "select public.situacao_da_conta($1)", [conta])).toBe("virou");
    };
    /** Um dono confirma, em "Trazer", o que está na origem. */
    const trazer = async () => {
      const v = await abrir(`${D}/trazer`);
      expect(lido(v)).toContain("Pool: Sul de lá, que aqui é Verde.");
      expect(lido(await seguir(v, `${D}/trazer`))).toContain("1 pessoa passou a ter a pool e o nick daqui.");
    };
    it("o sistema volta a mandar, o Hub deixa de mandar, e na volta a pool de lá só vai aos outros quando um dono confirma", async () => {
      const { ana, conta } = await dentro();
      expect(await sair(conta)).toBe("login_de_sempre");
      await vigiaDoSistema("a").vigiar();
      expect(await noHub(ana)).toEqual({ nick: "ana_teste", pool: null, pm: false, nm: false });
      expect(await perfil("a", ana)).toEqual({ nick: "ana_teste", pool: "Norte de lá" });
      expect(titulo(await abrir(`${D}/cadastro/pool?id=${ana.id}`))).toBe("Ainda não é por aqui");
      await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, la.a.Sul]);
      await vigiaDoHub().vigiar();
      expect(await perfil("b", ana)).toEqual({ nick: "ana_teste", pool: "Norte de lá" }); // no B nada muda por isso
      await voltar(ana, conta);
      expect((await perfil("a", ana))?.pool).toBe("Sul de lá");
      await vigiaDoHub().vigiar();
      expect(await noHub(ana)).toEqual({ nick: "ana_teste", pool: null, pm: false, nm: false }); // sozinho, nada vai
      expect((await perfil("b", ana))?.pool).toBe("Norte de lá");
      await trazer();
      expect(await noHub(ana)).toEqual({ nick: "ana_teste", pool: "Verde", pm: true, nm: true });
      await ate(async () => (await perfil("b", ana))?.pool, "Sul de lá");
    });
    it("saiu e voltou sem o Hub saber de nada: a entrada conta primeiro, e a pool antiga não passa por cima", async () => {
      const { ana, conta } = await dentro();
      await sair(conta);
      await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, la.a.Sul]);
      await voltar(ana, conta);
      expect((await perfil("a", ana))?.pool).toBe("Sul de lá");
      expect(await vigiaDoSistema("a").sincronizar(ana.id, "aviso")).toMatchObject({ hubRespondeu: true });
      expect((await perfil("a", ana))?.pool).toBe("Sul de lá");
      await vigiaDoHub().vigiar();
      expect([await noHub(ana), (await perfil("b", ana))?.pool]).toEqual([{ nick: "ana_teste", pool: null, pm: false, nm: false }, "Norte de lá"]);
      await trazer();
      expect((await noHub(ana)).pool).toBe("Verde");
    });
    it("o Hub não ouve a saída: o sistema não aceita a pool dele, e o aviso volta para a fila até ele ouvir", async () => {
      const { ana, conta } = await dentro();
      await sair(conta);
      await m.S.a.db.query("update perfis set pool_id = $2 where id = $1", [conta, la.a.Sul]);
      m.H.tropeco = (c) => (c.endsWith("/cadastro_saiu") ? new Response("{}", { status: 503 }) : null);
      await voltar(ana, conta);
      expect(await vigiaDoSistema("a").sincronizar(ana.id, "aviso")).toEqual({ hubRespondeu: false });
      expect((await perfil("a", ana))?.pool).toBe("Sul de lá");
      m.H.tropeco = null;
      expect(await vigiaDoSistema("a").sincronizar(ana.id, "aviso")).toMatchObject({ hubRespondeu: true });
      expect([(await perfil("a", ana))?.pool, (await noHub(ana)).pm]).toEqual(["Sul de lá", false]);
    });
    it("retirada e devolvida no Hub: a que mudou enquanto ela estava fora chega na devolução", async () => {
      const { ana } = await dentro();
      const tirar = await abrir(`/jogador/retirar?id=${ana.id}&sistema=a`);
      await seguir(tirar, "/jogador/retirar");
      await mudarPool(ana, "Verde");
      await ate(async () => (await perfil("b", ana))?.pool, "Sul de lá");
      expect((await perfil("a", ana))?.pool).toBe("Norte de lá"); // fora, ninguém mexe
      await enviar("/jogador/liberar", { id: ana.id, sistema: "a" });
      await ate(async () => (await perfil("a", ana))?.pool, "Sul de lá");
    });
  });

  it("as rotas do sistema: sem o segredo, nada; e só respondem das contas perguntadas", async () => {
    const ana = await quemJoga("ana_teste");
    const conta = await contaEm("a", ana);
    const pedir = async (rota: string, json: unknown, segredo = "do-hub-a") => {
      const v = await new Navegador().ir(`${m.web.a}/api/hub/${rota}`, { metodo: "POST", json, cabecalhos: { authorization: `Bearer ${segredo}` } });
      return [v.status, JSON.parse(v.texto) as Record<string, unknown>] as const;
    };
    for (const r of ["pools", "cadastro"]) expect((await pedir(r, { contas: [conta] }, "errado"))[0], r).toBe(401);
    expect(await pedir("pools", {})).toEqual([200, { pools: [{ ref: la.a.Norte, nome: "Norte de lá" }, { ref: la.a.Sul, nome: "Sul de lá" }] }]);
    expect(await pedir("cadastro", { contas: [conta, dono.p.id], nick_novo: "ana_nova" })).toEqual([200, { contas: { [conta]: { virou: false, usa: true, usa_pool: true, nick_do_hub: false, pool_do_hub: false, situacao: null, nick: "ana_teste", pool: la.a.Norte, aceita: "livre" } } }]);
    for (const ruim of [{}, { contas: "x" }, { contas: ["x"] }, { contas: [conta], nick_novo: "a b" }, { contas: [conta], nick_novo: 1 }]) expect((await pedir("cadastro", ruim))[0]).toBe(400);
  });
});
