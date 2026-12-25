-- O resultado: 22 itens. Item que não rodou aparece como "não rodou": nunca some, e nunca vale como passou.
-- Repetição: "falhou" fica para sempre, mesmo que uma repetição passe. "erro" é defeito da montagem e cede ao
-- resultado da última vez; a coluna "repeticao" conta quantas vezes rodou e quantas deram erro.
with previstos (item, o_que_responde) as (values
  ('i2.protecoes_de_pe',             'os três gatilhos foram criados e o banco os vê ligados'),
  ('i3.sem_resto',                   'o teste da instalação não deixou nada'),
  ('i4.senha_sem_cifra',             'o Auth guarda a senha em bcrypt simples (começa por $2)'),
  ('p1.contas',                      'as contas inventadas foram criadas'),
  ('p2.provedor',                    'o Auth hospedado aceitou o provedor próprio'),
  ('e1.pessoa_certa',                'o gancho rodou, pôs a marca e a pessoa certa leu'),
  ('e2.pessoa_errada',               'o gatilho recusou a identidade errada vinda do Auth'),
  ('e3.primeira_ligacao',            'a sessão da primeira ligação não lê'),
  ('e4.senha_antiga_nao_troca',      'quem só tem a senha antiga não a troca'),
  ('e5.login_antigo',                'o login antigo é recusado com a reserva desligada'),
  ('q1.entrada_para',                'sem o gatilho, a entrada para'),
  ('q2.primeira_ligacao_para',       'sem o gatilho, a primeira ligação para'),
  ('q3.quem_esta_dentro_continua',   'quem já estava dentro continua'),
  ('q4.saida_vista_pelo_gatilho',    'a saída de uma identidade dispara o terceiro gatilho e apaga os códigos'),
  ('q5.sistema_tira_identidade',     'a função do sistema tira a identidade errada e os códigos'),
  ('v1.nao_reabre_na_hora',          'recriar o gatilho não reabre na hora'),
  ('v2.a_volta_e_registrada',        'o banco percebe a volta'),
  ('v3.espera_seis_minutos',         'e segura a entrada por 6 minutos'),
  ('f1.codigo_guardado_venceu',      'o código guardado na volta venceu antes de a entrada reabrir'),
  ('f2.reabre_sozinha',              'depois da espera, a entrada reabre'),
  ('f3.limpeza_enxerga_as_sessoes',  'a limpeza enxerga as sessões do Auth'),
  ('f4.sistema_encerra_sessoes',     'a função do sistema apaga as sessões no Auth')
), senha as (
  select case when count(*) > 0 and bool_and(encrypted_password like '$2%') then 'passou' else 'falhou' end as estado
  from auth.users where email in ('dona_prova@contas.interno.test', 'nova_prova@exemplo.test')
), ordenado as (
  select item, estado, visto,
         row_number() over (partition by item order by (estado = 'falhou') desc, id desc) as lugar,
         count(*) over (partition by item) as vezes,
         count(*) filter (where estado = 'erro') over (partition by item) as erros
  from public.prova_resultado
), vale as (
  select item, estado, visto, erros, case when vezes > 1 then format('rodou %s vezes, %s com erro', vezes, erros) end as repeticao
  from ordenado where lugar = 1
)
select p.item, p.o_que_responde,
       coalesce(case when p.item = 'i4.senha_sem_cifra' then (select estado from senha) else v.estado end, 'não rodou') as estado,
       v.repeticao, v.visto
from previstos p left join vale v using (item)
union all
-- toda etapa que já deu erro aparece com os motivos, mesmo depois de repetida até o fim: erro nunca some
select v.item, case when v.estado = 'passou' then 'esta etapa deu erro e foi repetida até o fim' else 'a etapa parou no meio' end,
       v.estado, v.repeticao,
       (select jsonb_build_object('motivosDosErros', jsonb_agg(r.visto -> 'motivo' order by r.id)) from public.prova_resultado r where r.item = v.item and r.estado = 'erro')
from vale v where v.item like 'etapa.%' and v.erros > 0
order by 1;
