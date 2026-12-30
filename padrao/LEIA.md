# Ligar ao Hub um sistema que já tem jogadores

O mesmo caminho para qualquer sistema com login do Supabase, seja qual for o jeito de entrar: nick e senha, e-mail e senha, ou link no e-mail. São cinco passos. Ninguém muda de login até ser aberto, um por vez.

**Nada daqui rodou ainda num Supabase de verdade.** Rodou em memória, com três sistemas inventados. O que falta provar está no fim. Antes do passo 2 no ar, faça o ensaio descrito lá.

> ## Emergência: ninguém consegue entrar
>
> 1. Painel do Supabase **do sistema** > **Authentication > Hooks** > desligue o gancho do token. Só isso. Vale na hora.
> 2. Quem não foi aberto para o Hub volta a entrar. Quem foi retirado continua bloqueado. Quem já entra pelo Hub para de ler em até 1 hora, até o gancho voltar.
> 3. **Entra, mas não vê os dados?** Tire a trava da tabela, no SQL Editor: `select hub_login.tirar_trava('public.<tabela>');`
> 4. **Ainda não entra, com o gancho desligado?** O Hub já está cadastrado como provedor? **Descadastre-o antes:** sem gancho e sem gatilhos, nada confere quem se liga a qual conta. Só então tire os gatilhos, no SQL Editor:
>
>    ```sql
>    drop trigger hub_guardar_credencial on auth.users;
>    drop trigger hub_vigiar_identidades on auth.identities;
>    drop trigger hub_identidade_mudou on auth.identities;
>    ```
>
>    Para pôr de volta depois, veja "Repor os gatilhos", mais abaixo.
>
> **O Hub caiu e a reserva não ligou sozinha?** O comando está em "Comandos do time".
>
> Não apague tabela, não desinstale e não restaure cópia nessa hora. Chame a equipe do Hub.

## O que há nesta pasta

| Arquivo | O que faz | Muda algo? |
|---|---|---|
| `COMECE-AQUI.md` | Uma página para o responsável do sistema | Não |
| `1-diagnostico.sql` | Diz se o sistema está pronto, o que falta e o que não serve | Não. O banco recusa qualquer gravação |
| `2-instalar.sql` | Põe as proteções, paradas | Cria o esquema `hub_login` e três gatilhos no Auth. Para quem usa, nada |
| `3-desinstalar.sql` | Tira tudo, na ordem certa | Só para desistir de vez |
| `4-apagar-o-que-sobrou.sql` | Tira a lista de bloqueados e o gancho neutro | Não tem volta |

Os `.sql` se colam **inteiros** no SQL Editor do painel. Não rode pedaços.

**As migrações da prova (`sistema-a/`, `sistema-b/`) nunca entram num sistema de verdade.** Nem `desinstalar/sistema.sql`. Tudo o que é preciso está aqui: `agendar/` e `roteiros/` falam da prova, com tabelas em `public` e rotas que só existem nela.

**Em cada passo, a regra é uma:** só siga se "deu certo" for verdade por inteiro. Senão, volte atrás e chame a equipe do Hub.

---

## Passo 1 · Diagnóstico

**Faça.** Cole `1-diagnostico.sql` e rode. Mande a tabela à equipe do Hub, com as respostas das perguntas do fim.

**Deu certo quando:**
- nenhuma linha diz `nao_serve`;
- cada `falta` foi resolvida, ou tem um motivo escrito de por que pode ficar;
- as perguntas foram respondidas. A primeira decide: **se já há um gancho do token ligado, pare.**

**Voltar atrás.** Não há o que desfazer.

**Não faça.** Não mande chave, senha nem dado de jogador. A tabela não traz nenhum.

**O que ele não garante.** Olha a estrutura, não o código do site. Não vê as opções do painel, não julga se uma regra ou função de vocês está certa, e não prova que o Auth aceita o pacote.

## Passo 2 · Instalar parado

Num horário vazio, com alguém no painel até o fim.

**Faça, nesta ordem:**

1. **Cópia de segurança.** Confira no painel a hora da última e tire uma manual, com as contas do Auth dentro. Sem uma cópia que alguém já restaurou uma vez, não comece.
2. **Instale.** Cole `2-instalar.sql`. **Qualquer erro quer dizer que nada ficou,** diga ele "INSTALAÇÃO PARADA" ou não (`lock timeout`, por exemplo, é banco ocupado): leia o motivo e tente de novo.
   Enquanto ele roda, quem tenta entrar espera, e uma entrada nesse instante pode falhar: basta repetir. Costuma ser questão de segundos. O limite de 5 segundos vale para cada espera, não para o arquivo inteiro.
