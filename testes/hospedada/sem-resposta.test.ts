// O Supabase no limite de pedidos (429), com defeito (503) ou mudo não recusou ninguém. Em cada ponto em que uma página fala com
// ele: não diz que a pessoa errou, não a desconecta, não conta erro dela, e não conta a ninguém quem está cadastrado.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Navegador, quemEsta, type Visita } from "../../src/prova/navegador.ts";
import { CADASTRO, subirMundo, type MundoDasTelas } from "./mundo-das-telas.ts";
import { chaveDaPagina, codigoDaChave } from "./servidores.ts";

const FALA = /Não consegui agora/;
const ESPERE = /Espere um minuto e tente de novo\./;
const ACUSA = /incorretos|não confere|Erros demais|Sem acesso|Não ligou|venceu/;
const HTML = { accept: "text/html" };
const titulo = (v: Visita) => /<h1[^>]*>([^<]*)<\/h1>/.exec(v.texto)?.[1];
type Modo = 429 | 503 | "mudo";

describe.each<[Modo]>([[429], [503], ["mudo"]])("sem resposta do Supabase: %s", { timeout: 60_000 }, (modo) => {
  let m: MundoDasTelas;
  const deVerdade = globalThis.fetch;
  /** Pedido a este Supabase que tenha este trecho no endereço não é respondido, até `volta`. Devolve quantos foram. */
  let espiao: { mockRestore: () => void } | null = null;
  function some(api: string, trecho: string, vezes = Infinity): () => number {
    let n = 0;
    espiao = vi.spyOn(globalThis, "fetch").mockImplementation((u, i) => {
      if (!String(u).startsWith(api) || !String(u).includes(trecho) || n >= vezes) return deVerdade(u, i);
      n++;
      return modo === "mudo" ? Promise.reject(new TypeError("fetch failed")) : Promise.resolve(new Response("{}", { status: modo }));
    });
    return () => n;
  }
  const volta = () => (espiao?.mockRestore(), (espiao = null));
  beforeAll(async () => {
    m = await subirMundo({ copias: 2 });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    m.fechar();
  });
  beforeEach(() => m.limpar());
  afterEach(() => void volta());

  const post = (nav: Navegador, base: string, rota: string, formulario: Record<string, string> = {}) => m.ir(nav, `${base}${rota}`, { metodo: "POST", formulario, cabecalhos: HTML });
  const get = (nav: Navegador, base: string, rota: string) => m.ir(nav, `${base}${rota}`, { cabecalhos: HTML });
  /** 503, com a frase, sem acusar ninguém. */
  const soEspere = (v: Visita, onde: string) => {
    expect(v.status, onde).toBe(503);
    expect(v.texto, onde).toMatch(FALA);
    expect(v.texto, onde).toMatch(ESPERE);
    expect(v.texto, onde).not.toMatch(ACUSA);
  };
  /** Ana, com conta aberta no Sistema A, dentro dos dois (no A, pelo login de sempre). */
  async function dentro() {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    await post(nav, m.web.a, "/entrar-antigo", { identificador: "ana_teste", senha: CADASTRO });
    return nav;
  }
  const segueDentro = async (nav: Navegador) => {
    for (let i = 0; i < 2; i++) {
      expect(quemEsta((await get(nav, m.web.hub, "/conta")).texto)).toBe("ana_teste");
      expect((await get(nav, m.web.a, "/")).texto).toContain("logado: ");
    }
  };

  it("ao conferir quem é a pessoa: a página pede para esperar, e ela continua dentro", async () => {
    const nav = await dentro();
    for (const [api, trecho, base, rotas] of [
      [m.H.api, "/auth/v1/user", m.web.hub, ["/", "/conta", "/trocar-senha", "/conta/duas-etapas", "/jogadores"]],
      [m.H.api, "/rest/v1/pessoas", m.web.hub, ["/conta"]],
      [m.H.api, "/rpc/papel_em_vigor", m.web.hub, ["/jogadores"]],
      [m.S.a.api, "/auth/v1/user", m.web.a, ["/", "/ligar", "/conta/duas-etapas"]],
    ] as const) {
      some(api, trecho);
      for (const r of rotas) for (let i = 0; i < 2; i++) soEspere(await get(nav, base, r), `${trecho} em ${r}`);
      volta();
    }
    await segueDentro(nav);
  });

  it("na senha certa: não diz que está errada, guarda o nick, e não conta quem está cadastrado", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    const semNick = (v: Visita) => v.texto.replaceAll("ana_teste", "NICK").replaceAll("eva_teste", "NICK");
    for (const [api, trechos, base, rota, campo] of [
      [m.H.api, ["/token?grant_type=password", "/admin/users/", "/rest/v1/pessoas"], m.web.hub, "/login", "nick"],
      [m.S.a.api, ["/token?grant_type=password", "/admin/users/", "/rest/v1/perfis"], m.web.a, "/entrar-antigo", "identificador"],
    ] as const) {
      for (const emergencia of base === m.web.a ? [false, true] : [false]) {
        await m.reserva("a", emergencia);
        for (const trecho of trechos) {
          some(api, trecho);
          const existe = await post(new Navegador(), base, rota, { [campo]: "ana_teste", senha: CADASTRO });
          const naoExiste = await post(new Navegador(), base, rota, { [campo]: "eva_teste", senha: CADASTRO });
          volta();
          soEspere(existe, `${trecho} em ${rota}`);
          expect(existe.texto).toContain('value="ana_teste"');
          expect(existe.texto).not.toContain(CADASTRO);
          expect([naoExiste.status, semNick(naoExiste)], trecho).toEqual([503, semNick(existe)]);
        }
      }
      await m.reserva("a", false);
      const certa = await post(new Navegador(), base, rota, { [campo]: "ana_teste", senha: CADASTRO });
      expect(certa.texto).toMatch(/id="quem"/);
      expect((await post(new Navegador(), base, rota, { [campo]: "ana_teste", senha: "errada-1" })).status).toBe(401); // a recusa de verdade continua
    }
  });

  it("no código certo: não conta como erro, nem dez vezes seguidas; e o certo entra quando o Auth volta", async () => {
    const nav = await dentro();
    for (const [api, base] of [[m.H.api, m.web.hub], [m.S.a.api, m.web.a]] as const) {
      const codigo = codigoDaChave(chaveDaPagina((await post(nav, base, "/conta/duas-etapas/ligar")).texto));
      for (let i = 0; i < 3; i++) expect((await post(nav, base, "/conta/duas-etapas/confirmar", { codigo: "000000" })).status).toBe(400);
      for (const passo of ["/challenge", "/verify"]) {
        some(api, passo);
        for (let i = 0; i < 5; i++) soEspere(await post(nav, base, "/conta/duas-etapas/confirmar", { codigo }), passo);
        volta();
      }
      expect((await post(nav, base, "/conta/duas-etapas/confirmar", { codigo: "000000" })).status, "o quarto erro ainda é o quarto").toBe(400);
      expect((await post(nav, base, "/conta/duas-etapas/confirmar", { codigo })).status).toBe(200);
    }
    await segueDentro(nav);
  });
  it("a devolução tem fim: 20 por sessão. Depois disso a tentativa conta, e o limite de cinco volta a valer", async () => {
    const nav = await dentro();
    await post(nav, m.web.hub, "/conta/duas-etapas/ligar");
    const foram = some(m.H.api, "/challenge");
    for (let i = 0; i < 25; i++) soEspere(await post(nav, m.web.hub, "/conta/duas-etapas/confirmar", { codigo: "000000" }), `tentativa ${i + 1}`);
    expect(foram()).toBe(25);
    volta();
    const perguntou = some(m.H.api, "/challenge");
    const fim = await post(nav, m.web.hub, "/conta/duas-etapas/confirmar", { codigo: "000000" });
    expect([fim.status, fim.texto.includes("Erros demais"), perguntou()]).toEqual([401, true, 0]);
  });
  it("ao ligar o código e ao ver se já há um: espera, sem dizer que não deu nem oferecer ligar outro", async () => {
    const nav = await dentro();
    for (const [api, base] of [[m.H.api, m.web.hub], [m.S.a.api, m.web.a]] as const) {
      some(api, "/auth/v1/factors");
      soEspere(await post(nav, base, "/conta/duas-etapas/ligar"), "ligar");
      volta();
    }
    // No Hub, a página pergunta duas vezes: quem é, e se há celular. A segunda é que falha.
    let vez = 0;
    m.H.tropeco = (c) => (c === "/auth/v1/user" && ++vez === 2 ? new Response("{}", { status: modo === "mudo" ? 502 : modo }) : null);
    soEspere(await get(nav, m.web.hub, "/conta/duas-etapas"), "ver");
    m.H.tropeco = null;
    await segueDentro(nav);
  });

  it("na volta da entrada: o código não se perde, e recarregar a mesma página termina", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    const nav = new Navegador();
    const ida = await get(nav, m.web.a, "/entrar");
    some(m.S.a.api, "grant_type=pkce");
    const parou = await m.entrar(nav, "ana_teste", CADASTRO, new URL(ida.url).searchParams.get("next")!);
    expect([parou.status, new URL(parou.url).pathname]).toEqual([503, "/auth/retorno"]);
    volta();
    const v = await get(nav, m.web.a, parou.url.replace(m.web.a, ""));
    expect(titulo(v)).toBe("Não entrou"); // chegou a conferir: agora é a virada que pede a senha nova, e não o código que venceu
    expect(v.texto).toContain("falta criar a senha nova no Hub");
    // E se a conta não pôde ser conferida depois do código, a página também só pede para esperar.
    some(m.S.a.api, "/auth/v1/user");
    soEspere(await get(nav, m.web.a, "/entrar"), "conferir a entrada");
  });
  it("no consentimento: falha ao ler o acesso não vira 'sem acesso', nem recusa a entrada por ela", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova" } });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    const consentiu = vi.fn();
    m.H.tropeco = (c, corpo) => (c.endsWith("/consent") && consentiu(corpo.action), null);
    for (const trecho of ["/rest/v1/acessos", "/oauth/authorizations/"]) {
      some(m.H.api, trecho);
      const v = await get(nav, m.web.a, "/entrar");
      expect([v.status, ACUSA.test(v.texto)], trecho).toEqual([503, false]);
      expect(v.texto, trecho).toMatch(ESPERE);
      volta();
    }
    expect(consentiu).not.toHaveBeenCalled();
    expect((await get(nav, m.web.a, "/entrar")).texto).toContain("logado: ");
  });
  it("ao sair: daqui a pessoa sai sempre, e a página diz que os outros aparelhos ficaram", async () => {
    const nav = await dentro();
    for (const [api, base] of [[m.H.api, m.web.hub], [m.S.a.api, m.web.a]] as const) {
      some(api, "/logout");
      const v = await post(nav, base, "/sair");
      expect([v.status, titulo(v)]).toEqual([503, "Você saiu só daqui"]);
      volta();
      expect((await get(nav, base, base === m.web.hub ? "/conta" : "/")).texto).not.toMatch(/id="quem"/);
    }
  });
});

