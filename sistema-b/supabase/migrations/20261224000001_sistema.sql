-- Prova de conceito · banco de um sistema (o mesmo arquivo vale para o Sistema A e o B).
-- Só dados fictícios; não usar em produção.
-- Tem: uma imitação mínima do que o sistema já tinha (perfis, registros) e o que o Hub acrescenta:
-- o estado de cada conta segundo o Hub, a reserva para quando o Hub cai, a trava no banco, o gancho do
-- token do sistema e a retirada local feita pelo time.

-- 1. O que o sistema já tinha (imitação mínima) ---------------------------------------------------------

create table public.perfis (
  id    uuid primary key references auth.users (id) on delete cascade,
  nick  text not null check (nick ~ '^[A-Za-z0-9_.-]{3,30}$'),
  ativo boolean not null default true
);
create unique index perfis_nick_unico on public.perfis (lower(nick));

create table public.registros (
  id    bigserial primary key,
  dono  uuid not null references auth.users (id) on delete cascade,
  texto text not null
);

-- Só para a linha de base do teste 5: mesma regra de dono, SEM a trava do Hub.
create table public.linha_de_base (
  id    bigserial primary key,
  dono  uuid not null references auth.users (id) on delete cascade,
  texto text not null
);

-- 2. O que o Hub acrescenta ------------------------------------------------------------------------------

create table public.hub_estado (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  -- Nulo só numa retirada local de conta que ainda não tinha estado (o time bloqueia antes de a pessoa entrar).
  hub_sub      uuid unique,
  ativo        boolean not null,
  papel        text,
  nivel        text,
  conferido_em timestamptz not null,
  origem       text not null check (origem in ('entrada','aviso','consulta','local')),
  check (hub_sub is not null or (origem = 'local' and not ativo))
);

create table public.hub_reserva (
  id        boolean primary key default true check (id),
  ligado    boolean not null default false,
  desde     timestamptz,
  expira_em timestamptz,
  motivo    text
);
insert into public.hub_reserva (id) values (true);

create table public.hub_ligacao_pendente (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  hub_sub   uuid not null unique,
  criado_em timestamptz not null default now()
);

-- 3. A trava no banco ------------------------------------------------------------------------------------
-- Mesmo com token válido, o banco só entrega dado a quem o Hub confirmou há menos de 240 segundos
-- (ou com a reserva ligada), e só se a conta tem a identidade do Hub que o estado diz, e nenhuma outra.

create function public.reserva_ligada() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hub_reserva where ligado and expira_em > now());
$$;

create function public.acesso_valido() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from hub_estado e
    where e.user_id = auth.uid()
      and e.ativo
      and (e.conferido_em > now() - interval '240 seconds' or reserva_ligada())
      and exists (select 1 from auth.identities i where i.user_id = e.user_id
                  and i.provider = 'custom:hub' and i.provider_id = e.hub_sub::text)
      and not exists (select 1 from auth.identities i where i.user_id = e.user_id
                  and i.provider = 'custom:hub' and i.provider_id <> e.hub_sub::text)
  );
$$;

alter table public.perfis               enable row level security;
alter table public.registros            enable row level security;
alter table public.linha_de_base        enable row level security;
alter table public.hub_estado           enable row level security;
alter table public.hub_reserva          enable row level security;
alter table public.hub_ligacao_pendente enable row level security;

create policy perfis_ler on public.perfis for select to authenticated using (id = auth.uid());
create policy perfis_trava on public.perfis as restrictive for all to authenticated using (public.acesso_valido());
create policy registros_ler on public.registros for select to authenticated using (dono = auth.uid());
create policy registros_trava on public.registros as restrictive for all to authenticated using (public.acesso_valido());
create policy linha_de_base_ler on public.linha_de_base for select to authenticated using (dono = auth.uid());
create policy hub_estado_ler on public.hub_estado for select to authenticated using (user_id = auth.uid());
-- hub_reserva e hub_ligacao_pendente: sem política. Só o servidor.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
grant select on public.perfis, public.registros, public.linha_de_base, public.hub_estado to authenticated;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- 4. Gancho do token de acesso do sistema ----------------------------------------------------------------

create function public.nega(mensagem text) returns jsonb
language sql immutable as $$
  select jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', mensagem));
$$;