3. **Diga os dados do sistema.** O código e o domínio vêm da equipe do Hub.

   ```sql
   -- a pessoa é conhecida pelo e-mail:
   select hub_login.configurar('<código>', '<domínio interno do Hub>', 'email');
   -- pelo nick, que é o começo do e-mail interno:
   select hub_login.configurar('<código>', '<domínio interno do Hub>', 'email_interno');
   -- por um nome numa tabela de vocês (tabela, coluna com o id da conta, coluna com o nome):
   select hub_login.configurar('<código>', '<domínio interno do Hub>', 'coluna', 'public.<tabela>', '<id>', '<nome>');
   ```

   Ele devolve só contagens:

   | Campo | Como ler |
   |---|---|
   | `nomes_repetidos` | Acima de zero: a equipe do Hub não consegue achar essas contas pelo nome. Ligue-as pelo número da conta |
   | `sem_nome` | Contas que não estão na tabela, ou sem o nome preenchido. Quase todas? A tabela ou a coluna está errada: rode de novo com a certa |
   | `contas_no_dominio_do_hub` | Verdadeiro é o normal onde o nick vira e-mail interno. **Num sistema de e-mail comum, é alerta:** alguma conta usa um endereço reservado ao Hub. Pare e mostre à equipe do Hub |

4. **Ensaie a seco.** Chama o gancho de verdade para cada conta, cada jeito de entrar e cada sessão aberta de hoje, sem gravar nada:

   ```sql
   begin read only; select * from hub_login.ensaio_a_seco(); rollback;
   ```

   **Só siga se a última linha disser `pode ligar`,** com zero em `negadas` e `mudariam`. `CONFIRA` quer dizer que alguma conta ou sessão ficou sem ensaio: descubra quais são antes.
5. **Ligue o gancho.** Authentication > Hooks > gancho do token (Customize Access Token) > Postgres > esquema `hub_login`, função `gancho_token`. **É aqui que algo pode dar errado para todos:** a partir daqui ele roda em toda entrada e toda renovação.
6. **Confira na hora,** com uma conta de cada jeito de entrar: entra, sai, entra de novo, lê os dados, troca a senha. E uma sessão que já estava aberta continua.
7. **Ponha a trava, uma tabela por vez,** conferindo a leitura depois de cada uma:

   ```sql
   select * from hub_login.travas();                     -- todas, e a situação de cada uma
   select hub_login.por_trava('public.<tabela>');        -- 'posta'
   ```

   `sem_rls`: ela não ganhou nada. Escreva as regras dela e ligue a RLS antes; sem regras, ligar a RLS corta todo mundo.

   **Se o sistema assina tokens por conta própria, ou aceita login de outro serviço, não ponha a trava nas tabelas que eles leem antes de falar com a equipe do Hub.** Token sem o id da conta do Supabase para de ler. Se o id não for um uuid, também: a trava nega, e uma regra de vocês que use `auth.uid()` dá erro, como hoje. O ensaio não testa isso.

**Deu certo quando:**
- `select * from hub_login.conferir_instalacao();` mostra as proteções `de_pe`, os dados do sistema `configurado` e zero pessoas no grupo;
- todos entram, leem e trocam a senha como antes, por pelo menos 1 dia;
- cada tabela que ficou sem trava tem um motivo escrito.

**Voltar atrás.** Desligue o gancho no painel. Depois, na mesma execução: `set hub.gancho_desligado = 'sim';` e o `3-desinstalar.sql` inteiro. Com ninguém aberto, sai na hora, e o que era de vocês fica como estava.

**Não faça.** Não cadastre o Hub como forma de entrar. Não ligue o gancho sem o ensaio. Não desligue o cadastro de contas novas: não é preciso para isto. Não deixe para conferir amanhã.

## Passo 3 · Conta de teste

Uma conta inventada, sem dado de ninguém. É aqui que entram as peças do site (tabela "O que é de cada sistema").

**Faça:**

