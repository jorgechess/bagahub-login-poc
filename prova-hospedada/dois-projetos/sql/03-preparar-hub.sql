-- No HUB, depois da migração e da conferência. TROCAR __SISTEMA__ pelo endereço do projeto do sistema, sem barra no fim.
create table public.prova_controle (
  id    boolean primary key default true check (id),
  papel text not null,
  outro text not null,
  chave uuid not null default gen_random_uuid()
);
create table public.prova_memoria (nome text primary key, valor jsonb not null);   -- segredos: não consultar
alter table public.prova_controle enable row level security;
alter table public.prova_memoria  enable row level security;
revoke all on public.prova_controle, public.prova_memoria from anon, authenticated;
grant all on public.prova_controle, public.prova_memoria to service_role;
insert into public.prova_controle (papel, outro) values ('hub', '__SISTEMA__');

-- Volta o Hub ao começo: tira todas as pessoas. Só existe neste projeto descartável.
create function public.prova_recomecar() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  delete from acessos where true;
  delete from contas_ligadas where true;
  delete from pessoas where true;
  delete from auth.users where email like '%@contas.interno.test';
  get diagnostics n = row_count;
  delete from fila_avisos where true;
  return n;
end $$;
revoke execute on function public.prova_recomecar() from public, anon, authenticated;
grant execute on function public.prova_recomecar() to service_role;