create function public.gancho_token(event jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  uid       uuid := (event ->> 'user_id')::uuid;
  metodo    text := coalesce(event ->> 'authentication_method', '');
  e         hub_estado%rowtype;
  tem       boolean;
  pendente  boolean;
  tem_ident boolean;
  deixa     jsonb := jsonb_build_object('claims', event -> 'claims');
begin
  select * into e from hub_estado where user_id = uid;
  tem := found;

  -- Retirada local: nada reativa, nem a entrada pelo Hub, até o time liberar no próprio sistema.
  if tem and not e.ativo and e.origem = 'local' then
    return nega('Acesso retirado neste sistema. Fale com o time.');
  end if;

  -- Entrada pelo Hub: o gancho do Hub acabou de conferir; o servidor do sistema acerta o estado em seguida.
  if metodo = 'oauth' then
    return deixa;
  end if;

  pendente  := exists (select 1 from hub_ligacao_pendente where user_id = uid);
  tem_ident := exists (select 1 from auth.identities where user_id = uid and provider = 'custom:hub');

  if metodo = 'token_refresh' then
    if tem and e.ativo then return deixa; end if;
    if not tem and pendente and not tem_ident then return deixa; end if;
    return nega('Sessão encerrada: sem acesso confirmado pelo Hub.');
  end if;

  if metodo in ('password', 'magiclink', 'otp') then
    -- Exceção da primeira ligação: o time já confirmou a conta e ela ainda não tem a identidade do Hub.
    -- A sessão só serve para ligar a conta ao Hub: sem a identidade, a trava do banco não entrega dado.
    if pendente and not tem_ident and (not tem or e.ativo) then return deixa; end if;
    -- Reserva: só com a reserva ligada e só para quem estava ativo.
    if tem and e.ativo and reserva_ligada() then return deixa; end if;
    return nega('Entre pelo Hub.');
  end if;

  -- Qualquer outro método (recuperação de senha, convite, troca de e-mail, anônimo, método novo).
  return nega('Entre pelo Hub.');
end $$;

create function public.gancho_antes_de_criar(event jsonb) returns jsonb
language sql immutable as $$
  select public.nega('Cadastro só pelo time do Hub.');
$$;

-- 5. Ninguém troca o próprio e-mail para um endereço do domínio interno ---------------------------------
-- (é por esse endereço que a conta do Hub se liga à conta daqui na primeira entrada)

create function public.travar_email() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email is distinct from old.email and lower(new.email) like '%@contas.interno.test' then
    raise exception 'Troca de e-mail não permitida.' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger travar_email before update of email on auth.users
  for each row execute function public.travar_email();

-- 6. Funções do servidor do sistema ----------------------------------------------------------------------

create function public.encerrar_sessoes(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from auth.sessions where user_id = p_user;
  return true;
exception when others then
  return false;
end $$;

-- 6a. A trava da retirada local, NO BANCO --------------------------------------------------------------
-- Linha com origem 'local' e ativo falso só muda pela liberação do time (liberar_retirada_local).
-- Qualquer outra gravação que tente reativar, trocar a origem ou apagar a linha falha em voz alta.
-- Isso vale mesmo se o servidor errar a leitura ou gravar atrasado (corrida com a retirada).

create function public.proteger_retirada_local() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(current_setting('hub.liberando', true), '') = '1' then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  if old.origem = 'local' and not old.ativo then
    if tg_op = 'DELETE' then
      -- A única exclusão aceita é a que acompanha a exclusão da própria conta.
      if exists (select 1 from auth.users where id = old.user_id) then
        raise exception 'Retirada local: só o time libera.' using errcode = 'check_violation';
      end if;
      return old;
    end if;
    if new.ativo or new.origem <> 'local' or new.user_id <> old.user_id then
      raise exception 'Retirada local: só o time libera.' using errcode = 'check_violation';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

create trigger proteger_retirada_local before update or delete on public.hub_estado
  for each row execute function public.proteger_retirada_local();

-- O time retira no próprio sistema. Funciona também para conta que ainda não tinha estado.
create function public.retirar_local(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem)
    values (p_user, null, false, now(), 'local')
    on conflict (user_id) do update set ativo = false, origem = 'local', conferido_em = now();
  delete from hub_ligacao_pendente where user_id = p_user;
  perform encerrar_sessoes(p_user);
  return true;
end $$;

-- Só o time: a linha volta a seguir o Hub (continua inativa até o Hub dizer o contrário).
create function public.liberar_retirada_local(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  l hub_estado%rowtype;
begin
  select * into l from hub_estado where user_id = p_user and origem = 'local' and not ativo for update;
  if not found then
    return jsonb_build_object('liberado', false);
  end if;
  perform set_config('hub.liberando', '1', true);
  if l.hub_sub is null then
    delete from hub_estado where user_id = p_user;
  else
    update hub_estado set origem = 'consulta', conferido_em = now() where user_id = p_user;
  end if;
  perform set_config('hub.liberando', '', true);
  return jsonb_build_object('liberado', true, 'hub_sub', l.hub_sub);
end $$;

-- 6b. Gravar o que o Hub disse, numa transação só -------------------------------------------------------
-- Substitui o "ler, decidir e gravar por cima" no servidor. Devolve:
--   'gravado'        estado gravado (e a pendência da primeira ligação acertada)
--   'retirada_local' a conta tem retirada local: nada mudou
--   'outra_pessoa'   a conta já pertence a outra pessoa do Hub: nada mudou
-- Ao gravar, limpa o estado e a pendência que aquele hub_sub tinha em OUTRA conta (troca de conta feita
-- pelo time), sem apagar retirada local.
create function public.gravar_estado_do_hub(
  p_user uuid, p_sub uuid, p_ativo boolean, p_papel text, p_nivel text, p_origem text, p_confirmada boolean
) returns text
language plpgsql security definer set search_path = public as $$
declare
  atual hub_estado%rowtype;
  ant   hub_estado%rowtype;
begin
  if p_origem not in ('entrada', 'aviso', 'consulta') then
    raise exception 'origem invalida' using errcode = 'check_violation';
  end if;

  select * into atual from hub_estado where user_id = p_user for update;
  if found and not atual.ativo and atual.origem = 'local' then
    return 'retirada_local';
  end if;
  if found and atual.hub_sub is not null and atual.hub_sub <> p_sub then
    return 'outra_pessoa';
  end if;

  for ant in select * from hub_estado where hub_sub = p_sub and user_id <> p_user for update loop
    if not ant.ativo and ant.origem = 'local' then
      update hub_estado set hub_sub = null where user_id = ant.user_id;   -- a retirada local fica
    else
      delete from hub_estado where user_id = ant.user_id;
      perform encerrar_sessoes(ant.user_id);
    end if;
  end loop;
  delete from hub_ligacao_pendente where hub_sub = p_sub and user_id <> p_user;

  -- Se uma retirada local entrou entre a leitura acima e esta gravação, o gatilho recusa e tudo é desfeito.
  insert into hub_estado (user_id, hub_sub, ativo, papel, nivel, conferido_em, origem)
    values (p_user, p_sub, p_ativo, p_papel, p_nivel, now(), p_origem)
    on conflict (user_id) do update
      set hub_sub = excluded.hub_sub, ativo = excluded.ativo, papel = excluded.papel, nivel = excluded.nivel,
          conferido_em = excluded.conferido_em, origem = excluded.origem;

  if not p_ativo then
    perform encerrar_sessoes(p_user);
  end if;

  if p_ativo and p_confirmada
     and not exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub') then
    insert into hub_ligacao_pendente (user_id, hub_sub) values (p_user, p_sub)
      on conflict (user_id) do update set hub_sub = excluded.hub_sub, criado_em = now();
  else
    delete from hub_ligacao_pendente where user_id = p_user;
  end if;
  return 'gravado';
end $$;

-- O Hub diz que aquela pessoa não tem (mais) conta prevista aqui: acaba a pendência e o acesso que o
-- hub_sub tinha, sem tocar em retirada local.
create function public.limpar_hub_sub(p_sub uuid) returns int
language plpgsql security definer set search_path = public as $$
declare
  l hub_estado%rowtype;
  n int := 0;
begin
  delete from hub_ligacao_pendente where hub_sub = p_sub;
  for l in select * from hub_estado where hub_sub = p_sub and ativo for update loop
    update hub_estado set ativo = false, origem = 'aviso', conferido_em = now() where user_id = l.user_id;
    perform encerrar_sessoes(l.user_id);
    n := n + 1;
  end loop;
  return n;
end $$;

create function public.remover_identidade_hub(p_user uuid, p_sub text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from auth.identities where user_id = p_user and provider = 'custom:hub' and provider_id = p_sub;
  return true;
exception when others then
  return false;
end $$;

create function public.identidades_hub(p_user uuid) returns setof text
language sql stable security definer set search_path = public as $$
  select provider_id from auth.identities where user_id = p_user and provider = 'custom:hub';
$$;

create function public.existe_conta(p_nick text, p_email text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from perfis where lower(nick) = lower(p_nick))
      or exists (select 1 from auth.users where lower(email) = lower(p_email));
$$;

revoke execute on all functions in schema public from public, anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.gancho_token(jsonb), public.gancho_antes_de_criar(jsonb), public.nega(text)
  to supabase_auth_admin;
grant execute on function public.acesso_valido(), public.reserva_ligada() to authenticated;
grant execute on function public.encerrar_sessoes(uuid), public.remover_identidade_hub(uuid, text),
  public.identidades_hub(uuid), public.existe_conta(text, text), public.retirar_local(uuid),
  public.liberar_retirada_local(uuid), public.limpar_hub_sub(uuid),
  public.gravar_estado_do_hub(uuid, uuid, boolean, text, text, text, boolean) to service_role;
