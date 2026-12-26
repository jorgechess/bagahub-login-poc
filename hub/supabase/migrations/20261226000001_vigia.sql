-- Prova de conceito · o vigia do Hub, com a memória no banco. Só dados fictícios; não usar em produção.
-- Vem DEPOIS de 20261225000001_senha_e_equipe.sql.
--
-- O vigia é uma tarefa agendada que acorda a cada 30 segundos, trabalha e some. Tudo o que ele precisa lembrar entre
-- uma volta e outra mora aqui. Duas voltas ao mesmo tempo são esperadas: só uma pega a vez, a outra vai embora.

-- >>> PARTE COMUM (igual no Hub e nos sistemas; um teste confere) ------------------------------------------------

create table public.hub_vigia (
  id           boolean primary key default true check (id),
  vez          uuid,           -- quem está trabalhando agora
  vez_ate      timestamptz,    -- se ele morrer no meio, a vez vence sozinha
  -- O sinal: a hora em que uma volta chegou ao FIM. Volta que começa e quebra não dá sinal.
  ultimo_sinal timestamptz,
  voltas       bigint not null default 0,
  chave_de_fora text,          -- resumo da chave do vigia de fora; nulo = ninguém de fora pergunta
  dia_certo    date,           -- o último dia em que o vigia de fora mandou o recado diário
  fora_em      timestamptz     -- a última vez que o vigia de fora contou a este banco o que viu
);
insert into public.hub_vigia (id) values (true);

-- O que está errado agora, e o que o time já sabe. É o que evita repetir o mesmo aviso a cada volta.
--   dono  'dentro' = o vigia deste banco; 'fora' = o vigia de fora, que não tem memória própria
create table public.hub_vigia_problema (
  dono          text not null check (dono in ('dentro','fora')),
  chave         text not null,           -- 'grupo' ou 'grupo:alvo'
  texto         text not null,
  desde         timestamptz not null default now(),
  ausente_desde timestamptz,             -- não apareceu mais desde então
  avisado_em    timestamptz,             -- nulo = o time ainda não foi avisado
  enviando_ate  timestamptz,             -- alguém está mandando este aviso agora
  primary key (dono, chave)
);

alter table public.hub_vigia          enable row level security;
alter table public.hub_vigia_problema enable row level security;
revoke all on public.hub_vigia, public.hub_vigia_problema from anon, authenticated, service_role;

