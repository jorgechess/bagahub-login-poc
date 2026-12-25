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
| `src/falso/` | Provedor falso, no papel do Google e do Discord |
| `src/prova/` | Segredos da execução, porteiro e endereço temporário, preparo com checagem curta, casos de integração, resumo, limpeza dos registros e busca por segredo |
| `testes/` | O que roda sem Docker: regras, páginas contra um Supabase de mentira e o SQL em banco de memória |
| `.github/workflows/poc.yml` | O roteiro que sobe tudo no GitHub Actions (só com disparo manual) |

## Como o desenho funciona, em poucas linhas

- **Quem decide quem entra em qual sistema é o gancho do token do Hub.** Ele roda em toda emissão e renovação de token e confere: pessoa ativa, sem troca de senha pendente, com acesso àquele sistema e com a conta dela naquele sistema confirmada pelo time. A página de consentimento é só cortesia: a aprovação pode ser feita direto na API, então ela não é barreira.
- **Conta ligada = o time confirmou.** O servidor do sistema só aceita a entrada se a conta em que a pessoa caiu é a que o time registrou para ela. Senão, a ligação é desfeita.
- **A trava do banco.** Mesmo com token válido, o banco do sistema só entrega dado a quem o Hub confirmou há menos de 240 segundos, e só se a conta tem a identidade do Hub que o estado diz, e nenhuma outra.
- **Tirar o acesso** chega ao sistema por um aviso do Hub (segundos) e, se o aviso se perder, por uma consulta a cada 60 segundos.
- **Reserva.** Se o Hub cai, o sistema liga uma reserva com prazo: o login antigo do sistema volta a valer, só para quem estava ativo. O time pode retirar alguém no próprio sistema, e essa retirada local não é desfeita pelo Hub.
- **Gancho do token do sistema.** Decide se o login antigo do sistema pode emitir token: só na reserva, ou na primeira ligação de uma conta que o time já confirmou.

Nos nomes de constantes e de casos aparecem dois rótulos curtos: **H4** é o gancho do token do Hub; **S2** é o gancho do token do sistema.

## O endereço temporário do Hub

O provedor OIDC próprio do Supabase só aceita emissor **HTTPS público**: recusa `http`, `localhost` e endereço de rede privada. Um Hub local, sozinho, é recusado com "URL must use HTTPS". Para a prova, o Hub fictício ganha um endereço HTTPS temporário, por um túnel rápido da Cloudflare (`cloudflared`, sem conta), só durante a execução.

- **Ordem de subida.** O endereço só existe depois que o túnel abre, e o Hub precisa dele antes de subir, porque é o emissor que ele publica. Então: porteiro → túnel → `npm run tunel` (lê o endereço e troca a linha `jwt_issuer` do `config.toml` do Hub, só na cópia de trabalho) → `supabase start` do Hub → os dois sistemas → checagem curta → cadastro do provedor.
- **O que fica exposto.** O túnel não aponta para o Supabase. Aponta para o **porteiro** (`src/prova/porteiro.ts`), que deixa passar cinco rotas do Auth do Hub e responde 404 para todo o resto:
  - a descoberta e as chaves públicas (`.well-known/openid-configuration`, `.well-known/jwks.json`);
  - o começo do login (`oauth/authorize`), a troca do código (`oauth/token`, que exige o segredo do cliente) e os dados da pessoa (`oauth/userinfo`, que exige o token dela).

  Ficam fechados: a API de dados, as rotas de administração do Auth, o login por senha, o cadastro, as páginas e o banco. Nenhuma chave de administração passa pelo endereço. A volta dos provedores falsos vai direto ao Hub local, sem passar pelo porteiro.
- **Por quanto tempo.** Do passo que abre o túnel até o fim do trabalho (menos de 20 minutos). O endereço muda a cada execução e deixa de existir quando o `cloudflared` para.
- **De onde vem o `cloudflared`.** Da página de versões oficial do projeto no GitHub, com versão fixa e soma SHA-256 conferida antes de rodar. Só dentro do executor.
- **Checagem curta.** Antes da prova longa, `npm run preparar` confere pelo endereço público a descoberta (emissor igual, letra por letra, ao cadastrado; endereços em HTTPS), as chaves, as rotas fechadas e o cadastro do provedor nos dois sistemas. Se algo falhar, o trabalho para ali, com a mensagem inteira no registro e em `resultados/checagem.json`.
- O endereço temporário aparece nos registros públicos. Chave e token, não.

Um túnel rápido é para teste: não tem garantia de disponibilidade e aceita até 200 pedidos simultâneos. Se ele cair no meio da execução, os casos de ponta a ponta falham ou saem "erro".

## Como rodar

**Sem Docker**, em qualquer máquina com Node 22 ou mais novo:

```
npm ci
npm run tipos     # confere os tipos
npm run teste     # unidade + páginas contra um Supabase de mentira + SQL em memória
npm run busca     # procura segredo e chave nos arquivos
```

