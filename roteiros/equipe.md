# Roteiros do time

Passo a passo para quem cuida do Hub e de um sistema ligado a ele. Cadastrar, liberar, retirar e definir senha provisória têm tela no Hub, em `/jogadores`; pôr e tirar da equipe, o celular perdido e a conta invadida, em `/equipe-e-donos`, que só um dono abre. O que é feito dentro do sistema (`/local/...`) responde JSON. **O roteiro 2 tem teste em memória. Nada disto rodou ainda com gente de verdade.**

As rotas `/local/...` são do **sistema**: a pessoa do time entra nele com o login de sempre e confirma o código do celular em `/conta/duas-etapas`. As `/equipe/...` são do **Hub**, com a segunda etapa de lá.

**Quem mexe em quem.** A equipe mexe no acesso, nas ligações e na senha de quem só joga. De quem é da equipe ou é dono, só um dono; e ninguém mexe no próprio acesso, nem o dono: quem faz é outro dono, ou o painel do banco (roteiro 7). Desativar alguém também é pelo painel: `update public.pessoas set ativo = false where id = '<id>';`.

## 1. Liberar um jogador por vez

Quem souber a senha antiga de alguém pode chegar antes do dono da conta e fazer a mudança no lugar dele. O que protege é a ordem: um por vez, avisado, e conferido no fim. Não libere o próximo antes de fechar este.

1. **Confira o e-mail da conta no sistema** (painel do Auth do sistema). É o da pessoa? Ela reconhece? E-mail trocado antes da mudança volta a servir para "esqueci a senha" se ela sair do grupo. Se não for dela, pare e resolva antes.
2. **Veja se a conta tem outra entrada social.** `POST /local/grupo/liberar` recusa e diz o motivo; a saída é `POST /local/social/tirar`.
3. **Avise a pessoa antes, por um canal em que você já fala com ela** (não pelo e-mail da conta): "vou abrir agora; entre pelo Hub nos próximos minutos, com a sua senha de hoje, e crie a nova. A nova não pode ser nenhuma que você já use."
   **Confira no Hub de quem é a conta que você vai abrir**, no painel do banco **do Hub**, com a letra do sistema e o número da conta:

   ```sql
   select p.nick from public.contas_ligadas c join public.pessoas p on p.id = c.pessoa_id where c.sistema_id = '<letra>' and c.conta_ref = lower('<conta>');
   ```

   Tem de aparecer o nick dela. Apareceu outro, ou nenhum: **não abra**, e descubra por quê.
4. **Com ela esperando, libere:** `POST /local/grupo/liberar`.
5. **Acompanhe:** em `GET /local/grupo`, a conta passa de `liberado` para `virou`.
6. **Confirme com ela, pelo mesmo canal:** foi você quem entrou agora? Está vendo os seus dados? **Se a conta virou e não foi ela, trate como invasão:** `POST /local/retirar` no sistema, na hora; no Hub, um dono abre `/equipe-e-donos/nao-foi-ele?id=<pessoa>`, que troca a senha e tira o código do celular que o invasor possa ter ligado; a senha é dita a ela por voz ou vídeo; só devolva (`POST /local/liberar`) depois que ela criar a senha dela.
7. Se ela não entrar em uns 15 minutos, tire do grupo (`POST /local/grupo/tirar`) e marque outra hora. O login de sempre dela não mudou.

## 2. Senha vencida com o Hub fora do ar

**O que se vê:** a pessoa trocou a senha no Hub, a nova não chegou ao sistema, e o Hub caiu. O sistema sabe que a senha guardada já não vale, então a reserva recusa as duas: "A senha desta conta mudou no Hub, e a nova ainda não chegou a este sistema". Só acontece com quem trocou pouco antes da queda.

**Se der para esperar o Hub, espere:** quando ele volta, a senha chega sozinha. Se não der, quem resolve é o time do sistema, só com o que há nele:

1. **Confirme que é a pessoa**, por um canal que não dependa da senha.
2. `POST /local/grupo/tirar`. Responde `espera_conferencia`: a conta sai do Hub e fica bloqueada.
3. `POST /local/liberar`. Responde que falta uma senha. É esperado.
4. `POST /local/senha`, com uma senha nova. Responde `definida`. Diga a senha à pessoa: ela entra pelo **login de sempre** do sistema.