-- Pega a vez, por 45 segundos. Falso = outra volta está em curso.
create function public.vigia_comecar(p_vez uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if p_vez is null then return false; end if;
  update hub_vigia set vez = p_vez, vez_ate = now() + interval '45 seconds' where id and (vez_ate is null or vez_ate <= now());
  return found;
end $$;

-- Ainda é a minha vez? Se for, vale por mais 45 segundos. Toda gravação que decide algo passa por aqui: uma volta
-- lenta, que perdeu a vez, não grava por cima da que veio depois.
create function public.vigia_continua(p_vez uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update hub_vigia set vez_ate = now() + interval '45 seconds' where id and vez = p_vez and vez_ate > now();
  return found;
end $$;

create function public.vigia_terminar(p_vez uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update hub_vigia set vez = null, vez_ate = null, ultimo_sinal = now(), voltas = voltas + 1 where id and vez = p_vez and vez_ate > now();
  return found;
end $$;

-- Há quantos segundos o vigia deste banco deu sinal. Nulo = nunca.
create function public.vigia_idade_s() returns numeric
language sql stable security definer set search_path = public as $$
  select round(extract(epoch from now() - ultimo_sinal)::numeric, 1) from hub_vigia where id;
$$;

-- Recebe o que foi medido nesta volta e devolve o que dizer ao time.
--   p_medidos    grupos (ou chaves inteiras) que a volta conseguiu medir. O que não foi medido não "volta ao normal"
--   p_problemas  [{chave, texto}] do que está errado agora
-- Devolve cada problema com:
--   tipo      'problema' (novo) | 'lembrete' (continua, 24 horas depois do último aviso) | 'normalizou' | nulo
--   situacao  'enviar' (mande e chame vigia_avisou) | 'ja_avisado' | 'outro_enviando'
-- "Normalizou" só depois de 1 minuto sem o problema: algo que vai e volta não vira uma mensagem por volta.
create function public.vigia_problemas(p_dono text, p_medidos jsonb, p_problemas jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r     hub_vigia_problema%rowtype;
  v_tipo text;
  v_sit  text;
  saida jsonb := '[]'::jsonb;
begin
  perform 1 from hub_vigia where id for update;   -- uma conferência por vez
  insert into hub_vigia_problema (dono, chave, texto)
    select distinct on (x ->> 'chave') p_dono, x ->> 'chave', left(x ->> 'texto', 500) from jsonb_array_elements(p_problemas) x
    on conflict (dono, chave) do update set texto = excluded.texto, ausente_desde = null;
  update hub_vigia_problema h set ausente_desde = now()
    where h.dono = p_dono and h.ausente_desde is null and (p_medidos ? h.chave or p_medidos ? split_part(h.chave, ':', 1))
      and not exists (select 1 from jsonb_array_elements(p_problemas) x where x ->> 'chave' = h.chave);
  -- Acabou antes de o time saber: não há o que contar.
  delete from hub_vigia_problema h where h.dono = p_dono and h.ausente_desde is not null and h.avisado_em is null;

  for r in select * from hub_vigia_problema h where h.dono = p_dono order by h.desde, h.chave loop
    v_tipo := case when r.ausente_desde is null and r.avisado_em is null then 'problema'
                   when r.ausente_desde is null and r.avisado_em <= now() - interval '24 hours' then 'lembrete'
                   when r.ausente_desde <= now() - interval '60 seconds' then 'normalizou' end;
    v_sit := case when v_tipo is null then 'ja_avisado' when r.enviando_ate > now() then 'outro_enviando' else 'enviar' end;
    if v_sit = 'enviar' then
      update hub_vigia_problema h set enviando_ate = now() + interval '50 seconds' where h.dono = p_dono and h.chave = r.chave;
    end if;
    saida := saida || jsonb_build_object('chave', r.chave, 'texto', r.texto, 'tipo', v_tipo, 'situacao', v_sit, 'presente', r.ausente_desde is null);
  end loop;
  return saida;
end $$;

-- p_certo: a mensagem saiu. Falso = não saiu; a próxima volta tenta de novo.
create function public.vigia_avisou(p_dono text, p_chaves jsonb, p_certo boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_certo then
    delete from hub_vigia_problema where dono = p_dono and p_chaves ? chave and ausente_desde is not null;
    update hub_vigia_problema set avisado_em = now(), enviando_ate = null where dono = p_dono and p_chaves ? chave;
  else
    update hub_vigia_problema set enviando_ate = null where dono = p_dono and p_chaves ? chave;
  end if;
end $$;

-- As portas do vigia de fora. Ele só tem a chave pública do projeto e uma chave só dele, que não abre mais nada.
create function public.vigia_exigir_chave(p_chave text) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from hub_vigia where chave_de_fora = encode(sha256(convert_to(coalesce(p_chave, ''), 'UTF8')), 'hex')) then
    raise exception 'chave do vigia de fora invalida' using errcode = '28000';
  end if;
end $$;

-- O dia do recado diário vira às 9 horas de Brasília.
create function public.vigia_dia() returns date
language sql stable as $$ select ((now() at time zone 'America/Sao_Paulo') - interval '9 hours')::date $$;

create function public.vigia_sinal(p_chave text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform vigia_exigir_chave(p_chave);
  return (select jsonb_build_object('idade_s', vigia_idade_s(), 'dia_feito', coalesce(dia_certo >= vigia_dia(), false)) from hub_vigia where id);
end $$;

-- Cada item leva também "anterior_s": há quantos segundos o vigia de fora tinha falado com ESTE banco pela última vez
-- (nulo = nunca). É o que lhe diz qual banco ficou de fora por um tempo e guarda uma lembrança velha.
create function public.vigia_de_fora(p_chave text, p_medidos jsonb, p_problemas jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  s     numeric;
  itens jsonb;
begin
  perform vigia_exigir_chave(p_chave);
  itens := vigia_problemas('fora', p_medidos, p_problemas);   -- trava a linha: uma conferência por vez
  select round(extract(epoch from now() - fora_em)::numeric, 1) into s from hub_vigia where id;
  update hub_vigia set fora_em = now() where id;
  return (select coalesce(jsonb_agg(x || jsonb_build_object('anterior_s', s)), '[]'::jsonb) from jsonb_array_elements(itens) x);
end $$;

-- Este banco acha que o time já sabe, mas o que ele lembra é de outra vez: o problema acabou e voltou enquanto ele estava
-- fora do ar. Volta a contar como não avisado até a mensagem sair, e fica reservado para quem chamou, que vai mandá-la.
create function public.vigia_de_fora_esquecer(p_chave text, p_chaves jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform vigia_exigir_chave(p_chave);
  update hub_vigia_problema set avisado_em = null, enviando_ate = now() + interval '50 seconds', desde = now() where dono = 'fora' and p_chaves ? chave;
end $$;

create function public.vigia_de_fora_avisou(p_chave text, p_chaves jsonb, p_certo boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform vigia_exigir_chave(p_chave);
  perform vigia_avisou('fora', p_chaves, p_certo);
end $$;

-- Reserva o recado de hoje. Verdadeiro = é seu, mande. p_desfaz: não saiu, devolva.
create function public.vigia_de_fora_dia(p_chave text, p_desfaz boolean default false) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  perform vigia_exigir_chave(p_chave);
  if p_desfaz then
    update hub_vigia set dia_certo = null where id;
    return false;
  end if;
  update hub_vigia set dia_certo = vigia_dia() where id and (dia_certo is null or dia_certo < vigia_dia());
  return found;
end $$;

-- Só no painel do banco: sorteia a chave do vigia de fora e a mostra uma vez. Chamar de novo invalida a anterior.
create function public.vigia_nova_chave() returns text
language plpgsql security definer set search_path = public as $$
declare
  c text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  update hub_vigia set chave_de_fora = encode(sha256(convert_to(c, 'UTF8')), 'hex') where id;
  return c;
end $$;

revoke execute on function public.vigia_comecar(uuid), public.vigia_continua(uuid), public.vigia_terminar(uuid), public.vigia_idade_s(),
  public.vigia_problemas(text, jsonb, jsonb), public.vigia_avisou(text, jsonb, boolean), public.vigia_exigir_chave(text), public.vigia_dia(),
  public.vigia_sinal(text), public.vigia_de_fora(text, jsonb, jsonb), public.vigia_de_fora_avisou(text, jsonb, boolean),
  public.vigia_de_fora_dia(text, boolean), public.vigia_de_fora_esquecer(text, jsonb), public.vigia_nova_chave() from public, anon, authenticated, service_role;
grant execute on function public.vigia_comecar(uuid), public.vigia_continua(uuid), public.vigia_terminar(uuid), public.vigia_idade_s(),
  public.vigia_problemas(text, jsonb, jsonb), public.vigia_avisou(text, jsonb, boolean) to service_role;
grant execute on function public.vigia_sinal(text), public.vigia_de_fora(text, jsonb, jsonb), public.vigia_de_fora_avisou(text, jsonb, boolean),
  public.vigia_de_fora_dia(text, boolean), public.vigia_de_fora_esquecer(text, jsonb) to anon, authenticated, service_role;

-- <<< FIM DA PARTE COMUM -----------------------------------------------------------------------------------------

-- O sinal de cada sistema, do jeito que o Hub o ouviu pela última vez.
create table public.hub_vigia_dos_sistemas (
  sistema_id   text primary key references public.sistemas (id) on delete cascade,
  desde        timestamptz not null default now(),
  ultimo_sinal timestamptz
);
alter table public.hub_vigia_dos_sistemas enable row level security;
revoke all on public.hub_vigia_dos_sistemas from anon, authenticated, service_role;

-- A porta do SISTEMA (com a chave dele). Numa chamada só: ele sabe que o Hub está no ar, conta há quantos segundos a
-- última volta dele chegou ao fim (nulo = nunca), e ouve o mesmo sobre o vigia do Hub. Se o do Hub nunca deu sinal, a conta
-- é desde que este sistema começou a perguntar: ligar um antes do outro não vira alarme.
create function public.sinal_do_vigia(p_sistema text, p_chave text, p_idade_s numeric default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  d timestamptz;
begin
  if not chave_confere(p_sistema, p_chave) then
    -- Só quem tem a chave certa ouve que o motivo é outro.
    if exists (select 1 from sistemas where id = p_sistema and not ativo and chave_hash = encode(sha256(convert_to(coalesce(p_chave, ''), 'UTF8')), 'hex')) then
      raise exception 'sistema desativado no Hub' using errcode = '28000';
    end if;
    raise exception 'chave do sistema invalida' using errcode = '28000';
  end if;
  insert into hub_vigia_dos_sistemas as v (sistema_id, ultimo_sinal)
    values (p_sistema, now() - make_interval(secs => least(greatest(p_idade_s, 0), 1e8)::float8))
    on conflict (sistema_id) do update set ultimo_sinal = greatest(v.ultimo_sinal, excluded.ultimo_sinal)
    returning desde into d;
  return jsonb_build_object('vigia_do_hub_idade_s', coalesce(vigia_idade_s(), round(extract(epoch from now() - d)::numeric, 1)));
end $$;

-- O que está errado no Hub agora. Uma linha por problema.
--   vigia_sistema      o vigia de um sistema está há mais de 2 minutos sem sinal (ou nunca deu)
--   aviso_parado       aviso de acesso há mais de 3 minutos sem chegar
--   aviso_desistiu     o sistema diz que a conta é de outra pessoa, e nada mais novo chegou para ela
--   senha_parada       senha nova há mais de 5 minutos sem chegar a um sistema
--   sistema_a_frente   o sistema respondeu que já tem uma senha mais nova que a do Hub. Uma linha por pessoa
--   trocada_por_fora   a senha do Hub não é a que a página gravou. Uma linha por pessoa
--   protecao_do_hub    um gatilho que guarda senha, e-mail ou papel não está de pé
create function public.vigia_medir() returns table (grupo text, alvo text, quantos int)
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
    select 'protecao_do_hub', null, 1 where (
      select count(*) from pg_catalog.pg_trigger t join (values
        ('guardar_senha', 'auth.users'), ('travar_email', 'auth.users'), ('guardar_papel', 'public.pessoas')
      ) q (nome, tabela) on t.tgname = q.nome and t.tgrelid = to_regclass(q.tabela) and t.tgenabled in ('O', 'A')) < 3;
end $$;

revoke execute on function public.sinal_do_vigia(text, text, numeric), public.vigia_medir() from public, anon, authenticated, service_role;
grant execute on function public.sinal_do_vigia(text, text, numeric) to anon, authenticated, service_role;   -- exige a chave do sistema
grant execute on function public.vigia_medir() to service_role;
