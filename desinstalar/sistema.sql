-- Desligar tudo e desinstalar o Hub de um sistema. NÃO é migração: fica fora da pasta migrations de propósito,
-- para nenhuma ferramenta rodar sozinha. É o passo 6. A ordem inteira, que não se troca:
--
--   1. Esconder o botão "Entrar pelo Hub" do sistema.
--   2. Descadastrar o Hub (custom:hub) como forma de entrar no Auth do sistema. Fora de ordem, o Auth ligaria
--      sozinho quem tem o mesmo e-mail interno, assim que o gatilho saísse.
--   3. Tirar todos do grupo (no servidor do sistema: POST /local/grupo/tirar-todos). Encerra as sessões e as
--      ligações com o Hub. Quem estava retirado continua bloqueado, também na conta do Auth.
--   4. Esperar a validade de uma entrada já emitida (jwt_expiry do Auth; 1 hora por padrão).
--      Para ver o que falta a qualquer momento, sem mudar ninguém de situação:
--        select public.conferir_desligamento();
--   5. Desligar o gancho do token no Auth.
--   6. Rodar este arquivo, dizendo antes que o passo 5 foi feito:
--        set hub.gancho_desligado = 'sim';
--      Se a validade no Auth for maior que 1 hora, diga também: set hub.validade = '2 hours';
--
-- EMERGÊNCIA (ninguém consegue entrar): faça SÓ o passo 5. Quem não virou volta a entrar; quem foi retirado
-- segue bloqueado pela conta do Auth; quem virou para de ler em até 1 hora, até o gancho voltar ou o time
-- tirá-lo do grupo. Não rode este arquivo numa emergência.
--
-- O que fica depois: public.hub_auditoria, com o que o time fez por este sistema, e public.hub_bloqueio, com a lista de quem segue bloqueado e o bloqueio que cada um já tinha
-- por outro motivo. Sem as funções daqui, devolver o acesso é tirar o bloqueio (banned_until) no painel do Auth,
-- ou pôr de volta o valor da coluna "antes", se houver. E ficam duas funções neutras no lugar dos ganchos: se
-- alguém esquecer o gancho apontado para elas, ninguém fica do lado de fora.
--
-- Roda numa transação: se parar no meio, nada saiu.

begin;

do $$
declare
  falta jsonb;
begin
  if to_regprocedure('public.conferir_desligamento(interval)') is null then
    raise exception 'DESINSTALAÇÃO PARADA: a convivência não está instalada neste banco.';
  end if;
  falta := public.conferir_desligamento(greatest(coalesce(nullif(current_setting('hub.validade', true), ''), '1 hour')::interval, interval '1 hour'));
  if jsonb_array_length(falta) > 0 then
    raise exception 'DESINSTALAÇÃO PARADA: %', falta;
  end if;
  if coalesce(current_setting('hub.gancho_desligado', true), '') <> 'sim' then
    raise exception 'DESINSTALAÇÃO PARADA: passo 5. Desligue o gancho do token no Auth e diga: set hub.gancho_desligado = ''sim''';
  end if;
end $$;

-- Os gatilhos nas tabelas do Auth.
drop trigger hub_vigiar_identidades on auth.identities;
drop trigger hub_identidade_mudou on auth.identities;
drop trigger hub_guardar_credencial on auth.users;

-- A trava, em toda tabela que a tiver.
do $$
declare
  p record;
begin
  for p in select schemaname, tablename, policyname from pg_policies
           where permissive = 'RESTRICTIVE' and concat(qual, with_check) like '%acesso_valido()%' loop
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end $$;

-- O vigia: a tarefa agendada (se houver) e o que ele guardava. "if exists": a instalação dele é uma migração à parte.
-- O vigia do Hub e o de fora vão avisar que este parou: tire o sistema deles também.
do $$
begin
  if to_regclass('cron.job') is not null then
    execute 'select cron.unschedule(jobid) from cron.job where jobname in (''hub-vigia'', ''hub-vigia-historico'')';
  end if;
end $$;
drop table if exists public.hub_vigia, public.hub_vigia_problema, public.hub_queda;
drop function if exists
  public.vigia_comecar(uuid), public.vigia_continua(uuid), public.vigia_terminar(uuid), public.vigia_idade_s(),
  public.vigia_problemas(text, jsonb, jsonb), public.vigia_avisou(text, jsonb, boolean), public.vigia_exigir_chave(text), public.vigia_dia(),
  public.vigia_sinal(text), public.vigia_de_fora(text, jsonb, jsonb), public.vigia_de_fora_avisou(text, jsonb, boolean),
  public.vigia_de_fora_dia(text, boolean), public.vigia_de_fora_esquecer(text, jsonb), public.vigia_nova_chave(), public.hub_respondeu(uuid), public.queda_falhou(uuid), public.queda_aberta(), public.queda_proximas(),
  public.queda_acertou(uuid, uuid), public.queda_acabou(uuid), public.vigia_limpeza(), public.vigia_medir();

