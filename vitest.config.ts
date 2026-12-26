import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// Só a preparação ganha folga: cada arquivo de SQL sobe um ou mais bancos em memória, e com a suíte inteira rodando isso
// passa dos 10 segundos do padrão. O limite de cada teste continua o de sempre.
// PASTA_DA_MARCA: fora do modo de teste o servidor exige que se diga a marca. Aqui, a de exemplo, de propósito.
export default defineConfig({ test: { hookTimeout: 90_000, env: { PASTA_DA_MARCA: fileURLToPath(new URL("./src/web/recursos/marca-exemplo", import.meta.url)) } } });
