// O freio por endereço de quem visita. Na Vercel todo pedido ao Auth sai dos endereços dela, e o limite dele (por endereço)
// passa a ser do grupo inteiro: sem isto, uma pessoa insistindo impediria todas de entrar.
//
// Os números. O Auth aceita 30 de uma vez e repõe 30 por minuto (logins e trocas de código juntos); nos códigos do celular,
// repõe 15. Aqui cabem 20 por endereço, e volta 1 a cada 20 segundos, 3 por minuto. Quem insiste gasta no máximo um décimo do
// que o Auth repõe para os logins e um quinto nos códigos; do lote inicial ficam 10. Vinte pessoas na mesma internet entram no
// mesmo minuto, ou dez errando uma vez cada.
//
// Conta por endereço, e nunca por nick: contar por nick deixaria qualquer um trancar um jogador de quem só sabe o nome.
import { createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import type { Dados } from "../lib/supabase.ts";

export const CABEM = 20;
export const VOLTA_S = 20;
export const MUITAS = "Muitas tentativas. Espere um minuto e tente de novo.";

/** Baldes separados: os logins (o que gasta o limite de logins do Auth), os códigos do celular e as visitas que criam linha. */
export type Balde = "entrar" | "codigo" | "visita";
/** De onde sai o endereço de quem visita. Só existe onde alguém o garante; sem isto, não há freio. */
export type Visitante = (req: IncomingMessage) => string;

/**
 * Na Vercel, e só nela: ela o escreve com o endereço de quem se conectou (https://vercel.com/docs/headers/request-headers).
 * Que descarta o mesmo cabeçalho vindo de fora, a medida 3b do ensaio confirma. Os outros nomes do mesmo dado (x-forwarded-for, x-real-ip) um
 * intermediário pode trocar. Fora da Vercel qualquer pessoa o escreve: por isso só src/vercel/ambiente.ts liga isto.
 */
export const visitanteDaVercel: Visitante = (req) => String(req.headers["x-vercel-forwarded-for"] ?? "");

export const SEM_ENDERECO = "sem endereço";
/** Cada cópia diz isto no máximo uma vez por minuto: quem insiste não enche o registro. */
const DE_QUANTO_EM_QUANTO_MS = 60_000;

/**
 * A rede de um endereço. IPv4: o endereço. IPv6: os primeiros 56 bits, o que um provedor costuma dar a uma casa; dentro disso
 * a pessoa troca de endereço à vontade. O que não é um endereço só vai todo para o mesmo balde: não escapa do freio.
 */
export function redeDe(endereco: string): string {
  const e = endereco.trim().toLowerCase();
  const v4 = e.replace(/^::ffff:(?=\d+\.)/, "");
  if (isIP(v4) === 4) return v4;
  if (isIP(e) !== 6 || e.includes("%")) return SEM_ENDERECO;
  const [inicio, fim] = new URL(`http://[${e}]/`).hostname.slice(1, -1).split("::"); // a forma padrão, que é uma só
  const partes = inicio ? inicio.split(":") : [];
  const resto = fim ? fim.split(":") : [];
  const grupos = [...partes, ...Array<string>(8 - partes.length - resto.length).fill("0"), ...resto].map((g) => g.padStart(4, "0"));
  return `${grupos.slice(0, 3).join(":")}:${grupos[3]!.slice(0, 2)}/56`;
}

/** Os mesmos baldes, na memória desta cópia. Só enquanto o banco não souber contar. */
const MAXIMO_NA_MEMORIA = 5000;
function baldesNaMemoria(): (id: string) => boolean {
  const cheioEm = new Map<string, number>();
  return (id) => {
    const agora = Date.now();
    const novo = Math.max(cheioEm.get(id) ?? 0, agora) + VOLTA_S * 1000;
    if (novo > agora + CABEM * VOLTA_S * 1000) return false;
    if (cheioEm.size >= MAXIMO_NA_MEMORIA) for (const [outro, quando] of cheioEm) if (quando <= agora || cheioEm.size >= MAXIMO_NA_MEMORIA) cheioEm.delete(outro);
    cheioEm.set(id, novo);
    return true;
  };
}

/**
 * Pode seguir? Pergunta-se ANTES de chamar o Auth e de criar uma linha. Banco sem resposta não é porta aberta nem porta
 * trancada: cada cópia conta sozinha, com os mesmos números, até ele voltar.
 */
export function criarFreio(banco: Dados, chave: Buffer | undefined, visitante: Visitante | undefined): (req: IncomingMessage, balde: Balde) => Promise<boolean> {
  if (!visitante) return async () => true;
  // Uma chave só para isto, tirada da que cifra as sessões: não é preciso outro segredo no ambiente.
  const doFreio = createHmac("sha256", chave ?? randomBytes(32)).update("freio por endereço").digest();
  const naMemoria = baldesNaMemoria();
  let avisouEm = -Infinity;
  return async (req, balde) => {
    const rede = redeDe(visitante(req));
    if (rede === SEM_ENDERECO && Date.now() - avisouEm >= DE_QUANTO_EM_QUANTO_MS) {
      avisouEm = Date.now();
      console.error("[freio] pedido sem endereço legível"); // nunca o que veio: pode ser o endereço de alguém
    }
    const id = createHmac("sha256", doFreio).update(`${balde}|${rede}`).digest("hex");
    const r = await banco.rpc<boolean>("freio_passar", { p_id: id, p_cabem: CABEM, p_volta_s: VOLTA_S }, 2000).catch(() => null);
    if (r?.ok && typeof r.corpo === "boolean") return r.corpo;
    console.error(`[freio] o banco não contou (${r?.status ?? "sem resposta"}); esta cópia conta sozinha`);
    return naMemoria(id);
  };
}

/**
 * A pessoa está abrindo a página, e não uma imagem ou um quadro dentro da página de outro site? Sem isto, um site qualquer
 * gastaria o balde de quem o visita. Navegador antigo não manda o cabeçalho, e passa.
 */
export const abriuAPagina = (req: IncomingMessage) => (req.headers["sec-fetch-dest"] ?? "document") === "document";