1. **API.** Project Settings > Data API > esquemas expostos: acrescente `hub_login`. Não tire os que já estão lá.
2. **Auth.** Ligue "manual linking". Ponha o endereço de volta do login nos permitidos.
3. **Site.** Publique as rotas do servidor e as telas, com o botão **escondido**.
4. **Time.** Ponha na lista do sistema quem vai agir nele com o Hub fora do ar: são três passos.
   1. `select hub_login.autorizar_time_pelo_painel('<id da conta>');` põe a pessoa na lista. Ainda não vale nada.
   2. Ela entra no sistema como sempre e liga o código do celular, na tela da segunda etapa.
   3. Repita o comando: ele mostra o `fator_id` e a hora em que o celular foi ligado. Confirme a hora com ela e rode `select hub_login.autorizar_time_pelo_painel('<id da conta>', '<fator_id>');`.

   Essas contas ficam no login de sempre.
5. **Vigia.** Ligue-o como está em "O vigia", mais abaixo.
6. **Só agora** cadastre o Hub como provedor `custom:hub`, com o que a equipe do Hub mandar.
7. **A pool e o nick virão do Hub?** Antes de abrir qualquer conta, a equipe do Hub define lá de que sistema eles são copiados ("Pool e nick", item 1). No Hub, ela confirma qual é a conta de teste e dá o acesso. No sistema, abra a conta ("Comandos do time").
8. Entre com ela, ligue ao Hub, crie a senha nova e use.

**Deu certo quando:**
- ela liga **uma vez** e vê os mesmos dados; na segunda, entra direto pelo botão e segue lendo depois de 10 minutos;
- outra pessoa do Hub, tentando a mesma conta, é recusada; e uma conta que não foi aberta também;
- retirada no Hub, ela para de ler em até 5 minutos; devolvida, volta;
- com a reserva ligada à mão, ela entra pelo jeito de sempre; desligada, não. **Em sistema de link no e-mail, é o que mais importa conferir**;
- tirada do grupo, ela volta ao login de sempre com os mesmos dados.

**Voltar atrás.** Esconda o botão, descadastre o provedor, tire a conta do grupo. O passo 2 continua de pé.

**Não faça.** Não use a conta de alguém. Não mostre o botão a todos.

## Passo 4 · Primeiro grupo, de 3 a 5 pessoas

**Primeiro as contas da equipe.** Enquanto o Hub não sabe de quem é a conta de um colega, ela pode ser dada a outra pessoa por engano. Depois, 3 a 5 pessoas que você consegue chamar na hora.

**Faça, uma pessoa por vez:**

1. Confira com ela, por um canal já conhecido, que o e-mail da conta é dela. Em sistema de link, isso pesa mais: o link vai para lá.
2. Avise que vai abrir agora. A equipe do Hub confirma lá qual é a conta e dá o acesso. Abra a conta no sistema.
3. Com você no telefone, ela liga a conta e cria a senha nova. Ela não diz a senha a ninguém.
4. **Pergunte se foi ela.** Só então vá para a próxima. **Não foi?** Retire a conta na hora ("Comandos do time") e chame a equipe do Hub.
5. Não entrou em uns 15 minutos? Tire do grupo e marque outra hora. O login de sempre dela não mudou.

**Deu certo quando:** todas entram na própria conta, sem conta em dobro; uma retirada combinada corta em até 5 minutos; e passam 7 dias sem ninguém trocado de conta e sem o vigia parar.

**Voltar atrás.** Uma pessoa: tire do grupo. Ativa, ela volta ao login de sempre **com a senha nova**. Alguém viu dado de outro: esconda o botão, descadastre o provedor e tire todos do grupo, na hora.

**Não faça.** Não abra várias de uma vez. Não ligue contas por nick ou e-mail parecido. Quem tem Google (ou outra entrada social) ligado na conta fica por último: é preciso tirar essa ligação antes.

## Passo 5 · O resto

**Faça.** Lotes pequenos, sempre com alguém olhando, do mesmo jeito do passo 4. Mostre o botão a todos só quando a maioria já foi aberta.

**Deu certo quando:** `select * from hub_login.pessoas_no_grupo();` mostra quase todos como `virou`, e quem sobrou tem um motivo escrito.

**Voltar atrás.** Como no passo 4. Desistir de vez: a ordem está no topo de `3-desinstalar.sql`, e não se troca.

**Não faça.** Não feche o login de sempre nem o cadastro de contas novas antes de decidir quem cria conta para gente nova (abaixo). Não desligue o login por senha ou por link: é ele que abre a reserva quando o Hub cai.

---

## Comandos do time, no painel do banco

