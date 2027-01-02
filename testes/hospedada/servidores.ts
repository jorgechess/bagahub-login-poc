// Para os ensaios que ligam os servidores de verdade ao SQL de verdade: um Supabase local de mentira, por HTTP.
// - A API de dados executa cada pedido com o papel certo (service_role, authenticated ou anon) e com as declarações do
//   token. Uma permissão que falte na migração aparece aqui como aparece no ar.
// - O Auth é imitado a partir do código v2.200.0 (internal/api/{token,user,mfa,admin}.go, internal/models/{user,
//   sessions}.go, internal/tokens/service.go). O bcrypt é de verdade. NÃO prova que o Auth responde assim.
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import type { PGlite } from "@electric-sql/pglite";

type Obj = Record<string, unknown>;
const resposta = (status: number, corpo: unknown) => new Response(corpo === null ? null : JSON.stringify(corpo), { status });
const ir = (para: string) => new Response(null, { status: 302, headers: { location: para } });
const lit = (v: unknown) => (v === null || v === undefined ? "null" : `'${(typeof v === "object" ? JSON.stringify(v) : String(v)).replace(/'/g, "''")}'`);
const token = (dados: Obj) => ["x", Buffer.from(JSON.stringify(dados)).toString("base64url"), "y"].join(".");
const declaracoes = (cab: Headers): Obj => {
  const partes = (cab.get("authorization") ?? "").replace(/^Bearer /, "").split(".");
  return partes.length === 3 ? (JSON.parse(Buffer.from(partes[1]!, "base64url").toString()) as Obj) : {};
};

