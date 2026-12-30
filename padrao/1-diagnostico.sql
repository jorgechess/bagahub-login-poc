-- DIAGNÓSTICO de um sistema que já tem jogadores, antes de ligar o Hub. Passo 1 de padrao/LEIA.md.
--
-- Só lê. Roda dentro de uma transação "read only": o próprio banco recusa qualquer gravação. Não cria nada.
-- Não mostra nome, nick, e-mail, telefone, senha, token nem linha de dado: só nomes de tabelas, funções, gatilhos e regras, e contagens.
--
-- COMO RODAR: painel do Supabase DESTE sistema, SQL Editor, cole o arquivo inteiro e rode. Sai uma tabela. Mande a tabela
-- inteira para a equipe do Hub. Leia antes de mandar: se um nome de tabela não pode sair daí, cubra.
--
--   pronto      nada a fazer
--   falta       dá para ligar, mas antes é preciso fazer (ou conferir) o que está escrito
--   nao_serve   não instale: fale com a equipe do Hub
--   pergunta    o banco não enxerga; responda à mão
--
-- O QUE ELE NÃO GARANTE está na última linha da tabela e no LEIA.

begin transaction read only;
set local statement_timeout = '60s';
set local lock_timeout = '2s';

do $diagnostico$
declare
  c      record;
  r      record;
  saida  jsonb := '[]';
  sit    text;
  medida text;
  fazer  text;
  tem_auth boolean := to_regclass('auth.users') is not null and to_regclass('auth.identities') is not null and to_regclass('auth.sessions') is not null;
  -- Os esquemas em que um usuário logado consegue mexer, fora os do próprio Supabase.
  esquemas constant text := $e$(select n.oid, n.nspname from pg_namespace n where n.nspname !~ '^pg_' and n.nspname not in
    ('information_schema','auth','storage','realtime','vault','extensions','graphql','graphql_public','net','cron','supabase_functions','supabase_migrations','pgbouncer','hub_login')
    and (has_schema_privilege('authenticated', n.oid, 'usage') or has_schema_privilege('anon', n.oid, 'usage')))$e$;
  -- As tabelas deles que a API de dados entrega a alguém.
  tabelas constant text := $t$(select k.oid, format('%I.%I', e.nspname, k.relname) as nome, k.relkind, k.relrowsecurity, k.reloptions,
      -- Permissão na tabela ou só em algumas colunas; de ler ou só de gravar.
      has_any_column_privilege('anon', k.oid, 'select,insert,update') or has_table_privilege('anon', k.oid, 'delete') as anon_usa,
      has_any_column_privilege('authenticated', k.oid, 'select,insert,update') or has_table_privilege('authenticated', k.oid, 'delete') as logado_usa
    from pg_class k join {esquemas} e on e.oid = k.relnamespace
    where not exists (select 1 from pg_depend d where d.classid = 'pg_class'::regclass and d.objid = k.oid and d.deptype = 'e'))$t$;
