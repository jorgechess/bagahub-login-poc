-- Prova de conceito · o freio por endereço de quem visita (o mesmo arquivo vale para o Hub, o Sistema A e o B).
-- Só dados fictícios; não usar em produção. Vem DEPOIS das outras migrações, que não mudam.
--
-- Na Vercel, todo pedido ao Auth sai dos endereços dela, e o limite dele passa a ser do grupo inteiro. Aqui se conta por quem
-- visita, antes de chamar o Auth, e a conta vale em todas as cópias. Cada linha é um balde: cabem tantas tentativas, e volta
-- uma a cada tantos segundos. Basta guardar QUANDO ele volta a estar cheio; daí em diante a linha não diz mais nada, e sai.
-- O endereço não está aqui: só um resumo feito com uma chave que o banco não tem.

create table public.paginas_freio (
  id       text primary key check (id ~ '^[0-9a-f]{64}$'),
  cheio_em timestamptz not null
);
create index paginas_freio_cheios on public.paginas_freio (cheio_em);
alter table public.paginas_freio enable row level security;
revoke all on public.paginas_freio from anon, authenticated, service_role;

-- Pula a linha que outro pedido está usando: assim dois pedidos nunca esperam um pelo outro.
create function public.freio_limpar() returns void
language sql security definer set search_path = public as $$
  delete from paginas_freio where id in (select id from paginas_freio where cheio_em <= clock_timestamp() for update skip locked);
$$;

-- Tira uma tentativa do balde. Falso = não havia, e a espera não aumenta por insistir.
create function public.freio_passar(p_id text, p_cabem int, p_volta_s int) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  agora timestamptz := clock_timestamp();
  uma   interval := make_interval(secs => p_volta_s);
  passou boolean;
begin
  insert into paginas_freio as f (id, cheio_em) values (p_id, agora + uma)
    on conflict (id) do update set cheio_em = greatest(f.cheio_em, agora) + uma
      where greatest(f.cheio_em, agora) + uma <= agora + p_cabem * uma;
  passou := found;
  perform freio_limpar(); -- depois, e não antes: a única linha que este pedido espera é a dele
  return passou;
end $$;

-- A limpeza de sempre (toda sessão nova, todo guardado novo e o vigia) passa a levar também os baldes cheios.
create or replace function public.paginas_limpar() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  perform freio_limpar();
  delete from paginas_guardados where vence_em <= now();
  delete from paginas_sessoes where vence_em <= now();
  get diagnostics n = row_count;
  return n;
end $$;

revoke execute on function public.freio_limpar(), public.freio_passar(text, int, int) from public, anon, authenticated, service_role;
grant execute on function public.freio_passar(text, int, int) to service_role;
