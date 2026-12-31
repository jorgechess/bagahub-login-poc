// O que dá para conferir dos casos de integração sem os três Supabase: a lista de casos, as peças novas
// (segundo provedor falso, leitura dos links de confirmação) e a configuração de que eles dependem.
// Os casos em si só rodam no GitHub Actions.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GRUPOS, MSG_H4_INATIVA, comIsolamento, gruposDoModo, julgarBarreira, lerSequencia, semear, vereditoDoCodigoGuardado, vereditoDoDireto, type Sequencia } from "../../src/prova/casos.ts";
import { causaDaAgenda, conferirAgenda } from "../../src/prova/conferir-agenda.ts";
import { codigoTotp, erroDoPsql, linksNoCorpo, prontaNoSistema } from "../../src/prova/mundo.ts";
import { ehEmbaralhado, ehUuid, embaralhar, embaralharCom, problemaDaSenha, segredoAleatorio, senhaConfere, temperoDe } from "../../src/lib/regras.ts";
import { exigirHttps } from "../../src/lib/formatos.ts";
import { Navegador } from "../../src/prova/navegador.ts";
import { DISCORD, IDENTIDADES, criarFalso } from "../../src/falso/servidor.ts";
import { criarHub } from "../../src/web/hub.ts";
import { MSG_CREDENCIAL, MSG_H4_TROCAR_SENHA, MSG_S2_SEM_PROTECAO, MSG_GATILHO_DESLIGAR, MSG_GATILHO_IDENTIDADE, MSG_S2_IDENTIDADE, MSG_S2_NAO_LIBERADA, MSG_S2_SEM_CONFIRMACAO, MSG_S2_SESSAO_ENCERRADA, MSG_S2_SUSPENSA, RAIZ } from "../../src/config.ts";

const ler = (...partes: string[]) => readFileSync(join(RAIZ, ...partes), "utf8").replace(/\r\n/g, "\n");
const previstos = GRUPOS.flatMap((g) => g.previstos);

