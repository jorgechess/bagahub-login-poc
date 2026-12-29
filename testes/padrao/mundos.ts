// Sistemas inventados que JÁ têm jogadores, dados e regras próprias, para provar o pacote de padrao/ sem copiar nenhum de verdade.
// Um por jeito de entrar: o clube (nick e senha, com e-mail interno), a liga (e-mail e senha) e o painel (link no e-mail).
//
// O Auth é imitado: guarda contas, identidades e sessões nas tabelas dele, chama o gancho com o papel dele e desfaz a sessão se
// ele nega. NÃO prova que o Auth de verdade faz assim. O banco é PGlite, com o que o Supabase deixa por padrão: permissão para
// todos em toda tabela e função nova de public, tabelas do Auth com outro dono e com RLS, e quem instala sem ser superusuário.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { RAIZ } from "../../src/config.ts";
import { bancoSemMigracao } from "../sql/apoio.ts";

export const doPadrao = (arquivo: string) => readFileSync(join(RAIZ, "padrao", arquivo), "utf8");
export const embaralhada = (letra: string) => ["$2", "b$10$", letra.repeat(53)].join("");

export type Jeito = "clube" | "liga" | "painel";
type Obj = Record<string, unknown>;
export interface Sessao {
  id: string;
  user: string;
  claims: Obj;
}

/** O que o Supabase traz e o esqueleto dos outros testes não precisava. `instalador` faz o papel de "postgres" no painel. */
const COMO_NO_SUPABASE = `
create role authenticator nologin noinherit; grant anon, authenticated, service_role to authenticator;
create role instalador nologin bypassrls createrole;
grant all on schema public to instalador with grant option;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
alter default privileges for role instalador in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role instalador in schema public grant execute on functions to anon, authenticated, service_role;
alter table auth.users add column is_anonymous boolean not null default false, add column raw_user_meta_data jsonb;
create table auth.schema_migrations (version text primary key); insert into auth.schema_migrations values ('20261101000000');
create table auth.mfa_amr_claims (id uuid primary key default gen_random_uuid(), session_id uuid not null references auth.sessions (id) on delete cascade,
  authentication_method text not null, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
do $$ declare t text; begin
  for t in select format('auth.%I', tablename) from pg_tables where schemaname = 'auth' loop
    execute format('alter table %s enable row level security; alter table %s owner to supabase_auth_admin; grant all on %s to instalador', t, t, t);
  end loop;
end $$;
grant usage on schema auth to instalador with grant option; grant create on database postgres to instalador;
grant execute on function auth.jwt(), auth.uid() to instalador;`;

const APAGA_O_ESPERADO = "begin insert into public.boas_vindas (conta) values (new.id); return new; end";
/** O que cada sistema já tinha: tabelas com dado, regras, um gatilho em auth.users, uma visão e funções. Nada sabe do Hub. */
const O_QUE_JA_TINHA: Record<Jeito, string> = {
  clube: `
    create table public.socios (id uuid primary key references auth.users (id) on delete cascade, nick text not null, admin boolean not null default false, telefone text);
    create unique index socios_nick on public.socios (lower(nick));
    create table public.treinos (id bigserial primary key, dono uuid not null references public.socios (id) on delete cascade, texto text not null);
    create table public.boas_vindas (conta uuid, em timestamptz default now()); alter table public.boas_vindas enable row level security;
    create function public.sou_admin() returns boolean language sql stable security definer set search_path = public as $$ select coalesce((select admin from socios where id = auth.uid()), false) $$;
    alter table public.socios enable row level security; alter table public.treinos enable row level security;
    create policy ver_o_meu on public.socios for select to authenticated using (id = auth.uid() or public.sou_admin());
    create policy ver_treinos on public.treinos for select to authenticated using (dono = auth.uid() or public.sou_admin());
    create policy gravar_treinos on public.treinos for insert to authenticated with check (dono = auth.uid());
    create function public.conta_nova() returns trigger language plpgsql security definer set search_path = public as $$ ${APAGA_O_ESPERADO} $$;
    create trigger ao_criar_conta after insert on auth.users for each row execute function public.conta_nova();`,
  liga: `
    create table public.membros (id uuid primary key references auth.users (id) on delete cascade, contato text);
    create table public.partidas (id bigserial primary key, dono uuid not null, texto text not null);
    alter table public.membros enable row level security; alter table public.partidas enable row level security;
    create policy meu on public.membros for all to authenticated using (id = auth.uid());
    create policy minhas on public.partidas for all using (auth.uid() = dono);
    create view public.resumo as select dono, count(*) as n from public.partidas group by dono; revoke all on public.resumo from anon, authenticated;
    create function public.contato_mudou() returns trigger language plpgsql security definer set search_path = public as $$ begin update membros set contato = new.email where id = new.id; return new; end $$;
    create trigger ao_trocar_email after update of email on auth.users for each row execute function public.contato_mudou();`,
  painel: `
    create schema dados; grant usage on schema dados to authenticated, service_role;
    create table dados.assinantes (id uuid primary key references auth.users (id) on delete cascade, plano text not null);
    create table dados.relatorios (id bigserial primary key, dono uuid not null, texto text not null);
    grant select on dados.assinantes, dados.relatorios to authenticated; grant all on dados.assinantes, dados.relatorios to service_role;
    alter table dados.assinantes enable row level security; alter table dados.relatorios enable row level security;
    create policy meu on dados.assinantes for select to authenticated using (id = (select auth.uid()));
    create policy meus on dados.relatorios for select to authenticated using (dono = (select auth.uid()));
    create function public.conta_nova() returns trigger language plpgsql security definer set search_path = dados as $$ begin insert into assinantes values (new.id, 'gratis'); return new; end $$;
    create trigger ao_criar_conta after insert on auth.users for each row execute function public.conta_nova();`,
};
/** A tabela com o dado de cada pessoa, e todas as que recebem a trava. */
export const DADO: Record<Jeito, string> = { clube: "public.treinos", liga: "public.partidas", painel: "dados.relatorios" };
export const COM_TRAVA: Record<Jeito, string[]> = { clube: ["public.socios", "public.treinos"], liga: ["public.membros", "public.partidas"], painel: ["dados.assinantes", "dados.relatorios"] };
export const DOMINIO: Record<Jeito, string> = { clube: "contas.interno.test", liga: "correio.test", painel: "correio.test" };
/** O domínio dos endereços internos do Hub. O clube usa o mesmo, como um sistema que já nasceu com nick. */
export const DOMINIO_DO_HUB = "contas.interno.test";

