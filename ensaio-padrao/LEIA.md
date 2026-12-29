# O ensaio do pacote, no GitHub

Roda os arquivos de `padrao/` contra um Supabase local **de verdade**, num sistema inventado que já tem gente. De graça, só com dados inventados, disparado à mão. O roteiro é `.github/workflows/ensaio-padrao.yml`; o `poc.yml` continua como estava.

- **Dois Supabase:** o Hub da prova e um sistema só, com contas dos três jeitos de entrar no mesmo banco (nick e senha com e-mail interno, e-mail e senha, link no e-mail). Três sistemas, mais o Hub, seriam quatro Supabase no mesmo executor.
- **O que mede:** a lista está em `etapas.ts` (`ITENS`). Cada item sai `passou`, `falhou`, `parcial` ou `não rodou`. Item de recusa tem, ao lado, a mesma ação dando certo.
- **O dia comum:** entrar, renovar, ler, pedir o link (com e sem PKCE), trocar a senha e sair. É gravado antes de instalar e repetido depois de cada passo: tem de dar o mesmo.
- **Os comandos são os do `padrao/LEIA.md`,** lidos de lá. Mudou lá, muda aqui.
- **Ligar o gancho e expor o esquema,** que no ar se faz no painel, aqui é mudar o `config.toml` e reiniciar o Supabase do sistema com os dados guardados.
- **Tempo:** estimado em 20 a 25 minutos. O limite do trabalho é 50.
- **Sem o GitHub:** `npm run teste -- testes/padrao/ensaio.test.ts` roda o roteiro inteiro em memória, com o Auth imitado. Prova o roteiro, e não o Auth.

**Não mede:** o SQL Editor de um projeto hospedado (aqui quem roda os arquivos é o `psql`, com o mesmo papel), a trava em Storage, o tempo real, a entrada social própria do sistema, muitas contas, nem as telas de um site. Os 6 minutos da volta dos gatilhos e a hora de espera antes de desinstalar são adiantados no banco, e a evidência diz.

Resultado: no resumo da execução e no artefato `resultados-do-ensaio` (`ensaio.md` e `ensaio.json`).
