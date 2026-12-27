// Varre os arquivos que vão para o repositório atrás de segredo, chave e termo proibido.
// Sai com erro se achar. Só olha o que o git versionaria: ignora o que está no .gitignore.
//
// Termos proibidos: nomes que não podem aparecer em arquivo público ficam numa lista LOCAL,
// ".termos-proibidos.txt", fora do git (um termo por linha). Sem a lista, a busca avisa e confere só os
// padrões de segredo.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { RAIZ } from "../config.ts";

const IGNORAR = new Set(["node_modules", ".segredos", "resultados", ".git", "docs", "package-lock.json", ".termos-proibidos.txt", ".projetos-proibidos.txt"]);
// Arquivos gerados a cada execução, fora do git: não entram na varredura.
const GERADOS = new Set(["signing_keys.json", ".env"]);
/** O nome do pacote e do repositório é o único lugar em que o nome do projeto pode aparecer. */
const NOME_DO_PACOTE = /bagahub-login-poc/gi;
export const ARQUIVO_DE_TERMOS = join(RAIZ, ".termos-proibidos.txt");

const PADROES: { nome: string; re: RegExp }[] = [
  { nome: "token JWT", re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/ },
  { nome: "chave do Supabase", re: /\bsb_(secret|publishable)_[A-Za-z0-9_-]{8,}/ },
  { nome: "chave privada", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { nome: "segredo de plataforma", re: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { nome: "endereço de projeto no ar", re: /[a-z0-9]{20}\.supabase\.co/ },
  { nome: "senha embaralhada", re: /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/ },
  { nome: "endereço do Postgres com senha", re: /postgres(ql)?:\/\/[^\s:@/]+:[^\s@/]+@/ },
  { nome: "e-mail fora dos domínios de teste", re: /[A-Za-z0-9._%+-]+@(?!(?:[a-z0-9.-]+\.)?(?:test|invalid)\b)[A-Za-z0-9-]+\.[A-Za-z]{2,}/ },
  { nome: "caminho de pasta pessoal", re: /[A-Za-z]:[\\/]Users[\\/]|\/home\/[a-z]|\/Users\/[A-Za-z]/ },
];

/** Lê a lista local de termos. Linhas vazias e começadas por "#" não contam. */
export function lerTermos(texto: string): string[] {
  return texto
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** Nomes dos padrões de segredo que aparecem num texto. */
export function achadosNoTexto(texto: string): string[] {
  return PADROES.filter((p) => texto.split(/\r?\n/).some((linha) => p.re.test(linha))).map((p) => p.nome);
}

/**
 * Termos proibidos que aparecem numa linha, sem diferenciar maiúsculas. Duas exceções, e só elas: o nome
 * do pacote, e a linha que é exatamente o cabeçalho da seção de estatísticas do config.toml da CLI do
 * Supabase (nome que a ferramenta exige e que pode coincidir com um termo da lista). O nome é montado em
 * pedaços para este arquivo não disparar a própria busca.
 */
const SECAO_DA_CLI = new RegExp(`^\\[${["ana", "lytics"].join("")}\\]\\s*$`);
export function termosNaLinha(linha: string, termos: string[]): string[] {
  if (SECAO_DA_CLI.test(linha)) return [];
  const limpa = linha.replace(NOME_DO_PACOTE, "").toLowerCase();
  return termos.filter((t) => limpa.includes(t.toLowerCase()));
}

function arquivos(pasta: string): string[] {
  return readdirSync(pasta).flatMap((nome) => {
    if (IGNORAR.has(nome) || GERADOS.has(nome)) return [];
    const caminho = join(pasta, nome);
    return statSync(caminho).isDirectory() ? arquivos(caminho) : [caminho];
  });
}

if (process.argv[1]?.endsWith("busca-segredos.ts")) {
  const temLista = existsSync(ARQUIVO_DE_TERMOS);
  const termos = temLista ? lerTermos(readFileSync(ARQUIVO_DE_TERMOS, "utf8")) : [];
  const achados: string[] = [];
  const lista = arquivos(RAIZ);
  for (const caminho of lista) {
    const linhas = readFileSync(caminho, "utf8").split(/\r?\n/);
    linhas.forEach((linha, i) => {
      for (const p of PADROES) if (p.re.test(linha)) achados.push(`${relative(RAIZ, caminho)}:${i + 1} · ${p.nome}`);
      // O termo achado não é impresso: o registro desta busca pode ser público.
      const n = termosNaLinha(linha, termos).length;
      if (n > 0) achados.push(`${relative(RAIZ, caminho)}:${i + 1} · ${n} termo(s) proibido(s)`);
    });
  }
  console.log(`Arquivos varridos: ${lista.length}. Padrões de segredo: ${PADROES.length}. Termos proibidos: ${termos.length}.`);
  if (!temLista) console.log("AVISO: não achei .termos-proibidos.txt. Só os padrões de segredo foram conferidos; os termos proibidos NÃO.");
  if (achados.length === 0) console.log("Nada encontrado.");
  else {
    console.log(`Encontrado em ${achados.length} linha(s):`);
    for (const a of achados) console.log(`  ${a}`);
    process.exit(1);
  }
}
