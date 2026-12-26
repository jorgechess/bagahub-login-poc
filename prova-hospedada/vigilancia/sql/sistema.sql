-- Ensaio da vigilância · só no SISTEMA, depois do comum.sql. Quem o executa é o 01-instalar.sql.

create table public.prova_resultado (
  id     bigserial primary key,
  etapa  text not null,
  item   text not null,
  estado text not null check (estado in ('passou','falhou','erro')),
  visto  jsonb,
  em     timestamptz not null default clock_timestamp()
);
-- O destino de teste dos avisos: o que os vigias mandariam ao canal do time.
create table public.prova_aviso (
  id    bigserial primary key,
  quem  text not null,
  texto text not null,
  itens jsonb not null default '[]',
  em    timestamptz not null default clock_timestamp()
);
-- O que cada sessão observada conseguiu ler, de 10 em 10 segundos. sem_trava é o controle: a mesma sessão, na tabela sem
-- a trava do Hub.
create table public.prova_leitura (
  id        bigserial primary key,
  quem      text not null,
  com_trava int,
  sem_trava int,
  motivo    text,
  em        timestamptz not null default clock_timestamp()
);
alter table public.prova_resultado enable row level security;
alter table public.prova_aviso     enable row level security;
alter table public.prova_leitura   enable row level security;
revoke all on public.prova_resultado, public.prova_aviso, public.prova_leitura from anon, authenticated;
grant all on public.prova_resultado, public.prova_aviso, public.prova_leitura to service_role;
grant usage on sequence public.prova_resultado_id_seq, public.prova_aviso_id_seq, public.prova_leitura_id_seq to service_role;

-- A reserva ligou ou desligou, e por quê.
create function public.prova_anotar_reserva() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.ligado, new.motivo) is distinct from (old.ligado, old.motivo) then
    insert into prova_marco (o_que, detalhe) values ('reserva', jsonb_build_object('ligada', new.ligado, 'motivo', new.motivo));
  end if;
  return null;
end $$;
create trigger prova_anotar_reserva after update on public.hub_reserva
  for each row execute function public.prova_anotar_reserva();

-- Dispara uma etapa. A chave vai do banco para a função, sem passar por ninguém.
-- p_seguir: um item segue em erro depois de repetido, e a equipe quer medir o resto assim mesmo. O item continua em erro.
create function public.prova_rodar(p_etapa text, p_seguir boolean default false) returns bigint
language sql security definer set search_path = public as $$
  select net.http_post(
    url := c.eu || '/functions/v1/ensaio/rodar',
    headers := jsonb_build_object('content-type', 'application/json', 'x-ensaio', c.chave),
    body := jsonb_build_object('etapa', p_etapa, 'seguir', p_seguir),
    timeout_milliseconds := 145000)
  from prova_controle c;
$$;
select cron.schedule('prova-olhar', '10 seconds', $tarefa$
  select public.prova_rodar('olhar') where exists (select 1 from public.prova_memoria where nome = 'olhar')
$tarefa$);

-- Derruba e recria um dos três gatilhos de proteção, letra por letra como na migração (um teste confere).
create function public.prova_proteger(p_cair boolean) returns text
language plpgsql security definer set search_path = public as $$
begin
  if p_cair then
    drop trigger if exists hub_identidade_mudou on auth.identities;
  elsif not exists (select 1 from pg_catalog.pg_trigger where tgname = 'hub_identidade_mudou' and tgrelid = 'auth.identities'::regclass) then
  create trigger hub_identidade_mudou after update or delete on auth.identities
    for each row execute function public.identidade_mudou();
  end if;
  return situacao_das_protecoes();
end $$;

-- Volta o sistema ao começo. Ficam os resultados e as chaves entre os dois projetos.
create function public.prova_recomecar() returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from prova_memoria where nome not in ('par', 'outro');
  update hub_reserva set ligado = false, motivo = null, expira_em = null where true;
  delete from auth.users where email like '%@contas.interno.test' or email like '%@exemplo.test';
  update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, por_acertar = null, armou = false, acertado = null where true;
  delete from hub_vigia_problema where true;
  delete from prova_marco where true;
  delete from prova_aviso where true;
  delete from prova_leitura where true;
  perform prova_proteger(false), prova_vigia(true);
end $$;

