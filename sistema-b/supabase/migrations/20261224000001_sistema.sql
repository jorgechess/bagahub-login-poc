-- Prova de conceito · banco de um sistema (o mesmo arquivo vale para o Sistema A e o B).
-- Só dados fictícios; não usar em produção.
-- Tem: uma imitação mínima do que o sistema já tinha (perfis, registros) e o que o Hub acrescenta:
-- o estado de cada conta segundo o Hub, a reserva para quando o Hub cai, a trava no banco, o gancho do
-- token do sistema, a retirada local feita pelo time e a guarda das identidades do Hub.
--
-- Regra de fundo: o que decide quem entra e quem lê mora AQUI, no banco. A página do sistema confere de
-- novo, mas quem fala direto com o Auth ou com a API de dados não passa por ela.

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
  -- Número da ligação no Hub (cresce a cada mudança lá). Diz qual de duas respostas é a mais nova.
  versao       bigint,
  check (hub_sub is not null or (origem = 'local' and not ativo))
);

-- As sessões que o banco viu NASCER com a pessoa certa na conta. É a lista de quem pode ler e renovar.
-- Quem escreve é o gancho do token, na emissão. "Encerrar uma sessão" é apagar a linha daqui: vale na
-- hora, para o token que já existe e para a renovação, sem depender de mexer nas tabelas do Auth.
--   'hub'     nasceu pela entrada do Hub
--   'reserva' nasceu pelo login antigo com a reserva ligada; só vale enquanto a reserva estiver ligada
-- A sessão da exceção da primeira ligação NÃO entra aqui, e por isso nunca lê nem ganha a marca depois.
create table public.hub_sessao (
  session_id uuid primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  hub_sub    uuid not null,
  metodo     text not null check (metodo in ('hub','reserva')),
  criada_em  timestamptz not null default now()
);
create index hub_sessao_da_conta on public.hub_sessao (user_id);

-- Conta com a entrada pelo Hub suspensa por um tempo. Nasce quando uma identidade do Hub sai da conta:
-- um código de entrada pedido ANTES da saída continua valendo no Auth por até 5 minutos, e trocado depois
-- cairia numa conta que já parece em ordem.
create table public.hub_quarentena (
  user_id uuid primary key references auth.users (id) on delete cascade,
  ate     timestamptz not null,
  motivo  text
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

-- O que o banco conseguiu instalar fora do esquema public (hoje: o gatilho em auth.identities).
-- A rodada lê esta tabela para dizer em qual dos dois mundos a prova correu.
create table public.hub_instalacao (
  item      text primary key,
  instalado boolean not null,
  detalhe   text
);

-- 3. A trava no banco ------------------------------------------------------------------------------------
-- Mesmo com token válido, o banco só entrega dado a quem o Hub confirmou há menos de 240 segundos
-- (ou com a reserva ligada), só se a conta tem a identidade do Hub que o estado diz, e nenhuma outra,
-- e só se o TOKEN foi emitido para essa mesma pessoa (a marca hub_sub, escrita pelo gancho do token).

-- A pessoa do Hub que o time confirmou para a conta, do jeito que este sistema ficou sabendo: pelo estado
-- (aviso, consulta ou entrada conferida) ou pela pendência da primeira ligação. Nulo = o sistema ainda
-- não sabe; quem usa esta função trata nulo como "negar".
create function public.hub_sub_esperado(p_user uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select e.hub_sub from hub_estado e where e.user_id = p_user),
    (select p.hub_sub from hub_ligacao_pendente p where p.user_id = p_user)
  );
$$;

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
      and e.hub_sub is not null
      and (auth.jwt() ->> 'hub_sub') = e.hub_sub::text
      -- a SESSÃO do token nasceu com essa pessoa na conta e não foi encerrada
      and exists (select 1 from hub_sessao h
                  where h.session_id::text = (auth.jwt() ->> 'session_id')
                    and h.user_id = e.user_id and h.hub_sub = e.hub_sub
                    and (h.metodo = 'hub' or reserva_ligada()))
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
alter table public.hub_instalacao       enable row level security;
alter table public.hub_sessao           enable row level security;
alter table public.hub_quarentena       enable row level security;

