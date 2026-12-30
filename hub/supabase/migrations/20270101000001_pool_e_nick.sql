-- Prova de conceito · o Hub guarda a pool e o nick de cada pessoa, e os repassa aos sistemas ligados. Só no Hub.
-- Só dados fictícios; não usar em produção. Vem DEPOIS das outras migrações, que não mudam.
--
--   1. cada pessoa tem uma pool só, da lista do Hub. Uma tabela diz qual é a pool equivalente em cada sistema, pelo
--      identificador dela lá, nunca pelo nome;
--   2. "o Hub ainda não manda nisto" é uma resposta própria, e é o padrão, separada para a pool e para o nick. "Sem pool" só
--      existe quando alguém escolheu;
--   3. só um dono muda a pool ou o nick, e nunca os próprios. Quem segura é o banco: nem a chave do servidor grava;
--   4. o aviso ao sistema é o de sempre ("olhe esta pessoa"), sem o valor. Ele pergunta, e recebe um número que só cresce;
--   5. o nick é o login do Hub: ele não é trocado por uma cópia, e um nick que já foi de alguém não vai para outra pessoa.

-- 1. Tabelas -----------------------------------------------------------------------------------------------------

create table public.pools (
  id        bigint generated always as identity primary key,
  nome      text not null check (nome = btrim(nome) and char_length(nome) between 1 and 60 and nome !~ '[[:cntrl:]]'),
  ativa     boolean not null default true,   -- falso = ninguém novo entra nela; quem está fica
  criada_em timestamptz not null default now()
);
create unique index pools_nome_unico on public.pools (lower(nome));

-- Qual é a pool do Hub em cada sistema. `ref` é o identificador dela lá.
create table public.pools_nos_sistemas (
  pool_id    bigint not null references public.pools (id),
  sistema_id text not null references public.sistemas (id),
  ref        text not null check (ref ~ '^[A-Za-z0-9_-]{1,64}$'),
  primary key (pool_id, sistema_id),
  unique (sistema_id, ref)
);

-- O sistema em que a pool e o nick moravam antes do Hub: o único de onde uma cópia é aceita, e o único que, quando a pessoa
-- sai do grupo, faz o Hub deixar de mandar. Vazia, nada disso acontece: definir a origem é o primeiro passo da instalação. Só quem
-- administra o painel escreve aqui.
create table public.origem_do_cadastro (
  id         boolean primary key default true check (id),
  sistema_id text not null references public.sistemas (id)
);

alter table public.pessoas
  add column pool_id           bigint references public.pools (id),
  add column pool_manda_desde  timestamptz,                      -- nulo = o Hub ainda não manda na pool desta pessoa
  add column nick_manda_desde  timestamptz,                      -- nulo = nem no nick: os sistemas não mexem no de lá
  add column pool_por_dono     boolean not null default false,   -- foi um dono que fez ESTA troca de pool?
  add column copia_feita       boolean not null default false,   -- o Hub já mandou, ou já copiou: sozinho, nunca mais. Não se apaga
  add column cadastro_versao   bigint not null default 0,        -- cresce a cada mudança de pool ou nick
  add column cadastro_mudou_em timestamptz,
  add constraint pessoas_pool_so_quando_manda check (pool_manda_desde is not null or (pool_id is null and not pool_por_dono));

-- Todo nick que alguém já teve. O velho pode ter deixado permissão para trás num sistema, e o endereço interno da conta nasceu
-- dele. Pessoa apagada depois de ter usado um sistema: o nick continua guardado.
create table public.nicks_usados (
  nick      text primary key check (nick = lower(nick)),
  pessoa_id uuid references public.pessoas (id) on delete set null,
  desde     timestamptz not null default now()
);
insert into public.nicks_usados (nick, pessoa_id) select lower(nick), id from public.pessoas;

-- A última resposta de cada sistema: o que ele fez com o cadastro de número `versao`.
create table public.cadastros_nos_sistemas (
  pessoa_id  uuid not null references public.pessoas (id) on delete cascade,
  sistema_id text not null references public.sistemas (id),
  versao     bigint not null,
  situacao   text not null check (situacao in ('aplicado','nick_repetido','nick_reservado','pool_sem_par','pool_nao_existe','precisa_de_dono','sem_perfil','ainda_nao_virou','antigo','nao_usa')),
  em         timestamptz not null default now(),
  primary key (pessoa_id, sistema_id)
);

-- Quem acabou de virar no sistema-origem pela primeira vez: falta trazer a pool de lá. Só o próprio banco põe alguém aqui, e nunca
-- quem tem pessoas.copia_feita.
create table public.cadastros_a_copiar (
  pessoa_id uuid primary key references public.pessoas (id) on delete cascade,
  desde     timestamptz not null default now()
);

alter table public.pools                  enable row level security;
alter table public.pools_nos_sistemas     enable row level security;
alter table public.origem_do_cadastro     enable row level security;
alter table public.nicks_usados           enable row level security;
alter table public.cadastros_nos_sistemas enable row level security;
alter table public.cadastros_a_copiar     enable row level security;
-- Sem política e sem permissão: tudo passa pelas funções daqui. A chave do servidor também não lê nem grava nelas.
revoke all on public.pools, public.pools_nos_sistemas, public.origem_do_cadastro, public.nicks_usados, public.cadastros_nos_sistemas, public.cadastros_a_copiar
  from anon, authenticated, service_role;

