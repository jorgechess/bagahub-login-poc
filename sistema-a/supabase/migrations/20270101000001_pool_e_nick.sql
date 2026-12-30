-- Prova de conceito · o sistema recebe do Hub a pool e o nick de quem já virou. O mesmo arquivo vale para o Sistema A e o B.
-- Só dados fictícios; não usar em produção. Vem DEPOIS das outras migrações, que não mudam.
--
-- Duas partes. A primeira é o MODELO do que cada sistema escreve: as tabelas são dele, e só ele sabe onde moram a pool e o nick e a
-- quem eles dão permissão. A segunda é igual para todos (é a que está em padrao/2-instalar.sql) e decide QUANDO gravar.

-- >>> O QUE É DESTE SISTEMA (o modelo) ---------------------------------------------------------------------------------

create table public.pools_daqui (
  id   uuid primary key default gen_random_uuid(),
  nome text not null
);
alter table public.perfis add column pool_id uuid references public.pools_daqui (id), add column cuida_da_pool boolean not null default false;
-- Nicks que, sozinhos, abrem alguma coisa aqui: quem ganhasse um deles ganharia a permissão junto.
create table public.nicks_com_permissao (nick text primary key check (nick = lower(nick)));

alter table public.pools_daqui         enable row level security;
alter table public.nicks_com_permissao enable row level security;
revoke all on public.pools_daqui, public.nicks_com_permissao from anon, authenticated;
grant select on public.pools_daqui, public.nicks_com_permissao to service_role;

-- 'livre' | 'nick_repetido' | 'nick_reservado'. O Hub pergunta antes de trocar um nick; e gravar_cadastro_daqui confere de novo.
create function public.nick_serve_aqui(p_user uuid, p_nick text) returns text
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from perfis where lower(nick) = lower(p_nick) and id <> p_user) then 'nick_repetido'
              when exists (select 1 from nicks_com_permissao where nick = lower(p_nick)) and not exists (select 1 from perfis where id = p_user and lower(nick) = lower(p_nick)) then 'nick_reservado'
              else 'livre' end;
$$;

-- Quem grava. Só é chamada por aplicar_cadastro, que já conferiu quem manda e desfaz tudo se a resposta não for 'aplicado'.
--   p_muda_nick, p_muda_pool  o que o Hub manda agora. Falso = não toque
--   p_pool                    o identificador da pool DAQUI. Nulo = tire a pool
--   p_por_dono                foi um dono do Hub que escolheu esta pool
-- Conta sem linha no perfil: diz que não achou. "Aplicado" sem gravar nada faria o Hub mostrar como igual o que não está.
-- O papel de ninguém entra aqui.
create function public.gravar_cadastro_daqui(p_user uuid, p_muda_nick boolean, p_nick text, p_muda_pool boolean, p_pool text, p_por_dono boolean) returns text
language plpgsql security definer set search_path = public as $$
declare
  p     perfis%rowtype;
  serve text;
begin
  select * into p from perfis where id = p_user for update;
  if not found then return 'sem_perfil'; end if;
  if p_muda_nick then
    serve := nick_serve_aqui(p_user, p_nick);
    if serve <> 'livre' then return serve; end if;
    update perfis set nick = p_nick where id = p_user;
  end if;
  if p_muda_pool and p.pool_id::text is distinct from p_pool then
    if p.cuida_da_pool and not p_por_dono then return 'precisa_de_dono'; end if;
    if p_pool is not null and not exists (select 1 from pools_daqui where id::text = p_pool) then return 'pool_nao_existe'; end if;
    update perfis set pool_id = p_pool::uuid where id = p_user;
  end if;
  return 'aplicado';
end $$;

