// Os testes de testes/sql/protecoes.test.ts, sem mudar uma linha neles, com o pacote de padrao/ no lugar das migrações da prova e toda conta já virada.
import { comOPacote } from "./pacote-nos-mesmos-testes.ts";

comOPacote({ todosViraram: true });
await import("../sql/protecoes.test.ts");