-- 2. O que o banco faz sozinho -------------------------------------------------------------------------------------

-- Quem nasce não tem pool nem ordem nenhuma: a chave do servidor cadastra, e só.
create function public.cadastro_nasce_vazio() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.pool_id, new.pool_manda_desde, new.nick_manda_desde) is distinct from (null::bigint, null::timestamptz, null::timestamptz) or new.cadastro_versao <> 0 then
    raise exception 'A pool de quem é novo é escolhida depois, por um dono.' using errcode = 'PT403';
  end if;
  return new;
end $$;
create trigger cadastro_nasce_vazio before insert on public.pessoas for each row execute function public.cadastro_nasce_vazio();

-- Um nick que já foi de alguém não vai para outra pessoa. Voltar ao próprio nick de antes pode.
create function public.guardar_nick() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into nicks_usados (nick, pessoa_id) values (lower(new.nick), new.id) on conflict (nick) do nothing;
  if not exists (select 1 from nicks_usados where nick = lower(new.nick) and pessoa_id = new.id) then
    raise exception 'Esse nick já foi de outra pessoa.' using errcode = 'unique_violation', hint = 'nick_ocupado';
  end if;
  return null;
end $$;
create trigger guardar_nick after insert or update of nick on public.pessoas for each row execute function public.guardar_nick();

-- Pessoa apagada que nunca foi ligada a sistema nenhum: o nick dela não deixou nada para trás, e volta a ficar livre. É o que
-- deixa refazer um cadastro errado.
create function public.soltar_nick_sem_uso() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from contas_ligadas where pessoa_id = old.id)
     and not exists (select 1 from auditoria where o_que = 'ligacao' and alvo ->> 'pessoa' = old.id::text) then
    delete from nicks_usados where pessoa_id = old.id;
  end if;
  return old;
end $$;
create trigger soltar_nick_sem_uso before delete on public.pessoas for each row execute function public.soltar_nick_sem_uso();

-- Mudou a pool, o nick ou quem manda neles, por onde for: número novo e um aviso a cada sistema da pessoa. O número é a hora em
-- milissegundos, ou um a mais que o anterior, como na senha: continua crescendo depois de restaurar uma cópia do Hub.
-- E a marca: se o Hub manda, ou mandava, em algo desta pessoa, fica anotado para sempre. É o que faz a cópia sozinha ser uma só, por
-- mais que ela saia do grupo e volte, ou que a ligação seja desfeita e refeita.
create function public.cadastro_mudou() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.copia_feita := old.copia_feita or new.copia_feita or coalesce(new.pool_manda_desde, new.nick_manda_desde, old.pool_manda_desde, old.nick_manda_desde) is not null;
  if (new.nick, new.pool_id, new.pool_manda_desde, new.pool_por_dono, new.nick_manda_desde, new.cadastro_versao)
     is not distinct from (old.nick, old.pool_id, old.pool_manda_desde, old.pool_por_dono, old.nick_manda_desde, old.cadastro_versao) then
    return new;
  end if;
  new.cadastro_versao := greatest(floor(extract(epoch from clock_timestamp()) * 1000)::bigint, old.cadastro_versao + 1);
  new.cadastro_mudou_em := now();
  insert into fila_avisos (sistema_id, pessoa_id, tipo)
    select c.sistema_id, new.id, 'mudanca' from contas_ligadas c join acessos a using (pessoa_id, sistema_id)
    where c.pessoa_id = new.id and c.estado = 'confirmada';
  return new;
end $$;
create trigger cadastro_mudou before update on public.pessoas for each row execute function public.cadastro_mudou();

create function public.origem() returns text
language sql stable security definer set search_path = public as $$ select sistema_id from origem_do_cadastro $$;

-- O Hub deixa de mandar na pool e no nick desta pessoa. Nos sistemas nada muda: cada um fica com o valor que tem.
create function public.parar_de_mandar(p_pessoa uuid, p_sistema text, p_porque text) returns void
language plpgsql security definer set search_path = public as $$
declare
  p pessoas%rowtype;
begin
  delete from cadastros_a_copiar where pessoa_id = p_pessoa;
  select * into p from pessoas where id = p_pessoa for update;
  if not found or (p.pool_manda_desde is null and p.nick_manda_desde is null) then return; end if;
  update pessoas set pool_id = null, pool_manda_desde = null, pool_por_dono = false, nick_manda_desde = null where id = p_pessoa;
  insert into auditoria (quem, o_que, alvo) values (auth.uid(), 'cadastro_solto',
    jsonb_build_object('pessoa', p_pessoa, 'sistema', p_sistema, 'pool', (select nome from pools where id = p.pool_id), 'porque', p_porque));
end $$;

-- Outra conta: a primeira entrada ainda não aconteceu nela.
create function public.conta_nova_entra_de_novo() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.conta_ref is not null and new.conta_ref is distinct from old.conta_ref then new.ligado_em := null; end if;
  return new;
