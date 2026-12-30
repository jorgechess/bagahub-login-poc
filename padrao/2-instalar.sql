-- INSTALAR PARADO, num sistema que já tem gente. Passo 2 de padrao/LEIA.md. Leia o LEIA antes, inteiro.
--
-- Instalado, NADA muda para ninguém: toda conta começa como "não liberada" e segue no login de sempre. Ainda falta, e é à
-- parte: dizer os dados do sistema (configurar), ensaiar (ensaio_a_seco), ligar o gancho no painel, e pôr a trava em cada tabela.
--
--   - Tudo o que é nosso mora no esquema hub_login, que nasce aqui. Fora dele, só três gatilhos, de nome hub_*, em tabelas do
--     Auth. Depois, a regra hub_login_trava em cada tabela que vocês escolherem.
--   - Não cria tabela de exemplo, não espera tabela nenhuma de vocês, não tira nem dá permissão em nada que já existe.
--   - Não toca em conta nenhuma. Os testes do fim usam uma conta que não existe, e são desfeitos.
--   - Roda numa transação: se parar com "INSTALAÇÃO PARADA", nada ficou. Se o banco estiver ocupado, desiste em 5 segundos.
--
-- As partes 1 a 3 são o SQL já testado na prova (sistema-a/supabase/migrations), com os números de seção de lá. Um teste
-- (testes/padrao/pacote.test.ts) confere função por função que o corpo é o mesmo, e lista as que mudaram e por quê.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  n int;
begin
  if to_regnamespace('hub_login') is not null then
    raise exception 'INSTALAÇÃO PARADA: o esquema hub_login já existe neste banco. O pacote já está instalado, ou sobrou de uma vez anterior.';
  end if;
  if to_regclass('public.hub_estado') is not null then
    raise exception 'INSTALAÇÃO PARADA: a prova de conceito está instalada neste banco. Este pacote não entra por cima dela.';
  end if;
  select count(*) into n from auth.identities where provider = 'custom:hub';
  if n > 0 then
    raise exception 'INSTALAÇÃO PARADA: já há % conta(s) ligada(s) a um provedor custom:hub. O Hub só é cadastrado DEPOIS deste arquivo.', n;
  end if;
  if row_security_active('auth.users') or row_security_active('auth.sessions') or row_security_active('auth.identities') then
    raise exception 'INSTALAÇÃO PARADA: este papel não vê todas as contas do Auth. Rode pelo SQL Editor do painel.';
  end if;
  -- Pela leitura de permissões, sem encostar em conta nenhuma.
  if not (has_column_privilege('auth.users', 'banned_until', 'update') and has_column_privilege('auth.users', 'raw_app_meta_data', 'update')
          and has_column_privilege('auth.users', 'encrypted_password', 'update') and has_table_privilege('auth.identities', 'delete') and has_table_privilege('auth.sessions', 'delete')) then
    raise exception 'INSTALAÇÃO PARADA: este papel não pode gravar o bloqueio na conta do Auth. Sem ele, quem foi retirado voltaria a entrar ao desligar o gancho.';
  end if;
  -- As duas tabelas ficam reservadas daqui até o fim, para a instalação não parar no meio. Quem tentar entrar espera.
  begin
    lock table auth.users, auth.identities in share row exclusive mode;
  exception when lock_not_available then
    raise exception 'INSTALAÇÃO PARADA: o banco está ocupado (alguém segurou as contas do Auth por mais de 5 segundos). Nada ficou. Tente de novo num horário mais vazio.';
  end;
end $$;

create schema hub_login;

-- Os dados deste sistema. Quem escreve é a função configurar, pelo painel do banco.
create table hub_login.hub_config (
  id                boolean primary key default true check (id),
  sistema           text not null,      -- a letra ou o código deste sistema no Hub
  dominio_do_hub    text not null,      -- o domínio dos endereços internos do Hub
  contas_no_dominio boolean not null,   -- as contas daqui também usam esse domínio?
  nome_vem_de       text not null check (nome_vem_de in ('email', 'email_interno', 'coluna')),
  tabela            text,               -- as três só quando nome_vem_de = 'coluna'
  coluna_conta      text,
  coluna_nome       text,
  mudou_em          timestamptz not null default now()
);
alter table hub_login.hub_config enable row level security;

-- =================================================================================================================
-- PARTE 1 · O QUE VALE PARA QUEM VIROU (de 20261224000001_sistema.sql, sem as tabelas de exemplo)

-- 2. O estado de cada conta segundo o Hub ------------------------------------------------------------------

create table hub_login.hub_estado (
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
create table hub_login.hub_sessao (
  session_id uuid primary key,
  user_id    uuid not null references auth.users (id) on delete cascade,
  hub_sub    uuid not null,
  metodo     text not null check (metodo in ('hub','reserva')),
  criada_em  timestamptz not null default now()
);
create index hub_sessao_da_conta on hub_login.hub_sessao (user_id);
create index hub_sessao_por_idade on hub_login.hub_sessao (criada_em);

-- Conta com a entrada pelo Hub suspensa por um tempo. Nasce quando uma identidade do Hub sai da conta:
-- um código de entrada pedido ANTES da saída continua valendo no Auth por até 5 minutos, e trocado depois
-- cairia numa conta que já parece em ordem.
create table hub_login.hub_quarentena (
  user_id uuid primary key references auth.users (id) on delete cascade,
  ate     timestamptz not null,
  motivo  text
);

create table hub_login.hub_reserva (
  id        boolean primary key default true check (id),
  ligado    boolean not null default false,
  desde     timestamptz,
  expira_em timestamptz,
  motivo    text,
  -- Quando a reserva deixou de valer pela última vez (posto por gatilho; usado na seção 5).
  encerrada_em timestamptz
);
insert into hub_login.hub_reserva (id) values (true);

create table hub_login.hub_ligacao_pendente (
  user_id   uuid primary key references auth.users (id) on delete cascade,
  hub_sub   uuid not null unique,
  criado_em timestamptz not null default now()
);

-- Conta com a senha e o e-mail travados por um tempo curto, depois que uma sessão do login antigo acabou
-- (seção 5): um pedido de troca que já estava em curso no Auth não pode passar.
create table hub_login.hub_credencial (
  user_id uuid primary key references auth.users (id) on delete cascade,
  ate     timestamptz not null
);

-- As proteções que moram nas tabelas do Auth (gatilhos), do jeito que foram vistas de pé pela última vez.
-- NÃO é o que decide: quem decide é o catálogo do banco, lido a cada entrada (seção 3b). Isto só permite
-- perceber que um gatilho foi desligado e religado, e desde quando está de volta.
create table hub_login.hub_protecao (
  id            boolean primary key default true check (id),
  assinatura    text not null,
  valendo_desde timestamptz not null
);

create function hub_login.reserva_ligada() returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from hub_reserva where ligado and expira_em > now());
$$;
alter table hub_login.hub_estado           enable row level security;
alter table hub_login.hub_reserva          enable row level security;
alter table hub_login.hub_ligacao_pendente enable row level security;
alter table hub_login.hub_protecao         enable row level security;
alter table hub_login.hub_credencial       enable row level security;
alter table hub_login.hub_sessao           enable row level security;
alter table hub_login.hub_quarentena       enable row level security;
create policy hub_estado_ler on hub_login.hub_estado for select to authenticated using (user_id = auth.uid());

-- 3b. As proteções estão de pé AGORA? --------------------------------------------------------------------
-- Três gatilhos em tabelas do Auth são obrigatórios: dois em auth.identities (seção 7) e um em auth.users
-- (seção 5). Sem eles há caminho para entrar na conta de outra pessoa ou trancar o dono. Por isso a
-- resposta vem do catálogo do banco, no momento da entrada, e não de um registro feito na instalação.

-- A assinatura dos três gatilhos, ou nulo se algum não existe, está desligado, está em outra tabela, chama
-- outra função, só vale para parte das linhas ou dos eventos, ou se esta conexão ignora gatilhos.
-- Leva o número da linha e o da transação que a escreveu por último no catálogo: desligar e religar um
-- gatilho muda a assinatura, mesmo que ninguém tenha olhado no meio.
-- Tipo do gatilho (soma do Postgres): por linha 1, antes 2, inserir 4, apagar 8, mudar 16.
create function hub_login.assinatura_das_protecoes() returns text
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select case when count(*) = 3 then string_agg(t.oid::text || ':' || t.xmin::text, ',' order by p.nome) end
  from (values
    ('hub_vigiar_identidades', 'auth.identities', 'hub_login.vigiar_identidades()', 31),
    ('hub_identidade_mudou',   'auth.identities', 'hub_login.identidade_mudou()',   25),
    ('hub_guardar_credencial', 'auth.users',      'hub_login.guardar_credencial()', 19)
  ) p (nome, tabela, funcao, tipo)
  join pg_catalog.pg_trigger t
    on t.tgname = p.nome
   and t.tgrelid = to_regclass(p.tabela)
   and t.tgfoid = to_regprocedure(p.funcao)
   and t.tgtype = p.tipo
   and t.tgenabled in ('O', 'A')
   and t.tgqual is null
   and t.tgattr::text = ''
  where current_setting('session_replication_role') <> 'replica';
$$;

--   'de_pe'            os três valem, e são os mesmos vistos há mais de 6 minutos
--   'caida'            falta algum
--   'mudou'            os três valem, mas algum foi religado ou recriado e a volta ainda não foi registrada
--   'voltou_ha_pouco'  registrada há menos de 6 minutos. O código de entrada vale 5 no Auth: um código
--                      conseguido enquanto a proteção estava caída tem de morrer antes de a entrada reabrir
-- Se o tempo de vida do código no Auth (flow_state_expiry_duration) passar de 5 minutos, este prazo sobe junto.
create function hub_login.situacao_das_protecoes() returns text
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select case
    when a.v is null then 'caida'
    when not exists (select 1 from hub_protecao h where h.assinatura = a.v) then 'mudou'
    when exists (select 1 from hub_protecao h where h.valendo_desde > now() - interval '6 minutes') then 'voltou_ha_pouco'
    else 'de_pe'
  end
  from (select assinatura_das_protecoes() as v) a;
$$;

-- Registra a volta das proteções. Quem chama é a faxina (a cada volta do vigia do servidor): o sistema se
-- recupera sozinho, cerca de 6 minutos depois de os gatilhos voltarem.
create function hub_login.registrar_protecoes() returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  a text := assinatura_das_protecoes();
begin
  if a is not null then
    insert into hub_protecao (assinatura, valendo_desde) values (a, now())
      on conflict (id) do update
        set assinatura = excluded.assinatura, valendo_desde = excluded.valendo_desde
        where hub_protecao.assinatura is distinct from excluded.assinatura;
  end if;
  return situacao_das_protecoes();
end $$;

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

create function hub_login.nega(mensagem text) returns jsonb
language sql immutable as $$
  select jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', mensagem));
$$;

-- Registra a sessão que nasce. Falso se o número já é de outra conta, pessoa ou tipo (nunca reaproveita).
create function hub_login.registrar_sessao(p_sessao uuid, p_user uuid, p_sub uuid, p_metodo text) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if p_sessao is null or p_sub is null then return false; end if;
  insert into hub_sessao (session_id, user_id, hub_sub, metodo) values (p_sessao, p_user, p_sub, p_metodo)
    on conflict (session_id) do nothing;
  return exists (select 1 from hub_sessao where session_id = p_sessao and user_id = p_user
                 and hub_sub = p_sub and metodo = p_metodo);
