// Dois Supabase hospedados de MENTIRA para o ensaio da vigilância: os bancos são PGlite com as migrações e o SQL do ensaio de
// verdade; o Auth é o de testes/hospedada/servidores.ts; o agendador, a fila de pedidos do banco e o cofre são os trechos
// abaixo. O tempo anda empurrando os bancos para trás, de 10 em 10 segundos.
// Prova que o roteiro decide certo. NÃO prova que o hospedado responde assim: é isso que o ensaio vai ver.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { RAIZ } from "../../src/config.ts";
import { tratar, type Ambiente, type Etapa } from "../../prova-hospedada/vigilancia/funcao/index.ts";
import { bancoSemMigracao } from "../sql/apoio.ts";
import { SupabaseLocal } from "./servidores.ts";

export const HUB = "https://hub.invalid";
export const SISTEMA = "https://sistema.invalid";
export type Lado = "hub" | "sistema";
export const arquivo = (caminho: string) => readFileSync(join(RAIZ, caminho), "utf8").replace(/\r\n/g, "\n");
export const sql = (nome: string) => arquivo(`prova-hospedada/vigilancia/sql/${nome}`);
export const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");
const resposta = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status });
/** O PGlite não tem as extensões do Supabase: a linha que as cria sai, e o que elas dariam está em SUPABASE. */
const semExtensoes = (s: string) => s.replace(/^\s*create extension[^;]*;$/gm, "");

const SUPABASE = `
create schema extensions; create schema net; create schema cron; create schema vault; create schema teste;
create table extensions.pagina (caminho text primary key, content text);
create type extensions.http_response as (status int, content text);
create function extensions.http_set_curlopt(a text, b text) returns boolean language sql as $$ select true $$;
create function extensions.http_get(u text) returns extensions.http_response language sql as $$
  select coalesce((select row(200, content)::extensions.http_response from extensions.pagina where u = 'https://repositorio.invalid/c/' || caminho), row(404, 'não achei')::extensions.http_response) $$;
create table net.fila (id bigserial primary key, url text, headers jsonb, body jsonb);
create table net._http_response (id bigint, status_code int, content text, error_msg text, created timestamptz default clock_timestamp());
create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds int default 2000) returns bigint
  language sql as $$ insert into net.fila (url, headers, body) values (url, headers, body) returning id $$;
create table cron.job (jobid bigserial primary key, schedule text, command text, jobname text unique, active boolean default true);
create table cron.job_run_details (jobid bigint, end_time timestamptz);
create function cron.schedule(n text, s text, c text) returns bigint language sql as $$
  insert into cron.job (jobname, schedule, command) values (n, s, c) on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
create function cron.unschedule(p bigint) returns boolean language sql as $$ delete from cron.job where jobid = p returning true $$;
create function cron.alter_job(job_id bigint, schedule text default null, command text default null, active boolean default null) returns void
  language sql as $$ update cron.job j set active = coalesce(alter_job.active, j.active) where j.jobid = job_id $$;
create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, secret text);
create view vault.decrypted_secrets as select id, name, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(s text, n text) returns uuid language sql as $$ insert into vault.secrets (name, secret) values (n, s) returning id $$;
create function teste.passar(s numeric) returns void language plpgsql as $$
declare t record;
begin
  perform set_config('session_replication_role', 'replica', true);
  for t in select c.table_schema e, c.table_name n, string_agg(format('%I = %I - make_interval(secs => %s)', c.column_name, c.column_name, s), ', ') as v
      from information_schema.columns c join information_schema.tables q using (table_schema, table_name)
      where c.data_type = 'timestamp with time zone' and q.table_type = 'BASE TABLE' and (c.table_schema = 'public' or (c.table_schema, c.table_name) in (('auth','sessions'), ('net','_http_response'))) group by 1, 2 loop
    execute format('update %I.%I set %s', t.e, t.n, t.v);
  end loop;
end $$;`;

const ARQUIVOS = [...sql("01-instalar.sql").matchAll(/'([\w./-]+\.sql)',\s+'[0-9a-f]{32}'/g)].map((m) => m[1]!);

/** Um projeto que acabou de nascer. */
export async function projetoVazio(): Promise<PGlite> {
  const db = await bancoSemMigracao();
  await db.exec(SUPABASE);
  return db;
}
/** Instala com o 01-instalar.sql de verdade. `estragar`: mexe no arquivo que o "repositório" devolve. */
export async function instalar(papel: Lado, estragar: (caminho: string, texto: string) => string | null = (_c, t) => t, onde?: PGlite): Promise<PGlite> {
  const db = onde ?? (await projetoVazio());
  await db.exec("delete from extensions.pagina");
  let comando = semExtensoes(sql("01-instalar.sql"));
  for (const caminho of [...ARQUIVOS, "desinstalar/sistema.sql"]) {
    const certo = semExtensoes(arquivo(caminho));
    const veio = estragar(caminho, certo);
    if (veio !== null) await db.query("insert into extensions.pagina values ($1, $2)", [caminho, veio]);
    comando = comando.replace(new RegExp(`('${caminho.replace(/\./g, "\\.")}',\\s+)'[0-9a-f]{32}'`), `$1'${md5(certo)}'`);
  }
  await db.exec(comando.replaceAll("__REPOSITORIO__", "https://repositorio.invalid/c").replaceAll("__PAPEL__", papel).replaceAll("__EU__", papel === "hub" ? HUB : SISTEMA).replaceAll("__OUTRO__", papel === "hub" ? SISTEMA : HUB));
  return db;
}

