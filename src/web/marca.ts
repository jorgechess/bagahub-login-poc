// A marca que as páginas mostram e os arquivos que elas usam (estilo, letras, logo), servidos por aqui mesmo.
// No repositório só há uma marca de exemplo. A de verdade é uma pasta fora dele, com um marca.json igual ao de exemplo,
// o logo e o ícone; quem sobe o servidor diz onde ela está em PASTA_DA_MARCA. Na Vercel não há essa pasta: a marca inteira vem
// na variável MARCA, que "npm run marca -- <pasta>" monta.
import { readFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Marca {
  /** O nome do Hub, como a pessoa o lê. */
  nome: string;
  /** O time dono do Hub. "Fale com a equipe do <time>." */
  time: string;
  /** O que vem escrito ao lado do logo. */
  letreiro: string;
  /** O endereço de onde se abrem os sistemas. Nulo: o início é a conta da pessoa. */
  portal: string | null;
  logo: { arquivo: string; largura: number; altura: number };
  icone: string;
}
export interface Recurso {
  tipo: string;
  corpo: Buffer;
}

const PASTA = join(dirname(fileURLToPath(import.meta.url)), "recursos");
const TIPOS: Record<string, string> = { ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".woff": "font/woff", ".svg": "image/svg+xml", ".png": "image/png" };

type MarcaPronta = { marca: Marca; recursos: Map<string, Recurso> };
/** Lê e confere uma marca. Falta ou erro nela para o servidor na subida, e não na frente da pessoa. */
export const lerMarca = (pasta: string): MarcaPronta => conferirMarca(JSON.parse(readFileSync(join(pasta, "marca.json"), "utf8")) as Marca, (nome) => readFileSync(join(pasta, nome)));

/** A marca numa linha só, para uma variável de ambiente: o marca.json, mais o logo e o ícone em base64. */
export function marcaParaAmbiente(pasta: string): string {
  const { marca: m } = lerMarca(pasta);
  return JSON.stringify({ ...m, arquivos: Object.fromEntries([m.logo.arquivo, m.icone].map((nome) => [nome, readFileSync(join(pasta, nome)).toString("base64")])) });
}
export function marcaDoAmbiente(texto: string): MarcaPronta {
  let v: Marca & { arquivos?: Record<string, unknown> };
  try {
    v = JSON.parse(texto) as typeof v;
  } catch {
    throw new Error("MARCA não é o texto que \"npm run marca\" monta");
  }
  const { arquivos, ...m } = v;
  return conferirMarca(m, (nome) => {
    const b = arquivos?.[nome];
    if (typeof b !== "string" || !b) throw new Error(`MARCA: falta o arquivo "${nome}"`);
    return Buffer.from(b, "base64");
  });
}

function conferirMarca(m: Marca, arquivo: (nome: string) => Buffer): MarcaPronta {
  for (const k of ["nome", "time", "letreiro", "icone"] as const) if (typeof m[k] !== "string" || !m[k]) throw new Error(`marca.json: falta "${k}"`);
  if (typeof m.logo?.arquivo !== "string" || !(m.logo.largura > 0) || !(m.logo.altura > 0)) throw new Error('marca.json: "logo" precisa de arquivo, largura e altura');
  if (m.portal !== null && !/^https:\/\//.test(String(m.portal))) throw new Error('marca.json: "portal" é um endereço https, ou null');
  const recursos = new Map<string, Recurso>();
  const por = (ler: (nome: string) => Buffer, nome: string) => {
    const tipo = TIPOS[extname(nome)];
    if (!tipo || basename(nome) !== nome) throw new Error(`arquivo que as páginas não servem: ${nome}`);
    recursos.set(`/recursos/${nome}`, { tipo, corpo: ler(nome) });
  };
  for (const nome of ["estilo.css", "tela.js", "anton.woff", "figtree.woff", "marcado.svg"]) por((n) => readFileSync(join(PASTA, n)), nome);
  for (const nome of [m.logo.arquivo, m.icone]) {
    if (recursos.has(`/recursos/${nome}`)) throw new Error(`marca.json: "${nome}" já é o nome de um arquivo das páginas`);
    por(arquivo, nome);
  }
  return { marca: m, recursos };
}

/**
 * Fora do teste, quem sobe o servidor tem de dizer qual é a marca: sem isto, a de exemplo iria ao ar sem ninguém perceber.
 * Quem quiser mesmo a de exemplo aponta para a pasta dela.
 */
export function exigirMarca(modoTeste: boolean, pasta = process.env.PASTA_DA_MARCA || process.env.MARCA): void {
  if (!modoTeste && !pasta) throw new Error("Falta PASTA_DA_MARCA: a pasta com o marca.json, o logo e o ícone deste Hub. Sem ela, as páginas sairiam com a marca de exemplo. O modelo está em src/web/recursos/marca-exemplo.");
}

const doAmbiente = process.env.MARCA;
/** MARCA=exemplo: a de exemplo, dita de propósito (o ensaio, só com gente inventada). */
export const { marca, recursos } = doAmbiente && doAmbiente !== "exemplo" ? marcaDoAmbiente(doAmbiente) : lerMarca((!doAmbiente && process.env.PASTA_DA_MARCA) || join(PASTA, "marca-exemplo"));