end $$;
create trigger conta_nova_entra_de_novo before update on public.contas_ligadas for each row execute function public.conta_nova_entra_de_novo();

create function public.ligacao_mudou_o_cadastro() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' or new.conta_ref is distinct from old.conta_ref then
    delete from cadastros_nos_sistemas where pessoa_id = old.pessoa_id and sistema_id = old.sistema_id;
    -- A pool pode ter vindo da conta errada: ela não segue para a certa.
    if old.conta_ref is not null and old.sistema_id = origem() then perform parar_de_mandar(old.pessoa_id, old.sistema_id, 'ligacao'); end if;
    return null;
  end if;
  -- A pessoa entrou pelo Hub neste sistema: pela primeira vez, ou de volta. Na volta ninguém copia sozinho: ela aparece em "Trazer",
  -- e um dono confirma. Senão, quem controla o sistema-origem, ou desfaz e refaz a ligação, mudaria a pool dela em todos os outros.
  if old.ligado_em is null and new.ligado_em is not null then
    if new.sistema_id = origem() then
      insert into cadastros_a_copiar (pessoa_id) select id from pessoas where id = new.pessoa_id and not copia_feita
        on conflict (pessoa_id) do nothing;
    end if;
    insert into fila_avisos (sistema_id, pessoa_id, tipo)
      select new.sistema_id, id, 'mudanca' from pessoas where id = new.pessoa_id and (pool_manda_desde is not null or nick_manda_desde is not null);
  end if;
  return null;
end $$;
create trigger ligacao_mudou_o_cadastro after update or delete on public.contas_ligadas for each row execute function public.ligacao_mudou_o_cadastro();

-- A mesma de antes, prendendo a linha da pessoa ANTES da ligação, como fazem todas as outras (exigir_poder_sobre, cadastro_saiu). Em
-- ordem contrária, a entrada e a saída da mesma pessoa, juntas, ficariam uma esperando a outra.
create or replace function public.avisar_ligacao(p_sistema text, p_chave text, p_sub uuid, p_conta_ref text, p_entrou boolean default false)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  c contas_ligadas%rowtype;
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
  perform 1 from pessoas where id = p_sub for update;
  select * into c from contas_ligadas where pessoa_id = p_sub and sistema_id = p_sistema for update;
  if not found or c.estado = 'recusada' or coalesce(p_conta_ref, '') = '' then
    return false;
  end if;
  if c.estado = 'a_criar' and c.conta_ref is null and not p_entrou then
    update contas_ligadas set conta_ref = p_conta_ref, estado = 'confirmada'
      where pessoa_id = p_sub and sistema_id = p_sistema;
    return true;
  end if;
  if c.estado = 'confirmada' and c.conta_ref = p_conta_ref then
    if p_entrou then
      update contas_ligadas set ligado_em = coalesce(ligado_em, now())
        where pessoa_id = p_sub and sistema_id = p_sistema;
    end if;
    return true;
  end if;
  return false;
end $$;

-- 3. As portas dos sistemas ----------------------------------------------------------------------------------------

-- O que um sistema ouve sobre a pool e o nick de alguém. Nulo = a pessoa não tem acesso e conta confirmada nele. Nome e valor só
-- saem quando o Hub manda.
--   pool.situacao  'tem' (com o ref dela lá) | 'sem_par' (falta dizer a equivalente) | 'sem_pool' (alguém escolheu)
--   dita           o que este sistema já respondeu sobre este mesmo número. Nulo = ainda nada
create function public.cadastro_para_o_sistema(p_pessoa uuid, p_sistema text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
      'versao', p.cadastro_versao,
      'nick', case when p.nick_manda_desde is null then '{"manda": false}'::jsonb else jsonb_build_object('manda', true, 'valor', p.nick) end,
      'pool', case when p.pool_manda_desde is null then '{"manda": false}'::jsonb
                   when p.pool_id is null then jsonb_build_object('manda', true, 'situacao', 'sem_pool', 'por_dono', p.pool_por_dono)
                   when x.ref is null then '{"manda": true, "situacao": "sem_par"}'::jsonb
                   else jsonb_build_object('manda', true, 'situacao', 'tem', 'ref', x.ref, 'nome', o.nome, 'por_dono', p.pool_por_dono) end,
      'dita', (select n.situacao from cadastros_nos_sistemas n where n.pessoa_id = p.id and n.sistema_id = p_sistema and n.versao = p.cadastro_versao))
    from pessoas p
    join acessos a on a.pessoa_id = p.id and a.sistema_id = p_sistema
    join contas_ligadas c on c.pessoa_id = p.id and c.sistema_id = p_sistema and c.estado = 'confirmada'
    left join pools o on o.id = p.pool_id
    left join pools_nos_sistemas x on x.pool_id = p.pool_id and x.sistema_id = p_sistema
    where p.id = p_pessoa;
$$;

-- A mesma de antes, com o cadastro.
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
    'email_interno', (select u.email from auth.users u where u.id = p.id),
    'cadastro', cadastro_para_o_sistema(p_sub, p_sistema)
  );
end $$;