-- Faz desta conta uma que já virou, sem mais nada do Hub: com o gancho ligado, a senha dela é recusada.
create function public.prova_dar_por_virada(p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into hub_convivencia (user_id, estado) values (p_user, 'virou') on conflict (user_id) do nothing;
end $$;

-- O que a primeira entrada pelo Hub deixaria: a identidade na conta. E um registro da pessoa em cada tabela. O caminho
-- inteiro da entrada já foi provado em dois-projetos; aqui ele é encurtado para não pedir mais passos no painel.
create function public.prova_ligar_identidade(p_user uuid, p_sub uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub') then
    insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
      values (p_sub::text, p_user, 'custom:hub', jsonb_build_object('sub', p_sub), now(), now());
  end if;
  delete from hub_ligacao_pendente where user_id = p_user;
  if not exists (select 1 from registros where dono = p_user) then insert into registros (dono, texto) values (p_user, 'registro'); end if;
  if not exists (select 1 from linha_de_base where dono = p_user) then insert into linha_de_base (dono, texto) values (p_user, 'base'); end if;
end $$;

create function public.prova_conta(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  return jsonb_build_object(
    'situacao', situacao_da_conta(p_user),
    'ativo', (select ativo from hub_estado where user_id = p_user),
    'origem', (select origem from hub_estado where user_id = p_user),
    'senha_do_hub_em_dia', exists (select 1 from hub_senha where user_id = p_user and versao = esperada),
    'identidades_do_hub', (select count(*) from auth.identities where user_id = p_user and provider = 'custom:hub'),
    'bloqueio_no_auth', (select coalesce(banned_until > now(), false) from auth.users where id = p_user),
    'o_banco_diz_que_gravou', exists (select 1 from hub_bloqueio where user_id = p_user and posto is not null));
end $$;

-- Põe e tira só o bloqueio, sem mexer em sessão: separa o que o bloqueio recusa do que a sessão apagada recusa.
create function public.prova_bloquear(p_user uuid, p_por boolean) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update auth.users set banned_until = case when p_por then now() + interval '100 years' end where id = p_user;
  return (select coalesce(banned_until > now(), false) from auth.users where id = p_user);
end $$;

-- Quem recusa apagar a identidade do Hub é o gatilho? A exclusão é sempre desfeita.
create function public.prova_quem_guarda_a_identidade(p_user uuid) returns text
language plpgsql security definer set search_path = public as $$
begin
  delete from auth.identities where user_id = p_user and provider = 'custom:hub';
  raise exception 'foi aceita';
exception when others then
  return case when sqlerrm like '%Só o time desliga a identidade do Hub%' then 'o gatilho'
              when sqlerrm = 'foi aceita' then 'ninguém' else 'outro motivo: ' || sqlerrm end;
end $$;

-- Muitos pedidos iguais de uma vez, todos do endereço deste banco. Devolve os números deles.
create function public.prova_disparar(p_url text, p_cabecalhos jsonb, p_corpo jsonb, p_n int) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ids jsonb := '[]'::jsonb;
begin
  for i in 1..p_n loop
    ids := ids || to_jsonb(net.http_post(url := p_url, headers := p_cabecalhos, body := p_corpo, timeout_milliseconds := 20000));
  end loop;
  return ids;
end $$;
create function public.prova_respostas(p_ids jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  return (select coalesce(jsonb_object_agg(s, jsonb_build_object('quantas', n, 'exemplo', x)), '{}'::jsonb) from (
    select coalesce(r.status_code::text, 'sem resposta') as s, count(*) as n, left(min(r.content), 200) as x
      from jsonb_array_elements_text(p_ids) i left join net._http_response r on r.id = i::bigint group by 1) q);
end $$;

-- Sobrou algo do Hub neste banco depois da desinstalação? Vazio = nada.
create function public.prova_sobrou() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(n), '[]'::jsonb) from (
    select tablename::text as n from pg_tables where schemaname = 'public' and tablename in ('hub_estado','hub_convivencia','hub_reserva','hub_vigia')
    union all select policyname::text from pg_policies where policyname like '%\_trava'
    union all select tgname::text from pg_trigger where tgname in ('hub_vigiar_identidades','hub_identidade_mudou','hub_guardar_credencial')) q;
$$;

revoke execute on function public.prova_anotar_reserva(), public.prova_rodar(text, boolean), public.prova_proteger(boolean), public.prova_recomecar(),
  public.prova_dar_por_virada(uuid), public.prova_ligar_identidade(uuid, uuid), public.prova_conta(uuid), public.prova_bloquear(uuid, boolean),
  public.prova_quem_guarda_a_identidade(uuid), public.prova_disparar(text, jsonb, jsonb, int), public.prova_respostas(jsonb), public.prova_sobrou()
  from public, anon, authenticated, service_role;
grant execute on function public.prova_proteger(boolean), public.prova_recomecar(), public.prova_dar_por_virada(uuid),
  public.prova_ligar_identidade(uuid, uuid), public.prova_conta(uuid), public.prova_bloquear(uuid, boolean), public.prova_quem_guarda_a_identidade(uuid),
  public.prova_disparar(text, jsonb, jsonb, int), public.prova_respostas(jsonb), public.prova_sobrou() to service_role;

insert into public.prova_resultado (etapa, item, estado, visto)
  select 'instalar', 'a0.protecoes_de_pe', case when s = 'de_pe' then 'passou' else 'falhou' end, jsonb_build_object('situacao', s)
  from (select public.situacao_das_protecoes() as s) x;
