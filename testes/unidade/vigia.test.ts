// O que dá para conferir do vigia sem banco: a mensagem, o destino, a porta, a configuração, e a forma do que vai para o
// Supabase e para a Vercel. Nada aqui prova que as duas plataformas aceitam os arquivos.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configuracao } from "../../src/vercel/montar.ts";
import { GET } from "../../src/vercel/vigia-de-fora.ts";
import { configurar as configurarHub } from "../../hub/supabase/functions/vigia/index.ts";
import { configurar as configurarSistema } from "../../sistema-a/supabase/functions/vigia/index.ts";
import { RAIZ } from "../../src/config.ts";
import { Auth, Dados, buscarUsuario, contarUsuarios } from "../../src/lib/supabase.ts";
import { destinoDoAmbiente, mandar, montar, semSegredo, type Item } from "../../src/vigia/aviso.ts";
import { vigiadosDoAmbiente } from "../../src/vigia/fora.ts";
import { criarVigiaDoHub } from "../../src/vigia/hub.ts";
import { causaDaRecusa, criarVigiaDoSistema } from "../../src/vigia/sistema.ts";
import { atender, atenderPedido, chaveDeServico, confere } from "../../src/vigia/pedido.ts";

const ler = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8").replace(/\r\n/g, "\n");
const de = (o: Record<string, string>) => (n: string) => o[n];
const item = (chave: string, texto = `texto ${chave}`, tipo: Item["tipo"] = "problema"): Item => ({ chave, texto, tipo, situacao: "enviar", presente: true });
afterEach(() => void vi.restoreAllMocks());

describe("a mensagem", () => {
  it("junta tudo numa só, com o tipo de cada item, e deixa para depois o que passa do limite do Discord", () => {
    expect(montar("vigia X", [item("a"), item("b", "voltou", "normalizou"), item("c", "ainda", "lembrete")]).texto).toBe("[vigia X]\nPROBLEMA: texto a\nVOLTOU AO NORMAL. O aviso era: voltou\nCONTINUA: ainda");
    const muitos = Array.from({ length: 30 }, (_, i) => item(`k${i}`, "x ".repeat(150)));
    const { texto, cabem } = montar("vigia X", muitos);
    expect(texto.length).toBeLessThanOrEqual(2000);
    expect(cabem.length).toBeGreaterThan(1);
    expect(cabem.length).toBeLessThan(30);
  });
  it("se um segredo ou e-mail cair numa frase, ele não sai", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "abcdefghij"].join(".");
    for (const ruim of [`$2a$10$${"k".repeat(53)}`, jwt, "sb_" + "secret_abcdef123456", "ana@exemplo.test", "f".repeat(64), "postgres" + "://u:p@host/db"]) {
      const limpo = semSegredo(`antes ${ruim} depois`);
      expect(limpo, ruim).not.toContain(ruim);
      expect(limpo).toMatch(/^antes \[removido\].* depois$/);
    }
    const normal = "O vigia do sistema A está há 3 minutos sem dar sinal. Veja nos avisos da equipe.";
    expect(semSegredo(normal)).toBe(normal);
  });
});

