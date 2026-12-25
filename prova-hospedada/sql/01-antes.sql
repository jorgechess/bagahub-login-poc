-- Antes da migração. (1) Uma conta já existente, para o teste do gatilho de auth.users rodar na instalação.
-- (2) Uma sabotagem: um gatilho com o mesmo nome ocupa o lugar. A migração TEM de parar nele.
insert into auth.users (id, email) values ('99999999-9999-4999-8999-999999999999', 'antiga_prova@exemplo.test');

create function public.ocupa_o_lugar() returns trigger language plpgsql as $$ begin return new; end $$;
create trigger hub_vigiar_identidades before insert on auth.identities
  for each row execute function public.ocupa_o_lugar();

select current_user as papel, version() as postgres,
       (select rolbypassrls from pg_roles where rolname = current_user) as pula_rls,
       has_table_privilege('auth.identities', 'TRIGGER') as cria_gatilho_em_identities,
       has_table_privilege('auth.users', 'TRIGGER') as cria_gatilho_em_users;
