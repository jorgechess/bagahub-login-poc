// O comando com que o dono prepara o ensaio: o que ele pede, o que cadastra, onde ele pode parar, e que nenhum segredo aparece na
// tela nem fica copiado. O teclado passa pelo mesmo leitor de verdade; o Supabase e a área de transferência são de mentira.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { hashDaChave } from "../../src/lib/regras.ts";
import { montarDoAmbiente } from "../../src/vercel/ambiente.ts";
import { NUMERO_DA_PRIMEIRA, rodar, type Enderecos } from "../../src/vercel/ensaio.ts";
import { bancoDoHub } from "../sql/apoio.ts";

// Montados em pedaços: a busca de segredos recusa um endereço de projeto escrito por extenso.
const banco = (letra: string) => `${letra.repeat(20)}.supabase.co`;
const [H, S] = [banco("h"), banco("s")];
const E: Enderecos = { hub: `https://${H}`, "hub-publica": "sb_publishable_hub", "hub-pagina": "https://p-hub.vercel.app/", sistema: `https://${S}`, "sistema-publica": "sb_publishable_sis", "sistema-pagina": "https://p-sis.vercel.app" };
const [HUB, SIS] = ["mentira_do_hub", "mentira_do_sis"].map((x) => ["sb", "secret", x].join("_")) as [string, string];
const DO_CLIENTE = "segredo-do-cliente-de-mentira";
const ANTIGA = ["eyJ" + "h".repeat(20), "p".repeat(40), "a".repeat(30)].join("."); // a forma da chave service_role antiga
const DA_PESSOA = "a lista de compras da pessoa";
type Obj = Record<string, string>;

const pasta = mkdtempSync(join(tmpdir(), "ensaio-"));
const LISTA = join(pasta, "proibidos.txt");
writeFileSync(LISTA, `# de verdade\n${"p".repeat(20)}\n`);
afterAll(() => rmSync(pasta, { recursive: true, force: true }));
afterEach(() => void vi.restoreAllMocks());

/** Os dois projetos, com memória: o segundo cadastro igual é recusado, como no Auth de verdade (v2.200.0). */
function supabase() {
  const p = {
    provedor: false, conta: null as Obj | null, pessoas: [] as { id: string; trocar_senha: boolean }[], perfis: [] as Obj[],
    pedidos: [] as { url: string; metodo: string; corpo: Record<string, unknown> }[], modos: new Set<unknown>(),
    /** Muda a resposta do pedido de número n (a partir de 1). */
    no: (_n: number, responder: () => Response): Response | Promise<Response> => responder(),
  };
  let n = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => {
    const url = new URL(String(u));
    p.modos.add(i?.redirect);
    const metodo = i?.method ?? "GET";
    const corpo = i?.body ? (JSON.parse(String(i.body)) as Record<string, unknown>) : {};
    return p.no(++n, () => {
      if (new Headers(i?.headers).get("apikey") !== (url.host === H ? HUB : url.host === S ? SIS : null)) return new Response("{}", { status: 401 });
      if (metodo === "GET") return Response.json(url.host === H ? p.pessoas : p.perfis);
      p.pedidos.push({ url: url.host + url.pathname, metodo, corpo });
      const rota = url.pathname;
      if (rota.endsWith("/oauth/clients")) return Response.json({ client_id: "cliente-1", client_secret: DO_CLIENTE });
      if (metodo === "DELETE") {
        const havia = rota.includes("/custom-providers/") ? p.provedor : p.conta?.id === rota.split("/").at(-1);
        if (rota.includes("/custom-providers/")) p.provedor = false;
        else if (havia) [p.conta, p.pessoas] = [null, []];
        return havia ? new Response(null, { status: 204 }) : new Response("{}", { status: 404 });
      }
      if (rota.endsWith("/custom-providers")) {
        if (p.provedor) return new Response("{}", { status: 400 });
        p.provedor = true;
      }
      if (rota.endsWith("/admin/users")) {
        if (p.conta) return new Response("{}", { status: 422 });
        p.conta = corpo as Obj;
      }
      if (rota.endsWith("/pessoas")) {
        if (p.pessoas.length > 0) return new Response("{}", { status: 409 });
        p.pessoas = [{ id: String(corpo.id), trocar_senha: true }];
      }
      return Response.json([{}]);
    });
  });
  return p;
}

