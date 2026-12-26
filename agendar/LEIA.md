# Ligar e desligar os vigias

**Nada daqui rodou ainda** no Supabase nem na Vercel. É o passo a passo para o dia do ensaio, só com dados inventados.

## 1. O vigia de dentro (no Hub e em cada sistema)

1. As migrações aplicadas, até `20261226000001_vigia.sql`.
2. Os segredos da função, no painel do Supabase (nunca num arquivo):

   | Onde | Segredo | O que é |
   |---|---|---|
   | todos | `VIGIA_SEGREDO` | um valor sorteado, de 16 caracteres ou mais. Só acorda o vigia |
   | todos | `AVISO_TIPO`, `AVISO_URL` | para onde vai o aviso: `discord` e o webhook do canal, ou `json` e um endereço |
   | Hub | `HUB_SISTEMAS` | `{"a":{"web":"<endereço do sistema>","segredo":"<o que o Hub apresenta a ele>"}}` |
   | sistema | `HUB_API`, `HUB_ANON`, `HUB_SISTEMA`, `HUB_CHAVE` | o endereço e a chave pública do Hub, a letra deste sistema e a chave dele no Hub |

3. Publicar a função: `supabase functions deploy vigia --no-verify-jwt`. Sem `--no-verify-jwt`, o Supabase recusa o pedido antes de a função conferir o segredo.
4. Guardar no cofre do banco `vigia_url` e `vigia_segredo`, e rodar `agendar/vigia.sql`.
5. Uns 2 minutos depois, `select ultimo_sinal, voltas from public.hub_vigia` mostra o sinal recente e as voltas subindo.

**Trocar o destino dos avisos:** mude `AVISO_TIPO` e `AVISO_URL`. Não precisa publicar de novo. Enquanto não houver destino, nada conta como avisado: assim que ele existir, o que estiver errado é avisado.

## 2. O vigia de fora (na Vercel)

1. Em cada banco, no painel: `select public.vigia_nova_chave();`. Ela aparece uma vez.
2. Na Vercel, no ambiente de produção: `CRON_SECRET` (16 caracteres ou mais), `AVISO_TIPO`, `AVISO_URL` e `VIGIADOS`:

   ```
   [{"nome":"do Hub","api":"<endereço>","anon":"<chave pública>","chave":"<a do passo 1>"},
    {"nome":"do sistema A","api":"...","anon":"...","chave":"..."}]
   ```

3. Publicar em produção: `api/vigia-de-fora.ts` e `vercel.json`. O agendador da Vercel só roda em produção, e o de um minuto exige o plano Pro. Lá, segredo trocado só vale depois de publicar de novo.
4. O primeiro "tudo certo" chega em até 2 minutos. Depois, um por dia, a partir das 9 horas de Brasília.

## 3. Desligar

- De dentro: `select cron.unschedule('hub-vigia');` em cada banco. Os outros vigias vão avisar que ele parou: desligue antes o de fora.
- De fora: na Vercel, em "Cron Jobs", o botão de desligar.
