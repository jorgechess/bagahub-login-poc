-- Prova de conceito · o Hub ganha a senha que vale em todos os sistemas e a segunda etapa do time.
-- Só dados fictícios; não usar em produção. Vem DEPOIS de 20261224000001_hub.sql, que não muda.
--
-- Três regras de fundo:
--   1. a senha do Hub só muda por uma função daqui. Trocada direto no Auth (pela pessoa, pela API de administrador ou
--      pelo painel), os sistemas não ficariam sabendo: o banco recusa;
--   2. cada senha tem um número, que só cresce. O Hub manda aos sistemas sempre a que vale AGORA, com o número dela: um
--      envio repetido ou fora de ordem não desfaz nada;
--   3. ser do time vale só na sessão que passou pela segunda etapa, e quem confere é o banco. Sem ela, a conta de um
--      dono é a de um jogador qualquer.

-- 1. A senha -----------------------------------------------------------------------------------------------

-- Só o servidor. Sem linha = a pessoa ainda usa a senha com que foi cadastrada, e não há nada a mandar aos sistemas.
create table public.senhas (
  pessoa_id uuid primary key references public.pessoas (id) on delete cascade,
  versao    bigint not null,
  -- Foi a pessoa que escolheu? Falso = o time mandou trocar e ela ainda não trocou.
  propria   boolean not null,
  -- O embaralhado que valia quando o time mandou trocar: a pessoa não pode voltar para ela.
  proibida  text,
  -- Resumo do embaralhado que a função gravou. Se não bate com o da conta, alguém trocou por fora.
  marca     text not null,
  em        timestamptz not null default now()
);

-- A última resposta de cada sistema sobre a senha da pessoa. É o que o time vê.
create table public.senhas_nos_sistemas (
  pessoa_id  uuid not null references public.pessoas (id) on delete cascade,
  sistema_id text not null references public.sistemas (id),
  versao     bigint not null,
  situacao   text not null check (situacao in ('valendo','confirmada','antiga','sem_conta','outra_pessoa','nao_liberado','bloqueada','entrada_social','senha_antiga')),
  em         timestamptz not null default now(),
  primary key (pessoa_id, sistema_id)
);

-- A segunda etapa que um dono conferiu para cada pessoa do time. Outra, ligada depois, não vale.
create table public.fatores_da_equipe (
  pessoa_id      uuid primary key references public.pessoas (id) on delete cascade,
  fator_id       uuid not null,
  autorizado_por uuid,
  em             timestamptz not null default now()
);

-- Quantas vezes, hoje, a senha que a pessoa está criando foi comparada com a que ela usa nos sistemas, sem dar igual.
create table public.senhas_comparadas (
  pessoa_id uuid primary key references public.pessoas (id) on delete cascade,
  desde     timestamptz not null default now(),
  quantas   int not null
);

alter table public.senhas_comparadas   enable row level security;
alter table public.senhas              enable row level security;
alter table public.senhas_nos_sistemas enable row level security;
alter table public.fatores_da_equipe   enable row level security;
-- Sem política: ninguém logado lê, nem o time. O embaralhado não sai daqui para uma tela.
revoke all on public.senhas, public.senhas_comparadas, public.senhas_nos_sistemas, public.fatores_da_equipe from anon, authenticated, service_role;
grant select on public.senhas_nos_sistemas to service_role;

-- A mesma fila de avisos leva a senha. O aviso não tem a senha dentro: diz só "mande a senha desta pessoa".
alter table public.fila_avisos drop constraint fila_avisos_tipo_check;
alter table public.fila_avisos add constraint fila_avisos_tipo_check check (tipo in ('retirada','concessao','mudanca','senha'));

create function public.marca_da_senha(p_hash text) returns text
language sql immutable as $$ select encode(sha256(convert_to(coalesce(p_hash, ''), 'UTF8')), 'hex') $$;

