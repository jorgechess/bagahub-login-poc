// Regras puras, sem rede: nick, endereço interno, destino do login, PKCE e hash da chave do sistema.
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { DOMINIO_INTERNO } from "../config.ts";
import { senhaFacil } from "./senhas-comuns.ts";

/** Formato do nick: 3 a 30 letras, números, ponto, traço e sublinhado. */
export const FORMATO_NICK = /^[A-Za-z0-9_.-]{3,30}$/;

export const nickValido = (nick: string) => FORMATO_NICK.test(nick);

/** Endereço interno de um nick. Sempre em minúsculas. */
export function enderecoInterno(nick: string): string {
  if (!nickValido(nick)) throw new Error("nick fora do formato");
  return `${nick.toLowerCase()}@${DOMINIO_INTERNO}`;
}

export const ehEnderecoInterno = (email: string) => email.toLowerCase().endsWith(`@${DOMINIO_INTERNO}`);

/** Endereço que não existe, para o login de nick inválido não revelar quais nicks estão cadastrados. */
export const enderecoQueNaoExiste = () => `nao-existe-${randomBytes(8).toString("hex")}@${DOMINIO_INTERNO}`;

/** Escapa %, _ e \ antes de um ilike. */
export const escaparIlike = (valor: string) => valor.replace(/[%_\\]/g, "\\$&");

/**
 * Destino depois do login: só caminho interno. Qualquer coisa com esquema, "//", barra invertida
 * ou caractere de controle volta para "/". O resultado é conferido depois de montado: "/.//fora" e "/%2e//fora" só viram
 * "//fora", que o navegador lê como outro site, quando os pontos são resolvidos.
 */
export function destinoSeguro(next: string | null | undefined): string {
  if (!next) return "/";
  if (!next.startsWith("/")) return "/";
  if (next.startsWith("//") || next.includes("\\")) return "/";
  if (/[\u0000-\u001f]/.test(next)) return "/";
  try {
    const u = new URL(next, "http://interno.invalid");
    if (u.origin !== "http://interno.invalid") return "/";
    const destino = u.pathname + u.search;
    return destino.startsWith("//") ? "/" : destino;
  } catch {
    return "/";
  }
}

export interface Pkce {
  verificador: string;
  desafio: string;
}

export function novoPkce(): Pkce {
  const verificador = randomBytes(48).toString("base64url");
  const desafio = createHash("sha256").update(verificador).digest("base64url");
  return { verificador, desafio };
}

function doToken(token: string, campo: string): string | null {
  try {
    const v = (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>)[campo];
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}
/** O número da sessão escrito num token que o Auth acabou de nos dar. Só lê, não confere assinatura. Null se não há. */
export const numeroDaSessao = (token: string) => doToken(token, "session_id");
/** Se esta sessão passou pela segunda etapa ("aal2"). Só para escolher a tela: quem decide é o banco. */
export const nivelDaSessao = (token: string) => doToken(token, "aal");
/** De quem é o token. Só lê: use depois de o Auth ou a API de dados ter aceitado este mesmo token. */
export const donoDoToken = (token: string) => doToken(token, "sub");

export { ehEmbaralhado, ehUuid } from "./formatos.ts";
import { ehEmbaralhado } from "./formatos.ts";

/** Menos que isto é fácil demais de adivinhar por quem tiver o embaralhado. */
export const SENHA_MINIMO = 8;
/** O bcrypt ignora em silêncio o que passa de 72 bytes: duas senhas diferentes valeriam como a mesma. */
export const SENHA_MAXIMO_BYTES = 72;

/** Por que esta senha não serve, ou null. Vale onde quer que uma senha seja escolhida, pela pessoa ou pelo time. */
export function problemaDaSenha(senha: string, nick = ""): string | null {
  if ([...senha].length < SENHA_MINIMO) return `A senha precisa de pelo menos ${SENHA_MINIMO} caracteres.`;
  if (Buffer.byteLength(senha, "utf8") > SENHA_MAXIMO_BYTES) return "A senha é longa demais.";
  if (senha.includes("\0")) return "A senha tem um caractere que não serve.";
  if (senhaFacil(senha, nick)) return "Essa senha é fácil de adivinhar: é uma palavra comum, uma sequência, só números ou o seu nick. Junte três ou quatro palavras que não tenham nada a ver uma com a outra.";
  return null;
}

/** O começo de um embaralhado em bcrypt: versão, custo e tempero. Sozinho, não diz nada da senha. */
const TEMPERO = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{22}$/;
export const temperoDe = (embaralhada: string) => embaralhada.slice(0, 29);
/** Embaralha com o tempero de outra senha: dá o mesmo valor só se a senha for a mesma. Custo alto demais é recusado. */
export async function embaralharCom(senha: string, tempero: unknown): Promise<string | null> {
  const custo = typeof tempero === "string" ? Number(TEMPERO.exec(tempero)?.[1] ?? 99) : 99;
  return custo <= 12 ? bcrypt.hash(senha, tempero as string) : null;
}

/** Custo 10, o mesmo do Auth: com outro, ele refaz a conta a cada login. */
export const embaralhar = (senha: string) => bcrypt.hash(senha, 10);
export async function senhaConfere(senha: string, embaralhada: string | null | undefined): Promise<boolean> {
  return ehEmbaralhado(embaralhada) && bcrypt.compare(senha, embaralhada);
}

/** Igual ao que o banco calcula: encode(sha256(convert_to(chave,'UTF8')),'hex'). */
export const hashDaChave = (chave: string) => createHash("sha256").update(chave, "utf8").digest("hex");

export const segredoAleatorio = (bytes = 32) => randomBytes(bytes).toString("base64url");
