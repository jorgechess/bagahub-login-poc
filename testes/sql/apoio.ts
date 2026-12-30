// Banco de teste em memória (PGlite) com um esqueleto do que o Supabase traz pronto.
// PGlite NÃO é o Supabase: isto prova a lógica do SQL da prova, não o comportamento do Auth.
import { PGlite } from "@electric-sql/pglite";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RAIZ } from "../../src/config.ts";
import { SQL_ADIANTA_A_VOLTA, SQL_ANULA_FALHAR_FECHADO, SQL_DESLIGA_GATILHOS, SQL_LIGA_GATILHOS } from "../../src/prova/modo.ts";

const ESQUELETO = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role supabase_auth_admin nologin;
create schema auth;
create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  email_confirmed_at timestamptz,
  encrypted_password text,
  email_change text default '',
  phone text unique,
  phone_change text default '',
  last_sign_in_at timestamptz,
  banned_until timestamptz,
  raw_app_meta_data jsonb,
  created_at timestamptz not null default now()
);
create table auth.one_time_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  token_hash text not null
);
create table auth.custom_oauth_providers (
  id uuid primary key default gen_random_uuid(),
  identifier text not null unique
);
create table auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null,
  provider_id text not null,
  identity_data jsonb not null default '{}',
  created_at timestamptz,
  updated_at timestamptz,
  unique (provider, provider_id)
);
create table auth.sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  oauth_client_id uuid,
  factor_id uuid,
  aal text default 'aal1',
  created_at timestamptz default now()
);
create table auth.mfa_factors (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  friendly_name text,
  factor_type text not null default 'totp',
  status text not null default 'unverified',
  created_at timestamptz not null default now()
);
create table auth.flow_state (
  id uuid primary key default gen_random_uuid(),
  user_id uuid,
  auth_code text
);
create table auth.oauth_consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  client_id uuid not null,
  revoked_at timestamptz
);
create table auth.oauth_authorizations (
  id uuid primary key default gen_random_uuid(),
  authorization_id text not null unique,
  client_id uuid not null
);
create function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb;
$$;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(auth.jwt() ->> 'sub', '')::uuid;
$$;
grant usage on schema public, auth to anon, authenticated, service_role, supabase_auth_admin;
grant execute on function auth.jwt(), auth.uid() to anon, authenticated, service_role;
`;

/** Para o teste que sobe um banco inteiro dentro dele: com o computador carregado, passa dos 5 s do padrão. Só para esses. */
export const SOBE_UM_BANCO = { timeout: 30_000 };

export async function bancoSemMigracao(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(ESQUELETO);
  return db;
}
export const migracao = (qual: "hub" | "sistema-a" | "sistema-b") =>
  readFileSync(join(RAIZ, qual, "supabase", "migrations", qual === "hub" ? "20261224000001_hub.sql" : "20261224000001_sistema.sql"), "utf8");

export const migracaoDaConvivencia = (qual: "sistema-a" | "sistema-b" = "sistema-a") =>
  readFileSync(join(RAIZ, qual, "supabase", "migrations", "20261225000001_convivencia.sql"), "utf8");

/**
 * Ligado por testes/sql/todos-viraram.*.test.ts: os testes escritos antes da convivência rodam de novo, sem
 * mudar uma linha, com a segunda migração instalada e TODA conta já virada. É a prova de que quem virou tem
 * todas as proteções de antes. A marcação é um gatilho só do teste; não existe no que se instala.
 */
export const mundo = { todosViraram: false, pacote: false };
const TODA_CONTA_NASCE_VIRADA = `
create function public.teste_nasce_virada() returns trigger language plpgsql security definer set search_path = public as $$
begin insert into hub_convivencia (user_id, estado) values (new.id, 'virou'); perform marcar_no_auth(new.id, true); return null; end $$;
create trigger teste_nasce_virada after insert on auth.users for each row execute function public.teste_nasce_virada();`;

export async function novoBanco(qual: "hub" | "sistema-a" | "sistema-b"): Promise<PGlite> {
  if (mundo.pacote && qual !== "hub") return bancoDoPacote(mundo.todosViraram);
  const db = await bancoSemMigracao();
  await db.exec(migracao(qual));
  if (mundo.todosViraram && qual !== "hub") await db.exec(migracaoDaConvivencia(qual) + TODA_CONTA_NASCE_VIRADA);
  return db;
}

export const migracaoDoVigia = (qual: "hub" | "sistema-a" | "sistema-b") => readFileSync(join(RAIZ, qual, "supabase", "migrations", "20261226000001_vigia.sql"), "utf8");

export const migracaoDasSessoes = (qual: "hub" | "sistema-a" | "sistema-b") => readFileSync(join(RAIZ, qual, "supabase", "migrations", "20261229000001_sessoes_das_paginas.sql"), "utf8");
export const migracaoDoFreio = (qual: "hub" | "sistema-a" | "sistema-b") => readFileSync(join(RAIZ, qual, "supabase", "migrations", "20261230000001_freio_por_endereco.sql"), "utf8");
export const migracaoDaTrava = () => readFileSync(join(RAIZ, "hub", "supabase", "migrations", "20261228000001_trava_da_equipe.sql"), "utf8");

export const migracaoDoCadastro = (qual: "hub" | "sistema-a" | "sistema-b") => readFileSync(join(RAIZ, qual, "supabase", "migrations", "20270101000001_pool_e_nick.sql"), "utf8");
/** Do sistema, só o modelo: as tabelas e as funções que cada um escreve. O resto o pacote já traz. */
const modeloDoCadastro = () => {
  const m = migracaoDoCadastro("sistema-a");
  return m.slice(m.indexOf("-- >>> O QUE É DESTE SISTEMA"), m.indexOf("-- >>> PARTE COMUM")).replaceAll("public.cadastro_da_conta", "hub_login.cadastro_da_conta");
};

/** O Hub como ele passa a se instalar: as nove migrações. */
export async function bancoDoHub(): Promise<PGlite> {
  const db = await bancoDoHubAntesDaTrava();
  await db.exec(migracaoDaTrava());
  await db.exec(migracaoDasSessoes("hub"));
  await db.exec(migracaoDoFreio("hub"));
  await db.exec(readFileSync(join(RAIZ, "hub", "supabase", "migrations", "20261231000001_telas_do_dono.sql"), "utf8"));
  await db.exec(migracaoDoCadastro("hub"));
  return db;
}
export async function bancoDoHubAntesDaTrava(): Promise<PGlite> {
  const db = await novoBanco("hub");
  await db.exec(readFileSync(join(RAIZ, "hub", "supabase", "migrations", "20261225000001_senha_e_equipe.sql"), "utf8"));
  await db.exec(migracaoDoVigia("hub"));
  await db.exec(readFileSync(join(RAIZ, "hub", "supabase", "migrations", "20261227000001_nome_na_entrada.sql"), "utf8"));
  return db;
}

/**
 * O pacote de padrao/ no lugar das migrações da prova, com as tabelas de exemplo dela postas à parte. É ligado por
 * testes/padrao/os-mesmos.*.test.ts: os testes da prova rodam de novo, sem mudar uma linha. Como o pacote mora noutro esquema,
 * cada "public.<nome dele>" que um teste escreve é lido como "hub_login.<nome dele>".
 */
export async function bancoDoPacote(todosViraram = false): Promise<PGlite> {
  const db = await bancoSemMigracao();
  const exemplo = migracao("sistema-a");
  const pedaco = (de: string, ate: string) => exemplo.slice(exemplo.indexOf(de), exemplo.indexOf(ate));
  await db.exec(`${pedaco("create table public.perfis", "-- 2. O que o Hub acrescenta")}
    alter table public.perfis enable row level security; alter table public.registros enable row level security; alter table public.linha_de_base enable row level security;
    ${pedaco("create policy perfis_ler", "create policy perfis_trava")} ${pedaco("create policy registros_ler", "create policy registros_trava")} ${pedaco("create policy linha_de_base_ler", "create policy hub_estado_ler")}
    grant select on public.perfis, public.registros, public.linha_de_base to authenticated; grant all on all tables in schema public to service_role;
    create table auth.mfa_amr_claims (session_id uuid, authentication_method text, updated_at timestamptz);`);
  await db.exec(readFileSync(join(RAIZ, "padrao", "2-instalar.sql"), "utf8"));
  await db.exec(modeloDoCadastro());
  await db.exec(`select hub_login.usar_cadastro('public.gravar_cadastro_daqui'); select hub_login.configurar('a', 'contas.interno.test', 'coluna', 'public.perfis', 'id', 'nick'); select hub_login.por_trava('public.perfis'), hub_login.por_trava('public.registros');
    set search_path = hub_login, public;`);
  if (todosViraram) await db.exec(TODA_CONTA_NASCE_VIRADA.replace("search_path = public", "search_path = hub_login"));
  const nossos = (await db.query<{ n: string }>("select proname n from pg_proc where pronamespace = 'hub_login'::regnamespace union select relname from pg_class where relnamespace = 'hub_login'::regnamespace")).rows.map((l) => l.n);
  const re = new RegExp(`\\bpublic\\.(${nossos.join("|")})\\b`, "g");
  const ler = <T extends object>(alvo: T): T =>
    new Proxy(alvo, {
      get(o, nome) {
        const v = Reflect.get(o, nome, o) as unknown;
        if (nome === "query" || nome === "exec") return (sql: string, ...resto: unknown[]) => (v as (...a: unknown[]) => unknown).call(o, sql.replace(re, "hub_login.$1").replace(/schema public, auth/g, "schema public, hub_login, auth"), ...resto);
        if (nome === "transaction") return (f: (tx: object) => unknown) => (v as (g: (tx: object) => unknown) => unknown).call(o, (tx) => f(ler(tx)));
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(o) : v;
      },
    });
  return ler(db);
}

/** Faz de conta que `s` segundos passaram para o vigia: empurra para trás tudo o que ele guardou. */
export async function passar(db: PGlite, s: number): Promise<void> {
  const colunas = await db.query<{ e: string; t: string; c: string }>(
    "select table_schema e, table_name t, column_name c from information_schema.columns where table_schema in ('public', 'hub_login') and data_type like 'timestamp%' and table_name in ('hub_vigia','hub_vigia_problema','hub_queda','hub_vigia_dos_sistemas')",
  );
  for (const { e, t, c } of colunas.rows) await db.exec(`update ${e}.${t} set ${c} = ${c} - interval '${s} seconds'`);
}

/** Uma sessão do Hub que passou pela segunda etapa, com o aparelho autorizado. Devolve as declarações do token dela. */
export async function sessaoDaEquipe(db: PGlite, pessoa: string): Promise<Record<string, unknown>> {
  const fator = (await db.query<{ id: string }>("insert into auth.mfa_factors (user_id, status) values ($1, 'verified') returning id", [pessoa])).rows[0]!.id;
  await db.query("insert into fatores_da_equipe (pessoa_id, fator_id) values ($1, $2) on conflict (pessoa_id) do update set fator_id = excluded.fator_id", [pessoa, fator]);
  const sessao = (await db.query<{ id: string }>("insert into auth.sessions (user_id, aal, factor_id) values ($1, 'aal2', $2) returning id", [pessoa, fator])).rows[0]!.id;
  return { sub: pessoa, role: "authenticated", session_id: sessao, aal: "aal2" };
}

/** O sistema como ele passa a se instalar: as seis migrações, e nenhuma conta liberada. */
export async function bancoComConvivencia(): Promise<PGlite> {
  if (mundo.pacote) return bancoDoPacote();
  const db = await bancoSemMigracao();
  await db.exec(migracao("sistema-a"));
  await db.exec(migracaoDaConvivencia());
  await db.exec(migracaoDoVigia("sistema-a"));
  await db.exec(migracaoDasSessoes("sistema-a"));
  await db.exec(migracaoDoFreio("sistema-a"));
  await db.exec(migracaoDoCadastro("sistema-a"));
  return db;
}

/**
 * Liga ou desliga os gatilhos de auth.identities, como a prova de integração faz no modo "sem-gatilho"
 * (os mesmos comandos, de src/prova/modo.ts). Desligados: o "falhar fechado" também é anulado, senão o gancho
 * negaria tudo e as defesas de trás não seriam testadas. Ligados: volta a função instalada, sem espera.
 */
const funcaoInstalada = new WeakMap<PGlite, string>();
export async function gatilhosDasIdentidades(db: PGlite, ligados: boolean): Promise<void> {
  if (!funcaoInstalada.has(db)) {
    const r = await db.query<{ d: string }>("select pg_get_functiondef('public.situacao_das_protecoes()'::regprocedure) as d");
    funcaoInstalada.set(db, r.rows[0]!.d);
  }
  if (ligados) await db.exec(`${SQL_LIGA_GATILHOS} ${funcaoInstalada.get(db)}; ${SQL_ADIANTA_A_VOLTA}`);
  else await db.exec(`${SQL_DESLIGA_GATILHOS} ${SQL_ANULA_FALHAR_FECHADO}`);
}

export async function novoUsuario(db: PGlite, email: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    "insert into auth.users (email, email_confirmed_at) values ($1, now()) returning id",
    [email],
  );
  return r.rows[0]!.id;
}

/** Roda uma consulta como um papel do banco, com as declarações do token. Desfaz tudo ao fim. */
export async function como<T>(
  db: PGlite,
  papel: "anon" | "authenticated" | "supabase_auth_admin",
  claims: Record<string, unknown>,
  sql: string,
  params: unknown[] = [],
): Promise<{ linhas: T[]; erro: string | null }> {
  let linhas: T[] = [];
  let erro: string | null = null;
  try {
    await db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await tx.exec(`set local role ${papel}`);
      const r = await tx.query<T>(sql, params);
      linhas = r.rows;
      await tx.rollback();
    });
  } catch (e) {
    erro = e instanceof Error ? e.message : String(e);
  }
  return { linhas, erro };
}

/** Um pedido ao gancho como o Auth faz: com o número da sessão e os métodos pelos quais ela nasceu (amr). */
export const evento = (userId: string, extra: Record<string, unknown> = {}) => {
  const metodo = typeof extra.authentication_method === "string" ? extra.authentication_method : "";
  const amr = [{ method: metodo === "token_refresh" ? "password" : metodo, timestamp: 1 }];
  return JSON.stringify({ user_id: userId, claims: { sub: userId, role: "authenticated", session_id: randomUUID(), amr }, ...extra });
};

export interface Decisao {
  deixou: boolean;
  mensagem: string | null;
  /** A pessoa do Hub que o gancho do sistema escreveu no token (declaração hub_sub), ou null. */
  marca: string | null;
  /** As declarações do token que sairia: é com elas que a trava do banco decide. */
  claims: Record<string, unknown> | null;
}

export async function gancho(db: PGlite, ev: string): Promise<Decisao> {
  const r = await db.query<{ g: { claims?: Record<string, unknown>; error?: { message: string } } }>(
    "select public.gancho_token($1::jsonb) as g",
    [ev],
  );
  const g = r.rows[0]!.g;
  const deixou = g.claims !== undefined && g.error === undefined;
  return { deixou, mensagem: g.error?.message ?? null, marca: (g.claims?.hub_sub as string | undefined) ?? null, claims: deixou ? g.claims! : null };
}
