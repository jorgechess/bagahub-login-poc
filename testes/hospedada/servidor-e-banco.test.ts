// O servidor do sistema de verdade (src/web/sistema.ts) sobre o SQL de verdade, dos dois lados. Nenhuma resposta de
// função do banco é inventada aqui: os testes das páginas inventam, e foi assim que uma conta nova sempre desfeita
// passou por certa. Só o Auth é de mentira (auth-de-mentira.ts, mais o que está abaixo).
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { criarSistema } from "../../src/web/sistema.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { Navegador } from "../../src/prova/navegador.ts";
import { bancoComConvivencia, novoBanco } from "../sql/apoio.ts";
import { SupabaseDeMentira } from "./auth-de-mentira.ts";
import { HubDeMentira } from "./dois-de-mentira.ts";

type Obj = Record<string, unknown>;
const resposta = (status: number, corpo: unknown) => new Response(corpo === null ? null : JSON.stringify(corpo), { status });
const dadosDe = (cab: Headers) => JSON.parse(Buffer.from((cab.get("authorization") ?? "").split(".")[1] ?? "e30", "base64url").toString()) as { sub?: string; session_id?: string };

class AuthDoSistema extends SupabaseDeMentira {
  protected override async emitir(usuario: string, metodo: string, sessao: string, nasceuPor: string): Promise<Response> {
    const b = await this.db.query<{ b: boolean }>("select coalesce(banned_until > now(), false) b from auth.users where id = $1", [usuario]);
    if (b.rows[0]!.b) return resposta(400, { error_code: "user_banned", msg: "User is banned" });
    return super.emitir(usuario, metodo, sessao, nasceuPor);
  }
  protected override async auth(url: URL, metodo: string, corpo: Obj, cab: Headers, servico: boolean): Promise<Response> {
    const rota = url.pathname.replace("/auth/v1", "");
    if (rota === "/user" && metodo === "GET") {
      const { sub, session_id } = dadosDe(cab);
      if ((await this.db.query("select 1 from auth.sessions where id = $1", [session_id])).rows.length === 0) return resposta(403, { error_code: "session_not_found" });
      const i = await this.db.query<{ id: string; provider: string; provider_id: string }>("select id, provider, provider_id from auth.identities where user_id = $1", [sub]);
      return resposta(200, { id: sub, identities: i.rows.map((l) => ({ ...l, identity_data: { sub: l.provider_id } })) });
    }
    if (rota === "/logout") {
      const { sub, session_id } = dadosDe(cab);
      await this.db.query(url.searchParams.get("scope") === "local" ? "delete from auth.sessions where id = $1" : "delete from auth.sessions where user_id = $1", [url.searchParams.get("scope") === "local" ? session_id : sub]);
      return resposta(204, null);
    }
    if (rota.startsWith("/admin/users/") && metodo === "DELETE") {
      await this.db.query("delete from auth.users where id = $1", [rota.split("/").pop()]);
      return resposta(200, {});
    }
    return super.auth(url, metodo, corpo, cab, servico);
  }
  /** A volta do Hub ao Auth: liga a identidade pelo e-mail, se o banco deixar, e devolve o código. */
  async voltaDoHub(sub: string, conta: string, desafio: string): Promise<string> {
    if ((await this.db.query("select 1 from auth.identities where provider = 'custom:hub' and provider_id = $1", [sub])).rows.length === 0) {
      await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [conta, sub]);
    }
    const codigo = randomUUID();
    await this.db.query("insert into auth.flow_state (user_id, auth_code) values ($1, $2)", [conta, codigo]);
    this.fluxos.set(codigo, { desafio, usuario: conta, em: this.agora });
    return codigo;
  }
}

