// Monta o que a Vercel publica, em .vercel/output, na forma documentada em https://vercel.com/docs/build-output-api.
// Por que montar aqui, e não deixar arquivos em api/: o que vai ao ar é um pacote só, igual ao que os testes carregam e
// chamam; e a Vercel, sem pasta "public", serviria o repositório inteiro como arquivos. Só o que está em .vercel/output sai.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { RAIZ } from "../config.ts";

const ROTA_DO_VIGIA = "/api/vigia-de-fora";

/** `comVigia`: só no projeto que tem os vigiados. O agendador de um minuto exige o plano Pro. */
export function configuracao(comVigia: boolean) {
  return {
    version: 3,
    routes: [
      ...(comVigia ? [{ src: `^${ROTA_DO_VIGIA}$`, dest: "/vigia-de-fora" }] : []),
      // Tudo o mais é página. O caminho que a pessoa abriu chega inteiro à função (req.url).
      { src: "^/(.*)$", dest: "/paginas", transforms: [{ type: "request.path", op: "set", args: "/$1" }] },
    ],
    ...(comVigia ? { crons: [{ path: ROTA_DO_VIGIA, schedule: "* * * * *" }] } : {}),
  };
}

export async function montar(saida: string, op: { comVigia: boolean; regiao: string }): Promise<void> {
  rmSync(saida, { recursive: true, force: true });
  const funcao = async (nome: string, entrada: string, segundos: number) => {
    const pasta = join(saida, "functions", `${nome}.func`);
    mkdirSync(pasta, { recursive: true });
    await build({ entryPoints: [join(RAIZ, "src", "vercel", entrada)], outfile: join(pasta, "index.mjs"), bundle: true, format: "esm", platform: "node", target: "node22", charset: "utf8", logLevel: "warning" });
    writeFileSync(join(pasta, ".vc-config.json"), JSON.stringify({ runtime: "nodejs22.x", handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: segundos, regions: [op.regiao] }, null, 2));
    return pasta;
  };
  // Nenhuma página demora perto disto: o que ela espera de fora tem prazo próprio, de poucos segundos.
  const paginas = await funcao("paginas", "paginas.ts", 60);
  cpSync(join(RAIZ, "src", "web", "recursos"), join(paginas, "recursos"), { recursive: true }); // marca.ts procura ao lado dela
  if (op.comVigia) await funcao("vigia-de-fora", "vigia-funcao.ts", 300);
  mkdirSync(join(saida, "static"), { recursive: true });
  writeFileSync(join(saida, "config.json"), JSON.stringify(configuracao(op.comVigia), null, 2));
}

if (process.argv[1]?.endsWith("montar.ts")) {
  const comVigia = Boolean(process.env.VIGIADOS);
  // São Paulo, ao lado dos bancos. REGIAO troca.
  await montar(join(RAIZ, ".vercel", "output"), { comVigia, regiao: process.env.REGIAO ?? "gru1" });
  console.log(`Montado em .vercel/output: as páginas${comVigia ? " e o vigia de fora, a cada minuto" : " (sem o vigia de fora: não há VIGIADOS neste ambiente)"}.`);
}
