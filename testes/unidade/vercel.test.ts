// A entrada da Vercel: o que ela exige do ambiente, o que monta, e a guarda da sessão. O percurso inteiro sobre o pacote
// montado está em testes/hospedada/copias.test.ts. NÃO prova que a Vercel aceita o pacote: isso é o ensaio que vai dizer.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RAIZ } from "../../src/config.ts";
import { montarDoAmbiente } from "../../src/vercel/ambiente.ts";
import { configuracao, montar } from "../../src/vercel/montar.ts";
import { Guarda, armarioNaMemoria, armarioNoBanco, chaveDaSessao, type Armario } from "../../src/web/guarda.ts";
import { lerMarca, marcaDoAmbiente, marcaParaAmbiente } from "../../src/web/marca.ts";
import { SupabaseLocal } from "../hospedada/servidores.ts";
import { Dados } from "../../src/lib/supabase.ts";
import { bancoDoHub, migracaoDasSessoes } from "../sql/apoio.ts";

const CHAVE = randomBytes(32).toString("base64url");
const COMUM = { ENDERECO: "https://hub.exemplo.test", SUPABASE_URL: "https://projeto.exemplo.test", SUPABASE_PUBLICA: "sb_publica", SUPABASE_SECRETA: "sb_secreta-de-mentira-1", SESSAO_CHAVE: CHAVE, MARCA: "exemplo" };
const HUB: Record<string, string> = { ...COMUM, PAPEL: "hub", HUB_SISTEMAS: JSON.stringify({ a: { web: "https://a.exemplo.test", segredo: "segredo-de-mentira-a", api: "https://sis.exemplo.test" } }) };
const SISTEMA: Record<string, string> = { ...COMUM, PAPEL: "a", SISTEMA_NOME: "Sistema A", HUB_API: "https://projeto.exemplo.test", HUB_ANON: "sb_publica", HUB_CHAVE: "chave-de-mentira-a", HUB_SEGREDO: "segredo-de-mentira-a" };
const de = (o: Record<string, string>) => montarDoAmbiente((n) => o[n]);

describe("o ambiente da Vercel", () => {
  it("com tudo, sobe; sem qualquer um, para e diz o nome", () => {
    for (const certo of [HUB, SISTEMA]) {
      expect(() => de(certo)).not.toThrow();
      for (const nome of Object.keys(certo)) {
        const { [nome]: _, ...sem } = certo;
        expect(() => de(sem), nome).toThrow(new RegExp(`O servidor não subiu.*falta ${nome}\\b`));
      }
    }
    expect(() => de({ PAPEL: "hub" })).toThrow(/falta MARCA; falta ENDERECO; falta SUPABASE_URL; falta SUPABASE_PUBLICA; falta SUPABASE_SECRETA; falta SESSAO_CHAVE; falta HUB_SISTEMAS/); // todos de uma vez
  });
  it("sem sistema nenhum, o Hub sobe: {} é dito de propósito, e a variável continua obrigatória", () => {
    expect(() => de({ ...HUB, HUB_SISTEMAS: "{}" })).not.toThrow();
  });
  it("valor que não serve também para, sem aparecer na mensagem", () => {
    const ruins: [Record<string, string>, string, string][] = [
      [HUB, "ENDERECO", "http://valor-secreto.test"], [HUB, "SUPABASE_URL", "valor-secreto"], [HUB, "SESSAO_CHAVE", "valor-secreto"], [HUB, "SUPABASE_SECRETA", "secreto"],
      [HUB, "HUB_SISTEMAS", "{valor-secreto"], [HUB, "HUB_SISTEMAS", '{"z":{}}'], [HUB, "HUB_SISTEMAS", '{"a":{"web":"http://valor-secreto.test"}}'], [HUB, "HUB_SISTEMAS", "null"], [HUB, "HUB_SISTEMAS", "[]"],
      [HUB, "PAPEL", "valor-secreto"], [SISTEMA, "HUB_API", "http://valor-secreto.test"], [SISTEMA, "HUB_SEGREDO", "secreto"],
    ];
    for (const [base, nome, valor] of ruins) {
      let dito = "";
      try {
        de({ ...base, [nome]: valor });
      } catch (e) {
        dito = (e as Error).message;
      }
      expect(dito, `${nome}=${valor}`).toContain(nome);
      expect(dito, nome).not.toContain("secreto");
    }
  });
  it("a chave da sessão tem 32 bytes, e a marca viaja inteira numa variável", () => {
    expect(chaveDaSessao(CHAVE)).toHaveLength(32);
    for (const ruim of ["", "curta", `${CHAVE}=`, CHAVE.slice(1), `${CHAVE.slice(0, -1)}*`]) expect(() => chaveDaSessao(ruim)).toThrow(/SESSAO_CHAVE precisa ter 32 bytes/);
    const pasta = join(RAIZ, "src", "web", "recursos", "marca-exemplo");
    const [daPasta, doTexto] = [lerMarca(pasta), marcaDoAmbiente(marcaParaAmbiente(pasta))];
    expect(doTexto.marca).toEqual(daPasta.marca);
    expect([...doTexto.recursos].map(([n, r]) => [n, r.tipo, r.corpo.toString("base64")])).toEqual([...daPasta.recursos].map(([n, r]) => [n, r.tipo, r.corpo.toString("base64")]));
    expect(() => marcaDoAmbiente("{")).toThrow(/^MARCA não é/);
    expect(() => marcaDoAmbiente(JSON.stringify(daPasta.marca))).toThrow(/^MARCA: falta o arquivo/);
  });
});

