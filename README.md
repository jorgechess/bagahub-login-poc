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
| `src/web/pagina.ts`, `src/web/recursos/` | As peças das telas (cabeçalho, bloco creme, campo, botão, aviso), o estilo, as letras (Anton e Figtree, licença SIL OPEN FONT 1.1, ao lado) e uma marca de exemplo |
| `src/vigia/` | O que anda sozinho: o vigia do Hub, o de cada sistema, o de fora, e o aviso ao time |
| `hub/supabase/functions/`, `sistema-*/supabase/functions/` | O vigia como função do Supabase. **Ainda não publicada nem rodada** |
| `src/vercel/`, `vercel.json` | O que vai para a Vercel: as páginas do Hub ou de um sistema, com o mesmo código do servidor local, e o vigia de fora como rota agendada. `npm run montar-vercel` monta o pacote em `.vercel/output`. **Ainda não publicado nem rodado lá** |
| `agendar/` | O SQL que agenda o vigia de dentro, e o passo a passo para ligar e desligar todos. Fora das migrações de propósito |
| `src/falso/` | Provedor falso, no papel do Google e do Discord, e o canal de avisos de mentira |
| `src/prova/` | Segredos da execução, porteiro e endereço temporário, preparo com checagem curta, casos de integração, resumo, limpeza dos registros e busca por segredo |
| `roteiros/` | O que o time faz, passo a passo: liberar um jogador por vez, senha vencida com o Hub fora, dois donos, celular perdido |
| `desinstalar/` | O roteiro para desligar tudo e tirar o Hub de um sistema, na ordem certa. Fora das migrações de propósito |
| `padrao/` | **O caminho para ligar ao Hub um sistema que já tem jogadores**, igual para todos: o diagnóstico (só lê), o pacote que se instala parado, o passo a passo e a desinstalação. É o que se instala num sistema de verdade; as migrações de `sistema-*/` são só da prova. **Só rodou em memória** |
| `ensaio-padrao/` | O ensaio do pacote de `padrao/` contra o Supabase local de verdade, no GitHub Actions (`ensaio-padrao.yml`, só com disparo manual). **Ainda não rodou lá; só em memória** |
| `prova-hospedada/` | SQL e função para repetir o essencial num projeto Supabase hospedado e descartável, com um provedor de login de mentira. **Rodou em 25/12/2026: 22 de 22 itens passaram.** Em `dois-projetos/`, a prova seguinte: um Hub hospedado de verdade ligado a um sistema hospedado. **Rodou em 25/12/2026: 18 de 18 itens passaram.** Cobriu só a primeira migração de cada lado: a convivência dos dois logins, a senha nova e os vigias ficaram de fora. Em `vigilancia/`, o ensaio dos vigias trabalhando sozinhos, com todas as migrações: tarefa agendada, bloqueio no Auth, reserva, avisos e limites, em 24 itens. **Ainda não rodou no hospedado; só em memória.** `npm run juntar` monta cada função num arquivo só, se a publicação não aceitar os arquivos de `src/`. Nunca publicar num projeto de verdade |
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

## As telas

As telas do jogador e da equipe são HTML do servidor e funcionam **sem JavaScript**. O script só mostra a senha digitada e copia a sorteada. As que moram num sistema (a entrada dele, a emergência, o acesso retirado) são esboços cinza: o visual final é o do próprio sistema.

