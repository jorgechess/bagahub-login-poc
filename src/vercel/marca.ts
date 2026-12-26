// "npm run marca -- <pasta>": a marca de verdade numa linha só, para colar na variável MARCA da Vercel. Nada vai para o git.
import { marcaParaAmbiente } from "../web/marca.ts";

const pasta = process.argv[2];
if (!pasta) {
  console.error("Diga a pasta da marca: npm run marca -- <pasta com o marca.json, o logo e o ícone>");
  process.exit(2);
}
const texto = marcaParaAmbiente(pasta);
// A Vercel aceita até 64 KB somando todas as variáveis de uma publicação.
if (Buffer.byteLength(texto) > 48 * 1024) {
  console.error(`A marca tem ${Math.ceil(Buffer.byteLength(texto) / 1024)} KB, e não cabe numa variável de ambiente. Use um logo menor, de preferência SVG.`);
  process.exit(2);
}
console.log(texto);
