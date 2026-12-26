// O roteiro do GitHub Actions não roda aqui, mas a forma dele pode ser conferida: um erro de digitação
// no arquivo só apareceria depois do envio.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PORTAS, RAIZ } from "../../src/config.ts";

const yml = readFileSync(join(RAIZ, ".github", "workflows", "poc.yml"), "utf8").replace(/\r\n/g, "\n");
const passos = yml.split(/\n {6}- /).slice(1);
const posicao = (trecho: string) => {
  const i = yml.indexOf(trecho);
  if (i < 0) throw new Error(`o roteiro não tem "${trecho}"`);
  return i;
};
const passoCom = (trecho: string) => {
  const p = passos.find((x) => x.includes(trecho));
  if (!p) throw new Error(`nenhum passo tem "${trecho}"`);
  return p;
};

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
  it("só dispara à mão, só lê o repositório e não usa segredo do GitHub", () => {
    expect(yml).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(yml).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(yml).not.toMatch(/secrets\./);
    expect(yml).not.toMatch(/\bpush:|\bpull_request:|\bschedule:/);
  });
  it("o modo é escolhido numa lista fechada, começa no padrão e só entra por variável de ambiente", () => {
    expect(yml).toMatch(/ {6}modo:\n[\s\S]*?type: choice\n {8}options:\n {10}- com-gatilho\n {10}- sem-gatilho\n {8}default: com-gatilho\n/);
    expect(yml.match(/\$\{\{ inputs\.modo \}\}/g)?.length).toBe(1); // nunca colado dentro de um comando
    expect(yml).toContain("POC_MODO: ${{ inputs.modo }}");
  });
  it("a saída do supabase start (que imprime chaves) não vai para o registro", () => {
    const inicios = yml.match(/supabase start --workdir \S+.*/g) ?? [];
    expect(inicios.length).toBe(3);
    for (const l of inicios) expect(l).toContain("> /dev/null");
  });
  it("a CLI do Supabase está fixada", () => {
    expect(yml).toMatch(/supabase\/setup-cli@v1\n\s+with:\n\s+version: 3\.8\.0/);
  });
  it("o cloudflared vem da página oficial, com versão fixa e soma conferida antes de rodar", () => {
    expect(yml).toMatch(/CLOUDFLARED_VERSAO: "\d{4}\.\d+\.\d+"/);
    expect(yml).toMatch(/CLOUDFLARED_SHA256: "[0-9a-f]{64}"/);
    const baixar = passoCom("Baixar o cloudflared");
    expect(baixar).toContain("https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSAO}/cloudflared-linux-amd64");
    expect(baixar.indexOf("sha256sum --check --strict")).toBeGreaterThan(baixar.indexOf("curl "));
    expect(baixar.indexOf("chmod +x")).toBeGreaterThan(baixar.indexOf("sha256sum"));
  });
  it("o túnel aponta para o porteiro, nunca para o Supabase, e abre antes de o Hub subir", () => {
    const urls = yml.match(/tunnel .*--url (\S+)/g) ?? [];
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain(`--url http://127.0.0.1:${PORTAS.porteiro}`);
    expect(yml).not.toMatch(/--url http:\/\/\S+:(54321|55321|56321|54322|55322|56322)/);
    expect(posicao("npm run porteiro")).toBeLessThan(posicao("cloudflared\" tunnel"));
    expect(posicao("npm run tunel")).toBeLessThan(posicao("supabase start --workdir hub"));
  });
  it("as portas dos três Supabase que caem na faixa de saída do Linux são reservadas antes de qualquer outro passo", () => {
    const reserva = passoCom("ip_local_reserved_ports=");
    expect(passos[0]).toBe(reserva);
    const faixas = [...reserva.matchAll(/(\d{5})-(\d{5})/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
    const portas = ["hub", "sistema-a", "sistema-b"].flatMap((p) => [...readFileSync(join(RAIZ, p, "supabase", "config.toml"), "utf8").matchAll(/^\w*port\s*=\s*(\d+)/gm)].map((m) => Number(m[1])));
    const naFaixa = portas.filter((p) => p >= 32768 && p <= 60999);
    expect(naFaixa.length).toBeGreaterThanOrEqual(21);
    for (const p of naFaixa) expect(faixas.some(([de, ate]) => p >= de && p <= ate), String(p)).toBe(true);
    // As do próprio trabalho (páginas, provedor falso, porteiro) ficam abaixo da faixa.
    for (const p of [PORTAS.hub.web, PORTAS.a.web, PORTAS.b.web, PORTAS.falso, PORTAS.porteiro]) expect(p).toBeLessThan(32768);
  });
  it("a checagem do provedor para o trabalho cedo: sem 'continue-on-error', e a prova só roda se ela passar", () => {
    const preparar = passoCom("run: npm run preparar");
    expect(preparar).not.toContain("continue-on-error");
    const prova = passoCom("run: npm run prova");
    expect(prova).not.toContain("continue-on-error");
    expect(prova).not.toMatch(/^\s*if:/m); // sem "if": só roda se tudo antes passou
    expect(posicao("npm run preparar")).toBeLessThan(posicao("npm run prova"));
  });
  it("a tarefa agendada é conferida depois de as páginas subirem e antes da prova, sem poder impedi-la", () => {
    expect(posicao("npm run falso")).toBeLessThan(posicao("npm run agenda"));
    expect(posicao("npm run agenda")).toBeLessThan(posicao("npm run prova"));
    expect(passoCom("run: npm run agenda")).toContain("continue-on-error: true");
    const codigo = readFileSync(join(RAIZ, "src", "prova", "conferir-agenda.ts"), "utf8");
    expect(codigo).not.toContain("process.exit");
    expect(codigo).not.toMatch(/select[^"]*\b(command|content|headers|decrypted_secret)\b/); // nada do que leva o segredo
  });
  it("o endereço temporário é fechado e os resultados só são publicados depois da limpeza de chaves", () => {
    const fechar = passoCom("Fechar o endereço temporário");
    expect(fechar).toContain("if: always()");
    expect(posicao("npm run limpar-registros")).toBeLessThan(posicao("actions/upload-artifact"));
    expect(yml).toContain("steps.limpeza.outcome == 'success'");
    expect(passoCom("Derrubar tudo")).toContain("if: always()");
  });
  it("o registro cru do cloudflared não vai para a pasta publicada", () => {
    expect(yml).not.toMatch(/resultados\/tunel/);
    expect(yml).toContain('"$RUNNER_TEMP/tunel.log"');
  });
});
