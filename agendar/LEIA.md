# Ligar e desligar os vigias

**Nada daqui rodou ainda** no Supabase hospedado nem na Vercel. Só a tarefa agendada do banco já rodou, no Supabase local da prova no GitHub. É o passo a passo para o dia do ensaio, só com dados inventados.

## 1. O vigia de dentro (no Hub e em cada sistema)

**Primeiro o Hub inteiro, depois os sistemas.** O vigia de um sistema fala com uma função que nasce na migração do Hub. Sem ela, ele avisa o time a cada dia que o Hub o recusa. Não liga a reserva: recusa não é queda.

1. As migrações, até `20261226000001_vigia.sql` (no Hub, há mais duas, `20261227000001_nome_na_entrada.sql` e `20261228000001_trava_da_equipe.sql`): a do Hub antes da de qualquer sistema.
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
2. Na Vercel, no ambiente de produção: `CRON_SECRET` (16 caracteres ou mais), `AVISO_TIPO`, `AVISO_URL` e `VIGIADOS` (só endereços `https://`):

   ```
   [{"nome":"do Hub","api":"<endereço>","anon":"<chave pública>","chave":"<a do passo 1>"},
    {"nome":"do sistema A","api":"...","anon":"...","chave":"..."}]
   ```

3. Publicar em produção: `api/vigia-de-fora.ts` e `vercel.json`. O agendador da Vercel só roda em produção, e o de um minuto exige o plano Pro. Lá, segredo trocado só vale depois de publicar de novo.
4. O primeiro "tudo certo" chega em até 2 minutos. Depois, um por dia, a partir das 9 horas de Brasília.

## 3. Desligar

Nesta ordem, para ninguém avisar de uma parada que foi pedida.

1. **O de fora:** na Vercel, em "Cron Jobs", o botão de desligar. Para tirar de vez, apagar os segredos e publicar sem a rota.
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