describe("o destino", () => {
  it("vem do ambiente, e sem ele nada conta como avisado", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(destinoDoAmbiente(de({ AVISO_TIPO: "discord", AVISO_URL: "https://canal.invalid/x" }))).toEqual({ tipo: "discord", url: "https://canal.invalid/x" });
    expect(destinoDoAmbiente(de({ AVISO_TIPO: "registro" }))).toEqual({ tipo: "registro" });
    for (const ruim of [{}, { AVISO_TIPO: "discord" }, { AVISO_TIPO: "pombo", AVISO_URL: "https://x.invalid" }] as Record<string, string>[]) expect(destinoDoAmbiente(de(ruim))).toBeNull();
    expect(await mandar(null, "q", "t")).toBe(false);
  });
  it("Discord: o texto em content, sem marcar ninguém, esperando a confirmação; recusa vira 'não avisado'", async () => {
    const erros = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pedidos: { url: string; corpo: unknown }[] = [];
    const responder = (status: number) => async (url: string, init?: RequestInit) => {
      pedidos.push({ url, corpo: JSON.parse(String(init?.body)) });
      return new Response(null, { status });
    };
    const destino = { tipo: "discord", url: "https://canal.invalid/segredo-do-canal" } as const;
    expect(await mandar(destino, "q", "oi @everyone", [], responder(204))).toBe(true);
    expect(pedidos[0]).toEqual({ url: "https://canal.invalid/segredo-do-canal?wait=true", corpo: { content: "oi @everyone", allowed_mentions: { parse: [] } } });
    expect(await mandar(destino, "q", "x", [], responder(429))).toBe(false);
    expect(await mandar(destino, "q", "x", [], async () => { throw new Error("falhou em https://canal.invalid/segredo-do-canal"); })).toBe(false);
    expect(await mandar({ tipo: "json", url: "http://canal.invalid/segredo-do-canal" }, "q", "x", [], responder(200))).toBe(false); // sem https não sai
    expect(pedidos.length).toBe(2);
    expect(JSON.stringify(erros.mock.calls)).not.toContain("segredo-do-canal"); // o endereço é um segredo
  });
});