describe("o que vai para a Vercel", () => {
  it("só o pacote das páginas e o que elas servem: nada de teste, prova, migração nem segredo", { timeout: 30_000 }, async () => {
    const saida = join(mkdtempSync(join(tmpdir(), "vercel-")), "output");
    await montar(saida, { comVigia: true, regiao: "gru1" });
    expect(readdirSync(saida).sort()).toEqual(["config.json", "functions", "static"]);
    expect(readdirSync(join(saida, "static"))).toEqual([]);
    expect(readdirSync(join(saida, "functions")).sort()).toEqual(["paginas.func", "vigia-de-fora.func"]);
    const paginas = join(saida, "functions", "paginas.func");
    expect(readdirSync(paginas).sort()).toEqual([".vc-config.json", "index.mjs", "recursos"]);
    expect(JSON.parse(readFileSync(join(paginas, ".vc-config.json"), "utf8"))).toMatchObject({ handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, regions: ["gru1"] });
    const codigo = readFileSync(join(paginas, "index.mjs"), "utf8");
    // O empacotador marca de que arquivo veio cada trecho.
    const veioDe = [...codigo.matchAll(/^\/\/ ((?:src|node_modules|testes|prova-hospedada)\/\S+)$/gm)].map((x) => x[1]!);
    expect(veioDe).toContain("src/web/hub.ts");
    expect(veioDe.filter((x) => !/^(src\/(web|vigia|lib|vercel|config)|node_modules\/bcryptjs\/)/.test(x))).toEqual([]);
    for (const x of codigo.matchAll(/^import .* from "([^"]+)"/gm)) expect(x[1]).toMatch(/^(node:|crypto$)/); // nenhum pacote de fora
  });
  it("todo caminho chega à função como a pessoa o abriu; o vigia só existe com vigiados", () => {
    const { routes } = configuracao(false);
    expect(routes).toEqual([{ src: "^/(.*)$", dest: "/paginas", transforms: [{ type: "request.path", op: "set", args: "/$1" }] }]);
    const v = JSON.parse(readFileSync(join(RAIZ, "vercel.json"), "utf8")) as Record<string, unknown>;
    expect(v).toMatchObject({ framework: null, buildCommand: "npm run montar-vercel" });
    expect(v.crons).toBeUndefined();
    expect(existsSync(join(RAIZ, "api")) ? readdirSync(join(RAIZ, "api")) : []).toEqual([]); // com arquivo nela, a Vercel montaria outra coisa ao lado
  });
});

