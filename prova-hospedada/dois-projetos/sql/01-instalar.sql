-- Instala uma migração SEM copiá-la no pedido: o próprio banco a busca no repositório público, num commit fixo,
-- confere o md5 do arquivo inteiro e só então a executa. Um byte diferente, e nada roda.
-- Tudo acontece numa transação: se a migração parar no meio, nada fica.
--
-- TROCAR as três marcas (nada mais muda). __REPOSITORIO__ é o endereço dos arquivos crus deste repositório, com o
-- número completo do commit, sem barra no fim: https://raw.githubusercontent.com/<conta>/<repositório>/<commit>
--   no Hub       __ARQUIVO__ = hub/supabase/migrations/20261224000001_hub.sql
--                __MD5__     = 7f7fb0d5a6d776b29c10871adecbf2f8
--   no sistema   __ARQUIVO__ = sistema-a/supabase/migrations/20261224000001_sistema.sql
--                __MD5__     = 60aaba60e657f16da0e58dd388070bc5
create extension if not exists http with schema extensions;

do $instalar$
declare
  r record;
begin
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '20000');
  select status, content into r from extensions.http_get(
    '__REPOSITORIO__/__ARQUIVO__');
  if r.status <> 200 then
    raise exception 'PAREI: o arquivo não veio (HTTP %)', r.status;
  end if;
  if md5(convert_to(r.content, 'UTF8')) <> '__MD5__' then
    raise exception 'PAREI: o arquivo que veio não é o esperado (md5 %). Nada foi executado.', md5(convert_to(r.content, 'UTF8'));
  end if;
  execute r.content;
end $instalar$;

select 'instalada' as migracao;
