import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { montar } from "../../src/vercel/montar.ts";
import type { ConfigHub } from "../../src/web/hub.ts";
import type { ConfigSistema } from "../../src/web/sistema.ts";
import type { Copia, Fabrica } from "./mundo-das-telas.ts";

/** O pacote da Vercel no lugar do servidor local: carregado do arquivo montado, com tudo vindo do ambiente. */
export async function fabricaDaVercel(): Promise<Fabrica> {
  const saida = join(mkdtempSync(join(tmpdir(), "vercel-")), "output");
  await montar(saida, { comVigia: false, regiao: "gru1" });
  const pacote = pathToFileURL(join(saida, "functions", "paginas.func", "index.mjs")).href;
  let n = 0;
  async function carregar(ambiente: Record<string, string>): Promise<Copia> {
    const antes = { ...process.env };
    // O que a Vercel não tem: a pasta da marca e o modo de teste. O que ela tem: só isto.
    for (const k of ["PASTA_DA_MARCA", "POC_TESTE"]) delete process.env[k];
    Object.assign(process.env, ambiente, { MARCA: "exemplo" });
    try {
      // Cada endereço diferente carrega o arquivo de novo, com memória própria: é outra cópia.
      const { default: funcao } = (await import(/* @vite-ignore */ `${pacote}?copia=${n++}`)) as { default: (req: unknown, res: unknown) => Promise<void> };
      return { servidor: { emit: (_e: string, req: unknown, res: unknown) => (void funcao(req, res), true) } as Copia["servidor"], parar: () => undefined };
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in antes)) delete process.env[k];
      Object.assign(process.env, antes);
    }
  }
  const comum = (c: ConfigHub | ConfigSistema) => ({ ENDERECO: c.web, SUPABASE_URL: c.api, SUPABASE_PUBLICA: c.anon, SUPABASE_SECRETA: c.servico, SESSAO_CHAVE: c.chaveDaSessao!.toString("base64url") });
  return {
    hub: (c) => carregar({ ...comum(c), PAPEL: "hub", HUB_SISTEMAS: JSON.stringify(Object.fromEntries((["a", "b"] as const).map((s) => [s, { web: c.webDoSistema[s], segredo: c.hubParaSistema[s], api: new URL(c.voltaDoSistema![s]!).origin }]))) }),
    sistema: (c) => carregar({ ...comum(c), PAPEL: c.sistema, SISTEMA_NOME: c.nome!, HUB_API: c.hubApi, HUB_ANON: c.hubAnon, HUB_CHAVE: c.chaveSistema, HUB_SEGREDO: c.segredoDoHub }),
  };
}
