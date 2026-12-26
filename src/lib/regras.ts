// Regras puras, sem rede: nick, endereço interno, destino do login, PKCE e hash da chave do sistema.
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { DOMINIO_INTERNO } from "../config.ts";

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
 * ou caractere de controle volta para "/".
 */
export function destinoSeguro(next: string | null | undefined): string {
  if (!next) return "/";
  if (!next.startsWith("/")) return "/";
  if (next.startsWith("//") || next.includes("\\")) return "/";
  if (/[\u0000-\u001f]/.test(next)) return "/";
  try {
    const u = new URL(next, "http://interno.invalid");
    if (u.origin !== "http://interno.invalid") return "/";
    return u.pathname + u.search;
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

/** O número da sessão escrito num token que o Auth acabou de nos dar. Só lê, não confere assinatura. Null se não há. */
export function numeroDaSessao(token: string): string | null {
  try {
    const dados = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { session_id?: unknown };
    return typeof dados.session_id === "string" ? dados.session_id : null;
  } catch {
    return null;
  }
}

/** Identificador recebido de fora só entra num filtro ou numa função depois de passar aqui. */
export const ehUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Menos que isto é fácil demais de adivinhar por quem tiver o embaralhado. */
export const SENHA_MINIMO = 8;
/** O bcrypt ignora em silêncio o que passa de 72 bytes: duas senhas diferentes valeriam como a mesma. */
export const SENHA_MAXIMO_BYTES = 72;

/** Por que esta senha não serve, ou null. */
export function problemaDaSenha(senha: string): string | null {
  if ([...senha].length < SENHA_MINIMO) return `A senha precisa de pelo menos ${SENHA_MINIMO} caracteres.`;
  if (Buffer.byteLength(senha, "utf8") > SENHA_MAXIMO_BYTES) return "A senha é longa demais.";
  if (senha.includes("\0")) return "A senha tem um caractere que não serve.";
  return null;
}

/** Custo 10, o mesmo do Auth: com outro, ele refaz a conta a cada login. */
export const embaralhar = (senha: string) => bcrypt.hash(senha, 10);
export const ehEmbaralhado = (v: unknown): v is string => typeof v === "string" && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(v);
export async function senhaConfere(senha: string, embaralhada: string | null | undefined): Promise<boolean> {
  return ehEmbaralhado(embaralhada) && bcrypt.compare(senha, embaralhada);
}

/** Igual ao que o banco calcula: encode(sha256(convert_to(chave,'UTF8')),'hex'). */
export const hashDaChave = (chave: string) => createHash("sha256").update(chave, "utf8").digest("hex");

export const segredoAleatorio = (bytes = 32) => randomBytes(bytes).toString("base64url");
