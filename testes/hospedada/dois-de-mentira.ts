// Dois Supabase hospedados de MENTIRA, um fazendo o Hub e o outro o sistema, ligados por uma rede de mentira.
// Os bancos são PGlite com as migrações de verdade; o Auth é imitado a partir do código v2.200.0.
// Prova que o roteiro decide certo. NÃO prova que o hospedado responde assim: é isso que o teste vai ver.
import { createHash, randomUUID, webcrypto } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { tratar } from "../../prova-hospedada/dois-projetos/funcao/index.ts";
import { SupabaseDeMentira } from "./auth-de-mentira.ts";

type Obj = Record<string, unknown>;
export const HUB = "https://hub.invalid";
export const SISTEMA = "https://sistema.invalid";
const SITE = "http://localhost:3000";
const resposta = (status: number, corpo: unknown) => new Response(corpo === null ? null : JSON.stringify(corpo), { status });
const ir = (para: string) => new Response(null, { status: 302, headers: { location: para } });
const b64 = (v: string | Uint8Array) => Buffer.from(v).toString("base64url");
const declaracoes = (cab: Headers) => JSON.parse(Buffer.from((cab.get("authorization") ?? "").split(".")[1] ?? "e30", "base64url").toString()) as Obj;
const desafioDe = (v: string) => createHash("sha256").update(v).digest("base64url");

interface Autorizacao {
  cliente: string;
  volta: string;
  state: string;
  nonce: string | null;
  desafio: string | null;
  usuario?: string;
  codigo?: string;
}

/** A rede: leva cada pedido ao projeto certo. Projeto apagado não responde. */
export class Rede {
  hub!: HubDeMentira;
  sistema!: SistemaDeMentira;
  hubNoAr = true;
  chamadasDeFuncao = 0;
  readonly passou: string[] = [];
  /** Tropeço plantado: se devolver uma resposta, ela vale no lugar da verdadeira. */
  tropeco: ((url: URL, init: RequestInit) => Response | null) | null = null;
  buscar = async (endereco: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(endereco);
    const plantada = this.tropeco?.(url, init);
    if (plantada) return plantada;
    const alvo = url.origin === HUB ? this.hub : url.origin === SISTEMA ? this.sistema : null;
    if (!alvo || (alvo === this.hub && !this.hubNoAr)) throw new TypeError("fetch failed");
    if (!url.pathname.startsWith("/functions/v1/")) return alvo.buscar(endereco, init);
    this.chamadasDeFuncao++;
    const r = await tratar(new Request(endereco, init), alvo.amb, this.buscar);
    if (url.pathname.endsWith("/pacote")) this.passou.push(await r.clone().text());
    return r;
  };
}

export class HubDeMentira extends SupabaseDeMentira {
  servidorOAuth = true;
  assimetrica = true;
  /** Defeito plantado: o token de identidade sai assinado com outra chave. */
  assinaturaErrada = false;
  /** O que o token de identidade diz de si: com que algoritmo e com qual chave foi assinado. */
  cabecalho = { alg: "ES256", kid: "k1" };
  /** Defeito plantado: o Hub entrega o token, mas sem o token de identidade. */
  semIdentidade = false;
  private readonly clientes = new Map<string, { segredo: string; voltas: string[] }>();
  private readonly pedidos = new Map<string, Autorizacao>();
  private par?: webcrypto.CryptoKeyPair;