describe("as chaves do Supabase", () => {
  it("a nova (sb_...) vai só em apikey, a antiga nos dois, em toda chamada", async () => {
    const vistos: (string | null)[][] = [];
    vi.stubGlobal("fetch", async (_u: string, i: RequestInit) => {
      const c = new Headers(i.headers);
      vistos.push([c.get("apikey"), c.get("authorization")]);
      return new Response('{"users":[]}');
    });
    try {
      for (const chave of ["sb_x", "antiga"]) {
        await buscarUsuario("http://p.invalid", chave, "1");
        await contarUsuarios("http://p.invalid", chave);
        await new Dados("http://p.invalid", chave).ler("t");
        await new Auth("http://p.invalid", chave).saude();
      }
      expect(vistos).toEqual([...Array(4).fill(["sb_x", null]), ...Array(4).fill(["antiga", "Bearer antiga"])]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("a porta e a configuração", () => {
  const SEGREDO = "um-segredo-comprido-1";
  it("só abre com o segredo inteiro; segredo vazio ou curto no ambiente não abre para ninguém", async () => {
    expect(confere(`Bearer ${SEGREDO}`, SEGREDO)).toBe(true);
    for (const x of ["", null, undefined, SEGREDO, "Bearer ", `Bearer ${SEGREDO}x`, `Bearer ${SEGREDO.slice(1)}`, `bearer ${SEGREDO}`]) expect(confere(x, SEGREDO), String(x)).toBe(false);
    for (const s of [undefined, "", "curto"]) expect(confere(`Bearer ${s ?? ""}`, s)).toBe(false);
    let rodou = 0;
    const vigiar = async () => ++rodou;
    expect((await atender("Bearer x", SEGREDO, vigiar)).status).toBe(401);
    expect((await atenderPedido(new Request("https://f.invalid", { headers: { authorization: `Bearer ${SEGREDO}` } }), SEGREDO, vigiar)).status).toBe(405);
    expect(rodou).toBe(0);
    expect((await atenderPedido(new Request("https://f.invalid", { method: "POST", headers: { authorization: `Bearer ${SEGREDO}` } }), SEGREDO, vigiar)).status).toBe(200);
  });
  it("a volta que quebra responde 500 sem contar o motivo a quem pediu", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await atender(`Bearer ${SEGREDO}`, SEGREDO, async () => { throw new Error("detalhe interno"); });
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.corpo)).not.toContain("detalhe");
  });
  it("as funções leem os segredos do ambiente, com a chave nova ou a antiga, e dizem o NOME do que falta", () => {
    expect(chaveDeServico(de({ SUPABASE_SECRET_KEYS: '{"default":"nova"}', SUPABASE_SERVICE_ROLE_KEY: "antiga" }))).toBe("nova");
    for (const x of ["", "{}", "não é json"]) expect(chaveDeServico(de({ SUPABASE_SECRET_KEYS: x, SUPABASE_SERVICE_ROLE_KEY: "antiga" }))).toBe("antiga");
    const base = { SUPABASE_URL: "https://p.invalid", SUPABASE_SERVICE_ROLE_KEY: "s", AVISO_TIPO: "registro" };
    expect(configurarHub(de({ ...base, HUB_SISTEMAS: '{"a":{"web":"https://a.invalid","segredo":"x"}}' }))).toEqual({ api: "https://p.invalid", servico: "s", webDoSistema: { a: "https://a.invalid" }, hubParaSistema: { a: "x" }, aviso: { tipo: "registro" } });
    expect(() => configurarHub(de(base))).toThrow("HUB_SISTEMAS");
    expect(configurarSistema(de({ ...base, HUB_API: "https://h.invalid", HUB_ANON: "p", HUB_SISTEMA: "a", HUB_CHAVE: "c" }))).toMatchObject({ sistema: "a", hubApi: "https://h.invalid", chaveSistema: "c" });
    expect(configurarSistema(de({ ...base, HUB_API: "https://h.invalid", HUB_ANON: "p", HUB_SISTEMA: "a", HUB_CHAVE: "c", HUB_ESQUEMA: "hub_login" })).esquema).toBe("hub_login");
    expect(() => configurarSistema(de(base))).toThrow("HUB_SISTEMA");
  });
  it("a lista do vigia de fora: inteira, ou nada", () => {
    const v = { nome: "do Hub", api: "https://h.invalid", anon: "p", chave: "c" };
    expect(vigiadosDoAmbiente(de({ VIGIADOS: JSON.stringify([v]) }))).toEqual([v]);
    for (const ruim of ["", "[]", "{}", JSON.stringify([{ ...v, chave: "" }]), JSON.stringify([v, v])]) expect(() => vigiadosDoAmbiente(de({ VIGIADOS: ruim })), ruim).toThrow("VIGIADOS");
  });
  it("endereço sem https não é aceito: nem o de um sistema, nem o do Hub, nem o de quem o vigia de fora olha", () => {
    const hub = (a: string) => () => criarVigiaDoHub({ api: "https://h.invalid", servico: "s", hubParaSistema: { a: "x" }, webDoSistema: { a } });
    expect(hub("https://a.invalid")).not.toThrow();
    expect(hub("http://127.0.0.1:3101")).not.toThrow();
    expect(hub("http://a.invalid")).toThrow("o endereço do sistema A precisa começar por https://");
    const sis = (hubApi: string, api = "https://p.invalid") => () => criarVigiaDoSistema({ sistema: "a", api, servico: "s", hubApi, hubAnon: "p", chaveSistema: "c" });
    expect(sis("https://h.invalid")).not.toThrow();
    expect(sis("http://h.invalid")).toThrow("o endereço do Hub");
    expect(sis("https://h.invalid", "http://p.invalid")).toThrow("o endereço deste sistema");
    expect(() => vigiadosDoAmbiente(de({ VIGIADOS: JSON.stringify([{ nome: "do Hub", api: "http://h.invalid", anon: "p", chave: "segredo-x" }]) }))).toThrow(/^VIGIADOS: o endereço do Hub precisa começar por https:\/\/$/);
  });
  it("o que é recusa e o que é falta de resposta", () => {
    // Recusa é só o que se reconhece pelo corpo.
    expect(causaDaRecusa(403, { code: "28000", message: "chave do sistema invalida" })).toContain("chave deste sistema");
    expect(causaDaRecusa(403, { code: "28000", message: "sistema desativado no Hub" })).toContain("desativado");
    expect(causaDaRecusa(404, { code: "PGRST202", message: "Could not find the function" })).toContain("migração");
    for (const c of [{ code: "PGRST301", message: "x" }, { message: "Invalid API key" }]) expect(causaDaRecusa(401, c)).toContain("chave pública");
    // O status, sozinho, nunca: nem com o corpo de outro serviço.
    for (const s of [0, 200, 400, 401, 402, 403, 404, 408, 410, 425, 429, 451, 500, 502, 503, 540]) {
      for (const c of [null, "", {}, [], "<html>403 Forbidden</html>", { message: "exceed_egress_quota" }, { error: "chave do sistema invalida" }, { message: "chave do sistema invalida" }]) expect(causaDaRecusa(s, c), `${s} ${JSON.stringify(c)}`).toBeNull();
    }
    expect(causaDaRecusa(404, { message: "no Route matched with those values" })).toBeNull();
    expect(causaDaRecusa(503, { code: "28000", message: "chave do sistema invalida" })).toBeNull();
  });
  it("na Vercel, sem CRON_SECRET no ambiente ou sem o cabeçalho certo, não roda", async () => {
    vi.stubEnv("CRON_SECRET", "");
    expect((await GET(new Request("https://v.invalid", { headers: { authorization: "Bearer " } }))).status).toBe(401);
    vi.stubEnv("CRON_SECRET", SEGREDO);
    expect((await GET(new Request("https://v.invalid"))).status).toBe(401);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("VIGIADOS", "");
    expect((await GET(new Request("https://v.invalid", { headers: { authorization: `Bearer ${SEGREDO}` } }))).status).toBe(500);
    vi.unstubAllEnvs();
  });
});

describe("a forma do que vai para o ar", () => {
  /** Todo arquivo que uma entrada carrega, seguindo os imports que não são só de tipo. */
  function carregados(entrada: string, vistos = new Set<string>()): Set<string> {
    if (vistos.has(entrada)) return vistos;
    vistos.add(entrada);
    for (const m of readFileSync(entrada, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)";/gm)) {
      expect(m[1]!.startsWith("."), `${relative(RAIZ, entrada)} carrega "${m[1]}"`).toBe(true);
      const alvo = join(dirname(entrada), m[1]!);
      expect(existsSync(alvo), alvo).toBe(true);
      carregados(alvo, vistos);
    }
    return vistos;
  }
  it("as três funções do Supabase e a da Vercel só carregam arquivos daqui: nenhum pacote, nada do Node, nada das páginas", () => {
    for (const e of ["hub", "sistema-a", "sistema-b"]) {
      const lista = [...carregados(join(RAIZ, e, "supabase", "functions", "vigia", "index.ts"))].map((c) => relative(RAIZ, c).replace(/\\/g, "/"));
      expect(lista.some((c) => c.startsWith("src/vigia/"))).toBe(true);
      for (const c of lista) expect(c).not.toMatch(/src\/(web|prova|config)/);
    }
    carregados(join(RAIZ, "src", "vercel", "vigia-de-fora.ts"));
    expect(ler("sistema-a", "supabase", "functions", "vigia", "index.ts")).toBe(ler("sistema-b", "supabase", "functions", "vigia", "index.ts"));
  });
  it("a Vercel chama a rota que existe, uma vez por minuto", () => {
    const { crons, routes } = configuracao(true);
    expect(crons).toEqual([{ path: "/api/vigia-de-fora", schedule: "* * * * *" }]);
    expect(routes[0]).toMatchObject({ src: "^/api/vigia-de-fora$", dest: "/vigia-de-fora" });
    // Sem vigiados não há agenda: no plano sem custo, uma de um minuto faria a publicação falhar.
    expect(configuracao(false).crons).toBeUndefined();
  });
  it("a tarefa do Supabase: 30 segundos, segredos só do cofre, para se faltarem, e a desinstalação a tira", () => {
    const sql = ler("agendar", "vigia.sql");
    const codigo = sql.replace(/^\s*--.*$/gm, "");
    expect(codigo).toMatch(/cron\.schedule\('hub-vigia', '30 seconds'/);
    expect(codigo.match(/vault\.decrypted_secrets/g)!.length).toBeGreaterThanOrEqual(3);
    expect(codigo).not.toMatch(/https?:\/\//);
    expect(codigo.indexOf("raise exception 'PARADO")).toBeLessThan(codigo.indexOf("cron.schedule"));
    for (const nome of [...codigo.matchAll(/cron\.schedule\('([^']+)'/g)].map((m) => m[1]!)) expect(ler("desinstalar", "sistema.sql")).toContain(`''${nome}''`);
  });
});
