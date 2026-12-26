-- Prova de conceito · convivência dos dois logins e volta atrás (o mesmo arquivo vale para o Sistema A e o B).
-- Só dados fictícios; não usar em produção. Vem DEPOIS de 20261224000001_sistema.sql, que não muda.
--
-- O sistema já tem gente que entra pelo login de sempre. Cada conta está numa destas situações:
--   nao_liberado  o time ainda não abriu o Hub para ela: login de sempre; pelo Hub, recusada
--   liberado      o time abriu, e ela ainda não virou: login de sempre; a entrada pelo Hub começa a virada
--   virou         tudo o que a primeira migração faz vale para ela, sem mudança
--   bloqueada     o time retirou: não entra por lugar nenhum
--
-- Duas regras de fundo:
--   1. quem não virou não depende do Hub. Se uma peça daqui falhar ou sumir, essa pessoa continua entrando,
--      lendo e trocando a senha. Quem virou, na mesma falha, fica de fora (na dúvida, nega);
--   2. o bloqueio de quem foi retirado mora também na conta do Auth (banned_until), para sobreviver ao gancho
--      desligado e à desinstalação.

-- 1. Tabelas ---------------------------------------------------------------------------------------------

-- Sem linha = não liberado. 'fora' = já esteve no grupo (ou foi liberada) e saiu: vale como não liberado.
create table public.hub_convivencia (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  estado       text not null check (estado in ('fora','liberado','virou')),
  -- A senha que está na conta não é de quem a usa hoje: ela nasceu pelo Hub (o Auth sorteia uma), ou já tinha virado
  -- e passou de uma pessoa a outra. Ao sair do grupo, só volta com uma senha definida pelo time.
  conta_do_hub boolean not null default false,
  -- O que falta para uma conta que saiu bloqueada voltar: o time definir uma senha, ou conferir.
  espera       text check (espera in ('senha','conferencia')),
  -- Quando deixou de estar virada. Sessão nascida antes disso não vale mais.
  saiu_em      timestamptz,
  -- A última vez que o Hub respondeu sobre ela algo que não renova a conferência e não muda ao repetir (marcar_perguntada).
  perguntada_em timestamptz,
  mudou_em     timestamptz not null default now()
);

-- A senha nova, já embaralhada, confirmada e à espera da virada. Some quando a virada acontece ou é desfeita.
create table public.hub_virada (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  hub_sub       uuid not null,
  senha_hash    text not null,
  versao        bigint,        -- o número que o Hub deu a esta senha; cresce a cada troca lá
  confirmada_em timestamptz not null default now()
);

-- Em quem já virou: qual senha do Hub está na conta, e qual a mais nova de que este sistema ouviu falar. Diferentes =
-- a senha da conta já não vale: ela não abre a reserva, e o sistema pede a nova ao Hub. Sem linha = nenhuma veio de lá.
create table public.hub_senha (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  hub_sub  uuid not null,
  versao   bigint,
  esperada bigint not null,
  -- Desde quando o Hub diz valer uma mais velha que "esperada" (ou nenhuma). Só acontece se ele foi restaurado de uma cópia.
  hub_atras_desde timestamptz
);

-- O time deste sistema: quem retira, libera e liga a reserva aqui. Entra com o login de sempre, para poder agir com o
-- Hub fora do ar; por isso uma conta do time não vira, e uma que virou não entra no time. Quem escreve nesta tabela é
-- só quem administra o banco: nem a chave do servidor consegue. (O servidor só troca o aparelho de quem já está na lista.)
-- Estar na lista não basta: vale a sessão que passou pela segunda etapa com o aparelho conferido. Ela mora no Auth DESTE
-- sistema, então funciona com o Hub fora do ar.
create table public.hub_time (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  fator_id uuid,          -- nulo = na lista, mas sem aparelho conferido: ainda não faz nada
  desde    timestamptz not null default now()
);

-- O que o time fez por este sistema. A linha nasce ANTES do ato, e ganha o resultado depois: linha sem resultado é ato
-- que ninguém sabe se terminou. Nunca leva senha, nem embaralhada. Fica depois da desinstalação. Ninguém a corrige.
create table public.hub_auditoria (
  id          bigserial primary key,
  quem        uuid,       -- nulo = o painel do banco
  o_que       text not null,
  alvo        uuid,       -- a conta com quem foi feito
  detalhe     jsonb not null default '{}',
  em          timestamptz not null default now(),
  resultado   text,
  terminou_em timestamptz
);

-- O bloqueio que NÓS pusemos na conta do Auth. É o que permite tirar só o nosso.
-- Esta tabela fica depois da desinstalação: é a lista de quem continua bloqueado.
create table public.hub_bloqueio (
  user_id uuid primary key references auth.users (id) on delete cascade,
  desde   timestamptz not null default now(),
  posto   timestamptz,   -- o valor que gravamos em banned_until; nulo = não conseguimos gravar
  antes   timestamptz    -- o bloqueio que o time já tinha posto por outro motivo, para devolver igual
);

-- O último aviso do Hub que chegou enquanto a conta estava retirada pelo time. Ele conta como entregue e não
-- volta: sem guardá-lo, a conta liberada ficaria sem saber de quem é até o Hub mandar outro.
create table public.hub_aviso_guardado (
  user_id uuid primary key references auth.users (id) on delete cascade,
  hub_sub uuid not null,
  versao  bigint
);

alter table public.hub_convivencia    enable row level security;
alter table public.hub_virada         enable row level security;
alter table public.hub_bloqueio       enable row level security;
alter table public.hub_aviso_guardado enable row level security;
alter table public.hub_senha          enable row level security;
alter table public.hub_time           enable row level security;
alter table public.hub_auditoria      enable row level security;
-- Sem política: só o servidor e as funções do banco. Ninguém logado lê nem muda a própria situação.
revoke all on public.hub_convivencia, public.hub_virada, public.hub_bloqueio, public.hub_aviso_guardado, public.hub_senha from anon, authenticated;
revoke all on public.hub_time, public.hub_auditoria from anon, authenticated, service_role;
revoke all on sequence public.hub_auditoria_id_seq from anon, authenticated, service_role;

-- 2. A situação da conta ---------------------------------------------------------------------------------

create function public.situacao_da_conta(p_user uuid) returns text
language sql stable security definer set search_path = public as $$
  select case
    when exists (select 1 from hub_estado e where e.user_id = p_user and not e.ativo and e.origem = 'local') then 'bloqueada'
    else coalesce((select case c.estado when 'fora' then 'nao_liberado' else c.estado end
                   from hub_convivencia c where c.user_id = p_user), 'nao_liberado')
  end;
$$;

-- A marca de quem virou fica TAMBÉM na conta do Auth (app_metadata, que a pessoa não consegue mudar). Serve só
-- para o caso de as tabelas daqui falharem: é o que separa quem pode seguir no login de sempre de quem não pode.
create function public.marcar_no_auth(p_user uuid, p_virou boolean) returns void
language sql security definer set search_path = public as $$
  update auth.users
    set raw_app_meta_data = case when p_virou then coalesce(raw_app_meta_data, '{}'::jsonb) || '{"hub_virou": true}'::jsonb
                                 else coalesce(raw_app_meta_data, '{}'::jsonb) - 'hub_virou' end
    where id = p_user and coalesce(raw_app_meta_data, '{}'::jsonb) ? 'hub_virou' <> p_virou;
$$;

-- Quem o sistema espera para a conta. Muda uma coisa: conta não liberada não espera ninguém. Com isso o gatilho
-- recusa a identidade do Hub nela, o gancho nega e a faxina tira, mesmo que um aviso do Hub já tenha chegado.
create or replace function public.hub_sub_esperado(p_user uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from hub_convivencia c where c.user_id = p_user and c.estado in ('liberado','virou')) then
    coalesce(
      (select e.hub_sub from hub_estado e where e.user_id = p_user),
      (select p.hub_sub from hub_ligacao_pendente p where p.user_id = p_user)
    )
  end;
$$;