begin
  if current_setting('transaction_read_only') <> 'on' then
    raise exception 'PARADO: rode o arquivo inteiro, desde o "begin". Fora da transação de leitura ele não roda.';
  end if;

  for c in select * from (values

    -- ------------------------------------------------------------------------------------------- o banco e o Auth
    (1, 'banco', 'versao_do_postgres', null, $q$
      select case when v >= 150000 then 'pronto' else 'nao_serve' end, 'Postgres ' || (v / 10000),
             'Atualize o Postgres para a versão 15 ou mais nova.' from (select current_setting('server_version_num')::int v) x $q$),
    (2, 'banco', 'login_do_supabase', null, $q$
      select case when to_regclass('auth.users') is not null and to_regclass('auth.identities') is not null and to_regclass('auth.sessions') is not null then 'pronto' else 'nao_serve' end,
             case when to_regclass('auth.users') is null then 'não achei as tabelas do Supabase Auth' else 'as tabelas do Supabase Auth existem' end,
             'O login deste sistema não é o do Supabase Auth. O pacote não serve: a ligação teria de ser desenhada de outro jeito.' $q$),
    (3, 'banco', 'versao_do_auth', 'auth.schema_migrations', $q$
      select case when to_regclass('auth.custom_oauth_providers') is not null then 'pronto' else 'nao_serve' end,
             'última mudança do Auth: ' || coalesce((select max(version)::text from auth.schema_migrations), 'nenhuma'),
             'Este Auth ainda não aceita um provedor próprio. Peça a atualização do projeto no painel e rode de novo.' $q$),
    (4, 'banco', 'colunas_do_auth', 'auth.users', $q$
      select case when count(*) = 0 then 'pronto' else 'nao_serve' end, case when count(*) = 0 then 'todas as que o pacote usa existem' else 'faltam: ' || string_agg(t || '.' || col, ', ') end,
             'O Auth deste projeto é diferente do que o pacote conhece. Mande esta linha para a equipe do Hub.'
        from (values ('users','email'),('users','encrypted_password'),('users','email_change'),('users','phone_change'),('users','phone'),('users','email_confirmed_at'),('users','last_sign_in_at'),
                     ('users','banned_until'),('users','raw_app_meta_data'),('identities','provider'),('identities','provider_id'),('identities','user_id'),('sessions','created_at'),
                     ('sessions','aal'),('sessions','factor_id'),('flow_state','user_id'),('one_time_tokens','user_id'),('mfa_factors','status'),('mfa_amr_claims','session_id')) p (t, col)
        where not exists (select 1 from information_schema.columns i where i.table_schema = 'auth' and i.table_name = p.t and i.column_name = p.col) $q$),
    (5, 'banco', 'papeis', null, $q$
      select case when count(*) = 0 then 'pronto' else 'nao_serve' end, case when count(*) = 0 then 'os quatro do Supabase existem' else 'faltam: ' || string_agg(p, ', ') end,
             'Falta um papel que todo projeto Supabase tem. Mande esta linha para a equipe do Hub.'
        from unnest(array['anon','authenticated','service_role','supabase_auth_admin']) p where not exists (select 1 from pg_roles where rolname = p) $q$),
    (6, 'banco', 'nomes_que_colidem', null, $q$
      select case when count(*) = 0 then 'pronto' else 'nao_serve' end, case when count(*) = 0 then 'nenhum' else string_agg(x, ', ' order by x) end,
             'Já existe algo com um nome que o pacote usa (ou o pacote já está instalado). Não instale por cima: mande esta linha para a equipe do Hub.'
        from (select 'o esquema hub_login' as x from pg_namespace where nspname = 'hub_login'
              union all select format('o gatilho %I em %s', tgname, tgrelid::regclass) from pg_trigger where tgname in ('hub_vigiar_identidades','hub_identidade_mudou','hub_guardar_credencial')
              union all select format('a regra hub_login_trava em %s', polrelid::regclass) from pg_policy where polname = 'hub_login_trava'
              union all select 'a prova de conceito, no esquema public' where to_regclass('public.hub_estado') is not null) n $q$),
    (7, 'banco', 'provedor_do_hub_livre', 'auth.identities', $q$
      select case when n = 0 then 'pronto' else 'nao_serve' end, n || ' ligação(ões) com o nome custom:hub',
             'Já há conta ligada a um provedor chamado custom:hub. Descadastre-o, e fale com a equipe do Hub antes de instalar.'
        from (select count(*) n from auth.identities where provider = 'custom:hub') x $q$),
    (8, 'banco', 'provedor_do_hub_nao_cadastrado', 'auth.custom_oauth_providers', $q$
      select case when n = 0 then 'pronto' else 'nao_serve' end, n || ' cadastro(s)', 'O Hub só pode ser cadastrado DEPOIS de o pacote entrar. Descadastre custom:hub no Auth.'
        from (select count(*) n from auth.custom_oauth_providers where identifier = 'custom:hub') x $q$),

    -- -------------------------------------------------------------------------------------- quem instala consegue?
    (10, 'instalar', 'gatilhos_no_auth', 'auth.users', $q$
      select case when u and i then 'pronto' else 'nao_serve' end, format('papel %s: em auth.users %s; em auth.identities %s', current_user, case when u then 'pode' else 'NÃO pode' end, case when i then 'pode' else 'NÃO pode' end),
             'Rode pelo SQL Editor do painel (papel postgres). Se já foi por lá, este projeto não aceita o pacote.'
        from (select has_table_privilege('auth.users', 'trigger') u, has_table_privilege('auth.identities', 'trigger') i) x $q$),
    (11, 'instalar', 'permissoes_no_auth', 'auth.users', $q$
      select case when count(*) = 0 then 'pronto' else 'nao_serve' end, case when count(*) = 0 then 'todas' else 'faltam: ' || string_agg(t || ' (' || p || ')', ', ') end,
             'O papel que instala não consegue ler ou mudar o que o pacote precisa. Rode pelo SQL Editor do painel; se continuar, fale com a equipe do Hub.'
        from (values ('auth.users','select'),('auth.users','update'),('auth.users','references'),('auth.identities','select'),('auth.identities','delete'),('auth.sessions','select'),
                     ('auth.sessions','delete'),('auth.flow_state','delete'),('auth.one_time_tokens','delete'),('auth.mfa_factors','select'),('auth.mfa_amr_claims','select')) x (t, p)
        where not coalesce(has_table_privilege(to_regclass(t)::oid, p), false) $q$),
    (12, 'instalar', 'ver_todas_as_linhas', 'auth.users', $q$
      select case when row_security_active('auth.users') or row_security_active('auth.sessions') or row_security_active('auth.identities') then 'nao_serve' else 'pronto' end,
             case when row_security_active('auth.users') then 'este papel não vê todas as contas' else 'este papel vê todas' end, 'Rode pelo SQL Editor do painel. As contagens abaixo podem estar erradas.' $q$),
    (13, 'instalar', 'criar_esquema', null, $q$
      select case when has_database_privilege(current_database(), 'create') then 'pronto' else 'nao_serve' end, null, 'Este papel não pode criar um esquema neste banco. Rode pelo SQL Editor do painel.' $q$),

    -- ----------------------------------------------------------------------------------------------------- as contas
    (20, 'contas', 'quantas', 'auth.users', $q$ select 'pronto', count(*) || ' conta(s)', null from auth.users $q$),
    (21, 'contas', 'como_entram', 'auth.identities', $q$
      select 'pronto', coalesce(string_agg(provider || ': ' || n, ', ' order by n desc, provider), 'nenhuma identidade'), null from (select provider, count(distinct user_id) n from auth.identities group by 1) x $q$),
    (22, 'contas', 'entrada_social_propria', 'auth.identities', $q$
      select case when n = 0 then 'pronto' else 'falta' end, n || ' conta(s)',
             'Elas seguem como hoje, mas não podem ser abertas para o Hub enquanto a ligação social estiver na conta. Deixe-as por último.'
        from (select count(distinct user_id) n from auth.identities where provider not in ('email','phone','custom:hub')) x $q$),
    (23, 'contas', 'sem_senha', 'auth.users', $q$
      select 'pronto', count(*) filter (where coalesce(encrypted_password, '') = '') || ' de ' || count(*), null from auth.users $q$),
    (24, 'contas', 'formato_das_senhas', 'auth.users', $q$
      select case when coalesce(sum(n) filter (where f <> 'bcrypt'), 0) = 0 then 'pronto' when bool_or(f = 'desconhecido') then 'nao_serve' else 'falta' end,
             coalesce(string_agg(f || ': ' || n, ', ' order by f), 'nenhuma senha'),
             'O Hub só leva senha em bcrypt. "desconhecido" pode ser senha cifrada pelo Auth: fale com a equipe do Hub antes. As outras pessoas criam a senha no Hub do zero.'
        from (select case when encrypted_password ~ '^[$]2[aby][$]' then 'bcrypt' when encrypted_password ~ '^[$]argon2' then 'argon2' when encrypted_password ~ '^[$]fbscrypt' then 'firebase' else 'desconhecido' end f, count(*) n
                from auth.users where coalesce(encrypted_password, '') <> '' group by 1) x $q$),
    (25, 'contas', 'emails_repetidos', 'auth.users', $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || ' endereço(s) em mais de uma conta (maiúsculas à parte)',
             'O mesmo endereço em duas contas: decida com a pessoa qual vale antes de abrir o Hub para ela.'
        from (select 1 from auth.users where coalesce(email, '') <> '' group by lower(email) having count(*) > 1) x $q$),
    (26, 'contas', 'sem_email', 'auth.users', $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || ' conta(s)', 'Sem e-mail não há entrada de emergência com a senha. Ponha um endereço antes de abrir o Hub para elas.'
        from auth.users where coalesce(email, '') = '' $q$),
    (27, 'contas', 'nao_confirmadas', 'auth.users', $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || ' conta(s) com e-mail por confirmar', 'Confirme o endereço com a pessoa antes de abrir o Hub para ela.'
        from auth.users where coalesce(email, '') <> '' and email_confirmed_at is null $q$),
    (28, 'contas', 'endereco_interno', 'auth.users', $q$
      select 'pronto', coalesce(max(n), 0) || ' conta(s) dividem o mesmo domínio de e-mail, de ' || coalesce(sum(n), 0) || '. Quase todas = provável nick com e-mail interno', null
        from (select count(*) n from auth.users where coalesce(email, '') <> '' group by split_part(lower(email), '@', 2)) x $q$),
    (29, 'contas', 'bloqueadas_hoje', 'auth.users', $q$ select 'pronto', count(*) || ' conta(s). O pacote não mexe nesses bloqueios', null from auth.users where banned_until > now() $q$),
    (30, 'contas', 'sessoes_abertas', 'auth.sessions', $q$ select 'pronto', count(*) || ' sessão(ões), de ' || count(distinct user_id) || ' conta(s). Instalar não encerra nenhuma', null from auth.sessions $q$),
    (31, 'contas', 'codigo_no_celular', 'auth.mfa_factors', $q$
      select case when f > 0 or p > 0 then 'falta' else 'pronto' end, format('%s conta(s) com código no celular; %s regra(s) que exigem o código', f, p),
             'Quem entra pelo Hub entra sem o código DESTE sistema. Uma regra que exige aal2 deixaria essa pessoa sem ler: combine antes de abrir o Hub para ela.'
        from (select (select count(distinct user_id) from auth.mfa_factors where status::text = 'verified') f,
                     (select count(*) from pg_policies where concat(qual, with_check) ~* '\maal') p) x $q$),

    -- ------------------------------------------------------------------------------------------- ganchos e gatilhos
    (40, 'auth', 'gancho_em_uso', null, $q$
      select case when count(*) = 0 then 'pronto' else 'nao_serve' end, case when count(*) = 0 then 'nenhuma função com cara de gancho' else left(string_agg(p.oid::regprocedure::text, ', '), 600) end,
             'Parece um gancho do Auth. Confira em Authentication > Hooks. Se o gancho do token já está ligado, o nosso tomaria o lugar dele: pare e fale com a equipe do Hub. Se está desligado, pode seguir.'
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname !~ '^pg_' and n.nspname not in ('information_schema','auth','extensions','hub_login') and p.pronargs = 1 and p.proargtypes[0] in ('jsonb'::regtype, 'json'::regtype)
          and p.prorettype in ('jsonb'::regtype, 'json'::regtype, 'void'::regtype)
          and (p.proargnames[1] = 'event' or exists (select 1 from aclexplode(p.proacl) a join pg_roles g on g.oid = a.grantee where g.rolname = 'supabase_auth_admin'))
          and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e') $q$),
    (41, 'auth', 'gatilhos_existentes', 'auth.users', $q$
      select case when bool_or(tgtype::int & 24 <> 0 or tgrelid = 'auth.identities'::regclass) then 'falta' else 'pronto' end,
             coalesce(left(string_agg(format('%I em %s (%s)', tgname, tgrelid::regclass, concat_ws('/', case when tgtype::int & 4 <> 0 then 'criar' end, case when tgtype::int & 16 <> 0 then 'mudar' end, case when tgtype::int & 8 <> 0 then 'apagar' end)), ', ' order by tgname), 600), 'nenhum'),
             'Eles continuam, e rodam também quando o pacote mexe na conta de quem foi ABERTO para o Hub (senha, bloqueio, marca). Leia o que cada um faz.'
        from pg_trigger where tgrelid in ('auth.users'::regclass, 'auth.identities'::regclass) and not tgisinternal and tgname not in ('hub_vigiar_identidades','hub_identidade_mudou','hub_guardar_credencial') $q$),

    -- ------------------------------------------------------------------------------------------------------ os dados
    (50, 'dados', 'tabelas_sem_rls', null, $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || case when count(*) > 0 then ': ' || left(string_agg(nome, ', ' order by nome), 600) else ' tabela(s)' end,
             'Sem RLS, a trava não tem efeito, e a tabela já está aberta HOJE pela API. Se guarda dado de pessoa: escreva as regras dela e ligue a RLS antes. Se não guarda, anote o motivo.'
        from {tabelas} t where relkind in ('r','p') and not relrowsecurity and (anon_usa or logado_usa) $q$),
    (51, 'dados', 'tabelas_com_rls', null, $q$
      select 'pronto', count(*) || case when count(*) > 0 then ': ' || left(string_agg(nome, ', ' order by nome), 1500) else ' tabela(s)' end || '. São as candidatas à trava', null
        from {tabelas} t where relkind in ('r','p') and relrowsecurity and (anon_usa or logado_usa) $q$),
    (52, 'dados', 'regras_para_quem_nao_entrou', null, $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || case when count(*) > 0 then ': ' || left(string_agg(format('%I em %I.%I', policyname, schemaname, tablename), ', ' order by tablename, policyname), 600) else ' regra(s)' end,
             'Valem também para quem não fez login, e a trava só pega quem fez. Confira se alguma mostra dado de pessoa sem olhar quem pergunta.'
        from pg_policies p join {tabelas} t on t.nome = format('%I.%I', p.schemaname, p.tablename)
        where p.permissive = 'PERMISSIVE' and p.cmd in ('SELECT','ALL') and p.roles && array['anon','public']::name[] and t.anon_usa $q$),
    (53, 'dados', 'visoes', null, $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || case when count(*) > 0 then ': ' || left(string_agg(nome, ', ' order by nome), 600) else ' visão(ões)' end,
             'Leem com o poder de quem as criou, e passam por fora da trava. Numa visão comum, ligue security_invoker. Numa materializada, tire a permissão de anon e authenticated.'
        from {tabelas} t where (anon_usa or logado_usa) and (relkind in ('m','f') or (relkind = 'v' and coalesce(array_to_string(reloptions, ','), '') !~* 'security_invoker=(true|on|yes|1)')) $q$),
    (54, 'dados', 'funcoes_que_passam_por_fora', null, $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end,
             count(*) || case when count(*) > 0 then format(' (%s citam uma tabela com dado): ', count(*) filter (where le)) || left(string_agg(f, ', ' order by le desc, f), 900) else ' função(ões)' end,
             'São security definer e qualquer um com login (ou sem) pode chamar: leem por fora da trava. Em cada uma que mostra dado de pessoa, a primeira linha tem de conferir hub_login.acesso_valido().'
        from (select p.oid::regprocedure::text f, exists (select 1 from {tabelas} t where t.relkind in ('r','p') and coalesce(p.prosrc, '') || coalesce(pg_get_function_sqlbody(p.oid), '') ~* ('\m' || regexp_replace(split_part(t.nome, '.', 2), '\W', '.', 'g') || '\M')) le
                from pg_proc p join {esquemas} e on e.oid = p.pronamespace
                where p.prosecdef and p.prokind in ('f','p') and p.prorettype <> 'trigger'::regtype and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
                  and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')) x $q$),
    (55, 'dados', 'outros_papeis', null, $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, case when count(*) = 0 then 'só os do Supabase' else string_agg(g.rolname, ', ') end,
             'A API também entrega dado a esses papéis, e a trava só pega "authenticated". Fale com a equipe do Hub.'
        from pg_auth_members m join pg_roles g on g.oid = m.roleid join pg_roles a on a.oid = m.member
        where a.rolname = 'authenticator' and g.rolname not in ('anon','authenticated','service_role') and g.rolname !~ '^(supabase_|pg_)' $q$),
    (56, 'dados', 'tempo_real', 'pg_catalog.pg_publication_tables', $q$
      select case when count(*) = 0 then 'pronto' else 'falta' end, count(*) || ' tabela(s) mandadas em tempo real', 'Na conta de teste, confira que o tempo real continua chegando depois da trava.'
        from pg_publication_tables where pubname = 'supabase_realtime' and schemaname <> 'realtime' $q$),
    (57, 'dados', 'arquivos', 'storage.buckets', $q$
      select case when a > 0 or r > 0 then 'falta' else 'pronto' end, format('%s pasta(s) de arquivos, %s aberta(s) a todos, %s regra(s)', t, a, r),
             'Pasta aberta a todos ignora qualquer trava. Nas outras, ponha a trava também em storage.objects se houver arquivo de pessoa.'
        from (select (select count(*) from storage.buckets) t, (select count(*) from storage.buckets where public) a, (select count(*) from pg_policies where schemaname = 'storage') r) x $q$),

    -- ----------------------------------------------------------------------------------------------------- o vigia
    (60, 'vigia', 'extensoes', null, $q$
      select case when count(*) filter (where instalada is null and existe is null) > 0 then 'nao_serve' when count(*) filter (where instalada is null) > 0 then 'falta' else 'pronto' end,
             string_agg(p || ': ' || case when instalada is not null then 'ligada' when existe is not null then 'desligada' else 'não existe aqui' end, ', '),
             'O vigia usa as três. Ligue as desligadas em Database > Extensions, só na hora de ligar o vigia.'
        from (select p, (select extversion from pg_extension where extname = p) instalada, (select default_version from pg_available_extensions where name = p) existe from unnest(array['pg_cron','pg_net','supabase_vault']) p) x $q$),
    (61, 'vigia', 'tarefas_agendadas', 'cron.job', $q$
      select case when h > 0 or n > 0 then 'falta' else 'pronto' end, format('%s tarefa(s), %s que chamam um endereço de fora%s', t, n, case when h > 0 then '; já existe uma chamada hub-vigia' else '' end),
             'O banco tem uma fila só para chamadas de fora: uma demorada atrasa o vigia. Diga à equipe do Hub quanto cada uma demora.'
        from (select count(*) t, count(*) filter (where command ~* 'net\.http') n, count(*) filter (where jobname like 'hub-vigia%') h from cron.job) x $q$)

  ) as itens (n, grupo, item, exige, consulta) order by n loop
    begin
      if c.exige is not null and to_regclass(c.exige) is null then
        continue when c.grupo <> 'banco' and c.exige !~ '^auth\.';      -- não há o que olhar: sem arquivos, sem tarefas...
        continue when not tem_auth;                                   -- a linha "login_do_supabase" já disse
        sit := 'nao_serve'; medida := 'não existe ' || c.exige; fazer := 'O Auth deste projeto é diferente do que o pacote conhece. Mande esta linha para a equipe do Hub.';
      else
        execute replace(replace(c.consulta, '{tabelas}', tabelas), '{esquemas}', esquemas) into sit, medida, fazer;
      end if;
    exception when others then
      -- Só o código do erro: a mensagem poderia repetir um valor lido.
      sit := 'falta'; medida := 'não consegui ver (erro ' || sqlstate || ')'; fazer := 'Mande esta linha para a equipe do Hub: este item ficou sem conferir.';
    end;
    saida := saida || jsonb_build_object('n', c.n, 'grupo', c.grupo, 'item', c.item, 'situacao', sit, 'medida', medida, 'o_que_fazer', case when sit <> 'pronto' then fazer end);
  end loop;

  -- ------------------------------------------------------------------------------------ o que o banco não enxerga
  for r in select * from (values
    (90, 'gancho_no_painel', 'Em Authentication > Hooks, há algum gancho ligado? Qual?'),
    (91, 'opcoes_do_login', 'Em Authentication, como estão: criar conta nova, confirmar e-mail (nos dois endereços na troca), ligar contas à mão (manual linking), entrada por senha, link no e-mail e validade do token (JWT expiry)?'),
    (92, 'quem_pede_o_link', 'Quem pede o link no e-mail sem ter conta ganha uma na hora, ou é recusado?'),
    (93, 'chave_de_servico', 'Em que pontos o código usa a chave de serviço (service_role ou sb_secret)? Ali a trava não alcança: o servidor precisa conferir a pessoa antes de ler.'),
    (94, 'tokens_proprios', 'O sistema assina tokens por conta própria, ou aceita login de outro serviço além do Supabase? Se sim, diga quais tabelas esses tokens leem e NÃO ponha a trava nelas antes de falar com a equipe do Hub: token sem o id da conta do Supabase para de ler, e o ensaio não testa isso.'),
    (95, 'quem_mais_entra', 'Existe aplicativo, robô, planilha ou script que lê o banco ou entra com uma conta? Com que tipo de chave (pública ou de serviço)? Não cole a chave.'),
    (96, 'esquemas_da_api', 'Em Project Settings > Data API, quais esquemas estão expostos? (O pacote acrescenta hub_login à lista.)'),
    (97, 'troca_de_email', 'Alguma tela ou rotina muda o e-mail de uma conta (por exemplo, ao trocar o nick)?'),
    (89, 'pool_e_nick', 'Em que tabela e coluna ficam o nick e a pool (ou grupo, ou time) de cada pessoa? Algum ponto do código dá permissão a alguém SÓ pelo nick (uma lista de nicks, por exemplo)? Quais?'),
    (98, 'copia', 'Há cópia de segurança diária? De que hora é a última, e alguém já restaurou uma?')
  ) q (n, item, texto) loop
    saida := saida || jsonb_build_object('n', r.n, 'grupo', 'perguntas', 'item', r.item, 'situacao', 'pergunta', 'medida', null, 'o_que_fazer', r.texto);
  end loop;

  select format('%s pronto, %s falta, %s nao_serve', count(*) filter (where x ->> 'situacao' = 'pronto'), count(*) filter (where x ->> 'situacao' = 'falta'), count(*) filter (where x ->> 'situacao' = 'nao_serve')),
         case when count(*) filter (where x ->> 'situacao' = 'nao_serve') > 0 then 'nao_serve' when count(*) filter (where x ->> 'situacao' = 'falta') > 0 then 'falta' else 'pronto' end
    into medida, sit from jsonb_array_elements(saida) x;
  saida := saida || jsonb_build_object('n', 0, 'grupo', 'RESUMO', 'item', 'tudo', 'situacao', sit, 'medida', medida, 'o_que_fazer',
             case sit when 'nao_serve' then 'Não instale. Resolva os "nao_serve" com a equipe do Hub e rode de novo.' when 'falta' then 'Dá para seguir depois de resolver, ou de escrever o motivo de não resolver, cada "falta".' else 'Responda às perguntas do fim e siga para o passo 2.' end)
                  || jsonb_build_object('n', 99, 'grupo', 'LIMITES', 'item', 'o_que_isto_nao_garante', 'situacao', 'pergunta', 'medida', null, 'o_que_fazer',
             'Ele olha a estrutura, e não o que o código do site faz. Não vê as opções do painel, não lê o corpo das regras e funções para julgar se estão certas, e não prova que o Auth aceita o pacote: isso é a conta de teste (passo 3).');
  perform set_config('hub_diagnostico.saida', saida::text, true);
end $diagnostico$;

select n, grupo, item, situacao, medida, o_que_fazer
  from jsonb_to_recordset(current_setting('hub_diagnostico.saida')::jsonb) as t (n int, grupo text, item text, situacao text, medida text, o_que_fazer text)
  order by n;

rollback;