**Com os três Supabase**, no GitHub Actions: o roteiro `poc.yml`, disparado à mão. Ele gera os segredos, abre o endereço temporário, sobe Hub, Sistema A e Sistema B com a CLI do Supabase, faz a checagem curta, sobe as páginas e roda `npm run prova`. O resultado sai no resumo da execução e no artefato `resultados-da-prova`.

**Tempo.** As execuções completas feitas até aqui levaram de 16 a 17 minutos. Os casos acrescentados depois (ver abaixo) devem somar de 1 a 3 minutos; o limite do trabalho é de 45.

## Como ler o resultado

Um resultado por pergunta: **sim**, **não**, **parcial**, **provisório** ou **não respondido**.

- **Nada vira "sim" por ausência.** Caso pulado, ambiente que não subiu ou dependência que faltou sai "não respondido", e a execução termina em erro.
- "O banco negou" é só resposta 200 com lista vazia, e "a página caiu" é só 401 ou 403. Qualquer outro status derruba o caso como **erro**.
- **Controles.** Um caso cuja resposta certa é uma recusa tem, ao lado, um controle positivo pelo mesmo caminho (o mesmo token lendo uma tabela sem a trava; quem tem acesso recebendo token; a pessoa certa conseguindo o que a errada não consegue; uma troca legítima que se completa). Sem o controle, o caso sai "erro". **Quatro casos não têm controle próprio** e valem menos por isso: 4e e 4i (comparam contagens e o destino final), 4f (a recusa da página; o controle está em outro caso, o 1h) e 3f (só um dos dois modos).
- **Provisório**: o caminho funcionou, mas faltou rodar caso de segurança, ou o caso rodou com a ligação entre as contas semeada direto no banco.
- Uma pergunta pode sair **"parcial e provisório"**: os dois aparecem juntos.
- A execução fica vermelha se alguma pergunta ficar em "não" ou "não respondido", ou se a checagem curta parar o trabalho.

## O que cada pergunta prova

| Nº | Pergunta | Casos de núcleo | Casos de segurança |
|---|---|---|---|
| 0 | Três Supabase sobem juntos no mesmo executor, e o sistema aceita o Hub como provedor? | 0.1, 0.2a | |
| 1 | Entrou no Hub uma vez: o segundo sistema abre sem senha? | 1 | 1h |
| 2 | A senha embaralhada (bcrypt) de um sistema entra no Hub sem a pessoa trocar? | 2 | |
| 3 | As contas se ligam sem duplicar e sem ligar a pessoa errada? | 3a, 3b, 3c, 3c2, 3f, 3i | 3d, 3e, 3g, 3h, 3c2.direto, 3b.excecao, 3.avisos, 3i.criacao |
| 4 | Quem não é cadastrado, ou não tem acesso, fica de fora, inclusive aprovando direto pela API? | 4a, 4b, 4f, 4g | 4c, 4d, 4e, 4h, 4i |
| 5 | Tirar o acesso derruba página e API em até 5 minutos? E devolver funciona? | 5, 5d, 5e | |
| 6 | Com o Hub fora, a reserva deixa entrar sem furar a retirada? | 6a, 6b, 6b.antes, 6c, 6f, 6g | 6d, 6e |

**Última execução completa** (antes dos casos acrescentados): perguntas 1, 2 e 5 "sim"; 3 "parcial e provisório"; 4 "provisório"; 6 "parcial e provisório". Foram 28 casos aprovados, 3 parciais (3c2, 3f e 6f) e 7 ainda não montados. Os sete estão montados agora e **ainda não rodaram contra os três Supabase**.

### Casos acrescentados depois dessa execução

| Caso | O que faz | Controle |
|---|---|---|
| 3d (refeito) | Logada no Hub, a pessoa troca o próprio e-mail para o endereço de outra conta e **confirma** a troca pelos dois links da caixa de teste. O e-mail não pode mudar no banco | Outra pessoa, pelo mesmo caminho, troca para um endereço que o time autorizou, e a troca se completa |
| 3e | O mesmo num sistema: troca para um endereço do domínio interno, confirmada, com a sessão da primeira ligação e com a sessão que entrou pelo Hub | Troca para um endereço comum, pelo mesmo caminho, que se completa |
| 3g | Liga a identidade de outra pessoa do Hub numa conta já ligada; e tenta pôr a mesma identidade numa segunda conta | A dona da conta entra antes e depois; a pessoa certa liga a segunda conta pelo mesmo caminho |
| 3h | Com a sessão da primeira ligação, pede a ligação direto na API do Auth, logando no Hub como a pessoa errada. A conferência do servidor não roda | O token lê a tabela sem trava; no fim a pessoa certa liga e lê |
| 3c2 (completado) e 3c2.direto | A pessoa de nick igual faz o login pelo Hub direto no Auth do sistema, fica com o token e tenta ler **enquanto a ligação errada existe** | O mesmo token lê a tabela sem trava; a dona da conta lia antes e volta a ler depois |
| 4c | "Discord" falso cujo e-mail é o e-mail de contato de uma pessoa cadastrada, que não o ligou: não entra, não cria conta, não é ligado | A mesma conta do Discord falso funciona quando a própria pessoa, logada, a liga |
| 4d | Uma segunda pessoa tenta ligar a conta do Google falso que já é de outra | Na mesma sessão, ela liga uma conta do Google falso que estava livre |
| 5d (refeito) | Separa três coisas: entrada nova depois da retirada (quem recusa é o gancho); renovação de pessoa desativada com a sessão ainda viva (quem recusa é o gancho); renovação depois da retirada (recusada porque a sessão foi apagada, não pelo gancho) | A renovação funciona antes de qualquer mudança |
| 6d | Retirada no Hub cujo aviso se perde, e o Hub cai em seguida: a pessoa entra pela reserva? A retirada no próprio sistema derruba? | A pessoa ativa entra pela reserva na mesma janela |
| 6e | O Hub volta: a reserva desliga sozinha e o login antigo volta a ser recusado | A mesma pessoa entrou pelo login antigo com o Hub fora |

