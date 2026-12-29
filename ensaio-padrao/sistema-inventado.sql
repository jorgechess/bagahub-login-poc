-- O que o sistema inventado já tinha antes do Hub: tabelas com dado, regras, uma função e um gatilho em auth.users.
-- Nada aqui sabe do Hub. Roda como o papel do painel (postgres).
create table public.socios (id uuid primary key references auth.users (id) on delete cascade, nome text);
create table public.treinos (id bigserial primary key, dono uuid not null references auth.users (id) on delete cascade, texto text not null);
alter table public.socios enable row level security;
alter table public.treinos enable row level security;
create policy ver_o_meu on public.socios for select to authenticated using (id = (select auth.uid()));
create policy ver_meus_treinos on public.treinos for select to authenticated using (dono = (select auth.uid()));
revoke all on public.socios, public.treinos from anon, authenticated;
grant select on public.socios, public.treinos to authenticated;
grant all on public.socios, public.treinos to service_role;
grant usage, select on sequence public.treinos_id_seq to service_role;

-- Toda conta nova ganha a linha dela, como muitos sistemas fazem.
create function public.conta_nova() returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into socios (id, nome) values (new.id, split_part(new.email, '@', 1));
  insert into treinos (dono, texto) values (new.id, 'treino de ' || split_part(new.email, '@', 1));
  return new;
end $$;
create trigger ao_criar_conta after insert on auth.users for each row execute function public.conta_nova();