Pular direto para o passo 4 não funciona: responde `troque_no_hub`, e nada muda.

**Quando o Hub voltar:** `POST /local/grupo/liberar` e, passados uns 2 minutos, a pessoa entra pelo Hub com a senha **do Hub**. Ela passa a valer no sistema de novo.

## 3. Ter dois donos no Hub, e dois no time de cada sistema

Um dono sozinho que perde o celular só volta pelo painel do banco. Com dois, um resolve o do outro em um minuto. **Nomeie o segundo antes de abrir para qualquer jogador.**

**Ligue também as contas da equipe antes de abrir para qualquer jogador.** O Hub só protege a conta que ele sabe de quem é: a de um colega que ainda não foi ligada pode ser dada, por engano ou de propósito, a um jogador. Um dono liga as contas de todos da equipe, em todos os sistemas. Quem vai continuar no login de sempre de um sistema entra na lista do time dele (mais abaixo). Quem entrar na equipe depois tem a conta ligada **antes** de receber o papel.

No Hub:

1. A pessoa entra no Hub como jogador, com a senha dela já trocada, e liga o celular em `/conta/duas-etapas`.
2. O dono abre **Jogadores > Equipe e donos**. A pessoa aparece em "Esperando um dono", com a hora em que ligou.
3. **Confirma com ela, por outro meio, que foi ela, naquela hora.** Se não foi, alguém tem a senha dela: toque em "Não foi ele".
4. Toque em "Foi ele: pôr como dono". Se ela ligou outro código nesse meio-tempo, nada muda, e a página avisa.
5. O primeiro dono de todos nasce no painel do banco: `select public.aparelho_da_pessoa('<id>');` mostra a hora, e `select public.nomear_dono_pelo_painel('<id>');` nomeia.

Em cada sistema:

1. A pessoa entra no sistema com o login de sempre e liga o celular em `/conta/duas-etapas`.
2. No painel do banco do sistema, `select public.autorizar_time_pelo_painel('<id>');` a põe na lista e mostra a hora do aparelho.
3. Confirmada a hora com ela, `select public.autorizar_time_pelo_painel('<id>', '<fator_id>');`.

## 4. Perdeu o celular

**No Hub:** outro dono abre a página dela em **Equipe e donos** e toca em "Perdeu o celular". A pessoa sai do time, entra como jogador, liga o aparelho novo, e volta pelo roteiro 3, a partir do passo 2.

**No sistema, inclusive com o Hub fora do ar:** um colega do time chama `POST /local/time/celular`. A pessoa entra com a senha, liga o novo, e o colega vê a hora em `GET /local/time`, confirma com ela, e chama `POST /local/time/autorizar` com o `fator_id`.

**Ficou sozinho no time do sistema:** no painel do Auth **do sistema**, remova o aparelho perdido da conta; ligue o novo pela página; e use `select public.autorizar_time_pelo_painel(...)`, como no roteiro 3. O painel não depende do Hub. **Se nem isso der tempo e o Hub estiver fora,** ligue a reserva por SQL, no painel do banco do sistema:

```sql
update public.hub_reserva set ligado = true, motivo = 'manual', desde = now(), expira_em = now() + interval '12 hours';
```

## 5. Ler a auditoria

Uma vez por semana, um dono abre `GET /equipe/auditoria` no Hub e procura **senha provisória** que ninguém pediu: quem a põe pode entrar no lugar do jogador. O jogador também vê isso na tela dele, por 30 dias. No sistema, `GET /local/auditoria` mostra quem retirou, devolveu, definiu senha ou mexeu na reserva.

## 6. Restaurar um sistema de uma cópia

A cópia traz de volta o que havia nela: as senhas já trocadas e **o acesso de quem foi retirado depois**. O vigia só acerta sozinho quem a cópia traz como `virou`. Todos os outros voltam como "ainda não virou", com o login de sempre e a senha antiga valendo na hora, e o vigia não os confere. Por isso, **mantenha o sistema fechado até o fim do passo 3:**

