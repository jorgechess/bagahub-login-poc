-- O fim, ou a parada no meio. Rodar nos DOIS projetos, o Hub primeiro: tira as tarefas agendadas e apaga os segredos do
-- cofre e das tabelas. Depois disto nada anda sozinho e as funções publicadas não abrem para ninguém. Os resultados ficam
-- até o projeto ser apagado. Não tem volta: para continuar o ensaio seria preciso instalar de novo, em outro projeto.
select cron.unschedule(jobid) from cron.job where jobname in ('hub-vigia', 'hub-vigia-historico', 'prova-olhar');
delete from vault.secrets where name in ('vigia_url', 'vigia_segredo');
delete from public.prova_memoria where true;
delete from public.prova_controle where true;
delete from net._http_response where true;
select (select count(*) from cron.job) as tarefas, (select count(*) from vault.secrets) as segredos, (select count(*) from public.prova_memoria) as memoria;
