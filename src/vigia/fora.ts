// O vigia de fora: roda na Vercel, uma vez por minuto, longe do Supabase. Só faz uma pergunta, "os vigias deram sinal?",
// e avisa o time. Cobre o que os de dentro não cobrem: os dois parados ao mesmo tempo, ou um banco inteiro fora do ar.
//
// Ele não tem memória entre uma execução e outra. O que já disse fica guardado nos próprios bancos que ele vigia, em todos
// os que responderem. Se nenhum responder, vale a memória do processo, que a Vercel costuma manter viva entre execuções
// próximas, mas não garante: nesse caso extremo o mesmo aviso pode se repetir.
// A Vercel também não garante que cada execução aconteça uma vez só: duas ao mesmo tempo não mandam duas mensagens.
import { Dados } from "../lib/supabase.ts";
import { Medidas, SEM_SINAL_S, mandar, minutos, montar, type Destino, type Item, type Ler } from "./aviso.ts";

export interface Vigiado {
  /** Como aparece no aviso. Ex.: "do Hub", "do sistema A". */
  nome: string;
  api: string;
  /** A chave pública do projeto. */
  anon: string;
  /** A chave só do vigia de fora (vigia_nova_chave). Não abre mais nada. */
  chave: string;
}

const QUEM = "vigia de fora";

/** O que este processo já disse quando nenhum banco respondia. */
export const novaLembranca = () => new Map<string, string>();

export function vigiadosDoAmbiente(ler: Ler): Vigiado[] {
  let v: unknown;
  try {
    v = JSON.parse(ler("VIGIADOS") ?? "");
  } catch {
    throw new Error("VIGIADOS não está configurado, ou não é uma lista JSON");
  }
  const certo = Array.isArray(v) && v.length > 0 && v.every((x) => x && ["nome", "api", "anon", "chave"].every((k) => typeof (x as Record<string, unknown>)[k] === "string" && (x as Record<string, string>)[k]));
  if (!certo) throw new Error("VIGIADOS precisa ser uma lista de {nome, api, anon, chave}");
  if (new Set((v as Vigiado[]).map((x) => x.nome)).size !== (v as Vigiado[]).length) throw new Error("VIGIADOS tem dois itens com o mesmo nome");
  return v as Vigiado[];
}

type Resposta = { sinal: { idade_s: number | null; dia_feito: boolean } } | { sinal: null; status: number };

