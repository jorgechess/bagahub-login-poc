// Duas cópias de cada servidor sobre o mesmo banco, e cada pedido numa: é como a Vercel atende. O percurso inteiro, o que
// decide segurança (erros, uso único, sair) e cópias que reiniciam. Os servidores e os bancos são de verdade; só o Auth é de
// mentira. PGlite tem uma conexão só: a corrida entre duas transações do Postgres não é provada aqui, só a ordem dos pedidos.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Navegador, quemEsta, type Visita } from "../../src/prova/navegador.ts";
import { montar } from "../../src/vercel/montar.ts";
import type { ConfigHub } from "../../src/web/hub.ts";
import type { ConfigSistema } from "../../src/web/sistema.ts";
import { como } from "../sql/apoio.ts";
import { CADASTRO, subirMundo, type Copia, type Fabrica, type MundoDasTelas } from "./mundo-das-telas.ts";
import { chaveDaPagina, codigoDaChave } from "./servidores.ts";

const NOVA = "barco-verde-22";
const titulo = (v: Visita) => /<h1[^>]*>([^<]*)<\/h1>/.exec(v.texto)?.[1];
const provisoria = (v: Visita) => /id="prov"[^>]*>([^<]+)</.exec(v.texto)?.[1];
const escondidos = (v: Visita) => Object.fromEntries([...v.texto.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((x) => [x[1]!, x[2]!]));
/** O cookie deste navegador num servidor, como alguém que o tivesse copiado. */
const cookieDe = (nav: Navegador, base: string) => [...((nav as unknown as { cookies: Map<string, Map<string, string>> }).cookies.get(new URL(base).host) ?? [])].map(([n, v]) => `${n}=${v}`).join("; ");

/** O pacote da Vercel no lugar do servidor local: carregado do arquivo montado, com tudo vindo do ambiente. */
async function fabricaDaVercel(): Promise<Fabrica> {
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

/** O percurso inteiro de um jogador novo, com a equipe do outro lado. Lança no primeiro passo que não sai como deve. */
async function percurso(m: MundoDasTelas, aCadaPasso: () => Promise<void> = async () => undefined): Promise<void> {
  const ir = (nav: Navegador, base: string, rota: string, formulario?: Record<string, string>) => m.ir(nav, `${base}${rota}`, formulario ? { metodo: "POST", formulario } : {});
  const { codigo } = await m.daEquipe("time_teste");
  const time = new Navegador();
  // A equipe entra, com a senha e o código, e chega aonde ia.
  const pede = await m.entrar(time, "time_teste", CADASTRO, "/jogadores");
  expect(titulo(pede)).toBe("Código do celular");
  await aCadaPasso();
  expect(titulo(await ir(time, m.web.hub, "/conta/duas-etapas/confirmar", { ...escondidos(pede), codigo }))).toBe("Jogadores");
  await aCadaPasso();
  // Cadastra, e a senha aparece uma vez, em qualquer cópia.
  const tela = await ir(time, m.web.hub, "/jogadores/cadastrar");
  const senha = provisoria(tela)!;
  await aCadaPasso();
  const feito = await ir(time, m.web.hub, "/jogadores/cadastrar", { ...escondidos(tela), nick: "river.tardio", entra_a: "sim", conta_a: "nova" });
  expect([titulo(feito), provisoria(feito)]).toEqual(["Cadastrado", senha]);
  for (let i = 0; i < 2; i++) expect(titulo(await m.ir(time, feito.url))).toBe("A senha já foi mostrada");
  // O jogador sai do sistema para o Hub, cria a senha e volta logado.
  const dele = new Navegador();
  const ida = await ir(dele, m.web.a, "/entrar");
  await aCadaPasso();
  const criar = await m.entrar(dele, "river.tardio", senha, new URL(ida.url).searchParams.get("next")!);
  expect(titulo(criar)).toBe("Crie a sua senha");
  await aCadaPasso();
  const dentro = await m.trocar(dele, { senha: NOVA, repetir: NOVA }, new URL(criar.url).searchParams.get("next")!);
  expect(dentro.texto).toContain("logado: ");
  for (let i = 0; i < 2; i++) {
    await aCadaPasso();
    expect((await ir(dele, m.web.a, "/")).texto).toContain("logado: ");
    expect(quemEsta((await ir(dele, m.web.hub, "/")).texto)).toBe("river.tardio");
    expect(titulo(await ir(time, m.web.hub, "/jogadores"))).toBe("Jogadores");
  }
  // Sair vale nas duas cópias, também para quem tivesse copiado o cookie.
  for (const [nav, base] of [[dele, m.web.a], [dele, m.web.hub], [time, m.web.hub]] as const) {
    const copiado = cookieDe(nav, base);
    expect(copiado).not.toBe("");
    await ir(nav, base, "/sair", {});
    expect(cookieDe(nav, base)).toBe("");
    for (let i = 0; i < 2; i++) {
      const t = await (await fetch(`${base}${base === m.web.hub ? "/conta" : "/"}`, { headers: { cookie: copiado }, redirect: "manual" })).text();
      expect(t).not.toMatch(/logado: |id="quem"/);
    }
  }
}

describe("duas cópias de cada servidor, um pedido em cada", { timeout: 90_000 }, () => {
  let m: MundoDasTelas;
  let registros: string[] = [];
  beforeAll(async () => {
    m = await subirMundo({ copias: 2 });
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => void registros.push(x.join(" ")));
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    m.fechar();
  });
  beforeEach(() => {
    registros = [];
    return m.limpar();
  });
  const post = (nav: Navegador, rota: string, formulario: Record<string, string> = {}, base = m.web.hub) => nav.ir(`${base}${rota}`, { metodo: "POST", formulario });
  /** Um pedido com o cookie deste navegador, sem que ele veja a resposta. */
  const comCookie = (nav: Navegador, rota: string, formulario?: Record<string, string>, base = m.web.hub) =>
    fetch(`${base}${rota}`, { method: formulario ? "POST" : "GET", headers: { cookie: cookieDe(nav, base) }, redirect: "manual", ...(formulario ? { body: new URLSearchParams(formulario) } : {}) });
  const guardadas = (tabela = "paginas_sessoes") => m.um<number>(m.H.db, `select count(*)::int from ${tabela}`);

  it("o percurso inteiro: equipe com código, cadastro, senha uma vez, criar a senha, ir ao sistema, sair", () => percurso(m));
  it("o mesmo com todas as cópias reiniciando a cada passo: ninguém é desconectado, nada se perde", () =>
    percurso(m, async () => {
      for (const papel of ["hub", "a"] as const) for (const i of [0, 1]) await m.reiniciar(papel, i);
    }));

  it("cinco senhas erradas acabam a sessão, contadas entre as cópias; o acerto no meio não zera o que já errou", async () => {
    await m.pessoa("ana_teste", { criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    const copiado = cookieDe(nav, m.web.hub);
    const tentar = (atual: string, senha = "curta") => post(nav, "/trocar-senha", { next: "/", atual, senha, repetir: senha });
    for (let i = 0; i < 3; i++) expect((await tentar(`errada-${i}`)).texto).toContain("A senha atual não confere.");
    expect((await tentar(CADASTRO)).texto).toContain("pelo menos 8 caracteres"); // certa, e a nova é que não serve
    expect((await tentar("errada-4")).texto).toContain("A senha atual não confere.");
    const fim = await tentar("errada-5");
    expect([fim.status, fim.texto.includes("Erros demais. Entre de novo.")]).toEqual([401, true]);
    for (let i = 0; i < 2; i++) expect((await fetch(`${m.web.hub}/conta`, { headers: { cookie: copiado }, redirect: "manual" })).headers.get("location")).toBe("/login?next=/conta");
    expect(await m.um(m.H.db, "select count(*)::int from auth.sessions")).toBe(0); // acabou também no Auth
  });
  it("cinco códigos errados, no Hub e no sistema: o mesmo", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    await post(nav, "/entrar-antigo", { identificador: "ana_teste", senha: CADASTRO }, m.web.a);
    for (const base of [m.web.hub, m.web.a]) {
      await post(nav, "/conta/duas-etapas/ligar", {}, base);
      const vistos: number[] = [];
      for (let i = 0; i < 5; i++) vistos.push((await post(nav, "/conta/duas-etapas/confirmar", { codigo: i === 2 ? "12" : "000000" }, base)).status);
      expect(vistos).toEqual([400, 400, 400, 400, 401]);
      expect((await comCookie(nav, "/conta/duas-etapas", undefined, base)).status).toBe(base === m.web.hub ? 302 : 401);
    }
  });
  it("vinte chutes ao mesmo tempo: só cinco chegam a ser conferidos, e o certo entre os que sobram não entra", async () => {
    await m.pessoa("ana_teste", { criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    const codigo = codigoDaChave(chaveDaPagina((await post(nav, "/conta/duas-etapas/ligar")).texto));
    let conferidos = 0;
    m.H.tropeco = (c) => (c.endsWith("/verify") && conferidos++, null);
    const errados = await Promise.all(Array.from({ length: 20 }, () => comCookie(nav, "/conta/duas-etapas/confirmar", { codigo: "000000" })));
    expect(conferidos).toBeLessThanOrEqual(5);
    expect(errados.filter((r) => r.status === 401).length).toBeGreaterThanOrEqual(15);
    expect((await comCookie(nav, "/conta/duas-etapas/confirmar", { codigo })).headers.get("location")).toBe("/conta/duas-etapas");
    expect((await comCookie(nav, "/conta/duas-etapas")).headers.get("location")).toBe("/login?next=%2Fconta%2Fduas-etapas");
  });

  it("quatro toques no mesmo botão, dois em cada cópia: um cadastro só, os quatro no mesmo resultado, e a senha para um", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const tela = await nav.ir(`${m.web.hub}/jogadores/cadastrar`);
    const f = { ...escondidos(tela), nick: "novo_teste", entra_a: "sim", conta_a: "nova" };
    const toques = await Promise.all([0, 1, 2, 3].map(() => comCookie(nav, "/jogadores/cadastrar", f)));
    const destinos = new Set(toques.map((r) => r.headers.get("location")));
    expect([...destinos][0]).toMatch(/^\/jogador\/senha\?entrega=/);
    expect(destinos.size).toBe(1);
    expect(await m.um(m.H.db, "select count(*)::int from auditoria where o_que = 'cadastro'")).toBe(1);
    const vistas = await Promise.all([0, 1, 2, 3].map(async () => (await comCookie(nav, [...destinos][0]!)).status));
    expect(vistas.sort()).toEqual([200, 410, 410, 410]);
  });
  it("a cópia que fazia o cadastro morre no meio: o segundo toque não o repete", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const f = { ...escondidos(await nav.ir(`${m.web.hub}/jogadores/cadastrar`)), nick: "novo_teste" };
    let chegou!: () => void;
    const noMeio = new Promise<void>((ok) => (chegou = ok));
    m.H.tropeco = (c) => (c.endsWith("/admin/users") ? (chegou(), new Promise<Response | null>(() => undefined)) : null); // nunca responde
    const primeiro = comCookie(nav, "/jogadores/cadastrar", f).then((r) => r.status);
    await noMeio;
    m.H.tropeco = null;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const segundo = comCookie(nav, "/jogadores/cadastrar", f);
      await vi.waitFor(async () => {
        vi.setSystemTime(Date.now() + 5_000); // a espera pelo outro toque acaba
        expect(await Promise.race([segundo.then((r) => r.status), new Promise((ok) => setTimeout(ok, 100, "esperando"))])).toBe(409);
      }, { timeout: 20_000 });
    } finally {
      vi.useRealTimers();
    }
    expect(await m.um(m.H.db, "select count(*)::int from pessoas where nick = 'novo_teste'")).toBe(0);
    expect(await primeiro).toBe(500); // o Auth não respondeu no prazo, e a página diz que não sabe
  });

  it("quem saiu numa cópia não volta por um pedido que estava em curso na outra", async () => {
    await m.pessoa("ana_teste", { criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    let saiu = false;
    m.H.tropeco = async (c) => {
      if (c.endsWith("/rpc/sessao_gravar") && !saiu) {
        saiu = true;
        await comCookie(nav, "/sair", {});
      }
      return null;
    };
    const atrasado = await comCookie(nav, "/login/google"); // grava na sessão, e a sessão acaba nesse instante
    expect([saiu, atrasado.headers.getSetCookie(), await guardadas()]).toEqual([true, [], 0]);
  });
  it("com o banco fora do ar a página pede para tentar de novo e não desconecta; quando ele volta, a pessoa segue de onde estava", async () => {
    await m.pessoa("ana_teste", { criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    m.H.tropeco = (c) => (c.includes("/rpc/sessao_") ? new Response("{}", { status: 503 }) : null);
    for (let i = 0; i < 2; i++) {
      const v = await nav.ir(`${m.web.hub}/conta`, { cabecalhos: { accept: "text/html" } });
      expect([v.status, titulo(v)]).toEqual([503, "Não consegui agora"]);
    }
    // Entrar também não finge que deu certo: sem onde guardar, não há cookie.
    const semBanco = await fetch(`${m.web.hub}/login`, { method: "POST", body: new URLSearchParams({ nick: "ana_teste", senha: CADASTRO }), redirect: "manual" });
    expect([semBanco.status, semBanco.headers.getSetCookie(), semBanco.headers.get("location")]).toEqual([503, [], null]);
    m.H.tropeco = null;
    expect(quemEsta((await nav.ir(`${m.web.hub}/conta`)).texto)).toBe("ana_teste");
  });
  it("quem lê o banco não vê token, senha nem cookie; e nenhuma chave de fora lê a tabela", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const senha = provisoria(await nav.ir(`${m.web.hub}/jogadores/cadastrar`))!;
    expect([await guardadas(), await guardadas("paginas_guardados")]).toEqual([1, 1]);
    const tudo = JSON.stringify([(await m.H.db.query("select * from paginas_sessoes")).rows, (await m.H.db.query("select * from paginas_guardados")).rows]);
    const numero = cookieDe(nav, m.web.hub).split("=")[1]!;
    for (const x of [senha, numero, "access_token", "time_teste"]) expect(tudo).not.toContain(x);
    for (const papel of ["anon", "authenticated"] as const) {
      expect((await como(m.H.db, papel, {}, "select * from paginas_sessoes")).erro).toMatch(/permission denied/);
      expect((await como(m.H.db, papel, {}, "select public.sessao_ler('x')")).erro).toMatch(/permission denied/);
    }
    await expect(m.H.db.transaction(async (tx) => { await tx.exec("set local role service_role"); await tx.query("select * from public.paginas_sessoes"); })).rejects.toThrow(/permission denied/);
  });
  it("visita sem cookie, robô e pedido entre servidores não criam linha; o que venceu sai na sessão seguinte", async () => {
    for (const rota of ["/", "/login", "/conta", "/nao-existe"]) expect((await fetch(`${m.web.hub}${rota}`, { redirect: "manual" })).headers.getSetCookie(), rota).toEqual([]);
    expect((await fetch(`${m.web.hub}/conta`, { headers: { cookie: `sid_hub=${"x".repeat(32)}` }, redirect: "manual" })).headers.get("location")).toBe("/login?next=/conta");
    expect(await guardadas()).toBe(0);
    await m.pessoa("ana_teste", { criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    await m.H.db.exec("update paginas_sessoes set vence_em = now() - interval '1 second'");
    expect((await comCookie(nav, "/conta")).headers.get("location")).toBe("/login?next=/conta");
    await m.entrar(new Navegador(), "ana_teste", CADASTRO);
    expect(await guardadas()).toBe(1);
  });
  it("a limpeza que qualquer navegador provoca roda uma vez a cada 10 segundos, somadas as cópias", async () => {
    let limpezas = 0;
    m.S.a.tropeco = (c) => (c.endsWith("/rpc/limpar_identidades_estranhas") && limpezas++, null);
    for (let i = 0; i < 4; i++) {
      const nav = new Navegador();
      await nav.ir(`${m.web.a}/entrar`, { pararEm: () => true });
      await nav.ir(`${m.web.a}/auth/retorno?code=x`);
    }
    expect(limpezas).toBe(1);
  });
});

describe("o mesmo percurso no pacote montado para a Vercel", { timeout: 90_000 }, () => {
  let m: MundoDasTelas;
  beforeAll(async () => {
    // As chaves do ensaio são curtas; a entrada da Vercel exige 16 caracteres.
    m = await subirMundo({ copias: 2, fabrica: await fabricaDaVercel(), chavesLongas: true, voltaDeVerdade: true });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    m.fechar();
  });
  it("duas cópias, sem relógio nenhum: o percurso inteiro, e os arquivos da página vêm do pacote", async () => {
    await percurso(m);
    for (const r of ["estilo.css", "tela.js", "anton.woff"]) expect((await fetch(`${m.web.hub}/recursos/${r}`)).status, r).toBe(200);
  });
  it("quem já consentiu entra de novo: o Auth devolve só o endereço de volta, e o Hub o reconhece", async () => {
    await m.limpar();
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova" } });
    const nav = new Navegador();
    const ida = await m.ir(nav, `${m.web.a}/entrar`);
    const primeira = await m.entrar(nav, "ana_teste", CADASTRO, new URL(ida.url).searchParams.get("next")!);
    expect(primeira.texto).toContain("logado: ");
    const consentimentos = () => m.um<number>(m.H.db, "select count(*)::int from auth.oauth_consents");
    expect(await consentimentos()).toBe(1);
    for (let i = 0; i < 2; i++) {
      await m.ir(nav, `${m.web.a}/sair`, { metodo: "POST", formulario: {} });
      expect((await nav.ir(`${m.web.a}/`)).texto).not.toContain("logado: ");
      const denovo = await m.ir(nav, `${m.web.a}/entrar`); // continua dentro do Hub: sem senha e sem nova pergunta
      expect(titulo(denovo), `volta ${i + 2}`).not.toBe("Sem acesso a este sistema");
      expect(denovo.texto).toContain("logado: ");
    }
    expect(await consentimentos()).toBe(1);
  });
  it("o que se faz depois termina antes da resposta: quando ela chega, o sistema já sabe", async () => {
    await m.limpar();
    const { nav } = await m.daEquipe("outro_time");
    const p = await m.pessoa("ana_teste", { criouSenha: true });
    const pedir = (rota: string, json: unknown) => nav.ir(`${m.web.hub}${rota}`, { metodo: "POST", json });
    expect((await pedir("/equipe/ligacoes", { pessoa_id: p.id, sistema: "a", a_criar: true })).status).toBe(201);
    expect((await pedir("/equipe/acessos", { pessoa_id: p.id, sistema: "a" })).status).toBe(201);
    expect(await m.um(m.H.db, "select count(*)::int from fila_avisos where pessoa_id = $1 and entregue_em is null", [p.id])).toBe(0);
    expect(await m.um(m.S.a.db, "select ativo from hub_estado where hub_sub = $1", [p.id])).toBe(true);
  });
});

describe("controle: cada cópia com a própria memória, como era antes", { timeout: 60_000 }, () => {
  it("o percurso se perde no primeiro pedido que cai na outra cópia", async () => {
    const m = await subirMundo({ copias: 2, sessao: "memoria" });
    try {
      await m.pessoa("ana_teste", { criouSenha: true });
      const v = await m.entrar(new Navegador(), "ana_teste", CADASTRO, "/conta");
      expect(quemEsta(v.texto)).toBeNull();
      await expect(percurso(m)).rejects.toThrow();
    } finally {
      m.fechar();
    }
  });
});