create function public.amr_tem_oauth(amr jsonb) returns boolean
language sql immutable as $$
  select exists (select 1 from jsonb_array_elements(case when jsonb_typeof(amr) = 'array' then amr else '[]'::jsonb end) a
                 where (case when jsonb_typeof(a) = 'object' then a ->> 'method' else a #>> '{}' end) = 'oauth');
$$;

-- A conta tem entrada social própria do sistema (de antes do Hub) e nada do Hub nela? O gancho só recebe
-- "oauth", sem dizer qual provedor: com uma identidade do Hub na conta, ou suspensa, vale como entrada pelo Hub.
create function public.entrada_social_de_sempre(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from auth.identities where user_id = p_user and provider not in ('email','phone','custom:hub'))
     and not exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub')
     and not exists (select 1 from hub_quarentena where user_id = p_user and ate > now());
$$;

-- Tem entrada social própria do sistema? Uma conta tem essa entrada OU o Hub, nunca as duas: o gancho não
-- distingue uma da outra, e quem tivesse ligado a própria conta social antes entraria como se fosse pelo Hub.
create function public.identidade_social(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from auth.identities where user_id = p_user and provider not in ('email','phone','custom:hub'));
$$;

-- A senha que está na conta não serve para quem a usa: é de outra pessoa ou sorteada (conta_do_hub), ou o Hub já tem
-- uma mais nova.
create function public.senha_nao_vale(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hub_convivencia where user_id = p_user and conta_do_hub)
      or exists (select 1 from hub_senha where user_id = p_user and versao is distinct from esperada);
$$;

-- Em conta que NÃO virou: esta sessão veio do Hub, ou é de antes de a pessoa sair do grupo? Então não vale.
create function public.sessao_nao_e_de_sempre(p_user uuid, p_claims jsonb) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(p_claims ->> 'hub_sub', '') <> ''
    or exists (select 1 from hub_sessao h where h.user_id = p_user and h.session_id::text = p_claims ->> 'session_id')
    or (amr_tem_oauth(p_claims -> 'amr') and not entrada_social_de_sempre(p_user))
    or exists (select 1 from hub_convivencia c
               where c.user_id = p_user and c.saiu_em is not null
                 and floor(extract(epoch from c.saiu_em)) > coalesce(
                   (select max((a ->> 'timestamp')::numeric)
                      from jsonb_array_elements(case when jsonb_typeof(p_claims -> 'amr') = 'array' then p_claims -> 'amr' else '[]'::jsonb end) a
                      where jsonb_typeof(a) = 'object'),
                   (p_claims ->> 'iat')::numeric, 0));
$$;

-- 3. A trava -----------------------------------------------------------------------------------------------

-- A regra da primeira migração, sem mudança: vale para quem virou.
create function public.acesso_valido_de_quem_virou() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from hub_estado e
    where e.user_id = auth.uid()
      and e.ativo
      and e.hub_sub is not null
      and (auth.jwt() ->> 'hub_sub') = e.hub_sub::text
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

create or replace function public.acesso_valido() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  sit text;
begin
  if uid is null then return false; end if;
  begin
    sit := situacao_da_conta(uid);
    if sit in ('nao_liberado', 'liberado') then
      return not sessao_nao_e_de_sempre(uid, auth.jwt());
    end if;
  exception when others then
    -- Uma peça do Hub falhou. Só as tabelas do Auth decidem: quem não virou nem está bloqueado segue lendo.
    return coalesce(auth.jwt() ->> 'hub_sub', '') = '' and exists (
      select 1 from auth.users u where u.id = uid
        and not coalesce(u.raw_app_meta_data, '{}'::jsonb) ? 'hub_virou'
        and coalesce(u.banned_until, '-infinity') <= now());
  end;
  return sit = 'virou' and acesso_valido_de_quem_virou();
end $$;

-- Dentro de um "select", a trava roda uma vez por consulta e não uma por linha: agora ela roda para todo mundo.
alter policy perfis_trava on public.perfis using ((select public.acesso_valido()));
alter policy registros_trava on public.registros using ((select public.acesso_valido()));

-- 4. O gancho do token -------------------------------------------------------------------------------------
-- O gancho da primeira migração continua inteiro, com outro nome, e decide por quem virou.

alter function public.gancho_token(jsonb) rename to gancho_de_quem_virou;
revoke execute on function public.gancho_de_quem_virou(jsonb) from supabase_auth_admin;

create function public.gancho_token(event jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  uid       uuid := (event ->> 'user_id')::uuid;
  metodo    text := coalesce(event ->> 'authentication_method', '');
  de_sempre jsonb := jsonb_build_object('claims', (event -> 'claims') - 'hub_sub');
begin
  begin
    if situacao_da_conta(uid) in ('nao_liberado', 'liberado') then
      if metodo = 'oauth' and not entrada_social_de_sempre(uid) then
        if situacao_da_conta(uid) = 'liberado' then
          -- Começo da virada. Mesmas conferências de sempre; a sessão nasce com a marca, e por isso ainda não lê.
          return gancho_de_quem_virou(event);
        end if;
        return nega('Este sistema ainda não abriu a entrada pelo Hub para esta conta. Use o login de sempre.');
      end if;
      if metodo = 'token_refresh' and sessao_nao_e_de_sempre(uid, event -> 'claims') then
        return nega('Sessão encerrada: entre de novo.');
      end if;
      return de_sempre;
    end if;
  exception when others then
    -- Uma peça do Hub falhou ou sumiu. Daqui em diante só se usam as tabelas do Auth e nenhuma função nossa.
    if exists (select 1 from auth.users u where u.id = uid
                 and not coalesce(u.raw_app_meta_data, '{}'::jsonb) ? 'hub_virou'
                 and coalesce(u.banned_until, '-infinity') <= now())
       and ((metodo <> 'oauth' and not coalesce(event -> 'claims' -> 'amr' @> '[{"method": "oauth"}]'::jsonb, false))
            or (exists (select 1 from auth.identities where user_id = uid and provider not in ('email','phone','custom:hub'))
                and not exists (select 1 from auth.identities where user_id = uid and provider = 'custom:hub'))) then
      return de_sempre;
    end if;
    return jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', 'Entrada parada nesta conta. Fale com o time.'));
  end;
  -- Virou ou bloqueada. Erro daqui em diante não abre nada: o Auth recusa.
  if metodo = 'oauth' and identidade_social(uid) then
    return nega('Esta conta tem outra entrada social ligada, e por isso a entrada pelo Hub está parada nela. Fale com o time.');
  end if;
  -- A reserva não abre com senha que não é de quem usa a conta, nem com a que o Hub já trocou.
  if metodo in ('password', 'magiclink', 'otp') and reserva_ligada() and situacao_da_conta(uid) = 'virou' and senha_nao_vale(uid) then
    return nega('A senha desta conta mudou no Hub, e a nova ainda não chegou a este sistema. Fale com o time.');
  end if;
  return gancho_de_quem_virou(event);
end $$;

-- 4b. As duas entradas não se misturam -------------------------------------------------------------------------
-- O gatilho da primeira migração, com uma regra a mais: a identidade do Hub não entra em conta que tem entrada
-- social própria, nem o contrário. Quem não foi liberado e usa a entrada social segue como hoje.

create or replace function public.vigiar_identidades() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  esperado uuid;
  recusa   boolean;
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
    if tg_op = 'INSERT' and identidade_social(new.user_id) then
      raise exception 'Esta conta tem outra entrada social ligada: o Hub não pode ser ligado a ela.' using errcode = 'check_violation';
    end if;
    return new;
  end if;
  if new.provider in ('email', 'phone') then return new; end if;
  -- Entrada social do sistema. O Auth atualiza a identidade a cada entrada: isso não é ligar uma nova.
  if tg_op = 'UPDATE' then
    if new.provider = old.provider and new.provider_id = old.provider_id and new.user_id = old.user_id then return new; end if;
  end if;
  begin
    recusa := exists (select 1 from auth.identities where user_id = new.user_id and provider = 'custom:hub')
              or exists (select 1 from hub_convivencia where user_id = new.user_id and estado = 'virou');
  exception when others then   -- peça nossa que falhou: só quem virou é barrado
    recusa := exists (select 1 from auth.users where id = new.user_id and coalesce(raw_app_meta_data, '{}'::jsonb) ? 'hub_virou');
  end;
  if recusa then
    raise exception 'Esta conta entra pelo Hub: outra entrada social não pode ser ligada a ela.' using errcode = 'check_violation';
  end if;
  return new;
end $$;

-- 5. A guarda da senha e do e-mail ------------------------------------------------------------------------
-- Quem não virou troca a senha e o e-mail como hoje. Continua valendo para todos: ninguém passa para um
-- endereço do domínio interno (é por ele que uma conta do Hub se ligaria à conta de outra pessoa).

create or replace function public.guardar_credencial() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email is distinct from old.email and lower(new.email) like '%@contas.interno.test' then
    raise exception 'Troca de e-mail não permitida.' using errcode = 'check_violation';
  end if;
  if coalesce(new.encrypted_password, '') = coalesce(old.encrypted_password, '')
     and coalesce(new.email, '') = coalesce(old.email, '')
     and coalesce(new.phone, '') = coalesce(old.phone, '')
     and coalesce(new.email_change, '') in ('', coalesce(old.email_change, ''))
     and coalesce(new.phone_change, '') in ('', coalesce(old.phone_change, '')) then
    return new;
  end if;
  if coalesce(current_setting('hub.trocando_senha', true), '') = '1' then
    return new;   -- o time, por trocar_senha_pelo_time, ou a conclusão da virada
  end if;
  begin
    if situacao_da_conta(new.id) in ('nao_liberado', 'liberado') then return new; end if;
  exception when others then
    if not coalesce(old.raw_app_meta_data, '{}'::jsonb) ? 'hub_virou' then return new; end if;
  end;
  -- Uma troca de e-mail pedida pelo login de sempre e confirmada só depois da virada chega aqui vazia, porque a
  -- virada apagou o pedido.
  if coalesce(old.email, '') <> '' and coalesce(new.email, '') = '' then
    raise exception 'Troca de e-mail não permitida.' using errcode = 'check_violation';
  end if;
  if credencial_travada(new.id) then
    raise exception 'A senha e o e-mail desta conta não podem ser trocados agora. Entre pelo Hub e tente em alguns minutos, ou fale com o time.'
      using errcode = 'PT403';
  end if;
  -- Quem virou tem uma senha só, e ela é trocada no Hub, que a manda para cá (receber_senha_do_hub, sob licença, já
  -- passou lá em cima). Trocada direto aqui, pela pessoa ou pelo painel, ela ficaria diferente da do Hub.
  if coalesce(new.encrypted_password, '') <> coalesce(old.encrypted_password, '')
     and coalesce(old.raw_app_meta_data, '{}'::jsonb) ? 'hub_virou' then
    raise exception 'A senha desta conta é trocada no Hub, e vale aqui também.' using errcode = 'PT403';
  end if;
  return new;
end $$;

-- 6. Encerrar sessões -------------------------------------------------------------------------------------

create function public.encerrar_todas_as_sessoes(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  delete from hub_sessao where user_id = p_user;
  perform travar_credencial(p_user);
  begin
    delete from auth.sessions where user_id = p_user;
  exception when others then
    return false;
  end;
  return true;
end $$;

-- O que o Hub manda encerrar só alcança, em quem não virou, as sessões que vieram do Hub.
create or replace function public.encerrar_sessoes(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if situacao_da_conta(p_user) not in ('nao_liberado', 'liberado') then
    return encerrar_todas_as_sessoes(p_user);
  end if;
  begin
    delete from auth.sessions where user_id = p_user and id in (select session_id from hub_sessao where user_id = p_user);
  exception when others then
    -- O registro fica: é ele que mantém a sessão do Hub sem ler, e que a deixa à vista do desligamento.
    return false;
  end;
  delete from hub_sessao where user_id = p_user;
  return true;
end $$;

-- 7. O bloqueio na conta do Auth --------------------------------------------------------------------------
-- Vale para a retirada feita pelo time e para a retirada pelo Hub de quem já virou. Quem não virou está fora do
-- controle do Hub: a retirada feita lá não o bloqueia aqui.

create function public.deve_bloquear(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hub_estado e where e.user_id = p_user and not e.ativo
    and (e.origem = 'local' or exists (select 1 from hub_convivencia c where c.user_id = p_user and c.estado = 'virou')));
$$;

-- Põe ou tira o nosso bloqueio. Falso = devia estar bloqueada no Auth e não conseguimos (o gancho e a trava
-- seguram do mesmo jeito; quem chama avisa o time). Bloqueio que já existia por outro motivo é devolvido igual.
create function public.acertar_bloqueio(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  b     hub_bloqueio%rowtype;
  tem   boolean;
  atual timestamptz;
  novo  timestamptz;
begin
  select * into b from hub_bloqueio where user_id = p_user for update;
  tem := found;
  if not deve_bloquear(p_user) then
    if not tem then return true; end if;
    -- Só sai o valor que nós gravamos. Se o time mudou o bloqueio depois, o dele fica.
    update auth.users set banned_until = case when b.antes > now() then b.antes end
      where id = p_user and b.posto is not null and banned_until = b.posto;
    delete from hub_bloqueio where user_id = p_user;
    return true;
  end if;

  select banned_until into atual from auth.users where id = p_user for update;
  if not found then return true; end if;   -- conta sendo apagada
  if tem and b.posto is not null and atual is not distinct from b.posto then return true; end if;
  novo := greatest(now() + interval '100 years', atual);
  begin
    update auth.users set banned_until = novo where id = p_user;
  exception when others then
    insert into hub_bloqueio (user_id) values (p_user) on conflict (user_id) do nothing;
    return false;
  end;
  insert into hub_bloqueio (user_id, posto, antes) values (p_user, novo, case when atual > now() then atual end)
    on conflict (user_id) do update set posto = excluded.posto, antes = excluded.antes;
  return true;
end $$;

-- Um gatilho nosso, em tabela nossa: qualquer caminho que retire ou devolva leva o bloqueio junto.
create function public.bloqueio_acompanha() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    perform acertar_bloqueio(old.user_id);
  else
    perform acertar_bloqueio(new.user_id);
  end if;
  return null;
end $$;

create trigger bloqueio_acompanha after insert or delete or update of ativo, origem on public.hub_estado
  for each row execute function public.bloqueio_acompanha();
create trigger bloqueio_acompanha after insert or update of estado on public.hub_convivencia
  for each row execute function public.bloqueio_acompanha();

-- Para o vigia, e para antes de desligar tudo: repõe bloqueio e marca que faltarem e diz quem ficou sem.
create function public.conferir_bloqueios() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r    record;
  n    int := 0;
  sem  jsonb := '[]'::jsonb;
begin
  for r in select user_id from hub_estado where not ativo union select user_id from hub_bloqueio loop
    if not acertar_bloqueio(r.user_id) then sem := sem || to_jsonb(r.user_id);
    elsif deve_bloquear(r.user_id) then n := n + 1;
    end if;
  end loop;
  for r in select c.user_id from hub_convivencia c join auth.users u on u.id = c.user_id
           where c.estado = 'virou' and not coalesce(u.raw_app_meta_data, '{}'::jsonb) ? 'hub_virou' loop
    perform marcar_no_auth(r.user_id, true);
  end loop;
  return jsonb_build_object('bloqueadas', n, 'sem_bloqueio_no_auth', sem);
end $$;

-- 8. Entrar no grupo e virar ------------------------------------------------------------------------------

-- O time abre o Hub para uma conta. O login de sempre dela não muda em nada.
--   'liberado' | 'ja_virou' | 'bloqueada' | 'sem_conta'
--   'entrada_social'  a conta tem entrada social própria do sistema: não é atendida nesta versão
--   'do_time'         a conta é do time deste sistema, que entra pelo login de sempre
create function public.liberar_para_o_hub(p_user uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  sit text := situacao_da_conta(p_user);
begin
  if not exists (select 1 from auth.users where id = p_user) then return 'sem_conta'; end if;
  if sit = 'bloqueada' then return 'bloqueada'; end if;
  if sit = 'virou' then return 'ja_virou'; end if;
  if identidade_social(p_user) then return 'entrada_social'; end if;
  if exists (select 1 from hub_time where user_id = p_user) then return 'do_time'; end if;
  insert into hub_convivencia (user_id, estado) values (p_user, 'liberado')
    on conflict (user_id) do update set estado = 'liberado', espera = null, mudou_em = now()
      where hub_convivencia.estado = 'fora';
  return 'liberado';
end $$;

-- Conta que o sistema acabou de criar a pedido do Hub. Não tem login de sempre: nasce virada, com todas as
-- proteções. O que prova que ela é nova é a marca 'hub_criou', que só o servidor põe, no mesmo pedido que cria a
-- conta (app_metadata, que a pessoa não muda), e que sai aqui. A senha não prova nada: o Auth sorteia uma quando o
-- pedido não traz. Falso se falta a marca, se a conta já foi usada ou se o sistema já a conhece.
create function public.registrar_conta_do_hub(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from auth.users where id = p_user and coalesce(raw_app_meta_data, '{}'::jsonb) ? 'hub_criou' and last_sign_in_at is null)
     or exists (select 1 from auth.sessions where user_id = p_user) or exists (select 1 from hub_estado where user_id = p_user) then
    return false;
  end if;
  insert into hub_convivencia (user_id, estado, conta_do_hub) values (p_user, 'virou', true) on conflict (user_id) do nothing;
  if not found then return false; end if;
  update auth.users set raw_app_meta_data = raw_app_meta_data - 'hub_criou' where id = p_user;
  perform marcar_no_auth(p_user, true);
  return true;
end $$;

-- PONTO DE ESPERA DA VIRADA. O servidor do sistema chama quando recebe do Hub a senha nova, já embaralhada em
-- bcrypt. Só guarda: a senha de sempre continua valendo até concluir_virada. Vale por 15 minutos.
--   'confirmada'    guardada; falta concluir_virada
--   'senha_antiga'  é o mesmo embaralhado que a conta já tem: não é senha nova
--   'outra_pessoa'  o time não confirmou esta pessoa do Hub para a conta
--   'entrada_social'  uma entrada social própria do sistema foi ligada depois da liberação
--   'antiga'        o sistema já guardou uma senha mais nova desta pessoa
--   'nao_liberado' | 'ja_virou' | 'bloqueada'
-- p_versao: o número da senha no Hub. O mesmo pedido repetido só renova os 15 minutos.
create function public.confirmar_senha_nova(p_user uuid, p_sub uuid, p_hash text, p_versao bigint default null) returns text
language plpgsql security definer set search_path = public as $$
declare
  sit text;
begin
  if p_hash is null or p_hash !~ '^[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}$' then
    raise exception 'A senha precisa vir embaralhada em bcrypt.' using errcode = 'check_violation';
  end if;
  perform 1 from hub_convivencia where user_id = p_user for update;
  sit := situacao_da_conta(p_user);
  if sit = 'virou' then return 'ja_virou'; end if;
  if sit <> 'liberado' then return sit; end if;
  if identidade_social(p_user) then return 'entrada_social'; end if;
  if p_sub is distinct from hub_sub_esperado(p_user) or p_sub is null then return 'outra_pessoa'; end if;
  -- Com número, quem garante que é nova é o Hub: quem saiu do grupo e volta com a mesma senha do Hub pode virar de novo.
  if p_versao is null and exists (select 1 from auth.users where id = p_user and encrypted_password = p_hash) then return 'senha_antiga'; end if;
  insert into hub_virada (user_id, hub_sub, senha_hash, versao) values (p_user, p_sub, p_hash, p_versao)
    on conflict (user_id) do update set hub_sub = excluded.hub_sub, senha_hash = excluded.senha_hash, versao = excluded.versao, confirmada_em = now()
      where hub_virada.hub_sub <> excluded.hub_sub or coalesce(excluded.versao, 0) >= coalesce(hub_virada.versao, 0);
  if not found then return 'antiga'; end if;
  return 'confirmada';
end $$;

-- A VIRADA, inteira ou nada: ou tudo o que está aqui acontece na mesma transação, ou a conta continua com o login
-- e a senha de sempre. O servidor chama no fim da entrada pelo Hub, depois de gravar o estado, com o número da
-- sessão que acabou de nascer. Resposta diferente de 'virou' não mudou nada:
--   'espera_senha'  a entrada está certa e falta confirmar_senha_nova
--   'sem_entrada'   não há entrada pelo Hub conferida agora, desta pessoa, nesta sessão
--   'sem_protecao'  os gatilhos do Auth não estão de pé
--   'ja_virou' | 'outra_pessoa' | 'nao_liberado' | 'bloqueada' | 'entrada_social'
-- p_versao: o número da senha que o Hub diz valer agora. A guardada tem de ser essa: virar com uma que o Hub já trocou
-- deixaria as duas diferentes.
create function public.concluir_virada(p_user uuid, p_sub uuid, p_sessao uuid, p_versao bigint default null) returns text
language plpgsql security definer set search_path = public as $$
declare
  c hub_convivencia%rowtype;
  e hub_estado%rowtype;
  v hub_virada%rowtype;
  n int;
begin
  select * into c from hub_convivencia where user_id = p_user for update;
  select * into e from hub_estado where user_id = p_user for update;
  if e.origem = 'local' and not e.ativo then return 'bloqueada'; end if;
  if c.estado is null or c.estado = 'fora' then return 'nao_liberado'; end if;
  if c.estado = 'virou' then
    return case when e.hub_sub = p_sub then 'ja_virou' else 'outra_pessoa' end;
  end if;
  if identidade_social(p_user) then return 'entrada_social'; end if;
  if e.ativo is not true or e.hub_sub is distinct from p_sub or e.conferido_em <= now() - interval '240 seconds'
     or not exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub' and provider_id = p_sub::text)
     or exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub' and provider_id <> p_sub::text)
     or not exists (select 1 from hub_sessao where session_id = p_sessao and user_id = p_user and hub_sub = p_sub and metodo = 'hub') then
    return 'sem_entrada';
  end if;
  if situacao_das_protecoes() <> 'de_pe' then return 'sem_protecao'; end if;
  select * into v from hub_virada where user_id = p_user for update;
  delete from hub_virada where user_id = p_user and confirmada_em <= now() - interval '15 minutes';   -- vencida não fica guardada
  if v.senha_hash is null or v.hub_sub <> p_sub or v.confirmada_em <= now() - interval '15 minutes'
     or (p_versao is not null and v.versao is distinct from p_versao) then
    return 'espera_senha';
  end if;

  update hub_convivencia set estado = 'virou', conta_do_hub = false, espera = null, mudou_em = now() where user_id = p_user;
  -- A senha nova entra, e morrem os pedidos feitos pelo login de sempre (troca de e-mail, link, código): um
  -- pedido guardado não pode valer depois da virada.
  perform set_config('hub.trocando_senha', '1', true);
  update auth.users set encrypted_password = v.senha_hash,
      email_change = case when coalesce(email_change, '') = '' then email_change else '' end,
      phone_change = case when coalesce(phone_change, '') = '' then phone_change else '' end
    where id = p_user;
  get diagnostics n = row_count;
  perform set_config('hub.trocando_senha', '', true);
  if n <> 1 then raise exception 'virada: a conta não existe'; end if;
  delete from hub_senha where user_id = p_user;
  if v.versao is not null then insert into hub_senha (user_id, hub_sub, versao, esperada) values (p_user, p_sub, v.versao, v.versao); end if;
  perform marcar_no_auth(p_user, true);
  begin
    delete from auth.flow_state where user_id = p_user;
  exception when others then null;   -- o gancho já recusa o que esses códigos dariam
  end;
  begin
    execute 'delete from auth.one_time_tokens where user_id = $1' using p_user;
  exception when others then null;   -- idem; e o pedido de troca de e-mail já saiu da conta
  end;
  -- As sessões do login de sempre acabam. Elas já não leem nem renovam a partir daqui; isto as tira do Auth.
  delete from hub_sessao where user_id = p_user and session_id <> p_sessao;
  begin
    delete from auth.sessions where user_id = p_user and id <> p_sessao;
  exception when others then null;
  end;
  delete from hub_ligacao_pendente where user_id = p_user;
  delete from hub_virada where user_id = p_user;
  perform travar_credencial(p_user);   -- um pedido de troca de senha já em curso não passa por cima da nova
  return 'virou';
end $$;

-- 9. Sair do grupo ----------------------------------------------------------------------------------------

-- p_hub: o que o Hub respondeu AGORA sobre a pessoa: 'ativa', 'retirada' ou 'sem_resposta' (o padrão: na dúvida,
-- bloqueia). Perguntar na hora cobre também o aviso de retirada que ainda não chegou.
--   'login_de_sempre'     voltou ao login de sempre, com a senha que a conta tem agora
--   'bloqueada'           estava retirada: continua, e só o time devolve
--   'espera_conferencia'  o Hub não respondeu: bloqueada até o time conferir e liberar
--   'espera_senha'        não tem login de sempre: bloqueada até o time definir uma senha
--   'nao_estava'          não estava no grupo: nada mudou
create function public.tirar_do_grupo(p_user uuid, p_hub text default 'sem_resposta') returns text
language plpgsql security definer set search_path = public as $$
declare
  c   hub_convivencia%rowtype;
  e   hub_estado%rowtype;
  s   text;
  fim text := 'login_de_sempre';
  sem_senha boolean;
begin
  select * into c from hub_convivencia where user_id = p_user for update;
  if not found or c.estado = 'fora' then return 'nao_estava'; end if;
  select * into e from hub_estado where user_id = p_user for update;
  -- A senha da conta não é de quem a usa, ou o Hub já trocou e a nova não chegou: ela não pode virar login de sempre.
  sem_senha := c.conta_do_hub or (c.estado = 'virou' and senha_nao_vale(p_user));

  if c.estado = 'virou' then
    if e.ativo is false or p_hub = 'retirada' then fim := 'bloqueada';
    elsif p_hub is distinct from 'ativa' or e.ativo is null then fim := 'espera_conferencia';
    elsif sem_senha then fim := 'espera_senha';
    end if;
  elsif e.ativo is false and e.origem = 'local' then
    fim := 'bloqueada';   -- não virou, mas o time já a tinha retirado aqui
  end if;
  -- Primeiro o bloqueio, enquanto a conta ainda conta como virada: não há instante em que ela fique solta.
  if fim <> 'login_de_sempre' then
    insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem) values (p_user, null, false, now(), 'local')
      on conflict (user_id) do update set ativo = false, origem = 'local', conferido_em = now();
  end if;

  -- A ligação com o Hub sai com tudo o que a acompanha: códigos pendentes e suspensão.
  for s in select identidades_hub(p_user) loop
    perform tirar_identidade(p_user, s);
  end loop;
  perform encerrar_sessoes(p_user);   -- todas, se virou; só as que vieram do Hub, se não
  update hub_convivencia
    set estado = 'fora', mudou_em = now(), conta_do_hub = sem_senha,
        saiu_em = case when c.estado = 'virou' then now() else saiu_em end,
        espera = case fim when 'espera_senha' then 'senha' when 'espera_conferencia' then 'conferencia' end
    where user_id = p_user;
  delete from hub_ligacao_pendente where user_id = p_user;
  delete from hub_virada where user_id = p_user;
  delete from hub_senha where user_id = p_user;   -- fora do grupo, a senha do Hub não chega mais aqui
  perform marcar_no_auth(p_user, false);
  return fim;
end $$;

-- Quem ainda está no grupo, com a pessoa do Hub, para o servidor perguntar ao Hub e tirar uma por uma.
-- impedimento: por que a pessoa não consegue virar, ou entrar, até o time resolver.
-- senha_em_dia: em quem virou, a senha da conta é a que o Hub diz valer. Falso = a reserva não abre para ela.
create function public.pessoas_no_grupo() returns table (user_id uuid, hub_sub uuid, estado text, impedimento text, senha_em_dia boolean)
language sql stable security definer set search_path = public as $$
  select c.user_id, e.hub_sub, c.estado, case when identidade_social(c.user_id) then 'entrada_social' end,
         case when c.estado = 'virou' then not senha_nao_vale(c.user_id) end
    from hub_convivencia c left join hub_estado e on e.user_id = c.user_id
    where c.estado in ('liberado','virou') order by c.mudou_em;
$$;

-- 10. Retirar e devolver ----------------------------------------------------------------------------------

-- Conta que saiu bloqueada e esperava só uma senha, e agora foi retirada, pelo time ou pelo Hub: deixa de esperar.
-- Definir a senha não a devolve mais; o time precisa liberar de novo.
create function public.retirada_de_novo(p_user uuid) returns void
language sql security definer set search_path = public as $$
  update hub_convivencia set espera = null, mudou_em = now() where user_id = p_user and espera is not null;
$$;

create or replace function public.retirar_local(p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  -- A pessoa que o time tinha confirmado, se o sistema só a conhecia pela pendência, não pode se perder aqui.
  insert into hub_aviso_guardado (user_id, hub_sub)
    select user_id, hub_sub from hub_ligacao_pendente where user_id = p_user on conflict (user_id) do nothing;
  insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem)
    values (p_user, null, false, now(), 'local')
    on conflict (user_id) do update set ativo = false, origem = 'local', conferido_em = now();
  delete from hub_ligacao_pendente where user_id = p_user;
  delete from hub_virada where user_id = p_user;
  perform retirada_de_novo(p_user);
  perform encerrar_sessoes(p_user);
  return true;
end $$;

-- Só o time. Quem virou volta a seguir o Hub (inativa até ele confirmar). Quem está fora do grupo volta ao login
-- de sempre. Conta sem login de sempre continua bloqueada até ter uma senha: 'falta' diz isso.
-- hub_sub: a pessoa sobre quem o servidor deve perguntar ao Hub agora. Vem primeiro a do último aviso que chegou
-- durante a retirada: sem isso, a ligação ficava recusada até o Hub mandar outro aviso.
create or replace function public.liberar_retirada_local(p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  c hub_convivencia%rowtype;
  l hub_estado%rowtype;
  g uuid;
begin
  select * into c from hub_convivencia where user_id = p_user for update;
  select * into l from hub_estado where user_id = p_user and origem = 'local' and not ativo for update;
  if not found then
    return jsonb_build_object('liberado', false);
  end if;
  if c.estado = 'fora' and c.conta_do_hub then
    update hub_convivencia set espera = 'senha', mudou_em = now() where user_id = p_user;
    return jsonb_build_object('liberado', false, 'falta', 'senha');
  end if;
  select hub_sub into g from hub_aviso_guardado where user_id = p_user;
  perform set_config('hub.liberando', '1', true);
  if l.hub_sub is null then
    delete from hub_estado where user_id = p_user;
  else
    update hub_estado set origem = 'consulta', conferido_em = now() where user_id = p_user;
  end if;
  perform set_config('hub.liberando', '', true);
  update hub_convivencia set espera = null, mudou_em = now() where user_id = p_user and espera is not null;
  return jsonb_build_object('liberado', true, 'hub_sub', coalesce(g, l.hub_sub));
end $$;

-- De quem o vigia pergunta ao Hub, além de quem navega: aviso guardado de conta já liberada, e quem virou e foi
-- retirado pelo Hub. O segundo caso é novo: com o bloqueio no Auth, a pessoa não chega mais à página para que a
-- própria entrada a devolva; se o aviso da devolução se perder, é esta pergunta que a traz de volta.
-- E quem virou, está ativo e ninguém confere há mais de 1 hora: é como um sistema que voltou de uma cópia descobre, sem
-- esperar a pessoa aparecer, que a senha dela mudou no Hub ou que ela foi retirada. Até lá a senha da cópia abriria a
-- reserva. No máximo 25 por volta, os mais antigos primeiro, para nunca tomar o lugar dos outros casos.
-- Se o Hub também voltou de uma cópia, a resposta dele pode ser mais velha que a daqui ("antigo"): ela não renova a
-- conferência, porque não confirma ninguém. A pessoa sai da fila por 1 hora (perguntada_em), e dá a vez à seguinte.
create function public.pessoas_a_conferir() returns setof uuid
language sql stable security definer set search_path = public as $$
  select hub_sub from (
    select g.hub_sub, '-infinity'::timestamptz as em from hub_aviso_guardado g where situacao_da_conta(g.user_id) <> 'bloqueada'
    union all
    select e.hub_sub, e.conferido_em from hub_estado e where not e.ativo and e.origem <> 'local' and e.hub_sub is not null and deve_bloquear(e.user_id)
    union all
    -- quem está com a senha vencida: a conversa com o Hub é o que a pede de novo
    select e.hub_sub, e.conferido_em from hub_estado e join hub_senha s on s.user_id = e.user_id and s.hub_sub = e.hub_sub
      where e.ativo and (s.versao is distinct from s.esperada or s.hub_atras_desde is not null)
    union all
    (select e.hub_sub, e.conferido_em from hub_estado e join hub_convivencia c on c.user_id = e.user_id and c.estado = 'virou'
      where e.ativo and e.hub_sub is not null and e.conferido_em < now() - interval '1 hour'
        and coalesce(c.perguntada_em, '-infinity') < now() - interval '1 hour' order by e.conferido_em limit 25)
  ) q group by hub_sub order by min(em) limit 50;
$$;

-- O Hub respondeu sobre ela, e nada foi gravado. Não mexe na conferência: a trava continua fechando no prazo.
create function public.marcar_perguntada(p_sub uuid) returns void
language sql security definer set search_path = public as $$
  update hub_convivencia set perguntada_em = now() where user_id in (select user_id from hub_estado where hub_sub = p_sub);
$$;

-- A conta que o sistema tem para uma pessoa do Hub, para dizer ao time em que situação ela está quando o Hub a
-- retira. Uma pessoa cabe numa conta só.
create function public.conta_da_pessoa(p_sub uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select user_id from hub_estado where hub_sub = p_sub;
$$;

create or replace function public.trocar_senha_pelo_time(p_user uuid, p_hash text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if p_hash is null or p_hash !~ '^[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}$' then
    raise exception 'A senha precisa vir embaralhada em bcrypt.' using errcode = 'check_violation';
  end if;
  perform 1 from hub_convivencia where user_id = p_user for update;
  perform set_config('hub.trocando_senha', '1', true);
  update auth.users set encrypted_password = p_hash where id = p_user;
  get diagnostics n = row_count;
  perform set_config('hub.trocando_senha', '', true);
  if n <> 1 then return false; end if;
  perform encerrar_todas_as_sessoes(p_user);
  -- Conta sem login de sempre que só esperava por isto: passa a ter um, e o bloqueio sai.
  update hub_convivencia set conta_do_hub = false, espera = null, mudou_em = now()
    where user_id = p_user and estado = 'fora' and conta_do_hub and espera = 'senha';
  if found then perform liberar_retirada_local(p_user); end if;
  -- Em quem já virou, esta senha não é a do Hub: fica marcada como vencida, e o sistema pede a de lá.
  update hub_senha set versao = null where user_id = p_user;
  return true;
end $$;

-- O que o time chama pela página do sistema. Diz o que aconteceu, e não só que gravou:
--   'definida'            a senha vale, e a conta entra pelo login de sempre
--   'continua_bloqueada'  a senha foi trocada, mas a conta foi retirada (aqui ou no Hub) e não esperava por ela:
--                         é preciso liberar a retirada e definir a senha de novo
--   'troque_no_hub'       a conta já virou: a senha dela é a do Hub. Nada mudou
--   'sem_conta'
create function public.definir_senha(p_user uuid, p_hash text) returns text
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from hub_convivencia where user_id = p_user and estado = 'virou' for update;
  if found then return 'troque_no_hub'; end if;
  if not trocar_senha_pelo_time(p_user, p_hash) then return 'sem_conta'; end if;
  return case when situacao_da_conta(p_user) = 'bloqueada' then 'continua_bloqueada' else 'definida' end;
end $$;

-- 10b. A senha que vem do Hub -----------------------------------------------------------------------------
-- O Hub manda o embaralhado e o número da senha. Só o servidor do sistema chama, com o pedido já autenticado.
--   'confirmada'  a conta foi liberada e ainda não virou: guardada por 15 minutos, à espera da virada
--   'valendo'     a conta já virou: é a senha dela a partir de agora (ou já era: repetir não muda nada)
--   'antiga'      o sistema já sabe de uma mais nova: nada mudou
--   'sem_conta'   nenhuma conta daqui é desta pessoa
--   'outra_pessoa' | 'nao_liberado' | 'bloqueada' | 'entrada_social' | 'senha_antiga'
create function public.receber_senha_do_hub(p_sub uuid, p_hash text, p_versao bigint) returns text
language plpgsql security definer set search_path = public as $$
declare
  conta uuid;
  c     hub_convivencia%rowtype;
  h     hub_senha%rowtype;
begin
  if p_versao is null or p_versao <= 0 or p_hash is null or p_hash !~ '^[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}$' then
    raise exception 'A senha precisa vir embaralhada em bcrypt, com o número dela.' using errcode = 'check_violation';
  end if;
  select coalesce((select user_id from hub_estado where hub_sub = p_sub), (select user_id from hub_ligacao_pendente where hub_sub = p_sub)) into conta;
  if conta is null then return 'sem_conta'; end if;
  select * into c from hub_convivencia where user_id = conta for update;
  if c.estado is distinct from 'virou' then return confirmar_senha_nova(conta, p_sub, p_hash, p_versao); end if;
  if hub_sub_esperado(conta) is distinct from p_sub then return 'outra_pessoa'; end if;
  select * into h from hub_senha where user_id = conta and hub_sub = p_sub for update;
  if p_versao < h.esperada then return 'antiga'; end if;
  if h.versao = p_versao then return 'valendo'; end if;

  perform set_config('hub.trocando_senha', '1', true);
  update auth.users set encrypted_password = p_hash where id = conta;
  perform set_config('hub.trocando_senha', '', true);
  -- As sessões acabam na primeira notícia da troca. Se ela já tinha chegado (senha_anunciada), não acabam de novo. Conta
  -- cuja senha não era de quem a usa não tem sessão aberta por senha: a que existe veio do Hub, e fica.
  if not c.conta_do_hub and coalesce(h.esperada, 0) < p_versao then perform encerrar_todas_as_sessoes(conta); end if;
  insert into hub_senha (user_id, hub_sub, versao, esperada) values (conta, p_sub, p_versao, p_versao)
    on conflict (user_id) do update set hub_sub = excluded.hub_sub, versao = excluded.versao, esperada = excluded.esperada;
  update hub_convivencia set conta_do_hub = false where user_id = conta;
  return 'valendo';
end $$;

-- O Hub disse, numa consulta, o número da senha que vale lá. Falso = a desta conta não é ela, e é preciso pedir.
-- Na primeira notícia de uma mais nova as sessões da conta acabam e a senha daqui para de abrir a reserva, mesmo que a
-- nova ainda não tenha chegado. p_sessao: a que acabou de nascer pelo Hub, e fica.
create function public.senha_anunciada(p_user uuid, p_sub uuid, p_versao bigint, p_sessao uuid default null) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  c hub_convivencia%rowtype;
  h hub_senha%rowtype;
begin
  select * into c from hub_convivencia where user_id = p_user for update;
  if c.estado is distinct from 'virou' or hub_sub_esperado(p_user) is distinct from p_sub then return true; end if;
  select * into h from hub_senha where user_id = p_user and hub_sub = p_sub for update;
  if p_versao is null and h.esperada is null then return true; end if;   -- ninguém escolheu senha no Hub ainda
  if h.esperada >= coalesce(p_versao, 0) then
    -- O Hub diz uma mais velha que a que já conhecemos: anota desde quando, para o vigia avisar. Voltou ao certo: limpa.
    if (h.hub_atras_desde is null) = (h.esperada > coalesce(p_versao, 0)) then
      update hub_senha set hub_atras_desde = case when h.esperada > coalesce(p_versao, 0) then now() end where user_id = p_user;
    end if;
    return p_versao is null or h.versao is not distinct from h.esperada;
  end if;
  insert into hub_senha (user_id, hub_sub, versao, esperada) values (p_user, p_sub, h.versao, p_versao)
    on conflict (user_id) do update set hub_sub = excluded.hub_sub, versao = excluded.versao, esperada = excluded.esperada;
  if not c.conta_do_hub then
    delete from hub_sessao where user_id = p_user and session_id is distinct from p_sessao;
    perform travar_credencial(p_user);
    begin
      delete from auth.sessions where user_id = p_user and id is distinct from p_sessao;
    exception when others then null;   -- sem o registro, elas já não leem nem renovam
    end;
  end if;
  return false;
end $$;

-- A senha guardada para a virada vale 15 minutos, e some quando eles vencem. Quem chama é o vigia, a cada volta.
create function public.apagar_viradas_vencidas() returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  delete from hub_virada where confirmada_em <= now() - interval '15 minutes';
  get diagnostics n = row_count;
  return n;
end $$;

-- A senha que a conta desta pessoa ainda usa no login de sempre, embaralhada, para o SERVIDOR DAQUI comparar com a que
-- ela está criando no Hub. Não sai deste servidor. Nulo = já virou (a dela é a do Hub), ou não há o que comparar.
create function public.senha_de_sempre(p_sub uuid) returns text
language sql stable security definer set search_path = public as $$
  select u.encrypted_password from auth.users u
    where u.id = coalesce((select user_id from hub_estado where hub_sub = p_sub), (select user_id from hub_ligacao_pendente where hub_sub = p_sub))
      and situacao_da_conta(u.id) in ('nao_liberado', 'liberado');
$$;

-- 10c. Tirar a entrada social própria do sistema ------------------------------------------------------------
-- É o que a resposta 'entrada_social' manda o time fazer. Nunca deixa a conta sem forma de entrar:
--   'tirada'               saíram as ligações listadas em "tiradas"; as sessões abertas acabaram
--   'ficaria_sem_entrada'  a conta não tem outra: nem senha, nem senha no pedido (p_hash), nem o Hub. Nada mudou
--   'nao_tem' | 'sem_conta' | 'troque_no_hub' (veio senha para uma conta que já virou: nada mudou)
create function public.tirar_entrada_social(p_user uuid, p_hash text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  u       record;
  tiradas jsonb;
  virou   boolean;
  outra   boolean;   -- sobra outra forma de entrar?
begin
  perform 1 from hub_convivencia where user_id = p_user for update;
  select email, email_confirmed_at, coalesce(encrypted_password, '') as senha into u from auth.users where id = p_user for update;
  if not found then return jsonb_build_object('resultado', 'sem_conta'); end if;
  select jsonb_agg(distinct provider) into tiradas from auth.identities where user_id = p_user and provider not in ('email','phone','custom:hub');
  if tiradas is null then return jsonb_build_object('resultado', 'nao_tem'); end if;
  virou := exists (select 1 from hub_convivencia where user_id = p_user and estado = 'virou');
  if virou and p_hash is not null then return jsonb_build_object('resultado', 'troque_no_hub'); end if;
  outra := (virou and exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub'))
    or (not virou and coalesce(u.email, '') <> '' and u.email_confirmed_at is not null
        and (p_hash is not null or (u.senha <> '' and not senha_nao_vale(p_user))));
  if not outra then
    return jsonb_build_object('resultado', 'ficaria_sem_entrada');
  end if;
  if p_hash is not null then perform trocar_senha_pelo_time(p_user, p_hash); end if;
  delete from auth.identities where user_id = p_user and provider not in ('email','phone','custom:hub');
  -- Um código de entrada pedido por ela antes não pode valer depois. O gancho já o recusaria: isto o tira do Auth.
  begin
    delete from auth.flow_state where user_id = p_user;
  exception when others then null;
  end;
  perform encerrar_todas_as_sessoes(p_user);
  return jsonb_build_object('resultado', 'tirada', 'tiradas', tiradas);
end $$;

-- 10d. O time deste sistema -------------------------------------------------------------------------------
-- Quem pergunta é o servidor, com o token da própria pessoa: a assinatura e o prazo quem confere é a API de dados.
create function public.eh_do_time() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hub_time t
                   join auth.sessions s on s.user_id = t.user_id and s.factor_id = t.fator_id
                   join auth.mfa_factors m on m.id = t.fator_id and m.user_id = t.user_id
                   where t.user_id = auth.uid() and s.id::text = auth.jwt() ->> 'session_id' and s.aal::text = 'aal2'
                     and auth.jwt() ->> 'aal' = 'aal2' and m.status::text = 'verified')
     and situacao_da_conta(auth.uid()) = 'nao_liberado' and acesso_valido();
$$;

-- Quem está na lista, e o aparelho que cada um tem ligado agora. É o que se confere com a pessoa ANTES de autorizar.
-- ligado_em nulo = não tem aparelho, ou tem mais de um.
create function public.quem_e_do_time() returns table (user_id uuid, email text, autorizado boolean, fator_id uuid, ligado_em timestamptz)
language sql stable security definer set search_path = public as $$
  select t.user_id, u.email::text, coalesce(t.fator_id = f.id, false), f.id, f.em
    from hub_time t join auth.users u on u.id = t.user_id
    left join lateral (select (array_agg(m.id))[1] as id, min(m.created_at) as em from auth.mfa_factors m
                       where m.user_id = t.user_id and m.status::text = 'verified' having count(*) = 1) f on true
    order by t.desde;
$$;

-- Alguém do time autoriza o aparelho de um colega que já está na lista. p_fator: o que quem_e_do_time mostrou.
--   'autorizado' | 'nao_e_do_time' | 'a_propria' | 'confira' (não é o aparelho de agora, ou ele não tem um só)
create function public.autorizar_aparelho(p_quem uuid, p_user uuid, p_fator uuid) returns text
language plpgsql security definer set search_path = public as $$
begin
  if p_user = p_quem then return 'a_propria'; end if;
  if not exists (select 1 from quem_e_do_time() q where q.user_id = p_user) then return 'nao_e_do_time'; end if;
  if p_fator is null or not exists (select 1 from quem_e_do_time() q where q.user_id = p_user and q.fator_id = p_fator) then return 'confira'; end if;
  update hub_time set fator_id = p_fator where user_id = p_user;
  return 'autorizado';
end $$;

-- Um colega perdeu o celular. O aparelho deixa de valer, as sessões dele acabam, e ele continua na lista: entra com a
-- senha, liga o novo, e um colega (ou o painel) o autoriza depois de conferir a hora. Devolve os aparelhos que o servidor
-- tem de tirar no Auth, ou nulo se não é do time.
create function public.tirar_aparelho(p_quem uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if p_user = p_quem or not exists (select 1 from hub_time where user_id = p_user) then return null; end if;
  update hub_time set fator_id = null where user_id = p_user;
  delete from auth.sessions where user_id = p_user;
  return (select coalesce(jsonb_agg(id), '[]'::jsonb) from auth.mfa_factors where user_id = p_user);
end $$;

-- O primeiro do time, ou quem ficou sozinho e perdeu o celular. Só no painel do banco DESTE sistema: não passa pelo Hub.
-- Duas chamadas: sem p_fator, põe a pessoa na lista e mostra o aparelho e a hora em que foi ligado; com ele, autoriza.
create function public.autorizar_time_pelo_painel(p_user uuid, p_fator uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  q record;
begin
  insert into hub_time (user_id) values (p_user) on conflict (user_id) do nothing;
  select * into q from quem_e_do_time() t where t.user_id = p_user;
  if q.fator_id is null then return jsonb_build_object('autorizado', false, 'falta', 'a pessoa ligar um aparelho, e um só'); end if;
  if p_fator is distinct from q.fator_id then
    return jsonb_build_object('autorizado', q.autorizado, 'fator_id', q.fator_id, 'ligado_em', q.ligado_em, 'falta', 'confirmar com a pessoa que foi ela quem o ligou nessa hora, e chamar de novo com fator_id');
  end if;
  update hub_time set fator_id = p_fator where user_id = p_user;
  insert into hub_auditoria (o_que, alvo, resultado, terminou_em) values ('aparelho_pelo_painel', p_user, 'autorizado', now());
  return jsonb_build_object('autorizado', true);
end $$;

-- A anotação do que o time vai fazer. Sem ela, o servidor não faz.
create function public.anotar_do_time(p_quem uuid, p_o_que text, p_alvo uuid default null, p_detalhe jsonb default '{}') returns bigint
language plpgsql security definer set search_path = public as $$
declare
  n bigint;
begin
  if not exists (select 1 from hub_time where user_id = p_quem and fator_id is not null) then
    raise exception 'Só o time deste sistema.' using errcode = 'PT403';
  end if;
  insert into hub_auditoria (quem, o_que, alvo, detalhe) values (p_quem, p_o_que, p_alvo, coalesce(p_detalhe, '{}'::jsonb)) returning id into n;
  return n;
end $$;
create function public.concluir_anotacao(p_id bigint, p_resultado text) returns void
language sql security definer set search_path = public as $$
  update hub_auditoria set resultado = left(p_resultado, 200), terminou_em = now() where id = p_id and resultado is null;
$$;
create function public.ler_auditoria(p_limite int default 200) returns table (em timestamptz, quem text, o_que text, alvo text, detalhe jsonb, resultado text)
language sql stable security definer set search_path = public as $$
  select a.em, coalesce(q.email::text, a.quem::text, 'painel do banco'), a.o_que, coalesce(p.email::text, a.alvo::text), a.detalhe, a.resultado
    from hub_auditoria a left join auth.users q on q.id = a.quem left join auth.users p on p.id = a.alvo
    order by a.id desc limit least(greatest(coalesce(p_limite, 200), 1), 1000);
$$;

create function public.time_fora_do_hub() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from hub_convivencia where user_id = new.user_id and estado <> 'fora') then
    raise exception 'Conta do time entra pelo login de sempre: tire esta do grupo do Hub antes.' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger time_fora_do_hub before insert or update on public.hub_time
  for each row execute function public.time_fora_do_hub();

-- 11. Gravar o que o Hub disse ----------------------------------------------------------------------------
-- Igual à da primeira migração, menos o que está marcado com (*).

-- A conta deixou de ser de uma pessoa do Hub. Se ela já tinha virado, a senha guardada é daquela pessoa.
create function public.senha_e_de_outra(p_user uuid) returns void
language sql security definer set search_path = public as $$
  delete from hub_senha where user_id = p_user;
  update hub_convivencia set conta_do_hub = true where user_id = p_user and (estado = 'virou' or saiu_em is not null);
$$;

create or replace function public.gravar_estado_do_hub(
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
    -- (*) O aviso não muda a retirada, mas fica guardado para quando o time liberar.
    if p_confirmada then
      insert into hub_aviso_guardado (user_id, hub_sub, versao) values (p_user, p_sub, p_versao)
        on conflict (user_id) do update set hub_sub = excluded.hub_sub, versao = excluded.versao
          where coalesce(excluded.versao, 0) >= coalesce(hub_aviso_guardado.versao, 0);
      -- A conta passou a outra pessoa enquanto está retirada: a senha é da anterior, e liberar não pode reabri-la.
      if atual.hub_sub is distinct from p_sub and coalesce(p_versao, 0) > coalesce(atual.versao, 0) then
        perform senha_e_de_outra(p_user);
      end if;
    end if;
    if not p_ativo then perform retirada_de_novo(p_user); end if;   -- (*)
    return 'retirada_local';
  end if;
  if found and atual.hub_sub is not null and atual.hub_sub <> p_sub then
    if not (p_confirmada and p_versao is not null and p_versao > coalesce(atual.versao, 0)) then
      delete from hub_aviso_guardado where user_id = p_user and hub_sub = p_sub;
      return 'outra_pessoa';
    end if;
    perform senha_e_de_outra(p_user);   -- (*)
    if not tirar_identidade(p_user, atual.hub_sub::text) then
      perform encerrar_sessoes(p_user);
    end if;
    delete from hub_ligacao_pendente where user_id = p_user;
    delete from hub_virada where user_id = p_user;
  elsif found and atual.hub_sub = p_sub and p_versao is not null and atual.versao is not null
        and p_versao < atual.versao then
    delete from hub_aviso_guardado where user_id = p_user;
    return 'antigo';
  end if;

  for ant in select * from hub_estado where hub_sub = p_sub and user_id <> p_user for update loop
    perform senha_e_de_outra(ant.user_id);   -- (*)
    if not ant.ativo and ant.origem = 'local' then
      update hub_estado set hub_sub = null where user_id = ant.user_id;   -- a retirada local fica
    else
      delete from hub_estado where user_id = ant.user_id;
      perform encerrar_sessoes(ant.user_id);
    end if;
  end loop;
  delete from hub_ligacao_pendente where hub_sub = p_sub and user_id <> p_user;
  delete from hub_aviso_guardado where hub_sub = p_sub or user_id = p_user;
  for outra in select distinct i.user_id from auth.identities i
               where i.provider = 'custom:hub' and i.provider_id = p_sub::text and i.user_id <> p_user loop
    perform tirar_identidade(outra, p_sub::text);
    if not exists (select 1 from auth.identities where user_id = outra and provider = 'custom:hub'
                   and provider_id = hub_sub_esperado(outra)::text) then
      perform encerrar_sessoes(outra);
    end if;
  end loop;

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

  -- (*) Só em quem virou: antes da virada, as sessões do login de sempre continuam.
  if p_origem = 'entrada' and situacao_da_conta(p_user) = 'virou' then
    begin
      delete from auth.sessions s
        where s.user_id = p_user and not exists (select 1 from hub_sessao h where h.session_id = s.id);
    exception when others then
      null;
    end;
  end if;
  return 'gravado';
end $$;

create or replace function public.limpar_hub_sub(p_sub uuid) returns int
language plpgsql security definer set search_path = public as $$
declare
  l hub_estado%rowtype;
  n int := 0;
begin
  delete from hub_ligacao_pendente where hub_sub = p_sub;
  delete from hub_aviso_guardado where hub_sub = p_sub;
  for l in select * from hub_estado where hub_sub = p_sub and ativo for update loop
    update hub_estado set ativo = false, origem = 'aviso', conferido_em = now() where user_id = l.user_id;
    perform encerrar_sessoes(l.user_id);
    n := n + 1;
  end loop;
  perform retirada_de_novo(user_id) from hub_estado where hub_sub = p_sub and not ativo and origem = 'local';
  -- Quem já estava inativa foi conferida agora: vai para o fim da fila do vigia.
  update hub_estado set conferido_em = now() where hub_sub = p_sub and not ativo and origem <> 'local';
  return n;
end $$;

-- 12. Antes de desinstalar --------------------------------------------------------------------------------
-- O que ainda falta para poder desligar o gancho e desinstalar, na ordem. Lista vazia = pode seguir. O roteiro
-- inteiro está em desinstalar/sistema.sql, que chama esta função e para se faltar alguma coisa.
-- p_validade: quanto dura uma entrada já emitida (jwt_expiry do Auth; 1 hora por padrão).
create function public.conferir_desligamento(p_validade interval default '1 hour') returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  falta  jsonb := '[]'::jsonb;
  ultima timestamptz;
  n      int;
begin
  perform conferir_bloqueios();
  begin
    execute 'select count(*) from auth.custom_oauth_providers where identifier = ''custom:hub''' into n;
    if n > 0 then falta := falta || to_jsonb('passo 2: o Hub ainda está cadastrado como forma de entrar'::text); end if;
  exception when others then
    if coalesce(current_setting('hub.provedor_descadastrado', true), '') <> 'sim' then
      falta := falta || to_jsonb('passo 2: não consegui ver se o Hub ainda está cadastrado; confira no Auth e diga: set hub.provedor_descadastrado = ''sim'''::text);
    end if;
  end;
  select count(*) into n from hub_convivencia where estado in ('liberado','virou');
  if n > 0 then falta := falta || to_jsonb(format('passo 3: %s pessoa(s) ainda no grupo', n)); end if;
  select count(*) into n from auth.identities where provider = 'custom:hub';
  if n > 0 then falta := falta || to_jsonb(format('passo 3: %s ligação(ões) com o Hub ainda nas contas', n)); end if;
  -- Sessão que devia ter acabado quando a pessoa saiu e o Auth ainda guarda: sem o gancho, ela voltaria a renovar.
  -- Tenta apagar de novo; o que sobrar, conta.
  begin
    delete from auth.sessions s using hub_convivencia c where c.user_id = s.user_id and c.estado = 'fora'
      and (coalesce(s.created_at, '-infinity') < c.saiu_em or exists (select 1 from hub_sessao h where h.session_id = s.id));
  exception when others then null;
  end;
  select count(*) into n from auth.sessions s left join hub_convivencia c on c.user_id = s.user_id
    where coalesce(s.created_at, '-infinity') < c.saiu_em or exists (select 1 from hub_sessao h where h.session_id = s.id);
  if n > 0 then falta := falta || to_jsonb(format('passo 3: %s sessão(ões) do Hub ainda abertas', n)); end if;
  select count(*) into n from hub_estado e join auth.users u on u.id = e.user_id
    where deve_bloquear(e.user_id) and coalesce(u.banned_until, '-infinity') <= now();
  if n > 0 then falta := falta || to_jsonb(format('passo 3: %s pessoa(s) retirada(s) sem o bloqueio na conta do Auth', n)); end if;
  select greatest((select max(mudou_em) from hub_convivencia where estado = 'fora'), (select max(desde) from hub_bloqueio)) into ultima;
  if ultima > now() - p_validade then
    falta := falta || to_jsonb(format('passo 4: espere até %s; uma entrada já emitida ainda pode valer', to_char(ultima + p_validade, 'YYYY-MM-DD HH24:MI:SS TZ')));
  end if;
  return falta;
end $$;

-- 13. Instalar por cima de um sistema que já usava só a primeira migração -----------------------------------
-- Lá todo mundo já dependia do Hub. Ninguém pode ganhar o login de sempre de volta por causa desta instalação:
-- toda conta que o sistema já conhecia fica como virada. Num sistema em que o Hub nunca entrou, não há nenhuma.

insert into public.hub_convivencia (user_id, estado)
  select user_id, 'virou' from public.hub_estado
  union select user_id, 'virou' from public.hub_ligacao_pendente
  union select user_id, 'virou' from auth.identities where provider = 'custom:hub';

-- Parar se este banco não puder pôr o bloqueio ou a marca na conta do Auth. "where false" não muda nenhuma linha,
-- mas o Postgres confere a permissão e as colunas do mesmo jeito.
do $$
begin
  update auth.users set banned_until = banned_until, raw_app_meta_data = raw_app_meta_data where false;
exception when others then
  raise exception 'INSTALAÇÃO PARADA: este banco não pode gravar o bloqueio na conta do Auth (%). Sem ele, quem foi retirado voltaria a entrar ao desligar o gancho.', sqlerrm;
end $$;
select public.conferir_bloqueios();

-- 14. Quem executa o quê ----------------------------------------------------------------------------------

revoke execute on function public.situacao_da_conta(uuid), public.marcar_no_auth(uuid, boolean), public.amr_tem_oauth(jsonb),
  public.entrada_social_de_sempre(uuid), public.sessao_nao_e_de_sempre(uuid, jsonb), public.acesso_valido_de_quem_virou(),
  public.gancho_token(jsonb), public.encerrar_todas_as_sessoes(uuid), public.deve_bloquear(uuid), public.acertar_bloqueio(uuid),
  public.bloqueio_acompanha(), public.conferir_bloqueios(), public.liberar_para_o_hub(uuid), public.registrar_conta_do_hub(uuid),
  public.confirmar_senha_nova(uuid, uuid, text, bigint), public.concluir_virada(uuid, uuid, uuid, bigint), public.tirar_do_grupo(uuid, text),
  public.pessoas_no_grupo(), public.pessoas_a_conferir(), public.conferir_desligamento(interval),
  public.identidade_social(uuid), public.retirada_de_novo(uuid), public.conta_da_pessoa(uuid), public.senha_e_de_outra(uuid),
  public.senha_nao_vale(uuid), public.definir_senha(uuid, text), public.receber_senha_do_hub(uuid, text, bigint),
  public.senha_anunciada(uuid, uuid, bigint, uuid), public.tirar_entrada_social(uuid, text), public.eh_do_time(), public.time_fora_do_hub(),
  public.marcar_perguntada(uuid), public.apagar_viradas_vencidas(), public.senha_de_sempre(uuid), public.quem_e_do_time(), public.autorizar_aparelho(uuid, uuid, uuid), public.tirar_aparelho(uuid, uuid),
  public.autorizar_time_pelo_painel(uuid, uuid), public.anotar_do_time(uuid, text, uuid, jsonb), public.concluir_anotacao(bigint, text), public.ler_auditoria(int)
  from public, anon, authenticated;
revoke execute on function public.autorizar_time_pelo_painel(uuid, uuid) from service_role;

grant execute on function public.gancho_token(jsonb) to supabase_auth_admin;
grant execute on function public.eh_do_time() to authenticated;   -- responde só sobre quem pergunta
grant execute on function public.situacao_da_conta(uuid), public.conferir_bloqueios(), public.liberar_para_o_hub(uuid),
  public.registrar_conta_do_hub(uuid), public.concluir_virada(uuid, uuid, uuid, bigint),
  public.tirar_do_grupo(uuid, text), public.pessoas_no_grupo(), public.pessoas_a_conferir(),
  public.conferir_desligamento(interval), public.conta_da_pessoa(uuid), public.definir_senha(uuid, text),
  public.receber_senha_do_hub(uuid, text, bigint), public.senha_anunciada(uuid, uuid, bigint, uuid),
  public.tirar_entrada_social(uuid, text), public.marcar_perguntada(uuid), public.senha_de_sempre(uuid), public.quem_e_do_time(), public.autorizar_aparelho(uuid, uuid, uuid),
  public.tirar_aparelho(uuid, uuid), public.anotar_do_time(uuid, text, uuid, jsonb), public.concluir_anotacao(bigint, text), public.ler_auditoria(int) to service_role;
