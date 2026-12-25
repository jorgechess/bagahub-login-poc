-- Depois de a migração parar. Primeiro confere que nada ficou pela metade; se ficou, este arquivo para aqui
-- com erro. Depois tira a sabotagem, para a migração de verdade.
do $$
begin
  if to_regclass('public.hub_estado') is not null or to_regprocedure('public.gancho_token(jsonb)') is not null then
    raise exception 'FALHOU: a migração parou, mas deixou coisas instaladas';
  end if;
end $$;

drop trigger hub_vigiar_identidades on auth.identities;
drop function public.ocupa_o_lugar();

select 'passou' as i1_parou_sem_deixar_resto;