As telas do time, quando existirem, fazem o mesmo e anotam quem fez. Pelo painel, anote à mão.

```sql
select hub_login.situacao_da_conta('<conta>');                 -- em que pé está
select * from hub_login.pessoas_no_grupo();                    -- quem está aberto, e quem já virou
select hub_login.liberar_para_o_hub('<conta>');                -- abrir. 'sem_configuracao': falta o item 3 do passo 2
select hub_login.retirar_local('<conta>');                     -- retirar neste sistema, já
select hub_login.liberar_retirada_local('<conta>');            -- devolver
select hub_login.cadastro_da_conta('<conta>');                 -- quem manda no nick e na pool dela agora
```

**Tirar do grupo.** Pergunte antes à equipe do Hub se a pessoa está ativa lá:

```sql
select hub_login.tirar_do_grupo('<conta>', 'ativa');           -- está: volta ao login de sempre
select hub_login.tirar_do_grupo('<conta>', 'retirada');        -- não está: continua bloqueada
```

**Tirar todos, na hora de um problema.** Ninguém perguntou ao Hub por elas, então quem já tinha virado fica bloqueado até ser devolvido:

```sql
select user_id, hub_login.tirar_do_grupo(user_id) from hub_login.pessoas_no_grupo();
```

**O Hub caiu, e a reserva não ligou.** Ligue à mão. Vale por 12 horas, só para quem estava ativo. Quando ele voltar, desligue:

```sql
update hub_login.hub_reserva set ligado = true, motivo = 'manual', desde = now(), expira_em = now() + interval '12 hours';
update hub_login.hub_reserva set ligado = false, motivo = 'manual', desde = null, expira_em = null;
```

**Restaurou uma cópia do banco?** Ela traz de volta o acesso de quem foi retirado depois dela. Mantenha o login desligado no Auth e chame a equipe do Hub antes de reabrir.

## Repor os gatilhos

Depois da emergência, com a causa resolvida e o gancho ainda desligado:

```sql
create trigger hub_vigiar_identidades before insert or update or delete on auth.identities for each row execute function hub_login.vigiar_identidades();
create trigger hub_identidade_mudou after update or delete on auth.identities for each row execute function hub_login.identidade_mudou();
create trigger hub_guardar_credencial before update on auth.users for each row execute function hub_login.guardar_credencial();
select hub_login.limpar_identidades_estranhas();
```

A última linha registra a volta (o vigia também faz isso, a cada volta dele). **A entrada pelo Hub só reabre uns 6 minutos depois do registro.** O login de sempre não espera. Quando `conferir_instalacao()` disser `de_pe`: ensaie a seco, ligue o gancho e, por último, cadastre o Hub de novo.

## Pool e nick

**É opcional, e vem parado.** Sem ligar, o sistema responde ao Hub "não uso", e o login funciona igual. Ligue depois do passo 3, com a conta de teste.

**O que passa a acontecer.** Um dono do Hub muda a pool ou o nick de alguém lá, e o sistema recebe. Só em quem **já virou**, e só quando o Hub **manda** naquele campo. Enquanto ninguém decidiu no Hub, ele responde "ainda não mando nisto", e o pacote não toca em nada.

**1. Primeiro, no Hub: de onde vem a cópia.** A equipe do Hub roda, uma vez, no painel do banco **dele**, antes de a primeira pessoa virar:

```sql
select public.definir_origem_do_cadastro('<código do sistema onde a pool e o nick estão certos hoje>');
```

- **Sem isso, nada é copiado,** e a saída de alguém do grupo não faz o Hub parar de mandar. Quem virar antes não é copiado depois: um dono traz, na tela "Trazer".
- **A cópia sozinha é uma por pessoa, na primeira virada.** Quem sai do grupo da origem e volta não é copiado de novo: aparece em "Trazer", e um dono confirma.

**2. Escreva a função que grava.** As tabelas são de vocês, então ela também é. O pacote decide quando chamar, e desfaz tudo o que ela gravou se a resposta não for `aplicado`. Troque os nomes das tabelas e escreva as **duas travas** marcadas com `FALTA ADAPTAR`. Enquanto a marca estiver lá, `usar_cadastro` recusa a função; e trava que responde nulo dá erro, em vez de deixar passar.

