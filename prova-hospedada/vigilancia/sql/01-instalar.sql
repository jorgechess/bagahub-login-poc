-- Ensaio da vigilância · um comando só por projeto: instala as três migrações, prepara o ensaio e liga a tarefa agendada.
-- O banco busca cada arquivo no repositório público, num commit fixo, confere o md5 do arquivo inteiro e só então o
-- executa.
--
-- SÓ EM PROJETO RECÉM-CRIADO. Antes de qualquer mudança, para se achar uma conta ou uma tabela em public: é o que um
-- projeto de verdade tem, e o que um que acabou de nascer não tem.
-- Tudo, a extensão http inclusive, acontece num bloco só: se parar em qualquer ponto, o banco fica como estava, e repetir é
-- seguro. Depois de instalado, repetir também para, sem mudar nada.
--
-- TROCAR as quatro marcas:
--   __REPOSITORIO__  https://raw.githubusercontent.com/<conta>/<repositório>/<commit>   (sem barra no fim)
--   __PAPEL__        hub  ou  sistema
--   __EU__           o endereço DESTE projeto, sem barra no fim. Tem de trazer o mesmo identificador da chamada
--   __OUTRO__        o endereço do outro projeto, sem barra no fim
do $instalar$
declare
  a record;
  r record;
  contas  bigint;
  tabelas text;
begin
  if '__PAPEL__' not in ('hub', 'sistema') or '__EU__' not like 'https://%' or '__OUTRO__' not like 'https://%' or '__EU__' = '__OUTRO__' then
    raise exception 'PAREI: troque as quatro marcas. Nada foi executado.';
  end if;
  if to_regclass('public.prova_projeto') is not null then
    raise exception 'PAREI: o ensaio já está instalado neste projeto. Nada foi executado.';
  end if;
  select count(*) into contas from auth.users;
  select string_agg(relname, ', ' order by relname) into tabelas from pg_catalog.pg_class
    where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm', 'f');
  if contas > 0 or tabelas is not null then
    raise exception 'PAREI: este projeto não está vazio (% conta(s); em public: %). Confira o identificador: pode ser um projeto de verdade. Nada foi executado.', contas, coalesce(left(tabelas, 200), 'nada');
  end if;

  create extension if not exists http with schema extensions;
  -- A marca do ensaio: sem ela, o 03 e o 04 não fazem nada. Fica até o projeto ser apagado.
  create table public.prova_projeto (marca text primary key check (marca = 'ensaio-da-vigilancia'), papel text not null, em timestamptz not null default now());
  alter table public.prova_projeto enable row level security;
  revoke all on public.prova_projeto from anon, authenticated, service_role;
  insert into public.prova_projeto (marca, papel) values ('ensaio-da-vigilancia', '__PAPEL__');

  perform set_config('prova.papel', '__PAPEL__', true), set_config('prova.eu', '__EU__', true), set_config('prova.outro', '__OUTRO__', true);
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '20000');
  for a in select * from (values
    (1, 'hub',     'hub/supabase/migrations/20261224000001_hub.sql',                 '7f7fb0d5a6d776b29c10871adecbf2f8'),
    (2, 'hub',     'hub/supabase/migrations/20261225000001_senha_e_equipe.sql',      '6c71e3b0e8e4d02f95b813d2d67238b3'),
    (3, 'hub',     'hub/supabase/migrations/20261226000001_vigia.sql',               '816c39f4d50c3d43adcb498483e00635'),
    (4, 'sistema', 'sistema-a/supabase/migrations/20261224000001_sistema.sql',       '60aaba60e657f16da0e58dd388070bc5'),
    (5, 'sistema', 'sistema-a/supabase/migrations/20261225000001_convivencia.sql',   '9dd26d09793ce8f6176ab9588961dadb'),
    (6, 'sistema', 'sistema-a/supabase/migrations/20261226000001_vigia.sql',         'c14e20bcd233e29f0f9e7d4233a4e610'),
    (7, 'os dois', 'prova-hospedada/vigilancia/sql/comum.sql',                       'f1d8dffb2998ffcef8d9a6adb1cc7420'),
    (8, 'hub',     'prova-hospedada/vigilancia/sql/hub.sql',                         'e5ed17abd8ddd907bf7b73005cfd7915'),
    (9, 'sistema', 'prova-hospedada/vigilancia/sql/sistema.sql',                     'bd9a07f1cd2a5ea1f0dee091d0f5245d'),
    (10, 'os dois', 'agendar/vigia.sql',                                             'c5bdef04d8ab98990255b30ca18bca64')
  ) x (ordem, papel, arquivo, md5) where x.papel in ('__PAPEL__', 'os dois') order by x.ordem loop
    select status, content into r from extensions.http_get('__REPOSITORIO__/' || a.arquivo);
    if r.status <> 200 then
      raise exception 'PAREI: % não veio (HTTP %). Nada foi executado.', a.arquivo, r.status;
    end if;
    if md5(convert_to(r.content, 'UTF8')) <> a.md5 then
      raise exception 'PAREI: % não é o esperado (md5 %). Nada foi executado.', a.arquivo, md5(convert_to(r.content, 'UTF8'));
    end if;
    execute r.content;
  end loop;
end $instalar$;

select 'instalada' as situacao, papel, (select count(*) from cron.job where active) as tarefas from public.prova_controle;