export class Mundo {
  readonly amb: Record<Lado, Ambiente>;
  readonly p: Record<Lado, SupabaseLocal>;
  /** O que o dono e a equipe podem esquecer. */
  ligacaoManual = true;
  vigiaPublicada = true;
  /** Defeitos plantados. */
  limiteDoCodigo = true;
  /** Quantos códigos o Auth deixa passar de uma vez. O documentado é 30. */
  set folgaDoCodigo(n: number) {
    this.balde = { fichas: n, em: this.t };
  }
  avisosNoAr = true;
  tropeco: ((url: URL, init: RequestInit) => Response | null) | null = null;
  /** Segundos desde o começo, e o balde do limite de códigos. */
  t = 0;
  private balde = { fichas: 30, em: 0 };
  chamadasDeFuncao = 0;
  readonly viajou: string[] = [];

  private constructor(readonly db: Record<Lado, PGlite>) {
    this.p = { hub: new SupabaseLocal(db.hub, "sb_hub_s"), sistema: new SupabaseLocal(db.sistema, "sb_sis_s") };
    this.amb = {
      hub: { url: HUB, publica: "sb_hub_p", secreta: "sb_hub_s" },
      sistema: { url: SISTEMA, publica: "sb_sis_p", secreta: "sb_sis_s", dormir: (ms) => this.andar(ms / 1000) },
    };
  }
  static async criar(): Promise<Mundo> {
    const [hub, sistema] = await Promise.all([instalar("hub"), instalar("sistema")]);
    return new Mundo({ hub, sistema });
  }

