// Um Supabase hospedado de MENTIRA, para ensaiar a prova hospedada sem projeto: o banco é o PGlite com a
// migração de verdade do sistema; o Auth e a API de dados são os trechos abaixo, escritos a partir do que foi
// lido no código do Auth v2.200.0. Prova que o roteiro decide certo; NÃO prova que o hospedado responde assim.
import { createHash, randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { como } from "../sql/apoio.ts";
import { tratar, type Ambiente } from "../../prova-hospedada/funcao/index.ts";

type Obj = Record<string, unknown>;
const SITE = "http://localhost:3000";
const falsoJwt = (dados: Obj) => ["x", Buffer.from(JSON.stringify(dados)).toString("base64url"), "y"].join(".");
const dadosDe = (cab: Headers) => JSON.parse(Buffer.from((cab.get("authorization") ?? "").split(".")[1] ?? "e30", "base64url").toString()) as Obj;
const resposta = (status: number, corpo: unknown) => new Response(corpo === null ? null : JSON.stringify(corpo), { status });
const ir = (para: string) => new Response(null, { status: 302, headers: { location: para } });

export class SupabaseDeMentira {
  amb: Ambiente & { dormir?: (ms: number) => Promise<void> } = { url: "http://projeto.invalid", publica: "sb_p", secreta: "sb_s", agora: () => this.agora };
  /** Defeito plantado: o Auth não consegue trocar o código com o provedor quando a pessoa é esta. */
  trocaExternaFalhaPara: string | null = null;
  /** O painel: o dono ligou o gancho do token? */
  ganchoLigado = true;
  /** Vida do código de entrada, em ms. */
  vidaDoCodigo = 300_000;
  agora = Date.now();
  provedor: Obj | null = null;
  protected readonly fluxos = new Map<string, { desafio: string; usuario?: string; em: number }>();
  private readonly renovacoes = new Map<string, { sessao: string; usuario: string; metodo: string }>();

  constructor(readonly db: PGlite) {}

  /** O que a função recebe no lugar de fetch. */
  buscar = async (endereco: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(endereco);
    const cab = new Headers(init.headers);
    const corpo = init.body ? (JSON.parse(String(init.body)) as Obj) : {};
    const servico = cab.get("apikey") === this.amb.secreta;
    try {
      if (url.pathname.startsWith("/rest/v1/")) return await this.dados(url, init.method ?? "GET", corpo, cab, servico);
      return await this.auth(url, init.method ?? "GET", corpo, cab, servico);
    } catch (e) {
      const { code, message } = e as { code?: string; message: string };
      return resposta(code?.startsWith("PT") ? Number(code.slice(2)) : 500, { code, message });
    }
  };

  protected async dados(url: URL, metodo: string, corpo: Obj, cab: Headers, servico: boolean): Promise<Response> {
    const alvo = url.pathname.replace("/rest/v1/", "");
    if (alvo.startsWith("rpc/")) {
      if (!servico) return resposta(403, { message: "permission denied" });
      const nomes = Object.keys(corpo);
      const lista = await this.db.query<{ l: boolean }>("select proretset as l from pg_proc where proname = $1 and pronamespace = 'public'::regnamespace", [alvo.slice(4)]);
      if (lista.rows.length === 0) return resposta(404, { message: "função não existe" });
      const r = await this.db.query<{ r: unknown }>(`select to_jsonb(public.${alvo.slice(4)}(${nomes.map((n, i) => `${n} => $${i + 1}`).join(",")})) as r`, Object.values(corpo));
      return resposta(200, lista.rows[0]!.l ? r.rows.map((l) => l.r) : r.rows[0]!.r); // a que devolve várias linhas vem como lista
    }
    const valor = (v: unknown) => (v !== null && typeof v === "object" ? JSON.stringify(v) : v);
    if (metodo === "POST") {
      const conflito = url.searchParams.get("on_conflict");
      for (const linha of (Array.isArray(corpo) ? corpo : [corpo]) as Obj[]) {
        const c = Object.keys(linha);
        await this.db.query(
          `insert into public.${alvo} (${c.join(",")}) values (${c.map((_, i) => `$${i + 1}`).join(",")}) ${conflito ? `on conflict (${conflito}) do update set ${c.map((x) => `${x} = excluded.${x}`).join(",")}` : ""}`,
          Object.values(linha).map(valor),
        );
      }
      return resposta(201, null);
    }
    const filtros = [...url.searchParams].filter(([k]) => k !== "select" && k !== "order");
    const onde = filtros.map(([k, v], i) => `${i ? "and" : "where"} ${k} ${v === "is.null" ? "is null" : `= '${v.replace("eq.", "")}'`}`).join(" ");
    if (metodo === "PATCH") {
      await this.db.query(`update public.${alvo} set ${Object.keys(corpo).map((x, i) => `${x} = $${i + 1}`).join(",")} ${onde}`, Object.values(corpo).map(valor));
      return resposta(204, null);
    }
    if (metodo === "DELETE") {
      await this.db.query(`delete from public.${alvo} ${onde}`);
      return resposta(204, null);
    }
    const sql = `select ${url.searchParams.get("select")} from public.${alvo} ${onde}`;
    if (servico) return resposta(200, (await this.db.query(sql)).rows);
    const r = await como(this.db, "authenticated", dadosDe(cab), sql);
    return r.erro ? resposta(403, { message: r.erro }) : resposta(200, r.linhas);
  }

  protected async emitir(usuario: string, metodo: string, sessao: string, nasceuPor: string): Promise<Response> {
    let claims: Obj = { sub: usuario, role: "authenticated", session_id: sessao, amr: [{ method: nasceuPor, timestamp: Math.floor(this.agora / 1000) }] };
    if (this.ganchoLigado) {
      const r = await this.db.query<{ g: { claims?: Obj; error?: { http_code: number; message: string } } }>("select public.gancho_token($1::jsonb) as g", [JSON.stringify({ user_id: usuario, authentication_method: metodo, claims })]);
      const g = r.rows[0]!.g;
      if (g.error) return resposta(g.error.http_code, { code: g.error.http_code, msg: g.error.message });
      claims = g.claims!;
    }
    if (metodo !== "token_refresh") await this.db.query("insert into auth.sessions (id, user_id) values ($1, $2)", [sessao, usuario]);
    const renovacao = randomUUID();
    this.renovacoes.set(renovacao, { sessao, usuario, metodo: nasceuPor });
    return resposta(200, { access_token: falsoJwt(claims), refresh_token: renovacao });
  }

  protected async auth(url: URL, metodo: string, corpo: Obj, cab: Headers, servico: boolean): Promise<Response> {
    const rota = url.pathname.replace("/auth/v1", "");
    const q = url.searchParams;
    if (rota.startsWith("/admin/") && !servico) return resposta(401, { msg: "sem permissão" });
    if (rota === "/admin/users") {
      // Sem senha no pedido, o Auth SORTEIA uma e a guarda embaralhada (internal/api/admin.go): a conta criada pelo
      // administrador nunca fica com a senha vazia. Também nasce com a identidade "email" e com app_metadata.
      const meta = { provider: "email", providers: ["email"], ...(corpo.app_metadata as Obj | undefined) };
      const r = await this.db.query<{ id: string }>("insert into auth.users (email, email_confirmed_at, encrypted_password, raw_app_meta_data) values ($1, now(), $2, $3) returning id", [corpo.email, `$2a$10$${String(corpo.password ?? randomUUID())}`, JSON.stringify(meta)]);
      const id = r.rows[0]!.id;
      await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'email', $2)", [id, id]);
      return resposta(200, { id });
    }
    if (rota.startsWith("/admin/custom-providers/") && metodo === "DELETE") {
      const havia = this.provedor !== null;
      this.provedor = null;
      return resposta(havia ? 200 : 404, {});
    }
    if (rota === "/admin/custom-providers") {
      if (this.provedor) return resposta(400, { error_code: "conflict" });
      this.provedor = corpo;
      return resposta(201, { id: randomUUID() });
    }
    if (rota === "/authorize") {
      if (!this.provedor || q.get("provider") !== this.provedor.identifier) return resposta(400, { msg: "Unsupported provider" });
      const state = randomUUID();
      this.fluxos.set(state, { desafio: q.get("code_challenge")!, em: this.agora });
      return ir(`${String(this.provedor.authorization_url)}?state=${state}`);
    }
    if (rota === "/callback") {
      const fluxo = this.fluxos.get(q.get("state")!)!;
      const daFuncao = (caminho: string, init: RequestInit) => tratar(new Request(caminho, init), this.amb, this.buscar).then((r) => r.json() as Promise<Obj>);
      const t = await daFuncao(String(this.provedor!.token_url), { method: "POST", body: new URLSearchParams({ code: q.get("code")!, grant_type: "authorization_code" }) });
      const pessoa = await daFuncao(String(this.provedor!.userinfo_url), { headers: { authorization: `Bearer ${String(t.access_token)}` } });
      if (pessoa.sub === this.trocaExternaFalhaPara) return ir(`${SITE}?error=server_error&error_code=unexpected_failure&error_description=Unable+to+exchange+external+code`);
      const achada = await this.db.query<{ user_id: string }>("select user_id from auth.identities where provider = 'custom:hub' and provider_id = $1", [pessoa.sub]);
      let usuario = achada.rows[0]?.user_id;
      if (!usuario) {
        usuario = (await this.db.query<{ id: string }>("select id from auth.users where email = $1", [pessoa.email])).rows[0]?.id;
        if (!usuario) return ir(`${SITE}?error=access_denied&error_code=signup_disabled&error_description=x`);
        try {
          await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [usuario, pessoa.sub]);
        } catch {
          return ir(`${SITE}?error=server_error&error_code=unexpected_failure&error_description=Error+creating+identity`);
        }
      }
      const codigo = randomUUID();
      await this.db.query("insert into auth.flow_state (user_id, auth_code) values ($1, $2)", [usuario, codigo]);
      this.fluxos.set(codigo, { ...fluxo, usuario, em: this.agora });
      return ir(`${SITE}?code=${codigo}`);
    }
    if (rota === "/user" && metodo === "PUT") {
      const { sub } = dadosDe(cab);
      await this.db.query("update auth.users set encrypted_password = $2 where id = $1", [sub, String(corpo.password)]);
      return resposta(200, { id: sub });
    }
    if (rota === "/token" && q.get("grant_type") === "password") {
      const u = await this.db.query<{ id: string }>("select id from auth.users where email = $1 and encrypted_password = $2", [corpo.email, `$2a$10$${String(corpo.password)}`]);
      return u.rows[0] ? this.emitir(u.rows[0].id, "password", randomUUID(), "password") : resposta(400, { msg: "Invalid login credentials" });
    }
    if (rota === "/token" && q.get("grant_type") === "refresh_token") {
      // No Auth, auth.refresh_tokens cai junto com auth.sessions (on delete cascade): sem a sessão, o token não é
      // achado e o gancho nem é chamado. Status, código e texto de internal/tokens/service.go, v2.200.0.
      const s = this.renovacoes.get(String(corpo.refresh_token));
      const existe = s && (await this.db.query("select 1 from auth.sessions where id = $1", [s.sessao])).rows.length === 1;
      return existe ? this.emitir(s.usuario, "token_refresh", s.sessao, s.metodo) : resposta(400, { code: 400, error_code: "refresh_token_not_found", msg: "Invalid Refresh Token: Refresh Token Not Found" });
    }
    if (rota === "/token" && q.get("grant_type") === "pkce") {
      const f = this.fluxos.get(String(corpo.auth_code));
      const noBanco = await this.db.query("select 1 from auth.flow_state where auth_code = $1", [corpo.auth_code]);
      if (!f?.usuario || noBanco.rows.length === 0) return resposta(404, { error_code: "flow_state_not_found", msg: "invalid flow state, no valid flow state found" });
      if (this.agora - f.em > this.vidaDoCodigo) return resposta(422, { error_code: "flow_state_expired", msg: "invalid flow state, flow state has expired" });
      if (createHash("sha256").update(String(corpo.code_verifier)).digest("base64url") !== f.desafio) return resposta(400, { msg: "bad verifier" });
      const r = await this.emitir(f.usuario, "oauth", randomUUID(), "oauth");
      if (r.ok) await this.db.query("delete from auth.flow_state where auth_code = $1", [corpo.auth_code]); // recusa não gasta o código
      return r;
    }
    return resposta(404, { msg: `rota não imitada: ${rota}` });
  }
}
