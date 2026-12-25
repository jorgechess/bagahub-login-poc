-- No SISTEMA, depois da migração e da conferência. TROCAR as duas marcas, sem barra no fim:
--   __HUB__      o endereço do projeto do Hub
--   __SISTEMA__  o endereço deste projeto
create extension if not exists pg_net with schema extensions;

create table public.prova_controle (
  id    boolean primary key default true check (id),
  papel text not null,
  outro text not null,
  url   text not null,
  chave uuid not null default gen_random_uuid()   -- sorteada aqui; ninguém precisa vê-la
);
create table public.prova_memoria (nome text primary key, valor jsonb not null);   -- segredos: não consultar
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
insert into public.prova_controle (papel, outro, url) values ('sistema', '__HUB__', '__SISTEMA__');

-- Dispara uma etapa do roteiro na função. A chave vai do banco para a função, sem passar por ninguém.
create function public.prova_rodar(p_etapa text) returns bigint
language sql security definer set search_path = public as $$
  select net.http_post(
    url := c.url || '/functions/v1/prova/rodar',
    headers := jsonb_build_object('content-type', 'application/json', 'x-prova', c.chave),
    body := jsonb_build_object('etapa', p_etapa),
    timeout_milliseconds := 145000)
  from prova_controle c;
$$;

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

-- Volta o sistema ao começo: tira todas as contas e desliga a reserva. Só existe neste projeto descartável.
create function public.prova_recomecar() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  update hub_reserva set ligado = false, expira_em = null where true;
  delete from auth.users where email like '%@contas.interno.test' or email like '%@exemplo.test';
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.prova_rodar(text), public.prova_gatilho_recusa(uuid, text), public.prova_recomecar() from public, anon, authenticated;
revoke execute on function public.prova_rodar(text) from service_role;
grant execute on function public.prova_gatilho_recusa(uuid, text), public.prova_recomecar(),
  public.hub_sub_esperado(uuid), public.reserva_ligada() to service_role;

insert into public.prova_resultado (etapa, item, estado, visto)
select 'instalar', 'i1.protecoes_de_pe', case when s = 'de_pe' then 'passou' else 'falhou' end, jsonb_build_object('situacao', s)
  from (select public.situacao_das_protecoes() as s) x;
