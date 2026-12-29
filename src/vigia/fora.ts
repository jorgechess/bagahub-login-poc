// O vigia de fora: roda na Vercel, uma vez por minuto, longe do Supabase. Só faz uma pergunta, "os vigias deram sinal?",
// e avisa o time. Cobre o que os de dentro não cobrem: os dois parados ao mesmo tempo, ou um banco inteiro fora do ar.
//
// O PRAZO é de 3 minutos desde o último sinal. A Vercel chama em qualquer ponto do minuto marcado: entre duas chamadas
// podem passar quase 120 segundos. Olhar uma vez só não basta: quem visse 119 segundos sem sinal iria embora calado, e a
// chamada seguinte só viria perto dos 238. Por isso, sinal velho mas ainda não vencido (de 40 a 120 s) não encerra a
// execução: ela fica olhando de 10 em 10 segundos até ele se renovar ou vencer. Sinal de até 40 s pode esperar a próxima
// chamada (40 + 120 < 180). Um vigia que trabalha de 30 em 30 segundos quase nunca passa dos 40, e quando passa se renova
// durante a espera: não há alarme falso.
//
// Ele não tem memória entre uma execução e outra. O que já disse fica guardado nos próprios bancos que ele vigia, em todos
// os que responderem. Se nenhum responder, vale a memória do processo, que a Vercel costuma manter viva entre execuções
// próximas, mas não garante: nesse caso extremo o mesmo aviso pode se repetir.
// Duas execuções ao mesmo tempo são esperadas (a que ficou olhando cruza com a seguinte, e a Vercel pode chamar em dobro).
// Quem reserva um aviso no PRIMEIRO banco da lista que respondeu é quem manda; a outra se cala.
import { exigirHttps } from "../lib/formatos.ts";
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
  /** Onde moram as peças do Hub naquele banco, se não for em public. No pacote de padrao/, "hub_login". */
  esquema?: string;
}

const QUEM = "vigia de fora";
/** Sinal até esta idade pode esperar a próxima chamada, que vem em menos de 120 segundos. */
const SINAL_NOVO_S = 40;
const OLHAR_DE_NOVO_S = 10;
/** Um banco cuja última conversa com o vigia de fora é mais velha que a de outro por mais que isto ficou de fora um tempo. */
const LEMBRANCA_VELHA_S = 30;
/** Vezes que olha de novo: de 40 a 120 segundos são 8 passos, e um de folga. */
const OLHADAS = 9;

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
  for (const x of v as Vigiado[]) exigirHttps(`VIGIADOS: o endereço ${x.nome}`, x.api);
  return v as Vigiado[];
}

type Resposta = { sinal: { idade_s: number | null; dia_feito: boolean } } | { sinal: null; status: number };
/** `anterior_s`: há quantos segundos este vigia tinha falado com o banco que respondeu (nulo = nunca). */
type ItemDoBanco = Item & { anterior_s: number | null; banco: number };
type Dia = "mandou" | "ja_feito" | "nao_saiu" | "sem_banco";