describe("dois toques em Confirmar, um em cada cópia", { timeout: 60_000 }, () => {
  let m: MundoDasTelas;
  beforeAll(async () => {
    m = await subirMundo({ copias: 2 });
  }, 90_000);
  afterAll(() => m.fechar());
  beforeEach(() => m.limpar());

  /** Em que ponto do primeiro toque o outro chega inteiro. "acerta": o outro acerta antes, e o Auth recusa o código já usado. */
  it.each([["/rpc/sessao_tentar", 0, "Sua entrada mudou. Entre de novo."], ["/verify", 0, "Sua entrada mudou. Entre de novo."], ["/verify", 4, "Erros demais. Entre de novo."]] as const)("o outro chega em %s, com %i erros antes: quem acertou continua dentro, e o outro toque não encerra nada", async (onde, erros, frase) => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    for (const [p, base, rota, form] of [[m.H, m.web.hub, "/login", { nick: "ana_teste", senha: CADASTRO, next: "/" }], [m.S.a, m.web.a, "/entrar-antigo", { identificador: "ana_teste", senha: CADASTRO }]] as const) {
      const nav = new Navegador();
      const post = (r: string, formulario: Record<string, string>) => m.ir(nav, `${base}${r}`, { metodo: "POST", formulario });
      await post(rota, { ...form });
      const codigo = codigoDaChave(chaveDaPagina((await post("/conta/duas-etapas/ligar", {})).texto));
      for (let i = 0; i < erros; i++) expect((await post("/conta/duas-etapas/confirmar", { codigo: "000000" })).status).toBe(400);
      const cookie = [...(nav as unknown as { cookies: Map<string, Map<string, string>> }).cookies.get(new URL(base).host)!].map(([n, v]) => `${n}=${v}`).join("; ");
      const toque = () => fetch(`${base}/conta/duas-etapas/confirmar`, { method: "POST", headers: { cookie }, body: new URLSearchParams({ codigo }), redirect: "manual" });
      // Um toque para no meio; o outro chega inteiro nesse intervalo.
      let outro: Response | null = null;
      let vezes = 0;
      p.tropeco = async (c) => {
        if (!c.endsWith(onde) || ++vezes !== 1) return null;
        outro = await toque();
        return onde === "/verify" && erros === 0 ? new Response('{"error_code":"mfa_verification_failed"}', { status: 422 }) : null; // o Auth não aceita o mesmo código duas vezes
      };
      const parado = await toque();
      p.tropeco = null;
      const [certo, barrado] = parado.status === 302 ? [parado, outro!] : [outro!, parado];
      expect(certo.status).toBe(302);
      const novo = certo.headers.getSetCookie()[0]!.split(";")[0]!;
      expect([barrado.status, barrado.headers.getSetCookie()]).toEqual([401, []]); // nem toca no cookie: seria o da entrada nova
      expect(await barrado.text()).toContain(frase);
      // E o que chega depois de tudo terminar vai para a página, que já recebe o cookie novo.
      const tarde = await toque();
      expect([tarde.status, tarde.headers.getSetCookie(), tarde.headers.get("location")]).toEqual([302, [], "/conta/duas-etapas"]);
      const depois = await (await fetch(`${base}${base === m.web.hub ? "/conta" : "/"}`, { headers: { cookie: novo }, redirect: "manual" })).text();
      expect(depois).toMatch(/id="quem"/);
      expect(await m.um(p.db, "select count(*)::int from auth.sessions")).toBe(1); // nada foi encerrado no Auth
    }
  });
});