/** Um sistema inventado: o banco dele e o login dele. */
export class Mundo {
  ganchoLigado = false;
  /** O cadastro público do sistema está aberto (o link cria conta para quem não tem). */
  cadastroAberto = true;
  /** Há quantos segundos nascem as sessões. */
  idade = 100;
  constructor(
    readonly jeito: Jeito,
    readonly db: PGlite,
  ) {}

  um = async <T>(sql: string, p: unknown[] = []) => Object.values((await this.db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  linhas = async <T>(sql: string, p: unknown[] = []) => (await this.db.query<T>(sql, p)).rows;
  /** Uma função do pacote, com a chave do servidor do sistema: uma permissão que falte aparece aqui. */
  async servidor<T>(funcao: string, ...args: unknown[]): Promise<T> {
    return this.como<T>("service_role", {}, `select hub_login.${funcao}(${args.map((_, i) => `$${i + 1}`).join(",")}) as r`, args).then((l) => (l[0] as { r: T }).r);
  }
  /** Como um papel do banco, com as declarações do token. Grava de verdade. */
  async como<T>(papel: string, claims: Obj, sql: string, p: unknown[] = []): Promise<T[]> {
    return this.db.transaction(async (tx) => {
      await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      await tx.exec(`set local role ${papel}`);
      return (await tx.query<T>(sql, p)).rows;
    });
  }
  /** Um comando no painel do banco (papel de quem instala). Devolve o primeiro valor. */
  async painel<T>(sql: string, p: unknown[] = []): Promise<T> {
    return this.como<Record<string, T>>("instalador", {}, sql, p).then((l) => Object.values(l[0] ?? {})[0] as T);
  }
  /** Roda um arquivo do pacote como quem instala pelo painel. Se falhar, desfaz e devolve o erro. */
  async instalar(sql = doPadrao("2-instalar.sql")): Promise<string | null> {
    try {
      await this.db.exec(`set role instalador;\n${sql}\nreset role;`);
      return null;
    } catch (e) {
      await this.db.exec("rollback; reset role;");
      return (e as Error).message;
    }
  }

  async conta(quem: string, o: { senha?: string; provedores?: string[]; email?: string | null; extra?: string } = {}): Promise<string> {
    const email = o.email === undefined ? `${quem}@${DOMINIO[this.jeito]}` : o.email;
    const id = await this.um<string>("insert into auth.users (email, email_confirmed_at, encrypted_password, phone, raw_app_meta_data) values ($1, now(), $2, $3, '{\"provider\":\"email\"}') returning id", [email, o.senha ?? "", `+55${Math.floor(Math.random() * 1e10)}`]);
    for (const p of o.provedores ?? ["email"]) await this.db.query("insert into auth.identities (user_id, provider, provider_id, identity_data) values ($1,$2,$3,$4)", [id, p, p === "email" ? id : `${p}-${quem}`, JSON.stringify({ email })]);
    if (this.jeito === "clube") await this.db.query("insert into socios (id, nick, telefone) values ($1, $2, '+5511999990000')", [id, quem]);
    if (this.jeito === "liga") await this.db.query("insert into membros values ($1, $2)", [id, email]);
    await this.db.query(`insert into ${DADO[this.jeito]} (dono, texto) values ($1, $2)`, [id, `dado de ${quem}`]);
    return id;
  }

  // ------------------------------------------------------------------------------------------------- o Auth imitado
  /** Cria a sessão, chama o gancho com o papel do Auth e, se ele nega, desfaz. Devolve a sessão ou o motivo. */
  async emitir(user: string, metodo: string, sessao: string = randomUUID(), amr?: { method: string; timestamp: number }[]): Promise<Sessao | string> {
    const u = (await this.linhas<{ email: string | null; b: boolean }>("select email, coalesce(banned_until > now(), false) b from auth.users where id = $1", [user]))[0];
    if (!u) return "conta não existe";
    if (u.b) return "conta bloqueada no Auth";
    const agora = Math.floor(Date.now() / 1000);
    const nasceu = amr ?? [{ method: metodo, timestamp: agora - this.idade }];
    const claims: Obj = { aud: "authenticated", sub: user, role: "authenticated", email: u.email, session_id: sessao, aal: "aal1", iat: agora - this.idade, exp: agora + 3600, amr: nasceu };
    const nova = metodo !== "token_refresh";
    if (nova) {
      await this.db.query("insert into auth.sessions (id, user_id) values ($1, $2)", [sessao, user]);
      await this.db.query("insert into auth.mfa_amr_claims (session_id, authentication_method, updated_at) values ($1, $2, to_timestamp($3))", [sessao, metodo, agora - this.idade]);
    }
    if (!this.ganchoLigado) return { id: sessao, user, claims };
    const g = (await this.como<{ g: { claims?: Obj; error?: { message: string } } }>("supabase_auth_admin", {}, "select hub_login.gancho_token($1::jsonb) as g", [JSON.stringify({ user_id: user, authentication_method: metodo, claims })]))[0]!.g;
    if (g.claims) return { id: sessao, user, claims: g.claims };
    if (nova) await this.db.query("delete from auth.sessions where id = $1", [sessao]);
    return g.error!.message;
  }
  async entrarComSenha(quem: string, senha: string): Promise<Sessao | string> {
    const email = quem.includes("@") ? quem : `${quem}@${DOMINIO[this.jeito]}`;
    const id = await this.um<string>("select id from auth.users where lower(email) = lower($1) and encrypted_password = $2", [email, senha]);
    return id ? this.emitir(id, "password") : "senha errada";
  }
  /** Pede o link e clica nele. Quem não tem conta ganha uma, se o cadastro está aberto. */
  async entrarPeloLink(email: string, metodo = "magiclink"): Promise<Sessao | string> {
    let id = await this.um<string | undefined>("select id from auth.users where lower(email) = lower($1)", [email]);
    if (!id && !this.cadastroAberto) return "Signups not allowed";
    if (!id) {
      id = await this.um<string>("insert into auth.users (email, email_confirmed_at, encrypted_password) values ($1, now(), '') returning id", [email]);
      await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'email', $2)", [id, id]);
    }
    await this.db.query("update auth.users set last_sign_in_at = now() where id = $1", [id]);
    return this.emitir(id, metodo);
  }
  async renovar(s: Sessao): Promise<Sessao | string> {
    if (!(await this.um("select 1 from auth.sessions where id = $1", [s.id]))) return "sessão não existe";
    return this.emitir(s.user, "token_refresh", s.id, s.claims.amr as { method: string; timestamp: number }[]);
  }
  /** A pessoa liga o Hub já logada (linkIdentity) e troca o código. Devolve a sessão nova, ou o motivo. */
  async ligar(s: Sessao, sub: string): Promise<Sessao | string> {
    if (!(await this.um("select 1 from auth.sessions where id = $1", [s.id]))) return "sessão não existe";
    return this.identidade(s.user, sub);
  }
  /** O botão do Hub, sem estar logada: acha pela identidade, ou pelo e-mail, ou tenta criar uma conta. */
  async entrarPeloHub(sub: string, emailNoHub: string): Promise<Sessao | string> {
    const conta = (await this.um<string | undefined>("select user_id from auth.identities where provider = 'custom:hub' and provider_id = $1", [sub])) ?? (await this.um<string | undefined>("select id from auth.users where email = $1", [emailNoHub]));
    if (conta) return this.identidade(conta, sub);
    if (!this.cadastroAberto) return "Signups not allowed";
    try {
      return await this.db.transaction(async (tx) => {
        const id = (await tx.query<{ id: string }>("insert into auth.users (email, email_confirmed_at) values ($1, now()) returning id", [emailNoHub])).rows[0]!.id;
        await tx.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [id, sub]);
        return "criou uma conta";
      });
    } catch (e) {
      return (e as Error).message;
    }
  }
  private async identidade(conta: string, sub: string): Promise<Sessao | string> {
    if (await this.um("select 1 from auth.users where id = $1 and banned_until > now()", [conta])) return "conta bloqueada no Auth";
    if (!(await this.um("select 1 from auth.identities where user_id = $1 and provider = 'custom:hub' and provider_id = $2", [conta, sub]))) {
      try {
        await this.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [conta, sub]);
      } catch (e) {
        return (e as Error).message;
      }
    }
    return this.emitir(conta, "oauth");
  }
  /** O que a pessoa lê com este token, na tabela dela. */
  ler = async (s: Sessao) => (await this.como<{ texto: string }>("authenticated", s.claims, `select texto from ${DADO[this.jeito]} order by id`)).map((l) => l.texto);
}