/** Uma pessoa sentada na frente do comando. */
function sentar(op: { e?: Partial<Enderecos>; argumentos?: string[]; lista?: string } = {}) {
  const entrada = new PassThrough();
  const saida = Object.assign(new PassThrough(), { isTTY: true, columns: 200 }); // como numa janela: assim o Ctrl+C chega como tecla
  const sinais = new EventEmitter();
  const t = {
    entrada, sinais, tela: "", copiado: DA_PESSOA, escritos: [] as string[],
    area: { ler: () => t.copiado, escrever: (x: string) => void (t.escritos.push(x), (t.copiado = x)) },
    /** Espera aparecer na tela, dali para a frente. */
    async ate(texto: string) {
      await vi.waitFor(() => expect(t.tela.slice(visto)).toContain(texto), { timeout: 3000, interval: 1 });
      visto = t.tela.length;
    },
    enter: (escrito = "") => void entrada.write(`${escrito}\r`),
    fim: null as unknown as Promise<0 | 1>,
  };
  let visto = 0;
  saida.on("data", (d) => (t.tela += String(d)));
  const argumentos = op.argumentos ?? Object.entries({ ...E, ...op.e }).flatMap(([n, v]) => [`--${n}`, v]);
  t.fim = rodar(argumentos, { ler: () => t.area.ler(), escrever: (x) => t.area.escrever(x) }, op.lista ?? LISTA, entrada, saida, sinais);
  return t;
}
type Mesa = ReturnType<typeof sentar>;

/** O caminho certo, ponto a ponto: o que se espera na tela, e o que a pessoa faz ali. */
const PONTOS: { nome: string; tela: string; prepara?: (t: Mesa) => void; escreve?: string }[] = [
  { nome: "na confirmação dos endereços", tela: "Escreva sim", escreve: "sim" },
  { nome: "com a chave do Hub copiada", tela: "Abra o projeto do Hub", prepara: (t) => (t.copiado = ` ${HUB}\r\n`) },
  { nome: "com a chave do sistema copiada", tela: "Abra o projeto do sistema", prepara: (t) => (t.copiado = SIS) },
  { nome: "com o texto do Hub copiado", tela: "O texto do Hub" },
  { nome: "com o texto do sistema copiado", tela: "O texto do sistema" },
];
async function andar(t: Mesa, ate = PONTOS.length) {
  for (const p of PONTOS.slice(0, ate)) {
    await t.ate(p.tela);
    p.prepara?.(t);
    t.enter(p.escreve);
  }
}
/** Tudo o que é segredo: as chaves, o do cliente e os sorteados que foram para os textos. */
const segredos = (t: Mesa) => [HUB, SIS, DO_CLIENTE, ...t.escritos.flatMap((x) => [...x.matchAll(/^(?:SESSAO_CHAVE|HUB_CHAVE|HUB_SEGREDO)='(.*)'$/gm)].map((m) => m[1]!))];
function nadaVazou(t: Mesa) {
  for (const s of [...segredos(t), ANTIGA]) expect([t.tela.includes(s), t.copiado.includes(s)]).toEqual([false, false]);
  expect(t.tela).toContain("Windows + V");
}
/** O que a Vercel guardaria do texto colado. */
const lido = (texto: string): Obj => Object.fromEntries(texto.split("\n").map((l) => { const [, n, v] = /^([A-Z_]+)='(.*)'$/.exec(l)!; return [n!, v!]; }));