-- A guarda. A licença vale só dentro da função que a pede.
create function public.guardar_senha() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.encrypted_password, '') <> coalesce(old.encrypted_password, '')
     and coalesce(current_setting('hub.trocando_senha', true), '') <> '1' then
    raise exception 'A senha do Hub só é trocada pela página do Hub.' using errcode = 'PT403';
  end if;
  return new;
end $$;

do $$
begin
  create trigger guardar_senha before update on auth.users for each row execute function public.guardar_senha();
exception when others then
  raise exception 'INSTALAÇÃO PARADA: não consegui criar a guarda da senha em auth.users (%). Sem ela, uma troca feita por fora deixaria os sistemas com outra senha.', sqlerrm;
end $$;

-- Põe um aviso de senha na fila de cada sistema em que a pessoa tem acesso e conta confirmada. Um por sistema: o que já
-- espera serve, porque a senha é lida na hora do envio.
create function public.enfileirar_senha(p_pessoa uuid, p_sistema text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from senhas where pessoa_id = p_pessoa and propria) then return; end if;
  update fila_avisos set proxima_em = now() where pessoa_id = p_pessoa and tipo = 'senha' and entregue_em is null and desistiu_em is null
    and (p_sistema is null or sistema_id = p_sistema);
  insert into fila_avisos (sistema_id, pessoa_id, tipo)
    select c.sistema_id, c.pessoa_id, 'senha' from contas_ligadas c join acessos a using (pessoa_id, sistema_id)
    where c.pessoa_id = p_pessoa and c.estado = 'confirmada' and (p_sistema is null or c.sistema_id = p_sistema)
      and not exists (select 1 from fila_avisos f where f.pessoa_id = c.pessoa_id and f.sistema_id = c.sistema_id and f.tipo = 'senha'
                      and f.entregue_em is null and f.desistiu_em is null);
end $$;

-- Grava a senha, com número novo. O número é a hora em milissegundos, ou um a mais que o anterior: continua crescendo
-- mesmo depois de restaurar uma cópia antiga do Hub.
create function public.gravar_senha(p_pessoa uuid, p_hash text, p_propria boolean, p_proibida text) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v bigint;
begin
  if p_hash is null or p_hash !~ '^[$]2[aby][$][0-9]{2}[$][./A-Za-z0-9]{53}$' then
    raise exception 'A senha precisa vir embaralhada em bcrypt.' using errcode = 'check_violation';
  end if;
  perform set_config('hub.trocando_senha', '1', true);
  update auth.users set encrypted_password = p_hash where id = p_pessoa;
  perform set_config('hub.trocando_senha', '', true);
  update pessoas set trocar_senha = not p_propria where id = p_pessoa;
  insert into senhas (pessoa_id, versao, propria, proibida, marca)
    values (p_pessoa, floor(extract(epoch from clock_timestamp()) * 1000), p_propria, p_proibida, marca_da_senha(p_hash))
    on conflict (pessoa_id) do update
      set versao = greatest(excluded.versao, senhas.versao + 1), propria = excluded.propria, proibida = excluded.proibida, marca = excluded.marca, em = now()
    returning versao into v;
  return v;
end $$;

