-- A volta: o mesmo gatilho da migração, letra por letra (um teste confere).
create trigger hub_vigiar_identidades before insert or update or delete on auth.identities
  for each row execute function public.vigiar_identidades();
select public.situacao_das_protecoes() as tem_de_ser_mudou;
