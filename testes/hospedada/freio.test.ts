// O freio por endereço de quem visita, em duas cópias de cada servidor. O pacote é o da Vercel, a borda dela é imitada (troca
// o cabeçalho do endereço pelo de quem se conectou), e o Auth tem o limite dele: 30 de uma vez, para TODOS os pedidos juntos,
// porque na Vercel todos saem do mesmo lugar. Que a borda de verdade faça essa troca, só a Vercel mostra.
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Navegador } from "../../src/prova/navegador.ts";
import { CABEM, MUITAS, criarFreio, redeDe } from "../../src/web/freio.ts";
import { bancoDoHub, como, migracaoDoFreio } from "../sql/apoio.ts";
import { fabricaDaVercel } from "./fabrica-da-vercel.ts";
import { CADASTRO, subirMundo, type MundoDasTelas } from "./mundo-das-telas.ts";

const [X, Y] = ["203.0.113.7", "198.51.100.20"]; // quem insiste, e outra pessoa
const DE_FORA = { "x-forwarded-for": "192.0.2.1", "x-real-ip": "192.0.2.2", "x-vercel-forwarded-for": "192.0.2.3" };

/** O limite do Auth, somando todos: 30 de uma vez. O que ele repõe em segundos de teste não conta. */
function limiteDoAuth(s: MundoDasTelas["H"], rota = /\/auth\/v1\/token$/) {
  const v = { chegaram: 0, recusou: 0 };
  s.tropeco = (caminho) => (rota.test(caminho) && ++v.chegaram > 30 ? (v.recusou++, new Response("{}", { status: 429 })) : null);
  return v;
}
const enviar = (url: string, de: string, formulario: Record<string, string>, cab: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { ...cab, "x-teste-endereco": de }, body: new URLSearchParams(formulario), redirect: "manual" });
const abrir = (url: string, de: string, cab: Record<string, string> = {}) => fetch(url, { headers: { ...cab, "x-teste-endereco": de }, redirect: "manual" });
/** Muitos logins com nicks inventados, seis por vez. Devolve quantas respostas de cada tipo. */
async function insistir(quantos: number, um: (i: number) => Promise<Response>): Promise<Record<number, number>> {
  const contagem: Record<number, number> = {};
  for (let i = 0; i < quantos; i += 6) for (const r of await Promise.all(Array.from({ length: Math.min(6, quantos - i) }, (_, k) => um(i + k)))) contagem[r.status] = (contagem[r.status] ?? 0) + 1;
  return contagem;
}

/** O ataque do pedido: alguém insiste, e outra pessoa, de outro lugar, tenta entrar. */
async function ataque(m: MundoDasTelas) {
  await m.pessoa("ana_teste", { criouSenha: true });
  const auth = limiteDoAuth(m.H);
  const dele = await insistir(60, (i) => enviar(`${m.web.hub}/login`, X, { nick: `inventado_${i}`, senha: "qualquer-1" }));
  const dela = await enviar(`${m.web.hub}/login`, Y, { nick: "ana_teste", senha: CADASTRO, next: "/conta" });
  return { dele, dela: dela.status, auth };
}