- **Antes de restaurar**, no painel do Auth do sistema, desligue o login por e-mail e senha e qualquer login social próprio. Só tirar o site do ar não basta: quem souber o endereço fala direto com o Auth. Essa opção mora fora do banco e não deve voltar com a cópia; confira no painel, depois de restaurar, que continua desligada.
- **Assim que a cópia entrar**, no painel do banco: `delete from auth.sessions;`. As sessões que vieram nela não renovam mais. Uma entrada já emitida ainda lê por até 1 hora, menos a de quem for retirado no passo 3.
- O time também não entra enquanto isso: os passos 1 a 4 são todos no painel do banco. **Religue o login só depois do passo 3.**

1. **Reserva desligada:** no painel do banco do sistema, `select public.reserva_ligada();` tem de dar falso. A cópia pode ter voltado com ela ligada.
2. **Liste quem está retirado no Hub**, no painel do banco **do Hub**, com a letra do sistema:

   ```sql
   select p.nick, c.conta_ref from public.contas_ligadas c join public.pessoas p on p.id = c.pessoa_id
     left join public.acessos a on a.pessoa_id = c.pessoa_id and a.sistema_id = c.sistema_id
     where c.sistema_id = '<letra>' and c.conta_ref is not null and (a.pessoa_id is null or not p.ativo or c.estado = 'recusada');
   ```

   Some a essa lista quem teve a ligação apagada (em `GET /equipe/auditoria`) e quem foi retirado **só no sistema** depois da cópia: a auditoria do sistema também voltou no tempo, então vale o que o time lembrar ou tiver anotado.
3. **Retire de novo no sistema todos os que não aparecem como `virou`.** Para cada `conta_ref` da lista, no painel do banco do sistema, `select public.situacao_da_conta('<conta_ref>');`. Deu qualquer coisa diferente de `virou` ou `bloqueada`: `select public.retirar_local('<conta_ref>');`, no mesmo painel. É o que `POST /local/retirar` faz, sem a linha na auditoria: anote quem retirou. Isso pega quem virou depois da cópia e foi retirado no Hub, e quem nunca virou e foi retirado nos dois lugares. Na dúvida, retire: devolver é um pedido.
4. **Mande o vigia conferir já quem está como `virou`**, mesmo que a cópia seja de minutos atrás:

   ```sql
   update public.hub_estado set conferido_em = now() - interval '2 hours' where ativo;
   ```

   São umas 50 pessoas por minuto. Terminou quando isto dá zero (quem o Hub não soube responder fica de fora da conta por 1 hora):

   ```sql
   select count(*) from public.hub_estado e join public.hub_convivencia c using (user_id)
     where e.ativo and c.estado = 'virou' and e.conferido_em < now() - interval '1 hour' and coalesce(c.perguntada_em, '-infinity') < now() - interval '1 hour';
   ```

5. **Quem virou depois da cópia e continua com acesso** está de volta ao login de sempre, com a senha antiga. Compare `GET /local/grupo` com a lista que você tinha e peça a cada uma que entre pelo Hub: a mudança se refaz sozinha.

## 7. Dono único: dar ou tirar o próprio acesso

Ninguém mexe no próprio acesso pelo Hub. Com dois donos, um faz o do outro. Enquanto há um só, ele usa o painel do banco **do Hub**. Troque `<nick>` pelo seu nick, `<letra>` pela letra do sistema e, no passo 2, `<papel>` por `jogador`, `coach` ou `admin`. Cada comando fica no histórico como feito pelo painel e devolve uma linha; **se não devolver nenhuma, nada mudou:** confira o nick e a letra.

1. **Diga qual é a sua conta no sistema** (pule se ela já está ligada). `<conta>` é o número dela no painel do Auth do sistema. Confira que é a sua: o Hub vai tratar quem entra nela como você.

   ```sql
   with ato as (
     insert into public.contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por)
       select id, '<letra>', '<conta>', 'confirmada', id from public.pessoas where lower(nick) = lower('<nick>')
       on conflict (pessoa_id, sistema_id) do update set conta_ref = excluded.conta_ref, estado = excluded.estado, confirmado_por = excluded.confirmado_por, confirmado_em = now()
       returning pessoa_id, sistema_id)
   insert into public.auditoria (o_que, alvo) select 'ligacao', jsonb_build_object('pessoa', pessoa_id, 'sistema', sistema_id, 'aCriar', false) from ato returning alvo;
   ```