## O que não está montado, ou sai parcial por construção

- **3c2.direto e 3h saem "parcial" quando o achado se confirma.** Fazendo o login (ou a ligação) direto no Auth do sistema, sem a página, a conferência da conta não roda: a pessoa errada fica com uma sessão válida na conta de outra, e a ligação errada fica de pé até alguém entrar pela página. O que impede a leitura é só a trava do banco, e só nas tabelas que a têm. É uma limitação do desenho, medida pelo teste.
- **3f** sai **parcial**: só o modo com a confirmação de e-mail ligada.
- **6d e 6f** costumam sair **parcial**: o sistema só conhece o último estado que recebeu do Hub. Uma retirada feita no Hub que não chegou ao sistema só vale depois da retirada feita no próprio sistema.
- **3d sem a proteção ligada** não roda aqui: que o caso falharia sem ela está provado só no SQL em memória.
- Só há um "Google" e um "Discord" falsos, e o Discord falso não imita nenhuma regra do Discord de verdade: é um segundo provedor. O login antigo do Sistema B é e-mail e senha.
- A prova com endereço temporário mostra que o provedor próprio aceita um Hub com emissor HTTPS público. Não é um Hub hospedado de verdade: o Supabase do Hub continua local.
- As perguntas 5 e 6 rodam só no Sistema A.

## O que os testes sem Docker não provam

`npm run teste` usa dois substitutos:

- **PGlite**, um Postgres em memória, com um esqueleto mínimo do que o Supabase traz pronto. Prova a lógica das funções e das permissões escritas aqui. **Não é o Supabase**: não prova que o Auth chama os ganchos com esse formato, nem as permissões reais do esquema `auth`, nem o comportamento da API de dados. Com uma conexão só, também não prova corrida entre duas transações.
- **Um Supabase de mentira** nos testes das páginas e do porteiro. Prova que o código decide certo dado o que o Auth responde. Não prova que o Auth de verdade responde assim, nem que o túnel funciona, nem que a caixa de teste de e-mail responde como o código espera.

Quem prova o resto é a execução com os três Supabase.

## Limites desta prova

- O servidor web é mínimo (`node:http`, sessão em memória) e as chamadas ao Supabase são HTTP puro. Serve para o teste, não para uso.
- Qualquer membro do time fictício cadastra pessoa com qualquer papel; os identificadores recebidos não são validados antes de entrar em filtros; o cookie de sessão não é trocado no login. Tudo isso teria de ser resolvido antes de qualquer uso real.
- Um sistema ligado ao Hub consegue ler a conta da pessoa no Hub com o token que recebe (`GET /auth/v1/user`), inclusive as identidades que ela ligou. O teste 4h mede isso.
- A conferência da conta mora no servidor do sistema. Quem fala direto com o Auth do sistema não passa por ela (casos 3h e 3c2.direto).
- As telas e regras reais do Google e do Discord, carga, custo e entrega de e-mail de verdade não são testados.

## Segredos e registros públicos

`npm run segredos` gera tudo a cada execução, em `.segredos/` e `hub/supabase/` (fora do git): chave de assinatura do Hub, chaves dos sistemas, senha do primeiro membro do time. Os clientes OAuth são criados na hora. Nenhuma chave está gravada nos arquivos, e o roteiro não usa segredos do GitHub.

Como o repositório é público, os registros e o artefato da execução também são. O roteiro:

- descarta a saída do `supabase start`, que imprime as chaves locais;
- não publica o registro cru do `cloudflared`, só o endereço;
- passa os registros por `npm run limpar-registros` antes de publicar; sem a limpeza, nada é publicado. Ela tira os segredos da execução, tudo com cara de token ou chave, e todo valor que apareça ao lado de um nome conhecido (`refresh_token`, `access_token`, `client_secret`, `code`, `apikey`, cabeçalho de autorização), o que cobre os tokens de renovação curtos.

`npm run busca` confere os padrões de segredo nos arquivos. Se existir um arquivo local `.termos-proibidos.txt` (fora do git, um termo por linha), confere também que nenhum desses termos aparece; sem o arquivo, a busca avisa.
