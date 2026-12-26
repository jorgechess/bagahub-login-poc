-- Prova de conceito · a sessão das páginas mora no banco (o mesmo arquivo vale para o Hub, o Sistema A e o B).
-- Só dados fictícios; não usar em produção. Vem DEPOIS das outras migrações, que não mudam.
--
-- As páginas podem rodar em várias cópias, e cada pedido cair numa. O que a pessoa tem aberto fica aqui, no banco do próprio
-- lado: o do Hub no Hub, o do sistema no sistema, para um não depender do outro.
--   1. o número do cookie não está aqui, só o resumo dele: quem lê o banco não monta um cookie;
--   2. o conteúdo chega cifrado, com uma chave que só o servidor das páginas tem: quem lê o banco não vê token nem senha;
--   3. o que decide segurança (quantos erros, quem já usou uma senha sorteada) é contado aqui, numa linha só. Duas cópias ao
--      mesmo tempo fazem fila, e nenhum cookie antigo faz a conta voltar atrás.
-- Só a chave do servidor chama, e só as funções: nem ela lista a tabela.

create table public.paginas_sessoes (
  id        text primary key check (id ~ '^[0-9a-f]{64}$'),
  dados     text not null,
  versao    int not null default 1,
  -- Tentativas de senha e de código sem acertar.
  erros     int not null default 0,
  -- Tentativas devolvidas porque ninguém chegou a conferir (o Auth no limite ou fora do ar).
  devolvidas int not null default 0,
  criada_em timestamptz not null default now(),
  vence_em  timestamptz not null
);
create index paginas_sessoes_vencidas on public.paginas_sessoes (vence_em);

-- O que vale uma vez só, na sessão de quem criou: a senha sorteada e a página que a mostra. Some com a sessão.
create table public.paginas_guardados (
  sessao    text not null references public.paginas_sessoes (id) on delete cascade,
  id        text not null check (id ~ '^[0-9a-f]{64}$'),
  dados     text not null,
  situacao  text not null default 'livre' check (situacao in ('livre', 'fazendo', 'feito')),
  criado_em timestamptz not null default clock_timestamp(),
  vence_em  timestamptz not null,
  primary key (sessao, id)
);
create index paginas_guardados_vencidos on public.paginas_guardados (vence_em);

-- Quando algo que qualquer navegador provoca rodou pela última vez, em qualquer cópia.
create table public.paginas_vezes (
  o_que text primary key,
  em    timestamptz not null
);

alter table public.paginas_sessoes   enable row level security;
alter table public.paginas_guardados enable row level security;
alter table public.paginas_vezes     enable row level security;
revoke all on public.paginas_sessoes, public.paginas_guardados, public.paginas_vezes from anon, authenticated, service_role;

-- Tira o que venceu. Quem chama é toda sessão nova, todo guardado novo e o vigia.
create function public.paginas_limpar() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  delete from paginas_guardados where vence_em <= now();
  delete from paginas_sessoes where vence_em <= now();
  get diagnostics n = row_count;
  return n;
end $$;

