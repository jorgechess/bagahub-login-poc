// Os testes de testes/sql/convivencia.test.ts, sem mudar uma linha neles, com o pacote de padrao/ no lugar das migrações da prova.
import { comOPacote } from "./pacote-nos-mesmos-testes.ts";

const COMPARA = "o teste compara com a versão da prova sem a convivência, que o pacote não tem; o caso é repetido, sem a comparação, em pacote.test.ts";
comOPacote({
  naoSeAplica: {
    "para em cada passo que falta; no fim, quem foi retirado continua fora e os outros usam o login de sempre": "usa desinstalar/sistema.sql; o do pacote está em pacote.test.ts",
    "o aviso chega durante o bloqueio: a ligação volta a ser possível sem esperar outro aviso": COMPARA,
    "a ligação já estava pendente quando o time bloqueou: a ligação volta a ser possível sem esperar outro aviso": COMPARA,
    "quem não virou não passa o próprio e-mail para o endereço interno de outra pessoa": "mudou de propósito: com o grupo vazio ninguém muda; a regra nova está em pacote.test.ts",
    "por cima de um sistema que já usava o Hub: quem ele conhecia fica virado, e quem estava retirado ganha o bloqueio": "o pacote se recusa a entrar num sistema que já tem alguém ligado ao Hub",
    "se o banco não puder gravar o bloqueio na conta do Auth, a instalação para": "o pacote confere pela leitura de permissões; está em pacote.test.ts",
  },
});
await import("../sql/convivencia.test.ts");
