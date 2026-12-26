// Tira de um texto o que não pode ir para um registro: chave, token, senha embaralhada e código de entrada.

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

export function limpar(texto: string, segredos: string[]): string {
  let saida = texto;
  for (const s of [...segredos].sort((a, b) => b.length - a.length)) saida = saida.split(s).join("[removido]");
  for (const p of PADROES) saida = saida.replace(p, "[removido]");
  saida = saida.replace(POR_NOME, (_tudo, antes: string, valor: string) => (valor.startsWith("[removido") ? `${antes}${valor}` : `${antes}[removido]`)); // já limpo: fica como está
  saida = saida.replace(AUTORIZACAO, "$1[removido]");
  return saida;
}

/** Um texto que veio de fora, pronto para uma linha de registro: limpo, curto, e sem quebra que imite outra linha. */
export const paraRegistro = (v: unknown) => limpar(typeof v === "string" ? v : (JSON.stringify(v) ?? ""), []).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").slice(0, 300);
