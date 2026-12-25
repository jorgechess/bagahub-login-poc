// Sobe um dos três papéis: PAPEL=hub | a | b. Lê as chaves de .segredos/ (geradas a cada execução).
import { PORTAS, lerAmbiente, lerSegredos, urlApi, urlWeb, type Papel } from "../config.ts";
import { criarHub } from "./hub.ts";
import { criarSistema } from "./sistema.ts";

const papel = process.env.PAPEL as Papel | undefined;
if (papel !== "hub" && papel !== "a" && papel !== "b") {
  console.error("Defina PAPEL=hub, PAPEL=a ou PAPEL=b.");
  process.exit(2);
}
const segredos = lerSegredos();
const ambiente = lerAmbiente();
const modoTeste = process.env.POC_TESTE === "1";

const app =
  papel === "hub"
    ? criarHub({
        api: urlApi("hub"),
        web: urlWeb("hub"),
        anon: ambiente.chaves.hub.anon,
        servico: ambiente.chaves.hub.servico,
        hubParaSistema: segredos.hubParaSistema,
        webDoSistema: { a: urlWeb("a"), b: urlWeb("b") },
        modoTeste,
      })
    : criarSistema({
        sistema: papel,
        api: urlApi(papel),
        web: urlWeb(papel),
        anon: ambiente.chaves[papel].anon,
        servico: ambiente.chaves[papel].servico,
        hubApi: urlApi("hub"),
        hubAnon: ambiente.chaves.hub.anon,
        chaveSistema: segredos.chaveSistema[papel],
        segredoDoHub: segredos.hubParaSistema[papel],
        modoTeste,
      });

await app.ouvir(PORTAS[papel].web);
console.log(`[${papel}] ouvindo em ${urlWeb(papel)}${modoTeste ? " (modo de teste)" : ""}`);