-- O time daqui exclui uma pool. O sistema não sabe quais são par de uma do Hub, mas sabe em quem o Hub manda: se alguém assim está
-- nela, não exclui. 'excluida' | 'manda_o_hub' | 'tem_gente' | 'nao_existe'. A linha presa segura quem estiver entrando nela agora.
create function public.excluir_pool_daqui(p_pool uuid) returns text
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from pools_daqui where id = p_pool for update;
  if not found then return 'nao_existe'; end if;
  if exists (select 1 from perfis p where p.pool_id = p_pool and (public.cadastro_da_conta(p.id) ->> 'pool_do_hub')::boolean) then return 'manda_o_hub'; end if;
  if exists (select 1 from perfis p where p.pool_id = p_pool) then return 'tem_gente'; end if;
  delete from pools_daqui where id = p_pool;
  return 'excluida';
end $$;

revoke execute on function public.nick_serve_aqui(uuid, text), public.gravar_cadastro_daqui(uuid, boolean, text, boolean, text, boolean), public.excluir_pool_daqui(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.nick_serve_aqui(uuid, text), public.excluir_pool_daqui(uuid) to service_role;

-- <<< FIM DO QUE É DESTE SISTEMA ----------------------------------------------------------------------------------------

-- >>> PARTE COMUM (igual em padrao/2-instalar.sql; um teste confere) ------------------------------------------------------

-- Qual função deste sistema grava o nick e a pool. Sem linha = o sistema não usa isto, e nada muda nele.
create table public.hub_cadastro_config (
  id       boolean primary key default true check (id),
  funcao   text not null,
  usa_pool boolean not null
);

-- O que o Hub mandou para cada conta, e o que aconteceu. Sem linha = o Hub nunca mandou nada nela.
create table public.hub_cadastro (
  user_id         uuid primary key references auth.users (id) on delete cascade,
  hub_sub         uuid,
  versao          bigint,                          -- o último número aplicado, ou aquele até onde o que o Hub disse já não vale
  situacao        text,
  nick_do_hub     boolean not null default false,  -- quem manda no nick desta conta, agora, é o Hub: trave o campo aqui
  pool_do_hub     boolean not null default false,
  saida_por_dizer boolean not null default false,  -- saiu do grupo, e o Hub ainda não sabe
  em              timestamptz not null default now()
);
alter table public.hub_cadastro_config enable row level security;
alter table public.hub_cadastro        enable row level security;

-- Só no painel do banco. A função recebe (conta, muda o nick?, nick, muda a pool?, pool, por dono?) e devolve texto. Nulo = desliga.
create function public.usar_cadastro(p_funcao text, p_usa_pool boolean default true) returns text
language plpgsql security definer set search_path = public as $$
declare
  f regprocedure := to_regprocedure(p_funcao || '(uuid,boolean,text,boolean,text,boolean)');
begin
  if p_funcao is null then
    delete from hub_cadastro_config;
    update hub_cadastro set nick_do_hub = false, pool_do_hub = false;
    return 'desligado';
  end if;
  if f is null or (select prorettype from pg_proc where oid = f) <> 'text'::regtype then
    raise exception 'NÃO LIGADO: a função não existe, ou não tem os parâmetros do modelo. Escreva com o esquema, como em public.gravar_cadastro.';
  end if;
  if (select prosrc from pg_proc where oid = f) like '%FALTA ADAPTAR%' then
    raise exception 'NÃO LIGADO: a função ainda tem "FALTA ADAPTAR". Escreva a conferência em cada um desses pontos e tire a marca.';
  end if;
  if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute') then
    raise exception 'NÃO LIGADO: qualquer pessoa poderia chamar essa função pela API e mudar o nick e a pool de outra. Tire a permissão de public, anon e authenticated.';
  end if;
  insert into hub_cadastro_config (funcao, usa_pool) select format('%I.%I', n.nspname, p.proname), p_usa_pool from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.oid = f
    on conflict (id) do update set funcao = excluded.funcao, usa_pool = excluded.usa_pool;
  return 'ligado';
end $$;

-- Aplica o que o Hub respondeu em "cadastro". Tudo ou nada: se o nick é recusado, a pool também não entra. Decide pelo número:
-- resposta repetida ou atrasada não faz mal.
--   'aplicado'           nick e pool estão como o Hub disse
--   'nao_manda'          o Hub não manda nesta pessoa, ou a resposta não é uma das combinadas: nada foi tocado
--   'nao_usa'            este sistema não disse como gravar
--   'ainda_nao_virou'    quem manda nesta conta ainda é o sistema
--   'antigo'             já se aplicou algo mais novo
--   'falta_dizer_saida'  ela saiu do grupo e voltou, e o Hub ainda não soube da saída: diga primeiro (cadastro_saiu, no Hub)
--   'pool_sem_par'       a pool não tem equivalente aqui
--   'nick_repetido' | 'nick_reservado' | 'pool_nao_existe' | 'precisa_de_dono' | 'sem_perfil'   a função do sistema recusou
create function public.aplicar_cadastro(p_user uuid, p_sub uuid, p_cadastro jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare
  c         hub_cadastro_config%rowtype;
  h         hub_cadastro%rowtype;
  v         bigint;
  muda_nick boolean;
  muda_pool boolean;
  nick      text := p_cadastro #>> '{nick,valor}';
  pool      text;
  r         text;
begin
  if jsonb_typeof(p_cadastro -> 'versao') is distinct from 'number' then return 'nao_manda'; end if;
  v := trunc((p_cadastro ->> 'versao')::numeric);
  muda_nick := coalesce(p_cadastro #> '{nick,manda}' = 'true'::jsonb, false);
  muda_pool := coalesce(p_cadastro #> '{pool,manda}' = 'true'::jsonb, false);
  if not muda_nick and not muda_pool then
    -- O Hub deixou de mandar: o campo volta a ser daqui, com o valor que está nele.
    update hub_cadastro set nick_do_hub = false, pool_do_hub = false, situacao = null, versao = v, em = now()
      where user_id = p_user and hub_sub = p_sub and coalesce(versao, 0) < v;
    return 'nao_manda';
  end if;
  select * into c from hub_cadastro_config;
  if c.funcao is null then return 'nao_usa'; end if;
  muda_pool := muda_pool and c.usa_pool;
  if not muda_nick and not muda_pool then return 'nao_usa'; end if;

  perform 1 from hub_convivencia where user_id = p_user for update;
  if situacao_da_conta(p_user) <> 'virou' or hub_sub_esperado(p_user) is distinct from p_sub then return 'ainda_nao_virou'; end if;
  select * into h from hub_cadastro where user_id = p_user and hub_sub = p_sub for update;   -- de outra pessoa: não conta
  if h.saida_por_dizer then return 'falta_dizer_saida'; end if;
  if h.versao > v then return 'antigo'; end if;
  -- Já aplicado. Menos se, desde então, alguém daqui rodou usar_cadastro: o campo voltou a ser daqui, ou a pool passou a contar, e o
  -- valor pode ser outro. Aí grava de novo, com o mesmo número.
  if h.versao = v and (h.situacao is distinct from 'aplicado' or (h.nick_do_hub = muda_nick and h.pool_do_hub = muda_pool)) then return 'aplicado'; end if;

  if muda_nick and coalesce(nick, '') = '' then return 'nao_manda'; end if;
  if muda_pool then
    case p_cadastro #>> '{pool,situacao}'
      when 'tem' then
        pool := p_cadastro #>> '{pool,ref}';
        if coalesce(pool, '') = '' then return 'nao_manda'; end if;
      when 'sem_pool' then pool := null;
      when 'sem_par' then r := 'pool_sem_par';
      else return 'nao_manda';
    end case;
  end if;

  if r is null then
    begin
      execute format('select %s($1, $2, $3, $4, $5, $6)', c.funcao) into r
        using p_user, muda_nick, nick, muda_pool, pool, coalesce(p_cadastro #> '{pool,por_dono}' = 'true'::jsonb, false);
      if r is distinct from 'aplicado' then raise exception 'recusado' using errcode = 'HB001'; end if;   -- desfaz o que ela já tivesse gravado
    exception
      when sqlstate 'HB001' then null;
      when unique_violation then r := 'nick_repetido';
      when foreign_key_violation or invalid_text_representation then r := 'pool_nao_existe';
    end;
    if r is null or r not in ('aplicado', 'nick_repetido', 'nick_reservado', 'pool_nao_existe', 'precisa_de_dono', 'sem_perfil') then
      raise exception 'A função % respondeu algo que não é do combinado.', c.funcao;
    end if;
  end if;
  insert into hub_cadastro (user_id, hub_sub, versao, situacao, nick_do_hub, pool_do_hub)
    values (p_user, p_sub, case when r = 'aplicado' then v when h.versao = v then v - 1 else h.versao end, r, muda_nick, muda_pool)   -- recusado não conta como aplicado
    on conflict (user_id) do update set hub_sub = excluded.hub_sub, versao = excluded.versao, situacao = excluded.situacao,
      nick_do_hub = excluded.nick_do_hub, pool_do_hub = excluded.pool_do_hub, saida_por_dizer = false, em = now();
  return r;
end $$;

-- Quem virou e saiu do grupo, por onde for: o sistema volta a mandar na hora, com o valor que está nele. E fica anotado que o Hub
-- precisa saber: até lá nada do que ele guardava entra, mesmo que a pessoa volte antes.
create function public.cadastro_ao_sair() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.estado = 'virou' and new.estado <> 'virou' then
    insert into hub_cadastro (user_id, hub_sub, saida_por_dizer) select e.user_id, e.hub_sub, true from hub_estado e where e.user_id = new.user_id and e.hub_sub is not null
      on conflict (user_id) do update set hub_sub = excluded.hub_sub, situacao = null, nick_do_hub = false, pool_do_hub = false, saida_por_dizer = true, em = now();
  end if;
  return null;
end $$;
create trigger cadastro_ao_sair after update of estado on public.hub_convivencia for each row execute function public.cadastro_ao_sair();

-- As saídas que o Hub ainda não sabe. Com p_sub, só a dela.
create function public.saidas_por_dizer(p_sub uuid default null) returns setof uuid
language sql stable security definer set search_path = public as $$
  select hub_sub from hub_cadastro where saida_por_dizer and hub_sub is not null and (p_sub is null or hub_sub = p_sub) order by em limit 50;
$$;
-- O Hub soube. p_versao: o que ele devolveu. O que ele tenha dito até esse número já não vale.
create function public.saida_dita(p_sub uuid, p_versao bigint) returns void
language sql security definer set search_path = public as $$
  update hub_cadastro set saida_por_dizer = false, versao = p_versao, em = now() where hub_sub = p_sub and saida_por_dizer;
$$;

-- Para o servidor do sistema: quem manda no nick e na pool desta conta. É o que trava os campos na tela do time, e o que o Hub
-- pergunta antes de copiar ou trocar algo.
create function public.cadastro_da_conta(p_user uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'virou', situacao_da_conta(p_user) = 'virou' and not coalesce(h.saida_por_dizer, false),
    'usa', c.funcao is not null, 'usa_pool', coalesce(c.usa_pool, false),
    'nick_do_hub', coalesce(h.nick_do_hub, false), 'pool_do_hub', coalesce(h.pool_do_hub, false), 'situacao', h.situacao)
  from (select 1) x left join hub_cadastro_config c on true left join hub_cadastro h on h.user_id = p_user;
$$;

-- <<< FIM DA PARTE COMUM --------------------------------------------------------------------------------------------------

revoke all on public.hub_cadastro_config, public.hub_cadastro from anon, authenticated, service_role;
revoke execute on function public.usar_cadastro(text, boolean), public.aplicar_cadastro(uuid, uuid, jsonb), public.cadastro_ao_sair(), public.saidas_por_dizer(uuid),
  public.saida_dita(uuid, bigint), public.cadastro_da_conta(uuid) from public, anon, authenticated, service_role;
grant execute on function public.aplicar_cadastro(uuid, uuid, jsonb), public.saidas_por_dizer(uuid), public.saida_dita(uuid, bigint), public.cadastro_da_conta(uuid) to service_role;

select public.usar_cadastro('public.gravar_cadastro_daqui');
