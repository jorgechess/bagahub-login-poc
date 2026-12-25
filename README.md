# bagahub-login-poc

Prova de conceito de um **login central** ("Hub") para vários sistemas: a pessoa tem uma conta só, entra no Hub (nick e senha, ou Google) e cada sistema continua com o próprio banco.

- **É uma prova de conceito. Não use em produção.**
- **Só dados fictícios.** Pessoas, nicks, endereços (`*.test`) e senhas são inventados a cada execução. Nenhum sistema de verdade é tocado nem descrito aqui.
- O objetivo é responder, com testes que se repetem, a seis perguntas sobre esse desenho usando o Supabase Auth: o Hub como servidor OAuth 2.1 / OpenID Connect e cada sistema aceitando o Hub como provedor OIDC próprio.

## As peças

| Pasta | O que é |
|---|---|
| `hub/` | Supabase local do Hub: configuração e banco (pessoas, acessos, contas ligadas, fila de avisos, gancho do token) |
| `sistema-a/` | Supabase local de um sistema fictício de nick e senha |
| `sistema-b/` | Supabase local de um sistema fictício de e-mail e senha |
| `src/web/` | Um servidor pequeno com três papéis: as páginas do Hub (login, consentimento, time) e o servidor de cada sistema |
| `src/falso/` | Provedor falso, no papel do Google |
| `src/prova/` | Segredos da execução, preparo, casos de integração, resumo e busca por segredo |
| `testes/` | O que roda sem Docker: regras, páginas contra um Supabase de mentira e o SQL em banco de memória |
| `.github/workflows/poc.yml` | O roteiro que sobe tudo no GitHub Actions (só com disparo manual) |

## Como o desenho funciona, em poucas linhas

- **Quem decide quem entra em qual sistema é o gancho do token do Hub.** Ele roda em toda emissão e renovação de token e confere: pessoa ativa, sem troca de senha pendente, com acesso àquele sistema e com a conta dela naquele sistema confirmada pelo time. A página de consentimento é só cortesia: a aprovação pode ser feita direto na API, então ela não é barreira.
- **Conta ligada = o time confirmou.** O sistema só aceita a entrada se a conta em que a pessoa caiu é a que o time registrou para ela. Senão, a ligação é desfeita.
- **Tirar o acesso** chega ao sistema por um aviso do Hub (segundos) e, se o aviso se perder, por uma consulta a cada 60 segundos. Além disso, o banco do sistema só entrega dado a quem o Hub confirmou há menos de 240 segundos.
- **Reserva.** Se o Hub cai, o sistema liga uma reserva com prazo: o login antigo do sistema volta a valer, só para quem estava ativo. O time pode retirar alguém no próprio sistema, e essa retirada local não é desfeita pelo Hub.
- **Gancho do token do sistema.** Decide se o login antigo do sistema pode emitir token: só na reserva, ou na primeira ligação de uma conta que o time já confirmou.

Nos nomes de constantes e de casos aparecem dois rótulos curtos: **H4** é o gancho do token do Hub; **S2** é o gancho do token do sistema.

## Como rodar

**Sem Docker**, em qualquer máquina com Node 22 ou mais novo:

```
npm ci
npm run tipos     # confere os tipos
npm run teste     # unidade + páginas contra um Supabase de mentira + SQL em memória
npm run busca     # procura segredo e chave nos arquivos
```

**Com os três Supabase**, no GitHub Actions: o roteiro `poc.yml`, disparado à mão. Ele gera os segredos, sobe Hub, Sistema A e Sistema B com a CLI do Supabase, prepara, sobe as páginas e roda `npm run prova`. O resultado sai no resumo da execução e no artefato `resultados-da-prova`. A execução inteira leva perto de 40 minutos.

Para rodar localmente com Docker, siga os mesmos passos do roteiro: `npm run segredos`, `supabase start --workdir <pasta>` nas três pastas, `npm run preparar`, as três páginas (`PAPEL=hub|a|b npm run web`), `npm run falso` e `npm run prova`. É preciso que o nome `host.docker.internal` aponte para a própria máquina.

## Como ler o resultado

Um resultado por pergunta: **sim**, **não**, **parcial**, **provisório** ou **não respondido**.

- **Nada vira "sim" por ausência.** Caso pulado, ambiente que não subiu ou dependência que faltou sai "não respondido", e a execução termina em erro.
- "O banco negou" é só resposta 200 com lista vazia, e "a página caiu" é só 401 ou 403. Qualquer outro status derruba o caso como **erro**. Toda negativa tem um controle positivo ao lado; sem o controle, o caso sai "erro".
- **Provisório**: o caminho funcionou, mas faltou rodar caso de segurança, ou o caso rodou com a ligação entre as contas semeada direto no banco.
- Uma pergunta pode sair **"parcial e provisório"**: os dois aparecem juntos.
- A execução fica vermelha se alguma pergunta ficar em "não" ou "não respondido". **Isso é esperado**: o provedor OIDC próprio do Supabase exige emissor HTTPS público, então um Hub local em `http` deve ser recusado (teste 0.2a). É uma limitação do ambiente de teste local, não do desenho.

