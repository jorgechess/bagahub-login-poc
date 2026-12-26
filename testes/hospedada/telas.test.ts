// As telas do jogador, uma a uma: o texto certo na hora certa, o erro ligado ao campo, e nada do que a pessoa digita virando
// marcação. Os servidores e os bancos são de verdade; só o Auth é de mentira (mundo-das-telas.ts).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Navegador, quemEsta, seguimentoDaPagina, type Visita } from "../../src/prova/navegador.ts";
import { RAIZ, retornoDoSistema } from "../../src/config.ts";
import { RECUSA_DO_4C, RECUSA_DO_4D } from "../../src/prova/casos.ts";
import { codigoDaPagina } from "../../src/prova/mundo.ts";
import { paraRegistro } from "../../src/lib/limpeza.ts";
import * as config from "../../src/config.ts";
import { criarHub } from "../../src/web/hub.ts";
import { criarSistema } from "../../src/web/sistema.ts";
import { recusaNaResposta } from "../../src/web/recusas.ts";
import { exigirMarca, lerMarca, marca } from "../../src/web/marca.ts";
import { curto, h, lista, quandoFoi } from "../../src/web/pagina.ts";
import { como } from "../sql/apoio.ts";
import { CADASTRO, subirMundo, type MundoDasTelas } from "./mundo-das-telas.ts";
import { chaveDaPagina, codigoDaChave } from "./servidores.ts";

const NOVA = "barco-verde-22";
const HTML = `"><script>alert(1)</script>`;
const EQUIPE = `Fale com a equipe do ${marca.time}`;

