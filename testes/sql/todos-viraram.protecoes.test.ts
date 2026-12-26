// Os testes de protecoes.test.ts, sem mudar nada neles, com a convivência instalada e toda conta já virada.
import { mundo } from "./apoio.ts";

mundo.todosViraram = true;
await import("./protecoes.test.ts");
