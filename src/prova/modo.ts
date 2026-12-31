// Em qual mundo a prova corre.
//
//   com-gatilho (padrão)  o sistema como ele é instalado. Inclui o caso que desliga os gatilhos por alguns
//                         segundos e mostra a entrada pelo Hub parar (falhar fechado).
//   sem-gatilho           os gatilhos de auth.identities ficam desligados e o "falhar fechado" é anulado, para
//                         as defesas de trás (gancho, suspensão, códigos apagados, faxina) trabalharem de
//                         verdade contra o Auth. SÓ PARA TESTE: neste mundo há um caminho aberto conhecido.
//
// Por que isto não liga por engano num sistema de verdade: a chave não existe no que se instala. Nem a
// migração nem o servidor do sistema leem modo nenhum. Quem muda o mundo é este arquivo, que só a prova usa,
// trocando uma função e desligando dois gatilhos direto no banco local, como administrador do contêiner.
// E ele se recusa a agir fora do GitHub Actions, fora do modo de teste ou num banco que não seja local.
import { execFileSync } from "node:child_process";
import type { Sistema } from "../config.ts";

export type Modo = "com-gatilho" | "sem-gatilho";

/** Lê o modo pedido. Vazio = o padrão. Valor desconhecido, ou "sem-gatilho" fora do lugar, para tudo. */
export function lerModo(env: Record<string, string | undefined>): Modo {
  const pedido = env.POC_MODO ?? "";
  if (pedido === "" || pedido === "com-gatilho") return "com-gatilho";
  if (pedido !== "sem-gatilho") throw new Error(`modo de prova desconhecido: "${pedido}"`);
  if (env.GITHUB_ACTIONS !== "true" || env.POC_TESTE !== "1") throw new Error("o modo sem-gatilho só roda no GitHub Actions, com POC_TESTE=1");
  return "sem-gatilho";
}

export function exigirBancoLocal(db: string): void {
  const maquina = new URL(db).hostname;
  if (maquina !== "127.0.0.1" && maquina !== "localhost") throw new Error("os gatilhos só podem ser desligados num banco local");
}

export const SQL_DESLIGA_GATILHOS = `
  alter table auth.identities disable trigger hub_vigiar_identidades;
  alter table auth.identities disable trigger hub_identidade_mudou;`;
export const SQL_LIGA_GATILHOS = `
  alter table auth.identities enable trigger hub_vigiar_identidades;
  alter table auth.identities enable trigger hub_identidade_mudou;`;

/** Anula o "falhar fechado": o banco passa a responder que as proteções estão de pé, estejam ou não. */
export const SQL_ANULA_FALHAR_FECHADO = `
  create or replace function public.situacao_das_protecoes() returns text
  language sql stable security definer set search_path = public as $$ select 'de_pe'::text $$;`;

/**
 * Dá a volta dos gatilhos por antiga, sem esperar os 6 minutos. A assinatura é a de agora: se algum gatilho
 * estiver desligado, ela é nula e o comando falha.
 */
export const SQL_ADIANTA_A_VOLTA = `
  update public.hub_protecao set assinatura = public.assinatura_das_protecoes(), valendo_desde = '-infinity';`;

/** No banco do Hub: de quais sistemas ele ainda tem em aberto "o vigia parou". A lista só fica vazia depois de o aviso de volta sair. */
export const SQL_VIGIAS_ACUSADOS = "select split_part(chave, ':', 2) as sistema from public.hub_vigia_problema where dono = 'dentro' and chave like 'vigia\\_sistema:%' order by 1";

/**
 * Comando como dono do banco, dentro do contêiner. O papel comum da prova (postgres) não é dono das tabelas do
 * Auth e não desliga gatilho nelas. É o mesmo no Supabase: desligar não é coisa que se faça sem querer.
 */
export function comoDonoDoBanco(s: Sistema, sql: string): void {
  execFileSync("docker", ["exec", `supabase_db_poc-${s}`, "psql", "-U", "supabase_admin", "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8" });
}

/** O que foi medido no banco de um sistema: é isto que o resumo mostra, não o que foi pedido. */
export interface Medida {
  /** Os dois gatilhos de auth.identities estão ligados? */
  gatilhos: boolean;
  /** A função que decide o "falhar fechado" é a instalada? (falso = anulada para teste) */
  falharFechado: boolean;
  situacao: string;
}

export function modoMedido(m: Medida): Modo | "desconhecido" {
  if (m.gatilhos && m.falharFechado && m.situacao === "de_pe") return "com-gatilho";
  if (!m.gatilhos && !m.falharFechado) return "sem-gatilho";
  return "desconhecido";
}
