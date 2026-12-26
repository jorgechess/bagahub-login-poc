-- Prova de conceito · quem mexe no acesso de quem.
-- Só dados fictícios; não usar em produção. Vem DEPOIS de 20261227000001_nome_na_entrada.sql, que não muda.
--
-- Até aqui, dar e tirar acesso e ligar contas eram gravações do servidor, com a chave dele: o banco não sabia quem pedia, e
-- alguém da equipe podia desligar a conta de um colega, ou de um dono, e ligá-la a outra pessoa. A senha já tinha a regra
-- (exigir_troca_de_senha); agora o acesso e as ligações também:
--   1. só um dono mexe em quem é da equipe ou é dono;
--   2. ninguém mexe no próprio acesso.
-- As gravações passam a ser funções daqui, chamadas com o token de quem pede, e a chave do servidor deixa de gravar nessas
-- tabelas. O que não é pessoa não muda: o aviso de um sistema (avisar_ligacao), os gatilhos e o vigia rodam como o banco, e
-- quem administra o painel continua podendo tudo.

-- Para na hora, com o motivo, quem não pode. Segura a linha da pessoa: dois pedidos ao mesmo tempo sobre ela fazem fila, e o
-- papel dela não muda no meio.
create function public.exigir_poder_sobre(p_pessoa uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  papel text;
begin
  if not eh_equipe() then raise exception 'Só o time.' using errcode = 'PT403'; end if;
  if p_pessoa = auth.uid() then raise exception 'Ninguém mexe no próprio acesso. Peça a outro dono.' using errcode = 'PT409'; end if;
  select papel_hub into papel from pessoas where id = p_pessoa for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'PT404'; end if;
  if papel <> 'nenhum' and not eh_dono() then raise exception 'Só um dono mexe na conta de alguém do time.' using errcode = 'PT403'; end if;
end $$;

create function public.anotar_ato(p_o_que text, p_alvo jsonb) returns void
language sql security definer set search_path = public as $$
  insert into auditoria (quem, o_que, alvo) values (auth.uid(), p_o_que, p_alvo);
$$;

-- Cada ato e a anotação dele são uma coisa só. O que não muda nada não é anotado nem avisado de novo.

-- p_so_se_faltar: quem já tem acesso fica com o papel que tem. Verdadeiro = mudou alguma coisa.
create function public.dar_acesso(p_pessoa uuid, p_sistema text, p_papel text, p_nivel text default null, p_so_se_faltar boolean default false) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  perform exigir_poder_sobre(p_pessoa);
  insert into acessos as a (pessoa_id, sistema_id, papel, nivel, concedido_por) values (p_pessoa, p_sistema, p_papel, p_nivel, auth.uid())
    on conflict (pessoa_id, sistema_id) do update set papel = excluded.papel, nivel = excluded.nivel, concedido_por = excluded.concedido_por
      where not p_so_se_faltar and (a.papel, a.nivel) is distinct from (excluded.papel, excluded.nivel);
  get diagnostics n = row_count;
  if n > 0 then perform anotar_ato('concessao', jsonb_build_object('pessoa', p_pessoa, 'sistema', p_sistema)); end if;
  return n > 0;
end $$;

-- Quantos acessos saíram: 1, ou 0 se já não havia.
create function public.retirar_acesso(p_pessoa uuid, p_sistema text) returns int
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  perform exigir_poder_sobre(p_pessoa);
  delete from acessos where pessoa_id = p_pessoa and sistema_id = p_sistema;
  get diagnostics n = row_count;
  if n > 0 then perform anotar_ato('retirada', jsonb_build_object('pessoa', p_pessoa, 'sistema', p_sistema)); end if;
  return n;
end $$;

-- p_conta nula = o sistema cria a conta. Verdadeiro = mudou alguma coisa.
create function public.ligar_conta(p_pessoa uuid, p_sistema text, p_conta text default null) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  perform exigir_poder_sobre(p_pessoa);
  insert into contas_ligadas as c (pessoa_id, sistema_id, conta_ref, estado, confirmado_por)
    values (p_pessoa, p_sistema, p_conta, case when p_conta is null then 'a_criar' else 'confirmada' end, auth.uid())
    on conflict (pessoa_id, sistema_id) do update
      set conta_ref = excluded.conta_ref, estado = excluded.estado, confirmado_por = excluded.confirmado_por, confirmado_em = now()
      where (c.conta_ref, c.estado) is distinct from (excluded.conta_ref, excluded.estado);
  get diagnostics n = row_count;
  if n > 0 then perform anotar_ato('ligacao', jsonb_build_object('pessoa', p_pessoa, 'sistema', p_sistema, 'aCriar', p_conta is null)); end if;
  return n > 0;
end $$;

-- Falso = não havia ligação.
create function public.recusar_ligacao(p_pessoa uuid, p_sistema text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  antes text;
begin
  perform exigir_poder_sobre(p_pessoa);
  select estado into antes from contas_ligadas where pessoa_id = p_pessoa and sistema_id = p_sistema for update;
  if not found then return false; end if;
  if antes <> 'recusada' then
    update contas_ligadas set estado = 'recusada' where pessoa_id = p_pessoa and sistema_id = p_sistema;
    perform anotar_ato('ligacao_recusada', jsonb_build_object('pessoa', p_pessoa, 'sistema', p_sistema));
  end if;
  return true;
end $$;

create function public.apagar_ligacao(p_pessoa uuid, p_sistema text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform exigir_poder_sobre(p_pessoa);
  delete from contas_ligadas where pessoa_id = p_pessoa and sistema_id = p_sistema;
  if not found then return false; end if;
  perform anotar_ato('ligacao_apagada', jsonb_build_object('pessoa', p_pessoa, 'sistema', p_sistema));
  return true;
end $$;

-- A chave do servidor lê, e não grava mais. Em pessoas ela só cadastra: papel, senha e nome já mudavam por função, e
-- desativar alguém, que nenhuma página faz, fica com quem administra o painel.
revoke insert, update, delete, truncate on public.acessos, public.contas_ligadas from service_role;
revoke update, delete, truncate on public.pessoas from service_role;

revoke execute on function public.exigir_poder_sobre(uuid), public.anotar_ato(text, jsonb), public.dar_acesso(uuid, text, text, text, boolean),
  public.retirar_acesso(uuid, text), public.ligar_conta(uuid, text, text), public.recusar_ligacao(uuid, text), public.apagar_ligacao(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.dar_acesso(uuid, text, text, text, boolean), public.retirar_acesso(uuid, text), public.ligar_conta(uuid, text, text),
  public.recusar_ligacao(uuid, text), public.apagar_ligacao(uuid, text) to authenticated;
