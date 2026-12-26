-- Prova de conceito · a página de entrar diz para qual sistema a pessoa vai.
-- Só dados fictícios; não usar em produção. Vem DEPOIS de 20261226000001_vigia.sql, que não muda.
--
-- Antes do login, a página só tem o número do pedido de autorização, e o Auth não diz de quem ele é a quem ainda não
-- entrou. Quem sabe é a tabela dele. O nome sai do cadastro de sistemas, nunca do endereço que a pessoa abriu: um link
-- montado por outro não põe um nome na tela.

-- O sistema (id e nome do cadastro) do pedido, ou nulo: pedido desconhecido, sistema desativado, ou tabela do Auth
-- diferente da esperada. Nulo só tira uma frase da tela; por isso nenhum erro daqui pode parar a entrada.
create function public.sistema_do_pedido(p_autorizacao text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  return (select jsonb_build_object('id', s.id, 'nome', s.nome)
            from auth.oauth_authorizations a join sistemas s on s.client_id = a.client_id and s.ativo
            where a.authorization_id = p_autorizacao limit 1);
exception when others then
  return null;
end $$;

revoke execute on function public.sistema_do_pedido(text) from public, anon, authenticated, service_role;
grant execute on function public.sistema_do_pedido(text) to service_role;
