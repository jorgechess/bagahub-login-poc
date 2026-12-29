// Roda os casos de integração e grava resultados/. Regra: nada vira "sim" por ausência.
// Caso que não rodou, ambiente que não subiu e dependência que faltou saem "não respondido" e o processo
// termina com erro.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS } from "../config.ts";
import { aplicarProvisorio, codigoDeSaida, completar, resumo, tambemProvisorio, type CasoPrevisto, type ResultadoCaso } from "../lib/veredito.ts";
import { gruposDoModo, semear, type Grupo } from "./casos.ts";
import { lerModo, type Modo } from "./modo.ts";
import { Mundo } from "./mundo.ts";

const PERGUNTAS: Record<string, string> = {
  pergunta_0: "O chão: três instâncias sobem e o provedor próprio aceita o Hub local?",
  pergunta_1: "O login do Hub abre um segundo sistema sem digitar a senha de novo?",
  pergunta_2: "Dá para levar as senhas atuais sem o jogador trocar?",
  pergunta_3: "Dá para ligar as contas sem duplicar e sem ligar a pessoa errada?",
  pergunta_4: "Quem não foi cadastrado fica de fora mesmo com Google ou Discord?",
  pergunta_5: "Tirar o acesso no Hub derruba a sessão aberta nos sistemas, em até 5 minutos?",
  pergunta_6: "Se o Hub cair, o jogador entra pela reserva sem furar a retirada?",
};

export async function rodarGrupos(grupos: Grupo[], criarMundo: () => Promise<Mundo>): Promise<ResultadoCaso[]> {
  const previstos: CasoPrevisto[] = grupos.flatMap((g) => g.previstos);
  const resultados: ResultadoCaso[] = [];
  const semResposta = (g: Grupo, motivo: string, estado: "nao_respondido" | "erro" = "nao_respondido") => {
    for (const p of g.previstos) if (!resultados.some((r) => r.id === p.id)) resultados.push({ ...p, estado, motivo });
  };

  let mundo: Mundo | null = null;
  let falhaDoAmbiente: string | null = null;
  try {
    mundo = await criarMundo();
  } catch (e) {
    falhaDoAmbiente = `o ambiente não ficou pronto: ${e instanceof Error ? e.message : String(e)}`;
    console.error(falhaDoAmbiente);
  }

  for (const g of grupos) {
    if (!g.rodar) {
      semResposta(g, "previsto e ainda não montado");
      continue;
    }
    if (!mundo) {
      semResposta(g, falhaDoAmbiente!);
      continue;
    }
    if (g.precisaProvedor && !mundo.provedorOk) {
      semResposta(g, "depende do provedor próprio, que o Auth recusou no teste 0.2a");
      continue;
    }
    const inicio = Date.now();
    console.log(`\n== ${g.nome}`);
    try {
      await g.rodar(mundo, (id, r) => {
        const previsto = g.previstos.find((p) => p.id === id);
        if (!previsto) throw new Error(`o grupo registrou um caso que não está previsto: ${id}`);
        resultados.push({ ...previsto, ...r, segundos: Math.round((Date.now() - inicio) / 1000) });
        console.log(`   ${id}: ${r.estado}${r.motivo ? ` (${r.motivo})` : ""}`);
      });
      semResposta(g, "o grupo terminou sem registrar este caso");
    } catch (e) {
      const motivo = `o grupo parou: ${e instanceof Error ? e.message : String(e)}`;
      console.error(`   ${motivo}`);
      semResposta(g, motivo, "erro");
    }
  }
  return completar(previstos, resultados);
}

