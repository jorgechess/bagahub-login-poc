// Plano B da publicação: junta uma função e tudo o que ela carrega num arquivo só, para o caso de o Supabase não aceitar os
// arquivos de fora da pasta dela. "npm run juntar" grava em resultados/funcoes/ (fora do git). Um teste carrega e chama os
// arquivos juntados.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { PASTA_RESULTADOS, RAIZ } from "../config.ts";

export const FUNCOES = {
  "vigia-do-hub": "hub/supabase/functions/vigia/index.ts",
  "vigia-do-sistema": "sistema-a/supabase/functions/vigia/index.ts",
  ensaio: "prova-hospedada/vigilancia/funcao/index.ts",
} as const;

export async function juntar(entrada: string): Promise<string> {
  const r = await build({ entryPoints: [join(RAIZ, entrada)], bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022", charset: "utf8", logLevel: "silent" });
  return r.outputFiles[0]!.text;
}

if (process.argv[1]?.endsWith("juntar.ts")) {
  const pasta = join(PASTA_RESULTADOS, "funcoes");
  mkdirSync(pasta, { recursive: true });
  for (const [nome, entrada] of Object.entries(FUNCOES)) {
    const texto = await juntar(entrada);
    writeFileSync(join(pasta, `${nome}.js`), texto);
    console.log(`${nome}.js: ${Math.ceil(texto.length / 1024)} KB`);
  }
}
