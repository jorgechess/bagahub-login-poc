// Roda o ensaio e grava resultados/. Só no GitHub Actions, depois de "npm run preparar-padrao": ver ensaio-padrao/LEIA.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS } from "../src/config.ts";
import { ensaiar, relatorio } from "./etapas.ts";
import { MaquinaLocal } from "./maquina.ts";

if (process.env.GITHUB_ACTIONS !== "true") {
  console.error("Este ensaio reinicia e apaga bancos locais: só roda no GitHub Actions. Aqui, use: npm run teste -- testes/padrao/ensaio.test.ts");
  process.exit(2);
}
mkdirSync(PASTA_RESULTADOS, { recursive: true });
const casos = await ensaiar(new MaquinaLocal(), (r) => console.log(`   ${r.id}: ${r.estado}${r.motivo ? ` (${r.motivo})` : ""}`));
const rel = relatorio(casos);
writeFileSync(join(PASTA_RESULTADOS, "ensaio.json"), JSON.stringify(casos, null, 2));
writeFileSync(join(PASTA_RESULTADOS, "ensaio.md"), rel.texto);
console.log(`\n${rel.texto}`);
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, rel.texto, { flag: "a" });
process.exit(rel.saida);
