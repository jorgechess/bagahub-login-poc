// O comando com que o dono prepara o ensaio: o que ele pede, o que cadastra, e que nenhum segredo aparece na tela. Contra um
// Supabase de mentira: que o de verdade aceita estes pedidos, a prova local já mostrou; a área de transferência, só o ensaio.
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashDaChave } from "../../src/lib/regras.ts";
import { montarDoAmbiente } from "../../src/vercel/ambiente.ts";
import { preparar, type Enderecos } from "../../src/vercel/ensaio.ts";

const E: Enderecos = { hub: "https://hub.exemplo.test", "hub-publica": "sb_publishable_hub", "hub-pagina": "https://p-hub.exemplo.test/", sistema: "https://sis.exemplo.test", "sistema-publica": "sb_publishable_sis", "sistema-pagina": "https://p-sis.exemplo.test" };
const [HUB, SIS] = ["mentira_do_hub", "mentira_do_sis"].map((x) => ["sb", "secret", x].join("_")) as [string, string];
const DO_CLIENTE = "segredo-do-cliente-de-mentira";
type Obj = Record<string, string>;

function mesa(copiados: string[]) {
  const m = { falou: [] as string[], copiou: [] as string[] };
  return { ...m, mesa: { dizer: (t: string) => void m.falou.push(t), esperar: async (t: string) => void m.falou.push(t), colado: () => copiados.shift() ?? "", copiar: (t: string) => void m.copiou.push(t) } };
}
/** Um Supabase que só aceita a chave de cada projeto. `gente`: já há alguém cadastrado nele. */
function supabase(op: { gente?: string; semOAuth?: boolean } = {}) {
  const pedidos: { url: string; corpo: Record<string, unknown> }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => {
    const url = new URL(String(u));
    const certa = url.host === "hub.exemplo.test" ? HUB : SIS;
    if (new Headers(i?.headers).get("apikey") !== certa) return new Response("{}", { status: 401 });
    if (i?.method !== "POST") return Response.json(op.gente === url.host ? [{ id: "x" }] : []);
    pedidos.push({ url: url.host + url.pathname, corpo: JSON.parse(String(i.body)) as Record<string, unknown> });
    if (url.pathname.endsWith("/oauth/clients")) return op.semOAuth ? new Response("{}", { status: 404 }) : Response.json({ client_id: "cliente-1", client_secret: DO_CLIENTE });
    return Response.json(url.pathname.endsWith("/admin/users") ? { id: "pessoa-1" } : [{}]);
  });
  return pedidos;
}
/** O que a Vercel guardaria do texto colado. */
const lido = (texto: string): Obj => Object.fromEntries(texto.split("\n").map((l) => { const [, n, v] = /^([A-Z_]+)='(.*)'$/.exec(l)!; return [n!, v!]; }));

afterEach(() => void vi.restoreAllMocks());

describe("preparar o ensaio", () => {
  it("duas chaves copiadas, dois textos para colar: com eles os dois servidores sobem, e um conhece o outro", async () => {
    const pedidos = supabase();
    const t = mesa(["qualquer coisa", SIS, ` ${HUB}\r\n`, SIS]); // errou duas vezes antes: o que não serve é pedido de novo
    await preparar(E, t.mesa);
    expect(t.copiou).toHaveLength(3);
    expect(t.copiou[2]!.trim()).toBe(""); // limpa a área de transferência
    const [hub, sis] = [lido(t.copiou[0]!), lido(t.copiou[1]!)];
    for (const v of [hub, sis]) expect(() => montarDoAmbiente((n) => v[n])).not.toThrow();
    const sistemas = JSON.parse(hub.HUB_SISTEMAS!) as { a: Obj };
    expect(sistemas.a).toEqual({ web: "https://p-sis.exemplo.test", api: "https://sis.exemplo.test", segredo: sis.HUB_SEGREDO });
    expect(hub.SESSAO_CHAVE).not.toBe(sis.SESSAO_CHAVE);
    expect(Object.values(sis)).not.toContain(HUB); // o Hub não leva a chave do sistema, nem o contrário
    expect(Object.values(hub)).not.toContain(SIS);
    // No banco do Hub fica só o resumo da chave do sistema.
    const linha = pedidos.find((p) => p.url.endsWith("/rest/v1/sistemas"))!.corpo;
    expect(linha).toMatchObject({ id: "a", client_id: "cliente-1", chave_hash: hashDaChave(sis.HUB_CHAVE!) });
    expect(JSON.stringify(linha)).not.toContain(sis.HUB_CHAVE);
    expect(pedidos.find((p) => p.url === "hub.exemplo.test/auth/v1/admin/oauth/clients")!.corpo.redirect_uris).toEqual(["https://sis.exemplo.test/auth/v1/callback"]);
    expect(pedidos.find((p) => p.url === "sis.exemplo.test/auth/v1/admin/custom-providers")!.corpo).toMatchObject({ issuer: "https://hub.exemplo.test/auth/v1", client_secret: DO_CLIENTE });
    // A primeira pessoa nasce jogadora, tendo de criar a própria senha. A provisória dela é a única senha na tela.
    const conta = pedidos.find((p) => p.url.endsWith("/admin/users"))!.corpo;
    expect(pedidos.at(-1)).toEqual({ url: "hub.exemplo.test/rest/v1/pessoas", corpo: { id: "pessoa-1", nick: "dono.ensaio", papel_hub: "nenhum", trocar_senha: true } });
    const naTela = t.falou.join("\n");
    expect(naTela).toContain(`senha provisória ${String(conta.password)}.`);
    for (const s of [HUB, SIS, DO_CLIENTE, hub.SESSAO_CHAVE!, sis.SESSAO_CHAVE!, sis.HUB_CHAVE!, sis.HUB_SEGREDO!]) expect(naTela).not.toContain(s);
  });
  it("projeto com gente dentro, ou endereço sem https: para antes de mudar qualquer coisa", async () => {
    for (const gente of ["hub.exemplo.test", "sis.exemplo.test"]) {
      const pedidos = supabase({ gente });
      const t = mesa([HUB, SIS]);
      await expect(preparar(E, t.mesa)).rejects.toThrow(/PAREI: .*já tem gente cadastrada/);
      expect([pedidos, t.copiou]).toEqual([[], []]);
      vi.restoreAllMocks();
    }
    await expect(preparar({ ...E, hub: "http://hub.exemplo.test" }, mesa([]).mesa)).rejects.toThrow(/--hub precisa começar por https/);
  });
  it("uma recusa no caminho para, diz o que faltou e não leva segredo na mensagem", async () => {
    supabase({ semOAuth: true });
    const erro = await preparar(E, mesa([HUB, SIS]).mesa).catch((e: Error) => e.message);
    expect(erro).toMatch(/^PAREI: .*servidor OAuth está ligado\? \(resposta 404\)/);
    expect(erro).not.toMatch(/sb_secret/);
  });
});