export function relatorio(casos: ResultadoCaso[], modo: Modo = "com-gatilho"): { resumo: Record<string, string>; texto: string; saida: number } {
  const tudo = aplicarProvisorio(resumo(casos), casos);
  // No modo sem-gatilho só parte das perguntas roda. As outras aparecem escritas como "não roda neste modo", e
  // não contam na saída do processo. As que rodam seguem as mesmas regras de sempre.
  const doModo = new Set(gruposDoModo(modo).flatMap((g) => g.previstos.map((p) => `pergunta_${p.pergunta}`)));
  for (const cso of casos) doModo.add(`pergunta_${cso.pergunta}`);
  const r = Object.fromEntries(Object.entries(tudo).filter(([k]) => doModo.has(k)));
  // "parcial" e "provisório" juntos, quando valem os dois.
  const mostrado: Record<string, string> = {};
  for (const k of Object.keys(tudo)) {
    const v = r[k];
    const n = Number(k.replace("pergunta_", ""));
    mostrado[k] = v === undefined ? "não roda neste modo" : v === "parcial" && tambemProvisorio(casos.filter((cso) => cso.pergunta === n)) ? "parcial e provisorio" : v;
  }
  const linhas = ["# Resultado da prova", "", "| Pergunta | Resultado |", "|---|---|"];
  for (const [k, v] of Object.entries(mostrado)) linhas.push(`| ${PERGUNTAS[k]} | **${v.replace("_", " ")}** |`);
  linhas.splice(2, 0, avisoDoModo(casos, modo), "", avisoDoGatilho(casos), "");
  linhas.push("", "| Caso | Núcleo | Estado | Observação |", "|---|---|---|---|");
  for (const cso of casos) {
    linhas.push(`| ${cso.id} · ${cso.titulo} | ${cso.nucleo ? "sim" : "não"} | ${cso.estado.replace("_", " ")}${cso.semeado ? " (ligação semeada)" : ""} | ${cso.motivo ?? ""} |`);
  }
  return { resumo: mostrado, texto: linhas.join("\n") + "\n", saida: codigoDeSaida(r, casos) };
}

/** O modo pedido e o que o banco dos sistemas mostrou. Se os dois não batem, o resumo diz em voz alta. */
export function avisoDoModo(casos: ResultadoCaso[], modo: Modo): string {
  const medido = (casos.find((c) => c.id === "0.1")?.evidencia as { modoMedidoNoBanco?: Record<string, string> } | undefined)?.modoMedidoNoBanco;
  const linha =
    modo === "com-gatilho"
      ? "**Modo: com-gatilho.** O sistema como ele se instala."
      : "**Modo: sem-gatilho, SÓ PARA TESTE.** Os gatilhos foram desligados e o \"falhar fechado\" foi anulado, para as defesas de trás trabalharem. Não é o sistema como ele se instala.";
  if (medido && medido.a === modo && medido.b === modo) return `${linha} Conferido no banco dos dois sistemas.`;
  return `${linha} **Atenção: ${medido ? `o banco mostrou outro modo (Sistema A: ${medido.a}; Sistema B: ${medido.b})` : "o modo não foi conferido no banco"}.**`;
}

/** Em qual dos dois mundos a prova correu. "Passou" sem o gatilho vale menos: há um caminho aberto conhecido. */
export function avisoDoGatilho(casos: ResultadoCaso[]): string {
  const ev = casos.find((c) => c.id === "0.1")?.evidencia as { gatilhoEmAuthIdentities?: Record<string, { instalado?: boolean } | undefined> } | undefined;
  const estado = (s: string) => {
    const v = ev?.gatilhoEmAuthIdentities?.[s]?.instalado;
    return v === true ? "instalado" : v === false ? "NÃO instalado" : "não medido";
  };
  const [a, b] = [estado("a"), estado("b")];
  const linha = `**Gatilho em auth.identities:** Sistema A ${a}; Sistema B ${b}.`;
  if (a === "instalado" && b === "instalado") return linha;
  return `${linha} **Atenção: sem o gatilho há um caminho aberto conhecido para entrar na conta de outra pessoa (ver o README). Nenhum "passou" abaixo desmente isso.**`;
}

if (/[\\/]prova[\\/]rodar\.ts$/.test(process.argv[1] ?? "")) {
  mkdirSync(PASTA_RESULTADOS, { recursive: true });
  const modo = lerModo(process.env);
  console.log(`Modo da prova: ${modo}`);
  const casos = await rodarGrupos(gruposDoModo(modo), async () => {
    const m = new Mundo();
    m.prepararModo(modo); // antes de existir qualquer pessoa ou conta
    await semear(m);
    return m;
  });
  const rel = relatorio(casos, modo);
  writeFileSync(join(PASTA_RESULTADOS, "casos.json"), JSON.stringify(casos, null, 2));
  writeFileSync(join(PASTA_RESULTADOS, "resumo.json"), JSON.stringify({ modo, ...rel.resumo }, null, 2));
  writeFileSync(join(PASTA_RESULTADOS, "resumo.md"), rel.texto);
  console.log(`\n${rel.texto}`);
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, rel.texto, { flag: "a" });
  process.exit(rel.saida);
}
