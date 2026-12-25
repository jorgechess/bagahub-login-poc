-- Prova de conceito · banco do Hub (o login central). Só dados fictícios; não usar em produção.
-- Tem: pessoas, sistemas, acessos (quem entra onde), contas ligadas (pessoa do Hub = conta no sistema),
-- a fila de avisos aos sistemas, o gancho do token (a trava de quem entra em qual sistema) e as funções
-- que os sistemas chamam com a própria chave.

-- 1. Tabelas ---------------------------------------------------------------------------------------------

create table public.pessoas (
  id            uuid primary key references auth.users (id) on delete cascade,
  nick          text not null check (nick ~ '^[A-Za-z0-9_.-]{3,30}$'),
  nome          text,
  email_contato text,
  papel_hub     text not null default 'nenhum' check (papel_hub in ('nenhum','equipe','dono')),
  ativo         boolean not null default true,
  trocar_senha  boolean not null default false,
  criado_em     timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);
create unique index pessoas_nick_unico on public.pessoas (lower(nick));

create table public.sistemas (
  id         text primary key,
  nome       text not null,
  client_id  uuid not null unique,
  url_aviso  text,
  chave_hash text not null,
  ativo      boolean not null default true
);

create table public.acessos (
  pessoa_id     uuid not null references public.pessoas (id) on delete cascade,
  sistema_id    text not null references public.sistemas (id),
  papel         text not null check (papel in ('jogador','coach','admin')),
  nivel         text,
  concedido_por uuid not null references public.pessoas (id),
  concedido_em  timestamptz not null default now(),
  primary key (pessoa_id, sistema_id)
);

create table public.contas_ligadas (
  pessoa_id      uuid not null references public.pessoas (id) on delete cascade,
  sistema_id     text not null references public.sistemas (id),
  conta_ref      text,
  estado         text not null check (estado in ('a_criar','confirmada','recusada')),
  confirmado_por uuid not null references public.pessoas (id),
  confirmado_em  timestamptz not null default now(),
  ligado_em      timestamptz,
  -- Número que cresce a cada linha criada ou mudada, em toda a tabela. O sistema guarda o último que viu
  -- para cada conta: é o que deixa o time tirar uma conta de uma pessoa e dar a outra sem que uma
  -- resposta atrasada sobre a pessoa anterior desfaça a troca.
  versao         bigint not null default 0,
  primary key (pessoa_id, sistema_id),
  unique (sistema_id, conta_ref),
  check (estado = 'a_criar' or conta_ref is not null)
);

create sequence public.contas_ligadas_versao;

create function public.numerar_ligacao() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.versao := nextval('public.contas_ligadas_versao');
  return new;
end $$;

create trigger numerar_ligacao before insert or update on public.contas_ligadas
  for each row execute function public.numerar_ligacao();

create table public.enderecos_autorizados (
  email      text primary key check (email = lower(email)),
  criado_por uuid,
  criado_em  timestamptz not null default now(),
  usado_em   timestamptz
);

create table public.fila_avisos (
  id          bigserial primary key,
  sistema_id  text not null,
  pessoa_id   uuid not null,
  tipo        text not null check (tipo in ('retirada','concessao','mudanca')),
  criado_em   timestamptz not null default now(),
  entregue_em timestamptz,
  tentativas  int not null default 0,
  ultimo_erro text,
  -- Quando tentar de novo. A espera cresce a cada falha: aviso que falha sempre sai da frente dos outros.
  proxima_em  timestamptz not null default now(),
  -- O sistema disse que este aviso não tem como dar certo, e a fila parou de tentar. Segue visível ao time.
  desistiu_em timestamptz
);
create index fila_avisos_por_entregar on public.fila_avisos (sistema_id, proxima_em, id)
  where entregue_em is null and desistiu_em is null;

create table public.auditoria (
  id    bigserial primary key,
  quem  uuid,
  o_que text not null,
  alvo  jsonb not null,
  em    timestamptz not null default now()
);

-- 2. Funções de apoio ------------------------------------------------------------------------------------

create function public.eh_equipe() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from pessoas where id = auth.uid() and ativo and papel_hub in ('equipe','dono'));
$$;

-- Token emitido para um sistema (cliente OAuth) carrega client_id: não lê nenhuma tabela do Hub.
create function public.sem_cliente() returns boolean
language sql stable as $$
  select coalesce(auth.jwt() ->> 'client_id', '') = '';
$$;

create function public.nega(mensagem text) returns jsonb
language sql immutable as $$
  select jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', mensagem));
$$;