- **Marca.** No repositório há só uma de exemplo, em `src/web/recursos/marca-exemplo/`. A de verdade fica numa pasta fora dele, com um `marca.json` igual, o logo e o ícone; quem sobe o servidor a indica em `PASTA_DA_MARCA`. Fora do modo de teste, sem ela o servidor não sobe.
- **O nome do sistema** vem do cadastro do Hub (`sistemas.nome`), nunca do endereço que a pessoa abriu. Antes do login, quem liga o pedido ao sistema é a função `sistema_do_pedido` (migração `20261227000001_nome_na_entrada.sql`), que lê a tabela de pedidos do Auth. Se ela não achar, só some a frase "Você vai entrar no ...". **Ainda não rodou contra o Auth de verdade.**
- **Proteções da página.** Ela só carrega o que o próprio servidor serve, não abre dentro de outra página, só envia formulário para cá, e envio vindo de outro endereço é recusado (`src/web/mini.ts`). Tudo o que entra numa tela passa por `h\`...\``, que escapa.
- **Um endereço só.** O Hub atende no endereço configurado. Com `www` e sem `www` são endereços diferentes: um formulário enviado pelo outro é recusado. Por isso o outro precisa redirecionar para o configurado antes de chegar aqui.
- **Texto de fora não vai para a tela.** Quando o Auth recusa, a página mostra uma frase daqui e, no máximo, um código da lista de `src/web/recusas.ts`. O texto original vai para o registro, sem token nem segredo.
- **"Entrando".** Depois da senha, a ida ao sistema passa por uma página que segue sozinha. Redirecionar direto do formulário para outro endereço seria barrado pela política da página.
- **As da equipe** (`src/web/equipe.ts`) são a lista, o cadastro, a página de cada um, liberar, retirar e a senha provisória. Cada página e cada envio perguntam de novo ao banco se aquela sessão manda na equipe. Os atos são os mesmos das rotas JSON `/equipe/...`.
- **As do dono** (`src/web/donos.ts`, em `/equipe-e-donos`) são a lista da equipe e de quem espera um dono, pôr e tirar, mudar de papel, o celular perdido e "Não foi ele". O papel só muda com o código do celular que o dono viu na página: trocado no meio, nada muda. "Não foi ele" troca a senha **antes** de tirar o código; se o código não sai, a senha aparece do mesmo jeito, e tentar de novo não gera outra. O que elas precisam do banco está na migração `20261231000001_telas_do_dono.sql`, só do Hub: a lista (o código mora no Auth, que a API de dados não lê), a recusa de pedir o papel que a pessoa já tem, e o nome de cada recusa.
- **A pool e o nick** (`src/web/cadastro.ts`, migração `20270101000001_pool_e_nick.sql`) também são do dono: ver "A pool e o nick de cada pessoa".
- **Uma ligação errada se desfaz** na página do jogador, por qualquer pessoa da equipe; na de quem é da equipe, só por um dono. A página mostra o nick da conta ligada, que o Hub pergunta ao sistema (`/api/hub/nick`).
- **Só um dono mexe no acesso, nas ligações e na senha de quem é da equipe, e ninguém no próprio acesso.** Quem segura é o banco (migração `20261228000001_trava_da_equipe.sql`): os atos são funções dele, chamadas com o token de quem pede, e a chave do servidor não grava mais nessas tabelas. A mesma migração só deixa entrar o número da conta na forma padrão: escrito de outro jeito, ele passaria por outra conta, e a regra "uma conta, uma pessoa" não a seguraria.
- **A senha provisória é sorteada** (`src/lib/sorteio.ts`): quatro palavras de uma lista de mais de 1.600, uma entre mais de 7 trilhões. Fica guardada, cifrada, na sessão de quem sorteou, por até meia hora, e aparece uma vez.
- **O Hub faz cinco perguntas a cada sistema**, com o segredo dele e só de leitura: a situação das contas que ele já conhece (`/api/hub/situacoes`), a conta de um nick inteiro (`/api/hub/conta`), o nick de uma conta (`/api/hub/nick`), as pools de lá (`/api/hub/pools`) e o nick e a pool das contas que ele já conhece (`/api/hub/cadastro`). Um sistema que não responde não derruba a lista.
- **A sessão mora no banco do próprio lado** (`src/web/guarda.ts`, migração `20261229000001_sessoes_das_paginas.sql`): a do Hub no Hub, a do sistema no sistema. Assim as páginas podem rodar em várias cópias, e reiniciar uma não desconecta ninguém. O número do cookie vai só como resumo, e o conteúdo, cifrado com uma chave que só o servidor das páginas tem: quem lê o banco não vê token nem senha, nem monta um cookie. Os erros de senha e de código e o uso único da senha sorteada são contados no banco, antes de conferir: dois pedidos ao mesmo tempo, em cópias diferentes, não passam do limite. Um cookie cifrado, sem banco, seria mais simples, mas quem guardasse um antigo voltaria a contagem atrás e continuaria dentro depois de sair. Com o banco fora do ar a página pede para tentar de novo, e ninguém é desconectado.
- **O freio por endereço de quem visita** (`src/web/freio.ts`, migração `20261230000001_freio_por_endereco.sql`). Na Vercel, todo pedido ao Auth sai dos endereços dela, e o [limite do Auth](https://supabase.com/docs/guides/auth/rate-limits) passa a ser do grupo inteiro: 30 logins de uma vez e 30 por minuto. Sem o freio, uma pessoa insistindo impede todas de entrar.
  - **Os números.** Cabem 20 tentativas por endereço, e volta 1 a cada 20 segundos. Logins, códigos do celular e visitas que criam sessão contam separado. Vinte pessoas na mesma internet entram no mesmo minuto. Quem insiste gasta um décimo do que o Auth repõe para logins.
  - **De onde vem o endereço.** De `x-vercel-forwarded-for`, que a Vercel escreve com o endereço de quem se conectou. [A documentação](https://vercel.com/docs/headers/request-headers) diz isso de `x-forwarded-for`, e que os dois são iguais. Que ela descarta um `x-vercel-forwarded-for` vindo de fora fica **a confirmar na medida 3b do ensaio**. Só a entrada da Vercel o lê; no servidor local não há freio. No IPv6 conta a rede (/56).
  - **Nunca por nick:** qualquer um trancaria um jogador só sabendo o nome dele. O que sobra é quem divide a mesma internet: um insistindo faz os outros dali esperarem.
  - **O que fica guardado.** Um resumo do endereço, feito com uma chave tirada de `SESSAO_CHAVE`, até o balde encher: no máximo 7 minutos depois da última tentativa. Sai no pedido seguinte de qualquer pessoa, sem depender do vigia.
  - **Banco sem contar:** cada cópia do servidor conta sozinha, com os mesmos números. Nem porta aberta, nem todos trancados.
  - **Até onde segura.** Dois endereços juntos esvaziam o lote inicial do Auth, que se recompõe em segundos. Dez insistindo sem parar tomam tudo o que ele repõe (cinco, nos códigos, e só com conta). Daí em diante quem defende é a Vercel: ver `agendar/LEIA.md`, parte 4.
  - **Repassar o endereço ao Auth** (`Sb-Forwarded-For`) ficou para depois. Exige ligar a opção no projeto e fazer essas chamadas com a chave secreta, no lugar da pública que as páginas usam hoje. Passa a ser preciso quando mais de 30 pessoas entrarem no mesmo minuto, ou se o registro mostrar o Auth respondendo 429 sem ataque. De todo modo, antes de abrir para todos.
- **Para abrir num navegador, sem Docker:** `testes/hospedada/mundo-das-telas.ts` sobe o Hub e os dois sistemas sobre bancos em memória, com um Auth de mentira.

## O endereço temporário do Hub

O provedor OIDC próprio do Supabase só aceita emissor **HTTPS público**: recusa `http`, `localhost` e endereço de rede privada. Um Hub local, sozinho, é recusado com "URL must use HTTPS". Para a prova, o Hub fictício ganha um endereço HTTPS temporário, por um túnel rápido da Cloudflare (`cloudflared`, sem conta), só durante a execução.

- **Ordem de subida.** O endereço só existe depois que o túnel abre, e o Hub precisa dele antes de subir, porque é o emissor que ele publica. Então: porteiro → túnel → `npm run tunel` (lê o endereço e troca a linha `jwt_issuer` do `config.toml` do Hub, só na cópia de trabalho) → `supabase start` do Hub → os dois sistemas → checagem curta → cadastro do provedor.
- **O que fica exposto.** O túnel não aponta para o Supabase. Aponta para o **porteiro** (`src/prova/porteiro.ts`), que deixa passar cinco rotas do Auth do Hub e responde 404 para todo o resto:
  - a descoberta e as chaves públicas (`.well-known/openid-configuration`, `.well-known/jwks.json`);
  - o começo do login (`oauth/authorize`), a troca do código (`oauth/token`, que exige o segredo do cliente) e os dados da pessoa (`oauth/userinfo`, que exige o token dela).

  Ficam fechados: a API de dados, as rotas de administração do Auth, o login por senha, o cadastro, as páginas e o banco. Nenhuma chave de administração passa pelo endereço. A volta dos provedores falsos vai direto ao Hub local, sem passar pelo porteiro.
- **Por quanto tempo.** Do passo que abre o túnel até o fim do trabalho: cerca de 45 a 60 minutos no modo padrão, e no máximo os 75 do limite. O endereço muda a cada execução e deixa de existir quando o `cloudflared` para.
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

**Dois modos**, escolhidos ao disparar. Um por execução; o resumo diz qual foi pedido e o que o banco dos sistemas mostrou.

| Modo | O que é | O que roda |
|---|---|---|
| `com-gatilho` (padrão) | O sistema como ele se instala | Todas as perguntas, e o caso que desliga os gatilhos por alguns segundos para mostrar a entrada parar (3.fecha) |
| `sem-gatilho` | **Só para teste.** Os gatilhos de `auth.identities` ficam desligados e o "falhar fechado" é anulado, para as defesas de trás trabalharem contra o Auth de verdade | Perguntas 0 e 3, mais os casos 3.tras |

O modo `sem-gatilho` não é uma chave do sistema: nem a migração nem os servidores sabem que ele existe. Quem muda o banco é a própria prova (`src/prova/modo.ts`), por dentro do contêiner local, e ela se recusa fora do GitHub Actions ou num banco que não seja local.

**Tempo.** A última execução completa teve cerca de 17 minutos só de casos, fora a subida do ambiente. Os casos da convivência e da senha devem somar de 1 a 3 minutos no modo padrão; os dos vigias, de 15 a 20; e a segunda leva (senha, segunda etapa e recusa do Hub), de 6 a 8, quase tudo espera de verdade. Com a subida do ambiente, de 45 a 60 minutos; a última execução com tudo isso levou 49. Os casos da pool e do nick, que vieram depois, devem somar de 2 a 3. O modo `sem-gatilho` deve levar de 15 a 25: cada identidade errada desfeita suspende a conta por 90 segundos. São estimativas; o limite do trabalho é de 75.

## Como ler o resultado

Um resultado por pergunta: **sim**, **não**, **parcial**, **provisório** ou **não respondido**.

- **Nada vira "sim" por ausência.** Caso pulado, ambiente que não subiu ou dependência que faltou sai "não respondido", e a execução termina em erro.
- "O banco negou" é só resposta 200 com lista vazia, e "a página caiu" é só 401 ou 403. Qualquer outro status derruba o caso como **erro**.
- **Controles.** Um caso cuja resposta certa é uma recusa tem, ao lado, um controle positivo pelo mesmo caminho (o mesmo token lendo uma tabela sem a trava; quem tem acesso recebendo token; a pessoa certa conseguindo o que a errada não consegue; uma troca legítima que se completa). Sem o controle, o caso sai "erro". **Quatro casos não têm controle próprio** e valem menos por isso: 4e e 4i (comparam contagens e o destino final), 4f (a recusa da página; o controle está em outro caso, o 1h) e 3f (só um dos dois modos).
- **Provisório**: o caminho funcionou, mas algum caso de segurança não rodou ou deu erro, ou o caso rodou com a ligação entre as contas semeada direto no banco. Caso de segurança que rodou e saiu parcial torna a pergunta **parcial**, não provisória.
- Uma pergunta pode sair **"parcial e provisório"**: os dois aparecem juntos.
- **"Não roda neste modo"**: a pergunta não faz parte do modo escolhido. Não é resposta nenhuma.
- A execução fica vermelha se alguma pergunta ficar em "não" ou "não respondido", se **qualquer caso**, de núcleo ou não, falhar, der erro ou não rodar, ou se a checagem curta parar o trabalho. Só o parcial não derruba.
- Antes da prova longa, `npm run agenda` confere em até 2 minutos se a tarefa agendada acorda os vigias. Se não acorda, o registro mostra onde o caminho quebrou, e a prova segue sem o grupo dos vigias: ele sai "erro", com a causa, e o resto é medido.

## O que cada pergunta prova

| Nº | Pergunta | Casos de núcleo | Casos de segurança |
|---|---|---|---|
| 0 | Três Supabase sobem juntos no mesmo executor, e o sistema aceita o Hub como provedor? | 0.1, 0.2a | |
| 1 | Entrou no Hub uma vez: o segundo sistema abre sem senha? | 1 | 1h |
| 2 | A senha embaralhada (bcrypt) de um sistema entra no Hub sem a pessoa trocar? | 2 | |
| 3 | As contas se ligam sem duplicar e sem ligar a pessoa errada? | 3a, 3b, 3c, 3c2, 3f, 3i | 3d, 3e, 3g, 3h, 3c2.direto, 3c2.codigo, 3b.excecao, 3b.sessao, 3.avisos, 3.troca, 3i.criacao, 3.credencial, 3.renovacao, 3.fecha, 3.convive.fora, 3.convive.virada, 3.convive.saida, 3.convive.bloqueio, 3.convive.nova, 3.convive.social, 3.senha.nova, 3.senha.direta, 3.senha.atraso, 3.senha.provisoria, 3.senha.restaurada, 3.senha.criada, 3.senha.igual, 3.equipe.etapa, 3.equipe.senha, 3.equipe.celular, 3.equipe.sistema, 3.equipe.limite, 3.cadastro.troca, 3.cadastro.corte, 3.cadastro.recusa, 3.cadastro.antes, 3.cadastro.proprio; no modo sem-gatilho, 3.tras.entrada, 3.tras.faxina, 3.tras.codigo, 3.tras.suspensao |
| 4 | Quem não é cadastrado, ou não tem acesso, fica de fora, inclusive aprovando direto pela API? | 4a, 4b, 4f, 4g | 4c, 4d, 4e, 4h, 4i |
| 5 | Tirar o acesso derruba página e API em até 5 minutos? E devolver funciona? | 5, 5d, 5e | |
| 6 | Com o Hub fora, a reserva deixa entrar sem furar a retirada? | 6a, 6b, 6b.antes, 6c, 6f, 6g | 6d, 6e, 6.vigia.agenda, 6.vigia.dupla, 6.vigia.sistema, 6.vigia.hub, 6.vigia.protecao, 6.vigia.senha, 6.vigia.recusa, 6.vigia.fora |

**Últimas execuções** (Auth v2.200.0):

- `com-gatilho` (51943034430), 26/12/2026, commit `f7996ab`, 44 minutos: 71 casos, 67 aprovados, 4 parciais (3f, 6d, 6f e 3.equipe.limite), nenhum falhou nem deu erro. Os oito 6.vigia passaram: a tarefa agendada do banco acordou os três vigias. O 3.senha.restaurada também: o sistema se acertou sozinho em 10 segundos.
- `sem-gatilho` (51947958441), 26/12/2026, mesmo commit `f7996ab`, primeira tentativa: parou num teste em memória do vigia de fora, antes de medir qualquer caso. Era o teste, que exigia dois avisos na mesma mensagem. Corrigido depois.
- `com-gatilho`, 26/12/2026, commit `7fe3cba`, com a convivência, a senha nova e a segunda etapa: 71 casos, 58 aprovados, 4 parciais (3f, 6d, 6f e 3.equipe.limite), 1 que **falhou** e 8 com **erro**. Falhou o 3.senha.restaurada: um sistema que voltou de uma cópia não percebia sozinho a senha nova. Deram erro os oito 6.vigia: o preparo do teste entrou com uma pessoa antes de o sistema saber do acesso dela. Os dois foram corrigidos depois, e a execução seguinte passou.
- `sem-gatilho` (51932855722), 26/12/2026, mesmo commit `7fe3cba`: 25 casos, 24 aprovados, 1 parcial (3f), nenhum falhou nem deu erro.
- `com-gatilho` (51804034649): 45 casos, 42 aprovados, 3 parciais (3f, 6d e 6f), nenhum falhou. Perguntas 1, 2, 4 e 5 "sim"; 3 e 6 "parcial".
- `sem-gatilho` (51806694408): 25 casos, 23 aprovados, 1 parcial (3f) e 1 que **falhou**, o 3.tras.faxina. A identidade errada saiu e ninguém errado leu, mas a sessão da dona foi encerrada junto: quem tirou a identidade foi um aviso do Hub, e esse caminho encerrava as sessões sem olhar se a identidade certa continuava na conta. Corrigido depois.
- `sem-gatilho`, repetida depois da correção (51809693082): 25 casos, 24 aprovados, 1 parcial (3f), nenhum falhou. O 3.tras.faxina passou. Nela quem tirou a identidade errada foi a faxina; o caminho do aviso, que é o que foi corrigido, não foi exercido e segue testado só em memória.

O que elas mostraram da regra do banco do sistema, contra o Auth de verdade: o gancho grava a sessão numa tabela do sistema, a marca chega à trava, o gatilho pode ser criado e recusa a identidade errada, e as funções do banco conseguem apagar sessões e identidades nas tabelas do Auth.

Também mostraram: sem os gatilhos a entrada pelo Hub fecha, quem está dentro continua e a volta é percebida (3.fecha); a guarda da senha recusa com a mensagem dela (3.credencial); o gancho recusa a renovação de sessão fora do registro (3.renovacao); e, sem o gatilho, o gancho recusa a identidade errada, o código guardado é apagado e a conta fica suspensa (3.tras).

O que elas **não** mostraram: a limpeza das sessões antigas, o limite de tentativas da fila de avisos, a migração parando num Supabase de verdade e a espera real de 6 minutos na volta dos gatilhos (o teste adianta o relógio). As duas últimas foram vistas depois, num projeto hospedado.

**Num projeto Supabase hospedado** (25/12/2026, Postgres 17, Auth v2.200.0, projeto apagado no fim): 22 de 22 itens, sem repetição. A migração parou com a sabotagem e não deixou resto; o Auth hospedado aceitou o provedor próprio; o gatilho recusou a identidade errada; sem o gatilho a entrada fechou e, recriado, reabriu sozinha depois da espera de verdade; as funções do banco apagaram códigos, identidades e sessões do Auth. O provedor de login desse teste era de mentira: ele não mostra um Hub hospedado emitindo login.

### Onde mora a conferência da conta

Qualquer pessoa pode falar direto com o Auth de um sistema e com a API de dados dele, sem passar pela página. Por isso quem decide é o banco do sistema, e a página só confere de novo:

- **O gancho do token do sistema** só emite quando a conta tem uma única identidade do Hub e ela é a que o time confirmou. Se o sistema ainda não recebeu a confirmação, nega. O token sai com a marca da pessoa.
- **A marca nasce com a sessão e nunca é dada depois.** O gancho registra, numa tabela do sistema (`hub_sessao`), a sessão que nasce pela entrada do Hub (ou pelo login antigo com a reserva ligada). Na renovação, só a mesma sessão recebe a marca de novo. A sessão aberta pela exceção da primeira ligação não é registrada: quando a conta liga, ela para de renovar e nunca lê.
- **A trava do banco** só entrega dado quando o token traz a marca da pessoa que o estado da conta diz **e** a sessão dele está registrada. "Encerrar uma sessão" é apagar o registro: vale na hora, para o token que já existe e para a renovação, sem depender de mexer nas tabelas do Auth. Vale para as tabelas que têm a trava; a tabela de controle `linha_de_base` não tem, de propósito.
- **Quando uma identidade do Hub sai de uma conta**, o banco apaga os códigos de entrada pendentes dela e suspende a entrada pelo Hub naquela conta por um tempo (90 segundos se conseguiu apagar os códigos; 15 minutos se não conseguiu). Motivo: o Auth prende o código de entrada à conta e o deixa valer por 5 minutos; um código pedido pela pessoa errada e guardado seria trocado depois, com a conta já parecendo em ordem.
- **Sessão aberta na reserva** vale só enquanto a reserva estiver ligada. Quando o Hub volta, ela acaba e a pessoa entra de novo pelo Hub.
- **Um gatilho em `auth.identities`** não deixa a identidade errada nascer, não deixa a pessoa desligar sozinha a identidade certa, e faz toda saída de identidade passar pelo tratamento acima, mesmo quando quem tira é o próprio Auth. **É obrigatório** (ver "Falhar fechado").
- **Um gatilho em `auth.users`** guarda a senha e o e-mail da conta (ver "A senha antiga não tranca o dono").
- **Uma faxina**, chamada pelo servidor do sistema a cada volta do vigia e quando uma entrada é recusada, tira identidade do Hub fora do previsto. Sem o gatilho, enquanto ela não passa (até uns 30 segundos), o dono da conta fica sem ler; depois dela, a entrada pelo Hub na conta fica suspensa pelo tempo acima. A sessão que o dono já tinha continua valendo.

**Por que o gatilho em `auth.identities` é obrigatório.** Sem ele resta um caminho, e **uma pessoa sozinha consegue percorrê-lo, sem colisão de endereço**: (1) quem tem a senha antiga de uma conta ainda não ligada abre a sessão da primeira ligação; (2) liga à conta a própria identidade do Hub e guarda o código; (3) desliga essa identidade chamando direto a API do Auth, antes de a faxina passar; (4) se o dono ligar a conta enquanto o código vale (até 5 minutos, e os passos podem ser repetidos), (5) troca o código e recebe um token com a marca do dono, que lê os dados dele. Como a saída do passo 3 não passa pelo banco do sistema, a suspensão não nasce. Basta uma conta comum no Hub com acesso àquele sistema. A mesma coisa vale para quem foi ligado por colisão de endereço, se alguém com sessão na conta desligar a identidade. Com o gatilho, o caminho não existe: a identidade errada nem nasce.

### Falhar fechado

- **Na instalação.** A migração para com "INSTALAÇÃO PARADA" e a causa se algum dos três gatilhos não puder ser criado. Depois testa que ele dispara: tenta gravar uma identidade errada, exige a recusa pela mensagem do gatilho e desfaz tudo. Nada fica instalado pela metade.
- **A cada entrada.** O gancho do token olha o catálogo do banco naquele momento: os gatilhos existem, estão ligados, na tabela certa e com a função certa? Se não, nega a entrada pelo Hub e a primeira ligação, com o motivo. Um registro feito na instalação não conta.
- **Na volta.** Religar o gatilho não reabre a entrada na hora: um código conseguido durante a queda vale 5 minutos no Auth. O banco percebe que o gatilho foi mexido, mesmo que ninguém tenha olhado no meio, e a entrada reabre sozinha uns 6 minutos depois. Restaurar uma cópia do banco tem o mesmo efeito.
- **O que continua.** Quem já está dentro (a sessão nasceu com a proteção de pé) e a reserva (é a senha da própria conta, sem código do Hub).
- **O que não é percebido:** quem administra o banco trocar o corpo da função do gatilho por uma que não faz nada.

### A senha antiga não tranca o dono

Quem sabe a senha antiga de uma conta ainda não ligada consegue abrir a sessão da primeira ligação. Ela não lê nada, mas falava com o Auth, e podia trocar a senha e o e-mail. Exigir a senha atual não resolve: ele a conhece. O gatilho em `auth.users` recusa a troca de senha, e-mail ou telefone enquanto a primeira ligação está pendente, enquanto existe na conta alguma sessão que não nasceu pelo Hub, enquanto a reserva está ligada, e por 2 minutos depois de qualquer dessas situações acabar (um pedido já em curso no Auth não pode passar).

- **A dona troca a senha no Hub**, e só lá (ver "Uma senha só"). O e-mail ela troca no sistema, dentro pelo Hub, passados os 2 minutos da primeira ligação. A troca de e-mail precisa ser pedida com PKCE: sem ele, o Auth abre uma sessão no fim da confirmação, o gancho a nega e a troca é desfeita.
- **O time**, para quem já virou, manda trocar **no Hub** (`/equipe/senha`): a senha dela é a de lá. Para quem usa o login de sempre, define uma no sistema (`/local/senha`). Por baixo, no sistema, trabalha a função `trocar_senha_pelo_time`, que vale nas situações acima e encerra as sessões da conta; posta à mão numa conta que virou, a senha fica marcada como vencida. A API de administrador do Auth também é recusada nas situações acima.
- **O que isto não fechava:** a senha antiga abria a reserva até ser trocada. Com a convivência instalada, a virada exige a senha nova.

### Os dois logins convivendo

Um sistema que já tem gente não muda de login de uma vez. A segunda migração (`20261225000001_convivencia.sql`) decide, conta por conta:

| Situação | Login de sempre | Entrada pelo Hub |
|---|---|---|
| Não liberada (é como toda conta começa) | Como antes: entra, lê, renova e troca a senha | Recusada, sem ligar nada |
| Liberada, ainda não virou | Como antes | Aceita; é ela que faz a virada |
| Virou | Não entra; a senha nova abre só a reserva | É a entrada dela, com todas as regras acima |
| Retirada depois de virar, ou pelo time | Bloqueada | Bloqueada |

- **A virada é inteira ou não acontece.** Precisa de uma entrada pelo Hub conferida e da senha nova confirmada. Uma transação só troca a senha, encerra as sessões antigas, apaga pedidos guardados e liga as proteções. Parou antes, nada mudou. A senha nova vem do Hub (ver "Uma senha só").
- **Quem não virou não depende do Hub.** Se uma tabela ou função daqui falhar, essa pessoa continua entrando e lendo, e quem virou ou foi retirado fica de fora. O que separa os dois nessa hora é uma marca na conta do Auth (`app_metadata`).
- **O bloqueio de quem foi retirado mora também na conta do Auth** (`banned_until`), e sobrevive ao gancho desligado e à desinstalação. O bloqueio que o time já tinha posto por outro motivo é devolvido como estava. Efeito a saber: o Auth recusa a pessoa bloqueada antes de a página conferir, então a própria entrada não a devolve mais. Se o aviso da devolução se perder, quem a devolve é a pergunta que o vigia faz ao Hub a cada volta.
- **Tirar uma pessoa do grupo** pergunta ao Hub na hora. Ativa: volta ao login de sempre com a senha que a conta tem. Retirada, sem resposta do Hub, ou criada pelo Hub e sem senha: fica bloqueada até o time agir.
- **Entrada social própria do sistema e Hub não ficam na mesma conta.** O gancho recebe só "oauth", sem o provedor, e não distinguiria uma da outra. Conta com outra entrada social não é liberada (a resposta diz o motivo), e quem virou não liga uma nova. Quem não foi liberado segue como antes.
- **Conta que saiu esperando uma senha e depois foi retirada**, pelo time ou pelo Hub, só volta se o time liberar de novo. O Hub mostra isso ao time.
- **Desligar tudo** segue a ordem escrita em `desinstalar/sistema.sql`, que para se faltar um passo. **Emergência:** desligar só o gancho.
- **Aviso que chega com a conta retirada pelo time** fica guardado. Antes se perdia, e a conta liberada seguia recusada até o Hub mandar outro.

| Caso (modo com-gatilho) | O que faz | Controle |
|---|---|---|
| 3.convive.fora | Conta não liberada entra, lê, renova e troca a senha; pelo Hub, sai sem token e sem ligação | A mesma pessoa entra pelo Hub depois de virar |
| 3.convive.virada | Entra pelo Hub sem a senha nova (nada muda) e depois com ela (a sessão antiga acaba) | O token antigo lê a tabela sem trava |
| 3.convive.saida | Ativa sai e volta ao login de sempre; vira de novo, é retirada, sai e segue bloqueada | O time devolve e ela entra |
| 3.convive.bloqueio | Só o bloqueio na conta do Auth, sem retirada: senha e renovação recusadas | A mesma conta entra antes e depois |
| 3.convive.nova | O servidor cria a conta sem senha; o Auth sorteia uma; o banco a reconhece como nova | Não tem: é a medida de um fato do Auth |
| 3.convive.social | Entrada social ligada por SQL antes da liberação, antes da virada e depois dela | Sem ela, a mesma pessoa é liberada e vira |

O 5e mudou: a segunda parte media a entrada pelo Hub devolvendo o acesso sozinha; agora mede o vigia. Nos outros casos, as contas nascem já viradas, para medirem o que sempre mediram. Os seis casos passaram contra o Supabase local em 26/12/2026. A `prova-hospedada/` instala só a primeira migração, num commit fixo, e continua valendo como está; para repeti-la com a convivência, falta uma lista de conferência das funções novas.

### O pacote para um sistema que já tem gente

As migrações da prova criam tabelas de exemplo, esperam uma tabela de nicks e tiram as permissões de tudo o que há em `public`: não servem num sistema em uso. O pacote de `padrao/` é o mesmo SQL, num esquema só dele (`hub_login`), que entra sem mudar nada para ninguém. Comece por `padrao/LEIA.md`.

- **Os testes da prova rodam de novo sobre ele** (`testes/padrao/os-mesmos.*.test.ts`), sem mudar uma linha. Os que não se aplicam estão listados ali, com o motivo.
- **Um teste compara função por função** com as migrações, e guarda a lista do que mudou (`testes/padrao/pacote.test.ts`).
- **Três sistemas inventados**, um por jeito de entrar (nick e senha, e-mail e senha, link no e-mail), vão do diagnóstico à desinstalação (`testes/padrao/tres-sistemas.test.ts`). Um dia comum de uma conta é repetido antes e depois de cada passo, e tem de dar o mesmo.
- O vigia trabalha com ele quando `HUB_ESQUEMA` é `hub_login`. Nesse modo ele não cria conta a pedido do Hub: avisa o time.

### Uma senha só

Na primeira entrada pelo Hub a pessoa digita a senha que já usava, o Hub exige uma nova, e ela passa a valer no Hub e em cada sistema ligado.

- **O caminho.** O banco do Hub grava a senha e dá a ela um número que só cresce. O Hub manda a cada sistema só o embaralhado (bcrypt) e o número, pelo canal dos avisos, com nova tentativa. Antes da virada o sistema só guarda, por 15 minutos; depois dela, põe na conta na hora.
- **O número resolve a ordem.** Envio repetido não muda nada, e um atrasado não passa por cima de um mais novo. O Hub manda sempre a senha que vale na hora do envio.
- **Por fora não troca.** Um gatilho em `auth.users`, no Hub e no sistema, recusa a troca feita direto no Auth, pela pessoa, pela API de administrador ou pelo painel.
- **Quem não recebeu percebe.** Em toda consulta o Hub diz o número da senha que vale. O sistema que está atrás para de aceitar a antiga na reserva, encerra as sessões da conta e pede a nova. Um sistema restaurado de uma cópia também percebe: o vigia dele pergunta ao Hub por quem ninguém confere há mais de 1 hora, até 25 pessoas por volta (umas 50 por minuto). Até chegar a vez de cada uma, a senha da cópia abriria a reserva; o roteiro 6 de `roteiros/equipe.md` diz o que fazer ao restaurar.
- **A escolha escrita:** um sistema que não recebeu o envio **e** não consegue perguntar ao Hub não tem como saber da troca, e a reserva dele ainda abre com a senha de antes. O Hub mostra isso ao time em `/equipe/senhas`. O contrário (recusar a troca enquanto um sistema estiver fora do ar) deixaria a pessoa presa a uma senha que pode ter vazado.
- **Conta criada pelo Hub** abre a reserva a partir do momento em que a pessoa escolhe a senha dela. **Conta que mudou de pessoa** não abre com a senha da anterior.
- **Senha fácil não passa**, onde quer que uma senha seja escolhida: comum, sequência, só números ou o próprio nick, com os disfarces de sempre (`src/lib/senhas-comuns.ts`). Tudo é conferido no próprio servidor. O que isso **não** pega: uma senha forte que vazou em outro site. A proteção do Supabase contra senha vazada só age quando a senha em claro passa pelo Auth, e aqui ele recebe só o embaralhado. **A exceção:** quem ainda não virou para o Hub usa o login de sempre e pode trocar a senha direto no Auth do sistema, como antes; essa troca não passa pela lista.
- **Nem a senha que ela já usava no sistema.** O sistema manda ao Hub só o tempero do embaralhado de lá; o Hub embaralha a nova com ele e devolve o resultado, para o sistema dizer se é igual. A senha em claro não sai do Hub, e o sistema não manda o embaralhado dele. O que viaja, pelo canal já autenticado, é o tempero e a senha nova embaralhada com ele; se ela for a mesma, esse valor é o próprio embaralhado guardado lá. Só cinco comparações por dia que não dão igual: depois disso a troca segue sem comparar, para ninguém usar a resposta para adivinhar a senha do sistema. Sistema que não responde não segura a troca: nesse caso não há como saber.
- **A pessoa é avisada** quando a equipe põe uma provisória na conta dela: na tela, ao entrar e na conta, por 30 dias, sem como dispensar. Quem usasse a provisória no lugar dela não apaga o aviso.
- **O time manda trocar** em `/equipe/senha`, com ou sem uma provisória. A provisória não vai a sistema nenhum, e a pessoa não pode voltar para a senha de antes.

| Parou em | No Hub vale | No sistema vale | Quem resolve |
|---|---|---|---|
| Antes de o Hub gravar | a de antes | a de antes | a pessoa repete |
| O sistema fora do ar, ou a resposta se perdeu | a nova | a de antes, no login de sempre | o Hub reenvia sozinho; a pessoa entra de novo |
| Criou a senha e não foi ao sistema, ou os 15 minutos venceram | a nova | a de antes, no login de sempre | a próxima entrada manda de novo |
| A virada falhou no fim | a nova | a de antes, no login de sempre | a pessoa entra de novo |
| A virada valeu e a resposta se perdeu | a nova | a nova | a pessoa entra de novo |

### A pool e o nick de cada pessoa

O Hub guarda uma pool por pessoa, e ela vale em todos os sistemas. O nick é o mesmo em todos, e é com ele que se entra no Hub. **Só rodou em memória.**

- **"Ainda não mando nisto" é o padrão**, separado para a pool e para o nick. Enquanto ninguém decidiu, a resposta do Hub é essa, e o sistema não toca em nada. "Sem pool" só existe quando um dono escolheu. Resposta que falta, ou fora do combinado, também não mexe em nada.
- **Só um dono muda, e nunca os próprios.** Quem confere é o banco, pelo token da sessão com o código do celular. A chave do servidor não grava nem lê essas tabelas: a única porta dela é a cópia de quem vira pela primeira vez, só de quem o próprio banco pôs na lista. O próprio dono vê os dele, sem mudar.
- **O par é pelo identificador.** Uma tabela diz qual é a pool equivalente em cada sistema. Mudar o nome de um lado não quebra nada.
- **O aviso não leva o valor.** Ele diz "olhe esta pessoa", como sempre; o sistema pergunta, e recebe um número que só cresce. Repetido não grava de novo, atrasado é ignorado. Sistema fora do ar: o aviso fica na fila.
- **Tudo ou nada no sistema.** Se o nick é recusado (repetido, ou um que lá dá permissão), a pool também não entra. O motivo volta ao Hub, e o dono o vê na página da pessoa.
- **Antes de trocar um nick, o Hub pergunta a cada sistema da pessoa.** Um que recusa ou não responde segura a troca. Entre a pergunta e a gravação alguém pode tomar o nick: aí vale o índice único do sistema, e a recusa aparece.
- **O nick velho não vai para outra pessoa.** Ele pode ter deixado permissão num sistema, e o endereço interno da conta nasceu dele. A exceção é o de quem foi apagado sem nunca ter sido ligado a um sistema.
- **A cópia inicial** vem de um sistema só, o de origem. Escolhê-lo é o primeiro passo da instalação, no painel do banco do Hub: `select public.definir_origem_do_cadastro('a')`. Sem origem, nada é copiado, e a saída de um sistema não solta ninguém. A pool vem quando a pessoa vira. O nick só passa a ser o do Hub se já é igual: diferente, um dono decide. De quem já tinha virado antes, um dono manda trazer. Só grava onde o Hub ainda não manda.
- **Sozinha, a cópia acontece uma vez por pessoa, na primeira virada.** O banco marca quem o Hub já mandou ou já copiou, e a marca não se apaga: nem ao sair do grupo, nem ao desfazer a ligação. Senão, quem controla o sistema-origem, ou alguém da equipe que não é dono, trocaria em todos os sistemas a pool que um dono escolheu.
- **Saiu do grupo no sistema-origem, ou a ligação com ele foi desfeita:** o Hub deixa de mandar, e cada sistema fica com o valor que tem. Na volta, na origem vale o que estiver lá, e nada vai sozinho aos outros: a pessoa aparece em "Trazer", e um dono confirma. Se o Hub não ouviu a saída, o sistema não aceita nada dele até contá-la.
- **Retirar e devolver** não mexem em pool nem em nick. O que mudou enquanto a pessoa estava fora chega na devolução.

| Caso (modo com-gatilho) | O que faz | Controle |
|---|---|---|
| 3.cadastro.troca | Um dono troca a pool e o nick de alguém, pelas telas. O sistema aplica os dois, e ela passa a entrar no Hub só com o nick novo | O dono só com a senha tenta o mesmo antes, e nada muda |
| 3.cadastro.corte | Corta o caminho e muda a pool: no sistema vale a de antes, e o time é avisado (o teste envelhece a mudança em 5 minutos). Religa, e ela chega sozinha. O nick não se troca com o sistema mudo: a tela segura | A entrega falhou mesmo durante o corte |
| 3.cadastro.recusa | Um nick já tomado no sistema: nem o Hub muda. Depois, uma pool que o sistema excluiu, junto de um nick que serve: ele recusa, e nenhum dos dois muda lá. O dono vê o motivo na página, e o time é avisado | Corrigida a pool, os dois entram |
| 3.cadastro.antes | Quem ainda não entrou pelo Hub: a pool não se muda, e o nick novo vale só no Hub. O sistema ouve o aviso e não toca em nada | A mesma página abre para quem já entrou, e o aviso foi entregue |
| 3.cadastro.proprio | O dono tenta mudar a própria pool, o próprio nick e mandar de novo | As mesmas páginas abrem para outra pessoa |

**Os cinco ainda não rodaram contra o Supabase local.** O grupo inteiro roda em memória em `testes/hospedada/prova-pool-e-nick.test.ts`. É o último da prova: ele define a origem, e a desfaz no fim. A cópia inicial, "Trazer" e a saída do grupo continuam vistas só em memória.

### O time, com segunda etapa

- **No Hub**, papel de equipe e de dono vale só na sessão que passou pelo código do celular. Quem confere é o banco (`papel_em_vigor`), pela sessão e pelo aparelho que um dono autorizou. Só com a senha, a conta de um dono é a de um jogador.
- **Só um dono dá papel**, e só a quem já ligou a segunda etapa. Nem a chave do servidor muda papel. Antes, ele vê quando o aparelho foi ligado e confere com a pessoa; sem dizer qual aparelho viu, nada muda. O primeiro dono é nomeado no painel do banco (`nomear_dono_pelo_painel`).
- **A senha de quem é do time** só muda na sessão que passou pelo código. Quem confere é o banco.
- **Perdeu o celular:** um dono tira a segunda etapa, e a pessoa sai do time. Ela entra como jogador, liga o aparelho novo, e um dono devolve o papel depois de conferir com ela. Dono único: pelo painel do banco. Por isso convém ter dois.
- **No sistema**, o time entra com o login de sempre, com a conta dele, e com o código do celular. As duas coisas moram no Auth do próprio sistema: funcionam com o Hub fora do ar. Precisa estar em `hub_time`, com o aparelho conferido por um colega ou pelo painel do banco. Perdeu o celular: um colega tira e autoriza o novo; ficou sozinho, o painel. Os passos estão em `roteiros/equipe.md`. A chave única no cabeçalho deixou de valer. Conta do time não vira para o Hub: ela é a que age quando o Hub cai, e assim ninguém do Hub consegue tomar a conta de quem manda no sistema.

| Caso (modo com-gatilho) | O que faz | Controle |
|---|---|---|
| 3.senha.nova | Cria a senha pela página do Hub e entra no sistema: o valor guardado é o mesmo, e a de antes não entra em lugar nenhum | A nova entra no Hub e na reserva |
| 3.senha.direta | Quatro trocas por fora: no Hub e no sistema, pela pessoa e pelo administrador | A troca pela página, na mesma conta, passou |
| 3.senha.atraso | Corta o caminho, troca, vê a diferença na lista do time, religa e espera | As senhas estavam iguais antes e ficam diferentes no corte |
| 3.equipe.etapa | O dono só com a senha abre uma rota do time e tenta ligar outro aparelho | Com o código do aparelho dele, a rota abre |
| 3.senha.provisoria | O time põe uma provisória: a de antes não entra, ela não abre sistema nenhum, a tela avisa, e a nova chega | A pessoa troca e entra |
| 3.senha.restaurada | Põe o sistema de volta na senha de antes, como uma cópia de 2 horas atrás faria. Ninguém entra nem navega: quem percebe é o vigia | As senhas estavam iguais antes e ficaram diferentes |
| 3.senha.criada | Conta que o Hub mandou criar: a senha escolhida chega e abre a reserva; a do cadastro, não | A pessoa entra pelo Hub |
| 3.senha.igual | Tenta usar como nova a senha que já usa no sistema | Outra senha passa |
| 3.equipe.senha | Dá um papel sem ver o aparelho; e troca a senha de alguém do time só com a senha | Vendo o aparelho, o papel vale; com o código, a troca passa |
| 3.equipe.celular | O dono tira o aparelho perdido: some do Auth, a sessão antiga não age, e o novo só vale autorizado | Antes, a pessoa agia; depois de autorizada, volta a agir |
| 3.equipe.sistema | O time do sistema, só com a senha, tenta agir e ligar outro aparelho | Com o código, age |
| 3.equipe.limite | Quarenta códigos errados direto na API do Auth. Sem limite no Auth local sai **parcial**: falta medir no hospedado | Passado um minuto, o código certo entra |

**O limite de tentativas do código.** Pelas páginas, cinco erros acabam com a sessão. Direto na API do Auth, quem segura é ele: 15 pedidos por minuto, com até 30 de uma vez, por endereço de rede, sem ajuste. Quem já tem a senha de alguém do time e troca de endereço pode tentar por dias. O gancho que contaria os erros por conta só existe nos planos mais caros do Supabase.

**Em 26/12/2026, contra o Supabase local, todos passaram, menos o 3.equipe.limite, que saiu parcial:** o Auth local não limitou as tentativas. Em memória, `testes/hospedada/senha-nos-dois-lugares.test.ts` liga os três servidores de verdade aos três bancos de verdade, com o Auth imitado.

### Os vigias, e o aviso ao time

O que anda sozinho não depende de um servidor sempre ligado. Uma tarefa agendada em cada banco acorda o vigia dele a cada 30 segundos; ele trabalha e some. O que ele precisa lembrar mora no banco: a contagem de falhas, o último sinal, o que o time já sabe.

- **O do Hub** (`src/vigia/hub.ts`) entrega avisos e senhas que não chegaram de primeira, e mede o que está errado.
- **O de cada sistema** (`src/vigia/sistema.ts`) confere as proteções e os bloqueios, fala com o Hub, liga a reserva depois de 3 falhas **seguidas** em 90 segundos ou mais, e a desliga na volta, depois de acertar o estado de todos. Uma resposta no meio, ou mais de 2 minutos sem ninguém olhar, recomeça a conta. **Recusa não é queda:** se o próprio Hub diz que a chave está errada, que o sistema está desativado ou que falta uma migração, a reserva não liga sozinha, e o aviso diz a causa. Só conta como recusa a resposta reconhecida pelo conteúdo. Qualquer outro erro conta como queda: projeto restrito por cota ou conta atrasada (402), uma proteção no caminho (403), endereço que não existe (404).
- **O de fora** (`src/vigia/fora.ts`), feito para a Vercel, roda a cada minuto e só pergunta "os vigias deram sinal?". Tem uma chave que não abre mais nada. Não tem memória: guarda o que já disse nos bancos que vigia.
- **Os 3 minutos do de fora** contam com a Vercel chamando em qualquer ponto do minuto: entre duas chamadas podem passar quase 120 segundos. Por isso, quando vê um sinal de 40 a 120 segundos, ele não vai embora: olha de 10 em 10 segundos até o sinal se renovar ou vencer. Se a Vercel pular uma chamada (ela avisa que pode), o prazo passa disso.
- **Duas execuções ao mesmo tempo** são esperadas. Uma pega a vez, por 45 segundos renováveis; a outra sai sem fazer nada. Quem perdeu a vez no meio não consegue gravar.
- **O sinal é o FIM de uma volta.** Vigia que começa e quebra conta como parado.
- **O aviso** sai uma vez por problema, com um lembrete a cada 24 horas, e outro quando volta ao normal (depois de 1 minuto bom, para o que oscila não virar enxurrada). As frases são fixas, sem nome, nick, e-mail nem senha. O destino se troca por segredo do ambiente (`AVISO_TIPO`, `AVISO_URL`): um webhook do Discord ou um endereço que receba JSON. Sem destino, ou com ele fora do ar, o aviso espera.

| O que parou | O que acontece | Quem avisa, e em quanto tempo |
|---|---|---|
| O vigia de um sistema, com o Hub no ar | Quem navega continua. A retirada vale em até 60 s na página e 4 minutos na leitura direta. Se as proteções caírem e voltarem, a entrada pelo Hub fica fechada | O do Hub, em até 3 minutos. O de fora também |
| O vigia de um sistema, e o Hub também | A reserva não liga sozinha; quem está dentro para de ler em até 4 minutos, até o time ligá-la. A que já estava ligada fica até vencer, até o time desligar ou até o vigia voltar | O de fora, em até 3 minutos |
| O vigia do Hub | O que falhou na primeira entrega não é reenviado: acesso novo não chega. A consulta do sistema cobre a retirada | Cada sistema, em até 3 minutos. O de fora também |
| Os de dentro, todos | As linhas acima, juntas | O de fora, em até 3 minutos |
| O de fora | Nada muda para ninguém | O dia sem o recado dele ("tudo certo", depois das 9 horas de Brasília) |
| Nada: o Hub responde, e é ele quem recusa o sistema (chave errada, sistema desativado, migração faltando) | A reserva não liga, e a que uma queda ligou não desliga. Quem entra pelo Hub pode parar de ler em até 4 minutos: acertar a causa ou ligar a reserva à mão | O do sistema, em até 30 segundos |
| O Hub, com o vigia do sistema de pé | A reserva liga em até cerca de 2 min 30 s. Se uma ligada à mão estava valendo e vence no meio, a automática entra no lugar; se o time a desligou, fica desligada | O do sistema, na mesma volta |

Quem não virou para o Hub não é afetado por nenhuma dessas linhas.

O time também é avisado de: proteção do banco caída, no sistema ou no Hub; aviso de acesso parado há mais de 3 minutos; senha nova há mais de 5 minutos sem chegar; sistema com senha mais nova que a do Hub (Hub restaurado de uma cópia); senha trocada por fora da página; reserva vencida com o Hub ainda fora; vigia que roda e não consegue conferir algo.

Os tempos são contas sobre o intervalo de cada tarefa, conferidas em memória empurrando o relógio dos bancos. **A tarefa agendada rodou no Supabase local. No hospedado ela ainda não rodou, nem as funções do Supabase, nem a rota da Vercel.** O passo a passo para ligar e desligar está em `agendar/LEIA.md`.

| Caso (modo com-gatilho) | O que faz | Controle |
|---|---|---|
| 6.vigia.agenda | Para os relógios dos servidores da prova e deixa só a tarefa agendada do banco | Sem a tarefa, ninguém trabalha por 35 segundos |
| 6.vigia.dupla | Cinco execuções ao mesmo tempo, quatro vezes | Em pelo menos uma rodada, uma delas trabalha |
| 6.vigia.sistema | Espera o Hub encerrar o que a parada do 6.vigia.agenda abriu, tira a tarefa de um sistema, espera o aviso, vê que não se repete, e religa | O sistema que não parou não aparece em aviso nenhum |
| 6.vigia.hub | Tira a tarefa do Hub com uma retirada que falhou na primeira entrega | A pessoa lia antes; o aviso sai quando a tarefa volta |
| 6.vigia.protecao | Desliga os gatilhos de um sistema | Não tem: o fechamento da entrada é medido no 3.fecha |
| 6.vigia.senha | Corta o caminho e troca a senha (o teste envelhece o envio em 5 minutos) | A senha chega quando o caminho volta |
| 6.vigia.recusa | Desativa o sistema no Hub por mais de 2 minutos | Religado, o aviso de volta sai |
| 6.vigia.fora | Tira as três tarefas e chama o vigia de fora, sem memória, a cada 30 segundos | Com todos vivos, ele não vê ninguém parado |

**Os oito passaram contra o Supabase local em 26/12/2026.** Nas plataformas no ar, ainda não. O 6.vigia.fora chama o código do vigia de fora de dentro da prova, e não pela Vercel; e a tarefa agendada, na prova, acorda o servidor da prova, e não a função do Supabase.

### Casos da segunda leva

| Caso | Modo | O que faz | Controle |
|---|---|---|---|
| 3.credencial | os dois | Com a sessão da primeira ligação, tenta trocar a senha e o e-mail, antes e depois de a dona ligar a conta | A dona troca a senha no Hub, e ela chega à mesma conta; a nova abre a reserva e a antiga não. Direto no sistema, nem ela troca mais |
| 3.renovacao | os dois | Tira uma sessão só do registro do sistema, deixando-a no Auth, e tenta renovar: quem recusa tem de ser o gancho | A mesma sessão renovava e lia antes |
| 3e (refeito) | os dois | A tentativa pela sessão do Hub agora usa PKCE. Antes, mesmo sem a proteção do e-mail, o gancho do token teria desfeito a troca | Outra conta ligada, pelo mesmo caminho, troca para um endereço comum |
| 3.fecha | com-gatilho | Desliga os gatilhos de um sistema: a entrada para, direto e pela página, e a primeira ligação também; quem está dentro continua e a reserva abre. Religa: segue parada até a espera passar (o teste adianta o relógio) | A mesma entrada funciona antes e depois |
| 3.tras.entrada, .faxina, .codigo, .suspensao | sem-gatilho | A identidade errada nasce de verdade, e cada defesa é vista agindo: o gancho recusa na hora, a faxina tira a identidade, o código guardado some, a conta fica suspensa | A dona lê antes, e entra e lê pelo mesmo caminho quando a suspensão acaba |

4c e 4d exigem o código exato com que o Auth recusou (`signup_disabled` e `identity_already_exists`), que a página mostra; com outro, ou sem nenhum, saem "erro".

### Casos acrescentados na execução anterior

| Caso | O que faz | Controle |
|---|---|---|
| 3d (refeito) | Logada no Hub, a pessoa troca o próprio e-mail para o endereço de outra conta e **confirma** a troca pelos dois links da caixa de teste. O e-mail não pode mudar no banco | Outra pessoa, pelo mesmo caminho, troca para um endereço que o time autorizou, e a troca se completa |
| 3e (refeito depois, ver acima) | O mesmo num sistema: troca para um endereço do domínio interno, confirmada, com a sessão da primeira ligação e com a sessão que entrou pelo Hub | Troca para um endereço comum, pelo mesmo caminho, que se completa |
| 3g | Liga a identidade de outra pessoa do Hub numa conta já ligada; e tenta pôr a mesma identidade numa segunda conta. Só passa com a prova de como cada ligação foi barrada | A dona da conta entra antes e depois; a pessoa certa liga a segunda conta pelo mesmo caminho |
| 3h | Com a sessão da primeira ligação, pede a ligação direto na API do Auth, logando no Hub como a pessoa errada. A página não participa. Não pode sair token, nada pode ser lido, e a identidade errada não pode travar a pessoa certa | O token da primeira ligação lê a tabela sem trava; no fim a pessoa certa liga e lê |
| 3c2 (refeito) | A pessoa de nick igual tenta três vezes pela página (conta sem ligação, conta ativa, conta trocada) e uma vez sem ela. Não entra, não lê e não fica ligada; cada recusa precisa de prova | O dono lia antes, recebe token pelo mesmo caminho direto, e volta a entrar e ler |
| 3c2.codigo | O código guardado: a pessoa errada faz o login direto, **não troca o código**, espera a identidade dela sair da conta e troca depois. Não pode virar token: ou o código foi apagado com a identidade, ou a conta está com a entrada suspensa | A dona guarda um código por alguns segundos, troca e lê |
| 3b.sessao | Quem tem a senha antiga abre a sessão da primeira ligação e espera; a dona liga a conta; a sessão parada tenta renovar e ler | Antes da ligação a sessão renovava; a dona liga e lê; o token parado lê a tabela sem trava |
| 3.troca | O time tira a conta de uma pessoa e dá a outra: o sistema passa a esperar a nova, a anterior perde a leitura e a entrada, a nova liga e lê, e um aviso antigo da anterior não desfaz | A pessoa anterior lia antes; o token dela lê a tabela sem trava |
| 6e (ampliado) | Além do login antigo voltar a ser recusado, a sessão que a pessoa abriu NA reserva tem de acabar: não renova, e o token que já existia não lê | Ela entrou e leu pela reserva com o Hub fora |
| 3c2.direto (refeito) | Só a tentativa sem a página: o login pelo Hub direto no Auth do sistema. **Qualquer token para a pessoa errada é falha.** Se sair, o caso mede até onde vai: ler, desligar a própria identidade, ler de novo com o mesmo token, renovar e trocar a senha | Pelo mesmo caminho direto, o dono da conta recebe token e lê o que é dele |
| 4c | "Discord" falso cujo e-mail é o e-mail de contato de uma pessoa cadastrada, que não o ligou: não entra, não cria conta, não é ligado | A mesma conta do Discord falso funciona quando a própria pessoa, logada, a liga |
| 4d | Uma segunda pessoa tenta ligar a conta do Google falso que já é de outra | Na mesma sessão, ela liga uma conta do Google falso que estava livre |
| 5d (refeito) | Separa três coisas: entrada nova depois da retirada (quem recusa é o gancho); renovação de pessoa desativada com a sessão ainda viva (quem recusa é o gancho); renovação depois da retirada (recusada porque a sessão foi apagada, não pelo gancho) | A renovação funciona antes de qualquer mudança |
| 6d | Retirada no Hub cujo aviso se perde, e o Hub cai em seguida: a pessoa entra pela reserva? A retirada no próprio sistema derruba? | A pessoa ativa entra pela reserva na mesma janela |
| 6e | O Hub volta: a reserva desliga sozinha e o login antigo volta a ser recusado | A mesma pessoa entrou pelo login antigo com o Hub fora |

## O que não está montado, ou sai parcial por construção

- **3c2.direto, 3h e 3g não têm mais saída "parcial".** Token para a pessoa errada, leitura de dado de outra conta ou identidade errada que fica na conta é **falhou**. Recusa sem prova de qual barreira agiu é **erro**. Vale como prova: o sistema registrou que a identidade nasceu e ele desfez; o Auth recusou dizendo que a identidade já é de outra conta; ou o banco, perguntado, não aceita aquela identidade naquela conta, e isto só quando a tentativa chegou à volta do Auth do sistema (se parou antes, o banco nem foi testado).
- **Sem o provedor próprio, os casos com ligação semeada deixam de funcionar**: a sessão semeada nasce pelo login antigo com a reserva ligada, e agora acaba quando a reserva desliga. Eles saem "erro", não "passou".
- **Três esperas são adiantadas pelo teste**, e a evidência diz: os 2 minutos da trava da senha, os 6 minutos da volta dos gatilhos e o vencimento da reserva (6f).
- **A migração parar num Supabase de verdade** não é testada na execução: só em memória e, uma vez, no projeto hospedado. Na execução ela tem de passar.
- **3f** sai **parcial**: só o modo com a confirmação de e-mail ligada.
- **6d e 6f** costumam sair **parcial**: o sistema só conhece o último estado que recebeu do Hub. Uma retirada feita no Hub que não chegou ao sistema só vale depois da retirada feita no próprio sistema.
- **3d sem a proteção ligada** não roda aqui: que o caso falharia sem ela está provado só no SQL em memória.
- Só há um "Google" e um "Discord" falsos, e o Discord falso não imita nenhuma regra do Discord de verdade: é um segundo provedor. O login antigo do Sistema B é e-mail e senha.
- A prova com endereço temporário mostra que o provedor próprio aceita um Hub com emissor HTTPS público. Nela, o Supabase do Hub é local. Um Hub hospedado de verdade, ligado a um sistema hospedado, foi visto na prova de `prova-hospedada/dois-projetos/`, só com a primeira migração.
- As perguntas 5 e 6 rodam só no Sistema A.

## O que os testes sem Docker não provam

`npm run teste` usa dois substitutos:

- **PGlite**, um Postgres em memória, com um esqueleto mínimo do que o Supabase traz pronto. Prova a lógica das funções e das permissões escritas aqui. **Não é o Supabase**: não prova que o Auth chama os ganchos com esse formato, nem as permissões reais do esquema `auth`, nem o comportamento da API de dados. Com uma conexão só, também não prova corrida entre duas transações. Sobre o que ainda não rodou, em particular, não prova: que o Auth devolve a recusa da guarda da senha com 403 e a mensagem; que uma troca legítima passa por ela; que a leitura do catálogo funciona com o papel que o Auth usa no Supabase; e que as defesas de trás agem na ordem esperada quando a identidade errada nasce.
- **Um Supabase de mentira** nos testes das páginas e do porteiro. Prova que o código decide certo dado o que o Auth responde. Não prova que o Auth de verdade responde assim, nem que o túnel funciona, nem que a caixa de teste de e-mail responde como o código espera.

Quem prova o resto é a execução com os três Supabase.

## Limites desta prova

- O servidor web é mínimo (`node:http`) e as chamadas ao Supabase são HTTP puro. Serve para o teste, não para uso.
- Um sistema ligado recebe o embaralhado da senha de cada pessoa que tem acesso a ele, e ela é a mesma do Hub. Quem roubar o banco de um sistema pode tentar adivinhar senhas fracas fora do ar e usá-las no Hub. Ligar um sistema de terceiro pede essa conversa antes.
- As rotas do time respondem JSON: falta uma tela para elas, no Hub e no sistema.
- O endereço de cada sistema, o do Hub e os que o vigia de fora olha têm de ser `https://`; só `localhost` e `127.0.0.1` escapam. Endereço errado para o servidor na subida, com o nome do que está errado.
- Um sistema ligado ao Hub consegue ler a conta da pessoa no Hub com o token que recebe (`GET /auth/v1/user`), inclusive as identidades que ela ligou. O teste 4h mede isso.
- A conferência da conta mora no banco do sistema (ver "Onde mora a conferência da conta"); a do servidor é a segunda. O que continua só no servidor do sistema ou do Hub, e pode ser pulado por quem fala direto com o Auth: a página de consentimento (quem barra é o gancho do token do Hub), a checagem de colisão ao cadastrar e ao confirmar conta (quem barra é o banco do sistema), a renovação da conferência a cada 60 segundos (sem ela a trava fecha sozinha em 240) e a faxina.
- Sessão aberta antes de a migração entrar não está registrada: não lê, não renova e não troca a senha. Ainda assim, numa instalação real, encerrá-las todas na virada: enquanto existem, falam com o Auth. E cadastrar o Hub como provedor só depois da migração.
- O registro das sessões é limpo uma vez por hora: sai a que tem mais de um dia e o Auth já não tem. A que ainda existe no Auth fica, por mais velha que seja; quem nunca sai do sistema continua ocupando uma linha aqui e outra lá.
- Se o Auth guardar as senhas cifradas (opção desligada por padrão), ele regrava a senha no login e a guarda recusaria. Conferir antes de ligar um sistema: o valor em `auth.users` começa por `$2`.
- Se todos os avisos saem pelo mesmo canal e ele quebra, ninguém é avisado disso: o sinal é o dia sem o recado do vigia de fora. Se nenhum banco responde, o vigia de fora perde a memória do que já disse e pode repetir o aviso.
- **Fila de avisos do Hub:** falha faz esperar cada vez mais (até 1 minuto se o sistema não respondeu, até 10 se respondeu com erro). Quando o sistema diz que a conta está com outra pessoa, o Hub desiste depois de 5 tentativas e mostra ao time. É seguro porque o aviso é só um toque, e toda mudança no Hub gera outro.
- A tabela de controle `linha_de_base` não tem a trava, de propósito. Numa instalação real, toda tabela com dado precisa dela.
- As telas e regras reais do Google e do Discord, carga, custo e entrega de e-mail de verdade não são testados.

## Segredos e registros públicos

`npm run segredos` gera tudo a cada execução, em `.segredos/` e `hub/supabase/` (fora do git): chave de assinatura do Hub, chaves dos sistemas, senha do primeiro membro do time. Os clientes OAuth são criados na hora. Nenhuma chave está gravada nos arquivos, e o roteiro não usa segredos do GitHub.

Como o repositório é público, os registros e o artefato da execução também são. O roteiro:

- descarta a saída do `supabase start`, que imprime as chaves locais;
- não publica o registro cru do `cloudflared`, só o endereço;
- passa os registros por `npm run limpar-registros` antes de publicar; sem a limpeza, nada é publicado. Ela tira os segredos da execução, tudo com cara de token ou chave, e todo valor que apareça ao lado de um nome conhecido (`refresh_token`, `access_token`, `client_secret`, `code`, `apikey`, cabeçalho de autorização), o que cobre os tokens de renovação curtos.

`npm run busca` confere os padrões de segredo nos arquivos. Se existir um arquivo local `.termos-proibidos.txt` (fora do git, um termo por linha), confere também que nenhum desses termos aparece; sem o arquivo, a busca avisa.