2. **Dê o acesso**, ou troque o papel:

   ```sql
   with ato as (
     insert into public.acessos (pessoa_id, sistema_id, papel, concedido_por)
       select id, '<letra>', '<papel>', id from public.pessoas where lower(nick) = lower('<nick>')
       on conflict (pessoa_id, sistema_id) do update set papel = excluded.papel, concedido_por = excluded.concedido_por
       returning pessoa_id, sistema_id)
   insert into public.auditoria (o_que, alvo) select 'concessao', jsonb_build_object('pessoa', pessoa_id, 'sistema', sistema_id) from ato returning alvo;
   ```

3. **Para tirar o acesso:**

   ```sql
   with ato as (
     delete from public.acessos where sistema_id = '<letra>' and pessoa_id = (select id from public.pessoas where lower(nick) = lower('<nick>'))
       returning pessoa_id, sistema_id)
   insert into public.auditoria (o_que, alvo) select 'retirada', jsonb_build_object('pessoa', pessoa_id, 'sistema', sistema_id) from ato returning alvo;
   ```

O sistema fica sabendo sozinho em até 1 minuto. Conta que já existia nele ainda precisa ser aberta para o Hub, como a de qualquer jogador (roteiro 1). **Se você está na lista do time do sistema, ela não pode ser aberta:** ele recusa, e você segue no login de sempre, que é o que deixa o time agir com o Hub fora do ar. Se você ainda usa o login de sempre dele, a retirada no Hub não vale lá: retire também no próprio sistema.

## 8. Dono único: a própria pool e o próprio nick

Vale o mesmo do roteiro 7: com dois donos, um faz o do outro, na tela. Sozinho, é no painel do banco **do Hub**, e só depois de você já ter entrado pelo Hub no sistema. Cada comando devolve uma linha; **se não devolver nenhuma, nada mudou.** Os sistemas são avisados sozinhos.

1. **A pool.** `<pool>` é o nome dela na lista do Hub:

   ```sql
   with antes as (
     select p.id, p.pool_manda_desde is not null as mandava, o.nome as pool from public.pessoas p left join public.pools o on o.id = p.pool_id where lower(p.nick) = lower('<nick>')),
   ato as (
     update public.pessoas set pool_id = o.id, pool_manda_desde = coalesce(pool_manda_desde, now()), pool_por_dono = true
       from public.pools o where lower(nick) = lower('<nick>') and lower(o.nome) = lower('<pool>') and o.ativa
       returning pessoas.id, o.nome as pool)
   insert into public.auditoria (o_que, alvo) select 'pool', jsonb_build_object('pessoa', ato.id, 'de', antes.pool, 'para', ato.pool, 'mandava', antes.mandava) from ato join antes using (id) returning alvo;
   ```

2. **O nick.** Ele muda como você entra no Hub. Pelo painel ninguém pergunta antes aos sistemas: confira em cada um se o nick novo está livre e se não dá permissão a mais.

   ```sql
   with antes as (select id, nick from public.pessoas where lower(nick) = lower('<nick>')),
   ato as (
     update public.pessoas set nick = '<nick novo>', nick_manda_desde = coalesce(nick_manda_desde, now()) where lower(nick) = lower('<nick>') returning id, nick)
   insert into public.auditoria (o_que, alvo) select 'nick', jsonb_build_object('pessoa', ato.id, 'de', antes.nick, 'para', ato.nick) from ato join antes using (id) returning alvo;
   ```

3. **Mandar de novo,** depois de resolver o motivo de uma recusa. O motivo está na sua página, em `/jogador`, "Ver a minha pool e o meu nick". Se o Hub ainda não manda nos seus, não devolve linha: faça antes o 1 ou o 2.

   ```sql
   with ato as (
     update public.pessoas set cadastro_versao = cadastro_versao + 1
       where lower(nick) = lower('<nick>') and (pool_manda_desde is not null or nick_manda_desde is not null) returning id)
   insert into public.auditoria (o_que, alvo) select 'cadastro_de_novo', jsonb_build_object('pessoa', id) from ato returning alvo;
   ```