```sql
create function public.gravar_cadastro(p_conta uuid, p_muda_nick boolean, p_nick text, p_muda_pool boolean, p_pool text, p_por_dono boolean) returns text
language plpgsql security definer set search_path = public as $$
declare
  nick_de_hoje    text;
  pool_de_hoje    text;
  nick_abre_algo  boolean;
  cuida_de_outros boolean;
begin
  select nick, pool_id::text into nick_de_hoje, pool_de_hoje from tabela_de_perfis where id = p_conta for update;
  if not found then return 'sem_perfil'; end if;   -- nunca 'aplicado' sem ter onde gravar

  -- TRAVA 1. O nick novo, sozinho, dá alguma permissão aqui? Olhe TODOS os lugares que dão algo a um nick.
  --   Exemplo: nick_abre_algo := exists (select 1 from tabela_de_nicks where lower(nick) = lower(p_nick));
  --   Nenhum nick dá nada no sistema de vocês: false.
  nick_abre_algo := null;    -- FALTA ADAPTAR
  -- TRAVA 2. A pessoa cuida de outros aqui (mentor, admin)? Com outra pool, passaria a cuidar de outros.
  --   Exemplo: cuida_de_outros := exists (select 1 from tabela_de_perfis where id = p_conta and papel in ('mentor', 'admin'));
  --   Ninguém cuida de ninguém: false.
  cuida_de_outros := null;   -- FALTA ADAPTAR

  if p_muda_nick then
    if nick_abre_algo is null then raise exception 'gravar_cadastro: a trava 1, do nick, não respondeu.'; end if;
    if nick_abre_algo and lower(nick_de_hoje) is distinct from lower(p_nick) then return 'nick_reservado'; end if;
    update tabela_de_perfis set nick = p_nick where id = p_conta;   -- repetido: o índice único recusa, e o pacote traduz
  end if;
  if p_muda_pool and pool_de_hoje is distinct from p_pool then
    if cuida_de_outros is null then raise exception 'gravar_cadastro: a trava 2, da pool, não respondeu.'; end if;
    if cuida_de_outros and p_por_dono is not true then return 'precisa_de_dono'; end if;
    if p_pool is not null and not exists (select 1 from tabela_de_pools where id::text = p_pool) then return 'pool_nao_existe'; end if;
    update tabela_de_perfis set pool_id = p_pool::uuid where id = p_conta;   -- nulo = sem pool, escolhido no Hub
  end if;
  return 'aplicado';
end $$;
revoke execute on function public.gravar_cadastro(uuid, boolean, text, boolean, text, boolean) from public, anon, authenticated;
```

- **O sistema não tem pool?** Tire da função tudo o que fala dela, e a trava 2.
- **O papel de ninguém entra nela.** Nem crie pool: a que não existe é recusada.
- **O nick precisa de um índice único** que não diferencie maiúsculas. É a última palavra quando dois pedidos chegam juntos.
- **Nick que é o começo do e-mail interno:** mude só o nome na tabela, e não o e-mail da conta. O pacote recusa a troca de e-mail de quem está no grupo. A tela da reserva tem de achar a conta pelo nome da tabela.
- **O `revoke` do fim é obrigatório.** Sem ele, qualquer pessoa logada chamaria a função pela API. `usar_cadastro` confere e recusa.

**3. Ligue,** no painel:

```sql
select hub_login.usar_cadastro('public.gravar_cadastro');          -- o nick e a pool
select hub_login.usar_cadastro('public.gravar_cadastro', false);   -- só o nick: o sistema não tem pool
select hub_login.usar_cadastro(null);                              -- desligar: os valores ficam, e voltam a ser daqui
```

**Desligou e religou?** Os campos continuam a ser daqui até o Hub falar de cada pessoa outra vez: no próximo aviso ou na próxima entrada dela, o valor do Hub volta. Para não esperar, um dono manda de novo cada uma, no Hub.

**4. No servidor do site,** o modelo é `src/web/sistema.ts` com `src/vigia/sistema.ts` (`aplicarCadastro` e `dizerSaida`):