create function public.chave_confere(p_sistema text, p_chave text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from sistemas
    where id = p_sistema and ativo
      and chave_hash = encode(sha256(convert_to(coalesce(p_chave, ''), 'UTF8')), 'hex')
  );
$$;

-- 3. Permissões (RLS) ------------------------------------------------------------------------------------

alter table public.pessoas               enable row level security;
alter table public.sistemas              enable row level security;
alter table public.acessos               enable row level security;
alter table public.contas_ligadas        enable row level security;
alter table public.enderecos_autorizados enable row level security;
alter table public.fila_avisos           enable row level security;
alter table public.auditoria             enable row level security;

create policy pessoas_ler on public.pessoas for select to authenticated
  using (id = auth.uid() or public.eh_equipe());
create policy acessos_ler on public.acessos for select to authenticated
  using (pessoa_id = auth.uid() or public.eh_equipe());
create policy contas_ligadas_ler on public.contas_ligadas for select to authenticated
  using (pessoa_id = auth.uid() or public.eh_equipe());
create policy sistemas_ler on public.sistemas for select to authenticated
  using (public.eh_equipe());

create policy pessoas_sem_cliente on public.pessoas as restrictive for all to authenticated
  using (public.sem_cliente());
create policy acessos_sem_cliente on public.acessos as restrictive for all to authenticated
  using (public.sem_cliente());
create policy contas_ligadas_sem_cliente on public.contas_ligadas as restrictive for all to authenticated
  using (public.sem_cliente());
create policy sistemas_sem_cliente on public.sistemas as restrictive for all to authenticated
  using (public.sem_cliente());
-- enderecos_autorizados, fila_avisos e auditoria: sem política. Só o servidor (chave de serviço).

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

-- Nenhuma escrita para quem está logado. A coluna email_contato e o chave_hash ficam de fora da leitura.
grant select (id, nick, nome, papel_hub, ativo, trocar_senha, criado_em, atualizado_em)
  on public.pessoas to authenticated;
grant select on public.acessos, public.contas_ligadas to authenticated;
grant select (id, nome, ativo) on public.sistemas to authenticated;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- 4. Retirada: revoga o consentimento e as sessões daquele cliente (o gancho do token segura mesmo se isto falhar)