describe("preparar o ensaio", () => {
  it("duas chaves copiadas, dois textos para colar: com eles os dois servidores sobem, e um conhece o outro", async () => {
    const p = supabase();
    const t = sentar();
    await andar(t);
    expect(await t.fim).toBe(0);
    const textos = t.escritos.filter((x) => x.trim() !== "");
    expect(textos).toHaveLength(2);
    const [hub, sis] = textos.map(lido) as [Obj, Obj];
    for (const v of [hub, sis]) expect(() => montarDoAmbiente((n) => v[n])).not.toThrow();
    const sistemas = JSON.parse(hub.HUB_SISTEMAS!) as { a: Obj };
    expect(sistemas.a).toEqual({ web: "https://p-sis.vercel.app", api: `https://${S}`, segredo: sis.HUB_SEGREDO });
    expect(hub.SESSAO_CHAVE).not.toBe(sis.SESSAO_CHAVE);
    expect(Object.values(sis)).not.toContain(HUB); // o Hub não leva a chave do sistema, nem o contrário
    expect(Object.values(hub)).not.toContain(SIS);
    // No banco do Hub fica só o resumo da chave do sistema.
    const linha = p.pedidos.find((x) => x.url.endsWith("/rest/v1/sistemas"))!.corpo;
    expect(linha).toMatchObject({ id: "a", client_id: "cliente-1", chave_hash: hashDaChave(sis.HUB_CHAVE!) });
    expect(JSON.stringify(linha)).not.toContain(sis.HUB_CHAVE);
    expect(p.pedidos.find((x) => x.url === `${H}/auth/v1/admin/oauth/clients`)!.corpo.redirect_uris).toEqual([`https://${S}/auth/v1/callback`]);
    expect(p.pedidos.find((x) => x.url === `${S}/auth/v1/admin/custom-providers`)!.corpo).toMatchObject({ issuer: `https://${H}/auth/v1`, client_secret: DO_CLIENTE });
    // A primeira pessoa nasce jogadora, tendo de criar a própria senha. A provisória dela é a única senha na tela.
    expect(p.pedidos.at(-1)).toEqual({ url: `${H}/rest/v1/pessoas`, metodo: "POST", corpo: { id: NUMERO_DA_PRIMEIRA, nick: "dono.ensaio", papel_hub: "nenhum", trocar_senha: true } });
    expect(t.tela).toContain(`senha provisória ${p.conta!.password}.`);
    expect([...p.modos]).toEqual(["manual"]); // nenhum pedido segue redirecionamento com a chave junto
    expect(segredos(t)).toHaveLength(7);
    nadaVazou(t);
  });
});

