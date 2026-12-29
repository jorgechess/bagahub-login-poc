// Tudo o que há de estrutura num banco: tabelas, colunas, regras, gatilhos, funções, permissões e padrões. Uma linha por item.
// O ensaio e os testes em memória usam a mesma lista para dizer que "ficou como era".
export const SQL_DA_ESTRUTURA = `
    select 'esquema ' || nspname || ' ' || coalesce(nspacl::text, '') x from pg_namespace where nspname !~ '^pg_'
    union all select concat_ws(' ', 'relação', c.oid::regclass, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.relowner::regrole, c.relacl, c.reloptions) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    union all select concat_ws(' ', 'coluna', a.attrelid::regclass, a.attname, a.atttypid::regtype, a.attnotnull, a.attacl) from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema' and a.attnum > 0
    union all select concat_ws(' ', 'regra', schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check) from pg_policies
    union all select 'gatilho ' || pg_get_triggerdef(oid) || ' ' || tgenabled::text from pg_trigger
    union all select concat_ws(' ', 'limite', conrelid::regclass, conname, pg_get_constraintdef(oid)) from pg_constraint where conrelid <> 0 and connamespace::regnamespace::text !~ '^(pg_|information_schema)'
    union all select concat_ws(' ', 'função', p.oid::regprocedure, p.proacl, p.proconfig, p.prosecdef, p.provolatile, md5(p.prosrc)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    union all select concat_ws(' ', 'padrão', defaclrole::regrole, defaclnamespace::regnamespace, defaclobjtype, defaclacl) from pg_default_acl
    union all select concat_ws(' ', 'papel', rolname, rolsuper, rolbypassrls, rolconfig) from pg_roles where rolname !~ '^pg_'
    union all select 'extensão ' || extname from pg_extension order by 1`;

/** O que o pacote acrescenta fora do esquema dele, quando instalado: três gatilhos, e a trava nas tabelas escolhidas. */
export const ehDoPacote = (x: string) =>
  /RI_ConstraintTrigger/.test(x) || /^(esquema|relação|coluna|limite|função|padrão|regra|gatilho CREATE TRIGGER \w+ .* ON) hub_login\b/.test(x) || /^gatilho CREATE TRIGGER hub_(vigiar_identidades|identidade_mudou|guardar_credencial) /.test(x);
