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
import { SupabaseLocal, abrir, ponte } from "./servidores.ts";

type Obj = Record<string, unknown>;

describe("o servidor do sistema sobre o banco de verdade", { timeout: 30_000 }, () => {
  const NOVA = `$2a$10$${"n".repeat(53)}`;
  let hub: PGlite, sis: PGlite, auth: SupabaseLocal, app: ReturnType<typeof criarSistema>;
  let web = "";
  const servidores: Server[] = [];
  let pessoa: string;

  beforeAll(async () => {
    [hub, sis] = await Promise.all([bancoDoHub(), bancoComConvivencia()]);
    auth = new SupabaseLocal(sis);
    const doHub = new SupabaseLocal(hub);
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
    await sis.exec("delete from auth.users; delete from auth.sessions; delete from hub_sessao");
    await hub.exec("delete from pessoas; delete from auth.users");
    pessoa = (await hub.query<{ id: string }>("insert into auth.users (email) values ('nova_teste@contas.interno.test') returning id")).rows[0]!.id;
    await hub.query("insert into pessoas (id, nick) values ($1, 'nova_teste')", [pessoa]);
  });

  const um = async <T>(db: PGlite, sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  const dar = (conta: string | null) =>
    hub.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, $3, $1)", [pessoa, conta, conta ? "confirmada" : "a_criar"]);
  const conceder = () => hub.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [pessoa]);
  const retirarNoHub = () => hub.query("delete from acessos where pessoa_id = $1", [pessoa]);
  /** Alguém do time entra com o login de sempre, faz um pedido e sai. A conta dela some, para não entrar nas contagens. */
  async function comoTime(caminho: string, json?: unknown) {
    const id = await um<string>(sis, "insert into auth.users (email, encrypted_password) values ('time@exemplo.test', '$2a$10$time') returning id");
    await sis.query("insert into hub_time (user_id) values ($1)", [id]);
    const nav = new Navegador();
    try {
      await nav.ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "time@exemplo.test", senha: "time" }, pararEm: () => true });
      const v = await nav.ir(`${web}${caminho}`, json === undefined ? {} : { metodo: "POST", json });
      return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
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

  it("a sessão da pessoa do time: a chave única não vale mais, jogador não passa, sair acaba, e funciona com o Hub fora", async () => {
    const conta = await contaVelha();
    const pedir = (nav: Navegador, cabecalhos: Record<string, string> = {}) => nav.ir(`${web}/local/retirar`, { metodo: "POST", json: { user_id: conta }, cabecalhos });
    expect((await pedir(new Navegador(), { "x-chave-local": "chave-a" })).status).toBe(401);
    expect((await pedir((await antiga()).nav)).status).toBe(401);
    await sis.query("insert into hub_time (user_id) select id from auth.users where email = 'velha@exemplo.test'");
    const { nav } = await antiga(); // agora é do time
    expect((await nav.ir(`${web}/local/grupo`)).status).toBe(200);
    await nav.ir(`${web}/sair`, { metodo: "POST", pararEm: () => true });
    expect((await nav.ir(`${web}/local/grupo`)).status).toBe(401);
  });
});
