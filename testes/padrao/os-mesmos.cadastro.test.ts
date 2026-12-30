// Os testes de testes/sql/cadastro.test.ts, sem mudar uma linha neles, com o pacote de padrao/ no lugar das migrações da prova.
import { comOPacote } from "./pacote-nos-mesmos-testes.ts";

comOPacote({});
await import("../sql/cadastro.test.ts");