-- Esta sessão pode mudar a senha da conta? Quem é do time (tem aparelho conferido por um dono) precisa ter passado pela
-- segunda etapa com ele. Quem não tem aparelho conferido não manda em nada no Hub, e só precisa da senha: é também o que
-- deixa o primeiro dono e quem perdeu o celular criarem a senha nova.
-- Não usa papel_em_vigor de propósito: quem recebeu ordem de trocar a senha está sem papel até trocar.
create function public.segunda_etapa_em_dia(p_pessoa uuid, p_sessao uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (select 1 from fatores_da_equipe where pessoa_id = p_pessoa)
      or exists (select 1 from fatores_da_equipe f
                   join auth.sessions s on s.user_id = f.pessoa_id and s.factor_id = f.fator_id
                   join auth.mfa_factors m on m.id = f.fator_id and m.user_id = f.pessoa_id
                   where f.pessoa_id = p_pessoa and s.id = p_sessao and s.aal::text = 'aal2' and m.status::text = 'verified');
$$;

-- Para o servidor comparar com o que a pessoa digitou. Só a chave de serviço chama.
create function public.senha_para_conferir(p_pessoa uuid, p_sessao uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('atual', u.encrypted_password, 'proibida', s.proibida, 'falta_etapa', not segunda_etapa_em_dia(p_pessoa, p_sessao))
    from auth.users u left join senhas s on s.pessoa_id = u.id where u.id = p_pessoa;
$$;

-- Pode comparar a senha nova com a dos sistemas? Cinco por dia, por pessoa. Sem o limite, quem tem a sessão e a senha do
-- Hub usaria a resposta "é a que você já usa" para descobrir a do sistema, com muitos pedidos ao mesmo tempo. Conta ANTES
-- de comparar, por isso. p_devolve: deu igual, e não conta: quem insiste na senha velha por engano nunca gasta o limite.
-- Falso não impede a troca: ela só acontece sem a comparação.
create function public.pode_comparar_senha(p_pessoa uuid, p_devolve boolean default false) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  n int;
begin
  if p_devolve then
    update senhas_comparadas set quantas = greatest(quantas - 1, 0) where pessoa_id = p_pessoa;
    return true;
  end if;
  insert into senhas_comparadas as c (pessoa_id, quantas) values (p_pessoa, 1)
    on conflict (pessoa_id) do update
      set quantas = case when c.desde < now() - interval '1 day' then 1 else least(c.quantas + 1, 6) end,
          desde = case when c.desde < now() - interval '1 day' then now() else c.desde end
    returning quantas into n;
  return n <= 5;
end $$;

-- A PESSOA troca a própria senha. O servidor já conferiu a atual e já viu que a nova é outra.
--   p_vista   o embaralhado com que ele conferiu: se mudou no meio (outra troca, ou o time mandou trocar), nada muda
--   p_sessao  a sessão que pede: tem de existir ainda, e é a única que sobra
--   'trocada' | 'mudou' | 'sem_sessao' | 'inativa' | 'falta_etapa' (é do time, e a sessão não passou pela segunda etapa)
create function public.trocar_senha(p_pessoa uuid, p_vista text, p_hash text, p_sessao uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  p pessoas%rowtype;
  atual text;
begin
  select * into p from pessoas where id = p_pessoa for update;
  if not found or not p.ativo then return 'inativa'; end if;
  select encrypted_password into atual from auth.users where id = p_pessoa for update;
  if atual is distinct from p_vista then return 'mudou'; end if;
  if not exists (select 1 from auth.sessions where id = p_sessao and user_id = p_pessoa) then return 'sem_sessao'; end if;
  if not segunda_etapa_em_dia(p_pessoa, p_sessao) then return 'falta_etapa'; end if;
  perform gravar_senha(p_pessoa, p_hash, true, null);
  delete from auth.sessions where user_id = p_pessoa and id <> p_sessao;
  perform enfileirar_senha(p_pessoa);
  insert into auditoria (quem, o_que, alvo) values (p_pessoa, 'senha_trocada', jsonb_build_object('pessoa', p_pessoa));
  return 'trocada';
end $$;

-- O que mandar a um sistema agora. Nulo = nada: a pessoa não escolheu senha, ou não tem acesso e conta confirmada lá.
create function public.senha_para_o_sistema(p_pessoa uuid, p_sistema text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('senha', u.encrypted_password, 'versao', s.versao)
    from senhas s join pessoas p on p.id = s.pessoa_id join auth.users u on u.id = s.pessoa_id
    join acessos a on a.pessoa_id = s.pessoa_id and a.sistema_id = p_sistema
    join contas_ligadas c on c.pessoa_id = s.pessoa_id and c.sistema_id = p_sistema and c.estado = 'confirmada'
    where s.pessoa_id = p_pessoa and s.propria and p.ativo;
$$;

-- O sistema respondeu ao envio da senha de número p_versao. Verdadeiro = ela ainda é a que vale, e o aviso está
-- entregue. Se a pessoa trocou de novo no meio, o aviso continua na fila e leva a nova.
create function public.anotar_senha(p_pessoa uuid, p_sistema text, p_versao bigint, p_situacao text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform 1 from senhas where pessoa_id = p_pessoa and versao = p_versao and propria for update;
  if not found then return false; end if;
  insert into senhas_nos_sistemas (pessoa_id, sistema_id, versao, situacao) values (p_pessoa, p_sistema, p_versao, p_situacao)
    on conflict (pessoa_id, sistema_id) do update set versao = excluded.versao, situacao = excluded.situacao, em = now();
  update fila_avisos set entregue_em = now(), ultimo_erro = null
    where pessoa_id = p_pessoa and sistema_id = p_sistema and tipo = 'senha' and entregue_em is null;
  return true;
end $$;

-- O vigia ia mandar a senha deste aviso e não achou o que mandar (a pessoa ainda não escolheu a dela, ou não tem acesso
-- lá). Dá baixa só se isso ainda for verdade AGORA: entre uma coisa e outra ela pode ter criado a senha, que usa este
-- mesmo aviso para ir. A trava na pessoa é a mesma que trocar_senha pega. Falso = há o que mandar, e o aviso continua.
create function public.baixar_senha_sem_envio(p_aviso bigint) returns boolean
language plpgsql security definer set search_path = public as $$
declare
  a fila_avisos%rowtype;
begin
  select * into a from fila_avisos where id = p_aviso and tipo = 'senha' and entregue_em is null;
  if not found then return true; end if;
  perform 1 from pessoas where id = a.pessoa_id for update;
  if senha_para_o_sistema(a.pessoa_id, a.sistema_id) is not null then return false; end if;
  update fila_avisos set entregue_em = now(), ultimo_erro = null where id = p_aviso and entregue_em is null;
  return true;
end $$;

-- A porta do SISTEMA (com a chave dele): "nesta conta vale a senha de número p_versao" (nulo = nenhuma). Se não é a de
-- agora, o Hub a manda de novo. Um sistema só fala da senha dele, e nada aqui muda a senha de ninguém.
create function public.dizer_senha(p_sistema text, p_chave text, p_sub uuid, p_versao bigint default null) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
  if not exists (select 1 from contas_ligadas where pessoa_id = p_sub and sistema_id = p_sistema and estado = 'confirmada') then return false; end if;
  if p_versao is not null and anotar_senha(p_sub, p_sistema, p_versao, 'valendo') then return true; end if;
  -- Pedido repetido não enche a fila: se o Hub acabou de entregar, espera.
  if not exists (select 1 from fila_avisos where pessoa_id = p_sub and sistema_id = p_sistema and tipo = 'senha' and entregue_em > now() - interval '1 minute') then
    perform enfileirar_senha(p_sub, p_sistema);
  end if;
  return false;
end $$;

-- A resposta ao sistema leva também o número da senha. É o que faz um sistema perceber que a dele ficou para trás, mesmo
-- que o envio se perca.
create or replace function public.estado_da_pessoa(p_sistema text, p_chave text, p_sub uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  p  pessoas%rowtype;
  a  acessos%rowtype;
  c  contas_ligadas%rowtype;
  tem_acesso boolean;
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;

  select * into p from pessoas where id = p_sub;
  if not found then
    return jsonb_build_object('existe', false, 'ativo', false);
  end if;

  select * into a from acessos where pessoa_id = p_sub and sistema_id = p_sistema;
  tem_acesso := found;
  select * into c from contas_ligadas where pessoa_id = p_sub and sistema_id = p_sistema;

  return jsonb_build_object(
    'existe', true,
    'ativo', p.ativo and tem_acesso and coalesce(c.estado, 'recusada') <> 'recusada',
    'papel', a.papel,
    'nivel', a.nivel,
    'conta_ref', c.conta_ref,
    'estado_da_ligacao', c.estado,
    'versao', c.versao,
    'senha_versao', (select s.versao from senhas s where s.pessoa_id = p_sub),
    'nick', p.nick,
    'email_interno', (select u.email from auth.users u where u.id = p.id)
  );
end $$;

-- A ligação mudou: a resposta que havia era sobre outra conta. Se está confirmada, a conta de agora recebe a senha.
create function public.ligacao_mudou_a_senha() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    if new.conta_ref is not distinct from old.conta_ref and new.estado = old.estado then return null; end if;
  end if;
  if tg_op <> 'INSERT' then delete from senhas_nos_sistemas where pessoa_id = old.pessoa_id and sistema_id = old.sistema_id; end if;
  if tg_op <> 'DELETE' then
    if new.estado = 'confirmada' then perform enfileirar_senha(new.pessoa_id, new.sistema_id); end if;
  end if;
  return null;
end $$;
create trigger ligacao_mudou_a_senha after insert or update or delete on public.contas_ligadas
  for each row execute function public.ligacao_mudou_a_senha();

-- Para o time: onde a senha de alguém não é a do Hub, e o que falta. Vazio = tudo igual.
create function public.senhas_diferentes() returns table (pessoa_id uuid, nick text, sistema_id text, situacao text, desde timestamptz)
language sql stable security definer set search_path = public as $$
  select p.id, p.nick, c.sistema_id,
         case when not s.propria then 'falta_a_pessoa_trocar'
              when n.versao is distinct from s.versao then 'por_enviar'
              else n.situacao end,
         s.em
    from senhas s join pessoas p on p.id = s.pessoa_id
    join contas_ligadas c on c.pessoa_id = p.id and c.estado = 'confirmada'
    join acessos a on a.pessoa_id = p.id and a.sistema_id = c.sistema_id
    left join senhas_nos_sistemas n on n.pessoa_id = p.id and n.sistema_id = c.sistema_id
    where p.ativo and (n.versao is distinct from s.versao or n.situacao <> 'valendo' or not s.propria)
  union all
  select p.id, p.nick, null, 'trocada_por_fora', s.em
    from senhas s join pessoas p on p.id = s.pessoa_id join auth.users u on u.id = p.id
    where marca_da_senha(u.encrypted_password) <> s.marca
  order by 5;
$$;

-- 2. O time e a segunda etapa -----------------------------------------------------------------------------------

-- O papel que vale NESTA sessão. Exige, no banco: a sessão existe, subiu para a segunda etapa (aal2) com o aparelho que
-- um dono conferiu, e ele continua ligado. Vale na hora: tirar o papel, o aparelho ou a sessão para tudo.
create function public.papel_em_vigor() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((
    select p.papel_hub from pessoas p
      join fatores_da_equipe f on f.pessoa_id = p.id
      join auth.sessions s on s.user_id = p.id and s.factor_id = f.fator_id
      join auth.mfa_factors m on m.id = f.fator_id and m.user_id = p.id
      where p.id = auth.uid() and p.ativo and not p.trocar_senha and sem_cliente()
        and auth.jwt() ->> 'aal' = 'aal2' and s.id::text = auth.jwt() ->> 'session_id' and m.status::text = 'verified'
  ), 'nenhum');
$$;

-- É esta que as políticas de leitura e o servidor já usavam.
create or replace function public.eh_equipe() returns boolean
language sql stable security definer set search_path = public as $$
  select papel_em_vigor() in ('equipe', 'dono');
$$;
create function public.eh_dono() returns boolean
language sql stable security definer set search_path = public as $$
  select papel_em_vigor() = 'dono';
$$;

-- Papel só muda pelas funções abaixo, nem com a chave do servidor. A exceção é o primeiro dono de um Hub vazio; e nem
-- ele manda em nada antes de nomear_dono_pelo_painel conferir a segunda etapa dele.
create function public.guardar_papel() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    if new.papel_hub = old.papel_hub then return new; end if;
  elsif new.papel_hub = 'nenhum' or not exists (select 1 from pessoas where papel_hub = 'dono') then
    return new;
  end if;
  if coalesce(current_setting('hub.mudando_papel', true), '') <> '1' then
    raise exception 'Só um dono dá ou tira papel no Hub.' using errcode = 'PT403';
  end if;
  return new;
end $$;
create trigger guardar_papel before insert or update on public.pessoas
  for each row execute function public.guardar_papel();

create function public.por_papel(p_pessoa uuid, p_papel text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform set_config('hub.mudando_papel', '1', true);
  update pessoas set papel_hub = p_papel where id = p_pessoa;
  perform set_config('hub.mudando_papel', '', true);
end $$;

-- O aparelho de quem vai entrar no time, e quando foi ligado. Um só, para não haver dúvida de qual. Não muda nada: no
-- painel, serve para ver a hora antes de nomear_dono_pelo_painel.
create function public.aparelho_da_pessoa(p_pessoa uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  n int;
begin
  if not exists (select 1 from pessoas where id = p_pessoa and ativo and not trocar_senha) then
    raise exception 'A pessoa está inativa ou ainda não trocou a senha provisória.' using errcode = 'PT409';
  end if;
  select count(*) into n from auth.mfa_factors where user_id = p_pessoa and status::text = 'verified';
  if n <> 1 then
    raise exception 'A pessoa precisa ter uma segunda etapa ligada, e só uma (tem %).', n using errcode = 'PT409';
  end if;
  return (select jsonb_build_object('fator_id', id, 'segunda_etapa_ligada_em', created_at) from auth.mfa_factors where user_id = p_pessoa and status::text = 'verified');
end $$;

create function public.autorizar_fator(p_pessoa uuid, p_por uuid) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
  a jsonb := aparelho_da_pessoa(p_pessoa);
begin
  insert into fatores_da_equipe (pessoa_id, fator_id, autorizado_por) values (p_pessoa, (a ->> 'fator_id')::uuid, p_por)
    on conflict (pessoa_id) do update set fator_id = excluded.fator_id, autorizado_por = excluded.autorizado_por, em = now();
  return (a ->> 'segunda_etapa_ligada_em')::timestamptz;
end $$;

-- ANTES de dar o papel, o dono vê quando a pessoa ligou a segunda etapa, e confere com ela, por outro meio, que foi ela.
-- Quem tivesse só a senha dela poderia ter ligado o próprio aparelho antes.
create function public.conferir_aparelho(p_pessoa uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not eh_dono() then raise exception 'Só um dono dá ou tira papel no Hub.' using errcode = 'PT403'; end if;
  return aparelho_da_pessoa(p_pessoa) || (select jsonb_build_object('papel', papel_hub) from pessoas where id = p_pessoa);
end $$;

-- Só um dono, na sessão dele. p_fator: o aparelho que conferir_aparelho mostrou. Sem ele, ou se a pessoa ligou outro no
-- meio, ninguém é promovido.
create function public.mudar_papel(p_pessoa uuid, p_papel text, p_fator uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  em timestamptz;
  a  jsonb;
begin
  if not eh_dono() then raise exception 'Só um dono dá ou tira papel no Hub.' using errcode = 'PT403'; end if;
  if p_pessoa = auth.uid() then raise exception 'Outro dono muda o seu papel.' using errcode = 'PT409'; end if;
  if p_papel is null or p_papel not in ('nenhum','equipe','dono') then raise exception 'Papel desconhecido.' using errcode = 'PT400'; end if;
  perform 1 from pessoas where id = p_pessoa for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'PT404'; end if;
  if p_papel = 'nenhum' then delete from fatores_da_equipe where pessoa_id = p_pessoa;
  else
    a := aparelho_da_pessoa(p_pessoa);
    if p_fator is distinct from (a ->> 'fator_id')::uuid then
      raise exception 'Nada mudou: confira antes com a pessoa quando ela ligou a segunda etapa.' using errcode = 'PT409';
    end if;
    em := autorizar_fator(p_pessoa, auth.uid());
  end if;
  perform por_papel(p_pessoa, p_papel);
  insert into auditoria (quem, o_que, alvo) values (auth.uid(), 'papel', jsonb_build_object('pessoa', p_pessoa, 'papel', p_papel));
  return jsonb_build_object('papel', p_papel, 'segunda_etapa_ligada_em', em);
end $$;

-- Alguém do time perdeu o celular. Um dono tira a segunda etapa, e a pessoa SAI do time: volta a entrar como jogador,
-- liga o aparelho novo, e um dono dá o papel de novo depois de conferir com ela. Sem isso, "perdi o celular" seria um
-- jeito de entrar no time só com a senha. Devolve os aparelhos que o servidor tem de tirar no Auth.
create function public.tirar_segunda_etapa(p_pessoa uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not eh_dono() then raise exception 'Só um dono tira a segunda etapa de alguém.' using errcode = 'PT403'; end if;
  if p_pessoa = auth.uid() then raise exception 'Outro dono tira a sua.' using errcode = 'PT409'; end if;
  perform 1 from pessoas where id = p_pessoa for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'PT404'; end if;
  delete from fatores_da_equipe where pessoa_id = p_pessoa;
  perform por_papel(p_pessoa, 'nenhum');
  delete from auth.sessions where user_id = p_pessoa;
  insert into auditoria (quem, o_que, alvo) values (auth.uid(), 'segunda_etapa_tirada', jsonb_build_object('pessoa', p_pessoa));
  return (select coalesce(jsonb_agg(id), '[]'::jsonb) from auth.mfa_factors where user_id = p_pessoa);
end $$;

-- O primeiro dono, e o dono único que perdeu o celular. Só quem administra o banco roda (no painel do Supabase): nenhuma
-- chave de aplicação alcança. A pessoa entra como jogador e liga a segunda etapa antes.
create function public.nomear_dono_pelo_painel(p_pessoa uuid) returns text
language plpgsql security definer set search_path = public as $$
begin
  perform autorizar_fator(p_pessoa, null);
  perform por_papel(p_pessoa, 'dono');
  insert into auditoria (quem, o_que, alvo) values (null, 'dono_pelo_painel', jsonb_build_object('pessoa', p_pessoa));
  return 'dono';
end $$;

-- O time manda alguém trocar a senha. Com p_hash (quem esqueceu), ela passa a ser uma provisória. Nos dois casos a senha
-- de antes para de abrir a reserva dos sistemas assim que eles souberem, e a pessoa não pode voltar para ela.
create function public.exigir_troca_de_senha(p_pessoa uuid, p_hash text default null) returns text
language plpgsql security definer set search_path = public as $$
declare
  p     pessoas%rowtype;
  atual text;
begin
  if not eh_equipe() then raise exception 'Só o time.' using errcode = 'PT403'; end if;
  if p_pessoa = auth.uid() then raise exception 'Troque a sua pela página da sua conta.' using errcode = 'PT409'; end if;
  select * into p from pessoas where id = p_pessoa for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'PT404'; end if;
  if p.papel_hub <> 'nenhum' and not eh_dono() then raise exception 'Só um dono mexe na conta de alguém do time.' using errcode = 'PT403'; end if;
  select encrypted_password into atual from auth.users where id = p_pessoa for update;
  perform gravar_senha(p_pessoa, coalesce(p_hash, atual), false, coalesce((select proibida from senhas where pessoa_id = p_pessoa and not propria), atual));
  delete from auth.sessions where user_id = p_pessoa;
  -- O sistema olha a pessoa de novo e descobre que a senha de lá venceu.
  insert into fila_avisos (sistema_id, pessoa_id, tipo) select sistema_id, pessoa_id, 'mudanca' from acessos where pessoa_id = p_pessoa;
  insert into auditoria (quem, o_que, alvo) values (auth.uid(), 'troca_exigida', jsonb_build_object('pessoa', p_pessoa, 'provisoria', p_hash is not null));
  return 'exigida';
end $$;

-- 2b. A auditoria, para gente ler ---------------------------------------------------------------------------------

-- Quem escreve não apaga nem corrige: nem a chave do servidor.
revoke update, delete, truncate on public.auditoria from service_role;

-- Para o time, na sessão dele: quem fez o quê, com quem. Os nicks são os de agora; de quem saiu do Hub fica o número.
create function public.ler_auditoria(p_limite int default 200) returns table (em timestamptz, quem text, o_que text, com_quem text, alvo jsonb)
language plpgsql stable security definer set search_path = public as $$
begin
  if not eh_equipe() then raise exception 'Só o time.' using errcode = 'PT403'; end if;
  return query select a.em, coalesce(q.nick, a.quem::text, 'painel do banco'), a.o_que, coalesce(p.nick, a.alvo ->> 'nick', a.alvo ->> 'pessoa'), a.alvo
    from auditoria a left join pessoas q on q.id = a.quem left join pessoas p on p.id::text = a.alvo ->> 'pessoa'
    order by a.id desc limit least(greatest(coalesce(p_limite, 200), 1), 1000);
end $$;

-- Para a PRÓPRIA pessoa: o que aconteceu com a senha dela nos últimos 30 dias. É como ela descobre que alguém da equipe
-- pôs uma provisória que ela não pediu. Ninguém dispensa o aviso: quem entrasse no lugar dela o faria sumir.
create function public.historico_da_minha_senha() returns table (em timestamptz, o_que text)
language sql stable security definer set search_path = public as $$
  select a.em, case when a.o_que = 'senha_trocada' then 'trocada' when (a.alvo ->> 'provisoria')::boolean then 'provisoria' else 'exigida' end
    from auditoria a
    where sem_cliente() and a.o_que in ('senha_trocada', 'troca_exigida') and a.alvo ->> 'pessoa' = auth.uid()::text and a.em > now() - interval '30 days'
    order by a.id desc limit 20;
$$;

-- 3. Quem executa o quê ----------------------------------------------------------------------------------------

revoke execute on function public.marca_da_senha(text), public.guardar_senha(), public.enfileirar_senha(uuid, text),
  public.gravar_senha(uuid, text, boolean, text), public.segunda_etapa_em_dia(uuid, uuid), public.senha_para_conferir(uuid, uuid), public.pode_comparar_senha(uuid, boolean), public.trocar_senha(uuid, text, text, uuid),
  public.senha_para_o_sistema(uuid, text), public.anotar_senha(uuid, text, bigint, text), public.baixar_senha_sem_envio(bigint), public.dizer_senha(text, text, uuid, bigint),
  public.ligacao_mudou_a_senha(), public.senhas_diferentes(), public.papel_em_vigor(), public.eh_dono(), public.guardar_papel(),
  public.por_papel(uuid, text), public.aparelho_da_pessoa(uuid), public.autorizar_fator(uuid, uuid), public.conferir_aparelho(uuid),
  public.mudar_papel(uuid, text, uuid), public.tirar_segunda_etapa(uuid), public.nomear_dono_pelo_painel(uuid), public.exigir_troca_de_senha(uuid, text),
  public.ler_auditoria(int), public.historico_da_minha_senha()
  from public, anon, authenticated, service_role;

-- Com o token da própria pessoa: cada uma confere, por dentro, a segunda etapa e o papel.
grant execute on function public.papel_em_vigor(), public.eh_dono(), public.conferir_aparelho(uuid), public.mudar_papel(uuid, text, uuid),
  public.tirar_segunda_etapa(uuid), public.exigir_troca_de_senha(uuid, text), public.ler_auditoria(int), public.historico_da_minha_senha() to authenticated;
grant execute on function public.senha_para_conferir(uuid, uuid), public.pode_comparar_senha(uuid, boolean), public.trocar_senha(uuid, text, text, uuid), public.senha_para_o_sistema(uuid, text),
  public.anotar_senha(uuid, text, bigint, text), public.baixar_senha_sem_envio(bigint), public.senhas_diferentes() to service_role;
-- A porta dos sistemas não exige sessão; exige a chave do sistema.
grant execute on function public.dizer_senha(text, text, uuid, bigint) to anon, authenticated, service_role;
