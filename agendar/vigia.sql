-- Ligar o vigia: a tarefa agendada que o acorda a cada 30 segundos. O mesmo arquivo vale para o Hub e para cada sistema.
-- NÃO é migração: fica fora da pasta migrations de propósito, porque depende de dois segredos e da função já publicada.
-- A ordem inteira está em agendar/LEIA.md. Rodar de novo é seguro: a tarefa de mesmo nome é trocada, não duplicada.
--
-- Antes, uma vez, no painel do banco (os valores ficam no cofre do Supabase, não na tarefa):
--   select vault.create_secret('<endereço da função vigia>', 'vigia_url');
--   select vault.create_secret('<o mesmo valor de VIGIA_SEGREDO>', 'vigia_segredo');
--
-- O segredo só acorda o vigia. É por isso que não se usa aqui a chave de serviço: a fila de pedidos do pg_net guarda o
-- cabeçalho até o pedido sair, e quem entra no banco consegue lê-la.

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

do $$
begin
  if (select count(*) from vault.decrypted_secrets where name in ('vigia_url', 'vigia_segredo') and coalesce(decrypted_secret, '') <> '') <> 2 then
    raise exception 'PARADO: guarde antes vigia_url e vigia_segredo no cofre (vault.create_secret). Nada foi agendado.';
  end if;
end $$;

-- A tarefa só põe o pedido na fila e termina na hora. Por isso uma volta lenta pode cruzar com a seguinte: quem impede
-- que as duas trabalhem juntas é a vez guardada em hub_vigia, e não o agendador.
select cron.schedule('hub-vigia', '30 seconds', $tarefa$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'vigia_url'),
    headers := jsonb_build_object('content-type', 'application/json', 'authorization',
      'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'vigia_segredo')),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  )
$tarefa$);

-- O agendador anota cada execução e não limpa sozinho: são 2.880 linhas por dia. Guarda 3 dias.
select cron.schedule('hub-vigia-historico', '17 6 * * *', $tarefa$
  delete from cron.job_run_details where end_time < now() - interval '3 days'
$tarefa$);

-- Conferir, uns 2 minutos depois:
--   select ultimo_sinal, voltas from public.hub_vigia;
--   select status_code, count(*) from net._http_response group by 1;      -- 200 = o vigia respondeu
-- Desligar:
--   select cron.unschedule('hub-vigia');
