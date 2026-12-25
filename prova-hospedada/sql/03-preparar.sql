-- Depois da migração do sistema. Cria o que a prova usa e anota as conferências da instalação.
-- ANTES DE RODAR: trocar __ENDERECO__ pelo endereço do projeto de teste (sem barra no fim).
create extension if not exists pg_net with schema extensions;

create table public.prova_controle (
  id    boolean primary key default true check (id),
  url   text not null,
  chave uuid not null default gen_random_uuid()   -- sorteada aqui; ninguém precisa vê-la
);
create table public.prova_memoria (nome text primary key, valor jsonb not null);
create table public.prova_resultado (
  id     bigserial primary key,
  etapa  text not null,
  item   text not null,
  estado text not null check (estado in ('passou','falhou','erro')),
  visto  jsonb,
  em     timestamptz not null default now()
);
alter table public.prova_controle  enable row level security;
alter table public.prova_memoria   enable row level security;
alter table public.prova_resultado enable row level security;
revoke all on public.prova_controle, public.prova_memoria, public.prova_resultado from anon, authenticated;
grant all on public.prova_controle, public.prova_memoria, public.prova_resultado to service_role;
grant usage on sequence public.prova_resultado_id_seq to service_role;
insert into public.prova_controle (url) values ('__ENDERECO__');

-- Dispara uma etapa do roteiro na função. A chave vai do banco para a função, sem passar por ninguém.
create function public.prova_rodar(p_etapa text) returns bigint
language sql security definer set search_path = public as $$
  select net.http_post(
    url := c.url || '/functions/v1/prova/rodar',
    headers := jsonb_build_object('content-type', 'application/json', 'x-prova', c.chave),
    body := jsonb_build_object('etapa', p_etapa),
    timeout_milliseconds := 140000)
  from prova_controle c;
$$;
revoke execute on function public.prova_rodar(text) from public, anon, authenticated, service_role;

-- As perguntas que a função faz ao banco. Só existem neste projeto; a migração do sistema não as conhece.

-- Quem recusa esta identidade nesta conta é o gatilho? A gravação é sempre desfeita.
create function public.prova_gatilho_recusa(p_conta uuid, p_sub text) returns text
language plpgsql security definer set search_path = public as $$
begin
  insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
    values (p_sub, p_conta, 'custom:hub', '{}'::jsonb, now(), now());
  raise exception 'foi aceita';
exception when others then
  return case when sqlerrm like '%não prevista para esta conta%' then 'recusou'
              when sqlerrm = 'foi aceita' then 'deixou'
              else 'outro motivo: ' || sqlerrm end;
end $$;

-- Tira uma identidade da conta e mede o que veio junto: os códigos sumiram? De quanto foi a suspensão?
-- (90 segundos = o banco conseguiu apagar os códigos; 15 minutos = não conseguiu.)
-- p_como 'direto': apaga a linha e mais nada; se a suspensão nasce, foi o gatilho hub_identidade_mudou.
-- p_como 'sistema': pela função que o sistema usa.
create function public.prova_tirar(p_conta uuid, p_sub text, p_como text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  antes  int;
  saiu   boolean;
  medido jsonb;
begin
  delete from hub_quarentena where user_id = p_conta;
  select count(*) into antes from auth.flow_state where user_id = p_conta;
  if p_como = 'direto' then
    delete from auth.identities where user_id = p_conta and provider = 'custom:hub' and provider_id = p_sub;
    saiu := found;
  else
    saiu := remover_identidade_hub(p_conta, p_sub);
  end if;
  medido := jsonb_build_object(
    'saiu', saiu and not exists (select 1 from auth.identities where user_id = p_conta and provider = 'custom:hub' and provider_id = p_sub),
    'codigosAntes', antes,
    'codigosDepois', (select count(*) from auth.flow_state where user_id = p_conta),
    'suspensaoS', (select round(extract(epoch from ate - now())) from hub_quarentena where user_id = p_conta));
  -- Medida, a suspensão sai: senão ela responderia no lugar da espera de 6 minutos, na etapa seguinte.
  delete from hub_quarentena where user_id = p_conta;
  return medido;
exception when others then
  return jsonb_build_object('motivo', sqlerrm);
end $$;

create function public.prova_encerrar(p_conta uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  antes int;
  ok    boolean;
begin
  select count(*) into antes from auth.sessions where user_id = p_conta;
  ok := encerrar_sessoes(p_conta);
  return jsonb_build_object('conseguiu', ok, 'sessoesAntes', antes, 'sessoesDepois', (select count(*) from auth.sessions where user_id = p_conta));
end $$;

-- Para a etapa "preparar" poder ser repetida: tira só as duas contas inventadas.
create function public.prova_recomecar() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  delete from auth.users where email in ('dona_prova@contas.interno.test', 'nova_prova@exemplo.test');
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.prova_gatilho_recusa(uuid, text), public.prova_tirar(uuid, text, text),
  public.prova_encerrar(uuid), public.prova_recomecar() from public, anon, authenticated;
grant execute on function public.prova_gatilho_recusa(uuid, text), public.prova_tirar(uuid, text, text),
  public.prova_encerrar(uuid), public.prova_recomecar(), public.situacao_das_protecoes() to service_role;

-- As conferências da instalação
insert into public.prova_resultado (etapa, item, estado, visto)
select 'instalar', 'i2.protecoes_de_pe', case when s = 'de_pe' then 'passou' else 'falhou' end, jsonb_build_object('situacao', s)
  from (select public.situacao_das_protecoes() as s) x
union all
-- a conta que já existia não foi mexida pelo teste da instalação, e nenhuma identidade de teste ficou
select 'instalar', 'i3.sem_resto', case when u.email = 'antiga_prova@exemplo.test' and n.n = 0 then 'passou' else 'falhou' end,
       jsonb_build_object('emailDaContaAntiga', u.email, 'identidadesDeTeste', n.n)
  from auth.users u, (select count(*) as n from auth.identities where provider in ('custom:hub', 'prova-da-instalacao')) n
  where u.id = '99999999-9999-4999-8999-999999999999';
