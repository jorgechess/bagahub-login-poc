-- A queda: some o gatilho que barra a identidade errada. Só no projeto de teste.
drop trigger hub_vigiar_identidades on auth.identities;
select public.situacao_das_protecoes() as tem_de_ser_caida;
