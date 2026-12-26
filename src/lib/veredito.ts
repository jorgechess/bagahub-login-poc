// Do resultado dos casos ao resumo por pergunta. Regra central: nada vira "sim" por ausência.

export type EstadoCaso = "passou" | "falhou" | "parcial" | "nao_respondido" | "erro";
export type Veredito = "sim" | "nao" | "parcial" | "provisorio" | "nao_respondido";

export interface ResultadoCaso {
  id: string;
  pergunta: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  /** Núcleo: caso sem o qual a pergunta não tem resposta. Os demais são casos de segurança. */
  nucleo: boolean;
  titulo: string;
  estado: EstadoCaso;
  /** O caso rodou com a ligação semeada no banco, e não pelo provedor próprio. */
  semeado?: boolean;
  motivo?: string;
  evidencia?: unknown;
  segundos?: number;
}

export interface CasoPrevisto {
  id: string;
  pergunta: ResultadoCaso["pergunta"];
  nucleo: boolean;
  titulo: string;
}

/**
 * Junta o que rodou com o que estava previsto. Caso previsto que não aparece nos resultados
 * (pulado, esquecido, processo que morreu) entra como "nao_respondido".
 */
export function completar(previstos: CasoPrevisto[], resultados: ResultadoCaso[]): ResultadoCaso[] {
  const porId = new Map(resultados.map((r) => [r.id, r]));
  const saida: ResultadoCaso[] = previstos.map(
    (p) => porId.get(p.id) ?? { ...p, estado: "nao_respondido", motivo: "o caso não rodou" },
  );
  for (const r of resultados) if (!previstos.some((p) => p.id === r.id)) saida.push(r);
  return saida;
}

/**
 * Um veredito por pergunta.
 * - qualquer caso que falhou -> "nao"
 * - sem caso de núcleo, ou caso de núcleo sem resposta ou com erro -> "nao_respondido"
 * - algum caso parcial -> "parcial"
 * - caso de segurança sem resposta, ou núcleo rodado com ligação semeada -> "provisorio"
 * - senão -> "sim"
 */
export function vereditoDaPergunta(casos: ResultadoCaso[]): Veredito {
  if (casos.some((c) => c.estado === "falhou")) return "nao";
  const nucleo = casos.filter((c) => c.nucleo);
  if (nucleo.length === 0) return "nao_respondido";
  if (nucleo.some((c) => c.estado === "nao_respondido" || c.estado === "erro")) return "nao_respondido";
  if (casos.some((c) => c.estado === "parcial")) return "parcial";
  const seguranca = casos.filter((c) => !c.nucleo);
  if (seguranca.some((c) => c.estado !== "passou")) return "provisorio";
  if (casos.some((c) => c.semeado)) return "provisorio";
  return "sim";
}

/**
 * Uma pergunta "parcial" pode ser, além disso, provisória (caso de segurança que não rodou ou deu erro, ou
 * ligação semeada). As duas coisas aparecem juntas no resumo: o parcial não esconde o que faltou rodar.
 * Caso de segurança que rodou e saiu parcial não é "provisório": já respondeu, e a resposta é parcial.
 */
export function tambemProvisorio(casos: ResultadoCaso[]): boolean {
  if (vereditoDaPergunta(casos) !== "parcial") return false;
  return casos.some((c) => !c.nucleo && c.estado !== "passou" && c.estado !== "parcial") || casos.some((c) => c.semeado);
}

export function resumo(casos: ResultadoCaso[]): Record<string, Veredito> {
  const saida: Record<string, Veredito> = {};
  for (const p of [0, 1, 2, 3, 4, 5, 6] as const) {
    saida[`pergunta_${p}`] = vereditoDaPergunta(casos.filter((c) => c.pergunta === p));
  }
  return saida;
}

/**
 * Nas perguntas 3, 4 e 6 o núcleo só mostra que o caminho funciona; são os casos de segurança que mostram
 * que ele não deixa passar o que não deve. Sem nenhum deles aprovado, essas perguntas nunca saem "sim".
 */
export function aplicarProvisorio(r: Record<string, Veredito>, casos: ResultadoCaso[]): Record<string, Veredito> {
  const saida = { ...r };
  for (const p of [3, 4, 6]) {
    const temSeguranca = casos.some((c) => c.pergunta === p && !c.nucleo && c.estado === "passou");
    if (saida[`pergunta_${p}`] === "sim" && !temSeguranca) saida[`pergunta_${p}`] = "provisorio";
  }
  return saida;
}

/**
 * Teste 5: um resultado para cada combinação de tempos. Página e API no prazo: sim. Página no prazo e API
 * acima dele: parcial. Página acima do prazo: não.
 */
export function vereditoTempo(
  paginaSoConsultaS: number | null,
  apiSoConsultaS: number | null,
  apiSoApiS: number | null,
  prazoS = 300,
): "sim" | "parcial" | "nao" | "nao_respondido" {
  if (paginaSoConsultaS === null && apiSoConsultaS === null && apiSoApiS === null) return "nao_respondido";
  if (paginaSoConsultaS === null || paginaSoConsultaS > prazoS) return "nao";
  const piorApi = Math.max(apiSoConsultaS ?? Infinity, apiSoApiS ?? Infinity);
  return piorApi <= prazoS ? "sim" : "parcial";
}

/**
 * Código de saída do processo: zero só se nenhuma pergunta ficou em "nao" nem "nao_respondido", e nenhum caso, de núcleo ou
 * não, falhou, deu erro ou deixou de rodar. Parcial não derruba: já respondeu, e o resumo diz o que faltou.
 */
export function codigoDeSaida(r: Record<string, Veredito>, casos: ResultadoCaso[]): number {
  if (casos.some((c) => c.estado !== "passou" && c.estado !== "parcial")) return 1;
  return Object.values(r).some((v) => v === "nao" || v === "nao_respondido") ? 1 : 0;
}
