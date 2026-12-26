// Conferência curta, antes da prova longa: a tarefa agendada do banco consegue acordar os três vigias? Ela junta peças que
// só existem no Supabase (pg_cron, pg_net, o cofre, e o contêiner do banco alcançar esta máquina).
//
// Se não consegue, a prova SEGUE, sem o grupo dos vigias. Parar tudo daria só a causa disto; seguir dá a causa e o resultado
// de todos os outros casos, na mesma rodada. A execução fica vermelha do mesmo jeito: os oito casos saem "erro", com a causa.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS, type Papel } from "../config.ts";
import { lerModo } from "./modo.ts";
import { Mundo } from "./mundo.ts";

const ARQUIVO = join(PASTA_RESULTADOS, "agenda.json");
const PAPEIS = ["hub", "a", "b"] as const satisfies readonly Papel[];

/** O que o banco mostra de cada passo do caminho. Nada aqui leva o comando da tarefa, o endereço nem o segredo. */
export interface Agenda {
  ok: boolean;
  acordouEmS: number | null;
  bancos: Partial<Record<Papel, { erro?: string; pedidos: string[][]; execucoes: string[][] }>>;
}

/** Em uma linha, onde o caminho quebrou. */
export function causaDaAgenda(a: Agenda): string {
  return PAPEIS.flatMap((p) => {
    const b = a.bancos[p];
    if (!b) return [`${p}: não foi conferido`];
    if (b.erro) return [`${p}: não consegui agendar (${b.erro})`];
    if (b.pedidos.some((l) => l[0] === "200")) return [];
    if (b.pedidos.length > 0) return [`${p}: o pedido saiu, e a resposta foi ${b.pedidos.map((l) => l.join(" × ")).join("; ")}`];
    if (b.execucoes.some((l) => l[0] === "succeeded")) return [`${p}: a tarefa rodou, e o pedido ficou sem resposta`];
    return [b.execucoes.length > 0 ? `${p}: a tarefa não terminou: ${b.execucoes.map((l) => l.join(" ")).join("; ")}` : `${p}: o agendador não rodou a tarefa`];
  }).join(" | ");
}

/** Null se a conferência não rodou (fora do GitHub Actions, ou no modo sem vigias): o grupo decide sozinho. */
export const lerAgenda = (): Agenda | null => (existsSync(ARQUIVO) ? (JSON.parse(readFileSync(ARQUIVO, "utf8")) as Agenda) : null);

export async function conferirAgenda(m: Pick<Mundo, "sql" | "agendarVigia" | "desagendarVigia" | "esperar">, limiteS = 120): Promise<Agenda> {
  const a: Agenda = { ok: false, acordouEmS: null, bancos: {} };
  const erros: Partial<Record<Papel, string>> = {};
  const tentar = <T>(p: Papel, fazer: () => T): T | null => {
    try {
      return fazer();
    } catch (e) {
      erros[p] ??= e instanceof Error ? e.message : String(e);
      return null;
    }
  };
  for (const p of PAPEIS) tentar(p, () => m.agendarVigia(p));
  // Os relógios dos servidores também fazem o vigia andar. O que só a tarefa faz é deixar uma resposta aqui.
  const pedidos = (p: Papel) => m.sql(p, "select coalesce(status_code::text, left(error_msg, 150), 'sem resposta'), count(*) from net._http_response group by 1");
  const certos = PAPEIS.filter((p) => !erros[p]);
  a.acordouEmS = await m.esperar(() => certos.every((p) => (tentar(p, () => pedidos(p)) ?? []).some((l) => l[0] === "200")), limiteS, 5);
  for (const p of PAPEIS) {
    const b = {
      pedidos: tentar(p, () => pedidos(p)) ?? [],
      execucoes: tentar(p, () => m.sql(p, "select d.status, left(coalesce(d.return_message, ''), 200), count(*) from cron.job_run_details d join cron.job j using (jobid) where j.jobname = 'hub-vigia' group by 1, 2")) ?? [],
    };
    tentar(p, () => m.desagendarVigia(p));
    a.bancos[p] = { ...b, ...(erros[p] ? { erro: erros[p] } : {}) };
  }
  a.ok = a.acordouEmS !== null && certos.length === PAPEIS.length;
  return a;
}

if (process.argv[1]?.endsWith("conferir-agenda.ts")) {
  if (lerModo(process.env) !== "com-gatilho") console.log("Neste modo os vigias não rodam: nada a conferir.");
  else {
    let a: Agenda;
    try {
      a = await conferirAgenda(new Mundo());
    } catch (e) {
      a = { ok: false, acordouEmS: null, bancos: { hub: { erro: e instanceof Error ? e.message : String(e), pedidos: [], execucoes: [] } } };
    }
    mkdirSync(PASTA_RESULTADOS, { recursive: true });
    writeFileSync(ARQUIVO, JSON.stringify(a, null, 2));
    console.log(JSON.stringify(a, null, 2));
    console.log(a.ok ? `A tarefa agendada acordou os três vigias em ${a.acordouEmS} s.` : `::warning::A tarefa agendada não acordou os vigias; a prova segue sem eles. ${causaDaAgenda(a)}`);
  }
}