| Quando | O que fazer |
|---|---|
| O aviso do Hub chega (`/api/hub/aviso`) e o estado foi gravado como `gravado`, com a pessoa ativa | `aplicar_cadastro(conta, pessoa, cadastro)`, com o campo `cadastro` da resposta do Hub, inteiro. Conte a resposta ao Hub: `dizer_cadastro(sistema, chave, pessoa, versao, situacao)`. Falhou contar, ou `aplicar_cadastro` deu erro: devolva 503 ou 500, e o Hub repete |
| A resposta é `nao_manda` | Não conte nada |
| A resposta é `falta_dizer_saida` | Diga a saída (linha de baixo), pergunte o estado de novo e aplique de novo |
| A pessoa saiu do grupo | `saidas_por_dizer()` lista quem. Para cada uma, chame no Hub `cadastro_saiu(sistema, chave, pessoa)` e guarde o número com `saida_dita(pessoa, número)`. O vigia também faz isso |
| A pessoa entra pelo Hub | Diga a saída dela, se houver, **antes** de `avisar_ligacao`. Depois, aplique o cadastro. Erro aqui não barra a entrada |
| O Hub pergunta (`/api/hub/pools` e `/api/hub/cadastro`) | Duas rotas de leitura, com o segredo do Hub: a lista de pools (`ref` e `nome`), e o nick e a pool das contas perguntadas, com `cadastro_da_conta`. Com `nick_novo`, diga em `aceita` se ele serve: `livre`, `nick_repetido` ou `nick_reservado` |
| O time edita alguém | Onde `cadastro_da_conta` diz `nick_do_hub` ou `pool_do_hub`, trave o campo, na tela **e no servidor**, com "isto muda no Hub" |
| O time exclui uma pool | Recuse se há nela alguém em quem o Hub manda na pool (`cadastro_da_conta(conta) ->> 'pool_do_hub'`). O exemplo é `excluir_pool_daqui`, na migração `20270101000001_pool_e_nick.sql` de `sistema-a` |

**Excluir uma pool, com ela vazia.** O sistema não sabe quais das pools dele são par de uma do Hub. Antes, peça a um dono do Hub para desfazer o par, em Pools. Se alguém esquecer, nada se perde: o Hub mostra que o par não existe mais, e quem for posto nela lá volta como `pool_nao_existe`.

**O que `aplicar_cadastro` responde,** e que o dono vê no Hub:

| Resposta | O que quer dizer |
|---|---|
| `aplicado` | O nick e a pool estão como o Hub disse |
| `nick_repetido`, `nick_reservado`, `pool_nao_existe`, `precisa_de_dono` | A função de vocês recusou. Nada mudou, nem o outro campo |
| `sem_perfil` | A conta virou, mas não tem linha na tabela de vocês. Nada foi gravado. Crie a linha, e um dono manda de novo |
| `pool_sem_par` | O Hub ainda não sabe qual é a pool equivalente aqui. Nada mudou |
| `ainda_nao_virou` | Quem manda nesta conta é o sistema |
| `antigo` | Já se aplicou algo mais novo. O Hub voltou de uma cópia? |
| `nao_usa` | Não foi ligado |

**Quem sai do grupo:** o último valor fica, e o sistema volta a mandar na hora. Na volta, nada do que o Hub guardava antes entra: vale o que estiver aqui. Na origem da cópia, o Hub para de mandar em todos, e um dono precisa confirmar a volta (item 1, acima).

**Vai desinstalar o pacote?** Tire antes, do código de vocês, o que chama as funções dele, como a conferência de excluir uma pool: sem elas, daria erro.

## O vigia

É uma função do Supabase que o banco acorda a cada 30 segundos. Traz do Hub o que se perdeu no caminho e liga a reserva quando ele cai. Ligue nesta ordem:

1. **Exponha `hub_login` na API** (passo 3, item 1). Sem isso ele não trabalha.
2. **Os segredos da função,** no painel, nunca num arquivo:

   | Segredo | O que é |
   |---|---|
   | `HUB_ESQUEMA` | `hub_login`. **Sem ele, o vigia procura as peças em `public` e não acha** |
   | `HUB_API`, `HUB_ANON`, `HUB_SISTEMA`, `HUB_CHAVE` | endereço e chave pública do Hub, o código deste sistema e a chave dele. Vêm da equipe do Hub |
   | `VIGIA_SEGREDO` | um valor sorteado, de 16 caracteres ou mais |
   | `AVISO_TIPO`, `AVISO_URL` | para onde vão os avisos: `discord` e o webhook, ou `json` e um endereço |

3. **Publique a função,** da pasta raiz deste repositório. `sistema-a` é só de onde sai o código, igual para qualquer sistema:

   ```
   supabase functions deploy vigia --workdir sistema-a --project-ref <referência do seu projeto> --use-api --no-verify-jwt
   ```

   **Só `functions deploy`.** Nunca `supabase db push` nem `migration up` nessa pasta: eles levariam as migrações da prova.