export async function mundo(jeito: Jeito): Promise<Mundo> {
  const db = await bancoSemMigracao();
  await db.exec(COMO_NO_SUPABASE);
  await db.exec(`set role instalador; ${O_QUE_JA_TINHA[jeito]} reset role;`); // no Supabase, as tabelas são de "postgres"
  return new Mundo(jeito, db);
}

/** Tudo o que há de estrutura fora do pacote: tabelas, colunas, regras, gatilhos, funções, permissões e padrões. */
export async function estrutura(db: PGlite): Promise<string[]> {
  const r = await db.query<{ x: string }>(`
    select 'esquema ' || nspname || ' ' || coalesce(nspacl::text, '') x from pg_namespace where nspname !~ '^pg_'
    union all select concat_ws(' ', 'relação', c.oid::regclass, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relowner::regrole, c.relacl, c.reloptions) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    union all select concat_ws(' ', 'coluna', a.attrelid::regclass, a.attname, a.atttypid::regtype, a.attnotnull, a.attacl) from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and a.attnum > 0
    union all select concat_ws(' ', 'regra', schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check) from pg_policies
    union all select 'gatilho ' || pg_get_triggerdef(oid) || ' ' || tgenabled::text from pg_trigger
    union all select concat_ws(' ', 'limite', conrelid::regclass, conname, pg_get_constraintdef(oid)) from pg_constraint where conrelid <> 0 and connamespace::regnamespace::text !~ '^(pg_|information_schema)'
    union all select concat_ws(' ', 'função', p.oid::regprocedure, p.proacl, p.proconfig, p.prosecdef, p.provolatile, md5(p.prosrc)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    union all select concat_ws(' ', 'padrão', defaclrole::regrole, defaclnamespace::regnamespace, defaclobjtype, defaclacl) from pg_default_acl
    union all select concat_ws(' ', 'papel', rolname, rolsuper, rolbypassrls, rolconfig) from pg_roles where rolname !~ '^pg_'
    union all select 'extensão ' || extname from pg_extension order by 1`);
  return r.rows.map((l) => l.x);
}
/** Uma soma de tudo o que há nas tabelas deles e nas do Auth, linha por linha. */
export async function conteudo(db: PGlite): Promise<Record<string, string>> {
  const t = await db.query<{ t: string }>("select format('%I.%I', schemaname, tablename) t from pg_tables where schemaname !~ '^pg_' and schemaname not in ('information_schema', 'hub_login') order by 1");
  const saida: Record<string, string> = {};
  for (const { t: nome } of t.rows) saida[nome] = (await db.query<{ h: string }>(`select count(*) || ' ' || coalesce(md5(string_agg(x::text, '|' order by x::text)), '') h from ${nome} x`)).rows[0]!.h;
  return saida;
}

export interface Linha {
  n: number;
  grupo: string;
  item: string;
  situacao: string;
  medida: string | null;
  o_que_fazer: string | null;
}
/** Roda o diagnóstico como quem cola o arquivo no painel. O resultado é o do único comando que devolve linhas. */
export async function diagnosticar(db: PGlite, sql = doPadrao("1-diagnostico.sql")): Promise<Linha[]> {
  await db.exec("set role instalador");
  try {
    return (await db.exec(sql)).filter((r) => r.fields.length > 0).at(-1)!.rows as unknown as Linha[];
  } catch (e) {
    await db.exec("rollback");
    throw e;
  } finally {
    await db.exec("reset role");
  }
}
