import { defineConfig } from "vitest/config";

// Só a preparação ganha folga: cada arquivo de SQL sobe um ou mais bancos em memória, e com a suíte inteira rodando isso
// passa dos 10 segundos do padrão. O limite de cada teste continua o de sempre.
export default defineConfig({ test: { hookTimeout: 90_000 } });