/** `esperar`: os testes trocam a espera de verdade pelo relógio deles. */
export async function olharDeFora(
  vigiados: Vigiado[],
  destino: Destino,
  lembranca: Map<string, string>,
  esperar: (s: number) => Promise<unknown> = (s) => new Promise((ok) => setTimeout(ok, s * 1000)),
): Promise<{ parados: string[]; mandados: number; dia: Dia }> {
  const bancos = vigiados.map((v) => ({ v, banco: new Dados(v.api, v.anon, undefined, v.esquema) }));
  type Banco = (typeof bancos)[number];

  /** Duas tentativas: um tropeço da rede não é um banco fora do ar. */
  async function perguntar(b: Banco): Promise<Resposta> {
    let status = 0;
    for (let i = 0; i < 2; i++) {
      if (i > 0) await esperar(2);
      try {
        const r = await b.banco.rpc<{ idade_s?: number | null; dia_feito?: boolean } | null>("vigia_sinal", { p_chave: b.v.chave }, 5000);
        if (r.ok && r.corpo && typeof r.corpo === "object" && "idade_s" in r.corpo) return { sinal: { idade_s: r.corpo.idade_s ?? null, dia_feito: r.corpo.dia_feito === true } };
        status = r.status;
        if (status >= 400 && status < 500) break; // ele respondeu, e recusou: tentar de novo dá o mesmo
      } catch {
        status = 0;
      }
    }
    return { sinal: null, status };
  }
  /** Ainda não venceu, mas pode vencer antes de a próxima chamada chegar a tempo. */
  const naDuvida = (r: Resposta) => r.sinal !== null && r.sinal.idade_s !== null && r.sinal.idade_s > SINAL_NOVO_S && r.sinal.idade_s <= SEM_SINAL_S;

  let respostas = await Promise.all(bancos.map(perguntar));
  // O que já se sabe sai agora; a dúvida sobre um não atrasa o aviso sobre outro.
  let r = await contar(respostas);
  let mandados = r.mandados;
  for (let i = 0; i < OLHADAS && respostas.some(naDuvida); i++) {
    await esperar(OLHAR_DE_NOVO_S);
    const antes = respostas;
    // A todos, e não só a quem estava na dúvida: em 90 segundos o que se sabia dos outros também mudou.
    respostas = await Promise.all(bancos.map(perguntar));
    if (respostas.some((x, k) => (naDuvida(antes[k]!) && !naDuvida(x)) || (x.sinal === null) !== (antes[k]!.sinal === null))) {
      r = await contar(respostas);
      mandados += r.mandados;
    }
  }
  return { parados: r.parados, mandados, dia: await recadoDoDia(r.parados) };

  /** Diz ao time o que estas respostas mostram e ele ainda não sabe. */
  async function contar(respostas: Resposta[]): Promise<{ parados: string[]; mandados: number }> {
    const m = new Medidas();
    vigiados.forEach((v, i) => {
      const r = respostas[i]!;
      if (r.sinal === null) {
        m.ha(`banco:${v.nome}`, r.status >= 400 && r.status < 500 ? `O banco ${v.nome} recusou a pergunta do vigia de fora (${r.status}). A chave dele mudou? Até acertar, ninguém de fora olha esse vigia.` : `O banco ${v.nome} não responde ao vigia de fora. O vigia que mora nele também está parado.`);
        return;
      }
      m.mediu(`banco:${v.nome}`);
      // Na dúvida, não diz nem que parou nem que voltou.
      if (naDuvida(r)) return;
      m.mediu(`sinal:${v.nome}`);
      const idade = r.sinal.idade_s;
      if (idade === null || idade > SEM_SINAL_S) m.ha(`sinal:${v.nome}`, `O vigia ${v.nome} ${idade === null ? "nunca deu sinal" : `está há ${minutos(idade)} sem dar sinal`}.`);
    });
    const parados = m.problemas.map((p) => p.chave);
    const vivos = bancos.filter((_, i) => respostas[i]!.sinal !== null);
    const em = ({ v, banco }: Banco, funcao: string, args: Record<string, unknown>) => banco.rpc(funcao, { p_chave: v.chave, ...args }).catch(() => null);
    const emTodos = (funcao: string, args: Record<string, unknown>) => Promise.all(vivos.map((b) => em(b, funcao, args)));

    // O que cada banco lembra sobre o que já foi dito, na ordem da lista.
    const memorias = (await emTodos("vigia_de_fora", { p_medidos: [...m.medidos], p_problemas: m.problemas })).flatMap((x, banco) => (x?.ok && Array.isArray(x.corpo) ? [(x.corpo as Omit<ItemDoBanco, "banco">[]).map((i) => ({ ...i, banco }))] : []));

    const novo = (chave: string, texto: string, tipo: Item["tipo"]): Item => ({ chave, texto, tipo, situacao: "enviar", presente: tipo !== "normalizou" });
    const mandarItens: Item[] = [];
    /** O time já sabe, e só falta estes bancos saberem. */
    const soMarcar = new Map<number, string[]>();
    const marcar = (i: ItemDoBanco) => soMarcar.set(i.banco, [...(soMarcar.get(i.banco) ?? []), i.chave]);
    const lembrados: string[] = [];
    if (memorias.length === 0) {
      for (const p of m.problemas) if (!lembranca.has(p.chave)) mandarItens.push(novo(p.chave, p.texto, "problema"));
    } else {
      const porChave = new Map<string, ItemDoBanco[]>();
      for (const i of memorias.flat()) porChave.set(i.chave, [...(porChave.get(i.chave) ?? []), i]);
      for (const [chave, itens] of porChave) {
        const semSaber = itens.filter((i) => i.tipo === "problema");
        let sabem = itens.filter((i) => i.tipo !== "problema");
        if (semSaber.length > 0 && sabem.length > 0) {
          // Um diz que é novo, outro que o time já sabe. Quem acompanhou por último é que está certo: se foi o que diz
          // "novo", o problema acabou e voltou, e o outro ficou fora do ar no meio e guarda a lembrança da vez passada.
          const idade = (i: ItemDoBanco) => i.anterior_s ?? Infinity;
          const maisNovo = Math.min(...semSaber.map(idade));
          const velhos = sabem.filter((i) => i.presente && idade(i) - maisNovo > LEMBRANCA_VELHA_S);
          // Esquece ANTES de mandar: se a mensagem não sair, na próxima execução os dois dizem que é novo.
          for (const i of velhos) await em(vivos[i.banco]!, "vigia_de_fora_esquecer", { p_chaves: [chave] });
          sabem = sabem.filter((i) => !velhos.includes(i));
        }
        if (semSaber.length > 0 && sabem.length === 0 && lembranca.has(chave)) {
          semSaber.forEach(marcar);
          lembrados.push(chave);
          continue;
        }
        // Quem decide quem manda é sempre o primeiro banco que sabe do assunto (ou o primeiro de todos, se nenhum sabe). Se
        // cada execução valesse pelo que reservou em bancos diferentes, as duas se calariam.
        const quem = sabem.length > 0 ? sabem : semSaber;
        const primeiro = quem.find((i) => i.tipo === "normalizou") ?? quem[0]!;
        if (primeiro.tipo !== null && primeiro.situacao === "enviar") mandarItens.push(primeiro); // o lembrete de 24 horas também passa por aqui
        else if (sabem.length > 0) semSaber.forEach(marcar); // um banco que acabou de voltar não sabe o que os outros já sabem
      }
      // Dito quando nenhum banco respondia, e já resolvido.
      for (const [chave, texto] of lembranca) if (m.medidos.has(chave) && !parados.includes(chave) && !porChave.has(chave)) mandarItens.push(novo(chave, texto, "normalizou"));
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
      for (const c of [...lembranca.keys()]) if (chavesDitas.includes(c) || lembrados.includes(c)) lembranca.delete(c);
      if (chavesDitas.length > 0) await emTodos("vigia_de_fora_avisou", { p_chaves: chavesDitas, p_certo: true });
      await Promise.all([...soMarcar].map(([banco, p_chaves]) => em(vivos[banco]!, "vigia_de_fora_avisou", { p_chaves, p_certo: true })));
      if (naoDitas.length > 0) await emTodos("vigia_de_fora_avisou", { p_chaves: naoDitas, p_certo: false });
    }
    return { parados, mandados: ditos.length };
  }

  /** Um recado por dia, com ou sem problema: o dia em que ele não vem é o sinal de que ESTE vigia parou. */
  async function recadoDoDia(parados: string[]): Promise<Dia> {
    const vivos = bancos.filter((_, i) => respostas[i]!.sinal !== null);
    if (vivos.length === 0) return "sem_banco";
    const reservar = (b: Banco, desfaz = false) => b.banco.rpc<boolean>("vigia_de_fora_dia", { p_chave: b.v.chave, p_desfaz: desfaz }).catch(() => null);
    const feitos = respostas.filter((x) => x.sinal !== null).map((x) => x.sinal!.dia_feito);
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