describe("a área de transferência", () => {
  it("cada chave sai da área logo depois de lida, antes de qualquer pedido à internet", async () => {
    const p = supabase();
    const t = sentar();
    const naHora: string[] = [];
    p.no = (_n, responder) => (naHora.push(t.copiado), responder());
    await andar(t, 3);
    await t.ate("O texto do Hub");
    expect(naHora.length).toBeGreaterThan(2);
    for (const x of naHora) expect(x).not.toContain("sb_secret_");
    t.entrada.end();
    await t.fim;
  });
  it("o que não é a chave fica como estava, e não aparece na tela", async () => {
    supabase();
    const t = sentar();
    await andar(t, 1);
    await t.ate("Abra o projeto do Hub");
    t.enter();
    await t.ate("não é uma chave secreta");
    expect([t.copiado, t.escritos]).toEqual([DA_PESSOA, []]);
    t.entrada.write("\x03");
    expect(await t.fim).toBe(1);
    expect([t.copiado, t.escritos]).toEqual([DA_PESSOA, []]);
    expect(t.tela).not.toContain(DA_PESSOA);
  });
  it("a chave do projeto trocado também sai, e é pedida de novo", async () => {
    supabase();
    const t = sentar();
    await andar(t, 1);
    await t.ate("Abra o projeto do Hub");
    t.copiado = SIS;
    t.enter();
    await t.ate("Essa chave não abriu o projeto do Hub (resposta 401)");
    expect(t.copiado).toBe(" ");
    t.copiado = HUB;
    t.enter();
    await t.ate("Abra o projeto do sistema");
    t.sinais.emit("SIGTERM");
    await t.fim;
    nadaVazou(t);
  });

  it("a chave do formato antigo é recusada com a frase dela, sai da área e não aparece na tela", async () => {
    supabase();
    const t = sentar();
    await andar(t, 1);
    await t.ate("Abra o projeto do Hub");
    t.copiado = ` ${ANTIGA}\r\n`;
    t.enter();
    await t.ate("Copie a chave secreta do projeto do Hub");
    expect(t.tela).toContain("Essa é a chave do formato antigo. Já a apaguei daqui. Copie a que começa por sb_secret_.");
    expect(t.copiado).toBe(" ");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    t.copiado = HUB;
    t.enter();
    await t.ate("Abra o projeto do sistema"); // e a certa, em seguida, serve
    t.entrada.end();
    await t.fim;
    nadaVazou(t);
  });
  it("parou com a chave do formato antigo copiada, sem apertar Enter: ela sai", async () => {
    supabase();
    const t = sentar();
    await andar(t, 1);
    await t.ate("Abra o projeto do Hub");
    t.copiado = ANTIGA;
    t.entrada.write("\x03");
    expect(await t.fim).toBe(1);
    expect(t.copiado).toBe(" ");
    nadaVazou(t);
  });
  it.each(["HUB_CHAVE", "SESSAO_CHAVE", "HUB_SEGREDO", "SUPABASE_SECRETA"])("copiou à mão só um pedaço do texto da Vercel (%s): a linha, o valor ou parte dele saem", async (nome) => {
    for (const parte of [(l: string) => l, (l: string) => l.split("'")[1]!, (l: string) => l.split("'")[1]!.slice(-14)]) {
      supabase();
      const t = sentar();
      await andar(t, 4);
      await t.ate("O texto do sistema");
      const pedaco = parte(t.copiado.split("\n").find((l) => l.startsWith(`${nome}=`))!);
      t.copiado = pedaco;
      t.entrada.write("\x03");
      expect(await t.fim).toBe(1);
      expect(t.copiado).toBe(" ");
      expect(t.tela).not.toContain(pedaco);
      nadaVazou(t);
      vi.restoreAllMocks();
    }
  });
  it("o que está no texto da Vercel e não é segredo, como um endereço, fica copiado", async () => {
    supabase();
    const t = sentar();
    await andar(t, 4);
    await t.ate("O texto do sistema");
    t.copiado = "ENDERECO='https://p-sis.vercel.app'";
    t.entrada.write("\x03");
    await t.fim;
    expect(t.copiado).toBe("ENDERECO='https://p-sis.vercel.app'");
  });

  const PARADAS: [string, (t: Mesa) => void][] = [
    ["Ctrl+C", (t) => void t.entrada.write("\x03")],
    ["entrada fechada", (t) => void t.entrada.end()],
    ...["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"].map((s): [string, (t: Mesa) => void] => [s, (t) => void t.sinais.emit(s)]),
  ];
  for (const [i, ponto] of PONTOS.entries())
    it.each(PARADAS)(`parou ${ponto.nome}: %s`, async (_nome, parar) => {
      supabase();
      const t = sentar();
      await andar(t, i);
      await t.ate(ponto.tela);
      ponto.prepara?.(t);
      if (i > 0) expect(t.copiado).toContain("sb_secret_"); // há mesmo o que limpar
      parar(t);
      expect(await t.fim).toBe(1);
      expect(t.tela).toContain("PAREI: o comando foi interrompido");
      nadaVazou(t);
      if (i === 0) expect(t.copiado).toBe(DA_PESSOA);
    });
  it("Ctrl+C com um pedido no ar: para na hora, e a resposta atrasada não copia mais nada", async () => {
    const p = supabase();
    const t = sentar();
    let soltar = () => {};
    // O 6º é o último pedido antes do texto do Hub.
    p.no = (n, responder) => (n === 6 ? new Promise((ok) => (soltar = () => ok(responder()))) : responder());
    await andar(t, 3);
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(6));
    t.entrada.write("\x03");
    expect(await t.fim).toBe(1);
    soltar();
    await new Promise((ok) => setTimeout(ok, 50));
    expect(t.escritos.join("")).not.toContain("sb_secret_");
    nadaVazou(t);
  });
  it("área ocupada por outro programa: tenta de novo; se não der, avisa em vez de dizer que limpou", async () => {
    for (const falhas of [2, Infinity]) {
      supabase();
      const t = sentar();
      await andar(t, 1);
      await t.ate("Abra o projeto do Hub");
      t.copiado = HUB;
      let n = 0;
      const escrever = t.area.escrever;
      t.area.escrever = (x) => {
        if (++n <= falhas) throw new Error(`falha com ${HUB}`);
        escrever(x);
      };
      t.enter();
      if (falhas === 2) {
        await t.ate("Abra o projeto do sistema");
        t.entrada.end();
        await t.fim;
        nadaVazou(t);
      } else {
        expect(await t.fim).toBe(1);
        expect(t.tela).toContain("ATENÇÃO: não consegui limpar");
        expect(t.tela).not.toContain("Conferi o texto");
        expect(t.tela).not.toContain(HUB);
      }
      vi.restoreAllMocks();
    }
  });
  it("área que nem se deixa ler: para, limpa assim mesmo e não mostra o erro original", async () => {
    supabase();
    const t = sentar();
    await andar(t, 1);
    await t.ate("Abra o projeto do Hub");
    t.copiado = HUB;
    let n = 0;
    t.area.ler = () => {
      if (++n <= 2) throw new Error(`falha com ${HUB}`);
      return t.copiado;
    };
    t.enter();
    expect(await t.fim).toBe(1);
    expect(t.tela).toContain("PAREI: não consegui usar a área de transferência");
    nadaVazou(t);
  });
});