create policy perfis_ler on public.perfis for select to authenticated using (id = auth.uid());
create policy perfis_trava on public.perfis as restrictive for all to authenticated using (public.acesso_valido());
create policy registros_ler on public.registros for select to authenticated using (dono = auth.uid());
create policy registros_trava on public.registros as restrictive for all to authenticated using (public.acesso_valido());
create policy linha_de_base_ler on public.linha_de_base for select to authenticated using (dono = auth.uid());
create policy hub_estado_ler on public.hub_estado for select to authenticated using (user_id = auth.uid());
-- hub_reserva, hub_ligacao_pendente, hub_instalacao, hub_sessao e hub_quarentena: sem política. Só o
-- servidor e as funções do banco.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
grant select on public.perfis, public.registros, public.linha_de_base, public.hub_estado to authenticated;
grant all on all tables in schema public to service_role;  -- inclui hub_instalacao, criada acima
grant all on all sequences in schema public to service_role;

-- 4. Gancho do token de acesso do sistema ----------------------------------------------------------------
-- Roda em TODA emissão e em TODA renovação de token, venha o pedido da página ou direto do Auth.
-- Só sai token com a marca da pessoa (hub_sub) quando a conta tem UMA identidade do Hub e ela é exatamente
-- a que o time confirmou. A única sessão sem marca é a da exceção da primeira ligação, que não lê nada.
-- O gancho não enxerga qual identidade abriu a sessão; por isso exige que só exista a certa na conta.
--
-- A marca nasce COM a sessão e nunca é dada depois. O gancho registra em hub_sessao a sessão que nasce
-- pela entrada do Hub (ou pelo login antigo na reserva) e, na renovação, só devolve a marca à mesma sessão.
-- A sessão da exceção da primeira ligação não é registrada: quando a conta liga, ela para de renovar.
-- O número da sessão (session_id) vem do Auth nas declarações do pedido; sem ele, o gancho nega.

create function public.nega(mensagem text) returns jsonb
language sql immutable as $$
  select jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', mensagem));
$$;

