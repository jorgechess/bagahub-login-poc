-- Ensaio da vigilância · o que os DOIS projetos têm. Quem o executa é o 01-instalar.sql, depois das migrações.
-- Só em projeto descartável, com dado inventado.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create table public.prova_controle (
  id    boolean primary key default true check (id),
  papel text not null check (papel in ('hub','sistema')),
  eu    text not null,
  outro text not null,
  chave uuid not null default gen_random_uuid(),   -- com ela o banco dispara o roteiro
  vigia_segredo text not null                      -- com ele a tarefa agendada acorda o vigia
);
create table public.prova_memoria (nome text primary key, valor jsonb not null);   -- segredos: não consultar
-- O que aconteceu, e quando, pelo relógio deste banco. É daqui que saem os tempos.
create table public.prova_marco (
  id      bigserial primary key,
  o_que   text not null,
  detalhe jsonb not null default '{}',
  em      timestamptz not null default clock_timestamp()
);
alter table public.prova_controle enable row level security;
alter table public.prova_memoria  enable row level security;
alter table public.prova_marco    enable row level security;
revoke all on public.prova_controle, public.prova_memoria, public.prova_marco from anon, authenticated;
grant all on public.prova_controle, public.prova_memoria, public.prova_marco to service_role;
grant usage on sequence public.prova_marco_id_seq to service_role;

-- Os segredos nascem aqui, um para cada projeto, e vão direto para o cofre. Ninguém os vê.
insert into public.prova_controle (papel, eu, outro, vigia_segredo)
  values (current_setting('prova.papel'), current_setting('prova.eu'), current_setting('prova.outro'), replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''));
select vault.create_secret(eu || '/functions/v1/ensaio/vigia', 'vigia_url'), vault.create_secret(vigia_segredo, 'vigia_segredo') from public.prova_controle;

create function public.prova_agora() returns timestamptz language sql volatile as $$ select clock_timestamp() $$;

create function public.prova_guardar_se_falta(p_nome text, p_valor jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  insert into prova_memoria (nome, valor) values (p_nome, p_valor) on conflict (nome) do nothing;
  return (select valor from prova_memoria where nome = p_nome);
end $$;

-- Cada volta do vigia que chegou ao fim deixa um marco.
create function public.prova_anotar_volta() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.ultimo_sinal is distinct from old.ultimo_sinal then insert into prova_marco (o_que) values ('volta'); end if;
  return null;
end $$;
create trigger prova_anotar_volta after update of ultimo_sinal on public.hub_vigia
  for each row execute function public.prova_anotar_volta();

-- As voltas nos últimos p_ha_s segundos: quantas, o maior buraco entre elas, e o que o agendador recebeu de volta.
create function public.prova_voltas(p_ha_s numeric) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ini timestamptz := clock_timestamp() - make_interval(secs => p_ha_s::float8);
begin
  return jsonb_build_object(
    'voltas', (select count(*) from prova_marco where o_que = 'volta' and em >= ini),
    'maior_intervalo_s', (select round(extract(epoch from max(d))::numeric, 1) from (
        select em - lag(em) over (order by em) as d from (
          select em from prova_marco where o_que = 'volta' and em >= ini union all select ini union all select clock_timestamp()) p) g),
    'idade_s', vigia_idade_s(),
    'tarefa_ligada', exists (select 1 from cron.job where jobname = 'hub-vigia' and active),
    'respostas', (select coalesce(jsonb_object_agg(s, n), '{}'::jsonb) from (
        select coalesce(status_code::text, 'sem resposta') as s, count(*) as n from net._http_response where created >= ini group by 1) q));
end $$;

-- Para e religa a tarefa do vigia, sem apagá-la. Devolve se ela está ligada.
create function public.prova_vigia(p_ligar boolean) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  j record;
begin
  for j in select jobid from cron.job where jobname = 'hub-vigia' loop
    perform cron.alter_job(job_id := j.jobid, active := p_ligar);
  end loop;
  return exists (select 1 from cron.job where jobname = 'hub-vigia' and active);
end $$;

-- O vigia deste banco conta este problema como avisado? É o que confirma que o aviso que chegou saiu mesmo dele.
create function public.prova_avisado(p_chave text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  return exists (select 1 from hub_vigia_problema where dono = 'dentro' and chave = p_chave and avisado_em is not null);
end $$;

revoke execute on function public.prova_agora(), public.prova_guardar_se_falta(text, jsonb), public.prova_anotar_volta(), public.prova_voltas(numeric),
  public.prova_vigia(boolean), public.prova_avisado(text) from public, anon, authenticated;
grant execute on function public.prova_agora(), public.prova_guardar_se_falta(text, jsonb), public.prova_voltas(numeric),
  public.prova_vigia(boolean), public.prova_avisado(text) to service_role;
