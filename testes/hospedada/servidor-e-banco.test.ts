// O servidor do sistema de verdade (src/web/sistema.ts) sobre o SQL de verdade, dos dois lados. Nenhuma resposta de
// função do banco é inventada aqui: os testes das páginas inventam, e foi assim que uma conta nova sempre desfeita
// passou por certa. Só o Auth é de mentira (servidores.ts).
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { criarSistema } from "../../src/web/sistema.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { Navegador } from "../../src/prova/navegador.ts";
import { bancoComConvivencia, bancoDoHub } from "../sql/apoio.ts";
import { SupabaseLocal, abrir, codigoDaChave, ponte } from "./servidores.ts";

type Obj = Record<string, unknown>;
/** A página inicial do sistema para quem não entrou. */
const SEM_SESSAO = "<h1>Entrar no Sistema A</h1>";

describe("o servidor do sistema sobre o banco de verdade", { timeout: 30_000 }, () => {
  const NOVA = `$2a$10$${"n".repeat(53)}`;
  let hub: PGlite, sis: PGlite, auth: SupabaseLocal, doHub: SupabaseLocal, app: ReturnType<typeof criarSistema>;
  let web = "";
  const servidores: Server[] = [];
  let pessoa: string;

  beforeAll(async () => {
    [hub, sis] = await Promise.all([bancoDoHub(), bancoComConvivencia()]);
    auth = new SupabaseLocal(sis);
    doHub = new SupabaseLocal(hub);
    const pontes = [ponte((u, i) => auth.buscar(u, i)), ponte((u, i) => doHub.buscar(u, i))];
    const [api, hubApi] = await Promise.all(pontes.map(abrir));
    app = criarSistema({ sistema: "a", api: api!, web: "http://sis.invalid", anon: "sb_p", servico: "sb_s", hubApi: hubApi!, hubAnon: "x", chaveSistema: "chave-a", segredoDoHub: "do-hub", modoTeste: true, vigiaS: 3600 });
    servidores.push(...pontes, app.servidor);
    web = await abrir(app.servidor);
    await hub.query("insert into sistemas (id, nome, client_id, chave_hash) values ('a', 'A', gen_random_uuid(), $1)", [hashDaChave("chave-a")]);
  }, 60_000); // dois bancos em memória: com o conjunto inteiro rodando, passa dos 10 s do padrão
  afterAll(() => {
    app.parar();
    for (const s of servidores) s.close();
  });
  beforeEach(async () => {
    auth.tropeco = null;
    doHub.noAr = true;
    await sis.exec("delete from hub_auditoria; delete from auth.users; delete from auth.sessions; delete from hub_sessao");
    await hub.exec("delete from pessoas; delete from nicks_usados; delete from auth.users");
    pessoa = (await hub.query<{ id: string }>("insert into auth.users (email) values ('nova_teste@contas.interno.test') returning id")).rows[0]!.id;
    await hub.query("insert into pessoas (id, nick) values ($1, 'nova_teste')", [pessoa]);
  });

  const um = async <T>(db: PGlite, sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  const dar = (conta: string | null) =>
    hub.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, $3, $1)", [pessoa, conta, conta ? "confirmada" : "a_criar"]);
  const conceder = () => hub.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [pessoa]);
  const retirarNoHub = () => hub.query("delete from acessos where pessoa_id = $1", [pessoa]);
  const entrarComSenha = async (email: string, senha: string, nav = new Navegador()) => {
    await nav.ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: email, senha }, pararEm: () => true });
    return nav;
  };
  const etapa = (nav: Navegador, rota: string, formulario: Record<string, string> = {}) => nav.ir(`${web}/conta/duas-etapas${rota}`, { metodo: "POST", formulario });
  /** Liga o celular pelas páginas. Devolve a chave, que é o que fica nele. */
  async function ligarCelular(nav: Navegador): Promise<string> {
    const chave = /id="chave">([^<]+)</.exec((await etapa(nav, "/ligar")).texto)![1]!;
    expect((await etapa(nav, "/confirmar", { codigo: codigoDaChave(chave) })).status).toBe(200);
    return chave;
  }
  /** O painel do banco: a primeira chamada mostra a hora, a segunda autoriza. */
  const peloPainel = async (id: string) => {
    const a = await um<{ fator_id: string; ligado_em: string; autorizado: boolean }>(sis, "select public.autorizar_time_pelo_painel($1)", [id]);
    expect(a).toMatchObject({ autorizado: false, ligado_em: expect.any(String) });
    expect(await um(sis, "select public.autorizar_time_pelo_painel($1, $2)", [id, a.fator_id])).toEqual({ autorizado: true });
  };
  /** Alguém do time, com a sessão que passou pelo código do celular. */
  async function doTime(email: string): Promise<{ id: string; nav: Navegador; chave: string }> {
    const id = await um<string>(sis, "insert into auth.users (email, encrypted_password) values ($1, '$2a$10$time') returning id", [email]);
    const nav = await entrarComSenha(email, "time");
    const chave = await ligarCelular(nav);
    await peloPainel(id);
    return { id, nav, chave };
  }
  const pedir = async (nav: Navegador, caminho: string, json?: unknown) => {
    const v = await nav.ir(`${web}${caminho}`, json === undefined ? {} : { metodo: "POST", json });
    return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
  };
  /** Alguém do time entra, faz um pedido e sai. A conta dela some, para não entrar nas contagens. */
  async function comoTime(caminho: string, json?: unknown) {
    const { id, nav } = await doTime("time@exemplo.test");
    try {
      return await pedir(nav, caminho, json);
    } finally {
      await sis.query("delete from auth.users where id = $1", [id]);
    }
  }
  const aviso = async () => {
    const v = await new Navegador().ir(`${web}/api/hub/aviso`, { metodo: "POST", json: { hub_sub: pessoa }, cabecalhos: { authorization: "Bearer do-hub" } });
    return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
  };
  const contas = () => um<number>(sis, "select count(*)::int from auth.users");
  const antiga = async (nav = new Navegador()) => ({ nav, v: await nav.ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "velha@exemplo.test", senha: "antiga" } }) });
  async function comecarPeloHub(conta: string) {
    const nav = new Navegador();
    const v = await nav.ir(`${web}/entrar`, { pararEm: () => true });
    const codigo = await auth.voltaDoHub(pessoa, conta, new URL(v.destino!).searchParams.get("code_challenge")!);
    return () => nav.ir(`${web}/auth/retorno?code=${codigo}`);
  }
  async function contaVelha(): Promise<string> {
    const id = await um<string>(sis, "insert into auth.users (email, email_confirmed_at, encrypted_password) values ('velha@exemplo.test', now(), '$2a$10$antiga') returning id");
    await sis.query("insert into perfis (id, nick) values ($1, 'velha_teste')", [id]);
    await sis.query("insert into registros (dono, texto) values ($1, 'registro da velha')", [id]);
    await dar(id);
    await conceder();
    expect((await aviso()).status).toBe(200);
    return id;
  }
  const situacao = (conta: string) => um<string>(sis, "select public.situacao_da_conta($1)", [conta]);
  const bloqueada = (conta: string) => um<boolean>(sis, "select coalesce(banned_until > now(), false) from auth.users where id = $1", [conta]);

  it("pessoa nova: o aviso cria a conta, com a senha que o Auth sorteia, e ela entra pelo Hub; repetir o aviso não cria outra", async () => {
    await dar(null);
    await conceder();
    const r = await aviso();
    expect(r.status, JSON.stringify(r.corpo)).toBe(200);
    expect(await contas()).toBe(1);
    const conta = await um<string>(sis, "select id from auth.users");
    expect(await um(sis, "select encrypted_password <> '' from auth.users")).toBe(true); // é assim que o Auth a deixa
    expect(await situacao(conta)).toBe("virou");
    expect((await aviso()).status).toBe(200);
    expect(await contas()).toBe(1);
    await sis.query("insert into registros (dono, texto) values ($1, 'registro da nova')", [conta]);
    expect((await (await comecarPeloHub(conta))()).texto).toContain("registro da nova");
  });

  it("a virada inteira, da liberação à saída, pelas rotas do servidor", async () => {
    const conta = await contaVelha();
    expect((await antiga()).v.texto).toContain("registro da velha");
    expect((await comoTime("/local/grupo/liberar", { user_id: conta })).status).toBe(200);
    const semSenha = await (await comecarPeloHub(conta))();
    expect(semSenha.texto).toContain("falta criar a senha nova");
    const aberta = await antiga();
    expect(aberta.v.texto).toContain("registro da velha"); // parou no meio: nada mudou
    expect(await um(sis, "select public.confirmar_senha_nova($1, $2, $3)", [conta, pessoa, NOVA])).toBe("confirmada");
    expect((await (await comecarPeloHub(conta))()).texto).toContain("registro da velha");
    expect((await aberta.nav.ir(`${web}/api/dados`)).status).toBe(401);
    expect((await antiga()).v.status).toBe(401);
    await retirarNoHub();
    expect((await comoTime("/local/grupo/tirar", { user_id: conta })).corpo.resultado).toBe("bloqueada"); // o aviso ainda não tinha chegado
    expect(await bloqueada(conta)).toBe(true);
  });

  it("duas entradas ao mesmo tempo: a que perdeu a sessão ouve 'entre de novo', não que entrou", async () => {
    const conta = await contaVelha();
    await comoTime("/local/grupo/liberar", { user_id: conta });
    await um(sis, "select public.confirmar_senha_nova($1, $2, $3)", [conta, pessoa, NOVA]);
    // A segunda já tem o token quando a primeira conclui a virada, que encerra as outras sessões.
    const segunda = await comecarPeloHub(conta);
    auth.tropeco = async (caminho) => {
      if (!caminho.includes("/rpc/concluir_virada")) return null;
      auth.tropeco = null;
      const primeira = await sis.query<{ id: string }>("insert into auth.sessions (user_id) values ($1) returning id", [conta]);
      await sis.query("insert into hub_sessao (session_id, user_id, hub_sub, metodo) values ($1, $2, $3, 'hub')", [primeira.rows[0]!.id, conta, pessoa]);
      expect(await um(sis, "select public.concluir_virada($1, $2, $3)", [conta, pessoa, primeira.rows[0]!.id])).toBe("virou");
      return null;
    };
    const v = await segunda();
    expect(v.status).toBe(403);
    expect(v.texto).toContain("entre de novo");
  });

  it("retirada no Hub de quem saiu do grupo bloqueado: o aviso pede a atenção do time, também se a ligação foi apagada", async () => {
    for (const apagar of [false, true]) {
      await sis.exec("delete from auth.users");
      await hub.exec("delete from contas_ligadas; delete from acessos");
      await dar(null);
      await conceder();
      await aviso();
      const conta = await um<string>(sis, "select id from auth.users");
      expect((await comoTime("/local/grupo/tirar", { user_id: conta })).corpo.resultado).toBe("espera_senha");
      await retirarNoHub();
      if (apagar) await hub.exec("delete from contas_ligadas");
      const r = await aviso();
      expect(r.status).toBe(200);
      expect(r.corpo.atencao, String(apagar)).toMatch(/já estava bloqueada.*liberar de novo/);
      // E quem define a senha ouve que ela não bastou. Depois de liberar, basta.
      const s = await comoTime("/local/senha", { user_id: conta, senha: "senha-do-time-1" });
      expect(s.status, String(apagar)).toBe(409);
      expect(s.corpo.aviso).toMatch(/CONTINUA BLOQUEADA/);
      expect(JSON.stringify(s.corpo)).not.toContain("senha-do-time-1");
      expect(await bloqueada(conta), String(apagar)).toBe(true);
      expect((await comoTime("/local/liberar", { user_id: conta })).status).toBe(409);
      expect((await comoTime("/local/senha", { user_id: conta, senha: "senha-do-time-1" })).status).toBe(200);
      expect(await bloqueada(conta)).toBe(false);
    }
  });

  it("conta com outra entrada social: liberar recusa dizendo o motivo, a lista mostra quem ficou impedido, e o time consegue tirar a ligação", async () => {
    const conta = await contaVelha();
    const google = () => sis.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'google', 'g1')", [conta]);
    await google();
    const r = await comoTime("/local/grupo/liberar", { user_id: conta });
    expect(r.status).toBe(409);
    expect(r.corpo).toMatchObject({ resultado: "entrada_social", motivo: expect.stringContaining("outra entrada social") });
    expect((await comoTime("/local/social/tirar", { user_id: conta })).corpo).toMatchObject({ resultado: "tirada", tiradas: ["google"] });
    expect((await comoTime("/local/grupo/liberar", { user_id: conta })).status).toBe(200);
    await google();
    const lista = (await comoTime("/local/grupo")).corpo as { pessoas: Obj[] };
    expect(lista.pessoas).toEqual([expect.objectContaining({ user_id: conta, estado: "liberado", impedimento: "entrada_social" })]);
    expect((await new Navegador().ir(`${web}/local/grupo`)).status).toBe(401);
    // Conta que só tem o Google: não fica sem porta. Com uma senha no pedido, sai.
    await sis.query("update auth.users set encrypted_password = '' where id = $1", [conta]);
    expect((await comoTime("/local/social/tirar", { user_id: conta })).status).toBe(409);
    expect(await um(sis, "select count(*)::int from auth.identities where provider = 'google'")).toBe(1);
    expect((await comoTime("/local/social/tirar", { user_id: conta, senha: "senha-do-time-1" })).status).toBe(200);
    expect((await new Navegador().ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "velha@exemplo.test", senha: "senha-do-time-1" } })).texto).toContain("registro da velha");
  });

  it("a sessão da pessoa do time: a chave única não vale mais, jogador não passa, sair acaba, e tudo funciona com o Hub fora", async () => {
    const conta = await contaVelha();
    doHub.noAr = false;
    expect((await aviso()).status).toBe(503); // controle: o Hub está mesmo fora
    const retirar = (nav: Navegador, cabecalhos: Record<string, string> = {}) => nav.ir(`${web}/local/retirar`, { metodo: "POST", json: { user_id: conta }, cabecalhos });
    expect((await retirar(new Navegador(), { "x-chave-local": "chave-a" })).status).toBe(401);
    expect((await retirar((await antiga()).nav)).status).toBe(401);
    // Entra, passa pelo celular e age, sem o Hub em nenhum passo.
    const { nav } = await doTime("time@exemplo.test");
    expect((await pedir(nav, "/local/grupo")).status).toBe(200);
    expect((await pedir(nav, "/local/reserva", { ligado: true })).corpo).toEqual({ ligado: true });
    expect(await um(sis, "select public.reserva_ligada()")).toBe(true);
    expect((await pedir(nav, "/local/reserva", { ligado: false })).status).toBe(200);
    expect((await retirar(nav)).status).toBe(200);
    expect(await bloqueada(conta)).toBe(true);
    await nav.ir(`${web}/sair`, { metodo: "POST", pararEm: () => true });
    expect((await pedir(nav, "/local/grupo")).status).toBe(401);
  });

  describe("a segunda etapa do time do sistema", () => {
    const ROTAS: [string, unknown?][] = [["/local/grupo"], ["/local/time"], ["/local/auditoria"], ["/local/retirar", {}], ["/local/liberar", {}], ["/local/senha", {}], ["/local/social/tirar", {}], ["/local/grupo/liberar", {}], ["/local/grupo/tirar", {}], ["/local/grupo/tirar-todos", {}], ["/local/reserva", {}], ["/local/time/autorizar", {}], ["/local/time/celular", {}]];

    it("só com a senha de alguém do time nenhuma rota responde; nem com um celular que ninguém conferiu; com o código, respondem", async () => {
      const { nav, chave } = await doTime("time@exemplo.test");
      expect((await pedir(nav, "/local/time")).status).toBe(200);
      const soSenha = await entrarComSenha("time@exemplo.test", "time");
      for (const [rota, corpo] of ROTAS) expect((await pedir(soSenha, rota, corpo)).status, rota).toBe(401);
      expect((await etapa(soSenha, "/ligar")).status).toBe(400); // não liga outro celular
      expect((await etapa(soSenha, "/confirmar", { codigo: codigoDaChave(chave) })).texto).toContain("nesta sessão: time");
      expect((await pedir(soSenha, "/local/time")).status).toBe(200);
      // Está na lista, ligou um aparelho, e ninguém o conferiu ainda.
      const id = await um<string>(sis, "insert into auth.users (email, encrypted_password) values ('novo@exemplo.test', '$2a$10$time') returning id");
      expect(await um(sis, "select public.autorizar_time_pelo_painel($1)", [id])).toMatchObject({ autorizado: false, falta: expect.stringContaining("ligar um aparelho") });
      const novo = await entrarComSenha("novo@exemplo.test", "time");
      await ligarCelular(novo);
      expect((await pedir(novo, "/local/time")).status).toBe(401);
    });
    it("chutar o código cinco vezes acaba com a sessão", async () => {
      await doTime("time@exemplo.test");
      const ladrao = await entrarComSenha("time@exemplo.test", "time");
      const antes = await um<number>(sis, "select count(*)::int from auth.sessions");
      for (let i = 0; i < 4; i++) expect((await etapa(ladrao, "/confirmar", { codigo: `00000${i}` })).status).toBe(400);
      expect((await etapa(ladrao, "/confirmar", { codigo: "abc" })).status).toBe(401);
      expect((await ladrao.ir(`${web}/`)).texto).toContain(SEM_SESSAO);
      expect(await um(sis, "select count(*)::int from auth.sessions")).toBe(antes - 1);
    });
    it("perdeu o celular, com o Hub fora: um colega tira, ele liga o novo, e volta só depois de o colega ver a hora e autorizar", async () => {
      const ana = await doTime("time@exemplo.test");
      const bia = await doTime("colega@exemplo.test");
      doHub.noAr = false;
      expect((await pedir(ana.nav, "/local/time/celular", { user_id: ana.id })).status).toBe(409); // o próprio, não
      expect((await pedir(bia.nav, "/local/time/celular", { user_id: ana.id })).corpo.tirado).toBe(true);
      expect((await pedir(ana.nav, "/local/time")).status).toBe(401); // na hora
      const novo = await entrarComSenha("time@exemplo.test", "time");
      await ligarCelular(novo);
      expect((await pedir(novo, "/local/time")).status).toBe(401);
      expect((await pedir(novo, "/local/time/autorizar", { user_id: ana.id })).status).toBe(401);
      expect((await pedir(bia.nav, "/local/time/autorizar", { user_id: ana.id })).status).toBe(409); // sem dizer qual aparelho viu
      const dela = ((await pedir(bia.nav, "/local/time")).corpo.time as Obj[]).find((x) => x.user_id === ana.id)!;
      expect(dela).toMatchObject({ autorizado: false, fator_id: expect.any(String), ligado_em: expect.any(String) });
      expect((await pedir(bia.nav, "/local/time/autorizar", { user_id: ana.id, fator_id: dela.fator_id })).status).toBe(200);
      expect((await pedir(novo, "/local/time")).status).toBe(200);
      const fora = await um<string>(sis, "insert into auth.users (email) values ('fora@exemplo.test') returning id");
      expect((await pedir(bia.nav, "/local/time/autorizar", { user_id: fora, fator_id: dela.fator_id })).status).toBe(404); // a lista, só o painel muda
    });
    it("ficou sozinho e perdeu o celular: o painel do banco do sistema devolve, com o Hub fora", async () => {
      const { id } = await doTime("time@exemplo.test");
      doHub.noAr = false;
      await sis.query("delete from auth.mfa_factors where user_id = $1", [id]); // o painel do Auth tira o aparelho perdido
      const novo = await entrarComSenha("time@exemplo.test", "time");
      await ligarCelular(novo);
      expect((await pedir(novo, "/local/time")).status).toBe(401);
      await peloPainel(id);
      expect((await pedir(novo, "/local/time")).status).toBe(200);
    });
  });

  it("a auditoria do sistema: quem fez, o quê, com quem e quando, com o resultado, sem senha nem resumo dela", async () => {
    const conta = await contaVelha();
    const { nav } = await doTime("time@exemplo.test");
    await pedir(nav, "/local/grupo/liberar", { user_id: conta });
    await pedir(nav, "/local/grupo/tirar-todos", {});
    await pedir(nav, "/local/senha", { user_id: conta, senha: "senha-do-time-1" });
    await pedir(nav, "/local/senha", { user_id: conta, senha: "flamengo2024" }); // recusada: também fica
    await pedir(nav, "/local/reserva", { ligado: true, horas: 2 });
    await pedir(nav, "/local/reserva", { ligado: false });
    await pedir(nav, "/local/retirar", { user_id: conta });
    const { linhas } = (await pedir(nav, "/local/auditoria")).corpo as { linhas: Obj[] };
    expect(linhas.map((l) => `${l.quem} ${l.o_que} ${l.alvo ?? "-"}: ${String(l.resultado).slice(0, 21)}`).reverse()).toEqual([
      "painel do banco aparelho_pelo_painel time@exemplo.test: autorizado",
      "time@exemplo.test liberar_para_o_hub velha@exemplo.test: 200 liberado",
      "time@exemplo.test tirar_todos_do_grupo -: 200",
      "time@exemplo.test tirar_do_grupo velha@exemplo.test: 200 login_de_sempre",
      "time@exemplo.test senha velha@exemplo.test: 200 definida",
      "time@exemplo.test senha velha@exemplo.test: 400 Essa senha é fáci",
      "time@exemplo.test reserva -: 200",
      "time@exemplo.test reserva -: 200",
      "time@exemplo.test retirar velha@exemplo.test: 200",
    ]);
    expect(linhas.every((l) => Date.now() - Date.parse(String(l.em)) < 60_000)).toBe(true);
    expect(linhas.find((l) => l.o_que === "reserva" && (l.detalhe as Obj).ligado)!.detalhe).toEqual({ ligado: true, horas: 2 });
    const cru = JSON.stringify((await sis.query("select * from hub_auditoria")).rows);
    for (const x of ["senha-do-time-1", "flamengo2024", "$2"]) expect(cru).not.toContain(x);
  });

  it("a senha que o time define não pode ser fácil, nem o nick da própria conta", async () => {
    const conta = await contaVelha(); // nick velha_teste
    const { nav } = await doTime("time@exemplo.test");
    for (const rota of ["/local/senha", "/local/social/tirar"]) {
      for (const senha of ["senha2024", "velha_teste1", "Velha.Teste99"]) {
        const r = await pedir(nav, rota, { user_id: conta, senha });
        expect(r.status, `${rota} ${senha}`).toBe(400);
        expect(r.corpo.erro).toContain("fácil de adivinhar");
      }
    }
    expect((await pedir(nav, "/local/senha", { user_id: conta, senha: "barco-verde-22" })).status).toBe(200);
  });

  it("sem conseguir anotar quem pediu, nada é feito", async () => {
    const conta = await contaVelha();
    const { nav } = await doTime("time@exemplo.test");
    auth.tropeco = (c) => (c.includes("anotar_do_time") ? new Response("{}", { status: 500 }) : null);
    const r = await pedir(nav, "/local/retirar", { user_id: conta });
    expect(r.status).toBe(500);
    expect(r.corpo.erro).toContain("nada foi feito");
    expect(await situacao(conta)).toBe("nao_liberado");
    auth.tropeco = (c) => (c.includes("retirar_local") ? new Response("{}", { status: 500 }) : null);
    await pedir(nav, "/local/retirar", { user_id: conta }); // o ato falhou: a anotação diz
    auth.tropeco = null;
    expect(((await pedir(nav, "/local/auditoria")).corpo.linhas as Obj[])[0]).toMatchObject({ o_que: "retirar", resultado: expect.stringMatching(/^500/) });
  });
});
