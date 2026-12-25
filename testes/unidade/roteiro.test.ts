// O roteiro do GitHub Actions não roda aqui, mas a forma dele pode ser conferida: um erro de digitação
// no arquivo só apareceria depois do envio.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RAIZ } from "../../src/config.ts";

const yml = readFileSync(join(RAIZ, ".github", "workflows", "poc.yml"), "utf8");
const passos = yml.split(/\n {6}- /).slice(1);

describe("roteiro do GitHub Actions", () => {
  it("nenhum passo repete uma chave nem um nome", () => {
    const nomes: string[] = [];
    for (const p of passos) {
      const chaves = [...p.matchAll(/^(?: {8})?([a-z-]+):/gm)].map((m) => m[1]!).filter((k) => ["name", "id", "if", "run", "uses", "with", "continue-on-error"].includes(k));
      expect(new Set(chaves).size, p.slice(0, 60)).toBe(chaves.length);
      const nome = /^name: (.+)$/m.exec(p)?.[1];
      if (nome) nomes.push(nome);
    }
    expect(new Set(nomes).size).toBe(nomes.length);
  });
  it("só dispara à mão e não usa segredo do GitHub", () => {
    expect(yml).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(yml).not.toMatch(/secrets\./);
    expect(yml).not.toMatch(/\bpush:|\bpull_request:|\bschedule:/);
  });
  it("a saída do supabase start (que imprime chaves) não vai para o registro", () => {
    const inicios = yml.match(/supabase start --workdir \S+.*/g) ?? [];
    expect(inicios.length).toBe(3);
    for (const l of inicios) expect(l).toContain("> /dev/null");
  });
  it("os resultados só são publicados depois da limpeza de chaves, e a prova roda mesmo se o preparo falhar", () => {
    expect(yml.indexOf("npm run limpar-registros")).toBeLessThan(yml.indexOf("actions/upload-artifact"));
    expect(yml).toContain("steps.limpeza.outcome == 'success'");
    const prova = passos.find((p) => p.includes("run: npm run prova"))!;
    expect(prova).toContain("if: always()");
    expect(prova).not.toContain("continue-on-error");
  });
  it("a CLI está fixada", () => {
    expect(yml).toMatch(/supabase\/setup-cli@v1\n\s+with:\n\s+version: 3\.8\.0/);
  });
});
