-- No HUB, logo depois do 01-instalar.sql e antes do 03. O corpo de cada função instalada é o do arquivo?
-- O md5 é do corpo sem espaços nem quebras de linha. Os valores saíram da migração instalada em memória; um teste
-- refaz a conta (testes/hospedada/dois-projetos.test.ts). Só passa com todas iguais, nenhuma a mais, nenhuma a menos.
with esperadas (funcao, corpo) as (values
  ('avisar_ligacao(p_sistema text, p_chave text, p_sub uuid, p_conta_ref text, p_entrou boolean)', '91d485bce6f358da8cbf5d58b0ead82b'),
  ('chave_confere(p_sistema text, p_chave text)', '59dcf3ef51f7d4dc374aa2bf52f5338d'),
  ('eh_equipe()', 'b636d65b422f2b98f54e733af38e171f'),
  ('enfileirar_aviso()', '2be2333512a17a351b0ad95626132dfd'),
  ('enfileirar_aviso_da_ligacao()', '0c5e546faff4c96aa7686cb775398a85'),
  ('enfileirar_aviso_da_pessoa()', 'b5e888fa553fb563e07f17064f40b8f4'),
  ('estado_da_pessoa(p_sistema text, p_chave text, p_sub uuid)', 'f17d825736ccbe17886dcbd5d0a73d29'),
  ('gancho_antes_de_criar(event jsonb)', 'b4f48a555f6f263178c283e790f21095'),
  ('gancho_token(event jsonb)', '2fb46000c6658f40c3577d033e898ea5'),
  ('nega(mensagem text)', 'e6bb84c98b592186aca17d185d4aa962'),
  ('numerar_ligacao()', '2b4f390f7458d4b319b1d8ac768b2ea0'),
  ('ping_sistema(p_sistema text, p_chave text)', 'c2a000d91dfa099734590c2ac870fdd1'),
  ('revogar_consentimento(p_pessoa uuid, p_client uuid)', '9538ba8e2401d1df24c6feececf49e98'),
  ('sem_cliente()', '1a09c8bc47fbf20d0f18b7e31937ce9b'),
  ('travar_email()', '1acadb4f5c83e742679057c22e72fcfc')
), instaladas as (
  select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as funcao,
         md5(regexp_replace(p.prosrc, '\s+', '', 'g')) as corpo
  from pg_proc p where p.pronamespace = 'public'::regnamespace
)
select case when count(*) filter (where e.corpo is distinct from i.corpo) = 0 then 'passou' else 'falhou' end as conferencia,
       count(i.funcao) as instaladas, count(e.funcao) as esperadas,
       string_agg(coalesce(e.funcao, i.funcao), '; ') filter (where e.corpo is distinct from i.corpo) as diferentes
from esperadas e full join instaladas i using (funcao);