-- A pool e o nick vindos do Hub. O valor que cada conta tem fica. As tabelas e as funções que são do sistema (o modelo) também.
drop trigger if exists cadastro_ao_sair on public.hub_convivencia;
drop table if exists public.hub_cadastro, public.hub_cadastro_config;
drop function if exists public.usar_cadastro(text, boolean), public.aplicar_cadastro(uuid, uuid, jsonb), public.cadastro_ao_sair(), public.saidas_por_dizer(uuid),
  public.saida_dita(uuid, bigint), public.cadastro_da_conta(uuid);

-- As sessões das páginas. Quem estava dentro entra de novo.
drop table if exists public.paginas_guardados, public.paginas_sessoes, public.paginas_vezes, public.paginas_freio;
drop function if exists
  public.paginas_limpar(), public.sessao_ler(text), public.sessao_criar(text, text, int, text), public.sessao_gravar(text, text, int),
  public.sessao_apagar(text), public.sessao_tentar(text), public.sessao_acertou(text, boolean), public.sessao_devolver(text), public.guardado_por(text, text, text, int, int),
  public.guardado_ver(text, text), public.guardado_tirar(text, text), public.guardado_comecar(text, text), public.guardado_terminar(text, text, text),
  public.paginas_de_vez_em_quando(text, int), public.freio_limpar(), public.freio_passar(text, int, int);

-- Os ganchos ficam neutros.
create or replace function public.gancho_token(event jsonb) returns jsonb
language sql immutable as $$ select jsonb_build_object('claims', event -> 'claims') $$;
create or replace function public.gancho_antes_de_criar(event jsonb) returns jsonb
language sql immutable as $$ select '{}'::jsonb $$;

drop table public.hub_estado, public.hub_sessao, public.hub_quarentena, public.hub_reserva, public.hub_ligacao_pendente,
  public.hub_credencial, public.hub_protecao, public.hub_convivencia, public.hub_virada, public.hub_aviso_guardado,
  public.hub_senha, public.hub_time;
-- hub_bloqueio fica só com quem segue bloqueado.

drop function
  public.hub_sub_esperado(uuid), public.reserva_ligada(), public.acesso_valido(), public.acesso_valido_de_quem_virou(),
  public.assinatura_das_protecoes(), public.situacao_das_protecoes(), public.registrar_protecoes(), public.nega(text),
  public.registrar_sessao(uuid, uuid, uuid, text), public.nasceu_pelo_login_antigo(jsonb), public.gancho_de_quem_virou(jsonb),
  public.travar_credencial(uuid), public.credencial_travada(uuid), public.guardar_credencial(), public.pendencia_acabou(),
  public.marcar_fim_da_reserva(), public.trocar_senha_pelo_time(uuid, text), public.encerrar_sessoes(uuid),
  public.limpar_sessoes_antigas(int), public.reserva_mudou(), public.saida_de_identidade(uuid, boolean),
  public.tirar_identidade(uuid, text), public.proteger_retirada_local(), public.retirar_local(uuid),
  public.liberar_retirada_local(uuid), public.gravar_estado_do_hub(uuid, uuid, boolean, text, text, text, boolean, bigint),
  public.limpar_hub_sub(uuid), public.remover_identidade_hub(uuid, text), public.identidades_hub(uuid),
  public.existe_conta(text, text, uuid), public.limpar_identidades_estranhas(), public.vigiar_identidades(),
  public.identidade_mudou(), public.situacao_da_conta(uuid), public.marcar_no_auth(uuid, boolean),
  public.amr_tem_oauth(jsonb), public.entrada_social_de_sempre(uuid), public.sessao_nao_e_de_sempre(uuid, jsonb),
  public.encerrar_todas_as_sessoes(uuid), public.deve_bloquear(uuid), public.acertar_bloqueio(uuid),
  public.bloqueio_acompanha(), public.conferir_bloqueios(), public.liberar_para_o_hub(uuid),
  public.registrar_conta_do_hub(uuid), public.confirmar_senha_nova(uuid, uuid, text, bigint), public.concluir_virada(uuid, uuid, uuid, bigint),
  public.tirar_do_grupo(uuid, text), public.pessoas_no_grupo(), public.pessoas_a_conferir(),
  public.conferir_desligamento(interval), public.identidade_social(uuid), public.retirada_de_novo(uuid),
  public.conta_da_pessoa(uuid), public.senha_e_de_outra(uuid), public.senha_nao_vale(uuid), public.definir_senha(uuid, text),
  public.receber_senha_do_hub(uuid, text, bigint), public.senha_anunciada(uuid, uuid, bigint, uuid),
  public.tirar_entrada_social(uuid, text), public.eh_do_time(), public.time_fora_do_hub(),
  public.marcar_perguntada(uuid), public.apagar_viradas_vencidas(), public.senha_de_sempre(uuid), public.quem_e_do_time(), public.autorizar_aparelho(uuid, uuid, uuid), public.tirar_aparelho(uuid, uuid),
  public.autorizar_time_pelo_painel(uuid, uuid), public.anotar_do_time(uuid, text, uuid, jsonb), public.concluir_anotacao(bigint, text), public.ler_auditoria(int);

commit;
