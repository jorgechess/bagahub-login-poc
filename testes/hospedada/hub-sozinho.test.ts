// O Hub de verdade, sozinho: "npm run preparar-hub" contra o banco do Hub de verdade (em memória), e o pacote da Vercel servindo
// com o texto que ele manda colar, sem sistema nenhum. Da senha provisória às telas de dono. Só o Auth é de mentira (servidores.ts).
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RAIZ } from "../../src/config.ts";
import { Navegador, camposDaPagina, quemEsta } from "../../src/prova/navegador.ts";
import { DEFINITIVO, NUMERO_DO_DONO } from "../../src/vercel/definitivo.ts";
import { rodar } from "../../src/vercel/ensaio.ts";
import { montar } from "../../src/vercel/montar.ts";
import { marcaParaAmbiente } from "../../src/web/marca.ts";
import { bancoDoHub } from "../sql/apoio.ts";
import { SupabaseLocal, abrir, chaveDaPagina, codigoDaChave, ponte } from "./servidores.ts";

type Obj = Record<string, string>;
// Montados em pedaços: a busca de segredos recusa um endereço de projeto, ou uma chave, escritos por extenso.
const CODIGO = "abcdefghijklmnopqrst";
const banco = (codigo: string) => `https://${codigo}.supabase.co`;
const SECRETA = ["sb", "secret", "mentira_do_hub_x"].join("_");
const MARCA = join(RAIZ, "src", "web", "recursos", "marca-exemplo");
const CERTO: Obj = { hub: banco(CODIGO), "hub-publica": ["sb", "publishable", "p"].join("_"), "hub-pagina": "https://hub.exemplo.test", nick: "Ana.Teste", marca: MARCA };
const NOVA = "minha-senha-bem-nova-7";

const pasta = mkdtempSync(join(tmpdir(), "definitivo-"));
const LISTA = join(pasta, "proibidos.txt");
writeFileSync(LISTA, `# outros\n${"p".repeat(20)}\n`);
afterAll(() => rmSync(pasta, { recursive: true, force: true }));