export const abrir = async (s: Server): Promise<string> => {
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", () => ok()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
export const ponte = (buscar: (url: string, init: RequestInit) => Promise<Response>) =>
  createServer(async (req, res) => {
    const partes: Buffer[] = [];
    for await (const p of req) partes.push(p as Buffer);
    const corpo = Buffer.concat(partes).toString("utf8");
    const r = await buscar(`http://projeto.invalid${req.url}`, { method: req.method!, headers: req.headers as Record<string, string>, ...(corpo ? { body: corpo } : {}) });
    const local = r.headers.get("location");
    res.writeHead(r.status, { "content-type": "application/json", ...(local ? { location: local } : {}) });
    res.end(await r.text());
  });

/** O código que o aplicativo do celular mostraria para uma chave. */
export const codigoDaChave = (chave: string) => String(parseInt(createHash("sha256").update(chave).digest("hex").slice(0, 10), 16) % 1_000_000).padStart(6, "0");

/** A chave que a página mostrou, sem os espaços com que ela a separa em grupos. */
export const chaveDaPagina = (html: string) => /id="chave"[^>]*>([^<]+)</.exec(html)![1]!.replace(/\s/g, "");

interface PedidoOAuth {
  cliente: string;
  volta: string;
  state: string;
  usuario?: string;
  codigo?: string;
}

export class SupabaseLocal {
  /** Endereço da ponte deste Supabase. No Hub, `web` é a página do Hub (para onde vai o consentimento). */
  api = "";
  web = "";
  noAr = true;
  /** A função que o Auth chama a cada token. Nula = nenhum gancho ligado. */
  gancho: string | null = "public.gancho_token";
  /** Os e-mails que o Auth mandou. */
  readonly caixa: { para: string; token: string; tipo: string }[] = [];
  /** Para o ensaio do pacote: cadastro público aberto, provedor que precisa estar cadastrado, e trocar a senha encerra as outras sessões. */
  comoNoAr = false;
  private readonly linksMandados = new Map<string, { usuario: string; tipo: string; desafio?: string }>();
  /** Os esquemas que a API de dados entrega. Os outros ela recusa, com 406. */
  expostos = ["public"];
  /** O corte de linhas por pedido, que a API de dados faz sem avisar (max_rows). */
  maximoDeLinhas = 1000;
  /** Deixa um teste interferir: se devolver uma resposta, ela vale no lugar da verdadeira. */
  tropeco: ((caminho: string, corpo: Obj) => Response | null | Promise<Response | null>) | null = null;
  /** Só no sistema: o Hub que ele aceita como forma de entrar. */
  hub: { auth: SupabaseLocal; cliente: string; volta: string } | null = null;
  private readonly fluxos = new Map<string, { desafio: string; usuario: string; metodo?: string }>();
  private readonly idas = new Map<string, { desafio: string; volta: string; ligar?: string }>();
  private readonly renovacoes = new Map<string, { sessao: string; usuario: string; amr: Obj[] }>();
  private readonly pedidos = new Map<string, PedidoOAuth>();

  constructor(
    readonly db: PGlite,
    private readonly servico = "sb_s",
  ) {}

  buscar = async (endereco: string, init: RequestInit = {}): Promise<Response> => {
    if (!this.noAr) return resposta(503, {});
    const url = new URL(endereco);
    const cab = new Headers(init.headers);
    const corpo = init.body ? (JSON.parse(String(init.body)) as Obj) : {};
    try {
      const plantada = await this.tropeco?.(url.pathname, corpo);
      if (plantada) return plantada;
      if (url.pathname.startsWith("/rest/v1/")) return await this.dados(url, init.method ?? "GET", corpo, cab);
      return await this.auth(url.pathname.replace("/auth/v1", ""), url.searchParams, init.method ?? "GET", corpo, cab, cab.get("apikey") === this.servico);
    } catch (e) {
      const { code, message, hint } = e as { code?: string; message: string; hint?: string };
      return resposta(code?.startsWith("PT") ? Number(code.slice(2)) : code === "42501" ? 403 : ["23514", "23505", "22P02", "28000"].includes(code ?? "") ? 400 : 500, { code, message, hint: hint ?? null });
    }
  };

  private async dados(url: URL, metodo: string, corpo: Obj, cab: Headers): Promise<Response> {
    const alvo = url.pathname.replace("/rest/v1/", "");
    const esquema = cab.get(metodo === "GET" ? "accept-profile" : "content-profile") ?? "public";
    if (!this.expostos.includes(esquema)) return resposta(406, { code: "PGRST106", message: "Invalid schema" });
    const claims = declaracoes(cab);
    // A chave nova (sb_...) vem só em apikey; a antiga, nos dois. Um token de pessoa em authorization vale mais que a chave.
    const papel = [null, `Bearer ${this.servico}`].includes(cab.get("authorization")) && cab.get("apikey") === this.servico ? "service_role" : claims.sub ? "authenticated" : "anon";
    let sql: string;
    let lista = true;
    if (alvo.startsWith("rpc/")) {
      const f = await this.db.query<{ l: boolean }>("select proretset as l from pg_proc where proname = $1 and pronamespace = $2::regnamespace", [alvo.slice(4), esquema]);
      if (!f.rows[0]) return resposta(404, { message: "função não existe" });
      lista = f.rows[0].l;
      sql = `select to_jsonb(r) as r from ${esquema}.${alvo.slice(4)}(${Object.entries(corpo).map(([n, v]) => `${n} => ${lit(v)}`).join(",")}) r`;
    } else {
      const q = [...url.searchParams].filter(([k]) => !["select", "order", "limit", "offset", "on_conflict"].includes(k));
      const onde = q.map(([chave, v]) => {
        const k = chave.replace(/^([a-z_]+)->>([a-z_]+)$/, "($1->>'$2')"); // campo dentro de um jsonb, como a API de dados aceita
        if (v === "is.null" || v === "not.is.null") return `${k} ${v === "is.null" ? "is null" : "is not null"}`;
        const [, op, valor] = /^([a-z]+)\.([\s\S]*)$/.exec(v)!;
        return op === "eq" ? `${k}::text = ${lit(valor)}` : `${k} ${{ ilike: "ilike", lt: "<", lte: "<=", gt: ">" }[op!]!} ${lit(valor)}`;
      });
      const filtro = onde.length ? `where ${onde.join(" and ")}` : "";
      if (metodo === "GET") {
        const ordem = url.searchParams.get("order");
        const limite = url.searchParams.get("limit");
        sql = `select ${url.searchParams.get("select") ?? "*"} from ${esquema}.${alvo} ${filtro} ${ordem ? `order by ${ordem.replace(/\./g, " ")}` : ""} limit ${Math.min(Number(limite ?? Infinity), this.maximoDeLinhas)} ${url.searchParams.get("offset") ? `offset ${Number(url.searchParams.get("offset"))}` : ""}`;
      } else if (metodo === "POST") {
        const c = Object.keys(corpo);
        const conflito = url.searchParams.get("on_conflict");
        sql = `insert into ${esquema}.${alvo} (${c.join(",")}) values (${c.map((k) => lit(corpo[k])).join(",")}) ${conflito ? `on conflict (${conflito}) do update set ${c.map((x) => `${x} = excluded.${x}`).join(",")}` : ""} returning *`;
      } else if (metodo === "PATCH") sql = `update ${esquema}.${alvo} set ${Object.entries(corpo).map(([k, v]) => `${k} = ${lit(v)}`).join(",")} ${filtro} returning *`;
      else sql = `delete from ${esquema}.${alvo} ${filtro} returning *`;
    }
    const linhas = await this.db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await tx.exec(`set local role ${papel}`);
      return (await tx.query<Obj>(sql)).rows;
    });
    if (!alvo.startsWith("rpc/")) return resposta(200, linhas);
    return resposta(200, lista ? linhas.map((l) => l.r) : (linhas[0]?.r ?? null));
  }

  private um = async <T>(sql: string, p: unknown[] = []) => Object.values((await this.db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T | undefined;

  /** Emite um token. Sessão nova é criada, o gancho decide, e a recusa a desfaz, como numa transação só. */
  private async emitir(usuario: string, metodo: string, sessao: string, amr: Obj[], cliente?: string): Promise<{ r: Response; claims?: Obj }> {
    if (await this.um<boolean>("select coalesce(banned_until > now(), false) from auth.users where id = $1", [usuario])) return { r: resposta(400, { error_code: "user_banned", msg: "User is banned" }) };
    const nova = metodo !== "token_refresh" && metodo !== "totp";
    if (nova) await this.db.query("insert into auth.sessions (id, user_id, oauth_client_id) values ($1, $2, $3)", [sessao, usuario, cliente ?? null]);
    const aal = await this.um<string>("select aal from auth.sessions where id = $1", [sessao]);
    const claims: Obj = { sub: usuario, role: "authenticated", session_id: sessao, aal, amr, ...(cliente ? { client_id: cliente } : {}) };
    const g = this.gancho === null ? { claims, error: undefined } : (await this.um<{ claims?: Obj; error?: { http_code: number; message: string } }>(`select ${this.gancho}($1::jsonb)`, [JSON.stringify({ user_id: usuario, authentication_method: metodo, claims, ...(cliente ? { client_id: cliente } : {}) })]))!;
    if (g.error) {
      if (nova) await this.db.query("delete from auth.sessions where id = $1", [sessao]);
      return { r: resposta(g.error.http_code, { code: g.error.http_code, msg: g.error.message }) };
    }
    const renovacao = randomUUID();
    this.renovacoes.set(renovacao, { sessao, usuario, amr });
    return { r: resposta(200, { access_token: token(g.claims!), refresh_token: renovacao }), claims: g.claims! };
  }
  private nasce = (usuario: string, metodo: string) => this.emitir(usuario, metodo, randomUUID(), [{ method: metodo, timestamp: Math.floor(Date.now() / 1000) }]);

  /** A volta do Hub ao Auth do sistema: acha ou liga a conta, se o banco deixar, e devolve o código. */
  async voltaDoHub(sub: string, conta: string, desafio: string): Promise<string> {
    if (!(await this.um("select 1 from auth.identities where provider = 'custom:hub' and provider_id = $1", [sub]))) {
      await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [conta, sub]);
    }
    const codigo = randomUUID();
    await this.db.query("insert into auth.flow_state (user_id, auth_code) values ($1, $2)", [conta, codigo]);
    this.fluxos.set(codigo, { desafio, usuario: conta });
    return codigo;
  }

  private async auth(rota: string, q: URLSearchParams, metodo: string, corpo: Obj, cab: Headers, servico: boolean): Promise<Response> {
    const eu = declaracoes(cab) as { sub?: string; session_id?: string; aal?: string };
    const viva = async () => (eu.session_id ? (await this.um("select 1 from auth.sessions where id = $1", [eu.session_id])) === 1 : false);
    if (rota.startsWith("/admin/") && !servico) return resposta(401, { msg: "sem permissão" });
    if (rota === "/admin/users" && metodo === "POST") {
      // Sem senha no pedido, o Auth sorteia uma. Nasce com a identidade "email" e com o app_metadata do pedido.
      const hash = corpo.password_hash ?? bcrypt.hashSync(String(corpo.password || randomUUID()), 4);
      const id = (await this.um<string>("insert into auth.users (id, email, email_confirmed_at, encrypted_password, raw_app_meta_data) values (coalesce($4::uuid, gen_random_uuid()), $1, now(), $2, $3) returning id", [corpo.email, hash, JSON.stringify({ provider: "email", ...(corpo.app_metadata as Obj | undefined) }), corpo.id ?? null]))!;
      await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'email', $2)", [id, id]);
      return resposta(200, { id, email: corpo.email });
    }
    const fatores = /^\/admin\/users\/([^/]+)\/factors$/.exec(rota);
    if (fatores) {
      if (!(await this.um("select 1 from auth.users where id = $1", [fatores[1]]))) return resposta(404, { error_code: "user_not_found" });
      return resposta(200, (await this.db.query("select id, status from auth.mfa_factors where user_id = $1", [fatores[1]])).rows);
    }
    const admin = /^\/admin\/users\/([^/]+)(?:\/factors\/([^/]+))?$/.exec(rota);
    if (admin) {
      if (admin[2]) await this.db.query("delete from auth.mfa_factors where id = $1 and user_id = $2", [admin[2], admin[1]]);
      else if (metodo === "DELETE") await this.db.query("delete from auth.users where id = $1", [admin[1]]);
      else {
        const u = (await this.db.query("select id, email from auth.users where id = $1", [admin[1]])).rows[0];
        return u ? resposta(200, u) : resposta(404, {});
      }
      return resposta(200, {});
    }
    if (rota === "/token") {
      if (q.get("grant_type") === "password") {
        const u = (await this.db.query<{ id: string; h: string | null }>("select id, encrypted_password h from auth.users where email = $1", [corpo.email])).rows[0];
        const senha = String(corpo.password);
        const certa = u?.h?.length === 60 ? bcrypt.compareSync(senha, u.h) : u?.h === `$2a$10$${senha}`;
        return u && certa ? (await this.nasce(u.id, "password")).r : resposta(400, { msg: "Invalid login credentials" });
      }
      if (q.get("grant_type") === "refresh_token") {
        const s = this.renovacoes.get(String(corpo.refresh_token));
        if (!s || !(await this.um("select 1 from auth.sessions where id = $1", [s.sessao]))) return resposta(400, { error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" });
        return (await this.emitir(s.usuario, "token_refresh", s.sessao, s.amr)).r;
      }
      const f = this.fluxos.get(String(corpo.auth_code));
      if (!f || !(await this.um("select 1 from auth.flow_state where auth_code = $1", [corpo.auth_code]))) return resposta(404, { error_code: "flow_state_not_found", msg: "invalid flow state" });
      if (createHash("sha256").update(String(corpo.code_verifier)).digest("base64url") !== f.desafio) return resposta(400, { msg: "bad verifier" });
      const { r } = await this.nasce(f.usuario, f.metodo ?? "oauth");
      if (r.ok) await this.db.query("delete from auth.flow_state where auth_code = $1", [corpo.auth_code]);
      return r;
    }
    if (rota === "/settings") return resposta(200, { disable_signup: !this.comoNoAr, external: { email: true } });
    if (rota === "/health") return resposta(200, { version: "imitado" });
    if (rota.startsWith("/admin/custom-providers")) {
      if (metodo === "DELETE") await this.db.query("delete from auth.custom_oauth_providers where identifier = $1", [rota.split("/")[3]]);
      else await this.db.query("insert into auth.custom_oauth_providers (identifier) values ($1)", [corpo.identifier]);
      return resposta(200, {});
    }
    // O link no e-mail. Quem não tem conta ganha uma. Com PKCE, o fim é um código; sem, os tokens vêm no endereço.
    if (rota === "/otp") {
      let id = await this.um<string>("select id from auth.users where email = $1", [corpo.email]);
      const tipo = id ? "magiclink" : "signup";
      if (!id) {
        id = (await this.um<string>("insert into auth.users (email, encrypted_password) values ($1, '') returning id", [corpo.email]))!;
        await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'email', $2)", [id, id]);
      }
      const t = randomUUID();
      this.linksMandados.set(t, { usuario: id, tipo, ...(corpo.code_challenge ? { desafio: String(corpo.code_challenge) } : {}) });
      this.caixa.push({ para: String(corpo.email), token: t, tipo });
      return resposta(200, {});
    }
    if (rota === "/verify") {
      const l = this.linksMandados.get(q.get("token")!);
      this.linksMandados.delete(q.get("token")!);
      const volta = q.get("redirect_to")!;
      if (!l) return ir(`${volta}?error=access_denied&error_code=otp_expired`);
      await this.db.query("update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()), last_sign_in_at = now() where id = $1", [l.usuario]);
      if (l.desafio) {
        const codigo = randomUUID();
        await this.db.query("insert into auth.flow_state (user_id, auth_code) values ($1, $2)", [l.usuario, codigo]);
        this.fluxos.set(codigo, { desafio: l.desafio, usuario: l.usuario, metodo: "magiclink" });
        return ir(`${volta}?code=${codigo}`);
      }
      const { r } = await this.nasce(l.usuario, "otp");
      const c = (await r.json()) as { access_token?: string; refresh_token?: string; msg?: string };
      return ir(c.access_token ? `${volta}#access_token=${c.access_token}&refresh_token=${c.refresh_token}` : `${volta}?${new URLSearchParams({ error: "access_denied", error_description: c.msg ?? "" })}`);
    }
    if (rota === "/user/identities/authorize") {
      if (!(await viva())) return resposta(403, { error_code: "session_not_found" });
      const state = randomUUID();
      this.idas.set(state, { desafio: q.get("code_challenge")!, volta: q.get("redirect_to")!, ligar: eu.sub! });
      return resposta(200, { url: `${this.hub!.auth.api}/auth/v1/oauth/authorize?${new URLSearchParams({ client_id: this.hub!.cliente, redirect_uri: this.hub!.volta, state })}` });
    }
    // O sistema como cliente do Hub.
    if (rota === "/authorize") {
      const state = randomUUID();
      this.idas.set(state, { desafio: q.get("code_challenge")!, volta: q.get("redirect_to")! });
      return ir(`${this.hub!.auth.api}/auth/v1/oauth/authorize?${new URLSearchParams({ client_id: this.hub!.cliente, redirect_uri: this.hub!.volta, state })}`);
    }
    if (rota === "/callback") {
      const ida = this.idas.get(q.get("state")!)!;
      const erro = (t: string) => ir(`${ida.volta}?${new URLSearchParams({ error: "server_error", error_description: t })}`);
      const pessoa = q.get("code") ? await this.hub!.auth.trocarNoHub(q.get("code")!, this.hub!.cliente) : null;
      if (!pessoa) return erro("Unable to exchange external code");
      if (this.comoNoAr && !(await this.um("select 1 from auth.custom_oauth_providers where identifier = 'custom:hub'"))) return erro("Unsupported provider");
      const conta = ida.ligar ?? (await this.um<string>("select user_id from auth.identities where provider = 'custom:hub' and provider_id = $1", [pessoa.sub])) ?? (await this.um<string>("select id from auth.users where email = $1", [pessoa.email]));
      if (!conta && this.comoNoAr) {
        // Cadastro aberto: a conta e a identidade nascem na mesma transação, ou nenhuma das duas.
        try {
          await this.db.transaction(async (tx) => {
            const id = (await tx.query<{ id: string }>("insert into auth.users (email, email_confirmed_at) values ($1, now()) returning id", [pessoa.email])).rows[0]!.id;
            await tx.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [id, pessoa.sub]);
          });
          return erro("a conta nasceu");
        } catch {
          return erro("Database error saving new user");
        }
      }
      if (!conta) return erro("Signups not allowed for this instance");
      try {
        return ir(`${ida.volta}?code=${await this.voltaDoHub(pessoa.sub, conta, ida.desafio)}`);
      } catch {
        return erro("Error creating identity");
      }
    }
    // O Hub como servidor OAuth.
    if (rota === "/oauth/authorize") {
      const id = randomUUID();
      this.pedidos.set(id, { cliente: q.get("client_id")!, volta: q.get("redirect_uri")!, state: q.get("state")! });
      await this.db.query("insert into auth.oauth_authorizations (authorization_id, client_id) values ($1, $2)", [id, q.get("client_id")]);
      return ir(`${this.web}/oauth/consent?authorization_id=${id}`);
    }
    // Daqui em diante, só com sessão viva.
    if (!(await viva())) return resposta(403, { error_code: "session_not_found" });
    const pedido = /^\/oauth\/authorizations\/([^/]+)/.exec(rota);
    if (pedido) {
      const a = this.pedidos.get(pedido[1]!);
      if (!a) return resposta(404, { msg: "authorization not found" });
      const aprovar = () => {
        a.usuario = eu.sub!;
        a.codigo = randomUUID();
        return resposta(200, { redirect_url: `${a.volta}?code=${a.codigo}&state=${a.state}` });
      };
      if (metodo === "GET") return (await this.um("select 1 from auth.oauth_consents where user_id = $1 and client_id = $2 and revoked_at is null", [eu.sub, a.cliente])) ? aprovar() : resposta(200, { authorization_id: pedido[1], client: { id: a.cliente } });
      if (corpo.action !== "approve") return resposta(200, { redirect_url: `${a.volta}?error=access_denied&state=${a.state}` });
      await this.db.query("insert into auth.oauth_consents (user_id, client_id) values ($1, $2)", [eu.sub, a.cliente]);
      return aprovar();
    }
    if (rota === "/user" && metodo === "GET") {
      const i = await this.db.query<Obj>("select id, id as identity_id, provider, provider_id, jsonb_build_object('sub', provider_id) as identity_data from auth.identities where user_id = $1", [eu.sub]);
      const f = await this.db.query<Obj>("select id, status, factor_type, created_at from auth.mfa_factors where user_id = $1 order by created_at", [eu.sub]);
      return resposta(200, { id: eu.sub, identities: i.rows, factors: f.rows });
    }
    if (rota === "/user" && metodo === "PUT") {
      await this.db.query("update auth.users set encrypted_password = $2 where id = $1", [eu.sub, bcrypt.hashSync(String(corpo.password), 4)]);
      if (this.comoNoAr) await this.db.query("delete from auth.sessions where user_id = $1 and id <> $2", [eu.sub, eu.session_id]);
      return resposta(200, { id: eu.sub });
    }
    if (rota === "/logout") {
      if (q.get("scope") === "local") await this.db.query("delete from auth.sessions where id = $1", [eu.session_id]);
      else await this.db.query("delete from auth.sessions where user_id = $1", [eu.sub]);
      return resposta(204, null);
    }
    const temVerificada = async () => (await this.um("select 1 from auth.mfa_factors where user_id = $1 and status = 'verified'", [eu.sub])) === 1;
    if (rota === "/factors") {
      if ((await temVerificada()) && eu.aal !== "aal2") return resposta(403, { error_code: "insufficient_aal", msg: "AAL2 required to enroll a new factor" });
      const id = (await this.um<string>("insert into auth.mfa_factors (user_id, friendly_name) values ($1, $2) returning id", [eu.sub, corpo.friendly_name]))!;
      return resposta(200, { id, type: "totp", totp: { secret: `CHAVE-${id}`, uri: "otpauth://x" } });
    }
    const fator = /^\/factors\/([^/]+)\/(challenge|verify)$/.exec(rota);
    if (fator) {
      if (!(await this.um("select 1 from auth.mfa_factors where id = $1 and user_id = $2", [fator[1], eu.sub]))) return resposta(404, { error_code: "mfa_factor_not_found" });
      if (fator[2] === "challenge") return resposta(200, { id: randomUUID() });
      if (corpo.code !== codigoDaChave(`CHAVE-${fator[1]}`)) return resposta(422, { error_code: "mfa_verification_failed" });
      await this.db.query("update auth.mfa_factors set status = 'verified' where id = $1", [fator[1]]);
      await this.db.query("update auth.sessions set aal = 'aal2', factor_id = $2 where id = $1", [eu.session_id, fator[1]]);
      await this.db.query("delete from auth.sessions where user_id = $1 and aal is distinct from 'aal2' and oauth_client_id is null", [eu.sub]);
      return (await this.emitir(eu.sub!, "totp", eu.session_id!, [{ method: "totp", timestamp: Math.floor(Date.now() / 1000) }])).r;
    }
    return resposta(404, { msg: `rota não imitada: ${metodo} ${rota}` });
  }

  /** A troca do código do Hub por token, com o gancho do Hub. Null = recusada. */
  private async trocarNoHub(codigo: string, cliente: string): Promise<{ sub: string; email: string } | null> {
    if (!this.noAr) return null;
    const a = [...this.pedidos.values()].find((x) => x.codigo === codigo && x.cliente === cliente);
    if (!a?.usuario) return null;
    delete a.codigo;
    const { claims } = await this.emitir(a.usuario, "oauth_provider/authorization_code", randomUUID(), [{ method: "password" }], cliente);
    return claims ? { sub: a.usuario, email: (await this.um<string>("select email from auth.users where id = $1", [a.usuario]))! } : null;
  }
}
