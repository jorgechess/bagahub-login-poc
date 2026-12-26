-- Prova de conceito · o vigia de um sistema, com a memória no banco (o mesmo arquivo vale para o Sistema A e o B).
-- Só dados fictícios; não usar em produção. Vem DEPOIS de 20261225000001_convivencia.sql.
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

-- A queda do Hub, vista daqui. A contagem de falhas e a decisão de ligar e desligar a reserva moram no banco: não se
-- perdem quando a tarefa termina, e não dependem de qual execução viu cada falha.
create table public.hub_queda (
  id             boolean primary key default true check (id),
  falhas         int not null default 0,           -- seguidas: uma resposta do Hub, ou 2 minutos sem ninguém olhar, recomeça
  primeira_falha timestamptz,
  ultima_falha   timestamptz,
  no_ar_desde    timestamptz,                      -- desde quando o Hub responde sem falhar; nulo = a última tentativa falhou
  por_acertar    timestamptz,                      -- desde quando falta acertar com ele o estado de todos; nulo = nada falta
  armou          boolean not null default false,   -- a reserva automática liga uma vez por queda; depois, só o time
  acertado       uuid,                             -- na volta do Hub: até qual conta o estado já foi acertado
  limpeza_em     timestamptz
);
insert into public.hub_queda (id) values (true);
alter table public.hub_queda enable row level security;
revoke all on public.hub_queda from anon, authenticated, service_role;

-- O Hub respondeu, nem que tenha sido para recusar: a sequência de falhas acaba AQUI, e não quando o acerto termina. Senão,
-- uma falha de agora se somaria a uma de horas atrás. Não desliga a reserva. A próxima queda é outra, e volta a poder ligar
-- a automática: a desta pode vencer enquanto ele recusa. Devolve há quantos segundos ele responde sem
-- falhar. Nulo = esta volta perdeu a vez.
create function public.hub_respondeu(p_vez uuid) returns numeric
language plpgsql security definer set search_path = public as $$
declare
  d timestamptz;
begin
  if not vigia_continua(p_vez) then return null; end if;
  update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, armou = false, no_ar_desde = coalesce(no_ar_desde, now()) where id returning no_ar_desde into d;
  return round(extract(epoch from now() - d)::numeric, 1);
end $$;

-- O Hub não respondeu. Com 3 falhas seguidas, em 90 segundos ou mais, liga a reserva por 12 horas.
-- 'fora': já é uma queda, e não um tropeço. Nulo = esta volta perdeu a vez, e nada mudou.
create function public.queda_falhou(p_vez uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  q    hub_queda%rowtype;
  fora boolean;
begin
  if not vigia_continua(p_vez) then return null; end if;
  -- O vigia ficou mais de 2 minutos parado desde a última falha: ninguém sabe se o Hub respondeu no meio, e a conta
  -- recomeça. Menos se já era queda (3 falhas em 90 segundos): recomeçar esqueceria que o time desligou a reserva nela.
  update hub_queda set falhas = 0, primeira_falha = null where id and ultima_falha < now() - interval '2 minutes'
    and not (falhas >= 3 and ultima_falha >= primeira_falha + interval '90 seconds');
  update hub_queda set falhas = falhas + 1, primeira_falha = coalesce(primeira_falha, now()), ultima_falha = now(), no_ar_desde = null, por_acertar = coalesce(por_acertar, now()), acertado = null
    where id returning * into q;
  fora := q.falhas >= 3 and q.primeira_falha <= now() - interval '90 seconds';
  -- Com uma reserva manual valendo, nada muda; se ela VENCER nesta queda, a automática entra no lugar. Se o time a DESLIGOU
  -- (encerrada_em é a hora em que ela deixou de valer por uma mudança, e não por vencer) depois da primeira falha que ainda
  -- não foi acertada com o Hub, fica desligada: também na queda seguinte, se entre as duas ele só recusou.
  if fora and not q.armou and not reserva_ligada()
     and not exists (select 1 from hub_reserva where not ligado and motivo = 'manual' and encerrada_em >= q.por_acertar) then
    update hub_reserva set ligado = true, motivo = 'automatica', desde = now(), expira_em = now() + interval '12 hours' where id;
    update hub_queda set armou = true where id;
  end if;
  return jsonb_build_object('falhas', q.falhas, 'fora', fora, 'reserva_ligada', reserva_ligada());
end $$;

-- O Hub respondeu. Há uma queda a encerrar? Também se uma reserva automática ficou ligada sem queda anotada.
create function public.queda_aberta() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from hub_queda where por_acertar is not null or armou) or exists (select 1 from hub_reserva where ligado and motivo = 'automatica');
$$;

-- As próximas contas a acertar com o Hub antes de desligar a reserva. Uma volta que não termina continua na seguinte.
create function public.queda_proximas() returns table (user_id uuid, hub_sub uuid)
language sql stable security definer set search_path = public as $$
  select e.user_id, e.hub_sub from hub_estado e, hub_queda q
    where e.hub_sub is not null and (q.acertado is null or e.user_id > q.acertado) order by e.user_id limit 50;
$$;

create function public.queda_acertou(p_vez uuid, p_user uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not vigia_continua(p_vez) then return false; end if;
  update hub_queda set acertado = p_user where id;
  return true;
end $$;

-- Todos acertados: desliga a reserva automática e zera a contagem, juntos. A que o time ligou à mão fica.
create function public.queda_acabou(p_vez uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not vigia_continua(p_vez) then return false; end if;
  update hub_reserva set ligado = false, motivo = 'hub voltou', desde = null, expira_em = null where id and ligado and motivo = 'automatica';
  update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, por_acertar = null, armou = false, acertado = null where id;
  return true;
end $$;

-- A cada volta, apaga a senha guardada para uma virada que venceu. Uma vez por hora, tira do registro as sessões que o
-- Auth já não tem. Nulo = ainda não é hora. -1 = não pôde olhar.
create function public.vigia_limpeza() returns int
language plpgsql security definer set search_path = public as $$
begin
  perform apagar_viradas_vencidas();
  update hub_queda set limpeza_em = now() where id and (limpeza_em is null or limpeza_em <= now() - interval '1 hour');
  if not found then return null; end if;
  return limpar_sessoes_antigas();
end $$;

-- O que está errado neste sistema e só se vê no banco dele.
--   hub_atras  o Hub diz valer uma senha mais velha que a que este sistema já conhece, há mais de 2 minutos
create function public.vigia_medir() returns table (grupo text, alvo text, quantos int)
language sql stable security definer set search_path = public as $$
  select 'hub_atras', null::text, count(*)::int from hub_senha where hub_atras_desde < now() - interval '2 minutes' having count(*) > 0;
$$;

revoke execute on function public.hub_respondeu(uuid), public.queda_falhou(uuid), public.queda_aberta(), public.queda_proximas(), public.queda_acertou(uuid, uuid),
  public.queda_acabou(uuid), public.vigia_limpeza(), public.vigia_medir() from public, anon, authenticated, service_role;
grant execute on function public.reserva_ligada(), public.hub_respondeu(uuid), public.queda_falhou(uuid), public.queda_aberta(), public.queda_proximas(), public.queda_acertou(uuid, uuid),
  public.queda_acabou(uuid), public.vigia_limpeza(), public.vigia_medir() to service_role;