describe("os endereços", () => {
  const naoServe: [string, Partial<Enderecos>, RegExp][] = [
    ["http", { hub: `http://${H}` }, /--hub não é/],
    ["outro site", { hub: "https://hub.exemplo.test" }, /--hub não é/],
    ["código curto", { sistema: `https://${"s".repeat(19)}.supabase.co` }, /--sistema não é/],
    ["maiúscula", { hub: `https://${"H".repeat(20)}.supabase.co` }, /--hub não é/],
    ["final emendado", { hub: `https://${H}.exemplo.test` }, /--hub não é/],
    ["usuário", { hub: `https://${H}@exemplo.test` }, /--hub não é/],
    ["usuário antes", { hub: `https://alguem@${H}` }, /--hub não é/],
    ["porta", { sistema: `https://${S}:8443` }, /--sistema não é/],
    ["caminho", { hub: `https://${H}/rest` }, /--hub não é/],
    ["pergunta", { hub: `https://${H}/?a=1` }, /--hub não é/],
    ["linha a mais", { hub: `https://${H}\n` }, /--hub não é/],
    ["página fora da Vercel", { "hub-pagina": "https://p-hub.exemplo.test" }, /--hub-pagina não é/],
    ["página emendada", { "sistema-pagina": "https://p-sis.vercel.app.exemplo.test" }, /--sistema-pagina não é/],
    ["página com porta", { "sistema-pagina": "https://p-sis.vercel.app:444" }, /--sistema-pagina não é/],
    ["página com caminho", { "hub-pagina": "https://p-hub.vercel.app/login" }, /--hub-pagina não é/],
    ["mesmo banco", { sistema: `https://${H}/` }, /mesmo endereço/],
    ["mesma página", { "sistema-pagina": "https://p-hub.vercel.app" }, /mesmo endereço/],
    ["projeto proibido no Hub", { hub: `https://${banco("p")}` }, /--hub é um projeto de verdade/],
    ["projeto proibido no sistema", { sistema: `https://${banco("p")}` }, /--sistema é um projeto de verdade/],
  ];
  it.each(naoServe)("recusa antes de pedir qualquer coisa: %s", async (_nome, e, motivo) => {
    supabase();
    const t = sentar({ e });
    expect(await t.fim).toBe(1);
    expect(t.tela).toMatch(motivo);
    expect(t.tela).toMatch(/PAREI: .*Nada foi mudado/);
    expect(t.tela).not.toContain("aperte Enter");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it("mostra os quatro e só segue com sim: antes dele, nem lê a área nem fala com ninguém", async () => {
    supabase();
    const t = sentar();
    const ler = vi.fn(() => t.copiado);
    t.area.ler = ler;
    await t.ate("Escreva sim");
    for (const x of [`https://${H}`, `https://${S}`, "https://p-hub.vercel.app", "https://p-sis.vercel.app"]) expect(t.tela).toContain(x);
    t.enter(); // Enter sem nada escrito: pergunta de novo
    await t.ate("Escreva sim");
    expect(ler).not.toHaveBeenCalled();
    t.enter("não");
    expect(await t.fim).toBe(1);
    expect(t.tela).toContain("PAREI: você não confirmou os endereços. Nada foi mudado.");
    expect(t.tela).not.toContain("Abra o projeto");
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(t.copiado).toBe(DA_PESSOA);
  });
  it("sem a lista de proibidos, ou com ela vazia: avisa e segue pedindo o sim. Com ela, não avisa", async () => {
    const vazia = join(pasta, "vazia.txt");
    writeFileSync(vazia, "# nada\n");
    for (const [lista, avisa] of [[join(pasta, "nao-existe.txt"), true], [vazia, true], [LISTA, false]] as const) {
      supabase();
      const t = sentar({ lista });
      await t.ate("Escreva sim");
      expect(t.tela.includes("AVISO: não achei a lista")).toBe(avisa);
      t.enter("SIM");
      await t.ate("Abra o projeto do Hub");
      t.entrada.end();
      await t.fim;
      vi.restoreAllMocks();
    }
  });
  it("comando cortado, ou com um pedaço a mais: diz o que falta, e não repete o que veio", async () => {
    const falta = sentar({ argumentos: ["--hub", E.hub] });
    expect(await falta.fim).toBe(1);
    expect(falta.tela).toMatch(/PAREI: falta no comando: --hub-publica, .*--sistema-pagina/);
    const sobra = sentar({ argumentos: [HUB] });
    expect(await sobra.fim).toBe(1);
    expect(sobra.tela).toContain("PAREI: o comando veio com um pedaço a mais");
    nadaVazou(sobra);
  });
});

describe("parou no meio e repetiu", () => {
  it("projeto com gente dentro: para antes de mudar qualquer coisa", async () => {
    const dentro: ((p: ReturnType<typeof supabase>) => void)[] = [
      (p) => (p.pessoas = [{ id: "outra", trocar_senha: true }]),
      (p) => (p.pessoas = [{ id: NUMERO_DA_PRIMEIRA, trocar_senha: false }]), // a do ensaio, que já entrou
      (p) => (p.pessoas = [{ id: NUMERO_DA_PRIMEIRA, trocar_senha: true }, { id: "outra", trocar_senha: true }]),
      (p) => (p.perfis = [{ id: "x" }]),
    ];
    for (const [i, por] of dentro.entries()) {
      const p = supabase();
      por(p);
      const t = sentar();
      await andar(t, i < 3 ? 2 : 3);
      expect(await t.fim).toBe(1);
      expect(t.tela).toMatch(/PAREI: .*já tem gente cadastrada.*Nada foi mudado/);
      expect(p.pedidos).toEqual([]);
      nadaVazou(t);
      vi.restoreAllMocks();
    }
  });

  const PEDIDOS = ["ler o Hub", "ler o sistema", "criar o cliente", "gravar o sistema", "tirar o cadastro antigo", "cadastrar o Hub", "tirar a conta antiga", "criar a primeira pessoa", "gravar a primeira pessoa"];
  const caiu = () => Promise.reject(new TypeError(`fetch failed ${HUB}`));
  const FALHAS: [string, (responder: () => Response) => Response | Promise<Response>, RegExp][] = [
    ["a internet caiu antes de chegar", caiu, /PAREI: não consegui falar com o projeto (do Hub|do sistema): a internet caiu/],
    ["chegou, mas a resposta se perdeu", (responder) => (responder(), caiu()), /PAREI: não consegui falar com o projeto (do Hub|do sistema): a internet caiu/],
    ["o Supabase respondeu erro", () => new Response("{}", { status: 500 }), /PAREI: .*\(resposta 500\)\. Pode colar o mesmo comando de novo/],
  ];
  for (const [i, qual] of PEDIDOS.entries())
    for (const [nome, falhar, mensagem] of FALHAS) {
      if (i < 2 && nome === "o Supabase respondeu erro") continue; // na leitura, o erro pede a chave de novo
      it(`${nome}, ao ${qual}: para limpo, e repetir o mesmo comando termina`, async () => {
        const p = supabase();
        p.no = (n, responder) => (n === i + 1 ? falhar(responder) : responder());
        const t = sentar();
        await andar(t, i === 0 ? 2 : i < 6 ? 3 : 5);
        expect(await t.fim).toBe(1);
        expect(t.tela).toMatch(mensagem);
        nadaVazou(t);
        const outra = sentar();
        await andar(outra);
        expect(await outra.fim).toBe(0);
        expect(outra.tela).toContain(`senha provisória ${p.conta!.password}.`); // a senha mostrada é a que vale
        expect(p.pessoas).toEqual([{ id: NUMERO_DA_PRIMEIRA, trocar_senha: true }]);
        nadaVazou(outra);
      });
    }

  it("no banco do Hub de verdade: a senha não se troca por fora, mas a conta sai com a linha dela e pode ser refeita", async () => {
    const db = await bancoDoHub();
    const criar = async () => {
      await db.query("insert into auth.users (id, email, encrypted_password) values ($1, 'primeira@exemplo.test', 'x')", [NUMERO_DA_PRIMEIRA]);
      await db.query("insert into pessoas (id, nick, papel_hub, trocar_senha) values ($1, 'dono.ensaio', 'nenhum', true)", [NUMERO_DA_PRIMEIRA]);
    };
    await criar();
    await expect(db.query("update auth.users set encrypted_password = 'y' where id = $1", [NUMERO_DA_PRIMEIRA])).rejects.toThrow(/só é trocada pela página/);
    await db.query("delete from auth.users where id = $1", [NUMERO_DA_PRIMEIRA]);
    expect((await db.query("select 1 from pessoas")).rows).toEqual([]);
    await criar();
    await db.close();
  }, 90_000);
});