create function public.sessao_ler(p_id text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('dados', dados, 'versao', versao) from paginas_sessoes where id = p_id and vence_em > now();
$$;

-- p_no_lugar_de: a sessão que acaba no mesmo instante (o número troca ao entrar).
create function public.sessao_criar(p_id text, p_dados text, p_validade_s int, p_no_lugar_de text default null) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform paginas_limpar();
  delete from paginas_sessoes where id = p_no_lugar_de;
  insert into paginas_sessoes (id, dados, vence_em) values (p_id, p_dados, now() + make_interval(secs => p_validade_s));
  return true;
end $$;

-- Grava só se ninguém gravou depois de quem pede ter lido (p_versao). Falso = mudou ou acabou: leia de novo. Nunca recria: uma
-- sessão encerrada noutra cópia não volta por um pedido que ainda estava em curso.
create function public.sessao_gravar(p_id text, p_dados text, p_versao int) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update paginas_sessoes set dados = p_dados, versao = versao + 1 where id = p_id and versao = p_versao and vence_em > now();
  return found;
end $$;

create function public.sessao_apagar(p_id text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from paginas_sessoes where id = p_id;
  return found;
end $$;

-- Conta uma tentativa ANTES de ela ser conferida, e diz qual é. Muitos pedidos ao mesmo tempo recebem números diferentes: não
-- há como conferir mais do que o limite. Nulo = a sessão já acabou.
create function public.sessao_tentar(p_id text) returns int
language sql security definer set search_path = public as $$
  update paginas_sessoes set erros = erros + 1 where id = p_id and vence_em > now() returning erros;
$$;

-- Acertou: devolve a tentativa. p_todas: zera a conta.
create function public.sessao_acertou(p_id text, p_todas boolean default false) returns void
language sql security definer set search_path = public as $$
  update paginas_sessoes set erros = case when p_todas then 0 else greatest(erros - 1, 0) end where id = p_id;
$$;

-- Ninguém conferiu: a tentativa não conta. No máximo 20 por sessão: provocar falhas não vira tentativa sem limite.
create function public.sessao_devolver(p_id text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update paginas_sessoes set erros = greatest(erros - 1, 0), devolvidas = devolvidas + 1 where id = p_id and devolvidas < 20;
  return found;
end $$;

-- Falso = a sessão já não existe. Guarda poucos: o mais antigo sai para o novo entrar.
create function public.guardado_por(p_sessao text, p_id text, p_dados text, p_validade_s int, p_maximo int default 40) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform paginas_limpar();
  perform 1 from paginas_sessoes where id = p_sessao and vence_em > now() for update;
  if not found then return false; end if;
  delete from paginas_guardados where sessao = p_sessao and id in (
    select id from paginas_guardados where sessao = p_sessao order by criado_em desc offset greatest(p_maximo - 1, 0));
  insert into paginas_guardados (sessao, id, dados, vence_em) values (p_sessao, p_id, p_dados, now() + make_interval(secs => p_validade_s));
  return true;
end $$;

create function public.guardado_ver(p_sessao text, p_id text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('dados', dados, 'situacao', situacao) from paginas_guardados where sessao = p_sessao and id = p_id and vence_em > now();
$$;

-- Lê e apaga, de uma vez: de dois pedidos ao mesmo tempo, um recebe e o outro não.
create function public.guardado_tirar(p_sessao text, p_id text) returns text
language plpgsql security definer set search_path = public as $$
declare
  d text;
  v timestamptz;
begin
  delete from paginas_guardados where sessao = p_sessao and id = p_id returning dados, vence_em into d, v;
  return case when v > now() then d end;
end $$;

-- Toma para si o ato que usa este guardado. Nulo = outro pedido já o tomou (ou venceu): não faça.
create function public.guardado_comecar(p_sessao text, p_id text) returns text
language sql security definer set search_path = public as $$
  update paginas_guardados set situacao = 'fazendo' where sessao = p_sessao and id = p_id and situacao = 'livre' and vence_em > now() returning dados;
$$;

-- O ato acabou. Com p_dados, está feito, e eles tomam o lugar do que havia. Sem, não aconteceu: volta a valer.
create function public.guardado_terminar(p_sessao text, p_id text, p_dados text default null) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update paginas_guardados set dados = coalesce(p_dados, dados), situacao = case when p_dados is null then 'livre' else 'feito' end
    where sessao = p_sessao and id = p_id and situacao = 'fazendo';
  return found;
end $$;

-- Verdadeiro no máximo uma vez a cada tantos segundos, somadas todas as cópias.
create function public.paginas_de_vez_em_quando(p_o_que text, p_segundos int) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  insert into paginas_vezes as v (o_que, em) values (p_o_que, now())
    on conflict (o_que) do update set em = now() where v.em <= now() - make_interval(secs => p_segundos);
  return found;
end $$;

revoke execute on function public.paginas_limpar(), public.sessao_ler(text), public.sessao_criar(text, text, int, text), public.sessao_gravar(text, text, int),
  public.sessao_apagar(text), public.sessao_tentar(text), public.sessao_acertou(text, boolean), public.sessao_devolver(text), public.guardado_por(text, text, text, int, int),
  public.guardado_ver(text, text), public.guardado_tirar(text, text), public.guardado_comecar(text, text), public.guardado_terminar(text, text, text),
  public.paginas_de_vez_em_quando(text, int) from public, anon, authenticated, service_role;
grant execute on function public.paginas_limpar(), public.sessao_ler(text), public.sessao_criar(text, text, int, text), public.sessao_gravar(text, text, int),
  public.sessao_apagar(text), public.sessao_tentar(text), public.sessao_acertou(text, boolean), public.sessao_devolver(text), public.guardado_por(text, text, text, int, int),
  public.guardado_ver(text, text), public.guardado_tirar(text, text), public.guardado_comecar(text, text), public.guardado_terminar(text, text, text),
  public.paginas_de_vez_em_quando(text, int) to service_role;
