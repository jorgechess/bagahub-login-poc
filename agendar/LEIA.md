# Ligar e desligar os vigias, e pôr as páginas na Vercel

**Nada daqui rodou ainda** no Supabase hospedado nem na Vercel. Só a tarefa agendada do banco já rodou, no Supabase local da prova no GitHub. É o passo a passo para o dia do ensaio, só com dados inventados.

## 1. O vigia de dentro (no Hub e em cada sistema)

**Primeiro o Hub inteiro, depois os sistemas.** O vigia de um sistema fala com uma função que nasce na migração do Hub. Sem ela, ele avisa o time a cada dia que o Hub o recusa. Não liga a reserva: recusa não é queda.

1. As migrações, na ordem do nome, até `20270101000001_pool_e_nick.sql` (no Hub há mais que nos sistemas): as do Hub antes das de qualquer sistema. **Logo depois das do Hub,** no painel do banco dele, diga de que sistema a pool e o nick são copiados: `select public.definir_origem_do_cadastro('<letra do sistema>');`. Sem isso, nenhuma cópia acontece, e quem virar antes fica para um dono trazer à mão.
   **`supabase db push` não serve num projeto em que as migrações entraram pelo painel ou por um conector.** O banco anota o carimbo do dia em que rodou, e não o do nome do arquivo: a ferramenta acharia que nenhuma rodou e tentaria todas de novo. Foi assim que o Hub definitivo nasceu. Nele, migração nova entra pelo mesmo caminho, uma a uma, e a prova de que é a certa é o md5 do arquivo: as que já rodaram não se editam.
2. Os segredos da função, no painel do Supabase (nunca num arquivo):

   | Onde | Segredo | O que é |
   |---|---|---|
   | todos | `VIGIA_SEGREDO` | um valor sorteado, de 16 caracteres ou mais. Só acorda o vigia |
   | todos | `AVISO_TIPO`, `AVISO_URL` | para onde vai o aviso: `discord` e o webhook do canal, ou `json` e um endereço |
   | Hub | `HUB_SISTEMAS` | `{"a":{"web":"<endereço do sistema>","segredo":"<o que o Hub apresenta a ele>"}}` |
   | sistema | `HUB_API`, `HUB_ANON`, `HUB_SISTEMA`, `HUB_CHAVE` | o endereço e a chave pública do Hub, a letra deste sistema e a chave dele no Hub |