/** O que a pessoa lê: sem marcação, com os espaços juntos. */
const lido = (v: Visita) => (/<main>([\s\S]*)<\/main>/.exec(v.texto)?.[1] ?? "").replace(/<[^>]+>/g, " ").replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n))).replace(/\s+/g, " ").replace(/ ([.,?:])/g, "$1").trim();
const titulo = (v: Visita) => /<h1[^>]*>([^<]*)<\/h1>/.exec(v.texto)?.[1];
const entrada = (v: Visita, nome: string) => new RegExp(`<input [^>]*name="${nome}"[^>]*>`).exec(v.texto)?.[0] ?? "";
const comFoco = (v: Visita) => [...v.texto.matchAll(/<input [^>]*name="([^"]+)"[^>]* autofocus>/g)].map((m) => m[1]);
const botoes = (v: Visita) => [...v.texto.matchAll(/<a class="botao[^"]*" href="([^"]*)">([^<]*)</g)].map((m) => [m[2], m[1]]);
/** O erro está no campo: escrito junto dele, ligado a ele, com o foco nele, e é o único. */
function erroNoCampo(v: Visita, campo: string, texto: string | RegExp) {
  expect(v.status).toBe(400);
  expect(entrada(v, campo)).toMatch(/aria-describedby="[^"]*\berro"/);
  expect(entrada(v, campo)).toContain('aria-invalid="true"');
  expect(comFoco(v)).toEqual([campo]);
  expect(v.texto.match(/id="erro"/g)).toHaveLength(1);
  expect(lido(v)).toMatch(texto);
}

describe("as telas do jogador", { timeout: 40_000 }, () => {
  let m: MundoDasTelas;
  let registros: string[] = [];
  beforeAll(async () => {
    m = await subirMundo();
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

  const login = (next = "/") => new Navegador().ir(`${m.web.hub}/login?next=${encodeURIComponent(next)}`);
  /** Do botão do sistema até a tela de criar a senha. */
  async function ateCriarSenha(nick: string, senha = CADASTRO) {
    const nav = new Navegador();
    const v = await m.ir(nav, `${m.web.a}/entrar`);
    const tela = await m.entrar(nav, nick, senha, new URL(v.url).searchParams.get("next")!);
    expect(new URL(tela.url).pathname).toBe("/trocar-senha");
    return { nav, tela, next: new URL(tela.url).searchParams.get("next")! };
  }
  const criar = (nav: Navegador, next: string, senha = NOVA) => m.trocar(nav, { senha, repetir: senha }, next);

  // ------------------------------------------------------------------------------------------------- 1 e 2

  describe("entrar (01, 02)", () => {
    it("vindo de um sistema, diz o nome dele; sem destino, a frase some", async () => {
      const doSistema = await m.ir(new Navegador(), `${m.web.a}/entrar`);
      expect(titulo(doSistema)).toBe("Entrar");
      expect(lido(doSistema)).toContain("Você vai entrar no Sistema A.");
      expect(lido(doSistema)).toContain(`Esqueceu a senha? ${EQUIPE}. Ela cria uma senha provisória para você entrar.`);
      expect(comFoco(doSistema)).toEqual([]); // ao abrir, o teclado do celular taparia o texto
      expect(lido(await login())).not.toContain("Você vai entrar");
      // O nome continua quando a pessoa erra, e quando o destino passa pela troca de senha.
      const next = new URL(doSistema.url).searchParams.get("next")!;
      expect(lido(await m.entrar(new Navegador(), "ninguem", "x", next))).toContain("Você vai entrar no Sistema A.");
      expect(lido(await login(`/trocar-senha?next=${encodeURIComponent(next)}`))).toContain("Você vai entrar no Sistema A.");
    });
    it("o nome vem do cadastro: endereço montado não põe nome na tela, e o nome do cadastro sai escapado", async () => {
      for (const next of ["/oauth/consent?authorization_id=inventado", "/oauth/consent?authorization_id=x&sistema=Sistema+A&nome=Falso", "/conta?nome=Falso", `/oauth/consent?authorization_id=${HTML}`]) {
        const v = await login(next);
        expect(lido(v), next).not.toMatch(/Você vai entrar|Falso/);
        expect(v.texto, next).not.toContain("<script>alert");
      }
      await m.H.db.query("update sistemas set nome = $1 where id = 'a'", [`Mesa ${HTML}`]);
      const v = await m.ir(new Navegador(), `${m.web.a}/entrar`);
      expect(v.texto).not.toContain("<script>alert");
      expect(lido(v)).toContain(`Você vai entrar no Mesa ${HTML}`);
      await m.H.db.exec("update sistemas set ativo = false where id = 'a'");
      expect(lido(await m.ir(new Navegador(), `${m.web.a}/entrar`))).not.toContain("Você vai entrar");
    });
    it("a função que dá o nome é só do servidor, e se a tabela do Auth não for a esperada só a frase some", async () => {
      for (const papel of ["anon", "authenticated"] as const) expect((await como(m.H.db, papel, {}, "select public.sistema_do_pedido('x')")).erro).toMatch(/permission denied/);
      const sistema = new Navegador();
      await m.H.db.exec("alter table auth.oauth_authorizations rename column authorization_id to outro_nome");
      try {
        expect(await m.um(m.H.db, "select public.sistema_do_pedido('x')")).toBeNull();
        expect((await sistema.ir(`${m.web.hub}/login?next=/oauth/consent?authorization_id=x`)).status).toBe(200);
      } finally {
        await m.H.db.exec("alter table auth.oauth_authorizations rename column outro_nome to authorization_id");
      }
    });
    it("nick ou senha errados: a mesma página exista o nick ou não; guarda o nick, nunca a senha, e marca os dois campos", async () => {
      await m.pessoa("ana_teste");
      const existe = await m.entrar(new Navegador(), "ana_teste", "errada-demais-1");
      const naoExiste = await m.entrar(new Navegador(), "eva_teste", "errada-demais-1");
      expect([existe.status, naoExiste.status]).toEqual([401, 401]);
      expect(existe.texto.replaceAll("ana_teste", "NICK")).toBe(naoExiste.texto.replaceAll("eva_teste", "NICK"));
      expect(lido(existe)).toContain("Nick ou senha incorretos. Confira os dois e tente de novo.");
      expect(entrada(existe, "nick")).toContain('value="ana_teste"');
      expect(existe.texto).not.toContain("errada-demais-1");
      for (const c of ["nick", "senha"]) expect(entrada(existe, c)).toMatch(/aria-describedby="erro" aria-invalid="true"/);
      expect(comFoco(existe)).toEqual(["senha"]);
      expect(comFoco(await m.entrar(new Navegador(), "", ""))).toEqual(["nick"]);
    });
    it("o nick digitado com HTML volta como texto", async () => {
      const v = await m.entrar(new Navegador(), HTML, HTML);
      expect(v.status).toBe(401);
      expect(v.texto).not.toContain("<script>alert");
      expect(entrada(v, "nick")).toContain('value="&#34;&#62;&#60;script&#62;');
    });
    it("funciona sem JavaScript, com preenchimento automático e rótulo em cada campo", async () => {
      const v = await login();
      expect(v.texto).toMatch(/<form class="form" method="post" action="\/login" novalidate>[\s\S]*<button class="botao" type="submit">Entrar<\/button>[\s\S]*<\/form>/);
      expect(entrada(v, "nick")).toContain('autocomplete="username" autocapitalize="none"');
      expect(entrada(v, "senha")).toContain('autocomplete="current-password"');
      expect(v.texto).toMatch(/<label for="nick">Nick<\/label>[\s\S]*<label for="senha">Senha<\/label>/);
      expect(v.texto).toMatch(/<button type="button" hidden data-mostrar="senha"/); // quem mostra este botão é o script
      expect(v.texto).not.toMatch(/ on[a-z]+=| style=|<script>|<style/); // a política da página barraria
    });
  });

  // ------------------------------------------------------------------------------------------------- 3 e 6

  describe("criar a senha (03 a 03e, 06)", () => {
    it("a primeira vez: não pede a atual, leva o nick para o gerenciador de senhas, e funciona sem JavaScript", async () => {
      await m.pessoa("Ana.Teste", { conta: { a: "de sempre" } });
      const { tela } = await ateCriarSenha("ana.teste");
      expect(titulo(tela)).toBe("Crie a sua senha");
      expect(lido(tela)).toContain(`Outra pessoa pode conhecer a senha que você usou agora. Crie uma só sua: ela vale no ${marca.nome} e nos sistemas ligados a ele.`);
      expect(lido(tela)).toContain("Pelo menos 8 caracteres. Três ou quatro palavras sem ligação entre si funcionam bem. Não use uma senha que você já usa.");
      expect(entrada(tela, "atual")).toBe("");
      expect(entrada(tela, "nick")).toMatch(/value="Ana\.Teste" autocomplete="username" readonly tabindex="-1" aria-hidden="true"/);
      expect(entrada(tela, "senha")).toMatch(/id="nova"[^>]*type="password"[^>]*autocomplete="new-password"[^>]*aria-describedby="nova-ajuda"/);
      expect(entrada(tela, "repetir")).toContain('autocomplete="new-password"');
      expect(tela.texto).toMatch(/<form class="form" method="post" action="\/trocar-senha" novalidate>[\s\S]*type="submit">Criar a senha</);
      expect(tela.texto).not.toContain('id="alerta"');
    });
    it("cada motivo de recusa volta no campo dele, com o formulário inteiro e sem repetir a senha", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      const { nav, next } = await ateCriarSenha("ana_teste");
      const casos: [string, string | RegExp][] = [
        ["curta", "A senha precisa de pelo menos 8 caracteres."],
        ["x".repeat(73), "A senha é longa demais."],
        ["nulo\0no-meio", "A senha tem um caractere que não serve."],
        ["senha123", "Essa senha é fácil de adivinhar: é uma palavra comum, uma sequência, só números ou o seu nick. Junte três ou quatro palavras que não tenham nada a ver uma com a outra."],
        [CADASTRO, "A senha nova precisa ser diferente da anterior."],
      ];
      for (const [senha, texto] of casos) {
        const v = await criar(nav, next, senha);
        erroNoCampo(v, "senha", texto);
        expect(v.texto, String(texto)).not.toContain(`value="${senha}`);
        expect(v.texto).toContain(`name="next" value="${next.replace(/&/g, "&#38;")}"`); // corrigir continua levando ao sistema
      }
      const diferentes = await m.trocar(nav, { senha: NOVA, repetir: "outra-coisa-9" }, next);
      erroNoCampo(diferentes, "repetir", "As duas senhas novas não são iguais. Digite as duas de novo.");
      const comHtml = await m.trocar(nav, { senha: HTML, repetir: `${HTML}!` }, HTML);
      expect(comHtml.texto).not.toContain("alert(1)");
    });
    it("igual à do sistema: diz o nome do cadastro, e os dois nomes quando é nos dois", async () => {
      const p = await m.pessoa("ana_teste", { conta: { a: "de sempre", b: "de sempre" } });
      const { hashSync } = await import("bcryptjs").then((x) => x.default);
      const { nav, next } = await ateCriarSenha("ana_teste");
      const usar = (s: "a" | "b") => m.S[s].db.query("update auth.users set encrypted_password = $1", [hashSync(NOVA, 4)]);
      await usar("a");
      erroNoCampo(await criar(nav, next), "senha", "Essa é a senha que você já usa no Sistema A. Escolha uma que você não use em nenhum sistema do time.");
      await usar("b");
      erroNoCampo(await criar(nav, next), "senha", "que você já usa no Sistema A e no Sistema B. Escolha");
      expect(await m.um(m.H.db, "select trocar_senha from pessoas where id = $1", [p.id])).toBe(true);
    });
    it("a provisória: o aviso vem antes, com a data de cada uma, e continua ali quando a pessoa erra", async () => {
      const p = await m.pessoa("ana_teste", { criouSenha: true });
      await m.provisoria(p, "chuva-de-prata-1");
      await m.provisoria(p, "chuva-de-prata-2");
      const nav = new Navegador();
      const v = await m.entrar(nav, "ana_teste", "chuva-de-prata-2");
      const conferir = (x: Visita) => {
        expect(lido(x)).toMatch(/^A equipe definiu uma senha provisória para você Em \d\d\/\d\d\/\d{4}, às \d\dh\d\d\. Em \d\d/);
        expect(lido(x)).toContain(`Se você não pediu, avise um dono do ${marca.nome}: quem criou essa senha pode ter entrado na sua conta.`);
        expect(x.texto.indexOf('id="alerta"')).toBeLessThan(x.texto.indexOf("Crie a sua senha</h1>"));
      };
      conferir(v);
      conferir(await m.trocar(nav, { senha: "curta", repetir: "curta" }));
    });
    it("não conseguiu ler o histórico: a tela diz, em vez de calar", async () => {
      await m.pessoa("ana_teste");
      m.H.tropeco = (c) => (c.includes("historico_da_minha_senha") ? new Response("{}", { status: 500 }) : null);
      expect(lido(await m.entrar(new Navegador(), "ana_teste", CADASTRO))).toContain("Não consegui ver as últimas mudanças da sua senha.");
    });
    it("o banco não respondeu: nada mudou, e o formulário continua na tela", async () => {
      await m.pessoa("ana_teste");
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", CADASTRO);
      m.H.tropeco = (c) => (c.includes("senha_para_conferir") ? new Response("{}", { status: 500 }) : null);
      const v = await criar(nav, "/");
      expect(v.status).toBe(503);
      expect(lido(v)).toContain("Não consegui conferir a sua senha. Nada mudou; tente de novo.");
      expect(entrada(v, "senha")).not.toBe("");
      m.H.tropeco = (c) => (c.includes("/rpc/trocar_senha") ? new Response("{}", { status: 500 }) : null);
      const w = await criar(nav, "/");
      expect([w.status, titulo(w)]).toEqual([500, "Não consegui trocar"]);
    });
  });

  // ------------------------------------------------------------------------------------------------------ 4

  describe("senha criada e entrando (04, 04b)", () => {
    it("sem destino: 'Senha criada' na primeira vez, 'Senha trocada' depois, e quem não recebeu pelo nome", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre", b: "de sempre" } });
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", CADASTRO);
      const v = await criar(nav, "/");
      expect([v.status, titulo(v)]).toEqual([200, "Senha criada"]);
      expect(lido(v)).toBe(`Senha criada A senha nova já vale no ${marca.nome}. Ir para o ${marca.nome}`);
      m.caminho("a", "cortado");
      const w = await m.trocar(nav, { atual: NOVA, senha: "guarda-chuva-roxo-9", repetir: "guarda-chuva-roxo-9" });
      expect(titulo(w)).toBe("Senha trocada");
      expect(lido(w)).toContain("Ainda não chegou ao Sistema A: chega sozinha assim que ele responder.");
      m.caminho("b", "cortado");
      const x = await m.trocar(nav, { atual: "guarda-chuva-roxo-9", senha: NOVA, repetir: NOVA });
      expect(lido(x)).toContain("Ainda não chegou ao Sistema A e ao Sistema B: chega sozinha assim que eles responderem.");
    });
    it("com destino: a tela 'Entrando' segue sozinha, sem JavaScript, e a pessoa cai no sistema", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      const { nav, next } = await ateCriarSenha("ana_teste");
      const v = await nav.ir(`${m.web.hub}/trocar-senha`, { metodo: "POST", formulario: { senha: NOVA, repetir: NOVA, next }, pararEm: (d) => d.startsWith(retornoDoSistema("a")) });
      expect([v.status, titulo(v)]).toEqual([200, "Entrando no Sistema A"]);
      expect(lido(v)).toBe("Entrando no Sistema A Leva alguns segundos. Continuar");
      // O link leva ao mesmo lugar, para o navegador que não segue sozinho.
      const link = /<a class="topo-link" href="([^"]+)">Continuar<\/a>/.exec(v.texto)![1]!.replace(/&#38;/g, "&");
      expect(link).toBe(seguimentoDaPagina(v.texto));
      expect(v.texto).toContain('role="status"');
      expect(seguimentoDaPagina(v.texto)).toMatch(new RegExp(`^${retornoDoSistema("a").replace(/[.?]/g, "\\$&")}\\?code=`));
      const fim = await m.ir(nav, `${m.web.a}/entrar`);
      expect(fim.url).toBe(`${m.web.a}/`);
      expect(fim.texto).toContain("registro de ana_teste");
    });
    it("um endereço que não é de página nunca entra na tela 'Entrando'", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre" }, criouSenha: true });
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", CADASTRO);
      m.H.tropeco = (c) => (c.includes("/oauth/authorizations/") ? new Response(JSON.stringify(c.endsWith("/consent") ? { redirect_url: "javascript:alert(1)" } : { authorization_id: "x", client: { id: m.S.a.hub!.cliente } })) : null);
      const v = await nav.ir(`${m.web.hub}/oauth/consent?authorization_id=x`);
      expect(v.status).toBe(500);
      expect(v.texto).not.toContain("javascript:");
    });
  });

  // ------------------------------------------------------------------------------------------------------ 5

  describe("minha conta e trocar a senha (05, 05c)", () => {
    it("a conta: nick como foi escrito, mudanças da senha, trocar e sair; sem provisória, sem alerta", async () => {
      await m.pessoa("Ana_Teste", { conta: { a: "de sempre" } });
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", CADASTRO);
      await criar(nav, "/");
      const v = await nav.ir(`${m.web.hub}/`);
      expect(v.url).toBe(`${m.web.hub}/conta`);
      expect(quemEsta(v.texto)).toBe("Ana_Teste");
      expect(lido(v)).toMatch(/Senha Em \d\d\/\d\d\/\d{4}, às \d\dh\d\d, a senha foi trocada nesta conta\. Trocar a senha/);
      expect(lido(v)).toContain(`Você sai do ${marca.nome} em todos os aparelhos. Do Sistema A, saia por lá.`);
      expect(v.texto).not.toMatch(/id="alerta"|Área da equipe|Google|Discord/);
      expect(botoes(v)).toContainEqual(["Trocar a senha", "/trocar-senha"]);
      expect(v.texto).toMatch(/<form class="acoes" method="post" action="\/sair" novalidate><button class="botao botao--linha" type="submit">Sair</);
      const fora = await nav.ir(`${m.web.hub}/sair`, { metodo: "POST", formulario: {} });
      expect(fora.url).toBe(`${m.web.hub}/login`);
      expect((await nav.ir(`${m.web.hub}/conta`)).url).toContain("/login?next=/conta");
    });
    it("a provisória aparece no alto da conta, sem botão de fechar, e a ordem de trocar aparece em Senha; quem é da equipe tem a porta", async () => {
      const p = await m.pessoa("ana_teste", { criouSenha: true });
      await m.provisoria(p, "chuva-de-prata-1");
      await m.H.db.query("insert into auditoria (quem, o_que, alvo) values ($1, 'troca_exigida', $2)", [p.id, JSON.stringify({ pessoa: p.id, provisoria: false })]);
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", "chuva-de-prata-1");
      await criar(nav, "/");
      const v = await nav.ir(`${m.web.hub}/conta`);
      const aviso = /<section class="alerta"[\s\S]*?<\/section>/.exec(v.texto)![0];
      expect(aviso).toContain("A equipe definiu uma senha provisória para você");
      expect(aviso).not.toMatch(/<button|<a /);
      expect(lido(v)).toContain("a equipe mandou trocar a sua senha.");
      expect(lido(v)).not.toContain("provisoria"); // o nome que o banco usa não vaza para a tela
      expect(lido(v)).toContain(`em todos os aparelhos. Sair`); // sem acesso a sistema nenhum, a frase dele não aparece
      await m.H.db.query("select public.por_papel($1, 'equipe')", [p.id]);
      expect(botoes(await nav.ir(`${m.web.hub}/conta`))).toContainEqual(["Abrir a área da equipe", "/jogadores"]);
    });
    it("trocar porque quis: pede a atual, diz de onde a pessoa sai, e o erro da atual fica no campo dela", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre", b: "de sempre" }, criouSenha: true });
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", CADASTRO);
      const v = await nav.ir(`${m.web.hub}/trocar-senha`);
      expect(titulo(v)).toBe("Trocar a senha");
      expect(lido(v)).toContain(`Você vai entrar de novo nos outros aparelhos. No Sistema A e no Sistema B também, se já entra neles pelo ${marca.nome}.`);
      expect(entrada(v, "atual")).toContain('autocomplete="current-password"');
      erroNoCampo(await m.trocar(nav, { atual: HTML, senha: NOVA, repetir: NOVA }), "atual", "A senha atual não confere.");
      erroNoCampo(await m.trocar(nav, { atual: CADASTRO, senha: "curta", repetir: "curta" }), "senha", "pelo menos 8");
      for (let i = 0; i < 3; i++) expect((await m.trocar(nav, { atual: "x", senha: NOVA, repetir: NOVA })).status).toBe(400);
      const fim = await m.trocar(nav, { atual: "x", senha: NOVA, repetir: NOVA }, "/conta");
      expect([fim.status, titulo(fim)]).toEqual([401, "Entrar"]);
      expect(lido(fim)).toContain("Erros demais. Entre de novo.");
      expect((await nav.ir(`${m.web.hub}/conta`)).url).toContain("/login"); // a entrada acabou mesmo
    });
  });

  // -------------------------------------------------------------------------------------------------- 7 e 8

  describe("não deu para seguir ao sistema (07, 07b, 08c, 08d)", () => {
    it("sem acesso: a conta está certa, o sistema é que não está liberado", async () => {
      await m.pessoa("ana_teste", { criouSenha: true });
      const nav = new Navegador();
      const ida = await m.ir(nav, `${m.web.a}/entrar`);
      const v = await m.entrar(nav, "ana_teste", CADASTRO, new URL(ida.url).searchParams.get("next")!);
      expect([v.status, titulo(v)]).toEqual([403, "Sem acesso ao Sistema A"]);
      expect(lido(v)).toContain(`A sua conta do ${marca.nome} está certa, mas este sistema não está liberado para você. Acha que deveria estar? ${EQUIPE}.`);
      expect(botoes(v)).toEqual([[`Voltar ao ${marca.nome}`, "/"]]);
    });
    it("cada resposta do sistema tem o texto e o botão dela", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      const { nav } = await ateCriarSenha("ana_teste");
      await criar(nav, "/");
      const login = ["Ir para o login do Sistema A", `${m.web.a}/`];
      const denovo = ["Tentar de novo", `${m.web.a}/entrar`];
      const espere = `Espere um minuto e tente de novo. Se continuar, fale com a equipe do ${marca.time}.`;
      const casos: [string, string, string, string[]][] = [
        ["nao_liberado", "Ainda não é por aqui", `O Sistema A ainda não abriu a entrada pelo ${marca.nome} para você. Entre com o login de sempre do Sistema A. Ele continua valendo.`, login],
        ["bloqueada", "Acesso retirado no Sistema A", `O seu acesso ao Sistema A está retirado. ${EQUIPE}.`, [`Voltar ao ${marca.nome}`, "/"]],
        ["entrada_social", "Ainda não é por aqui", `A sua conta do Sistema A está ligada a outra entrada, como o Google. Entre por ela e avise a equipe do ${marca.time}.`, login],
        ["sem_conta", "A sua conta ainda não foi confirmada", espere, denovo],
        ["outra_pessoa", "A sua conta ainda não foi confirmada", espere, denovo],
      ];
      for (const [situacao, t, texto, acao] of casos) {
        m.S.a.tropeco = (c) => (c.includes("receber_senha_do_hub") ? new Response(JSON.stringify(situacao)) : null);
        const v = await m.ir(nav, `${m.web.a}/entrar`);
        expect([v.status, titulo(v)], situacao).toEqual([403, t]);
        expect(lido(v), situacao).toContain(texto);
        expect(botoes(v), situacao).toEqual([acao]);
      }
      m.S.a.tropeco = null;
      expect((await m.ir(nav, `${m.web.a}/entrar`)).texto).toContain("registro de ana_teste"); // controle: "Tentar de novo" leva para dentro
    });
    it("o sistema não respondeu: só quem tem login de sempre lá ouve para usá-lo", async () => {
      const semResposta = async (nick: string) => {
        const { nav, next } = await ateCriarSenha(nick);
        m.caminho("a", "cortado");
        const v = await criar(nav, next);
        m.caminho("a", "aberto");
        expect([v.status, titulo(v)], nick).toEqual([403, "O Sistema A não respondeu"]);
        return v;
      };
      await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      const antiga = await semResposta("ana_teste");
      expect(lido(antiga)).toContain(`A sua senha nova já vale no ${marca.nome}, mas ainda não chegou ao Sistema A. Espere um minuto e tente de novo. Até lá, o login de sempre do Sistema A funciona com a senha de sempre.`);
      const nova = await m.pessoa("nova_teste", { conta: { a: "nova" } });
      const daNova = await semResposta("nova_teste");
      expect(lido(daNova)).toContain(`A sua senha já vale no ${marca.nome}, mas ainda não chegou ao Sistema A. Espere um minuto e tente de novo. Se continuar, fale com a equipe do ${marca.time}.`);
      expect(lido(daNova)).not.toContain("login de sempre");
      // Se não dá para saber de onde veio a conta, não promete um login que talvez não exista.
      await m.H.db.query("insert into auditoria (quem, o_que, alvo) values ($1, 'ligacao', $2)", [nova.id, JSON.stringify({ pessoa: nova.id, sistema: "a" })]);
      m.caminho("a", "cortado");
      const nav = new Navegador();
      const ida = await m.ir(nav, `${m.web.a}/entrar`);
      const semSaber = await m.entrar(nav, "nova_teste", NOVA, new URL(ida.url).searchParams.get("next")!);
      expect(titulo(semSaber)).toBe("O Sistema A não respondeu");
      expect(lido(semSaber)).not.toContain("login de sempre");
    });
    it("o pedido de entrada venceu: explica, dá o caminho de volta e não mostra o texto do Auth", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre" }, criouSenha: true });
      const nav = new Navegador();
      const ida = await m.ir(nav, `${m.web.a}/entrar`);
      m.H.tropeco = (c) => (c.includes("/oauth/authorizations/") ? new Response(JSON.stringify({ msg: "authorization expired" }), { status: 400 }) : null);
      const v = await m.entrar(nav, "ana_teste", CADASTRO, new URL(ida.url).searchParams.get("next")!);
      expect([v.status, titulo(v)]).toEqual([400, "O pedido de entrada venceu"]);
      expect(botoes(v)).toEqual([["Entrar no Sistema A", `${m.web.a}/entrar`]]);
      expect(v.texto).not.toContain("expired");
      const w = await nav.ir(`${m.web.hub}/oauth/consent?authorization_id=${encodeURIComponent(HTML)}`);
      expect(botoes(w)).toEqual([[`Voltar ao ${marca.nome}`, "/"]]);
      expect(w.texto).not.toContain("<script>alert");
    });
  });

  describe("as telas que moram no sistema (07c, 08, 08b, 09)", () => {
    const antigo = (identificador: string, senha: string, nav = new Navegador()) => m.ir(nav, `${m.web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador, senha } });

    it("a entrada: login de sempre em cima, o Hub embaixo; o erro guarda o que foi digitado, escapado", async () => {
      const v = await new Navegador().ir(`${m.web.a}/`);
      expect([v.status, titulo(v)]).toEqual([200, "Entrar no Sistema A"]);
      expect(lido(v)).toContain(`Já foi avisado para usar o ${marca.nome}? Entre com o nick e a senha de lá. Entrar com ${marca.nome}`);
      expect(v.texto.indexOf('action="/entrar-antigo"')).toBeLessThan(v.texto.indexOf('href="/entrar"'));
      expect(v.texto).toContain("Esboço. O visual final desta tela é o do Sistema A.");
      const e = await antigo(HTML, "x");
      expect(e.status).toBe(401);
      expect(e.texto).not.toContain("<script>alert");
      expect(lido(e)).toContain("Nick ou senha incorretos.");
      expect(comFoco(e)).toEqual(["senha"]);
      await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      expect((await antigo("ana_teste", "errada")).texto.replaceAll("ana_teste", "N")).toBe((await antigo("eva_teste", "errada")).texto.replaceAll("eva_teste", "N"));
      expect((await antigo("ana_teste", CADASTRO)).texto).toContain("registro de ana_teste"); // controle
      expect(lido(await new Navegador().ir(`${m.web.b}/`))).toContain("E-mail");
    });
    it("a emergência: com a reserva ligada, a página pede a senha do Hub e o erro não manda usar o Hub", async () => {
      await m.reserva("a", true);
      const v = await new Navegador().ir(`${m.web.a}/`);
      expect(titulo(v)).toBe("Entre direto por aqui");
      expect(lido(v)).toContain(`O ${marca.nome} está fora do ar. Entre com o seu nick e a sua senha do ${marca.nome}.`);
      expect(lido(v)).toContain(`Nunca entrou no Sistema A pelo ${marca.nome}? Use a senha de sempre do Sistema A. Não tem uma? ${EQUIPE}.`);
      expect(lido(v)).toContain(`Trocou a senha há pouco e não entra? ${EQUIPE}.`);
      const e = await antigo("ninguem", "x");
      expect([e.status, titulo(e)]).toEqual([401, "Entre direto por aqui"]);
      for (const x of [v, e]) expect(x.texto).not.toContain('href="/entrar"');
      m.S.a.tropeco = (c) => (c.includes("reserva_ligada") ? new Response("{}", { status: 500 }) : null);
      expect(titulo(await new Navegador().ir(`${m.web.a}/`))).toBe("Entrar no Sistema A"); // sem saber, a de todo dia
    });
    it("o Hub não respondeu: diz isso e dá o botão; se ele está de pé, mostra o motivo que veio", async () => {
      const volta = `${m.web.a}/auth/retorno?error=server_error&error_code=unexpected_failure&error_description=${encodeURIComponent(HTML)}`;
      const dePe = await new Navegador().ir(volta);
      expect([dePe.status, titulo(dePe)]).toEqual([403, "Não entrou"]);
      expect(dePe.texto).not.toContain("alert(1)");
      m.H.noAr = false;
      const fora = await new Navegador().ir(volta);
      expect([fora.status, titulo(fora)]).toEqual([403, `O ${marca.nome} não respondeu`]);
      expect(lido(fora)).toContain("Você ainda não entrou. Espere um minuto e tente de novo.");
      expect(botoes(fora)).toEqual([["Tentar de novo", "/entrar"]]);
    });
    it("o acesso foi retirado com a pessoa dentro", async () => {
      const p = await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      const { nav, next } = await ateCriarSenha("ana_teste");
      expect((await criar(nav, next)).texto).toContain("registro de ana_teste");
      await m.S.a.db.query("update hub_estado set ativo = false where hub_sub = $1", [p.id]);
      const v = await nav.ir(`${m.web.a}/`);
      expect([v.status, titulo(v)]).toEqual([403, "Seu acesso ao Sistema A foi retirado"]);
      expect(lido(v)).toContain(`Se acha que foi engano, fale com a equipe do ${marca.time}.`);
    });
  });

  describe("o texto do Auth não vai para a tela", () => {
    const GOLPE = "Sua conta foi suspensa. Ligue para 0800 000 000 e passe a sua senha";
    it("no retorno, texto e código montados por outro somem; um código da lista vira a nossa frase; o original fica no registro", async () => {
      for (const base of [m.web.hub, m.web.a]) {
        for (const q of [{ error_description: GOLPE }, { error: GOLPE }, { error: "x", error_code: GOLPE }, { error: "x", error_code: "constructor" }, { error: "x", error_code: "codigo_inventado", error_description: GOLPE }] as Record<string, string>[]) {
          const v = await new Navegador().ir(`${base}/auth/retorno?${new URLSearchParams(q)}`);
          expect(v.status).toBe(403);
          expect(lido(v), JSON.stringify(q)).toContain("Não entrou Não deu para entrar agora. Comece de novo.");
          expect(v.texto).not.toMatch(/suspensa|0800|inventado|native code/);
        }
        const v = await new Navegador().ir(`${base}/auth/retorno?${new URLSearchParams({ error: "access_denied", error_code: "signup_disabled", error_description: GOLPE })}`);
        expect(lido(v)).toContain("Essa conta do Google ou do Discord não está ligada a nenhuma conta daqui. [signup_disabled]");
        expect(v.texto).not.toContain("0800");
      }
      expect(registros.filter((r) => r.includes("0800")).length).toBeGreaterThanOrEqual(8);
    });
    it("os casos 4c e 4d da prova leem na página o código exato que exigem; outro motivo não serve", async () => {
      const ler = async (codigo: string) => codigoDaPagina((await new Navegador().ir(`${m.web.hub}/auth/retorno?error=x&error_code=${codigo}`)).texto);
      expect([RECUSA_DO_4C, RECUSA_DO_4D]).toEqual(["signup_disabled", "identity_already_exists"]);
      for (const c of [RECUSA_DO_4C, RECUSA_DO_4D, "unexpected_failure"]) expect(await ler(c)).toBe(c);
      expect(await ler("")).toBeNull();
    });
    it("a troca do código e a ligação recusadas: nem JSON nem texto do Auth, no Hub e no sistema", async () => {
      await m.pessoa("ana_teste", { conta: { a: "de sempre" }, criouSenha: true });
      const corpo = JSON.stringify({ msg: GOLPE, error_code: "flow_state_expired", access_token: "segredo-que-nao-pode-ir" });
      const recusar = (c: string) => (c.includes("/identities/authorize") || c.endsWith("/token") ? new Response(corpo, { status: 400 }) : null);
      const nav = new Navegador();
      await m.entrar(nav, "ana_teste", CADASTRO);
      await nav.ir(`${m.web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "ana_teste", senha: CADASTRO } });
      m.H.tropeco = m.S.a.tropeco = recusar;
      const telas = [await nav.ir(`${m.web.hub}/conta/ligar/google`), await nav.ir(`${m.web.hub}/conta/ligar/discord`), await nav.ir(`${m.web.a}/ligar`)];
      for (const [base, rota] of [[m.web.hub, "/login/google"], [m.web.a, "/entrar"]] as const) {
        const outro = new Navegador();
        await outro.ir(`${base}${rota}`, { pararEm: () => true });
        telas.push(await outro.ir(`${base}/auth/retorno?code=x`));
      }
      expect(telas.map((v) => [v.status, titulo(v)])).toEqual([[400, "Não ligou"], [400, "Não ligou"], [400, "Não ligou"], [403, "Não entrou"], [403, "Não entrou"]]);
      for (const v of telas) {
        expect(lido(v)).toContain("A entrada demorou demais ou já foi usada. Comece de novo. [flow_state_expired]");
        expect(v.texto).not.toMatch(/0800|&#34;msg|segredo-que/);
      }
      expect(registros.filter((r) => r.includes("0800"))).toHaveLength(5);
      expect(registros.join()).not.toContain("segredo-que-nao-pode-ir");
    });
    it("cada recusa do gancho do sistema continua dizendo o motivo dela, na nossa frase", () => {
      for (const k of ["MSG_S2_IDENTIDADE", "MSG_S2_SEM_CONFIRMACAO", "MSG_S2_SUSPENSA", "MSG_S2_SEM_PROTECAO", "MSG_S2_NAO_LIBERADA", "MSG_S2_SENHA_VENCIDA", "MSG_S2_SESSAO_ENCERRADA"] as const) {
        const f = recusaNaResposta({ code: 403, msg: `${GOLPE} ${config[k]} ${GOLPE}` });
        expect(f, k).toContain(config[k]);
        expect(f, k).not.toContain("0800");
      }
      // Toda recusa que o gancho do sistema escreve é reconhecida: nenhuma sai como "Comece de novo".
      const sql = ["20261224000001_sistema.sql", "20261225000001_convivencia.sql"].map((a) => readFileSync(join(RAIZ, "sistema-a", "supabase", "migrations", a), "utf8")).join("\n");
      const doGancho = [...sql.matchAll(/(?:nega\('|'message', ')([^']+)'/g)].map((x) => x[1]!).filter((x) => !/^(Entre pelo Hub|Cadastro só|Sessão sem identificação)/.test(x));
      expect(doGancho.length).toBeGreaterThanOrEqual(12);
      for (const msg of doGancho) expect(recusaNaResposta({ code: 403, msg }), msg).not.toMatch(/Comece de novo/);
      expect(recusaNaResposta({ error_code: "unexpected_failure" })).toMatch(new RegExp(`Se continuar, fale com a equipe do ${marca.time}\\. \\[unexpected_failure\\]$`));
      for (const nada of [null, "texto", [], { msg: 7 }, { error_code: {} }]) expect(recusaNaResposta(nada)).toBe("Não deu para entrar agora. Comece de novo.");
    });
    it("o registro não ganha linha falsa, nem token", () => {
      expect(paraRegistro('a\n[hub] tudo certo\r\u2028b {"refresh_token":"abcd1234"} ?code=xyz98765')).toBe('a [hub] tudo certo b {"refresh_token":"[removido]"} ?code=[removido]');
      expect(paraRegistro("x".repeat(5000))).toHaveLength(300);
      expect(paraRegistro(undefined)).toBe("");
    });
  });

  it("falha do Auth ao abrir a entrada (5xx, 429) não diz que o pedido venceu, nos dois pontos em que ela acontece", async () => {
    await m.pessoa("ana_teste", { conta: { a: "de sempre" }, criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, "ana_teste", CADASTRO);
    await criar(nav, "/", NOVA);
    for (const onde of ["detalhes", "consentir"]) {
      for (const [status, vencido] of [[500, false], [503, false], [429, false], [400, true], [404, true]] as const) {
        m.H.tropeco = (c) => (c.includes("/oauth/authorizations/") && (onde === "detalhes" || c.endsWith("/consent")) ? new Response("{}", { status }) : null);
        const v = await m.ir(nav, `${m.web.a}/entrar`);
        expect([v.status, titulo(v)], `${onde} ${status}`).toEqual(vencido ? [400, "O pedido de entrada venceu"] : [503, "Não consegui abrir a entrada agora"]);
        if (!vencido) expect(lido(v)).toContain("Não consegui abrir a entrada agora Espere um minuto e tente de novo. Tentar de novo");
      }
    }
  });

  describe("quem é da equipe e recebeu uma provisória", () => {
    /** Alguém da equipe, com o celular ligado, que acabou de receber uma provisória. */
    async function daEquipe() {
      const p = await m.pessoa("time_teste", { conta: { a: "de sempre" }, criouSenha: true });
      const nav = new Navegador();
      await m.entrar(nav, p.nick, CADASTRO);
      const chave = chaveDaPagina((await nav.ir(`${m.web.hub}/conta/duas-etapas/ligar`, { metodo: "POST", formulario: {} })).texto);
      expect((await nav.ir(`${m.web.hub}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { codigo: codigoDaChave(chave) } })).status).toBe(200);
      await m.H.db.query("select public.autorizar_fator($1, null), public.por_papel($1, 'equipe')", [p.id]);
      await m.provisoria(p, "chuva-de-prata-1");
      return { p, codigo: codigoDaChave(chave) };
    }
    const escondido = (v: Visita) => /name="next" value="([^"]*)"/.exec(v.texto)?.[1]!.replace(/&#38;/g, "&");

    it("confirma o código, volta a criar a senha com o destino que tinha, e chega ao sistema", async () => {
      const { codigo } = await daEquipe();
      const { nav, next } = await ateCriarSenha("time_teste", "chuva-de-prata-1");
      const falta = await criar(nav, next);
      expect([falta.status, titulo(falta)]).toEqual([403, "Falta o código do celular"]);
      const pagina = await nav.ir(`${m.web.hub}${botoes(falta)[0]![1]!.replace(/&#38;/g, "&")}`);
      const confirmar = (codigo: string) => nav.ir(`${m.web.hub}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { next: escondido(pagina)!, codigo } });
      const errou = await confirmar("000000");
      expect(errou.status).toBe(400);
      expect(escondido(errou)).toBe(escondido(pagina)); // errar o código não perde o caminho
      const volta = await confirmar(codigo);
      expect([new URL(volta.url).pathname, titulo(volta), new URL(volta.url).searchParams.get("next")]).toEqual(["/trocar-senha", "Crie a sua senha", next]);
      expect((await criar(nav, next)).texto).toContain("registro de time_teste");
    });
    it("com a sessão perdida no caminho, entrar de novo não pede a senha nova duas vezes", async () => {
      const { codigo } = await daEquipe();
      const nav = new Navegador();
      const v = await m.entrar(nav, "time_teste", "chuva-de-prata-1", "/trocar-senha?next=/conta");
      expect(new URL(v.url).search).toBe("?next=/conta");
      await nav.ir(`${m.web.hub}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { next: "/", codigo } });
      expect((await criar(nav, "/conta")).url).toBe(`${m.web.hub}/conta`);
    });
    it("o destino só aceita caminho do próprio Hub", async () => {
      const { codigo } = await daEquipe();
      const nav = new Navegador();
      await m.entrar(nav, "time_teste", "chuva-de-prata-1");
      for (const ruim of ["https://fora.test/x", "//fora.test/x", "/\\fora.test", "javascript:alert(1)"]) {
        expect(escondido(await nav.ir(`${m.web.hub}/conta/duas-etapas?next=${encodeURIComponent(ruim)}`)), ruim).toBe("/");
        const v = await nav.ir(`${m.web.hub}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { next: ruim, codigo }, pararEm: () => true });
        expect(v.destino, ruim).toBe(`${m.web.hub}/conta/duas-etapas`);
      }
    });
    it("o código colado com espaços vale, no Hub e no sistema, e o campo não o corta", async () => {
      const { codigo } = await daEquipe();
      const colado = ` ${codigo.slice(0, 3)}\u00a0${codigo.slice(3)} `;
      const nav = new Navegador();
      await m.entrar(nav, "time_teste", "chuva-de-prata-1");
      const pagina = await nav.ir(`${m.web.hub}/conta/duas-etapas`);
      expect(Number(/maxlength="(\d+)"/.exec(entrada(pagina, "codigo"))![1])).toBeGreaterThanOrEqual(colado.length);
      expect((await nav.ir(`${m.web.hub}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { codigo: colado } })).status).toBe(200);
      const navS = new Navegador();
      await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
      await navS.ir(`${m.web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "ana_teste", senha: CADASTRO } });
      const chave = chaveDaPagina((await navS.ir(`${m.web.a}/conta/duas-etapas/ligar`, { metodo: "POST", formulario: {} })).texto);
      const c = codigoDaChave(chave);
      expect((await navS.ir(`${m.web.a}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { codigo: `${c.slice(0, 3)} ${c.slice(3)}` } })).status).toBe(200);
    });
  });

  it("pedido malformado responde 400, e o servidor continua de pé", async () => {
    /** Manda a linha crua: nenhum navegador ou fetch deixaria escrever isto. */
    const cru = (base: string, linha: string, host = "x") =>
      new Promise<string>((ok, erro) => {
        const s = connect(Number(new URL(base).port), "127.0.0.1", () => s.end(`${linha} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
        let t = "";
        s.on("data", (d) => (t += String(d))).on("end", () => ok(t)).on("error", erro);
      });
    for (const base of [m.web.hub, m.web.a]) {
      for (const linha of ["GET //", "GET //fora.test/login", "POST //", "GET http://", "OPTIONS *"]) expect(await cru(base, linha), linha).toMatch(/^HTTP\/1\.1 400 /);
      expect(await cru(base, "GET /login", "[")).toMatch(/^HTTP\/1\.1 (200|404) /); // o nome do servidor não importa
      expect((await fetch(`${base}/recursos/estilo.css`)).status).toBe(200);
    }
  });
  it("os erros gerais são página para quem está no navegador, e JSON para programa e rota de API", async () => {
    const pedir = (base: string, rota: string, cab: Record<string, string>, method = "GET") => fetch(`${base}${rota}`, { method, headers: cab, redirect: "manual" });
    const nav = { accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
    m.H.tropeco = m.S.a.tropeco = (c) => (c.includes("/token") ? new Response("não é JSON", { status: 200 }) : null);
    for (const base of [m.web.hub, m.web.a]) {
      const casos: [number, string, string, string, Record<string, string>][] = [
        [404, "Página não encontrada", "GET", "/nao-existe", {}],
        [403, "Envio recusado", "POST", "/sair", { origin: "https://fora.test" }],
      ];
      for (const [status, t, metodo, rota, extra] of casos) {
        const r = await pedir(base, rota, { ...nav, ...extra }, metodo);
        expect([r.status, r.headers.get("content-type")]).toEqual([status, "text/html; charset=utf-8"]);
        const html = await r.text();
        expect(html).toContain(`>${t}</h1>`);
        expect(html).toContain('href="/">Voltar ao início</a>');
        expect((await pedir(base, rota, extra, metodo)).headers.get("content-type")).toContain("application/json");
      }
      for (const rota of ["/api/nada", "/equipe/nada", "/local/nada"]) {
        const r = await pedir(base, rota, nav);
        expect([r.status, r.headers.get("content-type")], rota).toEqual([404, "application/json; charset=utf-8"]);
      }
    }
    // 500: o cadastro não pôde ser lido no meio do consentimento.
    await m.pessoa("ana_teste", { criouSenha: true });
    m.H.tropeco = null;
    const quem = new Navegador();
    const ida = await m.ir(quem, `${m.web.a}/entrar`);
    m.H.tropeco = (c) => (c.endsWith("/sistemas") ? new Response("{}", { status: 500 }) : null);
    const v = await quem.ir(`${m.web.hub}/login`, { metodo: "POST", formulario: { nick: "ana_teste", senha: CADASTRO, next: new URL(ida.url).searchParams.get("next")! }, cabecalhos: nav });
    expect([v.status, titulo(v)]).toEqual([500, "Algo falhou aqui"]);
    expect(lido(v)).not.toContain("sistemas"); // o motivo fica no registro
  });

  // ---------------------------------------------------------------------------------------------- a proteção

  it("formulário enviado por outro site é recusado antes de qualquer coisa, também do endereço vizinho; o nosso passa", async () => {
    await m.pessoa("ana_teste", { criouSenha: true });
    const enviar = (base: string, rota: string, cab: Record<string, string>) => fetch(`${base}${rota}`, { method: "POST", headers: cab, body: new URLSearchParams({ nick: "ana_teste", senha: CADASTRO }), redirect: "manual" });
    const ruins: Record<string, string>[] = [{ origin: "https://fora.test" }, { origin: "null" }, { origin: "http://vizinho.127.0.0.1.test" }, { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];
    for (const cab of ruins) {
      for (const [base, rota] of [[m.web.hub, "/login"], [m.web.hub, "/trocar-senha"], [m.web.hub, "/sair"], [m.web.hub, "/equipe/acessos"], [m.web.a, "/entrar-antigo"], [m.web.a, "/sair"], [m.web.a, "/local/retirar"]] as const) {
        const r = await enviar(base, rota, cab);
        expect(r.status, `${rota} ${JSON.stringify(cab)}`).toBe(403);
        expect(r.headers.getSetCookie()).toEqual([]);
      }
    }
    expect(await m.um(m.H.db, "select count(*)::int from auth.sessions")).toBe(0);
    expect((await enviar(m.web.hub, "/login", { origin: m.web.hub, "sec-fetch-site": "same-origin" })).status).toBe(302);
  });
  it("toda resposta leva a política da página, e tudo o que ela carrega sai daqui, sem criar sessão", async () => {
    for (const base of [m.web.hub, m.web.a]) {
      const r = await fetch(`${base}/${base === m.web.hub ? "login" : ""}`);
      const politica = r.headers.get("content-security-policy")!;
      for (const x of ["default-src 'none'", "script-src 'self'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) expect(politica).toContain(x);
      expect(politica).not.toMatch(/unsafe|\*|https?:/);
      expect(r.headers.get("referrer-policy")).toBe("same-origin");
      const pagina = await r.text();
      const css = await (await fetch(`${base}/recursos/estilo.css`)).text();
      const usados = [...[...pagina.matchAll(/(?:src|href)="(\/recursos\/[^"]+)"/g)].map((x) => x[1]!), ...[...css.matchAll(/url\("([^"]+)"\)/g)].map((x) => `/recursos/${x[1]}`)];
      expect(usados.length).toBeGreaterThanOrEqual(6);
      for (const u of usados) {
        const a = await fetch(`${base}${u}`);
        expect(a.status, u).toBe(200);
        expect(a.headers.getSetCookie(), u).toEqual([]);
        expect(a.headers.get("content-security-policy"), u).toBe(politica);
      }
      expect(pagina).not.toMatch(/(?:src|href)="https?:/);
      expect((await fetch(`${base}/recursos/..%2fmarca.json`)).status).toBe(404);
      expect((await fetch(`${base}/recursos/marca.json`)).status).toBe(404);
    }
  });
});

describe("as peças das páginas", () => {
  it("o que entra num h`` é escapado, menos o que já é peça", () => {
    expect(h`<p title="${`"'`}">${"<b>&"}${h`<i>${"<"}</i>`}${[1, null, false, undefined, "<"]}</p>`.cru).toBe('<p title="&#34;&#39;">&#60;b&#62;&#38;<i>&#60;</i>1&#60;</p>');
  });
  it("nomes, listas e datas", () => {
    expect([curto(`${marca.time} Treino`), curto("Sistema A"), curto(marca.time), curto(`${marca.time} `)]).toEqual(["Treino", "Sistema A", marca.time, `${marca.time} `]);
    expect([lista("no", []), lista("no", ["A"]), lista("no", ["A", "B"]), lista("no", ["A", "B", "C"])]).toEqual(["", "no A", "no A e no B", "no A, no B e no C"]);
    expect(quandoFoi("2026-01-02T02:05:00Z")).toBe("01/01/2026, às 23h05"); // a hora de Brasília, e não a do servidor
  });
  it("marca incompleta, arquivo de fora da pasta ou endereço sem https param o servidor na subida", () => {
    const exemplo = join(RAIZ, "src", "web", "recursos", "marca-exemplo");
    const certa = JSON.parse(readFileSync(join(exemplo, "marca.json"), "utf8")) as Record<string, unknown>;
    const com = (mudanca: Record<string, unknown>) => {
      const pasta = mkdtempSync(join(tmpdir(), "marca-"));
      for (const f of ["logo.svg", "icone.svg"]) writeFileSync(join(pasta, f), readFileSync(join(exemplo, f)));
      writeFileSync(join(pasta, "marca.json"), JSON.stringify({ ...certa, ...mudanca }));
      return () => lerMarca(pasta);
    };
    expect(com({ nome: "Outra" })().marca.nome).toBe("Outra");
    for (const ruim of [{ nome: "" }, { time: undefined }, { portal: "javascript:alert(1)" }, { portal: "http://x.test" }, { icone: "../icone.svg" }, { icone: "marca.json" }, { icone: "estilo.css" }, { logo: { arquivo: "logo.svg" } }]) expect(com(ruim), JSON.stringify(ruim)).toThrow();
  });
  it("fora do modo de teste, sem PASTA_DA_MARCA o servidor não sobe, e diz o que falta", () => {
    const antes = process.env.PASTA_DA_MARCA;
    const cfg = { api: "http://127.0.0.1:1", web: "http://127.0.0.1:1", anon: "x", servico: "x", modoTeste: false };
    try {
      delete process.env.PASTA_DA_MARCA;
      expect(() => criarHub({ ...cfg, hubParaSistema: { a: "x", b: "y" }, webDoSistema: { a: cfg.web, b: cfg.web } })).toThrow(/Falta PASTA_DA_MARCA.*marca de exemplo/);
      expect(() => criarSistema({ ...cfg, sistema: "a", hubApi: cfg.web, hubAnon: "x", chaveSistema: "x", segredoDoHub: "x" })).toThrow(/Falta PASTA_DA_MARCA/);
      expect(() => exigirMarca(true)).not.toThrow();
      expect(() => exigirMarca(false, "")).toThrow();
      expect(() => exigirMarca(false, "uma/pasta")).not.toThrow();
      // O programa de verdade, como quem hospeda o chamaria.
      const env = { ...process.env, PAPEL: "hub" } as Record<string, string | undefined>;
      delete env.POC_TESTE;
      const r = spawnSync(process.execPath, [join(RAIZ, "node_modules", "tsx", "dist", "cli.mjs"), join(RAIZ, "src", "web", "servidor.ts")], { env: env as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/^Falta PASTA_DA_MARCA/);
    } finally {
      process.env.PASTA_DA_MARCA = antes;
    }
  }, 30_000);
  it("cada letra servida tem a licença dela ao lado, e nenhuma reserva o nome", () => {
    for (const f of ["Anton", "Figtree"]) {
      const l = readFileSync(join(RAIZ, "src", "web", "recursos", `OFL-${f}.txt`), "utf8");
      expect(l).toContain("SIL OPEN FONT LICENSE Version 1.1");
      expect(l.split("\n")[0]).not.toMatch(/reserved font name/i);
    }
  });
});
