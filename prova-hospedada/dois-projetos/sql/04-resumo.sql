-- O resultado, no SISTEMA: 18 itens. Item que não rodou aparece como "não rodou" e nunca vale como passou.
-- Repetição: "falhou" fica para sempre. "erro" cede ao resultado da última vez, mas NUNCA some: a coluna
-- "repeticao" conta quantos erros houve em cada item, "motivos_dos_erros" diz cada motivo, e toda etapa que já deu
-- erro ganha uma linha, mesmo depois de repetida com sucesso.
with previstos (item, o_que_responde) as (values
  ('i1.protecoes_de_pe',                     'os gatilhos do sistema foram criados e estão ligados'),
  ('a1.hub_publica_descoberta',              'o Hub hospedado publica descoberta e chave assimétrica'),
  ('a2.segredos_cifrados',                   'os segredos foram do Hub ao sistema sem ninguém ver'),
  ('a3.sistema_aceita_o_hub',                'o sistema aceita o Hub por OIDC'),
  ('a4.gancho_do_hub_ligado',                'o gancho do token do Hub está ligado e nega quem não tem cadastro'),
  ('b1.entra_pelo_hub',                      'a pessoa consente, entra e lê só o que é dela'),
  ('b2.segunda_vez_sem_senha',               'a segunda entrada não pede senha nem consentimento'),
  ('b3.outro_sistema_e_token_de_identidade', 'a mesma sessão abre outro sistema, e o token de identidade confere'),
  ('c1.negar_consentimento',                 'dizer não no consentimento não liga nada'),
  ('c2.primeira_ligacao',                    'conta com outro e-mail: não lê antes de ligar, lê depois'),
  ('d1.pessoa_errada',                       'a pessoa errada é recusada pelo gatilho'),
  ('d2.sem_acesso',                          'quem não tem acesso é recusado pelo Hub'),
  ('e1.correcao_de_ligacao_errada',          'o time corrige uma ligação feita por engano'),
  ('f1.retirada_chega',                      'tirar o acesso no Hub derruba no sistema'),
  ('f2.nao_entra_de_novo',                   'e a pessoa não entra de novo'),
  ('g1.reserva_mantem_quem_esta_dentro',     'sem o Hub, a reserva mantém quem estava dentro'),
  ('g2.ativa_entra_pela_reserva',            'sem o Hub, a pessoa ativa entra pela reserva'),
  ('g3.retirada_nao_entra',                  'sem o Hub, quem perdeu o acesso não entra')
), ordenado as (
  select item, estado, visto,
         row_number() over (partition by item order by (estado = 'falhou') desc, id desc) as lugar,
         count(*) over (partition by item) as vezes,
         count(*) filter (where estado = 'erro') over (partition by item) as erros
  from public.prova_resultado
), vale as (
  select item, estado, visto, erros,
         case when vezes > 1 then format('rodou %s vezes, %s com erro', vezes, erros) end as repeticao
  from ordenado where lugar = 1
), motivos as (
  -- o motivo escrito; quando o item não tem um, tudo o que ele viu na vez do erro
  select item, jsonb_agg(coalesce(visto -> 'motivo', visto) order by id) as motivos from public.prova_resultado
  where estado = 'erro' group by item
)
select p.item, p.o_que_responde, coalesce(v.estado, 'não rodou') as estado, v.repeticao, m.motivos as motivos_dos_erros, v.visto
from previstos p left join vale v using (item) left join motivos m using (item)
union all
select v.item, case when v.estado = 'passou' then 'esta etapa deu erro e foi repetida até o fim' else 'a etapa parou no meio' end,
       v.estado, v.repeticao, m.motivos, null
from vale v join motivos m using (item) where v.item like 'etapa.%'
order by 1;
