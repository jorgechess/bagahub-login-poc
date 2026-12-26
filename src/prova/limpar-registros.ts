// Antes de publicar resultados/ como artefato: troca por "[removido]" todo segredo desta execução e tudo
// que tenha cara de chave ou token. Os registros do Auth e das páginas podem trazer esses valores.
// O endereço temporário do Hub NÃO é removido: ele é público por natureza e deixa de existir no fim da execução.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS, PASTA_SEGREDOS } from "../config.ts";
import { limpar } from "../lib/limpeza.ts";

export { limpar };

/** Todo texto com 16 caracteres ou mais dentro de um JSON de segredos. */
export function valoresDe(json: unknown): string[] {
  if (typeof json === "string") return json.length >= 16 ? [json] : [];
  if (Array.isArray(json)) return json.flatMap(valoresDe);
  if (json && typeof json === "object") return Object.values(json).flatMap(valoresDe);
  return [];
}

function arquivos(pasta: string): string[] {
  return readdirSync(pasta).flatMap((n) => {
    const c = join(pasta, n);
    return statSync(c).isDirectory() ? arquivos(c) : [c];
  });
}

if (process.argv[1]?.endsWith("limpar-registros.ts")) {
  const segredos: string[] = [];
  const ler = (nome: string): Record<string, unknown> | null => {
    const c = join(PASTA_SEGREDOS, nome);
    return existsSync(c) ? (JSON.parse(readFileSync(c, "utf8")) as Record<string, unknown>) : null;
  };
  segredos.push(...valoresDe(ler("segredos.json")));
  segredos.push(...valoresDe(ler("chaves.json")));
  // Do ambiente, só as chaves e os segredos dos clientes. As mensagens de erro do teste 0.2a ficam.
  const amb = ler("ambiente.json");
  if (amb) {
    segredos.push(...valoresDe(amb.chaves));
    for (const cli of Object.values((amb.clientes ?? {}) as Record<string, { segredo?: string }>)) segredos.push(...valoresDe(cli.segredo));
  }
  let mudados = 0;
  if (existsSync(PASTA_RESULTADOS)) {
    for (const c of arquivos(PASTA_RESULTADOS)) {
      const antes = readFileSync(c, "utf8");
      const depois = limpar(antes, segredos);
      if (depois !== antes) {
        writeFileSync(c, depois);
        mudados += 1;
      }
    }
  }
  console.log(`Registros conferidos. Arquivos com trecho removido: ${mudados}.`);
}
