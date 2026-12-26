// Sobe um dos três papéis: PAPEL=hub | a | b. Lê as chaves de .segredos/ (geradas a cada execução).
import { PORTAS, lerAmbiente, lerSegredos, urlApi, urlWeb, type Papel } from "../config.ts";
import { destinoDoAmbiente } from "../vigia/aviso.ts";
import { chaveDaSessao } from "./guarda.ts";
import { criarHub } from "./hub.ts";
import { exigirMarca } from "./marca.ts";
import { criarSistema } from "./sistema.ts";

const papel = process.env.PAPEL as Papel | undefined;
if (papel !== "hub" && papel !== "a" && papel !== "b") {
  console.error("Defina PAPEL=hub, PAPEL=a ou PAPEL=b.");
  process.exit(2);
}
const modoTeste = process.env.POC_TESTE === "1";
try {
  exigirMarca(modoTeste);
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const segredos = lerSegredos();
const ambiente = lerAmbiente();
/** Os avisos ao time vão para o destino do ambiente. Sem ele, na prova, para o provedor falso, que os guarda. */
const comum = {
  chaveDaSessao: chaveDaSessao(segredos.sessao[papel]),
  segredoDoVigia: segredos.vigia,
  aviso: destinoDoAmbiente((n) => process.env[n]) ?? (modoTeste ? ({ tipo: "json", url: `http://127.0.0.1:${PORTAS.falso}/avisos` } as const) : null),
};

const app =
  papel === "hub"
    ? criarHub({
        ...comum,
        api: urlApi("hub"),
        web: urlWeb("hub"),
        anon: ambiente.chaves.hub.anon,
        servico: ambiente.chaves.hub.servico,
        hubParaSistema: segredos.hubParaSistema,
        webDoSistema: { a: urlWeb("a"), b: urlWeb("b") },
        modoTeste,
      })
    : criarSistema({
        ...comum,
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