create function public.revogar_consentimento(p_pessoa uuid, p_client uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update auth.oauth_consents set revoked_at = now()
    where user_id = p_pessoa and client_id = p_client and revoked_at is null;
  delete from auth.sessions where user_id = p_pessoa and oauth_client_id = p_client;
  return true;
exception when others then
  return false;
end $$;

-- 5. Fila de avisos: toda mudança de acesso vira aviso (retirada, concessão, mudança) --------------------

create function public.enfileirar_aviso() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into fila_avisos (sistema_id, pessoa_id, tipo) values (new.sistema_id, new.pessoa_id, 'concessao');
    return new;
  elsif tg_op = 'DELETE' then
    insert into fila_avisos (sistema_id, pessoa_id, tipo) values (old.sistema_id, old.pessoa_id, 'retirada');
    perform revogar_consentimento(old.pessoa_id, (select client_id from sistemas where id = old.sistema_id));
    return old;
  else
    insert into fila_avisos (sistema_id, pessoa_id, tipo) values (new.sistema_id, new.pessoa_id, 'mudanca');
    return new;
  end if;
end $$;

create trigger acessos_avisam after insert or update or delete on public.acessos
  for each row execute function public.enfileirar_aviso();

-- A ligação "pessoa = conta" também avisa: criar, trocar de conta, recusar ou apagar muda o que o sistema
-- deve fazer (pendência da primeira ligação, estado da conta antiga). Sem isto, um acesso dado ANTES da
-- ligação nunca geraria a pendência, e uma troca de conta deixaria a pendência da conta antiga valendo.
create function public.enfileirar_aviso_da_ligacao() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'DELETE' then
    insert into fila_avisos (sistema_id, pessoa_id, tipo) values (old.sistema_id, old.pessoa_id, 'mudanca');
    return old;
  end if;
  if tg_op = 'UPDATE'
     and new.conta_ref is not distinct from old.conta_ref
     and new.estado = old.estado then
    return new;   -- só ligado_em ou confirmação mudou: nada para o sistema fazer
  end if;
  insert into fila_avisos (sistema_id, pessoa_id, tipo) values (new.sistema_id, new.pessoa_id, 'mudanca');
  return new;
end $$;

create trigger ligacoes_avisam after insert or update or delete on public.contas_ligadas
  for each row execute function public.enfileirar_aviso_da_ligacao();

create function public.enfileirar_aviso_da_pessoa() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.ativo is distinct from old.ativo then
    insert into fila_avisos (sistema_id, pessoa_id, tipo)
      select a.sistema_id, new.id, case when new.ativo then 'concessao' else 'retirada' end
      from acessos a where a.pessoa_id = new.id;
  end if;
  new.atualizado_em := now();
  return new;
end $$;

create trigger pessoas_avisam before update on public.pessoas
  for each row execute function public.enfileirar_aviso_da_pessoa();

-- 6. Gancho do token de acesso do Hub --------------------------------------------------------------------
-- Roda em toda emissão e toda renovação. É a trava: a página de consentimento pode ser pulada pela API.

create function public.gancho_token(event jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  p   pessoas%rowtype;
  s   sistemas%rowtype;
  cid text;
begin
  select * into p from pessoas where id = (event ->> 'user_id')::uuid;
  if not found or not p.ativo then
    return nega('Pessoa sem cadastro ativo no Hub.');
  end if;

  cid := coalesce(event ->> 'client_id', event -> 'claims' ->> 'client_id', '');
  if cid = '' then
    return jsonb_build_object('claims', event -> 'claims');   -- sessão do próprio Hub
  end if;

  if p.trocar_senha then
    return nega('Troque a senha no Hub antes de entrar em um sistema.');
  end if;

  select * into s from sistemas where client_id::text = cid and ativo;
  if not found then
    return nega('Sistema desconhecido.');
  end if;

  if not exists (select 1 from acessos where pessoa_id = p.id and sistema_id = s.id) then
    return nega('Sem acesso a este sistema.');
  end if;

  if not exists (select 1 from contas_ligadas
                 where pessoa_id = p.id and sistema_id = s.id and estado <> 'recusada') then
    return nega('Conta deste sistema ainda não confirmada pelo time.');
  end if;

  return jsonb_build_object('claims', event -> 'claims');
end $$;

-- Segunda tranca: com o cadastro desligado nada chega aqui; se alguém religar, continua barrado.
create function public.gancho_antes_de_criar(event jsonb) returns jsonb
language sql immutable as $$
  select public.nega('Cadastro só pelo time do Hub.');
$$;

-- 7. O e-mail de uma conta do Hub só muda para um endereço que o time autorizou -------------------------
-- (o Hub afirma o e-mail da pessoa aos sistemas; se ela pudesse trocá-lo, cairia na conta de outra pessoa)

create function public.travar_email() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.email is distinct from old.email
     and not exists (select 1 from enderecos_autorizados where email = lower(new.email)) then
    raise exception 'Troca de e-mail não permitida no Hub.' using errcode = 'check_violation';
  end if;
  return new;
end $$;

create trigger travar_email before update of email on auth.users
  for each row execute function public.travar_email();

-- 8. As portas do Hub para os sistemas (autenticadas pela chave de cada sistema) ------------------------

create function public.ping_sistema(p_sistema text, p_chave text) returns boolean
language plpgsql stable security definer set search_path = public as $$
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
  return true;
end $$;

create function public.estado_da_pessoa(p_sistema text, p_chave text, p_sub uuid) returns jsonb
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
    'nick', p.nick,
    'email_interno', (select u.email from auth.users u where u.id = p.id)
  );
end $$;

-- p_entrou = false: o sistema acabou de criar a conta (a_criar -> confirmada).
-- p_entrou = true: primeira entrada conferida (grava ligado_em). Devolve false se a conta não é a prevista.
create function public.avisar_ligacao(p_sistema text, p_chave text, p_sub uuid, p_conta_ref text, p_entrou boolean default false)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  c contas_ligadas%rowtype;
begin
  if not chave_confere(p_sistema, p_chave) then
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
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

-- 9. Quem executa o quê ----------------------------------------------------------------------------------

revoke execute on all functions in schema public from public, anon, authenticated;
alter default privileges in schema public revoke execute on functions from public, anon, authenticated;

grant usage on schema public to supabase_auth_admin;
grant execute on function public.gancho_token(jsonb), public.gancho_antes_de_criar(jsonb), public.nega(text)
  to supabase_auth_admin;
grant execute on function public.eh_equipe(), public.sem_cliente() to authenticated;
-- As portas dos sistemas não exigem sessão; exigem a chave do sistema.
grant execute on function public.ping_sistema(text, text), public.estado_da_pessoa(text, text, uuid),
  public.avisar_ligacao(text, text, uuid, text, boolean) to anon, authenticated, service_role;
grant execute on function public.revogar_consentimento(uuid, uuid), public.chave_confere(text, text)
  to service_role;
