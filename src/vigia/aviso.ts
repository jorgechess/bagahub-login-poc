// O aviso ao time: junta o que está errado, monta a mensagem e manda. Sem nenhum pacote, só fetch: roda no Node, no
// Deno (tarefa agendada do Supabase) e na Vercel.
//
// O destino se troca por segredo do ambiente, sem mexer em código:
//   AVISO_TIPO=discord   AVISO_URL=<endereço do webhook do canal>
//   AVISO_TIPO=json      AVISO_URL=<endereço que recebe {quem, texto, itens}>
//   AVISO_TIPO=registro  só escreve no registro do servidor (para teste)
// Sem destino, nada conta como avisado: o problema continua pendente e o registro diz que falta configurar.
// O endereço do webhook É um segredo: quem o tem escreve no canal. Ele nunca aparece em mensagem nem em registro.
import { ehUuid } from "../lib/formatos.ts";
import type { Dados } from "../lib/supabase.ts";

export type Destino = { tipo: "discord" | "json"; url: string } | { tipo: "registro" } | null;
export type Ler = (nome: string) => string | undefined;
export type Buscar = (url: string, init?: RequestInit) => Promise<Response>;

export function destinoDoAmbiente(ler: Ler): Destino {
  const tipo = ler("AVISO_TIPO");
  const url = ler("AVISO_URL");
  if (tipo === "registro") return { tipo };
  return (tipo === "discord" || tipo === "json") && url ? { tipo, url } : null;
}

/** Um item do que o banco mandou dizer (função vigia_problemas). */
export interface Item {
  chave: string;
  texto: string;
  tipo: "problema" | "lembrete" | "normalizou" | null;
  situacao: "enviar" | "ja_avisado" | "outro_enviando";
  presente: boolean;
}

/** O que uma volta mediu e o que achou errado. O que não foi medido não pode "voltar ao normal". */
export class Medidas {
  readonly medidos = new Set<string>();
  readonly problemas: { chave: string; texto: string }[] = [];
  /** Consegui medir este grupo (ou esta chave inteira). Sem um `ha` junto, está tudo certo nele. */
  mediu(...grupos: string[]): void {
    for (const g of grupos) this.medidos.add(g);
  }
  ha(chave: string, texto: string): void {
    this.medidos.add(chave);
    this.problemas.push({ chave, texto });
  }
}

/**
 * Última barreira: os textos são fixos, escritos no código, e não levam dado de ninguém. Se um dia alguém colar numa frase
 * algo que não devia, isto tira e-mail, senha embaralhada, token, chave e endereço com senha antes de a mensagem sair.
 */
export function semSegredo(texto: string): string {
  return texto
    .replace(/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{10,}/g, "[removido]")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)?/g, "[removido]")
    .replace(/\bsb_[A-Za-z0-9_-]{4,}/g, "[removido]")
    .replace(/[a-z]+:\/\/[^\s/@]+@\S+/gi, "[removido]")
    .replace(/[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/g, "[removido]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[removido]");
}

const TITULO = { problema: "PROBLEMA", lembrete: "CONTINUA", normalizou: "VOLTOU AO NORMAL. O aviso era" } as const;
/** O Discord aceita 2000 caracteres por mensagem. */
const MAXIMO = 1900;

/** Uma mensagem só com tudo o que couber. O que não coube fica para a próxima volta. */
export function montar(quem: string, itens: Item[]): { texto: string; cabem: Item[] } {
  let texto = `[${quem}]`;
  const cabem: Item[] = [];
  for (const i of itens) {
    const linha = `\n${TITULO[i.tipo ?? "problema"]}: ${semSegredo(i.texto)}`;
    if (cabem.length > 0 && texto.length + linha.length > MAXIMO) break;
    texto += linha.slice(0, MAXIMO);
    cabem.push(i);
  }
  return { texto, cabem };
}

/** A chave de um problema pode trazer o número da pessoa ("grupo:alvo:<número>"). Serve ao banco; para fora, vai sem ele. */
const semPessoa = (chave: string) => chave.split(":").filter((x) => !ehUuid(x)).join(":");

const EM_CASA = new Set(["127.0.0.1", "localhost", "host.docker.internal"]);

/** Manda. Verdadeiro só se o destino confirmou. Nunca lança, e nunca escreve o endereço do destino. */
export async function mandar(destino: Destino, quem: string, texto: string, itens: Item[] = [], buscar: Buscar = fetch): Promise<boolean> {
  if (!destino) {
    console.error(`[${quem}] há um aviso para o time e nenhum destino configurado (AVISO_TIPO e AVISO_URL)`);
    return false;
  }
  if (destino.tipo === "registro") {
    console.log(texto);
    return true;
  }
  try {
    const url = new URL(destino.url);
    if (url.protocol !== "https:" && !EM_CASA.has(url.hostname)) {
      console.error(`[${quem}] o destino dos avisos não é https: nada foi mandado`);
      return false;
    }
    if (destino.tipo === "discord") url.searchParams.set("wait", "true"); // espera o Discord confirmar que gravou
    const corpo = destino.tipo === "discord" ? { content: texto, allowed_mentions: { parse: [] } } : { quem, texto, itens: itens.map((i) => ({ chave: semPessoa(i.chave), tipo: i.tipo, texto: semSegredo(i.texto) })) };
    const r = await buscar(url.toString(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(corpo), redirect: "error", signal: AbortSignal.timeout(6000) });
    if (!r.ok) console.error(`[${quem}] o destino dos avisos respondeu ${r.status}`);
    return r.ok;
  } catch {
    // A mensagem do erro pode trazer o endereço: não vai para o registro.
    console.error(`[${quem}] não consegui falar com o destino dos avisos`);
    return false;
  }
}

/** O fim de uma volta do vigia de dentro: conta ao banco o que mediu e manda o que ele disser que é novo. */
export async function relatar(banco: Dados, destino: Destino, quem: string, m: Medidas): Promise<{ mandados: number; faltam: number }> {
  const r = await banco.rpc<Item[]>("vigia_problemas", { p_dono: "dentro", p_medidos: [...m.medidos], p_problemas: m.problemas });
  if (!r.ok || !Array.isArray(r.corpo)) {
    console.error(`[${quem}] não consegui guardar o que está errado (${r.status})`);
    return { mandados: 0, faltam: m.problemas.length };
  }
  const itens = r.corpo.filter((i) => i.situacao === "enviar");
  if (itens.length === 0) return { mandados: 0, faltam: 0 };
  const { texto, cabem } = montar(quem, itens);
  const saiu = await mandar(destino, quem, texto, cabem);
  const ditos = saiu ? cabem : [];
  const naoDitos = itens.filter((i) => !ditos.includes(i));
  if (ditos.length > 0) await banco.rpc("vigia_avisou", { p_dono: "dentro", p_chaves: ditos.map((i) => i.chave), p_certo: true });
  if (naoDitos.length > 0) await banco.rpc("vigia_avisou", { p_dono: "dentro", p_chaves: naoDitos.map((i) => i.chave), p_certo: false });
  return { mandados: ditos.length, faltam: naoDitos.length };
}

/** "3 minutos", para as frases. */
export const minutos = (s: number) => (s < 120 ? "2 minutos" : s < 7200 ? `${Math.floor(s / 60)} minutos` : `${Math.floor(s / 3600)} horas`);

/** Quanto tempo sem sinal até um vigia contar como parado. */
export const SEM_SINAL_S = 120;