4. **Guarde os dois valores no cofre do banco** e rode `agendar/vigia.sql`, que serve como está:

   ```sql
   select vault.create_secret('<endereço da função vigia>', 'vigia_url');
   select vault.create_secret('<o mesmo valor de VIGIA_SEGREDO>', 'vigia_segredo');
   ```

5. **Confira** uns 2 minutos depois. O sinal é recente e as voltas sobem:

   ```sql
   select ultimo_sinal, voltas from hub_login.hub_vigia;
   ```

6. **O vigia de fora** é da equipe do Hub. Ela precisa da chave que `select hub_login.vigia_nova_chave();` mostra uma vez, e põe `"esquema":"hub_login"` no item deste sistema.

**Desligar por um tempo:** `select cron.unschedule('hub-vigia');`. A reserva deixa de ligar sozinha, então avise a equipe do Hub antes. **De vez:** é o `3-desinstalar.sql` que tira a tarefa. Depois, à mão: `supabase functions delete vigia --project-ref <referência>`, os segredos da função no painel, e `delete from vault.secrets where name in ('vigia_url', 'vigia_segredo');`.

## O que é igual para todos

- Os quatro arquivos desta pasta, sem mudar uma linha. O que varia vai em `configurar` e em `por_trava`.
- Quem decide é o banco. A página só confere de novo.
- Uma pessoa liga a conta uma vez. A senha nova passa a valer no Hub e no sistema.
- Conta com e-mail interno igual ao do Hub liga sozinha, no primeiro toque no botão. Nas outras, a pessoa entra como sempre e toca em "Ligar ao Hub".

## O que é de cada sistema

| O quê | Como |
|---|---|
| **O botão na tela de entrar** | **Vem antes dos campos do login antigo.** No ensaio, um jogador novo digitou o nick e a senha do Hub nos campos de cima, que eram os do sistema, e leu que estavam errados. Se o botão não puder vir antes, a tela explica quem usa qual |
| **A mensagem de erro do login antigo** | Lembra o Hub: "Já usa o Hub? Entre pelo botão." |
| **"Ligar ao Hub"** | Só para quem foi aberto e ainda não ligou. Diz que é uma vez só |
| **As rotas que o Hub chama** | `/api/hub/aviso`, `/senha`, `/senha/antes`, `/existe`, `/situacoes`, `/conta`, `/nick`. O modelo é `src/web/sistema.ts`; o pacote já traz as funções do banco. Para achar contas, `achar_conta`, `nome_da_conta` e `existe_conta`, no lugar da tabela de nicks da prova |
| **A conferência a cada entrada e a cada minuto** | No servidor. Tela que fica aberta lendo direto do banco chama uma rota que confira, a cada 2 ou 3 minutos |
| **A tela da segunda etapa** | Onde quem é do time liga o código do celular e o confirma. Sem ela ninguém entra na lista do time (passo 3, item 4) |
| **A pool e o nick** | Se vierem do Hub: a função que grava, duas rotas de leitura e os campos travados. Está em "Pool e nick", acima |
| **As telas do time** | Abrir, tirar, retirar, devolver, reserva. Cada ato anotado |
| **Onde o servidor lê com a chave de serviço** | A trava não alcança. Confira a pessoa antes de ler |
| **Funções e visões que passam por fora da trava** | As que o diagnóstico listou: a primeira linha confere `hub_login.acesso_valido()` |
| **Conta para gente nova** | O pacote **não cria conta**: avisa o time. Cada sistema tem o cadastro dele, e isso se combina antes do passo 5 |

No código, chame as funções pelo esquema: `supabase.schema('hub_login').rpc('situacao_da_conta', { p_user: id })`, com a chave do servidor.

## O que mudou em relação à prova

O pacote é o SQL já testado (as três primeiras migrações de `sistema-a/`, e a parte comum da `20270101000001_pool_e_nick.sql`), noutro esquema. Um teste compara função por função. O que mudou na lógica:

