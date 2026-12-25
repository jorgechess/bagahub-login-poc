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
