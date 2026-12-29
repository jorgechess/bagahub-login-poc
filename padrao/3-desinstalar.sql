-- DESINSTALAR o pacote de um sistema. Só para desistir de vez. A ordem inteira, que não se troca:
--
--   1. Esconder o botão do Hub no site.
--   2. Descadastrar o Hub (custom:hub) no Auth. Fora de ordem, o Auth ligaria sozinho quem tem o mesmo e-mail interno, assim
--      que o gatilho saísse.
--   3. Tirar todos do grupo, um por um, perguntando ao Hub na hora sobre cada um. Quem estava retirado continua bloqueado.
--   4. Esperar a validade de uma entrada já emitida (JWT expiry do Auth; 1 hora por padrão). Para ver o que falta:
--        select hub_login.conferir_desligamento();
--   5. Desligar o gancho do token no painel do Auth.
--   6. Rodar este arquivo, dizendo antes, na mesma execução, que o passo 5 foi feito:
--        set hub.gancho_desligado = 'sim';
--      Se a validade no Auth for maior que 1 hora, diga também: set hub.validade = '2 hours';
--   7. Tirar hub_login dos esquemas expostos da API. No dia seguinte, rodar 4-apagar-o-que-sobrou.sql.
--
-- EMERGÊNCIA (ninguém consegue entrar): faça SÓ o passo 5. Não rode este arquivo numa emergência.
--
-- O que fica até o passo 7: a lista de quem segue bloqueado (hub_bloqueio), o que o time fez (hub_auditoria), e um gancho neutro
-- no lugar do nosso. Se alguém esqueceu o gancho ligado, ele deixa todos passarem, em vez de deixar todos de fora.
-- Se só o pacote parado foi instalado, os passos 1 a 4 já estão feitos: bastam o 5 e o 6.
--
-- Roda numa transação: se parar no meio, nada saiu.

begin;
set local lock_timeout = '5s';

do $$
declare
  falta jsonb;
  usam  text;
begin
  if to_regprocedure('hub_login.conferir_desligamento(interval)') is null then
    raise exception 'DESINSTALAÇÃO PARADA: o pacote não está instalado neste banco.';
  end if;
  falta := hub_login.conferir_desligamento(greatest(coalesce(nullif(current_setting('hub.validade', true), ''), '1 hour')::interval, interval '1 hour'));
  if jsonb_array_length(falta) > 0 then
    raise exception 'DESINSTALAÇÃO PARADA: %', falta;
  end if;
  if coalesce(current_setting('hub.gancho_desligado', true), '') <> 'sim' then
    raise exception 'DESINSTALAÇÃO PARADA: passo 5. Desligue o gancho do token no Auth e diga: set hub.gancho_desligado = ''sim''';
  end if;
  -- O que é de vocês e chama algo nosso quebraria depois. As tarefas do vigia saem sozinhas, mais abaixo.
  select string_agg(x, ', ' order by x) into usam from (
    select 'a função ' || p.oid::regprocedure as x from pg_proc p where p.pronamespace <> 'hub_login'::regnamespace and (p.prosrc ~ 'hub_login\.' or coalesce(pg_get_function_sqlbody(p.oid), '') ~ 'hub_login\.')
    union all select format('a regra %I em %I.%I', policyname, schemaname, tablename) from pg_policies where policyname <> 'hub_login_trava' and concat(qual, with_check) ~ 'hub_login\.'
    union all select format('a visão %I.%I', schemaname, viewname) from pg_views where schemaname <> 'hub_login' and definition ~ 'hub_login\.') y;
  if usam is not null then
    raise exception 'DESINSTALAÇÃO PARADA: ainda usam o pacote: %. Tire as chamadas a hub_login antes.', usam;
  end if;
end $$;

-- Os gatilhos nas tabelas do Auth. "if exists": numa emergência alguém pode já os ter tirado à mão.
drop trigger if exists hub_vigiar_identidades on auth.identities;
drop trigger if exists hub_identidade_mudou on auth.identities;
drop trigger if exists hub_guardar_credencial on auth.users;

do $$
declare
  p record;
begin
  -- A trava, em toda tabela que a tiver.
  for p in select schemaname, tablename from pg_policies where policyname = 'hub_login_trava' loop
    execute format('drop policy hub_login_trava on %I.%I', p.schemaname, p.tablename);
  end loop;
  -- A tarefa agendada do vigia, se houver.
  if to_regclass('cron.job') is not null then
    execute 'select cron.unschedule(jobid) from cron.job where jobname in (''hub-vigia'', ''hub-vigia-historico'')';
  end if;
end $$;

-- O gancho fica neutro.
create or replace function hub_login.gancho_token(event jsonb) returns jsonb
language sql immutable security invoker as $$ select jsonb_build_object('claims', event -> 'claims') $$;

-- E sai todo o resto do esquema, menos a lista de bloqueados e a auditoria.
do $$
begin
  execute (select 'drop table ' || string_agg(format('hub_login.%I', relname), ', ') from pg_class where relnamespace = 'hub_login'::regnamespace and relkind = 'r' and relname not in ('hub_bloqueio', 'hub_auditoria'));
  execute (select 'drop function ' || string_agg(oid::regprocedure::text, ', ') from pg_proc where pronamespace = 'hub_login'::regnamespace and proname <> 'gancho_token');
end $$;
revoke usage on schema hub_login from anon, authenticated, service_role;

commit;

select count(*) as seguem_bloqueadas from hub_login.hub_bloqueio;
-- Para devolver o acesso a uma delas agora: no painel do Auth, tire o bloqueio da conta (banned_until), ou ponha de volta o valor da
-- coluna "antes", se houver.
-- À mão, no painel: a função "vigia" publicada, os segredos dela, e vigia_url e vigia_segredo no cofre (LEIA.md, "O vigia"). As
-- extensões que vocês ligaram para o vigia continuam ligadas: só desligue se nada mais as usa.