## O que cada pergunta prova

| Nº | Pergunta | Casos | Depende do provedor próprio aceitar o Hub local? |
|---|---|---|---|
| 0 | Três Supabase sobem juntos no mesmo executor, e o sistema aceita o Hub local como provedor? | 0.1, 0.2a | é o próprio teste |
| 1 | Entrou no Hub uma vez: o segundo sistema abre sem senha? | 1, 1h | sim (o `1h` mostra só o lado do Hub) |
| 2 | A senha embaralhada (bcrypt) de um sistema entra no Hub sem a pessoa trocar? | 2 | não |
| 3 | As contas se ligam sem duplicar e sem ligar a pessoa errada? | 3a, 3b, 3c, 3c2, 3f, 3i e os de apoio | sim, na maior parte |
| 4 | Quem não é cadastrado, ou não tem acesso, fica de fora, inclusive aprovando direto pela API? | 4a, 4b, 4e, 4f, 4g, 4h, 4i | não |
| 5 | Tirar o acesso derruba página e API em até 5 minutos? E devolver funciona? | 5, 5d, 5e | não (sem ele, com ligação semeada: provisório) |
| 6 | Com o Hub fora, a reserva deixa entrar sem furar a retirada? | 6a, 6b, 6c, 6f, 6g | não (idem) |

## O que não está montado, ou roda pela metade

- **Teste 0.2 só tem o primeiro degrau** (o Hub local direto, em `http`). Um Hub local atrás de HTTPS, um túnel público ou um projeto no ar não estão montados. Se o primeiro degrau for recusado, os casos de ponta a ponta saem "não respondido".
- **3c2** (nick igual ao de outra pessoa) roda três versões e sai **parcial**: a ligação errada chega a existir por instantes e é desfeita; a tentativa de leitura nesse intervalo só é provada no SQL em memória.
- **3f** sai **parcial**: só o modo com a confirmação de e-mail ligada.
- **5e** sem o provedor próprio sai **parcial**: a devolução pelo aviso é testada; a devolução só pela entrada do Hub, não.
- **6f** costuma sair **parcial**: com o caminho entre o sistema e o Hub cortado, uma retirada feita no Hub só vale depois da retirada local. É uma limitação conhecida da reserva, medida pelo teste.
- **Não montados**, aparecem como "não respondido": 3e (troca de e-mail no sistema), 3g (ligação dupla), 3h (ligar identidade direto pela API), 4c e 4d (segundo provedor falso), 6d e 6e (variações da reserva).
- Só o Google tem provedor falso. O login antigo do Sistema B é e-mail e senha.

## O que os testes sem Docker não provam

`npm run teste` usa dois substitutos:

- **PGlite**, um Postgres em memória, com um esqueleto mínimo do que o Supabase traz pronto. Prova a lógica das funções e das permissões escritas aqui. **Não é o Supabase**: não prova que o Auth chama os ganchos com esse formato, nem as permissões reais do esquema `auth`, nem o comportamento da API de dados. Com uma conexão só, também não prova corrida entre duas transações.
- **Um Supabase de mentira** nos testes das páginas. Prova que o código decide certo dado o que o Auth responde. Não prova que o Auth de verdade responde assim.

Quem prova o resto é a execução com os três Supabase.

## Limites desta prova

- O servidor web é mínimo (`node:http`, sessão em memória) e as chamadas ao Supabase são HTTP puro. Serve para o teste, não para uso.
- Qualquer membro do time fictício cadastra pessoa com qualquer papel; os identificadores recebidos não são validados antes de entrar em filtros; o cookie de sessão não é trocado no login. Tudo isso teria de ser resolvido antes de qualquer uso real.
- Um sistema ligado ao Hub consegue ler a conta da pessoa no Hub com o token que recebe (`GET /auth/v1/user`), inclusive as identidades que ela ligou. O teste 4h mede isso.
- As telas e regras reais do Google, carga, custo e entrega de e-mail não são testados.

## Segredos

`npm run segredos` gera tudo a cada execução, em `.segredos/` e `hub/supabase/` (fora do git): chave de assinatura do Hub, chaves dos sistemas, senha do primeiro membro do time. Os clientes OAuth são criados na hora. Nenhuma chave está gravada nos arquivos, e o roteiro não usa segredos do GitHub.

Como o repositório é público, os registros e o artefato da execução também são. O roteiro descarta a saída do `supabase start` (que imprime as chaves locais) e passa os registros por uma limpeza de chaves e tokens antes de publicar; sem a limpeza, nada é publicado.

`npm run busca` confere os padrões de segredo. Se existir um arquivo local `.termos-proibidos.txt` (fora do git, um termo por linha), confere também que nenhum desses termos aparece nos arquivos; sem o arquivo, a busca avisa.
