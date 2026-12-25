-- O resultado. Item que não rodou aparece como "não rodou": nunca some, e nunca vale como passou.
-- Se um item foi repetido, vale o PIOR estado dele: repetir não apaga uma falha.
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
  ('v1.nao_reabre_na_hora',          'recriar o gatilho não reabre na hora'),
  ('v2.a_volta_e_registrada',        'o banco percebe a volta'),
  ('v3.espera_seis_minutos',         'e segura a entrada por 6 minutos'),
  ('f1.codigo_guardado_venceu',      'o código guardado na volta venceu antes de a entrada reabrir'),
  ('f2.reabre_sozinha',              'depois da espera, a entrada reabre'),
  ('f3.limpeza_enxerga_as_sessoes',  'a limpeza enxerga as sessões do Auth')
), senha as (
  select case when count(*) > 0 and bool_and(encrypted_password like '$2%') then 'passou' else 'falhou' end as estado
  from auth.users where email in ('dona_prova@contas.interno.test', 'nova_prova@exemplo.test')
), pior as (
  select item, (array_agg(estado order by case estado when 'falhou' then 1 when 'erro' then 2 else 3 end))[1] as estado,
         (array_agg(visto order by case estado when 'falhou' then 1 when 'erro' then 2 else 3 end))[1] as visto
  from public.prova_resultado group by item
)
select p.item, p.o_que_responde,
       coalesce(case when p.item = 'i4.senha_sem_cifra' then (select estado from senha) else r.estado end, 'não rodou') as estado,
       r.visto
from previstos p left join pior r using (item)
union all
-- uma etapa que parou no meio aparece com o motivo
select r.item, 'a etapa parou no meio', r.estado, r.visto from pior r where r.item like '%.parou'
order by 1;
