-- No SISTEMA, 1 hora ou mais depois da etapa "volta" (que tira todos do grupo). Roda o desinstalar/sistema.sql de verdade,
-- buscado no repositório e conferido pelo md5. Ele mesmo para, e nada muda, se a hora não passou ou se falta um passo.
-- Só age num projeto que o 01-instalar.sql marcou como o sistema do ensaio.
-- TROCAR __REPOSITORIO__, como no 01-instalar.sql.
--
-- O passo 5 da desinstalação pede para desligar o gancho no painel. Aqui ele continua ligado: a desinstalação o deixa
-- neutro (devolve o que recebeu), e para a conta dá no mesmo. Poupa um passo do dono.
do $desinstalar$
declare
  r record;
begin
  if to_regclass('public.prova_projeto') is null then
    raise exception 'PAREI: este projeto não é do ensaio. Nada foi executado.';
  end if;
  if not exists (select 1 from public.prova_projeto where marca = 'ensaio-da-vigilancia' and papel = 'sistema') then
    raise exception 'PAREI: este projeto não é o sistema do ensaio. Nada foi executado.';
  end if;
  perform extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '20000');
  select status, content into r from extensions.http_get('__REPOSITORIO__/desinstalar/sistema.sql');
  if r.status <> 200 then raise exception 'PAREI: o arquivo não veio (HTTP %)', r.status; end if;
  if md5(convert_to(r.content, 'UTF8')) <> '432d19057b8b8a644dd97bdfeddcb0d8' then
    raise exception 'PAREI: o arquivo não é o esperado (md5 %). Nada foi executado.', md5(convert_to(r.content, 'UTF8'));
  end if;
  perform set_config('hub.gancho_desligado', 'sim', true);
  -- A transação já é esta: o "begin;" e o "commit;" dele saem.
  execute regexp_replace(r.content, '^(begin|commit);$', '', 'gn');
end $desinstalar$;

select public.prova_sobrou() as tem_de_ser_vazio;
