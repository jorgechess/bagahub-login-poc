-- O último passo da desinstalação: tira o esquema hub_login inteiro. Depois dele não sobra nada nosso neste banco.
-- NÃO TEM VOLTA. Rode só depois de 3-desinstalar.sql.
--
-- Antes: abra Authentication > Hooks e confira que o gancho do token está DESLIGADO. Ligado, apontando para uma função que não
-- existe mais, NINGUÉM entra. Depois diga, na mesma execução:
--   set hub.gancho_desligado = 'sim';
-- Se há gente bloqueada, guarde antes a lista (select * from hub_login.hub_bloqueio) e diga também:
--   set hub.lista_guardada = 'sim';

begin;
set local lock_timeout = '5s';

do $$
begin
  if to_regclass('hub_login.hub_bloqueio') is null then raise exception 'PARADO: não há nada a apagar.'; end if;
  if to_regclass('hub_login.hub_estado') is not null then raise exception 'PARADO: o pacote ainda está instalado. Rode antes 3-desinstalar.sql.'; end if;
  if coalesce(current_setting('hub.gancho_desligado', true), '') <> 'sim' then raise exception 'PARADO: confira no painel que o gancho está desligado e diga: set hub.gancho_desligado = ''sim'''; end if;
  if exists (select 1 from hub_login.hub_bloqueio) and coalesce(current_setting('hub.lista_guardada', true), '') <> 'sim' then
    raise exception 'PARADO: há gente bloqueada. Guarde a lista de hub_login.hub_bloqueio e diga: set hub.lista_guardada = ''sim''';
  end if;
end $$;

-- Sem "cascade": se algo de vocês ainda depende daqui, o banco recusa e diz o quê.
drop table hub_login.hub_bloqueio, hub_login.hub_auditoria;
drop function hub_login.gancho_token(jsonb);
drop schema hub_login;

commit;