  constructor(db: PGlite) {
    super(db);
    this.amb = { url: HUB, publica: "sb_hub_p", secreta: "sb_hub_s", agora: () => this.agora };
  }
  override buscar = async (endereco: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(endereco);
    const cab = new Headers(init.headers);
    const servico = cab.get("apikey") === this.amb.secreta;
    const rota = url.pathname;
    try {
      if (rota.startsWith("/rest/v1/rpc/") && !servico) return await this.porta(url, JSON.parse(String(init.body)) as Obj);
      if (rota === "/auth/v1/oauth/token") return await this.trocar(cab, new URLSearchParams(String(init.body)));
      const corpo = init.body ? (JSON.parse(String(init.body)) as Obj) : {};
      if (rota.startsWith("/rest/v1/")) return await this.dados(url, init.method ?? "GET", corpo, cab, servico);
      return await this.doHub(url, init.method ?? "GET", corpo, cab, servico);
    } catch (e) {
      return resposta(500, { message: (e as Error).message });
    }
  };
  /** As portas dos sistemas: qualquer um chama, com a chave do sistema. */
  private async porta(url: URL, corpo: Obj): Promise<Response> {
    const nomes = Object.keys(corpo);
    const r = await this.db.query<{ r: unknown }>(`select to_jsonb(public.${url.pathname.split("/").pop()}(${nomes.map((n, i) => `${n} => $${i + 1}`).join(",")})) as r`, Object.values(corpo));
    return resposta(200, r.rows[0]!.r);
  }
  private async chaves() {
    return (this.par ??= (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair);
  }
  private async doHub(url: URL, metodo: string, corpo: Obj, cab: Headers, servico: boolean): Promise<Response> {
    const rota = url.pathname.replace("/auth/v1", "");
    const q = url.searchParams;
    if (rota === "/.well-known/openid-configuration") {
      const e = `${HUB}/auth/v1`;
      return resposta(200, { issuer: e, authorization_endpoint: `${e}/oauth/authorize`, token_endpoint: `${e}/oauth/token`, jwks_uri: `${e}/.well-known/jwks.json`, userinfo_endpoint: `${e}/oauth/userinfo` });
    }
    if (rota === "/.well-known/jwks.json") return resposta(200, { keys: this.assimetrica ? [{ ...(await webcrypto.subtle.exportKey("jwk", (await this.chaves()).publicKey)), kid: "k1", alg: "ES256" }] : [] });
    if (rota.startsWith("/admin/users/") && metodo === "GET" && servico) return resposta(200, (await this.db.query("select id, email from auth.users where id = $1", [rota.split("/").pop()])).rows[0]);
    if (rota.includes("/oauth/") && !this.servidorOAuth) return resposta(404, { msg: "OAuth server is disabled" });
    if (rota === "/admin/oauth/clients" && servico) {
      const id = randomUUID();
      const segredo = `segredo-${randomUUID()}`;
      this.clientes.set(id, { segredo, voltas: corpo.redirect_uris as string[] });
      return resposta(201, { client_id: id, client_secret: segredo });
    }
    if (rota === "/oauth/authorize") {
      const c = this.clientes.get(q.get("client_id")!);
      if (!c?.voltas.includes(q.get("redirect_uri")!)) return resposta(400, { msg: "invalid redirect_uri" });
      const id = randomUUID();
      this.pedidos.set(id, { cliente: q.get("client_id")!, volta: q.get("redirect_uri")!, state: q.get("state")!, nonce: q.get("nonce"), desafio: q.get("code_challenge") });
      return ir(`${SITE}/oauth/consent?authorization_id=${id}`);
    }
    if (rota.startsWith("/oauth/authorizations/")) {
      const usuario = declaracoes(cab).sub as string | undefined;
      const a = this.pedidos.get(rota.split("/")[3]!);
      if (!usuario) return resposta(403, { msg: "authentication required" });
      if (!a) return resposta(404, { msg: "authorization not found" });
      const aprovar = () => {
        a.usuario = usuario;
        a.codigo = randomUUID();
        return resposta(200, { redirect_url: `${a.volta}?code=${a.codigo}&state=${a.state}` });
      };
      if (metodo === "GET") {
        const ja = await this.db.query("select 1 from auth.oauth_consents where user_id = $1 and client_id = $2 and revoked_at is null", [usuario, a.cliente]);
        return ja.rows.length ? aprovar() : resposta(200, { authorization_id: rota.split("/")[3] });
      }
      if (corpo.action === "deny") return resposta(200, { redirect_url: `${a.volta}?error=access_denied&error_description=User+denied+the+request&state=${a.state}` });
      await this.db.query("insert into auth.oauth_consents (user_id, client_id) values ($1, $2)", [usuario, a.cliente]);
      return aprovar();
    }
    return this.auth(url, metodo, corpo, cab, servico);
  }
  private async trocar(cab: Headers, f: URLSearchParams): Promise<Response> {
    const [id, segredo] = Buffer.from((cab.get("authorization") ?? "").replace("Basic ", ""), "base64").toString().split(":");
    if (this.clientes.get(id!)?.segredo !== segredo) return resposta(401, { msg: "invalid client credentials" });
    const a = [...this.pedidos.values()].find((x) => x.codigo === f.get("code"));
    if (!a?.usuario || a.cliente !== id || (a.desafio && desafioDe(f.get("code_verifier") ?? "") !== a.desafio)) return resposta(400, { msg: "invalid code" });
    delete a.codigo;
    if (this.ganchoLigado) {
      const r = await this.db.query<{ g: { error?: { http_code: number; message: string } } }>("select public.gancho_token($1::jsonb) as g", [JSON.stringify({ user_id: a.usuario, client_id: id, claims: { sub: a.usuario, client_id: id } })]);
      const e = r.rows[0]!.g.error;
      if (e) return resposta(e.http_code, { code: e.http_code, msg: e.message });
    }
    const email = (await this.db.query<{ email: string }>("select email from auth.users where id = $1", [a.usuario])).rows[0]!.email;
    if (this.semIdentidade) return resposta(200, { access_token: "x" });
    const texto = `${b64(JSON.stringify(this.cabecalho))}.${b64(JSON.stringify({ iss: `${HUB}/auth/v1`, aud: id, sub: a.usuario, email, email_verified: true, ...(a.nonce ? { nonce: a.nonce } : {}) }))}`;
    const chave = this.assinaturaErrada ? ((await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair) : await this.chaves();
    const s = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, chave.privateKey, Buffer.from(texto));
    return resposta(200, { access_token: "x", id_token: `${texto}.${b64(new Uint8Array(s))}` });
  }
}

export class SistemaDeMentira extends SupabaseDeMentira {
  ligacaoManual = true;
  /** Defeito plantado: a troca com o Hub falha por outro motivo quando o e-mail é este. */
  trocaFalhaPara: string | null = null;
  private readonly idas = new Map<string, { desafio: string; ligar?: string }>();

