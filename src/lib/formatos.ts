// Formatos conferidos em mais de um lugar. Sem nenhum pacote: o vigia agendado (Deno) também carrega este arquivo.

/** Identificador recebido de fora só entra num filtro ou numa função depois de passar aqui. */
export const ehUuid = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

const NESTE_COMPUTADOR = new Set(["localhost", "127.0.0.1", "[::1]"]);
/**
 * Endereço para onde se manda chave ou senha embaralhada: só https. A única exceção é este mesmo computador. Lança com o
 * NOME do endereço, sem repeti-lo.
 */
export function exigirHttps(nome: string, endereco: string | undefined): void {
  let u: URL | null = null;
  try {
    u = new URL(endereco ?? "");
  } catch {
    /* não é um endereço */
  }
  if (u && (u.protocol === "https:" || (u.protocol === "http:" && NESTE_COMPUTADOR.has(u.hostname)))) return;
  throw new Error(`${nome} precisa começar por https://`);
}

/** Senha já embaralhada em bcrypt. */
export const ehEmbaralhado = (v: unknown): v is string => typeof v === "string" && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(v);
