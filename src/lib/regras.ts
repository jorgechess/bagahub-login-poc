// Regras puras, sem rede: nick, endereço interno, destino do login, PKCE e hash da chave do sistema.
import { createHash, randomBytes } from "node:crypto";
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

/** Igual ao que o banco calcula: encode(sha256(convert_to(chave,'UTF8')),'hex'). */
export const hashDaChave = (chave: string) => createHash("sha256").update(chave, "utf8").digest("hex");

export const segredoAleatorio = (bytes = 32) => randomBytes(bytes).toString("base64url");