  /** O que a função e os vigias recebem no lugar do fetch. */
  buscar = async (endereco: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(endereco));
    const lado: Lado | null = url.origin === HUB ? "hub" : url.origin === SISTEMA ? "sistema" : null;
    if (!lado) throw new TypeError("fetch failed");
    const plantada = this.tropeco?.(url, init);
    if (plantada) return plantada;
    const rota = url.pathname;
    if (rota === "/functions/v1/vigia") return this.vigiaPublicada ? resposta(401, { erro: "não autorizado" }) : resposta(404, { code: "NOT_FOUND" });
    if (rota.startsWith("/functions/v1/ensaio/")) {
      this.chamadasDeFuncao++;
      if (rota.endsWith("/avisos") && !this.avisosNoAr) return resposta(503, {});
      const r = await tratar(new Request(url, { method: init.method ?? "GET", headers: init.headers as Record<string, string>, ...(init.body ? { body: init.body as string } : {}) }), this.amb[lado]);
      this.viajou.push(`${url.href} ${String(init.body ?? "")} ${await r.clone().text()}`);
      return r;
    }
    const cab = new Headers(init.headers);
    if (![this.amb[lado].publica, this.amb[lado].secreta].includes(cab.get("apikey") ?? "")) return resposta(401, { message: "Invalid API key" });
    if (rota === "/auth/v1/health") return resposta(200, { version: "de mentira" });
    if (init.method === "DELETE" && rota.startsWith("/auth/v1/user/identities/")) return this.desligarIdentidade(lado, rota.split("/").pop()!, cab);
    if (rota.startsWith("/auth/v1/factors/") && rota.endsWith("/verify") && this.limiteDoCodigo) {
      this.balde.fichas = Math.min(Math.max(30, this.balde.fichas), this.balde.fichas + ((this.t - this.balde.em) * 15) / 60);
      this.balde.em = this.t;
      if (this.balde.fichas < 1) return resposta(429, { code: 429, error_code: "over_request_rate_limit", msg: "Request rate limit reached" });
      this.balde.fichas--;
    }
    return this.p[lado].buscar(url.href, init);
  };
  /** internal/api/identity.go, v2.200.0. */
  private async desligarIdentidade(lado: Lado, id: string, cab: Headers): Promise<Response> {
    if (!this.ligacaoManual) return resposta(404, { code: 404, error_code: "manual_linking_disabled", msg: "Manual linking is disabled" });
    const { sub } = JSON.parse(Buffer.from(cab.get("authorization")!.split(".")[1]!, "base64url").toString()) as { sub: string };
    const ids = (await this.db[lado].query<{ id: string }>("select id from auth.identities where user_id = $1", [sub])).rows.map((r) => r.id);
    if (ids.length <= 1) return resposta(422, { code: 422, error_code: "single_identity_not_deletable", msg: "User must have at least 1 identity after unlinking" });
    if (!ids.includes(id)) return resposta(422, { code: 422, error_code: "identity_not_found", msg: "Identity doesn't exist" });
    try {
      await this.db[lado].query("delete from auth.identities where id = $1", [id]);
      return resposta(200, {});
    } catch {
      return resposta(500, { code: 500, error_code: "unexpected_failure", msg: "Database error deleting identity" });
    }
  }

  /** Os pedidos que o banco pôs na fila saem, e a resposta volta para o banco. */
  async escoar(): Promise<void> {
    for (const lado of ["hub", "sistema"] as const) {
      const db = this.db[lado];
      for (const x of (await db.query<{ id: number; url: string; headers: Record<string, string>; body: unknown }>("delete from net.fila returning *")).rows) {
        const r = await this.buscar(x.url, { method: "POST", headers: x.headers, body: JSON.stringify(x.body) }).catch(() => null);
        await db.query("insert into net._http_response (id, status_code, content, error_msg) values ($1, $2, $3, $4)", [x.id, r?.status ?? null, r ? await r.text() : null, r ? null : "sem resposta"]);
      }
    }
  }
  passar = (s: number) => Promise.all([this.db.hub, this.db.sistema].map((d) => d.query("select teste.passar($1)", [s])));
  /** O tempo anda, e o agendador de cada banco trabalha. */
  async andar(segundos: number): Promise<void> {
    for (let i = 0; i < segundos / 10; i++) {
      await this.passar(10);
      this.t += 10;
      for (const lado of ["hub", "sistema"] as const) {
        const jobs = await this.db[lado].query<{ command: string; s: string }>("select command, split_part(schedule, ' ', 1) s from cron.job where active and schedule like '% seconds'");
        for (const j of jobs.rows) if (this.t % Number(j.s) === 0) await this.db[lado].exec(j.command);
      }
      await this.escoar();
    }
  }

  async rodar(etapa: Etapa | "olhar", seguir = false): Promise<void> {
    this.chamadasDeFuncao = 0;
    await this.db.sistema.query("select public.prova_rodar($1, $2)", [etapa, seguir]);
    await this.escoar();
  }
  async desinstalar(): Promise<void> {
    const certo = semExtensoes(arquivo("desinstalar/sistema.sql"));
    await this.db.sistema.exec(sql("03-desinstalar.sql").replaceAll("__REPOSITORIO__", "https://repositorio.invalid/c").replace(/'[0-9a-f]{32}'/, `'${md5(certo)}'`));
  }
  async resumo(): Promise<{ estados: Record<string, string>; texto: string }> {
    const r = await this.db.sistema.query<{ item: string; estado: string; repeticao: string | null; motivos_dos_erros: unknown; visto: unknown }>(sql("02-resumo.sql"));
    // No texto, só o que não passou de primeira: é o que se quer ver quando um teste quebra.
    const linhas = r.rows.filter((l) => !["passou", "não rodou"].includes(l.estado) || l.repeticao).map((l) => JSON.stringify([l.item, l.estado, l.repeticao, l.motivos_dos_erros, l.visto]));
    return { estados: Object.fromEntries(r.rows.map((l) => [l.item, l.estado])), texto: linhas.join("\n") };
  }
  async visto(item: string): Promise<Record<string, unknown>> {
    return (await this.db.sistema.query<{ visto: Record<string, unknown> }>("select visto from prova_resultado where item = $1 order by id desc limit 1", [item])).rows[0]!.visto;
  }
}

/** A ordem do roteiro, com as esperas dele. */
export const ORDEM: [etapa: Etapa, esperaDepois_s: number][] = [
  ["preparar", 190], ["pessoas", 340], ["retirada", 220], ["reserva", 130], ["volta", 220], ["vigia_sistema", 220], ["vigia_hub", 70], ["protecao", 10], ["limites", 0],
];
/** Roda do começo (ou de `de`) até antes de `ate`. `antes`: o que acontece logo antes de cada etapa. */
export async function percorrer(m: Mundo, o: { de?: Etapa; ate?: Etapa; antes?: Partial<Record<Etapa, () => unknown>> } = {}): Promise<void> {
  const inicio = o.de ? ORDEM.findIndex(([e]) => e === o.de) : 0;
  for (const [e, espera] of ORDEM.slice(inicio)) {
    if (e === o.ate) return;
    await o.antes?.[e]?.();
    await m.rodar(e);
    await m.andar(espera);
  }
  if (o.ate === "fim") return;
  await m.passar(3600);
  await m.desinstalar();
  await o.antes?.fim?.();
  await m.rodar("fim");
}