end $$;

-- Os métodos pelos quais a sessão nasceu, como o Auth manda ao gancho (amr: lista de textos ou de objetos
-- com "method"). Verdadeiro só se a lista existe, não está vazia e todo método é do login antigo.
create function hub_login.nasceu_pelo_login_antigo(amr jsonb) returns boolean
language sql immutable as $$
  select coalesce(jsonb_typeof(amr) = 'array' and jsonb_array_length(amr) > 0
    and not exists (
      select 1 from jsonb_array_elements(amr) a
      where coalesce(case when jsonb_typeof(a) = 'object' then a ->> 'method' else a #>> '{}' end, '')
            not in ('password', 'otp', 'magiclink')
    ), false);
$$;

create function hub_login.gancho_de_quem_virou(event jsonb) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
    -- Falhar fechado: sem as proteções de pé neste momento, ninguém entra pelo Hub. Quem já está dentro
    -- continua (a sessão nasceu com elas) e a reserva também: nenhuma das duas usa código de entrada.
    if situacao_das_protecoes() <> 'de_pe' then
      return nega('Entrada pelo Hub parada: a proteção das contas está desligada ou voltou há pouco. Fale com o time.');
    end if;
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
    -- Também para sem as proteções: é com esta sessão que se liga a identidade errada.
    if pendente and n_ident = 0 and nasceu_pelo_login_antigo(event -> 'claims' -> 'amr')
       and situacao_das_protecoes() = 'de_pe' then
      return sem_marca;
    end if;
    return nega('Sessão encerrada: sem acesso confirmado pelo Hub.');
  end if;

  if metodo in ('password', 'magiclink', 'otp') then
    -- Exceção da primeira ligação: o time já confirmou a conta e ela ainda não tem a identidade do Hub.
    -- A sessão só serve para ligar a conta ao Hub: sem a marca e sem registro, a trava não entrega dado.
    if pendente and n_ident = 0 and (not tem or e.ativo) then
      if situacao_das_protecoes() <> 'de_pe' then
        return nega('Entrada pelo Hub parada: a proteção das contas está desligada ou voltou há pouco. Fale com o time.');
      end if;
      return sem_marca;
    end if;
    -- Reserva: só com a reserva ligada e só para quem estava ativo e com a identidade certa.
    if tem and e.ativo and confere and reserva_ligada() and registrar_sessao(sid, uid, esperado, 'reserva') then
      return com_marca;
    end if;
    return nega('Entre pelo Hub.');
  end if;

  -- Qualquer outro método (recuperação de senha, convite, troca de e-mail, anônimo, método novo).
  return nega('Entre pelo Hub.');
end $$;

-- 5. A guarda da senha e do e-mail -----------------------------------------------------------------------
-- Duas regras, num gatilho só em auth.users:
--  a) ninguém troca o próprio e-mail para um endereço do domínio interno (é por ele que a conta do Hub se
--     liga à conta daqui na primeira entrada);
--  b) quem só provou saber a senha antiga não troca a senha, o e-mail nem o telefone da conta. Senão, quem
--     a conhece abre a sessão da primeira ligação (ou da reserva), troca tudo e tranca o dono do lado de
--     fora. Pedir a senha atual não resolve: ele a conhece.
-- O banco não sabe QUAL sessão pediu a troca (o Auth não conta). Por isso a regra olha a conta inteira: só
-- troca se nenhuma sessão do login antigo pode estar pedindo.

-- Trava por 2 minutos. O Auth confere a sessão no começo do pedido e grava no fim, e um pedido dura até 10
-- segundos: sem a folga, um pedido começado antes de a sessão acabar passaria.
create function hub_login.travar_credencial(p_user uuid) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  insert into hub_credencial (user_id, ate)
    select id, now() + interval '2 minutes' from auth.users where id = p_user   -- conta apagada: nada a travar
    on conflict (user_id) do update set ate = greatest(hub_credencial.ate, excluded.ate);
$$;

create function hub_login.credencial_travada(p_user uuid) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select
    -- a primeira ligação ainda não se completou
    exists (select 1 from hub_ligacao_pendente where user_id = p_user)
    -- uma sessão do login antigo acabou agora há pouco
    or exists (select 1 from hub_credencial where user_id = p_user and ate > now())
    -- a reserva está ligada, ou acabou agora há pouco: nela a senha antiga abre sessão
    or exists (select 1 from hub_reserva
               where (ligado and expira_em > now() - interval '2 minutes') or encerrada_em > now() - interval '2 minutes')
    -- existe sessão na conta que o banco não viu nascer pelo Hub (ou não dá para saber: na dúvida, nega)
    or row_security_active('auth.sessions')
    or exists (select 1 from auth.sessions s where s.user_id = p_user
               and not exists (select 1 from hub_sessao h where h.session_id = s.id and h.metodo = 'hub'));
$$;

-- Acabou a pendência (a conta ligou, a ligação foi recusada, a conta mudou de pessoa...): a sessão da
-- exceção deixa de ter função, e um pedido de troca que ela tenha começado não pode passar.
create function hub_login.pendencia_acabou() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  perform travar_credencial(old.user_id);
  return null;
end $$;

create trigger pendencia_acabou after delete on hub_login.hub_ligacao_pendente
  for each row execute function hub_login.pendencia_acabou();

create function hub_login.marcar_fim_da_reserva() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if coalesce(old.ligado and old.expira_em > now(), false) and not coalesce(new.ligado and new.expira_em > now(), false) then
    new.encerrada_em := now();
  end if;
  return new;
end $$;

create trigger marcar_fim_da_reserva before update on hub_login.hub_reserva
  for each row execute function hub_login.marcar_fim_da_reserva();

-- Limpeza do que só cresce. Sai do registro a sessão que o Auth já não tem (a pessoa saiu, a senha mudou,
-- o prazo venceu): ela não renova, e o token dela vale no máximo até o vencimento. A folga de um dia passa
-- de sobra desse vencimento (1 hora por padrão). Sessão que ainda existe no Auth nunca sai, por mais velha
-- que seja. Se o banco não enxerga as sessões do Auth, não limpa nada: "não vi" não é "não existe".
-- Devolve quantas saíram, ou -1 se não pôde olhar.
create function hub_login.limpar_sessoes_antigas(p_limite int default 5000) returns int
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  n int;
begin
  if row_security_active('auth.sessions') then return -1; end if;
  delete from hub_sessao where session_id in (
    select h.session_id from hub_sessao h
    where h.criada_em < now() - interval '1 day'
      and not exists (select 1 from auth.sessions s where s.id = h.session_id)
    order by h.criada_em limit p_limite);
  get diagnostics n = row_count;
  -- A de conta que nunca esteve no grupo fica: é o único rastro de que o Hub já tocou nela (sessao_nao_e_de_sempre).
  delete from hub_quarentena q where ate < now() - interval '1 day' and exists (select 1 from hub_convivencia c where c.user_id = q.user_id);
  delete from hub_credencial where ate < now() - interval '1 day';
  return n;
exception when others then
  return -1;
end $$;

-- A sessão aberta na reserva vale só enquanto a reserva estiver ligada. Quando ela desliga (o Hub voltou,
-- ou o time desligou), essas sessões são encerradas e a pessoa entra de novo pelo Hub. Se a reserva só
-- vence, sem ninguém desligar, a trava e o gancho já recusam por conta própria.
create function hub_login.reserva_mudou() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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

create trigger reserva_mudou after update on hub_login.hub_reserva
  for each row execute function hub_login.reserva_mudou();

-- 6.0 Quando uma identidade do Hub sai de uma conta ------------------------------------------------------
-- Apaga os códigos de entrada pendentes da conta e suspende a entrada pelo Hub nela por um tempo.
-- Se o banco conseguiu apagar os códigos, a suspensão é curta (cobre só a troca que já estava em curso).
-- Se não conseguiu, dura mais que a vida do código no Auth (5 minutos). A suspensão fica em tabela
-- nossa: não depende de permissão nas tabelas do Auth.
-- p_era_a_certa: a identidade que saiu era a confirmada (o time trocou a conta, ou a pessoa desligou):
-- as sessões da conta são encerradas. Identidade errada que sai não derruba a sessão do dono.
create function hub_login.saida_de_identidade(p_user uuid, p_era_a_certa boolean) returns void
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.tirar_identidade(p_user uuid, p_sub text) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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

create function hub_login.proteger_retirada_local() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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

create trigger proteger_retirada_local before update or delete on hub_login.hub_estado
  for each row execute function hub_login.proteger_retirada_local();

-- Para o servidor do sistema (conferência da página): tira uma identidade do Hub de uma conta, com tudo
-- o que acompanha a saída (códigos pendentes, suspensão e, se era a certa, sessões).
create function hub_login.remover_identidade_hub(p_user uuid, p_sub text) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  return tirar_identidade(p_user, p_sub);
exception when others then
  return false;
end $$;

create function hub_login.identidades_hub(p_user uuid) returns setof text
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select provider_id from auth.identities where user_id = p_user and provider = 'custom:hub';
$$;

-- 7. A guarda das identidades do Hub --------------------------------------------------------------------
-- Uma conta só pode ter a identidade do Hub que o time confirmou para ela (hub_sub_esperado).

-- 7a. A faxina: tira toda identidade do Hub que não é a esperada para a conta.
-- O servidor do sistema chama a cada volta do vigia e quando uma entrada é recusada. É o que devolve a
-- conta ao dono quando uma identidade errada nasceu. Cada saída apaga os códigos pendentes da conta e
-- suspende a entrada pelo Hub nela por um tempo (6.0): sem isso, um código pedido pela pessoa errada e
-- guardado valeria depois da faxina. A sessão que o dono já tinha continua valendo.
create function hub_login.limpar_identidades_estranhas() returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  r      record;
  feitas jsonb := '[]'::jsonb;
  -- Fora do bloco abaixo: se a faxina falhar, a volta das proteções fica registrada do mesmo jeito.
  prot   text := registrar_protecoes();
begin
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
  exception when others then
    return jsonb_build_object('ok', false, 'removidas', '[]'::jsonb, 'erro', sqlerrm, 'protecoes', prot);
  end;
  return jsonb_build_object('ok', true, 'removidas', feitas, 'protecoes', prot);
end $$;

create function hub_login.identidade_mudou() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if old.provider = 'custom:hub'
     and (tg_op = 'DELETE' or new.provider_id is distinct from old.provider_id or new.user_id is distinct from old.user_id)
     and exists (select 1 from auth.users where id = old.user_id) then   -- conta apagada: nada a guardar
    perform saida_de_identidade(old.user_id, coalesce(old.provider_id = hub_sub_esperado(old.user_id)::text, false));
  end if;
  return null;
end $$;

-- =================================================================================================================
-- PARTE 2 · A CONVIVÊNCIA (de 20261225000001_convivencia.sql). Cada conta está numa destas situações:
--   nao_liberado  o time ainda não abriu o Hub para ela: login de sempre; pelo Hub, recusada. É COMO TODA CONTA COMEÇA
--   liberado      o time abriu, e ela ainda não virou: login de sempre; a entrada pelo Hub começa a virada
--   virou         tudo o que a parte 1 faz vale para ela
--   bloqueada     o time retirou: não entra por lugar nenhum
-- Quem não virou não depende do Hub: se uma peça daqui falhar ou sumir, essa pessoa continua entrando, lendo e trocando a
-- senha. Quem virou, na mesma falha, fica de fora. E o bloqueio de quem foi retirado mora também na conta do Auth.