-- O sistema conta o que fez com o cadastro de número p_versao. Falso = já não é o de agora: há um aviso mais novo a caminho.
create function public.dizer_cadastro(p_sistema text, p_chave text, p_sub uuid, p_versao bigint, p_situacao text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
  perform 1 from pessoas where id = p_sub and cadastro_versao = p_versao for update;
  if not found or cadastro_para_o_sistema(p_sub, p_sistema) is null then return false; end if;
  insert into cadastros_nos_sistemas (pessoa_id, sistema_id, versao, situacao) values (p_sub, p_sistema, p_versao, p_situacao)
    on conflict (pessoa_id, sistema_id) do update set versao = excluded.versao, situacao = excluded.situacao, em = now();
  return true;
end $$;

-- A pessoa saiu do grupo do Hub naquele sistema: quem manda no nick e na pool, lá, volta a ser ele. Se é o sistema-origem, o
-- Hub também deixa de mandar, em todos: na volta, vale o que estiver lá, e não o que o Hub guardava. Se não é, ou se nenhuma origem
-- foi definida, o Hub continua mandando.
-- Devolve o número até onde tudo o que o Hub disse antes já não vale. Nulo = o Hub não conhece a pessoa.
create function public.cadastro_saiu(p_sistema text, p_chave text, p_sub uuid) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v bigint;
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
  perform 1 from pessoas where id = p_sub for update;
  if not found then return null; end if;
  update contas_ligadas set ligado_em = null where pessoa_id = p_sub and sistema_id = p_sistema and ligado_em is not null;
  if not found then return (select cadastro_versao - 1 from pessoas where id = p_sub); end if;   -- já sabia, ou nunca entrou
  delete from cadastros_nos_sistemas where pessoa_id = p_sub and sistema_id = p_sistema;
  if origem() = p_sistema then perform parar_de_mandar(p_sub, p_sistema, 'grupo'); end if;
  update pessoas set cadastro_versao = cadastro_versao + 1 where id = p_sub returning cadastro_versao - 1 into v;
  return v;
end $$;

-- 4. Só um dono ----------------------------------------------------------------------------------------------------

create function public.exigir_dono() returns void
language plpgsql security definer set search_path = public as $$
begin
  if not eh_dono() then raise exception 'Só um dono muda a pool e o nick.' using errcode = 'PT403'; end if;
end $$;

-- E nunca em si. Segura a linha da pessoa.
create function public.exigir_dono_sobre(p_pessoa uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform exigir_dono();
  if p_pessoa = auth.uid() then raise exception 'Ninguém muda a própria pool nem o próprio nick. Peça a outro dono.' using errcode = 'PT409', hint = 'a_propria'; end if;
  perform 1 from pessoas where id = p_pessoa for update;
  if not found then raise exception 'Pessoa não encontrada.' using errcode = 'PT404'; end if;
end $$;

-- A pessoa já entrou pelo Hub? Até ela entrar no sistema-origem, quem manda é ele. Sem conta lá, vale qualquer outro.
create function public.cadastro_liberado(p_pessoa uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select c.ligado_em is not null from contas_ligadas c where c.pessoa_id = p_pessoa and c.sistema_id = origem() and c.estado <> 'recusada'),
                  exists (select 1 from contas_ligadas c where c.pessoa_id = p_pessoa and c.estado = 'confirmada' and c.ligado_em is not null));
$$;

-- p_pool nulo = sem pool, escolhido. A mesma de agora só muda algo se ela tinha vindo do sistema: passa a ser escolha de um dono,
-- que é o que um sistema pede de quem cuida de uma pool. p_versao: o número que o dono viu na página; mudou no meio, nada acontece.
create function public.trocar_pool(p_pessoa uuid, p_pool bigint, p_versao bigint) returns void
language plpgsql security definer set search_path = public as $$
declare
  p    pessoas%rowtype;
  para text;
begin
  perform exigir_dono_sobre(p_pessoa);
  select * into p from pessoas where id = p_pessoa;
  if p.cadastro_versao is distinct from p_versao then raise exception 'O cadastro desta pessoa mudou. Nada foi feito agora.' using errcode = 'PT409', hint = 'mudou'; end if;
  if not cadastro_liberado(p_pessoa) then raise exception 'Esta pessoa ainda não entrou pelo Hub: a pool dela é a do sistema.' using errcode = 'PT409', hint = 'ainda_nao_entrou'; end if;
  if p.pool_manda_desde is not null and p.pool_por_dono and p.pool_id is not distinct from p_pool then raise exception 'Ela já está assim. Nada mudou.' using errcode = 'PT409', hint = 'ja_tem'; end if;
  if p_pool is not null then
    select nome into para from pools where id = p_pool and ativa for share;
    if not found then raise exception 'Essa pool não existe ou não recebe mais ninguém.' using errcode = 'PT409', hint = 'pool_fechada'; end if;
  end if;
  update pessoas set pool_id = p_pool, pool_manda_desde = coalesce(pool_manda_desde, now()), pool_por_dono = true where id = p_pessoa;
  perform anotar_ato('pool', jsonb_build_object('pessoa', p_pessoa, 'de', (select nome from pools where id = p.pool_id), 'para', para, 'mandava', p.pool_manda_desde is not null));
end $$;

-- Trocar o nick muda como a pessoa entra no Hub. Os sistemas dela só passam a segui-lo se ela já entrou por ele. Pedir o nick que
-- ela já tem, quando o Hub ainda não manda nele, é escolher que esse fica valendo em todos.
create function public.trocar_nick(p_pessoa uuid, p_nick text, p_versao bigint) returns void
language plpgsql security definer set search_path = public as $$
declare
  p     pessoas%rowtype;
  segue boolean;
begin
  perform exigir_dono_sobre(p_pessoa);
  if p_nick is null or p_nick !~ '^[A-Za-z0-9_.-]{3,30}$' then raise exception 'Nick fora do formato.' using errcode = 'PT400', hint = 'formato'; end if;
  select * into p from pessoas where id = p_pessoa;
  if p.cadastro_versao is distinct from p_versao then raise exception 'O cadastro desta pessoa mudou. Nada foi feito agora.' using errcode = 'PT409', hint = 'mudou'; end if;
  segue := cadastro_liberado(p_pessoa);
  if p.nick = p_nick and (p.nick_manda_desde is not null or not segue) then raise exception 'Ela já tem esse nick. Nada mudou.' using errcode = 'PT409', hint = 'ja_tem'; end if;
  begin
    update pessoas set nick = p_nick, nick_manda_desde = case when segue then coalesce(nick_manda_desde, now()) else nick_manda_desde end where id = p_pessoa;
  exception when unique_violation then
    raise exception 'Esse nick é, ou já foi, de outra pessoa.' using errcode = 'PT409', hint = 'nick_ocupado';
  end;
  perform anotar_ato('nick', jsonb_build_object('pessoa', p_pessoa, 'de', p.nick, 'para', p_nick));
end $$;

-- Um sistema recusou, ou alguém mexeu por fora lá: o mesmo cadastro vai de novo, com número novo.
create function public.mandar_cadastro_de_novo(p_pessoa uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform exigir_dono_sobre(p_pessoa);
  update pessoas set cadastro_versao = cadastro_versao + 1 where id = p_pessoa and (pool_manda_desde is not null or nick_manda_desde is not null);
  if not found then raise exception 'O Hub ainda não manda na pool nem no nick desta pessoa.' using errcode = 'PT409', hint = 'nao_manda'; end if;
  perform anotar_ato('cadastro_de_novo', jsonb_build_object('pessoa', p_pessoa));
end $$;

-- A lista de pools e a equivalência.
create function public.criar_pool(p_nome text) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  n bigint;
begin
  perform exigir_dono();
  begin
    insert into pools (nome) values (btrim(p_nome)) returning id into n;
  exception
    when unique_violation then raise exception 'Já há uma pool com esse nome.' using errcode = 'PT409', hint = 'nome_repetido';
    when check_violation or not_null_violation then raise exception 'O nome da pool vai de 1 a 60 letras.' using errcode = 'PT400', hint = 'nome';
  end;
  perform anotar_ato('pool_criada', jsonb_build_object('pool', btrim(p_nome)));
  return n;
end $$;

create function public.mudar_pool(p_id bigint, p_nome text, p_ativa boolean) returns void
language plpgsql security definer set search_path = public as $$
declare
  o pools%rowtype;
begin
  perform exigir_dono();
  select * into o from pools where id = p_id for update;
  if not found then raise exception 'Pool não encontrada.' using errcode = 'PT404'; end if;
  if (o.nome, o.ativa) is not distinct from (btrim(p_nome), p_ativa) then return; end if;
  begin
    update pools set nome = btrim(p_nome), ativa = p_ativa where id = p_id;
  exception
    when unique_violation then raise exception 'Já há uma pool com esse nome.' using errcode = 'PT409', hint = 'nome_repetido';
    when check_violation or not_null_violation then raise exception 'O nome da pool vai de 1 a 60 letras.' using errcode = 'PT400', hint = 'nome';
  end;
  perform anotar_ato('pool_mudou', jsonb_build_object('pool', btrim(p_nome), 'antes', o.nome, 'ativa', p_ativa));
end $$;

-- p_ref nulo = desfaz o par. p_vista: o par que o dono viu. Todos da pool que usam o sistema são avisados; devolve quantos.
create function public.ligar_pool(p_pool bigint, p_sistema text, p_ref text, p_vista text) returns int
language plpgsql security definer set search_path = public as $$
declare
  antes text;
  n     int;
begin
  perform exigir_dono();
  perform 1 from pools where id = p_pool for update;
  if not found or not exists (select 1 from sistemas where id = p_sistema) then raise exception 'Pool ou sistema não encontrado.' using errcode = 'PT404'; end if;
  select ref into antes from pools_nos_sistemas where pool_id = p_pool and sistema_id = p_sistema;
  if antes is distinct from p_vista then raise exception 'O par desta pool mudou. Nada foi feito agora.' using errcode = 'PT409', hint = 'mudou'; end if;
  if antes is not distinct from p_ref then return 0; end if;
  delete from pools_nos_sistemas where pool_id = p_pool and sistema_id = p_sistema;
  if p_ref is not null then
    begin
      insert into pools_nos_sistemas (pool_id, sistema_id, ref) values (p_pool, p_sistema, p_ref);
    exception
      when unique_violation then raise exception 'Essa pool de lá já é o par de outra.' using errcode = 'PT409', hint = 'par_ocupado';
      when check_violation then raise exception 'Identificador de pool inválido.' using errcode = 'PT400', hint = 'ref';
    end;
  end if;
  update pessoas p set cadastro_versao = cadastro_versao + 1 where p.pool_id = p_pool and cadastro_para_o_sistema(p.id, p_sistema) is not null;
  get diagnostics n = row_count;
  perform anotar_ato('pool_ligada', jsonb_build_object('pool', (select nome from pools where id = p_pool), 'sistema', p_sistema, 'de', antes, 'para', p_ref, 'pessoas', n));
  return n;
end $$;

-- 5. A cópia inicial, do sistema-origem ---------------------------------------------------------------------------
-- Só grava onde o Hub AINDA não manda: a segunda vez não faz nada. A pool, se ela tem par na lista do Hub. O nick, só se já é o
-- mesmo: diferente, quem decide é um dono, com trocar_nick. Quem busca o valor é o servidor do Hub; nenhum sistema o empurra.
create function public.copiar_cadastro(p_pessoa uuid, p_conta text, p_ref text, p_nick text, p_por_dono boolean) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  p     pessoas%rowtype;
  o     pools%rowtype;
  dpool text;
  dnick text;
begin
  select * into p from pessoas where id = p_pessoa for update;
  if not exists (select 1 from contas_ligadas c join acessos a using (pessoa_id, sistema_id) where c.pessoa_id = p_pessoa and c.sistema_id = origem()
                   and c.estado = 'confirmada' and c.ligado_em is not null and c.conta_ref = conta_na_forma_padrao(p_conta)) then
    raise exception 'Esta pessoa ainda não entrou pelo Hub no sistema-origem, ou a conta ligada mudou.' using errcode = 'PT409', hint = 'outra_conta';
  end if;
  select x.* into o from pools x join pools_nos_sistemas s on s.pool_id = x.id where s.sistema_id = origem() and s.ref = p_ref;
  dpool := case when p.pool_manda_desde is not null then 'ja_manda' when p_ref is null then 'sem_pool' when o.id is null then 'sem_par' else 'copiada' end;
  dnick := case when p.nick_manda_desde is not null then 'ja_manda' when p_nick is null then 'sem_nick' when lower(p_nick) <> lower(p.nick) then 'diferente' else 'igual' end;
  if dpool = 'copiada' or dnick = 'igual' then
    update pessoas set
        pool_id          = case when dpool = 'copiada' then o.id else pool_id end,
        pool_manda_desde = case when dpool = 'copiada' then now() else pool_manda_desde end,
        pool_por_dono    = case when dpool = 'copiada' then p_por_dono else pool_por_dono end,
        nick_manda_desde = case when dnick = 'igual' then now() else nick_manda_desde end
      where id = p_pessoa;
    perform anotar_ato('cadastro_copiado', jsonb_build_object('pessoa', p_pessoa, 'sistema', origem(), 'pool', case when dpool = 'copiada' then o.nome end, 'nick', dnick = 'igual'));
  end if;
  return jsonb_build_object('pool', dpool, 'nick', dnick);
end $$;

-- De quem já tinha virado, um dono manda trazer.
create function public.trazer_cadastro(p_pessoa uuid, p_conta text, p_ref text, p_nick text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform exigir_dono_sobre(p_pessoa);
  return copiar_cadastro(p_pessoa, p_conta, p_ref, p_nick, true);
end $$;

-- De quem acaba de virar, o vigia do Hub traz sozinho. Só quem o banco pôs na lista, e uma vez na vida: a marca fica mesmo que não
-- houvesse o que trazer. Depois disso, só um dono, com trazer_cadastro.
create function public.copias_da_virada() returns table (pessoa_id uuid, sistema_id text, conta_ref text)
language sql stable security definer set search_path = public as $$
  select x.pessoa_id, c.sistema_id, c.conta_ref from cadastros_a_copiar x join contas_ligadas c on c.pessoa_id = x.pessoa_id and c.sistema_id = origem()
    join acessos a on a.pessoa_id = c.pessoa_id and a.sistema_id = c.sistema_id
    where c.estado = 'confirmada' and c.ligado_em is not null order by x.desde limit 50;
$$;
create function public.copiar_na_virada(p_pessoa uuid, p_conta text, p_ref text, p_nick text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r jsonb;
begin
  perform 1 from pessoas where id = p_pessoa for update;
  delete from cadastros_a_copiar where pessoa_id = p_pessoa;
  if not found then return null; end if;
  r := copiar_cadastro(p_pessoa, p_conta, p_ref, p_nick, false);
  update pessoas set copia_feita = true where id = p_pessoa and not copia_feita;
  return r;
exception when sqlstate 'PT409' then
  return null;   -- perdeu o acesso, ou a conta mudou, neste instante: continua na lista, e copias_da_virada só a mostra se voltar
end $$;

-- 6. O que as telas do dono leem -------------------------------------------------------------------------------------

create function public.ver_cadastro(p_pessoa uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform exigir_dono();
  return (select jsonb_build_object('id', p.id, 'nick', p.nick, 'versao', p.cadastro_versao, 'liberado', cadastro_liberado(p.id),
      'nick_manda', p.nick_manda_desde is not null, 'pool_manda', p.pool_manda_desde is not null, 'pool_id', p.pool_id, 'pool', o.nome, 'pool_por_dono', p.pool_por_dono,
      'sistemas', (select coalesce(jsonb_agg(jsonb_build_object('id', c.sistema_id, 'conta', c.conta_ref, 'entrou', c.ligado_em is not null, 'ref', x.ref,
                     'chegou', coalesce(n.versao = p.cadastro_versao, false), 'situacao', n.situacao) order by c.sistema_id), '[]'::jsonb)
                     from contas_ligadas c join acessos a using (pessoa_id, sistema_id)
                     left join cadastros_nos_sistemas n using (pessoa_id, sistema_id)
                     left join pools_nos_sistemas x on x.pool_id = p.pool_id and x.sistema_id = c.sistema_id
                     where c.pessoa_id = p.id and c.estado = 'confirmada'))
    from pessoas p left join pools o on o.id = p.pool_id where p.id = p_pessoa);
end $$;

create function public.ver_pools() returns table (id bigint, nome text, ativa boolean, pessoas int, pares jsonb)
language plpgsql stable security definer set search_path = public as $$
begin
  perform exigir_dono();
  return query select o.id, o.nome, o.ativa, (select count(*)::int from pessoas p where p.pool_id = o.id),
      (select coalesce(jsonb_object_agg(x.sistema_id, x.ref), '{}'::jsonb) from pools_nos_sistemas x where x.pool_id = o.id)
    from pools o order by lower(o.nome);
end $$;

-- Quem já entrou pelo Hub no sistema-origem, e em que o Hub ainda não manda por inteiro.
create function public.cadastros_por_trazer() returns table (pessoa_id uuid, nick text, sistema_id text, conta_ref text, pool_manda boolean, nick_manda boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  perform exigir_dono();
  return query select p.id, p.nick, c.sistema_id, c.conta_ref, p.pool_manda_desde is not null, p.nick_manda_desde is not null
    from pessoas p join contas_ligadas c on c.pessoa_id = p.id and c.sistema_id = origem() and c.estado = 'confirmada' and c.ligado_em is not null
    join acessos a on a.pessoa_id = p.id and a.sistema_id = c.sistema_id
    where p.pool_manda_desde is null or p.nick_manda_desde is null order by lower(p.nick);
end $$;

-- Para o cadastro de gente nova dizer cedo que o nick não serve. Quem barra é guardar_nick.
create function public.nick_ja_usado(p_nick text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from nicks_usados where nick = lower(p_nick));
$$;

-- Só no painel do banco: de que sistema vem a cópia. Nulo = de nenhum. É o primeiro passo, antes de abrir a primeira pessoa: sem isso
-- nenhuma cópia acontece, e a saída do grupo não solta ninguém.
create function public.definir_origem_do_cadastro(p_sistema text) returns text
language plpgsql security definer set search_path = public as $$
begin
  delete from origem_do_cadastro;
  if p_sistema is not null then insert into origem_do_cadastro (sistema_id) values (p_sistema); end if;
  return coalesce(p_sistema, 'nenhum');
end $$;

-- 7. O vigia do Hub -----------------------------------------------------------------------------------------------
-- A mesma medida de antes, com três problemas novos, uma linha por sistema:
--   cadastro_parado    pool ou nick mudou há mais de 5 minutos, e o sistema ainda não respondeu sobre isso
--   cadastro_recusado  o sistema recusou, e só um dono resolve
--   cadastro_a_frente  o sistema já aplicou um número maior que o do Hub (o Hub voltou de uma cópia?)
-- E "protecao_do_hub" passa a contar também os gatilhos daqui.
create or replace function public.vigia_medir() returns table (grupo text, alvo text, quantos int)
language plpgsql security definer set search_path = public as $$
begin
  insert into hub_vigia_dos_sistemas (sistema_id) select s.id from sistemas s where s.ativo on conflict (sistema_id) do nothing;
  return query
    select 'vigia_sistema', v.sistema_id, 1 from hub_vigia_dos_sistemas v join sistemas s on s.id = v.sistema_id
      where s.ativo and coalesce(v.ultimo_sinal, v.desde) < now() - interval '2 minutes'
    union all
    select 'aviso_parado', f.sistema_id, count(*)::int from fila_avisos f
      where f.tipo <> 'senha' and f.entregue_em is null and f.desistiu_em is null and f.criado_em < now() - interval '3 minutes' group by f.sistema_id
    union all
    select 'aviso_desistiu', f.sistema_id, count(distinct f.pessoa_id)::int from fila_avisos f
      where f.desistiu_em is not null and f.entregue_em is null
        and not exists (select 1 from fila_avisos g where g.pessoa_id = f.pessoa_id and g.sistema_id = f.sistema_id and g.id > f.id and g.entregue_em is not null)
      group by f.sistema_id
    union all
    select 'senha_parada', q.s, count(distinct q.p)::int from (
        select d.sistema_id as s, d.pessoa_id as p from senhas_diferentes() d
          where d.situacao = 'por_enviar' and d.desde < now() - interval '5 minutes'
            -- acesso ou ligação que acabou de nascer: a senha é antiga, mas o envio é de agora
            and not exists (select 1 from fila_avisos f where f.pessoa_id = d.pessoa_id and f.sistema_id = d.sistema_id and f.tipo = 'senha'
                            and f.entregue_em is null and f.criado_em >= now() - interval '5 minutes')
        union all
        select f.sistema_id, f.pessoa_id from fila_avisos f
          where f.tipo = 'senha' and f.entregue_em is null and f.desistiu_em is null and f.criado_em < now() - interval '5 minutes'
      ) q group by q.s
    union all
    select 'sistema_a_frente', d.sistema_id || ':' || d.pessoa_id, 1 from senhas_diferentes() d where d.situacao = 'antiga'
    union all
    select 'trocada_por_fora', d.pessoa_id::text, 1 from senhas_diferentes() d where d.situacao = 'trocada_por_fora'
    union all
    select k.g, k.s, count(*)::int from (
        select c.sistema_id as s, case when n.versao is distinct from p.cadastro_versao then
                 case when greatest(p.cadastro_mudou_em, a.concedido_em, c.ligado_em) < now() - interval '5 minutes' then 'cadastro_parado' end
               when n.situacao = 'antigo' then 'cadastro_a_frente'
               when n.situacao not in ('aplicado', 'ainda_nao_virou', 'nao_usa') then 'cadastro_recusado' end as g
          from pessoas p join contas_ligadas c on c.pessoa_id = p.id and c.estado = 'confirmada' and c.ligado_em is not null
          join acessos a on a.pessoa_id = p.id and a.sistema_id = c.sistema_id join sistemas s on s.id = c.sistema_id and s.ativo
          left join cadastros_nos_sistemas n on n.pessoa_id = p.id and n.sistema_id = c.sistema_id
          where p.ativo and (p.pool_manda_desde is not null or p.nick_manda_desde is not null)
      ) k where k.g is not null group by k.g, k.s
    union all
    select 'protecao_do_hub', null, 1 where (
      select count(*) from pg_catalog.pg_trigger t join (values
        ('guardar_senha', 'auth.users'), ('travar_email', 'auth.users'), ('guardar_papel', 'public.pessoas'),
        ('cadastro_nasce_vazio', 'public.pessoas'), ('guardar_nick', 'public.pessoas'), ('cadastro_mudou', 'public.pessoas')
      ) q (nome, tabela) on t.tgname = q.nome and t.tgrelid = to_regclass(q.tabela) and t.tgenabled in ('O', 'A')) < 6;
end $$;

-- 8. Quem executa o quê ---------------------------------------------------------------------------------------------

revoke execute on function public.cadastro_nasce_vazio(), public.guardar_nick(), public.soltar_nick_sem_uso(), public.cadastro_mudou(), public.origem(), public.parar_de_mandar(uuid, text, text),
  public.conta_nova_entra_de_novo(), public.ligacao_mudou_o_cadastro(), public.cadastro_para_o_sistema(uuid, text), public.dizer_cadastro(text, text, uuid, bigint, text),
  public.cadastro_saiu(text, text, uuid), public.exigir_dono(), public.exigir_dono_sobre(uuid), public.cadastro_liberado(uuid), public.trocar_pool(uuid, bigint, bigint),
  public.trocar_nick(uuid, text, bigint), public.mandar_cadastro_de_novo(uuid), public.criar_pool(text), public.mudar_pool(bigint, text, boolean),
  public.ligar_pool(bigint, text, text, text), public.copiar_cadastro(uuid, text, text, text, boolean), public.trazer_cadastro(uuid, text, text, text), public.copias_da_virada(),
  public.copiar_na_virada(uuid, text, text, text), public.ver_cadastro(uuid), public.ver_pools(), public.cadastros_por_trazer(), public.nick_ja_usado(text),
  public.definir_origem_do_cadastro(text)
  from public, anon, authenticated, service_role;

-- Com o token da própria pessoa: cada uma confere, por dentro, se a sessão é de um dono, com a segunda etapa.
grant execute on function public.trocar_pool(uuid, bigint, bigint), public.trocar_nick(uuid, text, bigint), public.mandar_cadastro_de_novo(uuid), public.criar_pool(text),
  public.mudar_pool(bigint, text, boolean), public.ligar_pool(bigint, text, text, text), public.trazer_cadastro(uuid, text, text, text), public.ver_cadastro(uuid),
  public.ver_pools(), public.cadastros_por_trazer() to authenticated;
-- As portas dos sistemas não exigem sessão; exigem a chave do sistema.
grant execute on function public.dizer_cadastro(text, text, uuid, bigint, text), public.cadastro_saiu(text, text, uuid) to anon, authenticated, service_role;
grant execute on function public.copias_da_virada(), public.copiar_na_virada(uuid, text, text, text), public.nick_ja_usado(text) to service_role;
-- Só o painel do banco: definir_origem_do_cadastro.
