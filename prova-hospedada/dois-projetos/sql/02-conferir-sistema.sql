-- No SISTEMA, logo depois do 01-instalar.sql e antes do 03. O corpo de cada função instalada é o do arquivo?
-- O md5 é do corpo sem espaços nem quebras de linha. Os valores saíram da migração instalada em memória; um teste
-- refaz a conta (testes/hospedada/dois-projetos.test.ts). Só passa com todas iguais, nenhuma a mais, nenhuma a menos.
with esperadas (funcao, corpo) as (values
  ('acesso_valido()', 'c9887cba08d9cb6553493a5746c5cb6a'),
  ('assinatura_das_protecoes()', '25fc13a5674a673d604aba13fe2d583d'),
  ('credencial_travada(p_user uuid)', '1c440f529c80ff5756ea4f4a7fa77276'),
  ('encerrar_sessoes(p_user uuid)', '6dd7894748557980f9d3e378086785ed'),
  ('existe_conta(p_nick text, p_email text, p_exceto uuid)', 'ebec0bca32fbc846852971b84b0ffa84'),
  ('gancho_antes_de_criar(event jsonb)', 'b4f48a555f6f263178c283e790f21095'),
  ('gancho_token(event jsonb)', '7d4ffa20532dd90a1221cb60600aa6b3'),
  ('gravar_estado_do_hub(p_user uuid, p_sub uuid, p_ativo boolean, p_papel text, p_nivel text, p_origem text, p_confirmada boolean, p_versao bigint)', '411ce4ca7f768870115496b2a4eacddf'),
  ('guardar_credencial()', 'e9323ee13b9b07e2263c1650720214e5'),
  ('hub_sub_esperado(p_user uuid)', 'd17adffb2858e2f9f605ecd76b2b8b56'),
  ('identidade_mudou()', '084030b509c2d80ce56ee0b23ff97dbe'),
  ('identidades_hub(p_user uuid)', '504f8f47cddb89f929cc396f9df7ba23'),
  ('liberar_retirada_local(p_user uuid)', 'a7517f97f262d06f977cc1f0492e8a41'),
  ('limpar_hub_sub(p_sub uuid)', 'c0b90b0fbb40e4bd8ec72eb3a4a82ffa'),
  ('limpar_identidades_estranhas()', '81b07d690b66d11032375d2fa798c891'),
  ('limpar_sessoes_antigas(p_limite integer)', 'f70118d6d181f31e43b8c55979bb1ba6'),
  ('marcar_fim_da_reserva()', '052d32fe1b231c620267ea9d88545675'),
  ('nasceu_pelo_login_antigo(amr jsonb)', 'c3c7fd51dd2d65f0568fe2286cd2145d'),
  ('nega(mensagem text)', 'e6bb84c98b592186aca17d185d4aa962'),
  ('pendencia_acabou()', '80af5072485c60b4331349a164df521b'),
  ('proteger_retirada_local()', 'e4fe33903bff5f47b84a2e3b6dfce472'),
  ('registrar_protecoes()', 'b113a4bfe77b1a54a174c3f83274faf6'),
  ('registrar_sessao(p_sessao uuid, p_user uuid, p_sub uuid, p_metodo text)', 'b13e0d29b52be984c2e9c61ea1b529a6'),
  ('remover_identidade_hub(p_user uuid, p_sub text)', 'dc40b93d0adce1d346c3ad072f0c91e4'),
  ('reserva_ligada()', '3baabd2fbfce4a27edf005188332c422'),
  ('reserva_mudou()', '0a61d86d776f68655cd21b6fda5b182d'),
  ('retirar_local(p_user uuid)', '1b0ab529683e2b47b746798ec8ba14bd'),
  ('saida_de_identidade(p_user uuid, p_era_a_certa boolean)', '20d2ea1c399d5846089549460d92689f'),
  ('situacao_das_protecoes()', '838f9cffbdd8a9c9917255b4dfeea7e1'),
  ('tirar_identidade(p_user uuid, p_sub text)', '20e539cf98885bf4a594e0a667a0f8fa'),
  ('travar_credencial(p_user uuid)', '9d8fbdc003ee305b4c14dfb0dbb39359'),
  ('trocar_senha_pelo_time(p_user uuid, p_hash text)', '318cf61725c29369cf7866d47cef110c'),
  ('vigiar_identidades()', 'ea1a62d6a5085e2b6a0da24a477010f3')
), instaladas as (
  select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as funcao,
         md5(regexp_replace(p.prosrc, '\s+', '', 'g')) as corpo
  from pg_proc p where p.pronamespace = 'public'::regnamespace
)
select case when count(*) filter (where e.corpo is distinct from i.corpo) = 0 then 'passou' else 'falhou' end as conferencia,
       count(i.funcao) as instaladas, count(e.funcao) as esperadas,
       string_agg(coalesce(e.funcao, i.funcao), '; ') filter (where e.corpo is distinct from i.corpo) as diferentes
from esperadas e full join instaladas i using (funcao);
