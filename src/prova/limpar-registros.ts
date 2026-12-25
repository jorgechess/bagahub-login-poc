// Antes de publicar resultados/ como artefato: troca por "[removido]" todo segredo desta execução e tudo
// que tenha cara de chave ou token. Os registros do Auth e das páginas podem trazer esses valores.
// O endereço temporário do Hub NÃO é removido: ele é público por natureza e deixa de existir no fim da execução.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS, PASTA_SEGREDOS } from "../config.ts";

const PADROES = [
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, // token JWT
  /\bsb_(secret|publishable)_[A-Za-z0-9_-]{8,}/g,
  /postgres(ql)?:\/\/[^\s:@/]+:[^\s@/]+@/g,
  /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g,
];

/**
 * Valores que aparecem ao lado de um nome conhecido, qualquer que seja o formato ou o tamanho. É o que pega
 * os tokens de renovação, que são curtos e não têm cara própria. Cobre JSON ("nome":"valor"), consulta e
 * formulário (nome=valor) e cabeçalho (Nome: valor).
 */
const NOMES = "refresh_token|access_token|provider_token|provider_refresh_token|id_token|client_secret|code_verifier|auth_code|password|apikey|p_chave|x-chave-local|code";
const POR_NOME = new RegExp(`(["']?\\b(?:${NOMES})["']?\\s*[:=]\\s*["']?)([^"'&\\s,;}\\]]{4,})`, "gi");
const AUTORIZACAO = /(\bauthorization["']?\s*[:=]\s*["']?(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{4,})/gi;

/** Todo texto com 16 caracteres ou mais dentro de um JSON de segredos. */
export function valoresDe(json: unknown): string[] {
  if (typeof json === "string") return json.length >= 16 ? [json] : [];
  if (Array.isArray(json)) return json.flatMap(valoresDe);
  if (json && typeof json === "object") return Object.values(json).flatMap(valoresDe);
  return [];
}

export function limpar(texto: string, segredos: string[]): string {
  let saida = texto;
  for (const s of [...segredos].sort((a, b) => b.length - a.length)) saida = saida.split(s).join("[removido]");
  for (const p of PADROES) saida = saida.replace(p, "[removido]");
  saida = saida.replace(POR_NOME, (_tudo, antes: string, valor: string) => (valor.startsWith("[removido") ? `${antes}${valor}` : `${antes}[removido]`)); // já limpo: fica como está
  saida = saida.replace(AUTORIZACAO, "$1[removido]");
  return saida;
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