const abrir = async (s: Server) => {
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", () => ok()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const ponte = (buscar: (url: string, init: RequestInit) => Promise<Response>) =>
  createServer(async (req, res) => {
    const partes: Buffer[] = [];
    for await (const p of req) partes.push(p as Buffer);
    const corpo = Buffer.concat(partes).toString("utf8");
    const r = await buscar(`http://projeto.invalid${req.url}`, { method: req.method!, headers: req.headers as Record<string, string>, ...(corpo ? { body: corpo } : {}) });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(await r.text());
  });

describe("o servidor do sistema sobre o banco de verdade", { timeout: 30_000 }, () => {
  const time = { "x-chave-local": "chave-a" };
  const NOVA = `$2a$10$${"n".repeat(53)}`;
  let hub: PGlite, sis: PGlite, auth: AuthDoSistema, app: ReturnType<typeof criarSistema>;
  let web = "";
  const servidores: Server[] = [];
  let hubNoAr = true;
  let pessoa: string;

  beforeAll(async () => {
    [hub, sis] = await Promise.all([novoBanco("hub"), bancoComConvivencia()]);
    auth = new AuthDoSistema(sis);
    const doHub = new HubDeMentira(hub);
    const pontes = [ponte((u, i) => auth.buscar(u, i)), ponte((u, i) => (hubNoAr ? doHub.buscar(u, i) : Promise.resolve(resposta(503, {}))))];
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
    hubNoAr = true;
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
  const post = async (caminho: string, json: unknown, cabecalhos: Record<string, string> = time) => {
    const v = await new Navegador().ir(`${web}${caminho}`, { metodo: "POST", json, cabecalhos });
    return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
  };
  const aviso = () => post("/api/hub/aviso", { hub_sub: pessoa }, { authorization: "Bearer do-hub" });
  const contas = () => um<number>(sis, "select count(*)::int from auth.users");
  const antiga = async (nav = new Navegador()) => ({ nav, v: await nav.ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "velha@exemplo.test", senha: "antiga" } }) });
  async function comecarPeloHub(conta: string) {
    const nav = new Navegador();
    const v = await nav.ir(`${web}/entrar`, { pararEm: () => true });
    const codigo = await auth.voltaDoHub(pessoa, conta, new URL(v.destino!).searchParams.get("code_challenge")!);
    return () => nav.ir(`${web}/auth/retorno?code=${codigo}`);
  }
  async function contaVelha(): Promise<string> {
    const id = await um<string>(sis, "insert into auth.users (email, encrypted_password) values ('velha@exemplo.test', '$2a$10$antiga') returning id");
    await sis.query("insert into perfis (id, nick) values ($1, 'velha_teste')", [id]);
    await sis.query("insert into registros (dono, texto) values ($1, 'registro da velha')", [id]);
    await dar(id);
    await conceder();
    expect((await aviso()).status).toBe(200);
    return id;
  }

  it("pessoa nova: o aviso cria a conta, com a senha que o Auth sorteia, e ela entra pelo Hub; repetir o aviso não cria outra", async () => {
    await dar(null);
    await conceder();
    const r = await aviso();
    expect(r.status, JSON.stringify(r.corpo)).toBe(200);
    expect(await contas()).toBe(1);
    const conta = await um<string>(sis, "select id from auth.users");
    expect(await um(sis, "select encrypted_password <> '' from auth.users")).toBe(true); // é assim que o Auth a deixa
    expect(await um(sis, "select public.situacao_da_conta($1)", [conta])).toBe("virou");
    expect((await aviso()).status).toBe(200);
    expect(await contas()).toBe(1);
    await sis.query("insert into registros (dono, texto) values ($1, 'registro da nova')", [conta]);
    expect((await (await comecarPeloHub(conta))()).texto).toContain("registro da nova");
  });

  it("a virada inteira, da liberação à saída, pelas rotas do servidor", async () => {
    const conta = await contaVelha();
    expect((await antiga()).v.texto).toContain("registro da velha");
    expect((await post("/local/grupo/liberar", { user_id: conta })).status).toBe(200);
    const semSenha = await (await comecarPeloHub(conta))();
    expect(semSenha.texto).toContain("falta criar a senha nova");
    const aberta = await antiga();
    expect(aberta.v.texto).toContain("registro da velha"); // parou no meio: nada mudou
    expect(await um(sis, "select public.confirmar_senha_nova($1, $2, $3)", [conta, pessoa, NOVA])).toBe("confirmada");
    expect((await (await comecarPeloHub(conta))()).texto).toContain("registro da velha");
    expect((await aberta.nav.ir(`${web}/api/dados`)).status).toBe(401);
    expect((await antiga()).v.status).toBe(401);
    await retirarNoHub();
    expect((await post("/local/grupo/tirar", { user_id: conta })).corpo.resultado).toBe("bloqueada"); // o aviso ainda não tinha chegado
    expect(await um(sis, "select banned_until > now() from auth.users")).toBe(true);
  });

  it("duas entradas ao mesmo tempo: a que perdeu a sessão ouve 'entre de novo', não que entrou", async () => {
    const conta = await contaVelha();
    await post("/local/grupo/liberar", { user_id: conta });
    await um(sis, "select public.confirmar_senha_nova($1, $2, $3)", [conta, pessoa, NOVA]);
    // A segunda já tem o token quando a primeira conclui a virada, que encerra as outras sessões.
    const segunda = await comecarPeloHub(conta);
    const buscar = auth.buscar;
    let uma = true;
    auth.buscar = async (u, i) => {
      if (uma && String(u).includes("/rpc/concluir_virada")) {
        uma = false;
        const primeira = await sis.query<{ id: string }>("insert into auth.sessions (user_id) values ($1) returning id", [conta]);
        await sis.query("insert into hub_sessao (session_id, user_id, hub_sub, metodo) values ($1, $2, $3, 'hub')", [primeira.rows[0]!.id, conta, pessoa]);
        expect(await um(sis, "select public.concluir_virada($1, $2, $3)", [conta, pessoa, primeira.rows[0]!.id])).toBe("virou");
      }
      return buscar(u, i);
    };
    try {
      const v = await segunda();
      expect(v.status).toBe(403);
      expect(v.texto).toContain("entre de novo");
    } finally {
      auth.buscar = buscar;
    }
  });

  it("retirada no Hub de quem saiu do grupo bloqueado: o aviso pede a atenção do time, também se a ligação foi apagada", async () => {
    for (const apagar of [false, true]) {
      await sis.exec("delete from auth.users");
      await hub.exec("delete from contas_ligadas; delete from acessos");
      await dar(null);
      await conceder();
      await aviso();
      const conta = await um<string>(sis, "select id from auth.users");
      expect((await post("/local/grupo/tirar", { user_id: conta })).corpo.resultado).toBe("espera_senha");
      await retirarNoHub();
      if (apagar) await hub.exec("delete from contas_ligadas");
      const r = await aviso();
      expect(r.status).toBe(200);
      expect(r.corpo.atencao, String(apagar)).toMatch(/já estava bloqueada.*liberar de novo/);
      await um(sis, "select public.trocar_senha_pelo_time($1, $2)", [conta, NOVA]);
      expect(await um(sis, "select banned_until > now() from auth.users"), String(apagar)).toBe(true);
    }
  });

  it("conta com outra entrada social: liberar recusa dizendo o motivo, e a lista do grupo mostra quem ficou impedido", async () => {
    const conta = await contaVelha();
    const google = () => sis.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'google', 'g1')", [conta]);
    await google();
    const r = await post("/local/grupo/liberar", { user_id: conta });
    expect(r.status).toBe(409);
    expect(r.corpo).toMatchObject({ resultado: "entrada_social", motivo: expect.stringContaining("outra entrada social") });
    await sis.exec("delete from auth.identities where provider = 'google'");
    expect((await post("/local/grupo/liberar", { user_id: conta })).status).toBe(200);
    await google();
    const lista = JSON.parse((await new Navegador().ir(`${web}/local/grupo`, { cabecalhos: time })).texto) as { pessoas: Obj[] };
    expect(lista.pessoas).toEqual([expect.objectContaining({ user_id: conta, estado: "liberado", impedimento: "entrada_social" })]);
    expect((await new Navegador().ir(`${web}/local/grupo`)).status).toBe(401);
  });
});