describe("a guarda da sessão, igual no banco e na memória", { timeout: 60_000 }, () => {
  const lados: [string, () => Promise<Armario>][] = [
    ["memória", async () => armarioNaMemoria()],
    ["banco", async () => {
      const sb = new SupabaseLocal(await bancoDoHub());
      return async <T>(f: string, a: Record<string, unknown>) => {
        const r = await sb.buscar(`http://x.invalid/rest/v1/rpc/${f}`, { method: "POST", headers: { apikey: "sb_s" }, body: JSON.stringify(a) });
        if (!r.ok) throw new Error(await r.text());
        return JSON.parse((await r.text()) || "null") as T;
      };
    }],
  ];
  for (const [nome, abrir] of lados) {
    it(`${nome}: dois pedidos que mudam coisas diferentes não se desfazem; o que acabou não volta`, async () => {
      const g = new Guarda(await abrir());
      await g.criar("s1", { tokens: { access_token: "t", refresh_token: "r" }, provouSenha: true }, null);
      const [um, outro] = [(await g.ler("s1"))!, (await g.ler("s1"))!];
      expect(await g.gravar("s1", um, { verificador: "v" })).toBe(true);
      expect(await g.gravar("s1", outro, { fatorNovo: "f", provouSenha: undefined })).toBe(true);
      expect((await g.ler("s1"))!.dados).toEqual({ tokens: { access_token: "t", refresh_token: "r" }, verificador: "v", fatorNovo: "f" });
      const velha = (await g.ler("s1"))!;
      await g.criar("s2", { fluxo: "entrar" }, "s1");
      expect([await g.ler("s1"), await g.gravar("s1", velha, { fluxo: "ligar" }), await g.ler("s1"), await g.tentar("s1")]).toEqual([null, false, null, null]);
      expect(await g.apagar("s2")).toBe(true);
      expect(await g.ler("s2")).toBeNull();
    });
    it(`${nome}: tentativas ao mesmo tempo recebem números diferentes; acertar devolve uma, ou todas`, async () => {
      const g = new Guarda(await abrir());
      await g.criar("s", {}, null);
      expect((await Promise.all([1, 2, 3, 4].map(() => g.tentar("s")))).sort()).toEqual([1, 2, 3, 4]);
      await g.acertou("s", false);
      expect(await g.tentar("s")).toBe(4);
      await g.acertou("s", true);
      expect(await g.tentar("s")).toBe(1);
    });
    it(`${nome}: o guardado é de um só, some com a sessão, e há um máximo por sessão`, async () => {
      const g = new Guarda(await abrir());
      await g.criar("s", {}, null);
      const s = g.guardados("s");
      await s.por("x", { senha: "a" }, 60);
      expect(await g.guardados("outra").ver("x")).toBeNull();
      const quem = await Promise.all([s.comecar("x"), s.comecar("x"), s.comecar("x")]);
      expect(quem.filter(Boolean)).toEqual([{ senha: "a" }]);
      await s.terminar("x", null);
      expect(await s.ver("x")).toEqual({ valor: { senha: "a" }, situacao: "livre" });
      await s.comecar("x");
      await s.terminar("x", { resultado: "/r" });
      expect([await s.ver("x"), await s.comecar("x")]).toEqual([{ valor: { resultado: "/r" }, situacao: "feito" }, null]);
      const lidos = await Promise.all([s.tirar("x"), s.tirar("x")]);
      expect(lidos.filter(Boolean)).toHaveLength(1);
      for (let i = 0; i < 41; i++) await s.por(`n${i}`, i + 1, 60);
      expect([await s.ver("n0"), (await s.ver("n1"))?.valor, (await s.ver("n40"))?.valor]).toEqual([null, 2, 41]);
      await g.apagar("s");
      expect(await s.ver("n40")).toBeNull();
      await expect(s.por("y", 1, 60)).rejects.toThrow(/a sessão acabou/);
      await expect(g.guardados(null).por("y", 1, 60)).rejects.toThrow(/a sessão acabou/);
    });
  }
  it("outra chave, ou o conteúdo de outra linha, não abre: vale como se não houvesse sessão", async () => {
    const db = await bancoDoHub();
    const sb = new SupabaseLocal(db);
    const armario: Armario = async <T>(f: string, a: Record<string, unknown>) => (await (await sb.buscar(`http://x.invalid/rest/v1/rpc/${f}`, { method: "POST", headers: { apikey: "sb_s" }, body: JSON.stringify(a) })).json()) as T;
    const g = new Guarda(armario);
    await g.criar("minha", { depois: "/minha" }, null);
    await g.criar("dele", { depois: "/dele" }, null);
    expect(await new Guarda(armario).ler("minha")).toBeNull();
    const linhas = (await db.query<{ id: string; dados: string }>("select id, dados from paginas_sessoes order by criada_em")).rows;
    await db.query("update paginas_sessoes set dados = $1 where id = $2", [linhas[1]!.dados, linhas[0]!.id]); // quem escreve no banco troca as duas
    expect(await g.ler("minha")).toBeNull();
    expect((await g.ler("dele"))!.dados).toEqual({ depois: "/dele" });
  });
  it("banco que não responde ou recusa é falha, e nunca 'sem sessão'", async () => {
    const g = new Guarda(armarioNoBanco(new Dados("http://127.0.0.1:1", "x")));
    await expect(g.ler("x")).rejects.toThrow(/sessao_ler/);
  });
  it("a mesma migração vale para o Hub e os dois sistemas", () => {
    expect(new Set((["hub", "sistema-a", "sistema-b"] as const).map(migracaoDasSessoes)).size).toBe(1);
  });
});
