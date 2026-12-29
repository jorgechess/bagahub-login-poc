# Comece aqui: ligar o seu sistema ao Hub

Para quem cuida de um sistema que já tem gente usando. Uma página.

## O que é

O Hub é um login só para vários sistemas. O seu continua com o próprio banco, as próprias contas e os próprios dados. Muda só por onde a pessoa entra, e **ninguém muda até ser aberto, um por vez**. Quem não foi aberto continua entrando como hoje.

## O que você faz agora

Só isto. Leva uns 10 minutos e não muda nada no sistema.

1. Abra o painel do Supabase **do seu sistema** e entre no **SQL Editor**.
2. Cole o arquivo `1-diagnostico.sql` **inteiro** e rode. Ele só lê: o próprio banco recusa qualquer gravação.
3. Mande a tabela que aparecer para a equipe do Hub.
4. Responda às perguntas do fim da tabela. São as que o banco não sabe responder.

**A tabela não tem dado de pessoa:** nem nome, nick, e-mail, telefone ou senha. Tem nomes de tabelas, funções e regras, e contagens. Leia antes de mandar; se um nome de tabela não pode sair daí, cubra.

**Não mande** chave, senha nem dado de jogador, nem que alguém peça.

O login do seu sistema não é o do Supabase, mas o banco é? Rode mesmo assim e avise. Se nem o banco for do Supabase, não há onde rodar: só avise. Nos dois casos, o caminho será outro.

## Como ler a resposta

| Palavra | O que quer dizer |
|---|---|
| `pronto` | Nada a fazer |
| `falta` | Dá para ligar, mas antes é preciso fazer ou conferir algo. A linha diz o quê |
| `nao_serve` | Não se instala assim. A equipe do Hub vê com você |
| `pergunta` | Responda à mão |

## O que vem depois

1. A equipe do Hub lê a tabela e combina com você o que falta.
2. Num horário vazio, com cópia de segurança, as proteções entram **paradas**. Para quem usa, nada muda.
3. Uma conta de teste passa pelo caminho inteiro.
4. De 3 a 5 pessoas, uma por vez.
5. O resto, aos poucos.

O seu site também ganha algumas peças: o botão, as rotas que o Hub chama e as telas do time. A lista está em `LEIA.md`.

**Nada é instalado sem combinar com você:** o dia, a hora e quem fica por perto. Cada passo tem como voltar atrás. Até lá, não rode os outros arquivos desta pasta.
