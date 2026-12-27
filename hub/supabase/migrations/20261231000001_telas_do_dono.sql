-- Prova de conceito · o que as telas do dono precisam e só o banco sabe ou decide. Só no Hub.
-- Só dados fictícios; não usar em produção. Vem DEPOIS das outras migrações, que não mudam.
--
--   1. a lista da equipe e de quem espera um dono: o código do celular mora no Auth, que a API de dados não lê;
--   2. pedir o papel que a pessoa já tem é recusado, e não vira uma mudança na auditoria. Conferido aqui, com a linha da pessoa
--      presa: dois toques no botão, em cópias diferentes do servidor, não anotam duas vezes;
--   3. cada recusa diz qual é (hint), para a página escolher a tela sem ler a frase.

-- 1. A equipe, para um dono ------------------------------------------------------------------------------------
-- Sem p_pessoa: quem tem papel e quem espera um dono. Com ela: só essa pessoa, tenha papel ou não.
--   autorizado: o código ligado agora é o que um dono conferiu.
--   age: consegue agir como dono (conta ativa, senha própria criada, código ligado e autorizado).
--   espera: ligou um código depois da última vez em que saiu da equipe. Quem foi tirado continua com o código ligado, e não
--   está pedindo nada.
create function public.ver_equipe(p_pessoa uuid default null)
returns table (id uuid, nick text, papel text, ativo boolean, trocar_senha boolean, codigos int, ligado_em timestamptz, autorizado boolean, age boolean, espera boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if not eh_dono() then raise exception 'Só um dono vê a equipe.' using errcode = 'PT403'; end if;
  return query
    select t.id, t.nick, t.papel_hub, t.ativo, t.trocar_senha, t.n, t.em, t.certo,
           t.papel_hub = 'dono' and t.ativo and not t.trocar_senha and t.certo, t.quer
      from (
        select p.*, c.n, c.em, c.certo,
               p.papel_hub = 'nenhum' and p.ativo and not p.trocar_senha and c.n > 0 and c.em > coalesce((
                 select max(a.em) from auditoria a where a.alvo ->> 'pessoa' = p.id::text
                   and (a.o_que = 'segunda_etapa_tirada' or (a.o_que = 'papel' and a.alvo ->> 'papel' = 'nenhum'))), '-infinity') as quer
          from pessoas p
          cross join lateral (
            select count(*)::int as n, max(m.created_at) as em, coalesce(bool_or(m.id = f.fator_id), false) as certo
              from auth.mfa_factors m left join fatores_da_equipe f on f.pessoa_id = p.id
              where m.user_id = p.id and m.status::text = 'verified') c
      ) t
      where case when p_pessoa is null then t.papel_hub <> 'nenhum' or t.quer else t.id = p_pessoa end
      order by lower(t.nick);
end $$;

-- 2 e 3. As mesmas funções de antes, com o motivo de cada recusa -------------------------------------------------

create or replace function public.aparelho_da_pessoa(p_pessoa uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  n int;
begin
  if not exists (select 1 from pessoas where id = p_pessoa and ativo and not trocar_senha) then
    raise exception 'A pessoa está inativa ou ainda não trocou a senha provisória.' using errcode = 'PT409',
      hint = case when exists (select 1 from pessoas where id = p_pessoa and ativo) then 'sem_senha' else 'inativa' end;
  end if;
  select count(*) into n from auth.mfa_factors where user_id = p_pessoa and status::text = 'verified';
  if n <> 1 then
    raise exception 'A pessoa precisa ter uma segunda etapa ligada, e só uma (tem %).', n using errcode = 'PT409', hint = case when n = 0 then 'sem_codigo' else 'mais_de_um' end;
  end if;
  return (select jsonb_build_object('fator_id', id, 'segunda_etapa_ligada_em', created_at) from auth.mfa_factors where user_id = p_pessoa and status::text = 'verified');
end $$;

create or replace function public.mudar_papel(p_pessoa uuid, p_papel text, p_fator uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  antes text;
  em timestamptz;
  a  jsonb;
begin
  if not eh_dono() then raise exception 'Só um dono dá ou tira papel no Hub.' using errcode = 'PT403'; end if;
  if p_pessoa = auth.uid() then raise exception 'Outro dono muda o seu papel.' using errcode = 'PT409', hint = 'a_propria'; end if;
  if p_papel is null or p_papel not in ('nenhum','equipe','dono') then raise exception 'Papel desconhecido.' using errcode = 'PT400'; end if;
  select papel_hub into antes from pessoas where id = p_pessoa for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'PT404'; end if;
  if p_papel = 'nenhum' then
    if antes = 'nenhum' then raise exception 'A pessoa já não é do time. Nada mudou.' using errcode = 'PT409', hint = 'ja_tem'; end if;
    delete from fatores_da_equipe where pessoa_id = p_pessoa;
  else
    a := aparelho_da_pessoa(p_pessoa);
    if p_fator is distinct from (a ->> 'fator_id')::uuid then
      raise exception 'Nada mudou: confira antes com a pessoa quando ela ligou a segunda etapa.' using errcode = 'PT409', hint = 'outro_codigo';
    end if;
    -- O mesmo papel com outro código é mudança: autoriza o código novo. Com o mesmo código, não há o que mudar.
    if antes = p_papel and exists (select 1 from fatores_da_equipe where pessoa_id = p_pessoa and fator_id = p_fator) then
      raise exception 'A pessoa já tem esse papel. Nada mudou.' using errcode = 'PT409', hint = 'ja_tem';
    end if;
    if antes = 'dono' and p_papel = 'equipe' then
      -- Baixar o papel não confere ninguém, e por isso não autoriza código nenhum: só passa com o que um dono já conferiu.
      -- Se ele mudou, pode ser de quem invadiu a conta: confere-se antes, ou tira-se da equipe, que não depende do código.
      if not exists (select 1 from fatores_da_equipe where pessoa_id = p_pessoa and fator_id = p_fator) then
        raise exception 'Nada mudou: o código desta pessoa não é o autorizado; confira antes com ela quando ligou a segunda etapa.' using errcode = 'PT409', hint = 'outro_codigo';
      end if;
      em := (a ->> 'segunda_etapa_ligada_em')::timestamptz;
    else
      em := autorizar_fator(p_pessoa, auth.uid());
    end if;
  end if;
  perform por_papel(p_pessoa, p_papel);
  insert into auditoria (quem, o_que, alvo) values (auth.uid(), 'papel', jsonb_build_object('pessoa', p_pessoa, 'papel', p_papel));
  return jsonb_build_object('papel', (select papel_hub from pessoas where id = p_pessoa), 'segunda_etapa_ligada_em', em);
end $$;

-- 4. Desfazer a ligação que se viu ------------------------------------------------------------------------------
-- Como apagar_ligacao, mas só se a conta ligada ainda for p_conta. Conferido com a linha presa: se outra pessoa da equipe
-- acabou de ligar a certa, ela não sai no lugar da errada. Falso = não havia ligação.
create function public.desfazer_ligacao(p_pessoa uuid, p_sistema text, p_conta text) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  ligada text;
begin
  perform exigir_poder_sobre(p_pessoa);
  select conta_ref into ligada from contas_ligadas where pessoa_id = p_pessoa and sistema_id = p_sistema for update;
  if not found then return false; end if;
  if ligada is null or ligada is distinct from conta_na_forma_padrao(p_conta) then
    raise exception 'A conta ligada mudou. Nada foi desfeito.' using errcode = 'PT409', hint = 'outra_conta';
  end if;
  return apagar_ligacao(p_pessoa, p_sistema);
end $$;

revoke execute on function public.ver_equipe(uuid), public.desfazer_ligacao(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.ver_equipe(uuid), public.desfazer_ligacao(uuid, text, text) to authenticated;