3. Publicar a função. Da pasta raiz deste repositório, um comando por projeto. As três funções se chamam `vigia`: é a pasta (`--workdir`) que diz qual código vai, e a referência (`--project-ref`) que diz para onde. Trocar uma sem a outra põe o vigia errado no projeto.

   ```
   supabase functions deploy vigia --workdir hub       --project-ref <referência do Hub>       --use-api --no-verify-jwt
   supabase functions deploy vigia --workdir sistema-a --project-ref <referência do sistema A> --use-api --no-verify-jwt
   supabase functions deploy vigia --workdir sistema-b --project-ref <referência do sistema B> --use-api --no-verify-jwt
   ```

   - `--use-api`: monta a função no servidor do Supabase, sem Docker, e deixa que ela use arquivos de fora da pasta `supabase` (os de `src/`). [Foi anunciada como experimental](https://supabase.com/changelog/33613-deploy-edge-functions-from-cli-without-needing-docker-import-files-outside-of-supabase-directory). Antes, confira que ela ainda existe na sua versão: `supabase functions deploy --help`.
   - `--no-verify-jwt`: sem ela, o Supabase recusa o pedido antes de a função conferir o segredo.
4. Em cada banco, guardar no cofre `vigia_url` e `vigia_segredo`, e rodar `agendar/vigia.sql`.
5. Uns 2 minutos depois, `select ultimo_sinal, voltas from public.hub_vigia` mostra o sinal recente e as voltas subindo.

**Trocar o destino dos avisos:** mude `AVISO_TIPO` e `AVISO_URL`. Não precisa publicar de novo. Enquanto não houver destino, nada conta como avisado: assim que ele existir, o que estiver errado é avisado.

## 2. O vigia de fora (na Vercel)

1. Em cada banco, no painel: `select public.vigia_nova_chave();`. Ela aparece uma vez.
2. No projeto da Vercel que serve as páginas do Hub (parte 4), no ambiente de produção: `CRON_SECRET` (16 caracteres ou mais), `AVISO_TIPO`, `AVISO_URL` e `VIGIADOS` (só endereços `https://`):

   ```
   [{"nome":"do Hub","api":"<endereço>","anon":"<chave pública>","chave":"<a do passo 1>"},
    {"nome":"do sistema A","api":"...","anon":"...","chave":"..."}]
   ```

3. Publicar de novo. A rota `/api/vigia-de-fora` e a agenda de um minuto só entram no pacote quando `VIGIADOS` existe na hora de montar. O agendador da Vercel só roda em produção, e o de um minuto exige o plano Pro: no plano sem custo, a publicação falha. Segredo trocado só vale depois de publicar de novo.
4. O primeiro "tudo certo" chega em até 2 minutos. Depois, um por dia, a partir das 9 horas de Brasília.

## 3. Desligar

Nesta ordem, para ninguém avisar de uma parada que foi pedida.

1. **O de fora:** na Vercel, em "Cron Jobs", o botão de desligar. Para tirar de vez, apagar `VIGIADOS` e publicar de novo.
2. **As duas tarefas, em cada banco.** Só parar por um tempo termina aqui:

   ```sql
   select cron.unschedule('hub-vigia');
   select cron.unschedule('hub-vigia-historico');
   ```

   **Se só um sistema sai**, o Hub e os outros continuam. Primeiro esvazie o grupo dele (`desinstalar/sistema.sql`, passos 1 a 3): marcar inativo fecha a entrada pelo Hub. Depois, nesta ordem:

   1. tire o sistema da lista `VIGIADOS`, na Vercel, e publique de novo;
   2. no banco **do sistema**, rode as duas linhas acima;
   3. **só então**, e em até 2 minutos, para o vigia do Hub não avisar que ele parou, marque-o inativo no banco **do Hub**: `update public.sistemas set ativo = false where id = '<letra>';`
   4. no banco do sistema, confira que a reserva está desligada: `select public.reserva_ligada();` tem de dar falso. Se der verdadeiro, desligue-a antes de seguir: ninguém mais a desligaria.

   Ao contrário (inativo antes), o vigia do sistema continua acordando a cada 30 segundos e avisa o time de que o Hub o recusa.
3. **Os segredos no cofre de cada banco:**

   ```sql
   delete from vault.secrets where name in ('vigia_url', 'vigia_segredo');
   ```

4. **A função publicada, em cada projeto.** Enquanto existir, quem tiver o segredo ainda a acorda:

   ```
   supabase functions delete vigia --project-ref <referência do projeto>
   ```

5. No painel do Supabase, em cada projeto, apagar os segredos da função listados na parte 1.

A desinstalação do sistema (`desinstalar/sistema.sql`) faz sozinha o passo 2 e tira as tabelas do vigia. Os passos 3, 4 e 5 continuam à mão.

## 4. As páginas na Vercel

Um projeto da Vercel por servidor: um para o Hub, um para cada sistema da prova, os dois a partir deste repositório. São separados de propósito: o do Hub não pode ter a chave secreta do banco de um sistema, nem o contrário.

1. **Criar o projeto** a partir do repositório. Não mude nada na montagem: `vercel.json` já diz o que rodar.
   Num ensaio, com projetos vazios, `npm run preparar-ensaio` sorteia os segredos, cadastra um lado no outro e entrega os dois textos prontos para colar. As variáveis abaixo são as mesmas. No Windows, chame `npm.cmd`.
   Antes, ponha os códigos dos seus projetos de verdade em `.projetos-proibidos.txt`, na raiz (fora do git, um por linha): o comando os recusa. Sem o arquivo ele avisa, e segue só com o seu "sim".
   Se ele parar, rode de novo: refaz o que ficou pela metade, até a primeira pessoa entrar e criar a própria senha.
   **No Hub de verdade, sozinho,** é `npm run preparar-hub -- --hub <endereço do Supabase> --hub-publica <chave pública> --hub-pagina <endereço da página> --nick <nick da primeira pessoa> --marca <pasta da marca>`. Um texto só, com `HUB_SISTEMAS` em `{}`. Ele para se faltar a lista de proibidos, se o cadastro público estiver aberto, se já houver sistema cadastrado ou se a conta já tiver sido assumida: papel na equipe, senha própria criada alguma vez ou celular ligado, mesmo que hoje ela esteja com uma provisória. Ligar um sistema depois é cadastrá-lo e trocar `HUB_SISTEMAS`: não se roda este comando de novo.
2. **As variáveis, só no ambiente de produção** e do tipo Secret. Sem uma delas a função não sobe, e o registro diz o nome da que falta, sem o valor.

   | Onde | Variável | O que é |
   |---|---|---|
   | todos | `PAPEL` | `hub`, `a` ou `b` |
   | todos | `ENDERECO` | o endereço de produção deste projeto, com `https://`. É o único de que as páginas aceitam envio |
   | todos | `SUPABASE_URL`, `SUPABASE_PUBLICA`, `SUPABASE_SECRETA` | o endereço e as duas chaves do banco **deste** lado |
   | todos | `SESSAO_CHAVE` | 32 bytes sorteados, uma por projeto: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Trocar desconecta todo mundo daquele lado, e não perde nada |
   | todos | `MARCA` | o que `npm run marca -- <pasta da marca>` escreve, ou `exemplo` num ensaio |
   | Hub | `HUB_SISTEMAS` | `{"a":{"web":"<endereço do sistema>","segredo":"<o que o Hub apresenta a ele>","api":"<endereço do Supabase dele>"}}`. Sem sistema nenhum, `{}` |
   | sistema | `SISTEMA_NOME`, `HUB_API`, `HUB_ANON`, `HUB_CHAVE`, `HUB_SEGREDO` | o nome dele, o endereço e a chave pública do Hub, a chave dele no Hub e o segredo que o Hub lhe apresenta |

3. **Publicar em produção.** Prévia não funciona, de propósito: sem as variáveis, ela não sobe, e assim não mexe no banco de verdade.
   **O domínio aponta direto para a Vercel, sem proxy na frente** (como o da Cloudflare, com a nuvem laranja ligada). Com um proxy, a Vercel vê o endereço dele, e não o de quem visita: muita gente cai na mesma conta do freio, e um só insistindo trancaria os outros.
4. **Conferir:** `<endereço>/login` abre com o estilo certo; `<endereço>/README.md` dá "Página não encontrada".

A entrega aos sistemas começa na própria página, por poucos segundos. O que não couber fica na fila, e **quem termina é o vigia da parte 1**: sem ele no ar, um sistema que falhe na hora fica sem saber.

**Se muita gente de lugares diferentes atacar o login.** O freio por endereço segura até uns dez insistindo juntos. Acima disso, em cada projeto da Vercel:

1. **Firewall**, os três pontos no alto à direita, **Enable Attack Mode**, por 1 hora. [É grátis em todos os planos](https://vercel.com/docs/vercel-firewall/attack-mode): cada visitante passa por uma conferência do navegador antes de abrir a página. Os pedidos entre o Hub e os sistemas passam, se estiverem na mesma conta da Vercel. O que vem de fora dela sem navegador, como um vigia no Supabase chamando uma página, pode ser barrado.
2. Se voltar a acontecer, uma regra de **Rate Limit** no Firewall para `/login` e `/entrar-antigo`. [Conta por endereço e por região, e no plano Pro é cobrada pelo uso](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting).

O bloqueio automático de ataque em massa já vem ligado em todos os planos.

**Para tirar do ar:** apagar os projetos da Vercel. No banco ficam as sessões, que vencem em até 12 horas, e os resumos do freio, que perdem o uso em até 7 minutos. As linhas dos dois só saem com um novo pedido ou com a volta do vigia.