export async function olharDeFora(vigiados: Vigiado[], destino: Destino, lembranca: Map<string, string>, pausaMs = 2000): Promise<{ parados: string[]; mandados: number; dia: "mandou" | "ja_feito" | "nao_saiu" | "sem_banco" }> {
  const bancos = vigiados.map((v) => ({ v, banco: new Dados(v.api, v.anon) }));

  /** Duas tentativas: um tropeço da rede não é um banco fora do ar. */
  async function perguntar(b: (typeof bancos)[number]): Promise<Resposta> {
    let status = 0;
    for (let i = 0; i < 2; i++) {
      if (i > 0) await new Promise((ok) => setTimeout(ok, pausaMs));
      try {
        const r = await b.banco.rpc<{ idade_s?: number | null; dia_feito?: boolean } | null>("vigia_sinal", { p_chave: b.v.chave }, 6000);
        if (r.ok && r.corpo && typeof r.corpo === "object" && "idade_s" in r.corpo) return { sinal: { idade_s: r.corpo.idade_s ?? null, dia_feito: r.corpo.dia_feito === true } };
        status = r.status;
        if (status >= 400 && status < 500) break; // ele respondeu, e recusou: tentar de novo dá o mesmo
      } catch {
        status = 0;
      }
    }
    return { sinal: null, status };
  }
  const respostas = await Promise.all(bancos.map(perguntar));

  const m = new Medidas();
  vigiados.forEach((v, i) => {
    const r = respostas[i]!;
    if (r.sinal === null) {
      m.ha(`banco:${v.nome}`, r.status >= 400 && r.status < 500 ? `O banco ${v.nome} recusou a pergunta do vigia de fora (${r.status}). A chave dele mudou? Até acertar, ninguém de fora olha esse vigia.` : `O banco ${v.nome} não responde ao vigia de fora. O vigia que mora nele também está parado.`);
      return;
    }
    m.mediu(`banco:${v.nome}`, `sinal:${v.nome}`);
    const idade = r.sinal.idade_s;
    if (idade === null || idade > SEM_SINAL_S) m.ha(`sinal:${v.nome}`, `O vigia ${v.nome} ${idade === null ? "nunca deu sinal" : `está há ${minutos(idade)} sem dar sinal`}.`);
  });
  const parados = m.problemas.map((p) => p.chave);
  const vivos = bancos.filter((_, i) => respostas[i]!.sinal !== null);
  const emTodos = (funcao: string, args: Record<string, unknown>) => Promise.all(vivos.map(({ v, banco }) => banco.rpc(funcao, { p_chave: v.chave, ...args }).catch(() => null)));

  // O que cada banco lembra sobre o que já foi dito.
  const memorias = (await emTodos("vigia_de_fora", { p_medidos: [...m.medidos], p_problemas: m.problemas })).filter((r) => r?.ok && Array.isArray(r.corpo)).map((r) => r!.corpo as Item[]);

  const novo = (chave: string, texto: string, tipo: Item["tipo"]): Item => ({ chave, texto, tipo, situacao: "enviar", presente: tipo !== "normalizou" });
  const mandarItens: Item[] = [];
  const soMarcar: string[] = [];
  if (memorias.length === 0) {
    for (const p of m.problemas) if (!lembranca.has(p.chave)) mandarItens.push(novo(p.chave, p.texto, "problema"));
  } else {
    const porChave = new Map<string, Item[]>();
    for (const i of memorias.flat()) porChave.set(i.chave, [...(porChave.get(i.chave) ?? []), i]);
    for (const [chave, itens] of porChave) {
      if (itens.some((i) => i.situacao === "outro_enviando")) continue; // outra execução está dizendo isto agora
      const normalizou = itens.find((i) => i.tipo === "normalizou");
      if (normalizou) mandarItens.push(normalizou);
      else if (!itens[0]!.presente) continue; // sumiu há menos de 1 minuto: espera
      else if (itens.every((i) => i.situacao === "enviar") && !lembranca.has(chave)) mandarItens.push(itens[0]!);
      // Um banco que acabou de voltar não sabe o que os outros já sabem.
      else if (itens.some((i) => i.situacao === "enviar")) soMarcar.push(chave);
    }
    // Dito quando nenhum banco respondia, e já resolvido.
    for (const [chave, texto] of lembranca) if (!parados.includes(chave) && !porChave.has(chave)) mandarItens.push(novo(chave, texto, "normalizou"));
  }

  let ditos: Item[] = [];
  if (mandarItens.length > 0) {
    const { texto, cabem } = montar(QUEM, mandarItens);
    if (await mandar(destino, QUEM, texto, cabem)) ditos = cabem;
  }
  const chavesDitas = ditos.map((i) => i.chave);
  const naoDitas = mandarItens.filter((i) => !ditos.includes(i)).map((i) => i.chave);
  if (memorias.length === 0) for (const i of ditos) lembranca.set(i.chave, i.texto);
  else {
    for (const c of [...lembranca.keys()]) if (chavesDitas.includes(c) || soMarcar.includes(c)) lembranca.delete(c);
    if (chavesDitas.length + soMarcar.length > 0) await emTodos("vigia_de_fora_avisou", { p_chaves: [...chavesDitas, ...soMarcar], p_certo: true });
    if (naoDitas.length > 0) await emTodos("vigia_de_fora_avisou", { p_chaves: naoDitas, p_certo: false });
  }

  return { parados, mandados: ditos.length, dia: await recadoDoDia() };

  /** Um recado por dia, com ou sem problema: o dia em que ele não vem é o sinal de que ESTE vigia parou. */
  async function recadoDoDia(): Promise<"mandou" | "ja_feito" | "nao_saiu" | "sem_banco"> {
    if (vivos.length === 0) return "sem_banco";
    const reservar = (b: (typeof bancos)[number], desfaz = false) => b.banco.rpc<boolean>("vigia_de_fora_dia", { p_chave: b.v.chave, p_desfaz: desfaz }).catch(() => null);
    const feitos = respostas.filter((r) => r.sinal !== null).map((r) => r.sinal!.dia_feito);
    if (feitos.some(Boolean)) {
      if (!feitos.every(Boolean)) await Promise.all(vivos.map((b) => reservar(b)));
      return "ja_feito";
    }
    // Quem reserva no primeiro banco manda. Duas execuções ao mesmo tempo: só uma consegue.
    if ((await reservar(vivos[0]!))?.corpo !== true) return "ja_feito";
    const texto = parados.length === 0 ? `[${QUEM}]\nTUDO CERTO: os ${vigiados.length} vigias deram sinal. Este recado sai uma vez por dia; no dia em que ele não vier, o vigia de fora parou.` : `[${QUEM}]\nRECADO DO DIA: o vigia de fora está funcionando, e há ${parados.length} ${parados.length === 1 ? "problema aberto" : "problemas abertos"} com os outros vigias.`;
    if (!(await mandar(destino, QUEM, texto))) {
      await reservar(vivos[0]!, true);
      return "nao_saiu";
    }
    await Promise.all(vivos.slice(1).map((b) => reservar(b)));
    return "mandou";
  }
}