describe("no pacote da Vercel, em duas cópias", { timeout: 90_000 }, () => {
  let m: MundoDasTelas;
  let registros: string[] = [];
  beforeAll(async () => {
    m = await subirMundo({ copias: 2, fabrica: await fabricaDaVercel(), chavesLongas: true, voltaDeVerdade: true, borda: true });
  }, 90_000);
  afterAll(() => m.fechar());
  beforeEach(() => {
    registros = [];
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => void registros.push(x.join(" ")));
    return m.limpar();
  });
  afterEach(() => void vi.restoreAllMocks());
  const linhas = (tabela: string, db = m.H.db) => m.um<number>(db, `select count(*)::int from ${tabela}`);

  it("um endereço insiste além do limite; o outro entra normalmente", async () => {
    const { dele, dela, auth } = await ataque(m);
    expect(dele).toEqual({ 401: CABEM, 429: 60 - CABEM });
    expect([dela, auth.recusou, auth.chegaram]).toEqual([302, 0, CABEM + 1]);
    const tela = await (await enviar(`${m.web.hub}/login`, X, { nick: "inventado", senha: "x" })).text();
    expect(tela).toContain(MUITAS);
    // Um minuto depois, quem insistiu tem três tentativas, e não mais.
    await m.H.db.exec("update paginas_freio set cheio_em = cheio_em - interval '1 minute'");
    expect(await insistir(6, () => enviar(`${m.web.hub}/login`, X, { nick: "inventado", senha: "x" }))).toEqual({ 401: 3, 429: 3 });
  });

  it("escrever o cabeçalho à mão não escapa do freio, e não gasta o de outra pessoa", async () => {
    limiteDoAuth(m.H);
    const dele = await insistir(48, (i) => enviar(`${m.web.hub}/login`, X, { nick: "inventado", senha: "x" }, Object.fromEntries(Object.keys(DE_FORA).map((c) => [c, i % 2 ? Y : `192.0.2.${i}`]))));
    expect(dele).toEqual({ 401: CABEM, 429: 48 - CABEM });
    expect(await linhas("paginas_freio")).toBe(1);
    await m.pessoa("ana_teste", { criouSenha: true });
    expect((await enviar(`${m.web.hub}/login`, Y, { nick: "ana_teste", senha: CADASTRO })).status).toBe(302);
  });

  it("dez pessoas na mesma internet, cada uma errando uma vez, entram todas; e o nick alheio não é trancado", async () => {
    for (let i = 0; i < 10; i++) await m.pessoa(`time_${i}`, { criouSenha: true });
    for (const senha of ["errada-1", CADASTRO]) expect(await insistir(10, (i) => enviar(`${m.web.hub}/login`, X, { nick: `time_${i}`, senha }))).toEqual({ [senha === CADASTRO ? 302 : 401]: 10 });
    // Alguém, de outro lugar, erra de propósito o nick de um jogador até ser freado: o jogador entra.
    await insistir(30, () => enviar(`${m.web.hub}/login`, "203.0.113.99", { nick: "time_3", senha: "errada" }));
    expect((await enviar(`${m.web.hub}/login`, Y, { nick: "time_3", senha: CADASTRO })).status).toBe(302);
  });

  it("a entrada de emergência, com o Hub fora: o mesmo freio, no banco do sistema, e quem é do grupo entra", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    await m.reserva("a", true);
    m.H.noAr = false;
    const auth = limiteDoAuth(m.S.a);
    const dele = await insistir(60, (i) => enviar(`${m.web.a}/entrar-antigo`, X, { identificador: `inventado_${i}`, senha: "x" }));
    expect(dele).toEqual({ 401: CABEM, 429: 60 - CABEM });
    const nav = new Navegador();
    const v = await nav.ir(`${m.web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "ana_teste", senha: CADASTRO }, cabecalhos: { "x-teste-endereco": Y } });
    expect([v.status, v.texto.includes("logado: "), auth.recusou]).toEqual([200, true, 0]);
    expect(await (await enviar(`${m.web.a}/entrar-antigo`, X, { identificador: "inventado", senha: "x" })).text()).toContain(MUITAS);
  });

  it("visita anônima repetida: a tabela para de crescer, e o que venceu sai sem o vigia", async () => {
    for (const [url, db] of [[`${m.web.a}/entrar`, m.S.a.db], [`${m.web.hub}/login/google`, m.H.db]] as const) {
      expect(await insistir(120, () => abrir(url, X))).toEqual({ 302: CABEM, 429: 120 - CABEM });
      expect(await linhas("paginas_sessoes", db)).toBe(CABEM);
      expect(await (await abrir(url, X)).text()).toContain(MUITAS);
      expect((await abrir(url, Y)).status).toBe(302);
      // Uma imagem na página de outro site não cria linha nem gasta o balde de quem a visita.
      const antes = await linhas("paginas_sessoes", db);
      expect(await insistir(30, () => abrir(url, "203.0.113.50", { "sec-fetch-dest": "image", "sec-fetch-site": "cross-site" }))).toEqual({ 403: 30 });
      expect((await abrir(url, "203.0.113.50", { "sec-fetch-dest": "document" })).status).toBe(302);
      expect(await linhas("paginas_sessoes", db)).toBe(antes + 1);
      await db.exec("update paginas_sessoes set vence_em = now() - interval '1 second'; update paginas_freio set cheio_em = now() - interval '1 second'");
      expect((await abrir(url, Y)).status).toBe(302);
      expect([await linhas("paginas_sessoes", db), await linhas("paginas_freio", db)]).toEqual([1, 1]);
    }
  });

  it("a volta do login também passa pelo freio, porque gasta o mesmo limite; freada, o código continua valendo", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova" } });
    const nav = new Navegador();
    const cab = { cabecalhos: { "x-teste-endereco": X } };
    const ida = await m.ir(nav, `${m.web.a}/entrar`, cab);
    await insistir(CABEM, () => enviar(`${m.web.a}/entrar-antigo`, X, { identificador: "inventado", senha: "x" }));
    const auth = limiteDoAuth(m.S.a);
    const freada = await m.ir(nav, `${m.web.hub}/login`, { metodo: "POST", formulario: { nick: "ana_teste", senha: CADASTRO, next: new URL(ida.url).searchParams.get("next")! }, ...cab });
    expect([freada.status, freada.texto.includes(MUITAS), auth.chegaram]).toEqual([429, true, 0]);
    await m.S.a.db.exec("delete from paginas_freio");
    expect((await m.ir(nav, freada.url, cab)).texto).toContain("logado: "); // o que o botão "Tentar de novo" abre
  });

  it("os códigos do celular têm balde próprio, no Hub e no sistema; freado não conta como erro da pessoa", async () => {
    await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    for (const [base, login, s] of [[m.web.hub, "/login", m.H], [m.web.a, "/entrar-antigo", m.S.a]] as const) {
      const auth = limiteDoAuth(s, /\/challenge$/);
      const post = (nav: Navegador, rota: string, formulario: Record<string, string> = {}) => nav.ir(`${base}${rota}`, { metodo: "POST", formulario, cabecalhos: { "x-teste-endereco": X } });
      const entrar = async () => {
        const nav = new Navegador();
        await post(nav, login, { nick: "ana_teste", identificador: "ana_teste", senha: CADASTRO });
        await post(nav, "/conta/duas-etapas/ligar");
        return nav;
      };
      for (let i = 0; i < CABEM / 5; i++) {
        const nav = await entrar();
        for (let k = 0; k < 5; k++) await post(nav, "/conta/duas-etapas/confirmar", { codigo: "000000" });
      }
      const nav = await entrar();
      for (let k = 0; k < 7; k++) {
        const v = await post(nav, "/conta/duas-etapas/confirmar", { codigo: "000000" });
        expect([v.status, v.texto.includes(MUITAS)], base).toEqual([429, true]);
      }
      expect(auth.chegaram).toBe(CABEM);
      await s.db.exec("delete from paginas_freio");
      expect((await post(nav, "/conta/duas-etapas/confirmar", { codigo: "000000" })).status).toBe(400); // ainda dentro: era o primeiro erro
    }
  });

  it("o banco não consegue contar: cada cópia conta sozinha. Nem porta aberta para o Auth, nem todos trancados", async () => {
    await m.pessoa("ana_teste", { criouSenha: true });
    let noAuth = 0;
    m.H.tropeco = (c) => (c.endsWith("/rpc/freio_passar") ? new Response("{}", { status: 503 }) : (c.endsWith("/auth/v1/token") && noAuth++, null));
    const dele = await insistir(120, () => enviar(`${m.web.hub}/login`, X, { nick: "inventado", senha: "x" }));
    expect(dele).toEqual({ 401: 2 * CABEM, 429: 120 - 2 * CABEM }); // duas cópias, o dobro
    expect(noAuth).toBe(2 * CABEM);
    expect((await enviar(`${m.web.hub}/login`, Y, { nick: "ana_teste", senha: CADASTRO })).status).toBe(302);
    expect(registros.join("\n")).toContain("[freio] o banco não contou (503)");
    expect(registros.join("\n")).not.toContain(X);
  });

  it("o endereço não fica em lugar nenhum: só um resumo, que não se refaz sem a chave, e some quando o balde enche", async () => {
    await enviar(`${m.web.hub}/login`, X, { nick: "inventado", senha: "x" });
    const [linha] = (await m.H.db.query<{ id: string; s: number }>("select id, extract(epoch from cheio_em - now())::int s from paginas_freio")).rows;
    expect(linha!.s).toBeLessThanOrEqual(20);
    const chutes = [X, `entrar|${X}`].map((t) => createHash("sha256").update(t).digest("hex"));
    expect(chutes).not.toContain(linha!.id);
    await enviar(`${m.web.a}/entrar-antigo`, X, { identificador: "inventado", senha: "x" });
    expect(await m.um(m.S.a.db, "select id from paginas_freio")).toMatch(/^[0-9a-f]{64}$/);
    expect(registros.join("\n")).not.toContain(X);
  });
});

describe("controle: sem o freio, que é como era antes", { timeout: 60_000 }, () => {
  it("o mesmo ataque impede a outra pessoa de entrar, e as visitas enchem a tabela", async () => {
    const m = await subirMundo({ copias: 2, borda: true });
    try {
      const { dele, dela, auth } = await ataque(m);
      expect(dele).toEqual({ 401: 30, 503: 30 });
      expect([dela, auth.recusou > 0]).toEqual([503, true]);
      await insistir(120, () => abrir(`${m.web.a}/entrar`, X));
      expect(await m.um(m.S.a.db, "select count(*)::int from paginas_sessoes")).toBe(120);
    } finally {
      m.fechar();
    }
  });
  it("fora da Vercel o cabeçalho não vale nada: quem o escreve não tranca ninguém, e nada é contado", async () => {
    const m = await subirMundo({ copias: 2 }); // sem borda: o cabeçalho chega como a pessoa o escreveu
    try {
      expect(await insistir(48, () => enviar(`${m.web.hub}/login`, X, { nick: "inventado", senha: "x" }, DE_FORA))).toEqual({ 401: 48 });
      expect(await m.um(m.H.db, "select count(*)::int from paginas_freio")).toBe(0);
    } finally {
      m.fechar();
    }
  });
});

describe("a rede de um endereço", () => {
  it("sem endereço legível: o registro diz, sem o valor, uma vez por minuto; e o freio continua contando", async () => {
    const dito: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => void dito.push(x.join(" ")));
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const banco = { rpc: async () => ({ ok: true, status: 200, corpo: true }) } as unknown as Parameters<typeof criarFreio>[0];
      const veio = ["203.0.113.7, 10.0.0.1", "", "203.0.113.7"];
      const freio = criarFreio(banco, undefined, (req) => String((req as unknown as { de: string }).de));
      const pedir = (de: string) => freio({ de } as unknown as Parameters<typeof freio>[0], "entrar");
      await pedir(veio[2]!);
      expect(dito).toEqual([]);
      for (let i = 0; i < 50; i++) expect(await pedir(veio[i % 2]!)).toBe(true);
      expect(dito).toEqual(["[freio] pedido sem endereço legível"]);
      vi.setSystemTime(Date.now() + 60_000);
      await pedir(veio[0]!);
      expect(dito).toEqual(Array(2).fill("[freio] pedido sem endereço legível"));
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
  it.each([
    ["203.0.113.7", "203.0.113.7"],
    [" ::ffff:203.0.113.7 ", "203.0.113.7"],
    ["2001:db8:1:2300::1", "2001:0db8:0001:23/56"],
    ["2001:DB8:1:23ff:aaaa:bbbb:cccc:dddd", "2001:0db8:0001:23/56"],
    ["2001:db8:1:2400::1", "2001:0db8:0001:24/56"],
    ["2001:db8::1", "2001:0db8:0000:00/56"],
    ["::1", "0000:0000:0000:00/56"],
  ])("%s", (de, para) => expect(redeDe(de)).toBe(para));
  it("o que não é um endereço só cai todo no mesmo balde", () => {
    for (const x of ["", "qualquer", "1.2.3.4, 5.6.7.8", "1.2.3.4:80", "fe80::1%eth0", "999.1.1.1", "[::1]"]) expect(redeDe(x), x).toBe("sem endereço");
  });
});

describe("a migração", () => {
  it("é a mesma nos três, e só a chave do servidor conta: nem ela lê a tabela", async () => {
    expect(new Set((["hub", "sistema-a", "sistema-b"] as const).map(migracaoDoFreio)).size).toBe(1);
    const db = await bancoDoHub();
    const passar = "select public.freio_passar(repeat('a', 64), 2, 60) r";
    for (const papel of ["anon", "authenticated"] as const) expect((await como(db, papel, {}, passar)).erro).toMatch(/permission denied/);
    const daChave = (sql: string) => db.transaction(async (tx) => (await tx.exec("set local role service_role"), (await tx.query<{ r: boolean }>(sql)).rows[0]?.r));
    expect([await daChave(passar), await daChave(passar), await daChave(passar), await daChave(passar)]).toEqual([true, true, false, false]);
    await expect(daChave("select * from public.paginas_freio")).rejects.toThrow(/permission denied/);
    // Insistir com o balde vazio não aumenta a espera.
    await db.exec("update paginas_freio set cheio_em = cheio_em - interval '1 minute'");
    expect([await daChave(passar), await daChave(passar)]).toEqual([true, false]);
    // A limpeza de sempre leva o que já encheu.
    await db.exec("update paginas_freio set cheio_em = now() - interval '1 second'; select public.paginas_limpar()");
    expect((await db.query("select 1 from paginas_freio")).rows).toEqual([]);
    await db.close();
  }, 60_000);
});