-- 1. Tabelas ---------------------------------------------------------------------------------------------

-- Sem linha = não liberado. 'fora' = já esteve no grupo (ou foi liberada) e saiu: vale como não liberado.
create table hub_login.hub_convivencia (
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
create table hub_login.hub_virada (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  hub_sub       uuid not null,
  senha_hash    text not null,
  versao        bigint,        -- o número que o Hub deu a esta senha; cresce a cada troca lá
  confirmada_em timestamptz not null default now()
);

-- Em quem já virou: qual senha do Hub está na conta, e qual a mais nova de que este sistema ouviu falar. Diferentes =
-- a senha da conta já não vale: ela não abre a reserva, e o sistema pede a nova ao Hub. Sem linha = nenhuma veio de lá.
create table hub_login.hub_senha (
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
create table hub_login.hub_time (
  user_id  uuid primary key references auth.users (id) on delete cascade,
  fator_id uuid,          -- nulo = na lista, mas sem aparelho conferido: ainda não faz nada
  desde    timestamptz not null default now()
);

-- O que o time fez por este sistema. A linha nasce ANTES do ato, e ganha o resultado depois: linha sem resultado é ato
-- que ninguém sabe se terminou. Nunca leva senha, nem embaralhada. Fica depois da desinstalação. Ninguém a corrige.
create table hub_login.hub_auditoria (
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
create table hub_login.hub_bloqueio (
  user_id uuid primary key references auth.users (id) on delete cascade,
  desde   timestamptz not null default now(),
  posto   timestamptz,   -- o valor que gravamos em banned_until; nulo = não conseguimos gravar
  antes   timestamptz    -- o bloqueio que o time já tinha posto por outro motivo, para devolver igual
);

-- O último aviso do Hub que chegou enquanto a conta estava retirada pelo time. Ele conta como entregue e não
-- volta: sem guardá-lo, a conta liberada ficaria sem saber de quem é até o Hub mandar outro.
create table hub_login.hub_aviso_guardado (
  user_id uuid primary key references auth.users (id) on delete cascade,
  hub_sub uuid not null,
  versao  bigint
);

alter table hub_login.hub_convivencia    enable row level security;
alter table hub_login.hub_virada         enable row level security;
alter table hub_login.hub_bloqueio       enable row level security;
alter table hub_login.hub_aviso_guardado enable row level security;
alter table hub_login.hub_senha          enable row level security;
alter table hub_login.hub_time           enable row level security;
alter table hub_login.hub_auditoria      enable row level security;

-- 2. A situação da conta ---------------------------------------------------------------------------------

create function hub_login.situacao_da_conta(p_user uuid) returns text
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select case
    when exists (select 1 from hub_estado e where e.user_id = p_user and not e.ativo and e.origem = 'local') then 'bloqueada'
    else coalesce((select case c.estado when 'fora' then 'nao_liberado' else c.estado end
                   from hub_convivencia c where c.user_id = p_user), 'nao_liberado')
  end;
$$;

-- A marca de quem virou fica TAMBÉM na conta do Auth (app_metadata, que a pessoa não consegue mudar). Serve só
-- para o caso de as tabelas daqui falharem: é o que separa quem pode seguir no login de sempre de quem não pode.
create function hub_login.marcar_no_auth(p_user uuid, p_virou boolean) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  update auth.users
    set raw_app_meta_data = case when p_virou then coalesce(raw_app_meta_data, '{}'::jsonb) || '{"hub_virou": true}'::jsonb
                                 else coalesce(raw_app_meta_data, '{}'::jsonb) - 'hub_virou' end
    where id = p_user and coalesce(raw_app_meta_data, '{}'::jsonb) ? 'hub_virou' <> p_virou;
$$;

-- Quem o sistema espera para a conta. Muda uma coisa: conta não liberada não espera ninguém. Com isso o gatilho
-- recusa a identidade do Hub nela, o gancho nega e a faxina tira, mesmo que um aviso do Hub já tenha chegado.
create function hub_login.hub_sub_esperado(p_user uuid) returns uuid
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select case when exists (select 1 from hub_convivencia c where c.user_id = p_user and c.estado in ('liberado','virou')) then
    coalesce(
      (select e.hub_sub from hub_estado e where e.user_id = p_user),
      (select p.hub_sub from hub_ligacao_pendente p where p.user_id = p_user)
    )
  end;
$$;

create function hub_login.amr_tem_oauth(amr jsonb) returns boolean
language sql immutable as $$
  select exists (select 1 from jsonb_array_elements(case when jsonb_typeof(amr) = 'array' then amr else '[]'::jsonb end) a
                 where (case when jsonb_typeof(a) = 'object' then a ->> 'method' else a #>> '{}' end) = 'oauth');
$$;

-- A conta tem entrada social própria do sistema (de antes do Hub) e nada do Hub nela? O gancho só recebe
-- "oauth", sem dizer qual provedor: com uma identidade do Hub na conta, ou suspensa, vale como entrada pelo Hub.
create function hub_login.entrada_social_de_sempre(p_user uuid) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from auth.identities where user_id = p_user and provider not in ('email','phone','custom:hub'))
     and not exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub')
     and not exists (select 1 from hub_quarentena where user_id = p_user and ate > now());
$$;

-- Tem entrada social própria do sistema? Uma conta tem essa entrada OU o Hub, nunca as duas: o gancho não
-- distingue uma da outra, e quem tivesse ligado a própria conta social antes entraria como se fosse pelo Hub.
create function hub_login.identidade_social(p_user uuid) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from auth.identities where user_id = p_user and provider not in ('email','phone','custom:hub'));
$$;

-- A senha que está na conta não serve para quem a usa: é de outra pessoa ou sorteada (conta_do_hub), ou o Hub já tem
-- uma mais nova.
create function hub_login.senha_nao_vale(p_user uuid) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from hub_convivencia where user_id = p_user and conta_do_hub)
      or exists (select 1 from hub_senha where user_id = p_user and versao is distinct from esperada);
$$;

-- Em conta que NÃO virou: esta sessão veio do Hub, ou é de antes de a pessoa sair do grupo? Então não vale.
create function hub_login.sessao_nao_e_de_sempre(p_user uuid, p_claims jsonb) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select coalesce(p_claims ->> 'hub_sub', '') <> ''
    or exists (select 1 from hub_sessao h where h.session_id::text = p_claims ->> 'session_id')
    -- Entrou por "oauth" e a conta não tem entrada social: só pode ter vindo do Hub SE o Hub já tocou nesta conta. Se nunca
    -- tocou, é alguém que entrou pelo Google (por exemplo), desligou o Google depois e continua com a sessão de antes.
    or (amr_tem_oauth(p_claims -> 'amr') and not entrada_social_de_sempre(p_user) and (
          exists (select 1 from hub_convivencia where user_id = p_user) or exists (select 1 from hub_quarentena where user_id = p_user)
          or exists (select 1 from auth.identities where user_id = p_user and provider = 'custom:hub')))
    or exists (select 1 from hub_convivencia c
               where c.user_id = p_user and c.saiu_em is not null
                 and floor(extract(epoch from c.saiu_em)) > coalesce(
                   (select max((a ->> 'timestamp')::numeric)
                      from jsonb_array_elements(case when jsonb_typeof(p_claims -> 'amr') = 'array' then p_claims -> 'amr' else '[]'::jsonb end) a
                      where jsonb_typeof(a) = 'object'),
                   (p_claims ->> 'iat')::numeric, 0));
$$;

-- 3. A trava -----------------------------------------------------------------------------------------------

-- A regra de quem virou.
create function hub_login.acesso_valido_de_quem_virou() returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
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

create function hub_login.acesso_valido() returns boolean
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
declare
  uid uuid;
  sit text;
begin
  -- Um token que não é do Auth daqui pode trazer um id que não é uuid: nega, em vez de dar erro na consulta.
  begin
    uid := auth.uid();
  exception when others then return false;
  end;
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

create function hub_login.gancho_token(event jsonb) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
-- A identidade do Hub não entra em conta que tem entrada
-- social própria, nem o contrário. Quem não foi liberado e usa a entrada social segue como hoje.

create function hub_login.vigiar_identidades() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
-- Quem não virou troca a senha e o e-mail como hoje.

-- Ninguém passa a conta para um endereço do domínio interno do Hub: é por ele que uma conta do Hub se ligaria à de outra
-- pessoa. Mas só depois de o time abrir o Hub para alguém; e, num sistema que já usa esse domínio nas próprias contas (nick com
-- e-mail interno), só para quem está no grupo: ali, trocar o nick de quem não foi aberto tem de continuar funcionando.
create function hub_login.endereco_reservado(p_user uuid, p_email text) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from hub_config c where split_part(lower(p_email), '@', 2) = c.dominio_do_hub
    and (exists (select 1 from hub_convivencia g where g.user_id = p_user and g.estado <> 'fora')
         or (not c.contas_no_dominio and exists (select 1 from hub_convivencia g where g.estado <> 'fora'))));
$$;

create function hub_login.guardar_credencial() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  reservado boolean := false;
begin
  if new.email is distinct from old.email then
    begin
      reservado := endereco_reservado(new.id, new.email);
    exception when others then   -- peça nossa que falhou: só quem virou é barrado
      reservado := coalesce(old.raw_app_meta_data, '{}'::jsonb) ? 'hub_virou';
    end;
    if reservado then raise exception 'Troca de e-mail não permitida.' using errcode = 'check_violation'; end if;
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

create function hub_login.encerrar_todas_as_sessoes(p_user uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.encerrar_sessoes(p_user uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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

create function hub_login.deve_bloquear(p_user uuid) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from hub_estado e where e.user_id = p_user and not e.ativo
    and (e.origem = 'local' or exists (select 1 from hub_convivencia c where c.user_id = p_user and c.estado = 'virou')));
$$;

-- Põe ou tira o nosso bloqueio. Falso = devia estar bloqueada no Auth e não conseguimos (o gancho e a trava
-- seguram do mesmo jeito; quem chama avisa o time). Bloqueio que já existia por outro motivo é devolvido igual.
create function hub_login.acertar_bloqueio(p_user uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.bloqueio_acompanha() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    perform acertar_bloqueio(old.user_id);
  else
    perform acertar_bloqueio(new.user_id);
  end if;
  return null;
end $$;

create trigger bloqueio_acompanha after insert or delete or update of ativo, origem on hub_login.hub_estado
  for each row execute function hub_login.bloqueio_acompanha();
create trigger bloqueio_acompanha after insert or update of estado on hub_login.hub_convivencia
  for each row execute function hub_login.bloqueio_acompanha();

-- Para o vigia, e para antes de desligar tudo: repõe bloqueio e marca que faltarem e diz quem ficou sem.
create function hub_login.conferir_bloqueios() returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
--   'sem_configuracao'  falta rodar configurar: sem os dados do sistema, o endereço interno do Hub não fica reservado
--   'do_time'         a conta é do time deste sistema, que entra pelo login de sempre
create function hub_login.liberar_para_o_hub(p_user uuid) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  sit text := situacao_da_conta(p_user);
begin
  if not exists (select 1 from auth.users where id = p_user) then return 'sem_conta'; end if;
  if not exists (select 1 from hub_config) then return 'sem_configuracao'; end if;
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
create function hub_login.registrar_conta_do_hub(p_user uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if not exists (select 1 from auth.users where id = p_user and coalesce(raw_app_meta_data, '{}'::jsonb) ? 'hub_criou' and last_sign_in_at is null)
     or exists (select 1 from auth.sessions where user_id = p_user) or exists (select 1 from hub_estado where user_id = p_user)
     or not exists (select 1 from hub_config) then   -- sem os dados do sistema, ninguém entra no grupo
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
create function hub_login.confirmar_senha_nova(p_user uuid, p_sub uuid, p_hash text, p_versao bigint default null) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.concluir_virada(p_user uuid, p_sub uuid, p_sessao uuid, p_versao bigint default null) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.tirar_do_grupo(p_user uuid, p_hub text default 'sem_resposta') returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.pessoas_no_grupo() returns table (user_id uuid, hub_sub uuid, estado text, impedimento text, senha_em_dia boolean)
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select c.user_id, e.hub_sub, c.estado, case when identidade_social(c.user_id) then 'entrada_social' end,
         case when c.estado = 'virou' then not senha_nao_vale(c.user_id) end
    from hub_convivencia c left join hub_estado e on e.user_id = c.user_id
    where c.estado in ('liberado','virou') order by c.mudou_em;
$$;

-- 10. Retirar e devolver ----------------------------------------------------------------------------------

-- Conta que saiu bloqueada e esperava só uma senha, e agora foi retirada, pelo time ou pelo Hub: deixa de esperar.
-- Definir a senha não a devolve mais; o time precisa liberar de novo.
create function hub_login.retirada_de_novo(p_user uuid) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  update hub_convivencia set espera = null, mudou_em = now() where user_id = p_user and espera is not null;
$$;

create function hub_login.retirar_local(p_user uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.liberar_retirada_local(p_user uuid) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.pessoas_a_conferir() returns setof uuid
language sql stable security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.marcar_perguntada(p_sub uuid) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  update hub_convivencia set perguntada_em = now() where user_id in (select user_id from hub_estado where hub_sub = p_sub);
$$;

-- A conta que o sistema tem para uma pessoa do Hub, para dizer ao time em que situação ela está quando o Hub a
-- retira. Uma pessoa cabe numa conta só.
create function hub_login.conta_da_pessoa(p_sub uuid) returns uuid
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select user_id from hub_estado where hub_sub = p_sub;
$$;

create function hub_login.trocar_senha_pelo_time(p_user uuid, p_hash text) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.definir_senha(p_user uuid, p_hash text) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.receber_senha_do_hub(p_sub uuid, p_hash text, p_versao bigint) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.senha_anunciada(p_user uuid, p_sub uuid, p_versao bigint, p_sessao uuid default null) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.apagar_viradas_vencidas() returns int
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  n int;
begin
  delete from hub_virada where confirmada_em <= now() - interval '15 minutes';
  get diagnostics n = row_count;
  return n;
end $$;

-- A senha que a conta desta pessoa ainda usa no login de sempre, embaralhada, para o SERVIDOR DAQUI comparar com a que
-- ela está criando no Hub. Não sai deste servidor. Nulo = já virou (a dela é a do Hub), ou não há o que comparar.
create function hub_login.senha_de_sempre(p_sub uuid) returns text
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select u.encrypted_password from auth.users u
    where u.id = coalesce((select user_id from hub_estado where hub_sub = p_sub), (select user_id from hub_ligacao_pendente where hub_sub = p_sub))
      and situacao_da_conta(u.id) in ('nao_liberado', 'liberado');
$$;

-- 10c. Tirar a entrada social própria do sistema ------------------------------------------------------------
-- É o que a resposta 'entrada_social' manda o time fazer. Nunca deixa a conta sem forma de entrar:
--   'tirada'               saíram as ligações listadas em "tiradas"; as sessões abertas acabaram
--   'ficaria_sem_entrada'  a conta não tem outra: nem senha, nem senha no pedido (p_hash), nem o Hub. Nada mudou
--   'nao_tem' | 'sem_conta' | 'troque_no_hub' (veio senha para uma conta que já virou: nada mudou)
create function hub_login.tirar_entrada_social(p_user uuid, p_hash text default null) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
  -- O rastro de que a entrada social saiu por aqui: a entrada já emitida por ela para de ler na hora (sessao_nao_e_de_sempre).
  insert into hub_quarentena (user_id, ate, motivo) values (p_user, now(), 'entrada social tirada pelo time') on conflict (user_id) do nothing;
  return jsonb_build_object('resultado', 'tirada', 'tiradas', tiradas);
end $$;

-- 10d. O time deste sistema -------------------------------------------------------------------------------
-- Quem pergunta é o servidor, com o token da própria pessoa: a assinatura e o prazo quem confere é a API de dados.
create function hub_login.eh_do_time() returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from hub_time t
                   join auth.sessions s on s.user_id = t.user_id and s.factor_id = t.fator_id
                   join auth.mfa_factors m on m.id = t.fator_id and m.user_id = t.user_id
                   where t.user_id = auth.uid() and s.id::text = auth.jwt() ->> 'session_id' and s.aal::text = 'aal2'
                     and auth.jwt() ->> 'aal' = 'aal2' and m.status::text = 'verified')
     and situacao_da_conta(auth.uid()) = 'nao_liberado' and acesso_valido();
$$;

-- Quem está na lista, e o aparelho que cada um tem ligado agora. É o que se confere com a pessoa ANTES de autorizar.
-- ligado_em nulo = não tem aparelho, ou tem mais de um.
create function hub_login.quem_e_do_time() returns table (user_id uuid, email text, autorizado boolean, fator_id uuid, ligado_em timestamptz)
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select t.user_id, u.email::text, coalesce(t.fator_id = f.id, false), f.id, f.em
    from hub_time t join auth.users u on u.id = t.user_id
    left join lateral (select (array_agg(m.id))[1] as id, min(m.created_at) as em from auth.mfa_factors m
                       where m.user_id = t.user_id and m.status::text = 'verified' having count(*) = 1) f on true
    order by t.desde;
$$;

-- Alguém do time autoriza o aparelho de um colega que já está na lista. p_fator: o que quem_e_do_time mostrou.
--   'autorizado' | 'nao_e_do_time' | 'a_propria' | 'confira' (não é o aparelho de agora, ou ele não tem um só)
create function hub_login.autorizar_aparelho(p_quem uuid, p_user uuid, p_fator uuid) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.tirar_aparelho(p_quem uuid, p_user uuid) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if p_user = p_quem or not exists (select 1 from hub_time where user_id = p_user) then return null; end if;
  update hub_time set fator_id = null where user_id = p_user;
  delete from auth.sessions where user_id = p_user;
  return (select coalesce(jsonb_agg(id), '[]'::jsonb) from auth.mfa_factors where user_id = p_user);
end $$;

-- O primeiro do time, ou quem ficou sozinho e perdeu o celular. Só no painel do banco DESTE sistema: não passa pelo Hub.
-- Duas chamadas: sem p_fator, põe a pessoa na lista e mostra o aparelho e a hora em que foi ligado; com ele, autoriza.
create function hub_login.autorizar_time_pelo_painel(p_user uuid, p_fator uuid default null) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.anotar_do_time(p_quem uuid, p_o_que text, p_alvo uuid default null, p_detalhe jsonb default '{}') returns bigint
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  n bigint;
begin
  if not exists (select 1 from hub_time where user_id = p_quem and fator_id is not null) then
    raise exception 'Só o time deste sistema.' using errcode = 'PT403';
  end if;
  insert into hub_auditoria (quem, o_que, alvo, detalhe) values (p_quem, p_o_que, p_alvo, coalesce(p_detalhe, '{}'::jsonb)) returning id into n;
  return n;
end $$;
create function hub_login.concluir_anotacao(p_id bigint, p_resultado text) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  update hub_auditoria set resultado = left(p_resultado, 200), terminou_em = now() where id = p_id and resultado is null;
$$;
create function hub_login.ler_auditoria(p_limite int default 200) returns table (em timestamptz, quem text, o_que text, alvo text, detalhe jsonb, resultado text)
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select a.em, coalesce(q.email::text, a.quem::text, 'painel do banco'), a.o_que, coalesce(p.email::text, a.alvo::text), a.detalhe, a.resultado
    from hub_auditoria a left join auth.users q on q.id = a.quem left join auth.users p on p.id = a.alvo
    order by a.id desc limit least(greatest(coalesce(p_limite, 200), 1), 1000);
$$;

create function hub_login.time_fora_do_hub() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if exists (select 1 from hub_convivencia where user_id = new.user_id and estado <> 'fora') then
    raise exception 'Conta do time entra pelo login de sempre: tire esta do grupo do Hub antes.' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger time_fora_do_hub before insert or update on hub_login.hub_time
  for each row execute function hub_login.time_fora_do_hub();

-- 11. Gravar o que o Hub disse ----------------------------------------------------------------------------

-- A conta deixou de ser de uma pessoa do Hub. Se ela já tinha virado, a senha guardada é daquela pessoa.
create function hub_login.senha_e_de_outra(p_user uuid) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  delete from hub_senha where user_id = p_user;
  update hub_convivencia set conta_do_hub = true where user_id = p_user and (estado = 'virou' or saiu_em is not null);
$$;

create function hub_login.gravar_estado_do_hub(
  p_user uuid, p_sub uuid, p_ativo boolean, p_papel text, p_nivel text, p_origem text, p_confirmada boolean,
  p_versao bigint default null
) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
    -- O aviso não muda a retirada, mas fica guardado para quando o time liberar.
    if p_confirmada then
      insert into hub_aviso_guardado (user_id, hub_sub, versao) values (p_user, p_sub, p_versao)
        on conflict (user_id) do update set hub_sub = excluded.hub_sub, versao = excluded.versao
          where coalesce(excluded.versao, 0) >= coalesce(hub_aviso_guardado.versao, 0);
      -- A conta passou a outra pessoa enquanto está retirada: a senha é da anterior, e liberar não pode reabri-la.
      if atual.hub_sub is distinct from p_sub and coalesce(p_versao, 0) > coalesce(atual.versao, 0) then
        perform senha_e_de_outra(p_user);
      end if;
    end if;
    if not p_ativo then perform retirada_de_novo(p_user); end if;
    return 'retirada_local';
  end if;
  if found and atual.hub_sub is not null and atual.hub_sub <> p_sub then
    if not (p_confirmada and p_versao is not null and p_versao > coalesce(atual.versao, 0)) then
      delete from hub_aviso_guardado where user_id = p_user and hub_sub = p_sub;
      return 'outra_pessoa';
    end if;
    perform senha_e_de_outra(p_user);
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
    perform senha_e_de_outra(ant.user_id);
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

  -- Só em quem virou: antes da virada, as sessões do login de sempre continuam.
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

create function hub_login.limpar_hub_sub(p_sub uuid) returns int
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
-- inteiro está em padrao/3-desinstalar.sql, que chama esta função e para se faltar alguma coisa.
-- p_validade: quanto dura uma entrada já emitida (jwt_expiry do Auth; 1 hora por padrão).
create function hub_login.conferir_desligamento(p_validade interval default '1 hour') returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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

-- =================================================================================================================
-- PARTE 3 · A MEMÓRIA DO VIGIA (de 20261226000001_vigia.sql). Parada até a tarefa agendada ser ligada (LEIA, passo 3).

create table hub_login.hub_vigia (
  id           boolean primary key default true check (id),
  vez          uuid,           -- quem está trabalhando agora
  vez_ate      timestamptz,    -- se ele morrer no meio, a vez vence sozinha
  -- O sinal: a hora em que uma volta chegou ao FIM. Volta que começa e quebra não dá sinal.
  ultimo_sinal timestamptz,
  voltas       bigint not null default 0,
  chave_de_fora text,          -- resumo da chave do vigia de fora; nulo = ninguém de fora pergunta
  dia_certo    date,           -- o último dia em que o vigia de fora mandou o recado diário
  fora_em      timestamptz     -- a última vez que o vigia de fora contou a este banco o que viu
);
insert into hub_login.hub_vigia (id) values (true);

-- O que está errado agora, e o que o time já sabe. É o que evita repetir o mesmo aviso a cada volta.
--   dono  'dentro' = o vigia deste banco; 'fora' = o vigia de fora, que não tem memória própria
create table hub_login.hub_vigia_problema (
  dono          text not null check (dono in ('dentro','fora')),
  chave         text not null,           -- 'grupo' ou 'grupo:alvo'
  texto         text not null,
  desde         timestamptz not null default now(),
  ausente_desde timestamptz,             -- não apareceu mais desde então
  avisado_em    timestamptz,             -- nulo = o time ainda não foi avisado
  enviando_ate  timestamptz,             -- alguém está mandando este aviso agora
  primary key (dono, chave)
);

alter table hub_login.hub_vigia          enable row level security;
alter table hub_login.hub_vigia_problema enable row level security;

-- Pega a vez, por 45 segundos. Falso = outra volta está em curso.
create function hub_login.vigia_comecar(p_vez uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if p_vez is null then return false; end if;
  update hub_vigia set vez = p_vez, vez_ate = now() + interval '45 seconds' where id and (vez_ate is null or vez_ate <= now());
  return found;
end $$;

-- Ainda é a minha vez? Se for, vale por mais 45 segundos. Toda gravação que decide algo passa por aqui: uma volta
-- lenta, que perdeu a vez, não grava por cima da que veio depois.
create function hub_login.vigia_continua(p_vez uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  update hub_vigia set vez_ate = now() + interval '45 seconds' where id and vez = p_vez and vez_ate > now();
  return found;
end $$;

create function hub_login.vigia_terminar(p_vez uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  update hub_vigia set vez = null, vez_ate = null, ultimo_sinal = now(), voltas = voltas + 1 where id and vez = p_vez and vez_ate > now();
  return found;
end $$;

-- Há quantos segundos o vigia deste banco deu sinal. Nulo = nunca.
create function hub_login.vigia_idade_s() returns numeric
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select round(extract(epoch from now() - ultimo_sinal)::numeric, 1) from hub_vigia where id;
$$;

-- Recebe o que foi medido nesta volta e devolve o que dizer ao time.
--   p_medidos    grupos (ou chaves inteiras) que a volta conseguiu medir. O que não foi medido não "volta ao normal"
--   p_problemas  [{chave, texto}] do que está errado agora
-- Devolve cada problema com:
--   tipo      'problema' (novo) | 'lembrete' (continua, 24 horas depois do último aviso) | 'normalizou' | nulo
--   situacao  'enviar' (mande e chame vigia_avisou) | 'ja_avisado' | 'outro_enviando'
-- "Normalizou" só depois de 1 minuto sem o problema: algo que vai e volta não vira uma mensagem por volta.
create function hub_login.vigia_problemas(p_dono text, p_medidos jsonb, p_problemas jsonb) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  r     hub_vigia_problema%rowtype;
  v_tipo text;
  v_sit  text;
  saida jsonb := '[]'::jsonb;
begin
  perform 1 from hub_vigia where id for update;   -- uma conferência por vez
  insert into hub_vigia_problema (dono, chave, texto)
    select distinct on (x ->> 'chave') p_dono, x ->> 'chave', left(x ->> 'texto', 500) from jsonb_array_elements(p_problemas) x
    on conflict (dono, chave) do update set texto = excluded.texto, ausente_desde = null;
  update hub_vigia_problema h set ausente_desde = now()
    where h.dono = p_dono and h.ausente_desde is null and (p_medidos ? h.chave or p_medidos ? split_part(h.chave, ':', 1))
      and not exists (select 1 from jsonb_array_elements(p_problemas) x where x ->> 'chave' = h.chave);
  -- Acabou antes de o time saber: não há o que contar.
  delete from hub_vigia_problema h where h.dono = p_dono and h.ausente_desde is not null and h.avisado_em is null;

  for r in select * from hub_vigia_problema h where h.dono = p_dono order by h.desde, h.chave loop
    v_tipo := case when r.ausente_desde is null and r.avisado_em is null then 'problema'
                   when r.ausente_desde is null and r.avisado_em <= now() - interval '24 hours' then 'lembrete'
                   when r.ausente_desde <= now() - interval '60 seconds' then 'normalizou' end;
    v_sit := case when v_tipo is null then 'ja_avisado' when r.enviando_ate > now() then 'outro_enviando' else 'enviar' end;
    if v_sit = 'enviar' then
      update hub_vigia_problema h set enviando_ate = now() + interval '50 seconds' where h.dono = p_dono and h.chave = r.chave;
    end if;
    saida := saida || jsonb_build_object('chave', r.chave, 'texto', r.texto, 'tipo', v_tipo, 'situacao', v_sit, 'presente', r.ausente_desde is null);
  end loop;
  return saida;
end $$;

-- p_certo: a mensagem saiu. Falso = não saiu; a próxima volta tenta de novo.
create function hub_login.vigia_avisou(p_dono text, p_chaves jsonb, p_certo boolean) returns void
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if p_certo then
    delete from hub_vigia_problema where dono = p_dono and p_chaves ? chave and ausente_desde is not null;
    update hub_vigia_problema set avisado_em = now(), enviando_ate = null where dono = p_dono and p_chaves ? chave;
  else
    update hub_vigia_problema set enviando_ate = null where dono = p_dono and p_chaves ? chave;
  end if;
end $$;

-- As portas do vigia de fora. Ele só tem a chave pública do projeto e uma chave só dele, que não abre mais nada.
create function hub_login.vigia_exigir_chave(p_chave text) returns void
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
begin
  if not exists (select 1 from hub_vigia where chave_de_fora = encode(sha256(convert_to(coalesce(p_chave, ''), 'UTF8')), 'hex')) then
    raise exception 'chave do vigia de fora invalida' using errcode = '28000';
  end if;
end $$;

-- O dia do recado diário vira às 9 horas de Brasília.
create function hub_login.vigia_dia() returns date
language sql stable as $$ select ((now() at time zone 'America/Sao_Paulo') - interval '9 hours')::date $$;

create function hub_login.vigia_sinal(p_chave text) returns jsonb
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
begin
  perform vigia_exigir_chave(p_chave);
  return (select jsonb_build_object('idade_s', vigia_idade_s(), 'dia_feito', coalesce(dia_certo >= vigia_dia(), false)) from hub_vigia where id);
end $$;

-- Cada item leva também "anterior_s": há quantos segundos o vigia de fora tinha falado com ESTE banco pela última vez
-- (nulo = nunca). É o que lhe diz qual banco ficou de fora por um tempo e guarda uma lembrança velha.
create function hub_login.vigia_de_fora(p_chave text, p_medidos jsonb, p_problemas jsonb) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  s     numeric;
  itens jsonb;
begin
  perform vigia_exigir_chave(p_chave);
  itens := vigia_problemas('fora', p_medidos, p_problemas);   -- trava a linha: uma conferência por vez
  select round(extract(epoch from now() - fora_em)::numeric, 1) into s from hub_vigia where id;
  update hub_vigia set fora_em = now() where id;
  return (select coalesce(jsonb_agg(x || jsonb_build_object('anterior_s', s)), '[]'::jsonb) from jsonb_array_elements(itens) x);
end $$;

-- Este banco acha que o time já sabe, mas o que ele lembra é de outra vez: o problema acabou e voltou enquanto ele estava
-- fora do ar. Volta a contar como não avisado até a mensagem sair, e fica reservado para quem chamou, que vai mandá-la.
create function hub_login.vigia_de_fora_esquecer(p_chave text, p_chaves jsonb) returns void
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  perform vigia_exigir_chave(p_chave);
  update hub_vigia_problema set avisado_em = null, enviando_ate = now() + interval '50 seconds', desde = now() where dono = 'fora' and p_chaves ? chave;
end $$;

create function hub_login.vigia_de_fora_avisou(p_chave text, p_chaves jsonb, p_certo boolean) returns void
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  perform vigia_exigir_chave(p_chave);
  perform vigia_avisou('fora', p_chaves, p_certo);
end $$;

-- Reserva o recado de hoje. Verdadeiro = é seu, mande. p_desfaz: não saiu, devolva.
create function hub_login.vigia_de_fora_dia(p_chave text, p_desfaz boolean default false) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  perform vigia_exigir_chave(p_chave);
  if p_desfaz then
    update hub_vigia set dia_certo = null where id;
    return false;
  end if;
  update hub_vigia set dia_certo = vigia_dia() where id and (dia_certo is null or dia_certo < vigia_dia());
  return found;
end $$;

-- Só no painel do banco: sorteia a chave do vigia de fora e a mostra uma vez. Chamar de novo invalida a anterior.
create function hub_login.vigia_nova_chave() returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  c text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  update hub_vigia set chave_de_fora = encode(sha256(convert_to(c, 'UTF8')), 'hex') where id;
  return c;
end $$;

-- A queda do Hub, vista daqui. A contagem de falhas e a decisão de ligar e desligar a reserva moram no banco: não se
-- perdem quando a tarefa termina, e não dependem de qual execução viu cada falha.
create table hub_login.hub_queda (
  id             boolean primary key default true check (id),
  falhas         int not null default 0,           -- seguidas: uma resposta do Hub, ou 2 minutos sem ninguém olhar, recomeça
  primeira_falha timestamptz,
  ultima_falha   timestamptz,
  no_ar_desde    timestamptz,                      -- desde quando o Hub responde sem falhar; nulo = a última tentativa falhou
  por_acertar    timestamptz,                      -- desde quando falta acertar com ele o estado de todos; nulo = nada falta
  armou          boolean not null default false,   -- a reserva automática liga uma vez por queda; depois, só o time
  acertado       uuid,                             -- na volta do Hub: até qual conta o estado já foi acertado
  limpeza_em     timestamptz
);
insert into hub_login.hub_queda (id) values (true);
alter table hub_login.hub_queda enable row level security;

-- O Hub respondeu, nem que tenha sido para recusar: a sequência de falhas acaba AQUI, e não quando o acerto termina. Senão,
-- uma falha de agora se somaria a uma de horas atrás. Não desliga a reserva. A próxima queda é outra, e volta a poder ligar
-- a automática: a desta pode vencer enquanto ele recusa. Devolve há quantos segundos ele responde sem
-- falhar. Nulo = esta volta perdeu a vez.
create function hub_login.hub_respondeu(p_vez uuid) returns numeric
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  d timestamptz;
begin
  if not vigia_continua(p_vez) then return null; end if;
  update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, armou = false, no_ar_desde = coalesce(no_ar_desde, now()) where id returning no_ar_desde into d;
  return round(extract(epoch from now() - d)::numeric, 1);
end $$;

-- O Hub não respondeu. Com 3 falhas seguidas, em 90 segundos ou mais, liga a reserva por 12 horas.
-- 'fora': já é uma queda, e não um tropeço. Nulo = esta volta perdeu a vez, e nada mudou.
create function hub_login.queda_falhou(p_vez uuid) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  q    hub_queda%rowtype;
  fora boolean;
begin
  if not vigia_continua(p_vez) then return null; end if;
  -- O vigia ficou mais de 2 minutos parado desde a última falha: ninguém sabe se o Hub respondeu no meio, e a conta
  -- recomeça. Menos se já era queda (3 falhas em 90 segundos): recomeçar esqueceria que o time desligou a reserva nela.
  update hub_queda set falhas = 0, primeira_falha = null where id and ultima_falha < now() - interval '2 minutes'
    and not (falhas >= 3 and ultima_falha >= primeira_falha + interval '90 seconds');
  update hub_queda set falhas = falhas + 1, primeira_falha = coalesce(primeira_falha, now()), ultima_falha = now(), no_ar_desde = null, por_acertar = coalesce(por_acertar, now()), acertado = null
    where id returning * into q;
  fora := q.falhas >= 3 and q.primeira_falha <= now() - interval '90 seconds';
  -- Com uma reserva manual valendo, nada muda; se ela VENCER nesta queda, a automática entra no lugar. Se o time a DESLIGOU
  -- (encerrada_em é a hora em que ela deixou de valer por uma mudança, e não por vencer) depois da primeira falha que ainda
  -- não foi acertada com o Hub, fica desligada: também na queda seguinte, se entre as duas ele só recusou.
  if fora and not q.armou and not reserva_ligada()
     and not exists (select 1 from hub_reserva where not ligado and motivo = 'manual' and encerrada_em >= q.por_acertar) then
    update hub_reserva set ligado = true, motivo = 'automatica', desde = now(), expira_em = now() + interval '12 hours' where id;
    update hub_queda set armou = true where id;
  end if;
  return jsonb_build_object('falhas', q.falhas, 'fora', fora, 'reserva_ligada', reserva_ligada());
end $$;

-- O Hub respondeu. Há uma queda a encerrar? Também se uma reserva automática ficou ligada sem queda anotada.
create function hub_login.queda_aberta() returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from hub_queda where por_acertar is not null or armou) or exists (select 1 from hub_reserva where ligado and motivo = 'automatica');
$$;

-- As próximas contas a acertar com o Hub antes de desligar a reserva. Uma volta que não termina continua na seguinte.
create function hub_login.queda_proximas() returns table (user_id uuid, hub_sub uuid)
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select e.user_id, e.hub_sub from hub_estado e, hub_queda q
    where e.hub_sub is not null and (q.acertado is null or e.user_id > q.acertado) order by e.user_id limit 50;
$$;

create function hub_login.queda_acertou(p_vez uuid, p_user uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if not vigia_continua(p_vez) then return false; end if;
  update hub_queda set acertado = p_user where id;
  return true;
end $$;

-- Todos acertados: desliga a reserva automática e zera a contagem, juntos. A que o time ligou à mão fica.
create function hub_login.queda_acabou(p_vez uuid) returns boolean
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if not vigia_continua(p_vez) then return false; end if;
  update hub_reserva set ligado = false, motivo = 'hub voltou', desde = null, expira_em = null where id and ligado and motivo = 'automatica';
  update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, por_acertar = null, armou = false, acertado = null where id;
  return true;
end $$;

-- A cada volta, apaga a senha guardada para uma virada que venceu. Uma vez por hora, tira do registro as sessões que o
-- Auth já não tem. Nulo = ainda não é hora. -1 = não pôde olhar.
create function hub_login.vigia_limpeza() returns int
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  perform apagar_viradas_vencidas();
  update hub_queda set limpeza_em = now() where id and (limpeza_em is null or limpeza_em <= now() - interval '1 hour');
  if not found then return null; end if;
  return limpar_sessoes_antigas();
end $$;

-- O que está errado neste sistema e só se vê no banco dele.
--   hub_atras  o Hub diz valer uma senha mais velha que a que este sistema já conhece, há mais de 2 minutos
create function hub_login.vigia_medir() returns table (grupo text, alvo text, quantos int)
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select 'hub_atras', null::text, count(*)::int from hub_senha where hub_atras_desde < now() - interval '2 minutes' having count(*) > 0;
$$;

-- =================================================================================================================
-- PARTE 4 · O QUE É SÓ DESTE PACOTE

-- 4.1 Os dados do sistema ---------------------------------------------------------------------------------------
-- Só pelo painel do banco. Pode repetir para corrigir, enquanto ninguém foi aberto para o Hub.
--   p_nome_vem_de: como a pessoa é conhecida aqui, para a equipe do Hub achar a conta certa.
--     'email'          o e-mail da conta
--     'email_interno'  o nick é o que vem antes do @ no e-mail interno; quem tem e-mail de verdade aparece com ele inteiro
--     'coluna'         está numa tabela de vocês: diga qual, a coluna com o id da conta e a coluna com o nome
-- Devolve só contagens. nomes_repetidos acima de zero: a equipe não consegue achar essas contas pelo nome.
create function hub_login.configurar(p_sistema text, p_dominio_do_hub text, p_nome_vem_de text, p_tabela text default null, p_coluna_conta text default null, p_coluna_nome text default null) returns jsonb
language plpgsql security definer set search_path = hub_login, pg_temp as $$
declare
  t   regclass := to_regclass(p_tabela);
  n   int;
  rep int;
  sem int;
begin
  if p_sistema is null or p_sistema !~ '^[a-z0-9][a-z0-9_-]{0,29}$' then raise exception 'NÃO CONFIGURADO: o código do sistema é o que o Hub deu, em minúsculas.'; end if;
  if p_dominio_do_hub is null or p_dominio_do_hub !~ '^[a-z0-9.-]+\.[a-z0-9-]+$' then raise exception 'NÃO CONFIGURADO: o domínio interno do Hub vai sem "@" e em minúsculas.'; end if;
  if exists (select 1 from hub_convivencia where estado <> 'fora') then raise exception 'NÃO CONFIGURADO: já há gente aberta para o Hub. Fale com a equipe do Hub antes de mudar isto.'; end if;
  if p_nome_vem_de = 'coluna' then
    if t is null then raise exception 'NÃO CONFIGURADO: a tabela não existe. Escreva com o esquema, como em public.membros.'; end if;
    if not exists (select 1 from pg_attribute where attrelid = t and attname = p_coluna_conta and atttypid = 'uuid'::regtype and not attisdropped) then
      raise exception 'NÃO CONFIGURADO: a coluna da conta não existe, ou não é uuid.';
    end if;
    if not exists (select 1 from pg_attribute where attrelid = t and attname = p_coluna_nome and not attisdropped) then raise exception 'NÃO CONFIGURADO: a coluna do nome não existe.'; end if;
  elsif p_nome_vem_de is null or p_nome_vem_de not in ('email', 'email_interno') then
    raise exception 'NÃO CONFIGURADO: o nome vem de email, email_interno ou coluna.';
  end if;
  insert into hub_config (sistema, dominio_do_hub, contas_no_dominio, nome_vem_de, tabela, coluna_conta, coluna_nome)
    values (p_sistema, p_dominio_do_hub, exists (select 1 from auth.users where split_part(lower(email), '@', 2) = p_dominio_do_hub), p_nome_vem_de,
            case when p_nome_vem_de = 'coluna' then (select format('%I.%I', n.nspname, c.relname) from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.oid = t) end,
            case when p_nome_vem_de = 'coluna' then p_coluna_conta end, case when p_nome_vem_de = 'coluna' then p_coluna_nome end)
    on conflict (id) do update set sistema = excluded.sistema, dominio_do_hub = excluded.dominio_do_hub, contas_no_dominio = excluded.contas_no_dominio, nome_vem_de = excluded.nome_vem_de,
      tabela = excluded.tabela, coluna_conta = excluded.coluna_conta, coluna_nome = excluded.coluna_nome, mudou_em = now();
  select count(*), count(*) filter (where vezes > 1), count(*) filter (where nome is null) into n, rep, sem
    from (select x.nome, count(*) over (partition by lower(x.nome)) * (x.nome is not null)::int as vezes from auth.users u, lateral (select nome_da_conta(u.id) as nome) x) y;
  return jsonb_build_object('contas', n, 'nomes_repetidos', rep, 'sem_nome', sem, 'contas_no_dominio_do_hub', (select contas_no_dominio from hub_config));
end $$;

-- Como a conta é conhecida aqui. Nulo = não tem nome, ou o sistema não foi configurado.
create function hub_login.nome_da_conta(p_user uuid) returns text
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
declare
  c hub_config%rowtype;
  v text;
begin
  select * into c from hub_config;
  if c.nome_vem_de = 'coluna' then
    execute format('select %I::text from %s where %I = $1 limit 1', c.coluna_nome, c.tabela, c.coluna_conta) into v using p_user;
  elsif c.nome_vem_de is not null then
    select case when c.nome_vem_de = 'email_interno' and split_part(lower(u.email), '@', 2) = c.dominio_do_hub then split_part(u.email, '@', 1) else u.email end into v from auth.users u where u.id = p_user;
  end if;
  return nullif(v, '');
end $$;

-- A conta de um nome INTEIRO, sem diferenciar maiúsculas. Parecido não acha nada, e nome que serve a duas contas também não.
--   {conta, nome} | {repetido: true} | {}
create function hub_login.achar_conta(p_nome text) returns jsonb
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
declare
  c hub_config%rowtype;
  a uuid[];
begin
  select * into c from hub_config;
  if c.nome_vem_de is null or coalesce(p_nome, '') = '' then return '{}'; end if;
  if c.nome_vem_de = 'coluna' then
    execute format('select array_agg(distinct %I) from %s where lower(%I::text) = lower($1)', c.coluna_conta, c.tabela, c.coluna_nome) into a using p_nome;
  else
    select array_agg(u.id) into a from auth.users u where lower(u.email) = lower(p_nome) or (c.nome_vem_de = 'email_interno' and lower(u.email) = lower(p_nome || '@' || c.dominio_do_hub));
  end if;
  if coalesce(cardinality(a), 0) = 0 then return '{}'; end if;
  if cardinality(a) > 1 then return '{"repetido": true}'; end if;
  return jsonb_build_object('conta', a[1], 'nome', nome_da_conta(a[1]));
end $$;

-- Checagem de colisão pedida pelo Hub.
-- Sem p_exceto (pessoa nova): existe conta com esse nome OU com esse endereço?
-- Com p_exceto (o time confirma uma conta que já existe): OUTRA conta tem esse endereço? É por endereço que o Auth liga quem
-- entra pelo Hub; nome igual em outra conta, sozinho, não liga ninguém.
create function hub_login.existe_conta(p_nick text, p_email text, p_exceto uuid default null) returns boolean
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select exists (select 1 from auth.users where lower(email) = lower(p_email) and id is distinct from p_exceto)
      or (p_exceto is null and achar_conta(p_nick) <> '{}');
$$;

-- 4.1b A pool e o nick que vêm do Hub ----------------------------------------------------------------------------
-- De 20270101000001_pool_e_nick.sql, da prova. Parado até alguém rodar usar_cadastro: sem isso o sistema responde ao Hub "não uso",
-- e o login funciona igual. Quem grava é uma função DE VOCÊS, porque as tabelas são de vocês: o modelo está no LEIA, "Pool e nick".

-- Qual função deste sistema grava o nick e a pool. Sem linha = o sistema não usa isto, e nada muda nele.
create table hub_login.hub_cadastro_config (
  id       boolean primary key default true check (id),
  funcao   text not null,
  usa_pool boolean not null
);

-- O que o Hub mandou para cada conta, e o que aconteceu. Sem linha = o Hub nunca mandou nada nela.
create table hub_login.hub_cadastro (
  user_id         uuid primary key references auth.users (id) on delete cascade,
  hub_sub         uuid,
  versao          bigint,                          -- o último número aplicado, ou aquele até onde o que o Hub disse já não vale
  situacao        text,
  nick_do_hub     boolean not null default false,  -- quem manda no nick desta conta, agora, é o Hub: trave o campo aqui
  pool_do_hub     boolean not null default false,
  saida_por_dizer boolean not null default false,  -- saiu do grupo, e o Hub ainda não sabe
  em              timestamptz not null default now()
);
alter table hub_login.hub_cadastro_config enable row level security;
alter table hub_login.hub_cadastro        enable row level security;

-- Só no painel do banco. A função recebe (conta, muda o nick?, nick, muda a pool?, pool, por dono?) e devolve texto. Nulo = desliga.
create function hub_login.usar_cadastro(p_funcao text, p_usa_pool boolean default true) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.aplicar_cadastro(p_user uuid, p_sub uuid, p_cadastro jsonb) returns text
language plpgsql security definer set search_path = hub_login, pg_temp as $$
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
create function hub_login.cadastro_ao_sair() returns trigger
language plpgsql security definer set search_path = hub_login, pg_temp as $$
begin
  if old.estado = 'virou' and new.estado <> 'virou' then
    insert into hub_cadastro (user_id, hub_sub, saida_por_dizer) select e.user_id, e.hub_sub, true from hub_estado e where e.user_id = new.user_id and e.hub_sub is not null
      on conflict (user_id) do update set hub_sub = excluded.hub_sub, situacao = null, nick_do_hub = false, pool_do_hub = false, saida_por_dizer = true, em = now();
  end if;
  return null;
end $$;
create trigger cadastro_ao_sair after update of estado on hub_login.hub_convivencia for each row execute function hub_login.cadastro_ao_sair();

-- As saídas que o Hub ainda não sabe. Com p_sub, só a dela.
create function hub_login.saidas_por_dizer(p_sub uuid default null) returns setof uuid
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select hub_sub from hub_cadastro where saida_por_dizer and hub_sub is not null and (p_sub is null or hub_sub = p_sub) order by em limit 50;
$$;
-- O Hub soube. p_versao: o que ele devolveu. O que ele tenha dito até esse número já não vale.
create function hub_login.saida_dita(p_sub uuid, p_versao bigint) returns void
language sql security definer set search_path = hub_login, pg_temp as $$
  update hub_cadastro set saida_por_dizer = false, versao = p_versao, em = now() where hub_sub = p_sub and saida_por_dizer;
$$;

-- Para o servidor do sistema: quem manda no nick e na pool desta conta. É o que trava os campos na tela do time, e o que o Hub
-- pergunta antes de copiar ou trocar algo.
create function hub_login.cadastro_da_conta(p_user uuid) returns jsonb
language sql stable security definer set search_path = hub_login, pg_temp as $$
  select jsonb_build_object(
    'virou', situacao_da_conta(p_user) = 'virou' and not coalesce(h.saida_por_dizer, false),
    'usa', c.funcao is not null, 'usa_pool', coalesce(c.usa_pool, false),
    'nick_do_hub', coalesce(h.nick_do_hub, false), 'pool_do_hub', coalesce(h.pool_do_hub, false), 'situacao', h.situacao)
  from (select 1) x left join hub_cadastro_config c on true left join hub_cadastro h on h.user_id = p_user;
$$;

-- 4.2 O ensaio a seco -------------------------------------------------------------------------------------------
-- Chama o gancho DE VERDADE para cada conta e cada jeito de entrar que ela tem hoje, e para cada sessão aberta, sem abrir
-- sessão nem gravar nada. Confere também se a pessoa continuaria lendo depois da trava. Só contagens.
--   negadas    o Auth recusaria a entrada
--   mudariam   entraria, mas com um token diferente do de hoje
-- Só olha quem está no login de sempre: com o grupo vazio, todo mundo. Uma linha com número diferente de zero = NÃO LIGUE.
-- Rode numa transação de leitura:  begin read only; select * from hub_login.ensaio_a_seco(); rollback;
create function hub_login.ensaio_a_seco(p_maximo int default 20000) returns table (jeito text, ensaiadas bigint, passariam bigint, mudariam bigint, negadas bigint, veredito text)
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
declare
  r        record;
  feitos   jsonb := '{}';
  antes    text := current_setting('request.jwt.claims', true);
  decl     jsonb;
  g        jsonb;
  fim      text;
  total    bigint := 0;
  ruins    bigint := 0;
  sobraram bigint;
  semjeito bigint;
begin
  for r in
    with contas as (
      select u.id, u.email, coalesce(u.encrypted_password, '') <> '' as tem_senha, coalesce(u.phone, '') <> '' as telefone,
             exists (select 1 from auth.identities i where i.user_id = u.id and i.provider not in ('email', 'phone', 'custom:hub') and i.provider !~ '^sso:') as social,
             exists (select 1 from auth.identities i where i.user_id = u.id and i.provider ~ '^sso:') as empresa,
             exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status::text = 'verified') as celular
        from auth.users u where situacao_da_conta(u.id) in ('nao_liberado', 'liberado'))
    select c.id, c.email, m.metodo, gen_random_uuid() as sessao, jsonb_build_array(jsonb_build_object('method', m.metodo, 'timestamp', floor(extract(epoch from now())))) as amr
      from contas c cross join lateral (
        select unnest(case when c.tem_senha then array['password'] else '{}' end || case when coalesce(c.email, '') <> '' then array['magiclink', 'recovery', 'invite', 'email_change'] else '{}' end || case when coalesce(c.email, '') <> '' or c.telefone then array['otp'] else '{}' end
                      || case when c.social then array['oauth'] else '{}' end || case when c.empresa then array['sso/saml'] else '{}' end || case when c.celular then array['totp'] else '{}' end) as metodo) m
    union all
    (select c.id, c.email, 'token_refresh', s.id, coalesce((select jsonb_agg(jsonb_build_object('method', a.authentication_method, 'timestamp', floor(extract(epoch from a.updated_at)))) from auth.mfa_amr_claims a where a.session_id = s.id), '[]')
       from auth.sessions s join contas c on c.id = s.user_id order by s.created_at desc nulls last limit p_maximo)
  loop
    decl := jsonb_build_object('aud', 'authenticated', 'sub', r.id, 'role', 'authenticated', 'email', r.email, 'session_id', r.sessao, 'aal', 'aal1', 'iat', floor(extract(epoch from now())), 'amr', r.amr);
    begin
      g := gancho_token(jsonb_build_object('user_id', r.id, 'authentication_method', r.metodo, 'claims', decl));
      fim := case when g ? 'error' or g -> 'claims' is null then 'negadas' when g -> 'claims' <> decl or g - 'claims' <> '{}' then 'mudariam' else 'passariam' end;
    exception when others then fim := 'negadas';
    end;
    feitos := jsonb_set(feitos, array[r.metodo || '|' || fim], to_jsonb(coalesce((feitos ->> (r.metodo || '|' || fim))::bigint, 0) + 1));
    if r.metodo = 'token_refresh' then
      begin
        perform set_config('request.jwt.claims', decl::text, true);
        fim := case when acesso_valido() then 'passariam' else 'negadas' end;
      exception when others then fim := 'negadas';
      end;
      feitos := jsonb_set(feitos, array['leitura com a trava|' || fim], to_jsonb(coalesce((feitos ->> ('leitura com a trava|' || fim))::bigint, 0) + 1));
    end if;
  end loop;
  perform set_config('request.jwt.claims', coalesce(antes, ''), true);

  for r in select split_part(k, '|', 1) as j, sum(v::bigint) as n, coalesce(sum(v::bigint) filter (where k like '%|passariam'), 0) as p, coalesce(sum(v::bigint) filter (where k like '%|mudariam'), 0) as m, coalesce(sum(v::bigint) filter (where k like '%|negadas'), 0) as x
             from jsonb_each_text(feitos) e (k, v) group by 1 order by 1 loop
    total := total + r.n; ruins := ruins + r.m + r.x;
    return query select r.j, r.n::bigint, r.p::bigint, r.m::bigint, r.x::bigint, case when r.m + r.x = 0 then 'igual a hoje' else 'NÃO LIGUE' end;
  end loop;
  select greatest(count(*) - p_maximo, 0) into sobraram from auth.sessions s where situacao_da_conta(s.user_id) in ('nao_liberado', 'liberado');
  -- Conta que não tem por onde entrar, pelo que o banco mostra: nem senha, e-mail, telefone, entrada social ou sessão.
  select count(*) into semjeito from auth.users u where situacao_da_conta(u.id) in ('nao_liberado', 'liberado')
    and coalesce(u.encrypted_password, '') = '' and coalesce(u.email, '') = '' and coalesce(u.phone, '') = ''
    and not exists (select 1 from auth.identities i where i.user_id = u.id and i.provider not in ('email', 'phone', 'custom:hub'))
    and not exists (select 1 from auth.mfa_factors f where f.user_id = u.id and f.status::text = 'verified') and not exists (select 1 from auth.sessions s where s.user_id = u.id);
  if semjeito > 0 then
    return query select 'contas sem ensaio'::text, semjeito, null::bigint, null::bigint, null::bigint, 'não sei por onde entram'::text;
  end if;
  return query select 'TOTAL'::text, total, total - ruins, null::bigint, null::bigint,
    case when ruins > 0 then 'NÃO LIGUE o gancho. Mande esta tabela para a equipe do Hub.'
         when total = 0 and exists (select 1 from auth.users) then 'NÃO LIGUE: há contas e nenhuma foi ensaiada.'
         when not has_schema_privilege('supabase_auth_admin', 'hub_login', 'usage') or not has_function_privilege('supabase_auth_admin', 'hub_login.gancho_token(jsonb)', 'execute') then 'NÃO LIGUE: o Auth não tem permissão de chamar o gancho.'
         when not exists (select 1 from hub_config) then 'AINDA NÃO: falta rodar hub_login.configurar'
         when sobraram > 0 or semjeito > 0 then 'CONFIRA antes de ligar. Ficaram sem ensaio: '
           || concat_ws(' e ', case when semjeito > 0 then semjeito || ' conta(s) sem jeito de entrar conhecido' end, case when sobraram > 0 then sobraram || ' sessão(ões) antigas (aumente p_maximo)' end)
         else 'pode ligar' end;
end $$;

-- 4.3 A trava, tabela por tabela --------------------------------------------------------------------------------
-- Só pelo painel, uma de cada vez. Quem não foi aberto para o Hub não sente. Não liga a RLS: numa tabela sem regras, ligá-la
-- cortaria todo mundo. Se a tabela estiver ocupada, desiste em 3 segundos: rode de novo.
--   'posta' | 'ja_tinha' | 'sem_rls' (nada mudou: escreva as regras e ligue a RLS antes) | 'nao_e_tabela' (nada mudou)
create function hub_login.por_trava(p_tabela text) returns text
language plpgsql set search_path = pg_catalog, pg_temp set lock_timeout = '3s' as $$
declare
  t pg_class%rowtype;
begin
  select * into t from pg_class where oid = to_regclass(p_tabela);
  if t.oid is null or t.relkind not in ('r', 'p') or t.relnamespace in ('auth'::regnamespace, 'hub_login'::regnamespace) then return 'nao_e_tabela'; end if;
  if not t.relrowsecurity then return 'sem_rls'; end if;
  if exists (select 1 from pg_policy where polrelid = t.oid and polname = 'hub_login_trava') then return 'ja_tinha'; end if;
  execute format('create policy hub_login_trava on %s as restrictive for all to authenticated using ((select hub_login.acesso_valido()))', t.oid::regclass);
  return 'posta';
end $$;

create function hub_login.tirar_trava(p_tabela text) returns text
language plpgsql set search_path = pg_catalog, pg_temp set lock_timeout = '3s' as $$
begin
  if not exists (select 1 from pg_policy where polrelid = to_regclass(p_tabela) and polname = 'hub_login_trava') then return 'nao_tinha'; end if;
  execute format('drop policy hub_login_trava on %s', to_regclass(p_tabela));
  return 'tirada';
end $$;

-- Toda tabela que a API entrega a alguém, e se tem a trava. Cada 'sem_trava' e 'sem_rls' precisa de um motivo escrito.
create function hub_login.travas() returns table (tabela text, situacao text)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select format('%I.%I', n.nspname, c.relname), case when not c.relrowsecurity then 'sem_rls' when exists (select 1 from pg_policy p where p.polrelid = c.oid and p.polname = 'hub_login_trava') then 'com_trava' else 'sem_trava' end
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and n.nspname !~ '^pg_' and n.nspname not in ('information_schema', 'auth', 'hub_login', 'realtime', 'vault', 'extensions', 'net', 'cron', 'supabase_functions', 'supabase_migrations', 'graphql', 'graphql_public')
      and (has_schema_privilege('authenticated', n.oid, 'usage') or has_schema_privilege('anon', n.oid, 'usage')) and (has_any_column_privilege('authenticated', c.oid, 'select,insert,update') or has_table_privilege('authenticated', c.oid, 'delete')
        or has_any_column_privilege('anon', c.oid, 'select,insert,update') or has_table_privilege('anon', c.oid, 'delete'))
      and not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
    order by 2 desc, 1;
$$;

-- 4.4 Em que pé está --------------------------------------------------------------------------------------------
-- Para conferir a qualquer hora. Só lê, e só contagens.
create function hub_login.conferir_instalacao() returns table (item text, situacao text)
language plpgsql stable security definer set search_path = hub_login, pg_temp as $$
declare
  provedor text := 'não consegui ver: confira no painel';
begin
  begin
    execute 'select case when count(*) > 0 then ''cadastrado'' else ''não cadastrado'' end from auth.custom_oauth_providers where identifier = ''custom:hub''' into provedor;
  exception when others then null;
  end;
  return query values
    ('proteções nas tabelas do Auth', situacao_das_protecoes()),
    ('dados do sistema', case when exists (select 1 from hub_config) then 'configurado' else 'FALTA: rode hub_login.configurar' end),
    ('gancho do token', case when has_schema_privilege('supabase_auth_admin', 'hub_login', 'usage') and has_function_privilege('supabase_auth_admin', 'hub_login.gancho_token(jsonb)', 'execute') then 'o Auth pode chamar; se está ligado, só o painel diz' else 'O AUTH NÃO PODE CHAMAR: não ligue' end),
    ('pessoas no grupo', (select format('%s aberta(s), %s já virou(aram)', count(*) filter (where estado = 'liberado'), count(*) filter (where estado = 'virou')) from hub_convivencia)),
    ('trava', (select format('%s tabela(s) com, %s sem', count(*) filter (where t.situacao = 'com_trava'), count(*) filter (where t.situacao <> 'com_trava')) from travas() t)),
    ('Hub como forma de entrar', provedor),
    ('vigia', coalesce('último sinal há ' || vigia_idade_s() || ' s', 'nunca deu sinal')),
    ('pool e nick vindos do Hub', coalesce((select 'ligado, por ' || k.funcao || case when k.usa_pool then '' else ' (só o nick)' end from hub_cadastro_config k), 'desligado'));
end $$;

-- =================================================================================================================
-- PARTE 5 · LIGAR OS GATILHOS, TESTAR, E QUEM EXECUTA O QUÊ (de 20261224000001_sistema.sql, 7c)

do $$
begin
  create trigger hub_vigiar_identidades before insert or update or delete on auth.identities
    for each row execute function hub_login.vigiar_identidades();
  create trigger hub_identidade_mudou after update or delete on auth.identities
    for each row execute function hub_login.identidade_mudou();
  create trigger hub_guardar_credencial before update on auth.users
    for each row execute function hub_login.guardar_credencial();
exception when others then
  raise exception 'INSTALAÇÃO PARADA: não consegui criar os gatilhos de proteção em auth.identities e auth.users (%). Se foi tempo esgotado, o banco estava ocupado: tente em outra hora.', sqlerrm;
end $$;

-- O teste: tenta gravar uma identidade do Hub numa conta que não existe e exige a recusa DO GATILHO, pela mensagem. O controle
-- grava o mesmo, de outro provedor: tem de passar pelo gatilho e parar só na falta da conta. Cada tentativa é desfeita.
-- O gatilho de auth.users é conferido só pelo catálogo: testá-lo mexeria numa conta de verdade. Quem o prova é a conta de teste.
do $$
declare
  ninguem  uuid := gen_random_uuid();
  errada   text := 'foi aceita';
  controle text := 'foi aceita';
begin
  begin
    insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
      values (gen_random_uuid()::text, ninguem, 'custom:hub', '{}'::jsonb, now(), now());
    raise exception 'foi aceita';
  exception when others then errada := sqlerrm;
  end;
  begin
    insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
      values (gen_random_uuid()::text, ninguem, 'prova-da-instalacao', '{}'::jsonb, now(), now());
    raise exception 'foi aceita';
  exception
    when foreign_key_violation then controle := 'ok';
    when others then controle := sqlerrm;
  end;
  if errada not like '%não prevista para esta conta%' or controle <> 'ok' then
    raise exception 'INSTALAÇÃO PARADA: o gatilho em auth.identities foi criado, mas o teste não passou. Identidade errada: "%". Controle: "%".', errada, controle;
  end if;
  if hub_login.assinatura_das_protecoes() is null then
    raise exception 'INSTALAÇÃO PARADA: os gatilhos de proteção não aparecem ligados no catálogo do banco.';
  end if;
  insert into hub_login.hub_protecao (assinatura, valendo_desde) values (hub_login.assinatura_das_protecoes(), '-infinity');
end $$;

-- Tudo fechado, e aberto um por um. Só neste esquema: nada de vocês muda.
revoke all on all tables in schema hub_login from public, anon, authenticated, service_role;
revoke all on all sequences in schema hub_login from public, anon, authenticated, service_role;
revoke execute on all functions in schema hub_login from public, anon, authenticated, service_role;
grant usage on schema hub_login to anon, authenticated, service_role, supabase_auth_admin;

-- O Auth. gancho_token não dá erro para quem não está no grupo nem se uma peça nossa sumir.
grant execute on function hub_login.gancho_token(jsonb), hub_login.nega(text), hub_login.vigiar_identidades(), hub_login.identidade_mudou(), hub_login.guardar_credencial() to supabase_auth_admin;
-- Quem está logado: a trava, a própria linha do estado, e se é do time.
grant execute on function hub_login.acesso_valido(), hub_login.reserva_ligada(), hub_login.eh_do_time() to authenticated;
grant select on hub_login.hub_estado to authenticated;
-- O servidor do sistema: as funções, a leitura do estado e o liga e desliga da reserva.
grant select on hub_login.hub_estado, hub_login.hub_reserva to service_role;
grant update on hub_login.hub_reserva to service_role;
grant execute on function hub_login.encerrar_sessoes(uuid), hub_login.remover_identidade_hub(uuid, text), hub_login.identidades_hub(uuid),
  hub_login.existe_conta(text, text, uuid), hub_login.retirar_local(uuid), hub_login.limpar_identidades_estranhas(),
  hub_login.limpar_sessoes_antigas(int), hub_login.trocar_senha_pelo_time(uuid, text), hub_login.liberar_retirada_local(uuid),
  hub_login.limpar_hub_sub(uuid), hub_login.gravar_estado_do_hub(uuid, uuid, boolean, text, text, text, boolean, bigint),
  hub_login.situacao_da_conta(uuid), hub_login.conferir_bloqueios(), hub_login.liberar_para_o_hub(uuid), hub_login.registrar_conta_do_hub(uuid),
  hub_login.concluir_virada(uuid, uuid, uuid, bigint), hub_login.tirar_do_grupo(uuid, text), hub_login.pessoas_no_grupo(),
  hub_login.pessoas_a_conferir(), hub_login.conferir_desligamento(interval), hub_login.conta_da_pessoa(uuid), hub_login.definir_senha(uuid, text),
  hub_login.receber_senha_do_hub(uuid, text, bigint), hub_login.senha_anunciada(uuid, uuid, bigint, uuid), hub_login.tirar_entrada_social(uuid, text),
  hub_login.marcar_perguntada(uuid), hub_login.senha_de_sempre(uuid), hub_login.quem_e_do_time(), hub_login.autorizar_aparelho(uuid, uuid, uuid),
  hub_login.tirar_aparelho(uuid, uuid), hub_login.anotar_do_time(uuid, text, uuid, jsonb), hub_login.concluir_anotacao(bigint, text),
  hub_login.ler_auditoria(int), hub_login.vigia_comecar(uuid), hub_login.vigia_continua(uuid), hub_login.vigia_terminar(uuid),
  hub_login.vigia_idade_s(), hub_login.vigia_problemas(text, jsonb, jsonb), hub_login.vigia_avisou(text, jsonb, boolean), hub_login.reserva_ligada(),
  hub_login.hub_respondeu(uuid), hub_login.queda_falhou(uuid), hub_login.queda_aberta(), hub_login.queda_proximas(),
  hub_login.queda_acertou(uuid, uuid), hub_login.queda_acabou(uuid), hub_login.vigia_limpeza(), hub_login.vigia_medir(),
  hub_login.nome_da_conta(uuid), hub_login.achar_conta(text), hub_login.aplicar_cadastro(uuid, uuid, jsonb), hub_login.saidas_por_dizer(uuid),
  hub_login.saida_dita(uuid, bigint), hub_login.cadastro_da_conta(uuid) to service_role;
-- O vigia de fora, com a chave dele.
grant execute on function hub_login.vigia_sinal(text), hub_login.vigia_de_fora(text, jsonb, jsonb), hub_login.vigia_de_fora_avisou(text, jsonb, boolean),
  hub_login.vigia_de_fora_dia(text, boolean), hub_login.vigia_de_fora_esquecer(text, jsonb) to anon, authenticated, service_role;
-- Só o painel do banco: configurar, usar_cadastro, ensaio_a_seco, por_trava, tirar_trava, travas, conferir_instalacao, autorizar_time_pelo_painel e vigia_nova_chave.

commit;

select * from hub_login.conferir_instalacao();
