// "Não" e "não consegui responder" são coisas diferentes. O Supabase que está no limite de pedidos (429), com defeito (5xx) ou
// mudo não recusou ninguém: a página não pode dizer que a senha está errada, desconectar a pessoa nem contar um erro dela.
import type { Resposta } from "../lib/supabase.ts";

/** Quem lança isto não decidiu nada. O servidor das páginas responde "Não consegui agora", e a sessão fica como estava. */
export class NaoRespondeu extends Error {}

/** Passageira: tentar de novo pode dar certo. 0 = nem chegou resposta. */
export const passageira = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;

/** O pedido sem exceção: queda de rede e prazo vencido viram status 0. */
export const semLancar = <T>(pedido: Promise<Resposta<T>>): Promise<Resposta<T>> => pedido.catch(() => ({ ok: false, status: 0, corpo: null as T }));

/** A resposta, se houve uma. O que volta daqui com `ok: false` é recusa de verdade. */
export async function firme<T>(pedido: Promise<Resposta<T>>): Promise<Resposta<T>> {
  const r = await semLancar(pedido);
  if (!r.ok && passageira(r.status)) throw new NaoRespondeu(`o Supabase respondeu ${r.status || "nada"}`);
  return r;
}

export const TENTE_JA = "Não consegui agora.";
export const ESPERE = "Espere um minuto e tente de novo.";
/** Uma conta que não existe. Procurá-la faz o nick que não há seguir o mesmo caminho, e falhar do mesmo jeito, que o que há. */
export const NINGUEM = "00000000-0000-4000-8000-000000000000";
