-- O resultado, no SISTEMA: 24 itens. Item que não rodou aparece como "não rodou" e nunca vale como passou.
-- Repetição: "falhou" fica para sempre. "erro" cede ao resultado da última vez, mas não some: aparece em "repeticao" e em
-- "motivos_dos_erros", e toda etapa que já deu erro ganha uma linha.
with previstos (item, pergunta, o_que_responde) as (values
  ('a0.protecoes_de_pe',            'base', 'as proteções foram criadas e estão ligadas'),
  ('a1.funcao_do_vigia_publicada',  '1',    'a função vigia, nos dois projetos, carregou com os arquivos de fora da pasta dela'),
  ('a2.gancho_ligado',              'base', 'o dono ligou o gancho do token no sistema'),
  ('a3.ligacao_manual_ligada',      'base', 'o dono ligou a ligação manual no sistema'),
  ('b1.vigias_acordam_sozinhos',    '2',    'a tarefa agendada acorda os dois vigias a cada 30 segundos'),
  ('b2.vigia_entrega_sozinho',      '2',    'conta e senha chegaram ao sistema só pelo vigia do Hub'),
  ('c1.retirada_avisada',           '8',    'aviso entregue: a leitura direta é cortada em até 5 minutos'),
  ('c2.retirada_com_aviso_perdido', '8',    'aviso perdido: também, pela espera real de 4 minutos'),
  ('d1.banco_grava_o_bloqueio',     '3',    'a retirada grava o bloqueio na conta do Auth, e a senha e a renovação são recusadas'),
  ('d2.bloqueio_sozinho_basta',     '3',    'só o bloqueio, com a sessão viva, recusa a senha e a renovação'),
  ('e1.reserva_liga_sozinha',       '4',    'sem o Hub, a reserva liga em até 3 minutos'),
  ('e2.queda_avisada',              '4',    'e o time é avisado em até 3 minutos'),
  ('e3.ativa_entra_na_reserva',     '4',    'quem é ativo entra com a senha e lê'),
  ('e4.retirados_ficam_fora',       '4',    'quem foi retirado não entra'),
  ('e5.quem_esta_dentro_continua',  '4',    'quem já estava dentro não perde a leitura'),
  ('e6.reserva_desliga_na_volta',   '4',    'o Hub volta: a reserva desliga, e a senha e a sessão dela param'),
  ('f1.identidade_nao_sai',         'plano', 'a pessoa não desliga a própria identidade do Hub'),
  ('g1.vigia_do_sistema_parado',    '5',    'avisado em até 3 minutos do último sinal'),
  ('g2.vigia_do_hub_parado',        '5',    'avisado em até 3 minutos do último sinal'),
  ('g3.protecao_caida',             '5',    'avisado em até 3 minutos'),
  ('h1.limite_do_codigo',           '6',    'quantos códigos errados o Auth deixa tentar de um mesmo endereço'),
  ('h2.chave_publica_invalida',     '7',    'o que o Hub responde a uma chave pública inválida'),
  ('i1.ativa_volta_ao_de_sempre',   '3',    'tudo desinstalado: quem é ativo entra e lê'),
  ('i2.retirados_seguem_fora',      '3',    'tudo desinstalado: quem foi retirado continua sem entrar')
), ordenado as (
  select item, estado, visto,
         row_number() over (partition by item order by (estado = 'falhou') desc, id desc) as lugar,
         count(*) over (partition by item) as vezes,
         count(*) filter (where estado = 'erro') over (partition by item) as erros
  from public.prova_resultado
), vale as (
  select item, estado, visto, case when vezes > 1 then format('rodou %s vezes, %s com erro', vezes, erros) end as repeticao from ordenado where lugar = 1
), motivos as (
  select item, jsonb_agg(coalesce(visto -> 'motivo', visto) order by id) as motivos from public.prova_resultado where estado = 'erro' group by item
)
select p.item, p.pergunta, p.o_que_responde, coalesce(v.estado, 'não rodou') as estado, v.repeticao, m.motivos as motivos_dos_erros, v.visto
from previstos p left join vale v using (item) left join motivos m using (item)
union all
select v.item, '', case when v.estado = 'passou' then 'esta etapa deu erro e foi repetida até o fim' else 'a etapa parou no meio' end, v.estado, v.repeticao, m.motivos, null
from vale v join motivos m using (item) where v.item like 'etapa.%'
order by 1;