describe("o Hub sozinho", { timeout: 60_000 }, () => {
  let H: SupabaseLocal;
  let pacote = "";
  const servidores: Server[] = [];
  const deVerdade = globalThis.fetch;
  /** Os pedidos do comando ao projeto do Hub, na ordem. */
  let pedidos: string[] = [];
  beforeAll(async () => {
    H = new SupabaseLocal(await bancoDoHub(), SECRETA);
    servidores.push(ponte((u, i) => H.buscar(u, i)));
    H.api = await abrir(servidores[0]!);
    const saida = join(pasta, "output");
    await montar(saida, { comVigia: false, regiao: "gru1" });
    pacote = pathToFileURL(join(saida, "functions", "paginas.func", "index.mjs")).href;
  }, 90_000);
  afterAll(() => servidores.forEach((s) => (s.close(), s.closeAllConnections())));
  beforeEach(async () => {
    pedidos = [];
    H.comoNoAr = false;
    H.tropeco = null;
    await H.db.exec("delete from paginas_sessoes; delete from paginas_freio; delete from auditoria; delete from fatores_da_equipe; delete from pessoas; delete from sistemas; delete from auth.users");
    vi.spyOn(globalThis, "fetch").mockImplementation((u, i) => {
      if (!String(u).startsWith(banco(CODIGO))) return deVerdade(u, i);
      expect(i?.redirect).toBe("manual"); // nenhum pedido segue redirecionamento com a chave junto
      pedidos.push(`${i?.method ?? "GET"} ${new URL(String(u)).pathname}`);
      return H.buscar(String(u), i);
    });
  });
  afterEach(() => void vi.restoreAllMocks());

  /** Uma pessoa sentada na frente do comando, que responde o que se espera dela. */
  async function preparar(op: { e?: Partial<Obj>; lista?: string; letras?: string; copia?: string; pararEm?: string; aoColar?: () => Promise<unknown> } = {}) {
    const entrada = new PassThrough();
    const saida = new PassThrough();
    const t = { tela: "", copiado: "a lista de compras", textos: [] as string[], codigo: 0 };
    const passos: [string, () => string][] = [
      ["4 últimas letras", () => op.letras ?? CODIGO.slice(-4)],
      ["copie a chave secreta", () => ((t.copiado = op.copia ?? SECRETA), "")],
      ...(op.pararEm === "Essa chave não abriu" ? [["Essa chave não abriu", () => ""] as [string, () => string]] : []),
      ["O texto do Hub está copiado", () => (t.textos.push(t.copiado), "")],
    ];
    saida.on("data", (d) => {
      t.tela += String(d);
      if (!passos[0] || !t.tela.includes(passos[0][0])) return;
      const [nome, responder] = passos.shift()!;
      const escrito = responder();
      void (nome === "O texto do Hub está copiado" ? op.aoColar?.() ?? Promise.resolve() : Promise.resolve()).then(() => (op.pararEm === nome ? entrada.end() : entrada.write(`${escrito}\n`)));
    });
    const argumentos = Object.entries({ ...CERTO, ...op.e }).flatMap(([n, v]) => [`--${n}`, v!]);
    t.codigo = await rodar(argumentos, { ler: () => t.copiado, escrever: (x) => void (t.copiado = x) }, op.lista ?? LISTA, entrada, saida, new EventEmitter(), DEFINITIVO);
    // Em toda saída: nenhum segredo na tela, nem copiado.
    for (const s of [SECRETA, ...t.textos.map((x) => lido(x).SESSAO_CHAVE!)]) expect([t.tela.includes(s), t.copiado.includes(s)]).toEqual([false, false]);
    return t;
  }
  const lido = (texto: string): Obj => Object.fromEntries(texto.split("\n").map((l) => { const [, n, v] = /^([A-Z_]+)='(.*)'$/.exec(l)!; return [n!, v!]; }));
  const provisoriaDe = (tela: string) => /senha provisória (\S+)\. Anote/.exec(tela)![1]!;
  const um = async <T,>(sql: string, p: unknown[] = []) => Object.values((await H.db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  const contas = () => um<number>("select count(*)::int from auth.users");

  /** O que a Vercel faria com o texto colado: carrega o pacote só com ele no ambiente. Os endereços viram os locais. */
  let copias = 0;
  async function publicar(texto: string): Promise<string> {
    let funcao: (req: unknown, res: unknown) => void;
    const s = createServer((req, res) => {
      req.headers["x-vercel-forwarded-for"] = "198.51.100.1";
      funcao(req, res);
    });
    servidores.push(s);
    const web = await abrir(s);
    const antes = { ...process.env };
    for (const k of ["PASTA_DA_MARCA", "POC_TESTE"]) delete process.env[k];
    Object.assign(process.env, lido(texto), { ENDERECO: web, SUPABASE_URL: H.api });
    try {
      funcao = ((await import(/* @vite-ignore */ `${pacote}?sozinho=${copias++}`)) as { default: typeof funcao }).default;
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in antes)) delete process.env[k];
      Object.assign(process.env, antes);
    }
    return web;
  }

  it("do comando às telas de dono: provisória, senha nova, código do celular, dono pelo painel, equipe e um cadastro", async () => {
    const t = await preparar();
    expect([t.codigo, t.textos.length]).toEqual([0, 1]);
    const v = lido(t.textos[0]!);
    expect(Object.keys(v).sort()).toEqual(["ENDERECO", "HUB_SISTEMAS", "MARCA", "PAPEL", "SESSAO_CHAVE", "SUPABASE_PUBLICA", "SUPABASE_SECRETA", "SUPABASE_URL"]);
    expect(v).toMatchObject({ PAPEL: "hub", HUB_SISTEMAS: "{}", ENDERECO: CERTO["hub-pagina"], SUPABASE_URL: CERTO.hub, MARCA: marcaParaAmbiente(MARCA) });
    expect((await H.db.query("select id, nick, papel_hub, trocar_senha from pessoas")).rows).toEqual([{ id: NUMERO_DO_DONO, nick: "Ana.Teste", papel_hub: "nenhum", trocar_senha: true }]);

    const web = await publicar(t.textos[0]!);
    const nav = new Navegador();
    const abre = (caminho: string) => nav.ir(`${web}${caminho}`);
    const envia = (caminho: string, formulario: Obj) => nav.ir(`${web}${caminho}`, { metodo: "POST", formulario });
    expect((await abre("/")).url).toBe(`${web}/login`);
    // Com a provisória, o começo é criar a senha.
    const primeira = await envia("/login", { nick: "ana.teste", senha: provisoriaDe(t.tela), next: "/" });
    expect(primeira.texto).toContain("Crie a sua senha");
    expect((await envia("/trocar-senha", { next: "/", senha: NOVA, repetir: NOVA })).texto).toContain("Senha criada");
    expect(quemEsta((await abre("/conta")).texto)).toBe("Ana.Teste");
    // O painel só nomeia quem já ligou o celular.
    await expect(H.db.query("select public.nomear_dono_pelo_painel($1)", [NUMERO_DO_DONO])).rejects.toThrow(/segunda etapa/);
    const codigo = codigoDaChave(chaveDaPagina((await envia("/conta/duas-etapas/ligar", { next: "/" })).texto));
    expect((await envia("/conta/duas-etapas/confirmar", { next: "/", codigo })).texto).toContain("Falta um dono liberar");
    expect((await abre("/jogadores")).texto).not.toContain("Cadastrar jogador");
    await H.db.query("select public.nomear_dono_pelo_painel($1)", [NUMERO_DO_DONO]);

    // Sai, entra, e agora pede o código.
    await envia("/sair", {});
    await envia("/login", { nick: "ana.teste", senha: NOVA, next: "/" });
    expect((await abre("/conta/duas-etapas")).texto).toContain("digite os 6 números");
    await envia("/conta/duas-etapas/confirmar", { next: "/", codigo });
    for (const [caminho, texto] of [["/conta", "Abrir a área da equipe"], ["/jogadores", "Ana.Teste"], ["/jogadores/cadastrar", "Senha provisória"], [`/jogador?id=${NUMERO_DO_DONO}`, "Ana.Teste"], ["/equipe-e-donos", "Ana.Teste"], ["/equipe-e-donos/por", ""], ["/equipe-e-donos/pools", ""], [`/equipe-e-donos/cadastro?id=${NUMERO_DO_DONO}`, ""], ["/equipe/auditoria", "dono_pelo_painel"], ["/equipe/senhas", ""], ["/equipe/avisos", ""]] as const) {
      const p = await abre(caminho);
      expect([caminho, p.status]).toEqual([caminho, 200]);
      expect(p.texto, caminho).toContain(texto);
    }
    // Cadastrar alguém sem sistema nenhum funciona, e a tela diz que falta liberar.
    const feito = await envia("/jogadores/cadastrar", { ...camposDaPagina((await abre("/jogadores/cadastrar")).texto), nick: "beto_teste" });
    expect(feito.status).toBe(200);
    expect(feito.texto).toContain("Ele ainda não entra em nenhum sistema");
    // E o dono troca a própria senha de novo, sem sistema a quem contar.
    expect((await envia("/trocar-senha", { next: "/", atual: NOVA, senha: `${NOVA}x`, repetir: `${NOVA}x` })).texto).toContain("Senha trocada");
    // O dono único esqueceu a senha: os comandos do roteiro, no painel do banco. O papel fica, e o código do celular continua exigido.
    const [PROV, hashDaProv] = ["Zk3_provisoria", bcrypt.hashSync("Zk3_provisoria", 4)];
    await H.db.exec(`begin;
      select public.gravar_senha(u.id, '${hashDaProv}', false, u.encrypted_password) from auth.users u join public.pessoas p on p.id = u.id where p.nick = 'Ana.Teste';
      delete from auth.sessions where user_id = (select id from public.pessoas where nick = 'Ana.Teste');
      insert into public.auditoria (quem, o_que, alvo) select null, 'troca_exigida', jsonb_build_object('pessoa', id, 'provisoria', true) from public.pessoas where nick = 'Ana.Teste';
      commit;`);
    expect((await abre("/jogadores")).texto).not.toContain("Cadastrar jogador"); // a sessão de antes caiu
    const outro = new Navegador();
    const manda = (caminho: string, formulario: Obj) => outro.ir(`${web}${caminho}`, { metodo: "POST", formulario });
    await manda("/login", { nick: "ana.teste", senha: PROV, next: "/" });
    const DELA = "outra-senha-dela-5";
    await manda("/trocar-senha", { next: "/", senha: DELA, repetir: DELA });
    expect(await um("select trocar_senha from pessoas where nick = 'Ana.Teste'")).toBe(true); // só com a provisória, não troca
    await manda("/conta/duas-etapas/confirmar", { next: "/", codigo });
    expect((await manda("/trocar-senha", { next: "/", senha: DELA, repetir: DELA })).texto).toContain("Senha criada");
    expect((await outro.ir(`${web}/jogadores`)).texto).toContain("Cadastrar jogador");
    expect(await um("select papel_hub from pessoas where nick = 'Ana.Teste'")).toBe("dono");
  });

  it("repete até a pessoa criar a senha dela, também com outro nick; depois, recusa sem mudar nada", async () => {
    const primeira = await preparar();
    const segunda = await preparar({ e: { nick: "outra_teste" } });
    expect([segunda.codigo, await contas(), await um("select nick from pessoas")]).toEqual([0, 1, "outra_teste"]);
    expect(provisoriaDe(segunda.tela)).not.toBe(provisoriaDe(primeira.tela));
    await H.db.query("update pessoas set trocar_senha = false");
    pedidos = [];
    const terceira = await preparar();
    expect(terceira.codigo).toBe(1);
    expect(terceira.tela).toMatch(/PAREI: o Hub já tem gente que entrou.*Nada foi mudado/);
    expect([terceira.textos, pedidos.filter((p) => !p.startsWith("GET "))]).toEqual([[], []]);
    expect(await um("select nick from pessoas")).toBe("outra_teste");
  });

  const passou = (o_que: string) => H.db.query("insert into auditoria (quem, o_que, alvo) values (null, $1, jsonb_build_object('pessoa', $2::text))", [o_que, NUMERO_DO_DONO]);
  const ligarCelular = (status = "verified") => H.db.query("insert into auth.mfa_factors (user_id, friendly_name, status) values ($1, 'c', $2)", [NUMERO_DO_DONO, status]);
  const nomear = async () => {
    await H.db.query("update pessoas set trocar_senha = false");
    await ligarCelular();
    await H.db.query("select public.nomear_dono_pelo_painel($1)", [NUMERO_DO_DONO]);
  };
  const provisoria = (senha = "provisoria-da-equipe") => H.db.query("select public.gravar_senha($1, $2, false, null)", [NUMERO_DO_DONO, bcrypt.hashSync(senha, 4)]);
  const foto = async () => (await H.db.query("select p.id, p.nick, p.papel_hub, p.trocar_senha, u.encrypted_password, (select count(*)::int from auth.mfa_factors) fatores from pessoas p join auth.users u using (id)")).rows;
  const assumida: [string, () => Promise<unknown>][] = [
    ["dono nomeado, com uma provisória posta pela equipe", async () => (await nomear(), provisoria())],
    ["só o papel", async () => (await nomear(), await provisoria(), await H.db.exec("delete from auth.mfa_factors; delete from auditoria"))],
    ["só a senha própria, criada antes da provisória", () => passou("senha_trocada")],
    ["só o celular", () => ligarCelular()],
    ["só um celular começado", () => ligarCelular("unverified")],
  ];
  it.each(assumida)("com provisória de novo, mas já assumida, recusa antes de gravar: %s", async (_nome, assumir) => {
    await preparar();
    await assumir();
    const antes = await foto();
    expect(antes).toMatchObject([{ trocar_senha: true }]); // o sinal antigo, sozinho, deixaria passar
    pedidos = [];
    const t = await preparar();
    expect(t.codigo).toBe(1);
    expect(t.tela).toMatch(/PAREI: o Hub já tem gente que entrou.*Nada foi mudado/);
    expect([t.textos, pedidos.filter((p) => !p.startsWith("GET "))]).toEqual([[], []]);
    expect(await foto()).toEqual(antes);
  });

  it("assumida enquanto o texto era colado: recusa antes de apagar a conta", async () => {
    await preparar();
    pedidos = [];
    const t = await preparar({ aoColar: nomear });
    expect([t.codigo, await um("select papel_hub from pessoas")]).toEqual([1, "dono"]);
    expect(t.tela).toContain("O banco não foi mudado");
    expect(pedidos.filter((p) => /^DELETE|^POST .*admin/.test(p))).toEqual([]);
  });

  it("não conseguiu ver o celular ou a auditoria: não segue", async () => {
    for (const parte of ["/factors", "/auditoria"]) {
      await preparar();
      const antes = await foto();
      H.tropeco = (rota) => (rota.endsWith(parte) ? Response.json({}, { status: 500 }) : null);
      const t = await preparar({ pararEm: "Essa chave não abriu" });
      expect([t.textos, t.tela.includes("resposta 500")]).toEqual([[], true]);
      expect(await foto()).toEqual(antes);
      H.tropeco = null;
    }
  });

  it("refaz a tentativa que parou no meio: com a conta criada, e a pessoa ainda não", async () => {
    H.tropeco = (rota) => (rota.endsWith("/rest/v1/pessoas") && pedidos.at(-1)!.startsWith("POST") ? Response.json({}, { status: 500 }) : null);
    const primeira = await preparar();
    expect([primeira.codigo, await contas(), (await foto()).length]).toEqual([1, 1, 0]);
    H.tropeco = null;
    const segunda = await preparar();
    expect([segunda.codigo, await contas(), (await foto()).length]).toEqual([0, 1, 1]);
  });

  it("parou com o texto copiado: limpa, e ninguém foi criado", async () => {
    const t = await preparar({ pararEm: "O texto do Hub está copiado" });
    expect([t.codigo, await contas()]).toEqual([1, 0]);
    expect(t.tela).toContain("PAREI: o comando foi interrompido");
  });

  const ruins: [string, Parameters<typeof preparar>[0], RegExp][] = [
    ["projeto da lista de proibidos", { e: { hub: banco("p".repeat(20)) } }, /--hub é um projeto da lista de proibidos/],
    ["sem a lista de proibidos", { lista: join(pasta, "nao-existe.txt") }, /não achei a lista/],
    ["endereço que não é do Supabase", { e: { hub: "https://hub.exemplo.test" } }, /--hub não é/],
    ["chave secreta no lugar da pública", { e: { "hub-publica": SECRETA } }, /--hub-publica não é/],
    ["página sem https", { e: { "hub-pagina": "http://hub.exemplo.test" } }, /--hub-pagina não é/],
    ["página com caminho", { e: { "hub-pagina": "https://hub.exemplo.test/login" } }, /--hub-pagina não é/],
    ["o banco no lugar da página", { e: { "hub-pagina": banco(CODIGO) } }, /--hub-pagina não é/],
    ["nick fora do formato", { e: { nick: "a b" } }, /--nick precisa/],
    ["pasta sem marca", { e: { marca: pasta } }, /--marca não é/],
    ["nick de exemplo do roteiro", { e: { nick: "SEU-NICK" } }, /SEU-NICK pelo seu nick/],
    ["nick de exemplo, em minúsculas", { e: { nick: "seu-nick" } }, /SEU-NICK pelo seu nick/],
    ["letras de outro projeto", { letras: "zzzz" }, /as letras não são/],
  ];
  it.each(ruins)("recusa antes de falar com o projeto ou pedir a chave: %s", async (_nome, op, motivo) => {
    const t = await preparar(op);
    expect(t.codigo).toBe(1);
    expect(t.tela).toMatch(motivo);
    expect(t.tela).toContain("Nada foi mudado.");
    expect(t.tela).not.toContain("copie a chave secreta");
    expect(pedidos).toEqual([]);
  });

  it("recusa com o projeto aberto: cadastro público, e-mail desligado, sistema já cadastrado, migração faltando", async () => {
    const casos: [() => unknown, RegExp][] = [
      [() => (H.comoNoAr = true), /cadastro público do Hub está aberto/],
      [() => (H.tropeco = (rota) => (rota === "/auth/v1/settings" ? Response.json({ disable_signup: true, external: { email: false } }) : null)), /entrada por e-mail do Hub está desligada/],
      [() => (H.tropeco = (rota) => (rota.endsWith("/nick_ja_usado") ? Response.json({}, { status: 404 }) : null)), /falta uma migração/],
      [() => ((H.tropeco = null), H.db.query("insert into sistemas (id, nome, client_id, chave_hash) values ('a', 'Sistema A', gen_random_uuid(), repeat('0', 64))")), /já tem sistema cadastrado/],
    ];
    for (const [por, motivo] of casos) {
      H.comoNoAr = false;
      await por();
      const t = await preparar();
      expect(t.codigo).toBe(1);
      expect(t.tela).toMatch(motivo);
      expect(pedidos.filter((p) => /^(DELETE|PATCH|PUT) |^POST (?!.*nick_ja_usado)/.test(p))).toEqual([]);
      expect(await contas()).toBe(0);
    }
  });
});