| Função | O que mudou | Por quê |
|---|---|---|
| `sessao_nao_e_de_sempre` | Sessão nascida por entrada social, numa conta que já não tem essa ligação, continua valendo se o Hub nunca tocou na conta. E uma sessão registrada como do Hub não vale em conta nenhuma que não seja a dela | Na prova, instalar parado derrubaria quem entrou pelo Google e depois o desligou |
| `limpar_sessoes_antigas` | O rastro da suspensão fica guardado, em conta que nunca esteve no grupo | É o que diz que o Hub já tocou nela |
| `tirar_entrada_social` | Deixa o mesmo rastro | Para a entrada já emitida parar na hora, como antes |
| `guardar_credencial` | O domínio interno do Hub só fica reservado depois que alguém foi aberto. Se o sistema usa esse domínio, só para quem está no grupo | Na prova, instalar parado impediria trocar o nick de alguém |
| `liberar_para_o_hub` e `registrar_conta_do_hub` | Recusam enquanto o sistema não foi configurado | Sem os dados do sistema, o domínio do Hub não fica reservado |
| `acesso_valido` | Id de conta que não é uuid: nega, em vez de dar erro | Tokens de outro serviço |
| `existe_conta` | Procura o nome onde `configurar` disse | Na prova, a tabela era fixa |

A parte "Pool e nick" (`usar_cadastro`, `aplicar_cadastro`, `cadastro_ao_sair`, `saidas_por_dizer`, `saida_dita` e `cadastro_da_conta`) é a mesma da prova, linha por linha. O que cada sistema escreve ficou de fora.

Saiu: as tabelas de exemplo, as ordens que tiravam permissão de tudo em `public`, o gancho que recusava toda conta nova, e as sessões das páginas (são do site da prova). A instalação confere permissões por leitura, em vez de testar numa conta de verdade. E para se já houver alguém ligado a `custom:hub`; na prova, essas contas viravam.

**Se uma peça nossa quebrar,** quem entrou pelo Google e depois o desligou é desconectado uma vez, e entra com senha ou link. Quem só tinha o Google precisa do time. Os outros que não foram abertos não sentem.

A chave do servidor perdeu poder: lê o estado e liga a reserva. O resto, só pelas funções.

## O que só um Supabase de verdade prova

Aqui o Auth é imitado. Cada linha abaixo passou em memória, e ainda pode falhar no ar.

| O quê | Já visto no ar? |
|---|---|
| Os três gatilhos são aceitos e disparam; o banco grava o bloqueio, apaga sessões e códigos | Sim, com as funções em `public` |
| O Auth chama um gancho que mora fora de `public` | **Não** |
| A API entrega um esquema a mais, e a trava funciona chamando uma função dele | **Não** |
| O papel do painel instala, põe a trava e desinstala sem ser dono das tabelas do Auth | Em parte: instalou e desinstalou a prova |
| O diagnóstico e o ensaio mostram a tabela no SQL Editor | **Não** |
| **O link no e-mail:** com que método ele chega ao gancho, na entrada e na reserva | **Não** |
| Ligar o Hub a uma conta logada (manual linking), com senha e com link | Só com senha, no Supabase local |
| Com o cadastro aberto, o botão do Hub não deixa conta criada pela metade | **Não** |
| Dois pedidos ao mesmo tempo; o tempo do gancho com muitas contas (o Auth desiste em 2 segundos) | **Não** |
| O tempo real continua chegando depois da trava | **Não** |
| Instalar com gente entrando ao mesmo tempo: quem espera, quem falha, e a desistência com o banco ocupado | **Não** |
| Pôr e tirar a trava em `storage.objects`, que tem outro dono | **Não** |
| A pool e o nick chegando do Hub, com a função do próprio sistema gravando | **Não** |

**O menor ensaio que fecha isso,** com sistemas inventados:

1. **De graça, no GitHub:** está escrito em `ensaio-padrao/` e ainda não rodou lá. São os mesmos passos contra o Supabase local, num sistema com contas dos três jeitos de entrar. Fecha o gancho fora de `public`, a trava, o link, a corrida e a instalação com gente entrando.
2. **Pago, no ar:** dois projetos temporários, um Hub e um sistema que tem, no mesmo banco, contas dos três jeitos. Colar os arquivos no painel, os passos 2 a 4, a trava em `storage.objects`, medir o gancho com 5.000 contas (em memória, menos de 1 milésimo de segundo por entrada), desinstalar e comparar a estrutura. O link se tira pela API de administrador, sem depender de e-mail.
   Tempo: cerca de 3 horas. Custo: 2 projetos × 3 horas × US$ 0,01344 = **US$ 0,08**. Teto sugerido: US$ 0,50, para poder repetir. No fim, apagar os dois.

**O que nem esse ensaio prova:** o código de cada site, e as regras e funções que cada sistema já tem. Isso é o passo 3, em cada um.
