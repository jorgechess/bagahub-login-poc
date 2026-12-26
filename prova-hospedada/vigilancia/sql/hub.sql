-- Ensaio da vigilância · só no HUB, depois do comum.sql. Quem o executa é o 01-instalar.sql.

-- Volta o Hub ao começo. As chaves entre os dois projetos ficam.
create function public.prova_recomecar() returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from acessos where true;
  delete from contas_ligadas where true;
  delete from pessoas where true;
  delete from auth.users where email like '%@contas.interno.test';
  delete from fila_avisos where true;
  delete from hub_vigia_problema where true;
  delete from hub_vigia_dos_sistemas where true;
  perform prova_vigia(true);
end $$;

-- A pessoa escolheu a senha (a mesma com que a conta nasceu, já embaralhada pelo Auth), e o time lhe deu o acesso. A
-- conta no sistema não existe: quem a cria é o vigia, pelo aviso.
create function public.prova_semear(p_pessoa uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform gravar_senha(p_pessoa, (select encrypted_password from auth.users where id = p_pessoa), true, null);
  insert into contas_ligadas (pessoa_id, sistema_id, estado, confirmado_por) values (p_pessoa, 'a', 'a_criar', p_pessoa);
  insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values (p_pessoa, 'a', 'jogador', p_pessoa);
end $$;

-- O time retira as duas. O aviso de p_perde some na mesma transação: nenhum vigia chega a vê-lo.
create function public.prova_retirar(p_avisa uuid, p_perde uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from acessos where pessoa_id in (p_avisa, p_perde);
  delete from fila_avisos where pessoa_id = p_perde and entregue_em is null;
end $$;

revoke execute on function public.prova_recomecar(), public.prova_semear(uuid), public.prova_retirar(uuid, uuid) from public, anon, authenticated;
grant execute on function public.prova_recomecar(), public.prova_semear(uuid), public.prova_retirar(uuid, uuid) to service_role;
