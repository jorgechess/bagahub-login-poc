// O provedor OIDC próprio do Supabase só aceita emissor HTTPS público. Durante a prova, o Hub fictício ganha
// um endereço temporário (túnel rápido da Cloudflare, sem conta). O endereço só existe depois que o túnel
// abre, então a ordem é: túnel -> este script -> "supabase start" do Hub.
//
// Este script lê o registro do cloudflared, acha o endereço, grava .segredos/emissor.json e troca a linha
// jwt_issuer de hub/supabase/config.toml (só na cópia de trabalho; o arquivo do repositório não muda).
// Uso: npm run tunel -- <caminho do registro do cloudflared>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_SEGREDOS, RAIZ, type Emissor } from "../config.ts";

const ENDERECO = /https:\/\/[a-z0-9]+(?:-[a-z0-9]+)*\.trycloudflare\.com/;

/** Acha o endereço do túnel rápido no registro do cloudflared. O endereço da API da Cloudflare não conta. */
export function enderecoNoRegistro(texto: string): string | null {
  for (const linha of texto.split(/\r?\n/)) {
    const m = ENDERECO.exec(linha);
    if (m && !m[0].includes("//api.")) return m[0];
  }
  return null;
}

/** `<tunel>/auth/v1`, sem barra no fim: tem de ser igual, letra por letra, ao que o Hub publica. */
export function emissorDe(tunel: string): Emissor {
  const u = new URL(tunel);
  if (u.protocol !== "https:" || !u.hostname.endsWith(".trycloudflare.com") || u.pathname !== "/" || u.port !== "") {
    throw new Error("endereço de túnel fora do formato esperado");
  }
  return { tunel: u.origin, emissor: `${u.origin}/auth/v1` };
}

/** Troca a única linha jwt_issuer do config.toml do Hub. Falha se não houver exatamente uma. */
export function comEmissor(configToml: string, emissor: string): string {
  const linhas = configToml.split("\n");
  const indices = linhas.map((l, i) => (/^jwt_issuer\s*=/.test(l.trim()) ? i : -1)).filter((i) => i >= 0);
  if (indices.length !== 1) throw new Error(`esperava uma linha jwt_issuer no config.toml do Hub, achei ${indices.length}`);
  linhas[indices[0]!] = `jwt_issuer = "${emissor}"`;
  return linhas.join("\n");
}

if (process.argv[1]?.endsWith("tunel.ts")) {
  const registro = process.argv[2];
  if (!registro) {
    console.error("Uso: npm run tunel -- <registro do cloudflared>");
    process.exit(2);
  }
  const achado = enderecoNoRegistro(readFileSync(registro, "utf8"));
  if (!achado) {
    console.error("O túnel ainda não informou o endereço.");
    process.exit(1);
  }
  const e = emissorDe(achado);
  mkdirSync(PASTA_SEGREDOS, { recursive: true });
  writeFileSync(join(PASTA_SEGREDOS, "emissor.json"), JSON.stringify(e, null, 2));
  const config = join(RAIZ, "hub", "supabase", "config.toml");
  writeFileSync(config, comEmissor(readFileSync(config, "utf8"), e.emissor));
  console.log(`Endereço temporário do Hub: ${e.tunel}`);
  console.log(`Emissor gravado no config.toml do Hub: ${e.emissor}`);
}