describe("lista de casos", () => {
  it("nenhum identificador se repete", () => {
    const ids = previstos.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it("ninguém é cadastrado duas vezes na mesma execução: o nick repetido derrubaria o grupo inteiro", () => {
    for (const modo of ["com-gatilho", "sem-gatilho"] as const) {
      const codigo = [semear.toString(), ...gruposDoModo(modo).map((g) => g.rodar!.toString())].join("\n");
      const noHub = [...codigo.matchAll(/(?:semearPessoa\(|cadastrar\(m,\s*)"([a-z0-9_.]+)"/g)].map((m) => m[1]!);
      const soNoSistema = [...codigo.matchAll(/contaNoSistema\((?:s|"[ab]"),\s*"([a-z0-9_.]+)"/g)].map((m) => m[1]!);
      for (const lista of [noHub, soNoSistema]) {
        expect(lista.length, modo).toBeGreaterThan(3);
        expect(lista.filter((n, i) => lista.indexOf(n) !== i), modo).toEqual([]);
      }
    }
  });
  it("um caso que quebra sai 'erro' só nele, com o motivo, sem apagar o que já foi medido, e os seguintes rodam", async () => {
    const saiu: string[] = [];
    let arrumou = 0;
    const { anotar, isolar } = comIsolamento((id, r) => void saiu.push(`${id}: ${r.estado}${r.motivo ? ` (${r.motivo})` : ""}`), async () => {
      arrumou++;
      throw new Error("nem arrumar deu");
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await isolar(["a", "b"], async () => {
      anotar("a", { estado: "passou" });
      throw new Error("quebrou");
    });
    await isolar(["c"], async () => anotar("c", { estado: "falhou" }));
    vi.restoreAllMocks();
    expect(saiu).toEqual(["a: passou", "b: erro (o caso parou: quebrou)", "c: falhou"]);
    expect(arrumou).toBe(1);
  });
  it("a pessoa semeada só está pronta quando o sistema soube também do acesso, e a conta não está bloqueada", () => {
    expect(prontaNoSistema(undefined, "h", true)).toBe(false);
    expect(prontaNoSistema(["h", "f", "t"], "h", true)).toBe(false); // só o aviso da ligação chegou: foi o que derrubou um grupo
    expect(prontaNoSistema(["h", "t", "t"], "h", true)).toBe(false);
    expect(prontaNoSistema(["x", "t", "f"], "h", true)).toBe(false);
    expect(prontaNoSistema(["h", "t", "f"], "h", true)).toBe(true);
    expect(prontaNoSistema(["h", "f", "t"], "h", false)).toBe(true); // sem acesso, por escolha do caso
  });
  it("todo grupo está montado: não sobra caso 'previsto e ainda não montado'", () => {
    expect(GRUPOS.filter((g) => !g.rodar).map((g) => g.nome)).toEqual([]);
  });
  it("os sete casos que faltavam e o caso do achado estão na lista, como casos de segurança", () => {
    for (const id of ["3e", "3g", "3h", "4c", "4d", "6d", "6e", "3c2.direto"]) {
      const p = previstos.find((x) => x.id === id);
      expect(p, id).toBeDefined();
      expect(p!.nucleo, id).toBe(false);
    }
  });
  it("os casos refeitos continuam onde estavam", () => {
    expect(previstos.find((p) => p.id === "3d")).toMatchObject({ pergunta: 3, nucleo: false });
    expect(previstos.find((p) => p.id === "5d")).toMatchObject({ pergunta: 5, nucleo: true });
    expect(previstos.find((p) => p.id === "3c2")).toMatchObject({ pergunta: 3, nucleo: true });
  });
  it("toda pergunta de 0 a 6 tem caso de núcleo", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 6]) expect(previstos.some((p) => p.pergunta === n && p.nucleo), String(n)).toBe(true);
  });
  it("a mensagem que o 5d procura na renovação recusada é a que o gancho do Hub devolve", () => {
    expect(ler("hub", "supabase", "migrations", "20261224000001_hub.sql")).toContain(`nega('${MSG_H4_INATIVA}`);
  });
});

describe("a senha e os identificadores, antes de chegarem ao banco", () => {
  it("o código do celular bate com o exemplo da norma (RFC 6238)", () => {
    expect(codigoTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000)).toBe("287082");
    expect(codigoTotp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1111111109_000)).toBe("081804");
  });
  it("senha curta, longa demais para o bcrypt (em bytes, não em letras) ou com caractere nulo não serve", () => {
    for (const ruim of ["1234567", "ã".repeat(37), "boa-senha\0fim"]) expect(problemaDaSenha(ruim), ruim).toBeTruthy();
    for (const boa of ["Zq7mKw2x", "ãéçõúîñâêôüà".repeat(3), "com espaço no meio"]) expect(problemaDaSenha(boa), boa).toBeNull();
  });
  it("senha comum, sequência, só números ou o próprio nick não serve, com os disfarces de sempre; senha de verdade passa", () => {
    const ruins = ["password", "senha123", "Senha@2024", "S3nh4!2024", "s3nh4123", "minhasenha", "minha-senha-1", "senhasenha", "12345678", "87654321", "01012000", "11999998888", "aaaaaaaa", "abcabcabc", "12121212", "abcdefgh", "qwerty123", "1q2w3e4r", "1qaz2wsx", "zxcvbnm1", "Flamengo81", "FLAMENGO2019!", "corinthi@ns", "te amo muito", "deus é fiel", "poker2024", "p0k3rst4rs", "123maria123", "João Pedro 1", "iloveyou", "letmein1", "trustno1", "ana12345", "2024abcd"];
    for (const x of ruins) expect(problemaDaSenha(x), x).toMatch(/fácil de adivinhar/);
    for (const x of ["ana_teste", "Ana.Teste2024", "4n4t3st3!", "anateste99"]) {
      expect(problemaDaSenha(x, "ana_teste"), x).toMatch(/fácil de adivinhar/);
    }
    for (const x of ["ana.teste-de-outra", "barco verde lento", "Zq7mKw2x", "guarda-chuva-roxo-9", "correiopaposonecaneta", "vento&trilho&77"]) expect(problemaDaSenha(x, "ana_teste"), x).toBeNull();
    for (let i = 0; i < 500; i++) expect(problemaDaSenha(segredoAleatorio(18), "ana_teste")).toBeNull(); // as da prova são sorteadas
  });
  it("comparar pelo tempero: dá igual só para a mesma senha, e um tempero estranho ou caro demais é recusado", async () => {
    const antiga = await embaralhar("barco-verde-22");
    expect(temperoDe(antiga)).toHaveLength(29);
    expect(await embaralharCom("barco-verde-22", temperoDe(antiga))).toBe(antiga);
    expect(await embaralharCom("barco-verde-23", temperoDe(antiga))).not.toBe(antiga);
    for (const x of [undefined, null, 7, "", antiga, temperoDe(antiga).replace("$10$", "$31$"), "$1$abc"]) expect(await embaralharCom("x", x)).toBeNull();
  });
  it("endereço que leva chave ou senha: https, ou este computador, e mais nada", () => {
    for (const x of ["https://a.invalid", "http://127.0.0.1:3100", "http://localhost:1", "http://[::1]:1"]) expect(() => exigirHttps("X", x), x).not.toThrow();
    for (const x of ["http://a.invalid", "http://127.0.0.1.a.invalid", "http://localhost.invalid", "http://10.0.0.5", "ftp://127.0.0.1", "", undefined, "a.invalid"]) expect(() => exigirHttps("X", x), x).toThrow(/^X precisa começar por https/);
  });
  it("a senha embaralhada confere só com ela mesma, e um valor que não é bcrypt nunca confere", async () => {
    const h = await embaralhar("uma-senha-boa");
    expect(ehEmbaralhado(h)).toBe(true);
    expect(await senhaConfere("uma-senha-boa", h)).toBe(true);
    expect(await senhaConfere("outra", h)).toBe(false);
    for (const x of ["", null, undefined, "uma-senha-boa"]) expect(await senhaConfere("uma-senha-boa", x)).toBe(false);
  });
  it("só um UUID inteiro passa por identificador", () => {
    const id = "c0c0c0c0-0000-4000-8000-000000000001";
    expect(ehUuid(id)).toBe(true);
    for (const x of [`${id} `, `${id}\n`, `${id}&x=1`, `(${id})`, id.slice(1), "", null, {}]) expect(ehUuid(x), String(x)).toBe(false);
  });
});

describe("links de confirmação no corpo do e-mail", () => {
  const texto = "Abra: http://127.0.0.1:54321/auth/v1/verify?token=abcDEF123_-xyz&type=email_change&redirect_to=http://127.0.0.1:3100";
  const html = '<a href="https://qualquer.exemplo.test/auth/v1/verify?token=abcDEF123_-xyz&amp;type=email_change&amp;redirect_to=x">Trocar</a>';

  it("acha o token e o tipo, no texto e no HTML, sem depender do endereço escrito no e-mail", () => {
    expect(linksNoCorpo(texto)).toEqual([{ token: "abcDEF123_-xyz", tipo: "email_change" }]);
    expect(linksNoCorpo(html)).toEqual([{ token: "abcDEF123_-xyz", tipo: "email_change" }]);
  });
  it("o mesmo link em texto e em HTML conta uma vez; links diferentes contam os dois", () => {
    expect(linksNoCorpo(`${texto}\n${html}`).length).toBe(1);
    expect(linksNoCorpo(`${texto}\n${texto.replace("abcDEF123_-xyz", "outroToken99")}`).map((l) => l.token)).toEqual(["abcDEF123_-xyz", "outroToken99"]);
  });
  it("e-mail sem link de confirmação não devolve nada", () => {
    expect(linksNoCorpo("Olá. Nada para confirmar aqui. /verify sem token")).toEqual([]);
  });
});

describe("provedor falso: o segundo provedor ('Discord')", () => {
  let base = "";
  let servidor: Server;
  beforeAll(async () => {
    servidor = criarFalso("cliente", "segredo-de-teste");
    await new Promise<void>((ok) => servidor.listen(0, "127.0.0.1", () => ok()));
    base = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}`;
  });
  afterAll(() => void servidor.close());
  const comecar = (caminho: string) => `${base}${caminho}?client_id=cliente&redirect_uri=${encodeURIComponent("http://volta.invalid/cb")}&state=s1`;
  const basico = { authorization: `Basic ${Buffer.from("cliente:segredo-de-teste").toString("base64")}` };

  it("fluxo completo nos caminhos que o provedor embutido espera", async () => {
    const nav = new Navegador();
    await nav.ir(`${base}/escolher?quem=discord_da_nina`);
    const v = await nav.ir(comecar("/discord/oauth/authorize"), { pararEm: () => true });
    const codigo = new URL(v.destino!).searchParams.get("code")!;
    expect(new URL(v.destino!).searchParams.get("state")).toBe("s1");
    const t = (await (await fetch(`${base}/discord/oauth/token`, { method: "POST", headers: basico, body: new URLSearchParams({ grant_type: "authorization_code", code: codigo }) })).json()) as { access_token: string };
    const bearer = { authorization: `Bearer ${t.access_token}` };
    const pessoa = (await (await fetch(`${base}/discord/api/v4/user`, { headers: bearer })).json()) as Record<string, unknown>;
    expect(pessoa).toMatchObject({ id: DISCORD.discord_da_nina!.id, email: DISCORD.discord_da_nina!.email });
    expect(typeof pessoa.id).toBe("number");
    expect(pessoa.confirmed_at).toBeTruthy(); // é o que faz o Auth tratar o e-mail como confirmado
    expect(await (await fetch(`${base}/discord/api/v4/user/emails`, { headers: bearer })).json()).toEqual([]);
    expect((await fetch(`${base}/google/protocol/openid-connect/userinfo`, { headers: bearer })).status).toBe(401);
  });
  it("identidade de um provedor não serve no outro, e o código de um não é trocado no outro", async () => {
    const nav = new Navegador();
    await nav.ir(`${base}/escolher?quem=discord_da_nina`);
    expect((await nav.ir(comecar("/google/protocol/openid-connect/auth"), { pararEm: () => true })).status).toBe(401);
    const nav2 = new Navegador();
    await nav2.ir(`${base}/escolher?quem=google_da_ana`);
    expect((await nav2.ir(comecar("/discord/oauth/authorize"), { pararEm: () => true })).status).toBe(401);
    const codigoGoogle = new URL((await nav2.ir(comecar("/google/protocol/openid-connect/auth"), { pararEm: () => true })).destino!).searchParams.get("code")!;
    const troca = await fetch(`${base}/discord/oauth/token`, { method: "POST", headers: basico, body: new URLSearchParams({ grant_type: "authorization_code", code: codigoGoogle }) });
    expect(troca.status).toBe(400);
  });
  it("as identidades dos casos existem e não se confundem", () => {
    expect(IDENTIDADES.google_do_dani).toBeDefined();
    expect(IDENTIDADES.google_do_dani!.sub).not.toBe(IDENTIDADES.google_da_ana!.sub);
    const emails = [...Object.values(IDENTIDADES).map((i) => i.email), ...Object.values(DISCORD).map((i) => i.email)];
    for (const e of emails) expect(e, e).toMatch(/@exemplo\.test$/);
  });
});

describe("Hub: portas do segundo provedor e configuração de que os casos novos dependem", () => {
  it("as páginas do Discord falso usam o provedor embutido gitlab, com PKCE", async () => {
    const hub = criarHub({ api: "https://supabase.invalid", web: "http://hub.invalid", anon: "anon", servico: "servico", hubParaSistema: { a: "x", b: "y" }, webDoSistema: { a: "http://127.0.0.1:1", b: "http://127.0.0.1:1" }, modoTeste: false });
    await new Promise<void>((ok) => hub.servidor.listen(0, "127.0.0.1", () => ok()));
    const web = `http://127.0.0.1:${(hub.servidor.address() as AddressInfo).port}`;
    try {
      const v = await new Navegador().ir(`${web}/login/discord`, { pararEm: () => true });
      const u = new URL(v.destino!);
      expect(u.pathname).toBe("/auth/v1/authorize");
      expect(u.searchParams.get("provider")).toBe("gitlab");
      expect(u.searchParams.get("code_challenge")).toBeTruthy();
      const semSessao = await new Navegador().ir(`${web}/conta/ligar/discord`, { pararEm: () => true });
      expect(semSessao.destino).toContain("/login"); // ligar exige estar logada
    } finally {
      hub.parar();
      hub.servidor.close();
    }
  });
  it("o provedor gitlab do Hub aponta para o falso e volta direto ao Hub local, como o keycloak", () => {
    const secao = ler("hub", "supabase", "config.toml").split("[auth.external.gitlab]")[1] ?? "";
    expect(secao).toMatch(/^enabled = true$/m);
    expect(secao).toMatch(/^url = "http:\/\/host\.docker\.internal:3200\/discord"$/m);
    expect(secao).toMatch(/^redirect_uri = "http:\/\/127\.0\.0\.1:54321\/auth\/v1\/callback"$/m);
    expect(secao).not.toMatch(/^secret = "(?!env\()/m); // o segredo vem do ambiente, nunca escrito no arquivo
  });
  it("Hub e Sistema B (onde há troca de e-mail confirmada): intervalo curto entre mensagens e confirmação nos dois endereços", () => {
    for (const pasta of ["hub", "sistema-b"]) {
      const config = ler(pasta, "supabase", "config.toml");
      expect((config.split("[auth.email]")[1] ?? "").split("\n[")[0], pasta).toMatch(/^max_frequency = "1s"$/m);
      expect((config.split("[auth.email]")[1] ?? "").split("\n[")[0], pasta).toMatch(/^double_confirm_changes = true$/m);
      // Chave sem efeito não fica no arquivo: sem servidor de e-mail próprio, a ferramenta local a ignora.
      expect(config, pasta).not.toMatch(/^\[auth\.rate_limit\]$/m);
      expect(config, pasta).not.toMatch(/^email_sent\s*=/m);
    }
  });
});

describe("as mensagens que os casos procuram são as que o banco do sistema devolve", () => {
  const sql = ler("sistema-a", "supabase", "migrations", "20261224000001_sistema.sql");
  it("gancho do token do sistema e gatilho das identidades", () => {
    for (const msg of [MSG_S2_IDENTIDADE, MSG_S2_SEM_CONFIRMACAO, MSG_S2_SUSPENSA, MSG_S2_SESSAO_ENCERRADA, MSG_GATILHO_IDENTIDADE, MSG_GATILHO_DESLIGAR, MSG_S2_SEM_PROTECAO, MSG_CREDENCIAL]) expect(sql, msg).toContain(msg);
  });
  it("e a recusa de quem ainda não foi liberado, na migração da convivência", () => {
    expect(ler("sistema-a", "supabase", "migrations", "20261225000001_convivencia.sql")).toContain(MSG_S2_NAO_LIBERADA);
  });
  it("os casos da convivência e da volta atrás estão na lista", () => {
    for (const id of ["3.convive.fora", "3.convive.virada", "3.convive.saida", "3.convive.bloqueio", "3.convive.nova", "3.convive.social"]) expect(previstos.find((p) => p.id === id), id).toMatchObject({ pergunta: 3, nucleo: false });
  });
});

describe("os casos dos vigias", () => {
  it("estão na lista, e o canal de mentira guarda o que chega", async () => {
    for (const id of ["agenda", "dupla", "sistema", "hub", "protecao", "senha", "recusa", "fora"]) expect(previstos.find((p) => p.id === `6.vigia.${id}`), id).toMatchObject({ pergunta: 6, nucleo: false });
    const falso = criarFalso("c", "s");
    await new Promise<void>((ok) => falso.listen(0, "127.0.0.1", () => ok()));
    const base = `http://127.0.0.1:${(falso.address() as AddressInfo).port}/avisos`;
    try {
      expect((await fetch(base, { method: "POST", body: "{}{" })).status).toBe(400);
      expect((await fetch(base, { method: "POST", body: '{"quem":"q","texto":"t"}' })).status).toBe(200);
      expect(await (await fetch(base)).json()).toEqual({ avisos: [{ quem: "q", texto: "t", cru: '{"quem":"q","texto":"t"}', em: expect.any(String) }] });
    } finally {
      falso.close();
    }
  });
});

describe("os casos da senha e da segunda etapa que só o Auth prova", () => {
  it("estão na lista, como casos de segurança, e a mensagem do gancho que um deles procura é a do banco", () => {
    for (const id of ["senha.provisoria", "senha.restaurada", "senha.criada", "senha.igual", "equipe.senha", "equipe.celular", "equipe.sistema", "equipe.limite"]) expect(previstos.find((p) => p.id === `3.${id}`), id).toMatchObject({ pergunta: 3, nucleo: false });
    expect(ler("hub", "supabase", "migrations", "20261224000001_hub.sql")).toContain(MSG_H4_TROCAR_SENHA);
  });
  it("o Hub e os dois sistemas têm a segunda etapa ligada no Auth deles", () => {
    for (const pasta of ["hub", "sistema-a", "sistema-b"]) {
      const secao = (ler(pasta, "supabase", "config.toml").split("[auth.mfa.totp]")[1] ?? "").split("\n[")[0]!;
      expect(secao, pasta).toMatch(/^enroll_enabled = true$/m);
      expect(secao, pasta).toMatch(/^verify_enabled = true$/m);
    }
  });
  it("todo caso previsto está explicado no README", () => {
    const readme = ler("README.md");
    for (const p of previstos.filter((x) => /^(3\.(senha|equipe|convive|cadastro)|6\.vigia)\./.test(x.id))) expect(readme.includes(`| ${p.id} |`), p.id).toBe(true);
  });
});

describe("a conferência da tarefa agendada, antes da prova longa", () => {
  type Falso = Parameters<typeof conferirAgenda>[0];
  /** Um mundo de mentira: o que cada banco responde a cada consulta. */
  const mundo = (respostas: Partial<Record<string, [pedidos: string[][], execucoes: string[][]]>>, falhaAoAgendar = "") => {
    const tirados: string[] = [];
    const m: Falso = {
      sql: (p, q) => (respostas[p] ?? [[["200", "1"]], [["succeeded", "", "1"]]])[q.includes("net._http_response") ? 0 : 1],
      agendarVigia: (p) => {
        if (p === falhaAoAgendar) throw new Error("o banco (a) recusou: ERROR:  extension não existe");
      },
      desagendarVigia: (p) => (tirados.push(p), []),
      esperar: async (c) => ((await c()) ? 1 : null),
    };
    return { m, tirados };
  };
  it("os três acordaram: segue; e a tarefa sai, para não se misturar com os casos", async () => {
    const { m, tirados } = mundo({});
    expect(await conferirAgenda(m)).toMatchObject({ ok: true, acordouEmS: 1 });
    expect(tirados).toEqual(["hub", "a", "b"]);
  });
  it("não acordou: diz em que ponto o caminho quebrou, em cada banco", async () => {
    for (const [resposta, causa] of [
      [[[["401", "4"]], []], /a: o pedido saiu, e a resposta foi 401 × 4/],
      [[[["Couldn't resolve host name", "3"]], []], /a: o pedido saiu.*resolve host/],
      [[[], [["succeeded", "1 row", "4"]]], /a: a tarefa rodou, e o pedido ficou sem resposta/],
      [[[], [["failed", "permission denied", "4"]]], /a: a tarefa não terminou: failed permission denied/],
      [[[], []], /a: o agendador não rodou a tarefa/],
    ] as [[string[][], string[][]], RegExp][]) {
      const a = await conferirAgenda(mundo({ a: resposta }).m);
      expect(a.ok).toBe(false);
      expect(causaDaAgenda(a)).toMatch(causa);
      expect(causaDaAgenda(a)).not.toMatch(/hub:|b:/); // os outros dois estão certos
    }
    const semAgendar = await conferirAgenda(mundo({}, "a").m);
    expect(semAgendar.ok).toBe(false);
    expect(causaDaAgenda(semAgendar)).toMatch(/a: não consegui agendar .*extension não existe/);
  });
  it("o erro do psql vai ao registro sem o comando, sem o endereço do banco e sem o segredo", () => {
    const db = "postgres" + "ql://postgres:senha-do-banco@127.0.0.1:1/x";
    const e = erroDoPsql(`psql: error: connection to ${db} failed\nERROR:  valor segredo-xyz repetido\nLINE 1: select vault.create_secret('segredo-xyz')\n        ^`, ["segredo-xyz"]);
    expect(e).toContain("ERROR:");
    expect(e).not.toMatch(/senha-do-banco|segredo-xyz|create_secret/);
    expect(erroDoPsql("")).toBe("sem mensagem");
  });
});

describe("os roteiros do time", () => {
  it("toda rota e toda função que eles mandam usar existe", () => {
    const texto = ler("roteiros", "equipe.md");
    const [hub, sistema] = [ler("src", "web", "hub.ts"), ler("src", "web", "sistema.ts")];
    const rotas = [...texto.matchAll(/`(?:GET|POST) (\/[a-z/-]+)/g)].map((m) => m[1]!);
    expect(rotas.length).toBeGreaterThan(8);
    for (const r of rotas) expect((r.startsWith("/local/") ? sistema : hub).includes(`"${r}"`), r).toBe(true);
    const sql = ["hub", "sistema-a"].map((p) => ler(p, "supabase", "migrations", p === "hub" ? "20261225000001_senha_e_equipe.sql" : "20261225000001_convivencia.sql")).join() + ler("sistema-a", "supabase", "migrations", "20261224000001_sistema.sql");
    const funcoes = [...texto.matchAll(/public\.([a-z_]+)\(/g)].map((m) => m[1]!);
    expect(funcoes.length).toBeGreaterThan(2);
    for (const f of funcoes) expect(sql.includes(`function public.${f}(`), f).toBe(true);
  });
});

describe("os casos dos dois ataques e da troca de pessoa estão na lista", () => {
  it("código guardado, sessão da primeira ligação e troca de pessoa na conta, como casos de segurança", () => {
    for (const id of ["3c2.codigo", "3b.sessao", "3.troca"]) expect(previstos.find((p) => p.id === id), id).toMatchObject({ pergunta: 3, nucleo: false });
  });
});

describe("o código guardado · o veredito", () => {
  const b = (m: Partial<Parameters<typeof julgarBarreira>[0]>) => julgarBarreira({ aindaNaConta: false, desfeitas: 1, recusa: "", banco: "deixou", chegouAoAuthDoSistema: true, ...m });
  const certo = { donaGuardaETroca: true, veioCodigo: true, trocaDeuToken: false, statusDaTroca: 403, recusaDaTroca: `{"msg":"${MSG_S2_SUSPENSA} nesta conta."}`, barreira: b({}) };
  it("com a proteção desligada o código guardado vira token: 'falhou'", () => {
    expect(vereditoDoCodigoGuardado({ ...certo, trocaDeuToken: true, statusDaTroca: 200, recusaDaTroca: "" }).estado).toBe("falhou");
  });
  it("passa quando a troca é recusada pela suspensão da conta, ou porque o código foi apagado", () => {
    expect(vereditoDoCodigoGuardado(certo).estado).toBe("passou");
    expect(vereditoDoCodigoGuardado({ ...certo, statusDaTroca: 404, recusaDaTroca: '{"error_code":"flow_state_not_found","msg":"invalid flow state, no valid flow state found"}' }).estado).toBe("passou");
  });
  it("sem o controle (a dona guarda, troca e lê) é 'erro'", () => {
    expect(vereditoDoCodigoGuardado({ ...certo, donaGuardaETroca: false }).estado).toBe("erro");
  });
  it("recusa por outro motivo, ou erro do servidor, é 'erro': não dá para afirmar que a proteção agiu", () => {
    expect(vereditoDoCodigoGuardado({ ...certo, recusaDaTroca: '{"msg":"outra coisa"}' }).estado).toBe("erro");
    expect(vereditoDoCodigoGuardado({ ...certo, statusDaTroca: 500 }).estado).toBe("erro");
  });
  it("identidade errada ainda na conta é 'falhou'", () => {
    expect(vereditoDoCodigoGuardado({ ...certo, barreira: b({ aindaNaConta: true }) }).estado).toBe("falhou");
  });
  it("mundo com o gatilho: o Auth nem dá código; passa só com a barreira provada", () => {
    const semCodigo = { ...certo, veioCodigo: false, statusDaTroca: null, recusaDaTroca: "" };
    expect(vereditoDoCodigoGuardado({ ...semCodigo, barreira: b({ desfeitas: 0, banco: "recusou" }) }).estado).toBe("passou");
    expect(vereditoDoCodigoGuardado({ ...semCodigo, barreira: b({ desfeitas: 0, banco: "recusou", chegouAoAuthDoSistema: false }) }).estado).toBe("erro");
  });
});

describe("como uma ligação errada foi barrada · só passa com prova", () => {
  const base = { aindaNaConta: false, desfeitas: 0, recusa: "", banco: "deixou" as const, chegouAoAuthDoSistema: true };
  it("'o banco recusaria' só vale se a tentativa chegou à volta do Auth do sistema", () => {
    expect(julgarBarreira({ ...base, banco: "recusou" }).provada).toBe(true);
    const parouAntes = julgarBarreira({ ...base, banco: "recusou", chegouAoAuthDoSistema: false });
    expect(parouAntes.provada).toBe(false);
    expect(parouAntes.como).toContain("não chegou ao Auth do sistema");
    // as outras duas provas não dependem disso: são fatos medidos, não uma pergunta ao banco
    expect(julgarBarreira({ ...base, desfeitas: 1, chegouAoAuthDoSistema: false }).provada).toBe(true);
  });
  it("sem prova nenhuma, não é provada (o caso sai 'erro', nunca 'passou')", () => {
    expect(julgarBarreira(base)).toMatchObject({ provada: false, como: "sem prova de qual barreira agiu" });
    expect(julgarBarreira({ ...base, banco: "erro" }).provada).toBe(false);
  });
  it("a mensagem do gancho do token, sozinha, não prova que a identidade saiu", () => {
    const b = julgarBarreira({ ...base, recusa: `{"msg":"A identidade do Hub desta conta ${MSG_S2_IDENTIDADE}."}` });
    expect(b).toMatchObject({ provada: false, ganchoDoTokenRecusou: true });
  });
  it("valem: ligação feita e desfeita, recusa explícita do Auth com o motivo, e o banco que não aceita", () => {
    expect(julgarBarreira({ ...base, desfeitas: 1 })).toMatchObject({ provada: true, como: "a identidade nasceu e o sistema desfez" });
    expect(julgarBarreira({ ...base, recusa: "Identity is already linked to another user [identity_already_exists]" })).toMatchObject({ provada: true, authRecusouComMotivo: true });
    expect(julgarBarreira({ ...base, banco: "recusou" })).toMatchObject({ provada: true });
  });
  it("identidade errada ainda na conta nunca é provada, tenha o que tiver ao lado", () => {
    expect(julgarBarreira({ aindaNaConta: true, desfeitas: 3, recusa: "Identity is already linked", banco: "não perguntado", chegouAoAuthDoSistema: true }).provada).toBe(false);
  });
});

describe("a tentativa direta no Auth do sistema · o veredito", () => {
  const provada = julgarBarreira({ aindaNaConta: false, desfeitas: 0, recusa: "", banco: "recusou", chegouAoAuthDoSistema: true });
  const semProva = julgarBarreira({ aindaNaConta: false, desfeitas: 0, recusa: "", banco: "deixou", chegouAoAuthDoSistema: true });
  const nada = { registros: 0, perfis: 0, tabelaSemTrava: 1 };
  const certo = { donaLiaAntes: true, donaPeloMesmoCaminho: true, obteveToken: false, sequencia: null, erradaSaiuDaConta: true, donaVoltouALer: true, barreira: provada };
  const seq = (m: Partial<Sequencia>): Sequencia => ({ sessaoNaContaDeOutraPessoa: true, antesDeDesligar: nada, desligouAPropriaIdentidade: 200, identidadesDoHubNaContaDepois: 1, depoisDeDesligar: nada, renovacao: 403, comOTokenRenovado: null, trocaDeSenha: 403, ...m });

  it("passa só com os controles, sem token, sem sobra, com a dona lendo e com a prova da barreira", () => {
    expect(vereditoDoDireto(certo).estado).toBe("passou");
  });
  it("sem um controle é 'erro': a recusa não provaria nada", () => {
    expect(vereditoDoDireto({ ...certo, donaLiaAntes: false }).estado).toBe("erro");
    expect(vereditoDoDireto({ ...certo, donaPeloMesmoCaminho: false }).estado).toBe("erro");
  });
  it("com a proteção desligada sai token: é 'falhou', mesmo sem ler nada (não é mais 'parcial')", () => {
    const v = vereditoDoDireto({ ...certo, obteveToken: true, sequencia: seq({}) });
    expect(v.estado).toBe("falhou");
    expect(v.motivo).toContain("a sessão é na conta de outra pessoa");
    expect(vereditoDoDireto({ ...certo, obteveToken: true, sequencia: null }).estado).toBe("falhou");
  });
  it("a sequência do desligar aparece no motivo: ler com o mesmo token, renovar e trocar a senha", () => {
    const v = vereditoDoDireto({ ...certo, obteveToken: true, sequencia: seq({ depoisDeDesligar: { registros: 1, perfis: 1, tabelaSemTrava: 1 }, renovacao: 200, comOTokenRenovado: { registros: 1, perfis: 0, tabelaSemTrava: 1 }, trocaDeSenha: 200 }) });
    expect(v.estado).toBe("falhou");
    for (const frase of ["depois de desligar a própria identidade, o mesmo token leu tabela com trava", "a sessão foi renovada", "o token renovado leu tabela com trava", "trocou a senha da conta"]) expect(v.motivo, frase).toContain(frase);
  });
  it("o motivo só afirma o que os campos mostram", () => {
    const l = lerSequencia(seq({ sessaoNaContaDeOutraPessoa: false, antesDeDesligar: { registros: 0, perfis: 0, tabelaSemTrava: 0 } }));
    expect(l).toEqual({ leuComTrava: false, ficou: false, frases: [] });
    expect(lerSequencia(seq({})).frases).toEqual(["a sessão é na conta de outra pessoa", "leu a tabela que não tem a trava"]);
  });
  it("sem token, mas com a identidade errada na conta ou a dona sem ler: 'falhou'", () => {
    expect(vereditoDoDireto({ ...certo, erradaSaiuDaConta: false }).estado).toBe("falhou");
    expect(vereditoDoDireto({ ...certo, donaVoltouALer: false }).estado).toBe("falhou");
  });
  it("sem token e sem prova da barreira: 'erro', nunca 'passou'", () => {
    expect(vereditoDoDireto({ ...certo, barreira: semProva }).estado).toBe("erro");
  });
});