-- Registra a sessão que nasce. Falso se o número já é de outra conta, pessoa ou tipo (nunca reaproveita).
create function public.registrar_sessao(p_sessao uuid, p_user uuid, p_sub uuid, p_metodo text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if p_sessao is null or p_sub is null then return false; end if;
  insert into hub_sessao (session_id, user_id, hub_sub, metodo) values (p_sessao, p_user, p_sub, p_metodo)
    on conflict (session_id) do nothing;
  return exists (select 1 from hub_sessao where session_id = p_sessao and user_id = p_user
                 and hub_sub = p_sub and metodo = p_metodo);
end $$;

-- Os métodos pelos quais a sessão nasceu, como o Auth manda ao gancho (amr: lista de textos ou de objetos
-- com "method"). Verdadeiro só se a lista existe, não está vazia e todo método é do login antigo.
create function public.nasceu_pelo_login_antigo(amr jsonb) returns boolean
language sql immutable as $$
  select coalesce(jsonb_typeof(amr) = 'array' and jsonb_array_length(amr) > 0
    and not exists (
      select 1 from jsonb_array_elements(amr) a
      where coalesce(case when jsonb_typeof(a) = 'object' then a ->> 'method' else a #>> '{}' end, '')
            not in ('password', 'otp', 'magiclink')
    ), false);
$$;

create function public.gancho_token(event jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid       uuid := (event ->> 'user_id')::uuid;
  metodo    text := coalesce(event ->> 'authentication_method', '');
  e         hub_estado%rowtype;
  s         hub_sessao%rowtype;
  sid       uuid;
  tem       boolean;
  pendente  boolean;
  esperado  uuid;
  n_ident   int;
  confere   boolean;
  sem_marca jsonb;
  com_marca jsonb;
begin
  begin
    sid := nullif(event -> 'claims' ->> 'session_id', '')::uuid;
  exception when others then
    sid := null;
  end;

  select * into e from hub_estado where user_id = uid;
  tem := found;

  -- Retirada local: nada reativa, nem a entrada pelo Hub, até o time liberar no próprio sistema.
  if tem and not e.ativo and e.origem = 'local' then
    return nega('Acesso retirado neste sistema. Fale com o time.');
  end if;

  pendente := exists (select 1 from hub_ligacao_pendente where user_id = uid);
  esperado := hub_sub_esperado(uid);
  select count(*) into n_ident from auth.identities where user_id = uid and provider = 'custom:hub';
  confere  := esperado is not null and n_ident = 1
              and exists (select 1 from auth.identities where user_id = uid and provider = 'custom:hub'
                          and provider_id = esperado::text);

  sem_marca := jsonb_build_object('claims', (event -> 'claims') - 'hub_sub');
  com_marca := jsonb_build_object('claims', ((event -> 'claims') - 'hub_sub') || jsonb_build_object('hub_sub', esperado::text));

  -- Entrada pelo Hub (e a volta de uma ligação): o gancho do Hub acabou de conferir o acesso; aqui se
  -- confere a CONTA. Vale também para quem o Hub tinha retirado: é o que permite devolver o acesso, e a
  -- trava do banco segue fechada até o estado voltar.
  if metodo = 'oauth' then
    -- Uma identidade do Hub saiu desta conta há pouco: um código de entrada pedido antes disso ainda pode
    -- estar valendo no Auth. Até ele vencer, ninguém entra pelo Hub nesta conta.
    if exists (select 1 from hub_quarentena where user_id = uid and ate > now()) then
      return nega('Entrada suspensa por alguns minutos nesta conta. Tente de novo em instantes.');
    end if;
    if confere then
      if registrar_sessao(sid, uid, esperado, 'hub') then return com_marca; end if;
      return nega('Sessão sem identificação: entrada negada.');
    end if;
    if esperado is null then
      return nega('Conta ainda não confirmada pelo time para este sistema.');
    end if;
    return nega('A identidade do Hub desta conta não é a que o time confirmou.');
  end if;

  if metodo = 'token_refresh' then
    if tem and not e.ativo then
      return nega('Sessão encerrada: sem acesso confirmado pelo Hub.');
    end if;
    select * into s from hub_sessao where session_id = sid and user_id = uid;
    if found then
      -- Sessão que nasceu com a marca: só continua se a conta segue em ordem, para a mesma pessoa.
      if tem and confere and s.hub_sub = esperado and (s.metodo = 'hub' or reserva_ligada()) then
        return com_marca;
      end if;
      return nega('Sessão encerrada: sem acesso confirmado pelo Hub.');
    end if;
    -- Sessão que nasceu sem a marca (exceção da primeira ligação): renova sem a marca só enquanto a
    -- conta ainda não tem identidade do Hub. Ligou, acabou: quem quiser ler entra pelo Hub.
    -- Só vale para sessão que o Auth diz ter nascido pelo login antigo (amr). Sessão que nasceu pelo Hub
    -- e perdeu o registro (a conta mudou de pessoa, por exemplo) não continua como sessão da exceção.
    if pendente and n_ident = 0 and nasceu_pelo_login_antigo(event -> 'claims' -> 'amr') then return sem_marca; end if;
    return nega('Sessão encerrada: sem acesso confirmado pelo Hub.');
  end if;

  if metodo in ('password', 'magiclink', 'otp') then
    -- Exceção da primeira ligação: o time já confirmou a conta e ela ainda não tem a identidade do Hub.
    -- A sessão só serve para ligar a conta ao Hub: sem a marca e sem registro, a trava não entrega dado.
    if pendente and n_ident = 0 and (not tem or e.ativo) then return sem_marca; end if;
    -- Reserva: só com a reserva ligada e só para quem estava ativo e com a identidade certa.
    if tem and e.ativo and confere and reserva_ligada() and registrar_sessao(sid, uid, esperado, 'reserva') then
      return com_marca;
    end if;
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

-- Encerrar as sessões de uma conta. O que vale é apagar o registro em hub_sessao: a trava e a renovação
-- param na hora. Apagar em auth.sessions é o complemento (derruba também a sessão que não lê nada); se o
-- banco não deixar, devolve falso e o efeito principal fica.
create function public.encerrar_sessoes(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from hub_sessao where user_id = p_user;
  begin
    delete from auth.sessions where user_id = p_user;
  exception when others then
    return false;
  end;
  return true;
end $$;

-- A sessão aberta na reserva vale só enquanto a reserva estiver ligada. Quando ela desliga (o Hub voltou,
-- ou o time desligou), essas sessões são encerradas e a pessoa entra de novo pelo Hub. Se a reserva só
-- vence, sem ninguém desligar, a trava e o gancho já recusam por conta própria.
create function public.reserva_mudou() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not (new.ligado and new.expira_em > now()) then
    begin
      delete from auth.sessions where id in (select session_id from hub_sessao where metodo = 'reserva');
    exception when others then
      null;
    end;
    delete from hub_sessao where metodo = 'reserva';
  end if;
  return null;
end $$;

create trigger reserva_mudou after update on public.hub_reserva
  for each row execute function public.reserva_mudou();

-- 6.0 Quando uma identidade do Hub sai de uma conta ------------------------------------------------------
-- Apaga os códigos de entrada pendentes da conta e suspende a entrada pelo Hub nela por um tempo.
-- Se o banco conseguiu apagar os códigos, a suspensão é curta (cobre só a troca que já estava em curso).
-- Se não conseguiu, dura mais que a vida do código no Auth (5 minutos). A suspensão fica em tabela
-- nossa: não depende de permissão nas tabelas do Auth.
-- p_era_a_certa: a identidade que saiu era a confirmada (o time trocou a conta, ou a pessoa desligou):
-- as sessões da conta são encerradas. Identidade errada que sai não derruba a sessão do dono.
create function public.saida_de_identidade(p_user uuid, p_era_a_certa boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  apagou boolean := true;
begin
  begin
    delete from auth.flow_state where user_id = p_user;
  exception when others then
    apagou := false;
  end;
  insert into hub_quarentena (user_id, ate, motivo)
    values (p_user, now() + case when apagou then interval '90 seconds' else interval '15 minutes' end,
            case when apagou then 'identidade saiu; códigos apagados' else 'identidade saiu; códigos NÃO apagados' end)
    on conflict (user_id) do update
      set ate = greatest(hub_quarentena.ate, excluded.ate), motivo = excluded.motivo;
  if p_era_a_certa then
    perform encerrar_sessoes(p_user);
  end if;
end $$;

-- O único caminho por onde o sistema tira uma identidade do Hub de uma conta.
create function public.tirar_identidade(p_user uuid, p_sub text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  certa boolean := coalesce(p_sub = hub_sub_esperado(p_user)::text, false);
  n     int;
begin
  perform set_config('hub.liberando', '1', true);
  delete from auth.identities where user_id = p_user and provider = 'custom:hub' and provider_id = p_sub;
  get diagnostics n = row_count;
  perform set_config('hub.liberando', '', true);
  if n = 0 then return false; end if;
  perform saida_de_identidade(p_user, certa);
  return true;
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
--   'outra_pessoa'   a conta pertence a outra pessoa do Hub e esta resposta não prova uma troca: nada mudou
--   'antigo'         resposta mais velha que a já gravada para a mesma pessoa: nada mudou
-- Ao gravar, limpa o estado, a pendência e a identidade que aquele hub_sub tinha em OUTRA conta (troca de
-- conta feita pelo time), sem apagar retirada local.
-- p_versao: o número da ligação no Hub, que cresce a cada mudança lá. É o que permite ao time tirar a
-- conta de uma pessoa e dar a outra sem que uma resposta atrasada desfaça a troca.
create function public.gravar_estado_do_hub(
  p_user uuid, p_sub uuid, p_ativo boolean, p_papel text, p_nivel text, p_origem text, p_confirmada boolean,
  p_versao bigint default null
) returns text
language plpgsql security definer set search_path = public as $$
declare
  atual hub_estado%rowtype;
  ant   hub_estado%rowtype;
  outra uuid;
begin
  if p_origem not in ('entrada', 'aviso', 'consulta') then
    raise exception 'origem invalida' using errcode = 'check_violation';
  end if;

  select * into atual from hub_estado where user_id = p_user for update;
  if found and not atual.ativo and atual.origem = 'local' then
    return 'retirada_local';
  end if;
  if found and atual.hub_sub is not null and atual.hub_sub <> p_sub then
    -- A conta era de outra pessoa. Só troca se o Hub diz que a ligação desta está confirmada E é mais
    -- nova que a última que o sistema viu para a conta. Sem número, ou com número igual ou menor, não troca.
    if not (p_confirmada and p_versao is not null and p_versao > coalesce(atual.versao, 0)) then
      return 'outra_pessoa';
    end if;
    -- Troca: a pessoa anterior sai inteira (identidade, sessões, códigos pendentes, pendência).
    if not tirar_identidade(p_user, atual.hub_sub::text) then
      perform encerrar_sessoes(p_user);
    end if;
    delete from hub_ligacao_pendente where user_id = p_user;
  elsif found and atual.hub_sub = p_sub and p_versao is not null and atual.versao is not null
        and p_versao < atual.versao then
    return 'antigo';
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
  -- A identidade dessa pessoa sai de qualquer outra conta: a mesma identidade não cabe em duas, e sem
  -- isto a conta certa não conseguiria ligar.
  for outra in select distinct i.user_id from auth.identities i
               where i.provider = 'custom:hub' and i.provider_id = p_sub::text and i.user_id <> p_user loop
    perform tirar_identidade(outra, p_sub::text);
    perform encerrar_sessoes(outra);
  end loop;

  -- Se uma retirada local entrou entre a leitura acima e esta gravação, o gatilho recusa e tudo é desfeito.
  insert into hub_estado (user_id, hub_sub, ativo, papel, nivel, conferido_em, origem, versao)
    values (p_user, p_sub, p_ativo, p_papel, p_nivel, now(), p_origem, p_versao)
    on conflict (user_id) do update
      set hub_sub = excluded.hub_sub, ativo = excluded.ativo, papel = excluded.papel, nivel = excluded.nivel,
          conferido_em = excluded.conferido_em, origem = excluded.origem,
          versao = coalesce(excluded.versao, hub_estado.versao);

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

  -- A ligação se completou (entrada conferida, com a identidade na conta): as sessões que não nasceram
  -- com a marca saem, inclusive a da exceção da primeira ligação. Elas já não leem nem renovam; isto
  -- só as tira do Auth, quando o banco deixa.
  if p_origem = 'entrada' then
    begin
      delete from auth.sessions s
        where s.user_id = p_user and not exists (select 1 from hub_sessao h where h.session_id = s.id);
    exception when others then
      null;
    end;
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

-- Para o servidor do sistema (conferência da página): tira uma identidade do Hub de uma conta, com tudo
-- o que acompanha a saída (códigos pendentes, suspensão e, se era a certa, sessões).
create function public.remover_identidade_hub(p_user uuid, p_sub text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  return tirar_identidade(p_user, p_sub);
exception when others then
  return false;
end $$;

create function public.identidades_hub(p_user uuid) returns setof text
language sql stable security definer set search_path = public as $$
  select provider_id from auth.identities where user_id = p_user and provider = 'custom:hub';
$$;

-- Checagem de colisão pedida pelo Hub.
-- Sem p_exceto (pessoa nova, conta a criar): existe conta com esse nick OU com esse endereço?
-- Com p_exceto (o time confirma uma conta que já existe): OUTRA conta tem esse endereço? É por endereço
-- que o Auth liga quem entra pelo Hub; nick igual em outra conta, sozinho, não liga ninguém, e barrar por
-- ele impediria o time de corrigir uma ligação feita na conta errada.
create function public.existe_conta(p_nick text, p_email text, p_exceto uuid default null) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when p_exceto is null then
      exists (select 1 from perfis where lower(nick) = lower(p_nick))
      or exists (select 1 from auth.users where lower(email) = lower(p_email))
    else
      exists (select 1 from auth.users where lower(email) = lower(p_email) and id <> p_exceto)
  end;
$$;

-- 7. A guarda das identidades do Hub --------------------------------------------------------------------
-- Uma conta só pode ter a identidade do Hub que o time confirmou para ela (hub_sub_esperado).

-- 7a. A faxina: tira toda identidade do Hub que não é a esperada para a conta.
-- O servidor do sistema chama a cada volta do vigia e quando uma entrada é recusada. É o que devolve a
-- conta ao dono quando uma identidade errada nasceu. Cada saída apaga os códigos pendentes da conta e
-- suspende a entrada pelo Hub nela por um tempo (6.0): sem isso, um código pedido pela pessoa errada e
-- guardado valeria depois da faxina. A sessão que o dono já tinha continua valendo.
create function public.limpar_identidades_estranhas() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r      record;
  feitas jsonb := '[]'::jsonb;
begin
  for r in
    select i.id, i.user_id, i.provider_id from auth.identities i
    where i.provider = 'custom:hub'
      and i.provider_id is distinct from hub_sub_esperado(i.user_id)::text
    order by i.user_id, i.provider_id
  loop
    if tirar_identidade(r.user_id, r.provider_id) then
      feitas := feitas || jsonb_build_object('conta', r.user_id, 'hub_sub', r.provider_id);
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'removidas', feitas);
exception when others then
  return jsonb_build_object('ok', false, 'removidas', '[]'::jsonb, 'erro', sqlerrm);
end $$;

-- 7b. O gatilho: a identidade errada nem nasce, a pessoa não desliga sozinha a identidade certa, e toda
-- identidade do Hub que sai ou muda passa pelo tratamento da saída (6.0), mesmo quando quem a tira é o
-- próprio Auth, a pedido de quem tem sessão na conta.
-- Se o banco não deixar criar gatilho em auth.identities, a migração segue e o registro fica em
-- hub_instalacao. SEM o gatilho sobra um caminho aberto, descrito no README: quem tem a senha antiga de uma
-- conta ainda não ligada liga a própria identidade, guarda o código e a desliga direto na API do Auth. Essa
-- saída não passa pelo banco do sistema e a suspensão não nasce. Uma pessoa sozinha consegue: é obrigatório.
create function public.vigiar_identidades() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  esperado uuid;
begin
  if tg_op = 'DELETE' then
    if old.provider = 'custom:hub'
       and coalesce(current_setting('hub.liberando', true), '') <> '1'
       and exists (select 1 from auth.users where id = old.user_id)        -- apagar a conta leva tudo
       and old.provider_id = hub_sub_esperado(old.user_id)::text then
      raise exception 'Só o time desliga a identidade do Hub.' using errcode = 'check_violation';
    end if;
    return old;
  end if;
  if new.provider = 'custom:hub' then
    esperado := hub_sub_esperado(new.user_id);
    if esperado is null or new.provider_id is distinct from esperado::text then
      raise exception 'Identidade do Hub não prevista para esta conta.' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;

create function public.identidade_mudou() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.provider = 'custom:hub'
     and (tg_op = 'DELETE' or new.provider_id is distinct from old.provider_id or new.user_id is distinct from old.user_id)
     and exists (select 1 from auth.users where id = old.user_id) then   -- conta apagada: nada a guardar
    perform saida_de_identidade(old.user_id, coalesce(old.provider_id = hub_sub_esperado(old.user_id)::text, false));
  end if;
  return null;
end $$;

do $$
begin
  create trigger hub_vigiar_identidades before insert or update or delete on auth.identities
    for each row execute function public.vigiar_identidades();
  create trigger hub_identidade_mudou after update or delete on auth.identities
    for each row execute function public.identidade_mudou();
  insert into public.hub_instalacao (item, instalado, detalhe) values ('gatilho_identidades', true, null);
exception when others then
  insert into public.hub_instalacao (item, instalado, detalhe) values ('gatilho_identidades', false, sqlerrm);
end $$;

revoke execute on all functions in schema public from public, anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.gancho_token(jsonb), public.gancho_antes_de_criar(jsonb), public.nega(text),
  public.vigiar_identidades(), public.identidade_mudou() to supabase_auth_admin;
grant execute on function public.acesso_valido(), public.reserva_ligada() to authenticated;
grant execute on function public.encerrar_sessoes(uuid), public.remover_identidade_hub(uuid, text),
  public.identidades_hub(uuid), public.existe_conta(text, text, uuid), public.retirar_local(uuid),
  public.limpar_identidades_estranhas(),
  public.liberar_retirada_local(uuid), public.limpar_hub_sub(uuid),
  public.gravar_estado_do_hub(uuid, uuid, boolean, text, text, text, boolean, bigint) to service_role;