  constructor(
    db: PGlite,
    private readonly rede: Rede,
  ) {
    super(db);
    this.amb = { url: SISTEMA, publica: "sb_sis_p", secreta: "sb_sis_s", agora: () => this.agora, dormir: async (ms) => void (this.agora += ms) };
  }
  protected override async auth(url: URL, metodo: string, corpo: Obj, cab: Headers, servico: boolean): Promise<Response> {
    const rota = url.pathname.replace("/auth/v1", "");
    const q = url.searchParams;
    if (rota === "/authorize" || rota === "/user/identities/authorize") {
      if (!this.provedor || q.get("provider") !== this.provedor.identifier) return resposta(400, { msg: "Unsupported provider" });
      const ligar = rota === "/authorize" ? undefined : (declaracoes(cab).sub as string);
      if (ligar && !this.ligacaoManual) return resposta(404, { msg: "Manual linking is disabled" });
      const state = randomUUID();
      this.idas.set(state, { desafio: q.get("code_challenge")!, ...(ligar ? { ligar } : {}) });
      const para = `${HUB}/auth/v1/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: String(this.provedor.client_id), redirect_uri: `${SISTEMA}/auth/v1/callback`, scope: "openid email profile", state })}`;
      return ligar ? resposta(200, { url: para }) : ir(para);
    }
    if (rota === "/callback") return this.volta(q);
    return super.auth(url, metodo, corpo, cab, servico);
  }
  private async volta(q: URLSearchParams): Promise<Response> {
    const erro = (codigo: string, texto: string) => ir(`${SITE}?${new URLSearchParams({ error: codigo, error_code: codigo, error_description: texto })}`);
    const ida = this.idas.get(q.get("state")!)!;
    if (q.get("error")) return erro(q.get("error")!, q.get("error_description") ?? "");
    const t = await this.rede.buscar(`${HUB}/auth/v1/oauth/token`, { method: "POST", headers: { authorization: `Basic ${Buffer.from(`${String(this.provedor!.client_id)}:${String(this.provedor!.client_secret)}`).toString("base64")}` }, body: new URLSearchParams({ grant_type: "authorization_code", code: q.get("code")! }).toString() });
    const identidade = t.ok ? ((await t.json()) as { id_token?: string }).id_token : undefined;
    const pessoa = identidade ? (JSON.parse(Buffer.from(identidade.split(".")[1]!, "base64url").toString()) as { sub: string; email: string }) : null;
    if (!pessoa || pessoa.email === this.trocaFalhaPara) return erro("unexpected_failure", "Unable to exchange external code");
    let usuario = (await this.db.query<{ user_id: string }>("select user_id from auth.identities where provider = 'custom:hub' and provider_id = $1", [pessoa.sub])).rows[0]?.user_id;
    if (!usuario) {
      usuario = ida.ligar ?? (await this.db.query<{ id: string }>("select id from auth.users where email = $1", [pessoa.email])).rows[0]?.id;
      if (!usuario) return erro("signup_disabled", "Signups not allowed for this instance");
      try {
        await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [usuario, pessoa.sub]);
      } catch {
        return erro("unexpected_failure", "Error creating identity");
      }
    }
    const codigo = randomUUID();
    await this.db.query("insert into auth.flow_state (user_id, auth_code) values ($1, $2)", [usuario, codigo]);
    this.fluxos.set(codigo, { desafio: ida.desafio, usuario, em: this.agora });
    return ir(`${SITE}?code=${codigo}`);
  }
}
