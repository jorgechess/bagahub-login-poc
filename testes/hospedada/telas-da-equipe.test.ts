// As telas da equipe, pelas páginas e sobre os bancos de verdade: quem pode, o que cada uma mostra, o que acontece quando
// um passo falha, e a senha sorteada que aparece uma vez só. Só o Auth é de mentira (mundo-das-telas.ts).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Sistema } from "../../src/config.ts";
import { problemaDaSenha } from "../../src/lib/regras.ts";
import { Passageiro } from "../../src/lib/passageiro.ts";
import { COMBINACOES, PALAVRAS_DO_SORTEIO, sortearSenha } from "../../src/lib/sorteio.ts";
import { Navegador, quemEsta, type Visita } from "../../src/prova/navegador.ts";
import { marca } from "../../src/web/marca.ts";
import { CADASTRO, subirMundo, type MundoDasTelas, type PessoaDaTela } from "./mundo-das-telas.ts";
import { chaveDaPagina, codigoDaChave } from "./servidores.ts";

const HTML = `"><script>alert(1)</script>`;
const NOVA = "barco-verde-22";
const solta = (t: string) => t.replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n)));
const lido = (v: Visita) => solta((/<main>([\s\S]*)<\/main>/.exec(v.texto)?.[1] ?? "").replace(/<\/dt>/g, ": ").replace(/<\/(p|dd|h1|h2|h3|li|a|span|label|button)>/g, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").replace(/ ([.,?:])/g, "$1").trim();
const titulo = (v: Visita) => /<h1[^>]*>([^<]*)<\/h1>/.exec(v.texto)?.[1];
const botoes = (v: Visita) => [...v.texto.matchAll(/<a class="botao[^"]*" href="([^"]*)">([^<]*)</g)].map((x) => [x[2], solta(x[1]!)]);
const provisoria = (v: Visita) => /id="prov"[^>]*>([^<]+)</.exec(v.texto)?.[1];
/** O que o formulário da página enviaria, sem ninguém mexer: escondidos, textos, marcados. */
function campos(v: Visita): Record<string, string> {
  const saida: Record<string, string> = {};
  for (const [i] of v.texto.matchAll(/<input [^>]*>/g)) {
    const de = (a: string) => solta(new RegExp(` ${a}="([^"]*)"`).exec(i)?.[1] ?? "");
    if (["checkbox", "radio"].includes(de("type")) && !/ checked/.test(i)) continue;
    if (de("name")) saida[de("name")] = de("value");
  }
  return saida;
}

describe("as telas da equipe", { timeout: 60_000 }, () => {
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

  const abrir = (nav: Navegador, caminho: string) => m.ir(nav, `${m.web.hub}${caminho}`);
  const enviar = (nav: Navegador, caminho: string, formulario: Record<string, string>) => m.ir(nav, `${m.web.hub}${caminho}`, { metodo: "POST", formulario });
  /** Abre a página, mexe no que se pediu e envia o formulário dela. */
  const preencher = async (nav: Navegador, pagina: Visita, caminho: string, mudar: Record<string, string> = {}) => enviar(nav, caminho, { ...campos(pagina), ...mudar });
  const conta = (sql: string, p: unknown[] = []) => m.um<number>(m.H.db, `select count(*)::int from ${sql}`, p);
  const ate = async (cond: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await cond()) return true;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    return false;
  };
  /** O pedaço da lista de um jogador. */
  const linhaDe = (v: Visita, nick: string) => {
    const li = [...v.texto.matchAll(/<li><a class="linha"[\s\S]*?<\/li>/g)].map((x) => x[0]).find((x) => x.includes(`<span class="nick">${nick}<`));
    return li ? lido({ ...v, texto: `<main>${li}</main>` }) : null;
  };

  // ------------------------------------------------------------------------------------------------ quem pode

  describe("quem pode", () => {
    const PAGINAS = (id: string) => ["/jogadores", "/jogadores/cadastrar", `/jogador?id=${id}`, `/jogador/liberar?id=${id}&sistema=b`, `/jogador/liberado?id=${id}&sistema=a`, `/jogador/retirar?id=${id}&sistema=a`, `/jogador/provisoria?id=${id}`, "/jogador/senha?entrega=x"];
    const ENVIOS = (id: string): [string, Record<string, string>][] => [
      ["/jogadores/cadastrar", { nick: "intruso_x", sorteio: "x" }],
      ["/jogador/liberar", { id, sistema: "b", conta_b: "nova" }],
      ["/jogador/retirar", { id, sistema: "a" }],
      ["/jogador/provisoria", { id, sorteio: "x" }],
    ];
    const foto = async () => JSON.stringify([await conta("pessoas"), await conta("acessos"), await conta("contas_ligadas"), await conta("auditoria"), await m.um(m.H.db, "select string_agg(encrypted_password, ',' order by id) from auth.users")]);

    it("sem entrar: vai para o login e volta; jogador: recusado; equipe sem o código: vai confirmar; equipe e dono: entram", async () => {
      const alvo = await m.pessoa("alvo_teste", { conta: { a: "de sempre" } });
      const equipe = await m.daEquipe("time_teste");
      const dono = await m.daEquipe("dono_teste", "dono");
      const jogador = new Navegador();
      await m.pessoa("ana_teste", { criouSenha: true });
      await m.entrar(jogador, "ana_teste", CADASTRO);
      const semCodigo = new Navegador();
      await m.entrar(semCodigo, "time_teste", CADASTRO);
      const antes = await foto();
      for (const caminho of PAGINAS(alvo.id)) {
        const fora = await abrir(new Navegador(), caminho);
        expect(new URL(fora.url).pathname, caminho).toBe("/login");
        expect(new URL(fora.url).searchParams.get("next"), caminho).toBe(caminho);
        const j = await abrir(jogador, caminho);
        expect([j.status, titulo(j)], caminho).toEqual([403, "Esta área é da equipe"]);
        expect(j.texto).not.toContain("alvo_teste");
        const s = await abrir(semCodigo, caminho);
        expect([new URL(s.url).pathname, titulo(s)], caminho).toEqual(["/conta/duas-etapas", "Código do celular"]);
        expect(s.texto).not.toContain("alvo_teste");
      }
      for (const [caminho, f] of ENVIOS(alvo.id)) {
        expect(new URL((await enviar(new Navegador(), caminho, f)).url).pathname, caminho).toBe("/login");
        expect((await enviar(jogador, caminho, f)).status, caminho).toBe(403);
        const s = await enviar(semCodigo, caminho, f);
        expect([s.status, titulo(s)], caminho).toEqual([403, "Confirme o código de novo"]);
      }
      expect(await foto()).toBe(antes); // nenhum desses envios fez nada
      for (const quem of [equipe, dono]) {
        for (const caminho of PAGINAS(alvo.id)) expect((await abrir(quem.nav, caminho)).status, caminho).toBe(caminho.includes("entrega=") ? 410 : 200);
      }
      // Confirmado o código, ela cai na página que queria.
      const volta = await preencher(semCodigo, await abrir(semCodigo, `/jogador?id=${alvo.id}`), "/conta/duas-etapas/confirmar", { codigo: equipe.codigo });
      expect([volta.url, titulo(volta)]).toEqual([`${m.web.hub}/jogador?id=${alvo.id}`, "alvo_teste"]);
    });
    it("o papel cai durante o uso: a página aberta não vale mais nada, e nenhum envio passa", async () => {
      const alvo = await m.pessoa("alvo_teste", { conta: { a: "de sempre" } });
      const quedas: Record<string, (p: PessoaDaTela) => Promise<unknown>> = {
        "tiraram o papel": (p) => m.H.db.query("select public.por_papel($1, 'nenhum')", [p.id]),
        "tiraram o aparelho conferido": (p) => m.H.db.query("delete from fatores_da_equipe where pessoa_id = $1", [p.id]),
        "um dono mandou trocar a senha": (p) => m.H.db.query("update pessoas set trocar_senha = true where id = $1", [p.id]),
        "a conta foi desativada": (p) => m.H.db.query("update pessoas set ativo = false where id = $1", [p.id]),
        "encerraram a sessão": (p) => m.H.db.query("delete from auth.sessions where user_id = $1", [p.id]),
      };
      let n = 0;
      for (const [nome, derrubar] of Object.entries(quedas)) {
        const { p, nav } = await m.daEquipe(`time_teste${n++}`);
        const cadastro = await abrir(nav, "/jogadores/cadastrar");
        const senha = await abrir(nav, `/jogador/provisoria?id=${alvo.id}`);
        expect([cadastro.status, senha.status], nome).toEqual([200, 200]);
        await derrubar(p);
        const antes = await foto();
        await preencher(nav, cadastro, "/jogadores/cadastrar", { nick: "novo_teste", entra_a: "" });
        await preencher(nav, senha, "/jogador/provisoria");
        await enviar(nav, "/jogador/retirar", { id: alvo.id, sistema: "a" });
        await enviar(nav, "/jogador/liberar", { id: alvo.id, sistema: "b", conta_b: "nova" });
        expect(await foto(), nome).toBe(antes);
        expect(titulo(await abrir(nav, "/jogadores")), nome).not.toBe("Jogadores");
      }
    });
    it("identificador inventado ou com filtro dentro não chega ao banco e não abre nada", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const alvo = await m.pessoa("alvo_teste", { conta: { a: "de sempre" } });
      for (const id of ["", "x", "*", `${alvo.id}&select=*`, `eq.${alvo.id}`, "00000000-0000-4000-8000-000000000000", HTML]) {
        const v = await abrir(nav, `/jogador?id=${encodeURIComponent(id)}`);
        expect([v.status, titulo(v)], id).toEqual([404, "Não achei esse jogador"]);
        expect(v.texto).not.toContain("<script>alert");
      }
      for (const sistema of ["", "c", "a&x=1"]) expect((await enviar(nav, "/jogador/retirar", { id: alvo.id, sistema })).status, sistema).toBe(404);
      expect(await conta("acessos")).toBe(1);
    });
  });

  // -------------------------------------------------------------------------------------- 10 a 10d, o código

  it("ligar o código: a chave só depois do toque, erro no campo, e a espera pelo dono com a hora; liberada, segue na mesma entrada", async () => {
    const p = await m.pessoa("time_teste", { criouSenha: true });
    const nav = new Navegador();
    await m.entrar(nav, p.nick, CADASTRO);
    const antes = await abrir(nav, "/conta/duas-etapas");
    expect(titulo(antes)).toBe("Ligar o código do celular");
    expect(antes.texto).not.toContain('id="chave"');
    const chave = await preencher(nav, antes, "/conta/duas-etapas/ligar");
    expect(lido(chave)).toContain("1. Copie esta chave Cole em um aplicativo de códigos, como o Google Authenticator. Não mostre a ninguém.");
    expect(/id="chave"[^>]*>([^<]+)</.exec(chave.texto)![1]).toMatch(/^(.{4} )+.{1,4}$/);
    const errado = await preencher(nav, chave, "/conta/duas-etapas/confirmar", { codigo: "000000" });
    expect(errado.status).toBe(400);
    expect(lido(errado)).toContain("O código não confere. Espere o próximo aparecer no aplicativo e digite de novo. Com 5 erros, você precisa entrar outra vez.");
    expect(errado.texto).toMatch(/<input id="codigo"[^>]*inputmode="numeric" autocomplete="one-time-code"[^>]*aria-describedby="erro" aria-invalid="true" autofocus>/);
    expect(lido(errado)).toContain("Perdeu o celular? Peça a um dono para tirar o código antigo e mandar de novo o endereço desta página.");
    const espera = await preencher(nav, errado, "/conta/duas-etapas/confirmar", { codigo: codigoDaChave(chaveDaPagina(chave.texto)) });
    expect(titulo(espera)).toBe("Falta um dono liberar");
    expect(lido(espera)).toMatch(/O código está ligado desde \d\d\/\d\d\/\d{4}, às \d\dh\d\d\. Avise um dono\. Ele confirma com você esse horário e abre a área da equipe\. Ver se já liberou$/);
    await m.H.db.query("select public.autorizar_fator($1, null), public.por_papel($1, 'equipe')", [p.id]);
    expect(titulo(await abrir(nav, botoes(espera)[0]![1]!))).toBe("Jogadores");
    // Em outra entrada, só com a senha: pede o código, e não diz que falta o dono.
    const outra = new Navegador();
    await m.entrar(outra, p.nick, CADASTRO);
    expect(titulo(await abrir(outra, "/conta/duas-etapas"))).toBe("Código do celular");
  });

  // ------------------------------------------------------------------------------------------------ 11. a lista

  describe("a lista", () => {
    it("cada situação sai em palavras, e quem pede atenção vem primeiro", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const hub = marca.nome;
      const casos: [string, Parameters<typeof m.pessoa>[1], ((p: PessoaDaTela) => Promise<unknown>) | null, string][] = [
        ["j_sem_acesso", { criouSenha: true }, null, "Sistema A: sem acesso Sistema B: sem acesso"],
        ["j_de_sempre", { criouSenha: true, conta: { a: "de sempre" }, aberta: false }, null, "Sistema A: ainda no login de sempre Sistema B: sem acesso"],
        ["j_liberado", { criouSenha: true, conta: { a: "de sempre" } }, null, "Sistema A: liberado, falta entrar"],
        ["j_virou", { criouSenha: true, conta: { a: "nova" } }, null, `Sistema A: já entra pelo ${hub}`],
        ["j_sem_senha", { conta: { a: "nova" } }, null, "Ainda não criou a senha dele."],
        ["j_retirado", { criouSenha: true, conta: { a: "nova" } }, (p) => m.H.db.query("delete from acessos where pessoa_id = $1", [p.id]), "Sistema A: retirado"],
        ["j_retirado_so_aqui", { criouSenha: true, conta: { a: "de sempre" } }, (p) => m.H.db.query("delete from acessos where pessoa_id = $1", [p.id]), "Sistema A: retirado Sistema B: sem acesso Retire também dentro do Sistema A: ele ainda usa o login de sempre."],
        ["j_retirado_la", { criouSenha: true, conta: { a: "de sempre" } }, (p) => m.S.a.db.query("select public.retirar_local(id) from perfis where nick = $1", [p.nick]), "Sistema A: retirado Sistema B: sem acesso"],
        ["j_sem_conta", { criouSenha: true }, (p) => m.H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [p.id]), "Sistema A: acesso dado, falta a conta Sistema B: sem acesso Falta dizer qual é a conta dele no Sistema A."],
        ["j_desativado", { criouSenha: true }, (p) => m.H.db.query("update pessoas set ativo = false where id = $1", [p.id]), `Conta desativada no ${hub}.`],
      ];
      for (const [nick, op, mudar] of casos) {
        const p = await m.pessoa(nick, op);
        await mudar?.(p);
      }
      const v = await abrir(nav, "/jogadores");
      expect([v.status, titulo(v), registros]).toEqual([200, "Jogadores", []]);
      for (const [nick, , , texto] of casos) expect(linhaDe(v, nick), nick).toContain(texto);
      const ordem = [...v.texto.matchAll(/<h2>([^<]+)<|<span class="nick">([^<]+)</g)].map((x) => x[1] ?? x[2]);
      expect(ordem).toEqual(["Precisam de atenção", "j_desativado", "j_retirado_so_aqui", "j_sem_conta", "j_sem_senha", "Os outros", "j_de_sempre", "j_liberado", "j_retirado", "j_retirado_la", "j_sem_acesso", "j_virou", "time_teste"]);
    });
    it("cada diferença de senha diz o que fazer, na lista e na página", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const p = await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova" } });
      const casos: [string, string | null, string?][] = [
        ["por_enviar", "Sistema A com senha diferente: a nova ainda não chegou lá.", "Senha diferente: a nova ainda não chegou lá. Se a antiga vazou, retire também dentro do Sistema A."],
        ["antiga", "Peça para ele trocar a senha."],
        ["entrada_social", "Tire a outra entrada ligada à conta dele no Sistema A."],
        ["sem_conta", "Confira a conta dele no Sistema A."],
        ["outra_pessoa", "Confira a conta dele no Sistema A."],
        ["confirmada", null],
      ];
      for (const [situacao, naLista, naPagina] of casos) {
        m.H.tropeco = (c) => (c.endsWith("/rpc/senhas_diferentes") ? new Response(JSON.stringify([{ pessoa_id: p.id, sistema_id: "a", situacao }])) : null);
        const linha = linhaDe(await abrir(nav, "/jogadores"), "ana_teste")!;
        const pagina = lido(await abrir(nav, `/jogador?id=${p.id}`));
        if (naLista) {
          expect(linha, situacao).toContain(naLista);
          expect(pagina, situacao).toContain(naPagina ?? naLista);
        } else expect(linha, situacao).toBe(`ana_teste Abrir Sistema A: já entra pelo ${marca.nome} Sistema B: sem acesso`);
      }
      m.H.tropeco = (c) => (c.endsWith("/rpc/senhas_diferentes") ? new Response(JSON.stringify([{ pessoa_id: p.id, sistema_id: null, situacao: "trocada_por_fora" }])) : null);
      expect(linhaDe(await abrir(nav, "/jogadores"), "ana_teste")).toContain("Peça para ele trocar a senha.");
    });
    it("conta que já existe ligada, com o acesso ainda por dar, não é 'retirado': a tela manda liberar, e nunca retirar", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const p = await m.pessoa("ana_teste", { criouSenha: true });
      await m.contaDeSempre("a", "ana_teste");
      const vista = await preencher(nav, await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=a`), "/jogador/liberar");
      m.H.tropeco = (c) => (c.endsWith("/rpc/dar_acesso") ? new Response("{}", { status: 400 }) : null);
      const parou = await preencher(nav, vista, "/jogador/liberar");
      m.H.tropeco = null;
      expect(lido(parou)).toContain("A conta do Sistema A está certa, mas não consegui dar o acesso.");
      const pagina = await abrir(nav, `/jogador?id=${p.id}`);
      for (const texto of [linhaDe(await abrir(nav, "/jogadores"), "ana_teste")!, lido(pagina)]) {
        expect(texto).toMatch(/[Cc]onta ligada, falta liberar/);
        expect(texto).toContain("Falta liberar no Sistema A.");
        expect(texto).not.toMatch(/[Rr]etirado|[Rr]etire/);
      }
      expect(titulo(await preencher(nav, await abrir(nav, botoes(pagina).find(([t]) => t === "Liberar no Sistema A")![1]!), "/jogador/liberar"))).toBe("Liberado no Sistema A");
      // Controle: retirado de verdade, a tela diz; e, ligado de novo a uma conta, volta a faltar liberar.
      await preencher(nav, await abrir(nav, `/jogador/retirar?id=${p.id}&sistema=a`), "/jogador/retirar");
      expect(linhaDe(await abrir(nav, "/jogadores"), "ana_teste")).toContain("Sistema A: retirado Sistema B: sem acesso Retire também dentro do Sistema A");
      await m.H.db.query("update contas_ligadas set confirmado_em = now() + interval '1 second' where pessoa_id = $1", [p.id]);
      expect(linhaDe(await abrir(nav, "/jogadores"), "ana_teste")).toContain("Sistema A: conta ligada, falta liberar");
    });
    it("o sistema recusou criar a conta: aparece em atenção com a saída, e enquanto o aviso não chega, está sendo criada", async () => {
      const { nav } = await m.daEquipe("time_teste");
      await m.contaDeSempre("a", "ana_teste"); // já existe uma com o endereço dela, e o sistema não cria outra
      m.caminho("a", "cortado");
      const p = await m.pessoa("ana_teste", { criouSenha: true });
      await m.H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, estado, confirmado_por) values ($1, 'a', 'a_criar', $1)", [p.id]);
      await m.H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [p.id]);
      const linha = async () => linhaDe(await abrir(nav, "/jogadores"), "ana_teste")!;
      expect(await linha()).toBe("ana_teste Abrir Sistema A: a conta está sendo criada Sistema B: sem acesso");
      await m.H.db.query("update fila_avisos set tentativas = 6 where pessoa_id = $1", [p.id]);
      expect(await linha()).toContain(`O Sistema A ainda não conseguiu criar a conta dele. O ${marca.nome} continua tentando.`);
      m.caminho("a", "aberto");
      await m.H.db.exec("update fila_avisos set proxima_em = now()");
      expect(await ate(async () => (await conta("fila_avisos where entregue_em is null")) === 0)).toBe(true);
      expect(await linha()).toContain('Sistema A: a conta não foi criada Sistema B: sem acesso O Sistema A não criou a conta: já deve haver uma lá com o nick ou o endereço dele. Libere de novo e escolha "Já tem conta lá".');
      const vista = await preencher(nav, await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=a`), "/jogador/liberar");
      expect(titulo(vista)).toBe("É a conta dele?");
      expect(titulo(await preencher(nav, vista, "/jogador/liberar"))).toBe("Liberado no Sistema A");
    });
    it("não conseguiu conferir as senhas: a lista e a página dizem, em vez de parecer tudo em ordem", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const p = await m.pessoa("ana_teste", { criouSenha: true });
      const telas = async () => [await abrir(nav, "/jogadores"), await abrir(nav, `/jogador?id=${p.id}`)];
      for (const v of await telas()) expect(lido(v)).not.toContain("Não consegui conferir as senhas");
      m.H.tropeco = (c) => (c.endsWith("/rpc/senhas_diferentes") ? new Response("{}", { status: 500 }) : null);
      for (const v of await telas()) expect([v.status, lido(v).includes("Não consegui conferir as senhas agora.")]).toEqual([200, true]);
    });
    it("um sistema fora do ar não derruba a lista: a situação dele é que falta", async () => {
      const { nav } = await m.daEquipe("time_teste");
      await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova", b: "nova" } });
      m.caminho("a", "cortado");
      const v = await abrir(nav, "/jogadores");
      expect(v.status).toBe(200);
      expect(linhaDe(v, "ana_teste")).toBe(`ana_teste Abrir Sistema A: não consegui ler agora Sistema B: já entra pelo ${marca.nome}`);
    });
    it("a API de dados corta as linhas por pedido, e ninguém some nem vira 'sem acesso' por isso", async () => {
      const { nav } = await m.daEquipe("time_teste");
      for (const n of ["ana_teste", "bia_teste", "caio_teste"]) await m.pessoa(n, { criouSenha: true, conta: { a: "nova", b: "nova" } });
      m.H.maximoDeLinhas = 2;
      const v = await abrir(nav, "/jogadores");
      for (const n of ["ana_teste", "bia_teste", "caio_teste"]) expect(linhaDe(v, n), n).toBe(`${n} Abrir Sistema A: já entra pelo ${marca.nome} Sistema B: já entra pelo ${marca.nome}`);
    });
    it("procurar pelo nick: um pedaço basta, sem JavaScript, e o que se digita volta como texto", async () => {
      const { nav } = await m.daEquipe("time_teste");
      for (const n of ["ana_teste", "bia_teste"]) await m.pessoa(n, { criouSenha: true });
      const v = await abrir(nav, "/jogadores?busca=ANA");
      expect(linhaDe(v, "ana_teste")).not.toBeNull();
      expect(linhaDe(v, "bia_teste")).toBeNull();
      expect(v.texto).toMatch(/<form class="busca" method="get" action="\/jogadores"/);
      const ruim = await abrir(nav, `/jogadores?busca=${encodeURIComponent(HTML)}`);
      expect(ruim.texto).not.toContain("<script>alert");
      expect(lido(ruim)).toContain("Nenhum nick com esse pedaço.");
      expect(linhaDe(await abrir(nav, "/jogadores?busca=_"), "bia_teste")).not.toBeNull(); // sublinhado não é curinga
      expect(lido(await abrir(nav, "/jogadores?busca=%25"))).toContain("Nenhum nick");
    });
  });

  // ------------------------------------------------------------------------------------------------ 12. cadastrar

  describe("cadastrar", () => {
    it("com conta que já existe: acha pelo nick, a equipe confere, e só então cadastra, liga e libera", async () => {
      const { p: eu, nav } = await m.daEquipe("time_teste");
      const ref = await m.contaDeSempre("a", "Mesa.Nove");
      const tela = await abrir(nav, "/jogadores/cadastrar");
      expect(campos(tela)).toMatchObject({ entra_a: "sim", conta_a: "tem", conta_b: "tem" });
      // O que já vem marcado é o primeiro pelo id, e não o que o banco devolver primeiro.
      await m.H.db.exec("update sistemas set nome = nome where id = 'a'"); // a linha mudada vai para o fim da tabela
      expect(campos(await abrir(nav, "/jogadores/cadastrar"))).not.toHaveProperty("entra_b");
      const senha = provisoria(tela)!;
      const conferir = await preencher(nav, tela, "/jogadores/cadastrar", { nick: "mesa.nove" });
      expect([conferir.status, titulo(conferir)]).toEqual([200, "É a conta dele?"]);
      expect(lido(conferir)).toContain("Para mesa.nove. Pergunte a ele qual é o nick no Sistema A. Nick igual não prova que é a mesma pessoa.");
      expect(lido(conferir)).toContain(`Conta no Sistema A Mesa.Nove Número da conta: ${ref}`);
      expect(await conta("pessoas where nick = 'mesa.nove'")).toBe(0); // nada foi feito ainda
      const fim = await preencher(nav, conferir, "/jogadores/cadastrar");
      expect([titulo(fim), provisoria(fim)]).toEqual(["Cadastrado", senha]);
      expect(lido(fim)).toContain("Passe a senha só para mesa.nove, por um canal em que vocês já se falam. Senha provisória");
      expect(lido(fim)).toContain("Copie agora: ela não aparece de novo.");
      expect(lido(fim)).toContain("Falta abrir a entrada no Sistema A Quem cuida do Sistema A faz isso lá dentro. Até lá, ele usa o login de sempre.");
      const id = await m.um<string>(m.H.db, "select id from pessoas where nick = 'mesa.nove'");
      expect((await m.H.db.query("select conta_ref, estado, confirmado_por from contas_ligadas where pessoa_id = $1", [id])).rows).toEqual([{ conta_ref: ref, estado: "confirmada", confirmado_por: eu.id }]);
      expect((await m.H.db.query("select sistema_id, papel, concedido_por from acessos where pessoa_id = $1", [id])).rows).toEqual([{ sistema_id: "a", papel: "jogador", concedido_por: eu.id }]);
      expect((await m.H.db.query("select o_que from auditoria where alvo ->> 'pessoa' = $1 and quem = $2 order by id", [id, eu.id])).rows).toEqual([{ o_que: "cadastro" }, { o_que: "ligacao" }, { o_que: "concessao" }]);
      const dele = new Navegador();
      expect(new URL((await m.entrar(dele, "mesa.nove", senha)).url).pathname).toBe("/trocar-senha"); // a provisória abre, e pede a dele
    });
    it("a conta nova nasce pelo Hub; sem sistema nenhum, também cadastra", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const fim = await preencher(nav, await abrir(nav, "/jogadores/cadastrar"), "/jogadores/cadastrar", { nick: "nova_teste", conta_a: "nova" });
      expect(lido(fim)).toContain(`A conta no Sistema A é criada sozinha Em instantes ele entra pelo ${marca.nome}, com esta senha, e cria a dele.`);
      expect(await ate(async () => (await m.um<number>(m.S.a.db, "select count(*)::int from perfis where nick = 'nova_teste'")) === 1)).toBe(true);
      const { entra_a: _, ...semSistema } = campos(await abrir(nav, "/jogadores/cadastrar"));
      const so = await enviar(nav, "/jogadores/cadastrar", { ...semSistema, nick: "so_teste" });
      expect(lido(so)).toContain("Ele ainda não entra em nenhum sistema");
      expect(await conta("acessos a join pessoas p on p.id = a.pessoa_id where p.nick = 'so_teste'")).toBe(0);
    });
    it("nunca liga por nick parecido, nem conta de outra pessoa, nem uma que mudou depois de conferida", async () => {
      const { nav } = await m.daEquipe("time_teste");
      await m.contaDeSempre("a", "ana_teste");
      const tentar = async (nick: string, mais: Record<string, string> = {}) => preencher(nav, await abrir(nav, "/jogadores/cadastrar"), "/jogadores/cadastrar", { nick, ...mais });
      for (const nick of ["ana.teste", "ana-teste", "ana_test", "anaXteste", "ana_teste1"]) {
        const v = await tentar(nick);
        expect([v.status, lido(v).includes(`Não achei conta com o nick ${nick} no Sistema A.`)], nick).toEqual([400, true]);
        expect(v.texto).toMatch(/name="nick_a"[^>]* aria-invalid="true" autofocus>/);
      }
      await m.pessoa("bia_teste", { conta: { a: "de sempre" } });
      expect(lido(await tentar("outra_teste", { nick_a: "bia_teste" }))).toContain("Essa conta do Sistema A já está ligada a bia_teste.");
      // Conferiu uma conta e, antes de confirmar, o nick passou a ser de outra: pergunta de novo.
      const vista = await tentar("caio_teste", { nick_a: "ana_teste" });
      expect(titulo(vista)).toBe("É a conta dele?");
      await m.S.a.db.exec("update perfis set nick = 'saiu_teste' where nick = 'ana_teste'");
      const outra = await m.contaDeSempre("a", "Ana_Teste").catch(() => null) ?? (await m.um<string>(m.S.a.db, "insert into auth.users (email) values ('nova@exemplo.test') returning id"));
      if ((await m.um<number>(m.S.a.db, "select count(*)::int from perfis where lower(nick) = 'ana_teste'")) === 0) await m.S.a.db.query("insert into perfis (id, nick) values ($1, 'Ana_Teste')", [outra]);
      const denovo = await preencher(nav, vista, "/jogadores/cadastrar");
      expect(titulo(denovo)).toBe("É a conta dele?");
      expect(lido(denovo)).toContain("Ana_Teste Número da conta");
      expect(await conta("pessoas where nick in ('caio_teste', 'outra_teste', 'ana.teste')")).toBe(0);
    });
    it("nick inválido, repetido ou com HTML volta no campo, com o resto preenchido e a mesma senha", async () => {
      const { nav } = await m.daEquipe("time_teste");
      await m.pessoa("Ana_Teste");
      const tela = await abrir(nav, "/jogadores/cadastrar");
      for (const [nick, status, texto] of [["", 400, "De 3 a 30 letras"], [HTML, 400, "De 3 a 30 letras"], ["ana_teste", 409, "O nick Ana_Teste já está cadastrado."]] as const) {
        const v = await preencher(nav, tela, "/jogadores/cadastrar", { nick, entra_b: "sim", conta_b: "nova" });
        expect(v.status, nick).toBe(status);
        expect(v.texto).not.toContain("<script>alert");
        expect(lido(v)).toContain(texto);
        expect(v.texto).toMatch(/<input id="nick"[^>]* autofocus>/);
        expect(provisoria(v)).toBe(provisoria(tela));
        expect(campos(v)).toMatchObject({ entra_b: "sim", conta_b: "nova" });
      }
    });
    it("um passo falha: a tela diz o que ficou feito e o que falta, e terminar pela página dele não duplica", async () => {
      const { nav } = await m.daEquipe("time_teste");
      // A conta em B não pôde ser ligada (o sistema caiu depois de achada); em A, tudo certo.
      m.H.tropeco = (c, corpo) => (c.endsWith("/rpc/dar_acesso") && corpo.p_sistema === "b" ? new Response("{}", { status: 400 }) : null);
      const fim = await preencher(nav, await abrir(nav, "/jogadores/cadastrar"), "/jogadores/cadastrar", { nick: "novo_teste", conta_a: "nova", entra_b: "sim", conta_b: "nova" });
      m.H.tropeco = null;
      expect(titulo(fim)).toBe("Cadastrado");
      expect(provisoria(fim)).toMatch(/^[a-z]+(-[a-z]+){3}$/); // a senha sai mesmo assim: sem ela, o cadastro estaria perdido
      expect(lido(fim)).toContain("A conta no Sistema A é criada sozinha");
      expect(lido(fim)).toContain("Falta liberar no Sistema B A conta do Sistema B está certa, mas não consegui dar o acesso. O cadastro está feito: termine pela página dele, e não cadastre de novo.");
      const id = await m.um<string>(m.H.db, "select id from pessoas where nick = 'novo_teste'");
      expect(await conta("acessos where pessoa_id = $1", [id])).toBe(1);
      // Cadastrar de novo não cria outro; a página dele termina o que faltou.
      const repetido = await preencher(nav, await abrir(nav, "/jogadores/cadastrar"), "/jogadores/cadastrar", { nick: "novo_teste" });
      expect(repetido.status).toBe(409);
      const pagina = await abrir(nav, botoes(fim).find(([t]) => t === "Abrir a página dele")![1]!);
      const liberar = await abrir(nav, botoes(pagina).find(([t]) => t === "Liberar no Sistema B")![1]!);
      expect(lido(liberar)).toContain(`A conta dele no Sistema B já está ligada ao ${marca.nome}.`);
      expect(liberar.texto).not.toContain('type="radio"');
      expect(titulo(await preencher(nav, liberar, "/jogador/liberar"))).toBe("Liberado no Sistema B");
      expect([await conta("acessos where pessoa_id = $1", [id]), await conta("contas_ligadas where pessoa_id = $1", [id]), await conta("pessoas where nick = 'novo_teste'")]).toEqual([2, 2, 1]);
    });
    it("o cadastro é recusado ou para no meio: nada fica pela metade, e a tela não mente", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const tela = await abrir(nav, "/jogadores/cadastrar");
      m.H.tropeco = (c) => (c.endsWith("/admin/users") ? new Response("{}", { status: 422 }) : null);
      const v = await preencher(nav, tela, "/jogadores/cadastrar", { nick: "novo_teste", conta_a: "nova" });
      expect([v.status, lido(v).includes("Não consegui cadastrar. Nada ficou pela metade: tente de novo.")]).toEqual([400, true]);
      m.H.tropeco = null;
      expect([await conta("pessoas where nick = 'novo_teste'"), await conta("enderecos_autorizados")]).toEqual([0, 0]);
      expect(titulo(await preencher(nav, v, "/jogadores/cadastrar"))).toBe("Cadastrado"); // e repetir, na mesma página, funciona
      // Sem resposta certa (5xx), o cadastro PODE ter sido feito: a tela não promete que não.
      for (const onde of ["/admin/users", "/rest/v1/pessoas"]) {
        const outra = await abrir(nav, "/jogadores/cadastrar");
        const real = globalThis.fetch;
        const espiao = vi.spyOn(globalThis, "fetch").mockImplementation((u, i) => (String(u).endsWith(onde) && i?.method === "POST" ? Promise.resolve(new Response("{}", { status: 503 })) : real(u, i)));
        const w = await preencher(nav, outra, "/jogadores/cadastrar", { nick: "duvida_x", conta_a: "nova" }).finally(() => espiao.mockRestore());
        expect([w.status, titulo(w)], onde).toEqual([500, "Não sei se terminou"]);
        expect(lido(w)).not.toMatch(/[Nn]ada (ficou|mudou)/);
        expect(botoes(w)).toEqual([["Procurar o nick na lista", "/jogadores?busca=duvida_x"]]);
      }
    });
    it("tocar duas vezes, voltar e reenviar: um cadastro só, e a senha aparece uma vez", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const tela = await abrir(nav, "/jogadores/cadastrar");
      const f = { ...campos(tela), nick: "novo_teste", conta_a: "nova" };
      const juntos = await Promise.all([0, 1, 2].map(() => nav.ir(`${m.web.hub}/jogadores/cadastrar`, { metodo: "POST", formulario: f, pararEm: () => true })));
      expect(new Set(juntos.map((v) => v.destino)).size).toBe(1);
      expect(await conta("auditoria where o_que = 'cadastro'")).toBe(1);
      const primeira = await nav.ir(juntos[0]!.destino!);
      expect(provisoria(primeira)).toBe(provisoria(tela));
      for (const v of [await nav.ir(juntos[0]!.destino!), await enviar(nav, "/jogadores/cadastrar", f)]) {
        expect([v.status, titulo(v)]).toEqual([410, "A senha já foi mostrada"]);
        expect(v.texto).not.toContain(provisoria(tela)!);
      }
      expect([await conta("pessoas where nick = 'novo_teste'"), await conta("auditoria where o_que = 'cadastro'")]).toEqual([1, 1]);
    });
    it("sortear outra troca a senha e guarda o resto; a de antes não vale mais; Enter cadastra, não sorteia", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const tela = await abrir(nav, "/jogadores/cadastrar");
      const outra = await preencher(nav, tela, "/jogadores/cadastrar", { nick: "novo_teste", conta_a: "nova", acao: "sortear" });
      expect(provisoria(outra)).not.toBe(provisoria(tela));
      expect(campos(outra)).toMatchObject({ nick: "novo_teste", conta_a: "nova" });
      const velha = await preencher(nav, tela, "/jogadores/cadastrar", { nick: "novo_teste", conta_a: "nova" });
      expect([velha.status, titulo(velha)]).toEqual([409, "Esta página venceu"]);
      expect(await conta("pessoas where nick = 'novo_teste'")).toBe(0);
      const form = /<form class="form"[\s\S]*?<\/form>/.exec(tela.texto)![0];
      expect(/<button[^>]*type="submit"[^>]*>/.exec(form)![0]).not.toContain("sortear");
    });
    it("a senha não vai para endereço, registro, auditoria nem cache, e não abre em outra sessão", async () => {
      const { nav } = await m.daEquipe("time_teste");
      const tela = await abrir(nav, "/jogadores/cadastrar");
      const senha = provisoria(tela)!;
      expect(JSON.stringify(campos(tela))).not.toContain(senha); // o formulário leva o número do sorteio, e não a senha
      const ida = await nav.ir(`${m.web.hub}/jogadores/cadastrar`, { metodo: "POST", formulario: { ...campos(tela), nick: "novo_teste", conta_a: "nova" }, pararEm: () => true });
      expect(ida.destino).not.toContain(senha);
      const { nav: colega } = await m.daEquipe("colega_teste");
      const deFora = await colega.ir(ida.destino!);
      expect([deFora.status, deFora.texto.includes(senha)]).toEqual([410, false]);
      expect(provisoria(await nav.ir(ida.destino!))).toBe(senha);
      for (const t of ["auditoria", "fila_avisos", "pessoas", "senhas_nos_sistemas"]) expect(JSON.stringify((await m.H.db.query(`select * from ${t}`)).rows), t).not.toContain(senha);
      expect(registros.join()).not.toContain(senha);
      const cru = await fetch(`${m.web.hub}/jogadores/cadastrar`, { redirect: "manual" });
      expect(cru.headers.get("cache-control")).toBe("no-store");
    });
  });

  // ---------------------------------------------------------------------------- 13, 13b, 13e: a página, retirar, liberar

  it("a página de um jogador: o histórico só dele, com nicks e nunca e-mail, nome ou a senha que ele trocou", async () => {
    const { p: eu, nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true });
    const q = await m.pessoa("bia_teste", { criouSenha: true });
    await m.H.db.query("update pessoas set nome = 'Nome Secreto', email_contato = 'contato@exemplo.test' where id = $1", [p.id]);
    const anotar = (quem: string | null, o_que: string, alvo: Record<string, unknown>) => m.H.db.query("insert into auditoria (quem, o_que, alvo) values ($1, $2, $3)", [quem, o_que, JSON.stringify(alvo)]);
    await anotar(eu.id, "cadastro", { pessoa: p.id, nick: "ana_teste" });
    await anotar(eu.id, "ligacao", { pessoa: p.id, sistema: "a", aCriar: false });
    await anotar(eu.id, "concessao", { pessoa: p.id, sistema: "a" });
    await anotar(eu.id, "troca_exigida", { pessoa: p.id, provisoria: true });
    await anotar(p.id, "senha_trocada", { pessoa: p.id });
    await anotar(null, "dono_pelo_painel", { pessoa: p.id });
    await anotar(q.id, "algo_novo<b>", { pessoa: p.id });
    await anotar(eu.id, "retirada", { pessoa: q.id, sistema: "b" });
    const v = await abrir(nav, `/jogador?id=${p.id}`);
    const feitos = [...v.texto.matchAll(/<li class="linha feito"><span>([^<]+)<\/span><time[^>]*>([^<]+)</g)];
    expect(feitos.map((x) => x[1])).toEqual(["bia_teste fez uma mudança", "O painel do banco nomeou dono", "time_teste definiu uma senha provisória", "time_teste liberou o Sistema A", "time_teste confirmou a conta no Sistema A", "time_teste cadastrou o jogador"]);
    expect(feitos[0]![2]).toMatch(/^\d\d\/\d\d\/\d{4}, \d\dh\d\d$/);
    expect(v.texto).not.toMatch(/Nome Secreto|@|algo_novo/);
    m.H.tropeco = (c) => (c.endsWith("/auditoria") ? new Response("{}", { status: 500 }) : null);
    expect(lido(await abrir(nav, `/jogador?id=${p.id}`))).toContain("Não consegui ler o histórico agora.");
  });
  it("retirar pede confirmação, explica o efeito, vale na hora no Hub, e repetir não anota de novo; liberar devolve", async () => {
    const { p: eu, nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    const pagina = await abrir(nav, `/jogador?id=${p.id}`);
    const confirmar = await abrir(nav, botoes(pagina).find(([t]) => t === "Retirar do Sistema A")![1]!);
    expect(titulo(confirmar)).toBe("Retirar do Sistema A?");
    expect(lido(confirmar)).toContain("ana_teste perde o acesso em até 5 minutos, mesmo se estiver usando.");
    expect(lido(confirmar)).toContain("Para ele voltar depois, será preciso liberar nos dois lugares.");
    expect(await conta("acessos where pessoa_id = $1", [p.id])).toBe(1); // abrir a página não retira
    const depois = await preencher(nav, confirmar, "/jogador/retirar");
    expect(depois.url).toBe(`${m.web.hub}/jogador?id=${p.id}`);
    expect(lido(depois)).toContain("Retirado. Retire também dentro do Sistema A: ele ainda usa o login de sempre.");
    expect(await conta("acessos where pessoa_id = $1", [p.id])).toBe(0);
    await preencher(nav, confirmar, "/jogador/retirar");
    expect(await conta("auditoria where o_que = 'retirada' and quem = $1", [eu.id])).toBe(1);
    // Retirado também lá. Liberar aqui não basta, e a tela diz.
    await m.S.a.db.query("select public.retirar_local(id) from perfis where nick = 'ana_teste'");
    const liberar = await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=a`);
    const feito = await preencher(nav, liberar, "/jogador/liberar");
    expect(titulo(feito)).toBe("Liberado no Sistema A");
    expect(lido(feito)).toContain("Falta liberar dentro do Sistema A Ele também foi retirado lá, e só lá se desfaz.");
    expect(lido(await abrir(nav, `/jogador?id=${p.id}`))).toContain("Retirado. Retirado dentro do Sistema A. Para ele voltar, libere lá.");
    // Repetir, ou recarregar o resultado, não faz de novo.
    await preencher(nav, liberar, "/jogador/liberar");
    await abrir(nav, new URL(feito.url).pathname + new URL(feito.url).search);
    expect(await conta("auditoria where o_que = 'concessao' and quem = $1", [eu.id])).toBe(1);
  });
  it("retirada, liberação e provisória que falham: só dizem que nada mudou quando há certeza", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova" } });
    const falhar = (rpc: string, status: number) => void (m.H.tropeco = (c) => (c.endsWith(`/rpc/${rpc}`) ? new Response("{}", { status }) : null));
    const retirar = await abrir(nav, `/jogador/retirar?id=${p.id}&sistema=a`);
    falhar("retirar_acesso", 400);
    const certa = await preencher(nav, retirar, "/jogador/retirar");
    expect([certa.status, titulo(certa), lido(certa).includes("Ele continua com acesso.")]).toEqual([500, "Não consegui retirar", true]);
    falhar("retirar_acesso", 503);
    const duvida = await preencher(nav, retirar, "/jogador/retirar");
    expect([titulo(duvida), lido(duvida).includes("Abra a página dele e confira."), lido(duvida).includes("continua com acesso")]).toEqual(["Não sei se ele foi retirado", true, false]);
    const tela = await abrir(nav, `/jogador/provisoria?id=${p.id}`);
    falhar("exigir_troca_de_senha", 503);
    const senha = await preencher(nav, tela, "/jogador/provisoria");
    expect([senha.status, titulo(senha), /[Nn]ada mudou/.test(lido(senha))]).toEqual([500, "Não sei se a senha mudou", false]);
    expect(senha.texto).not.toContain(provisoria(tela)!);
    falhar("dar_acesso", 503);
    expect(lido(await preencher(nav, await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=b`), "/jogador/liberar", { conta_b: "nova" }))).toContain("Não sei se o acesso ao Sistema B foi dado. Confira na página dele.");
  });
  it("tocar várias vezes ao mesmo tempo em liberar ou retirar: um ato só, anotado uma vez, e ninguém cai num erro", async () => {
    const { p: eu, nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true });
    const juntos = (rota: string, f: Record<string, string>) => Promise.all([0, 1, 2, 3].map(() => enviar(nav, rota, f)));
    const alvo = { id: p.id, sistema: "a" };
    for (const v of await juntos("/jogador/liberar", { ...alvo, conta_a: "nova" })) expect([v.status, titulo(v)]).toEqual([200, "Liberado no Sistema A"]);
    for (const v of await juntos("/jogador/retirar", alvo)) expect([v.status, titulo(v)]).toEqual([200, "ana_teste"]);
    expect((await m.H.db.query("select o_que from auditoria where quem = $1 and alvo ->> 'pessoa' = $2 order by id", [eu.id, p.id])).rows).toEqual([{ o_que: "ligacao" }, { o_que: "concessao" }, { o_que: "retirada" }]);
  });
  it("liberar em outro sistema: conta que já existe passa pela conferência e termina em 'Falta abrir a entrada lá'; conta nova, não", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true });
    await m.contaDeSempre("b", "Ana.La");
    const tela = await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=b`);
    expect(lido(await preencher(nav, tela, "/jogador/liberar"))).toContain("Não achei conta com o nick ana_teste no Sistema B.");
    const vista = await preencher(nav, tela, "/jogador/liberar", { nick_b: "ana.la" });
    expect([titulo(vista), await conta("contas_ligadas where pessoa_id = $1", [p.id])]).toEqual(["É a conta dele?", 0]);
    const fim = await preencher(nav, vista, "/jogador/liberar");
    expect(lido(fim)).toBe("Liberado no Sistema B ana_teste já tem acesso. Falta abrir a entrada lá Quem cuida do Sistema B faz isso lá dentro. Até lá, ele usa o login de sempre. Abrir a página dele");
    const nova = await preencher(nav, await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=a`), "/jogador/liberar", { conta_a: "nova" });
    expect(titulo(nova)).toBe("Liberado no Sistema A");
    expect(lido(nova)).not.toContain("Falta abrir");
    // Pedir conta nova onde já existe uma com esse nick: não cria, e diz a saída.
    const q = await m.pessoa("bia_teste", { criouSenha: true });
    await m.contaDeSempre("a", "bia_teste");
    const choque = await preencher(nav, await abrir(nav, `/jogador/liberar?id=${q.id}&sistema=a`), "/jogador/liberar", { conta_a: "nova" });
    expect([choque.status, lido(choque).includes('Já existe conta com esse nick no Sistema A. Escolha "Já tem conta lá".')]).toEqual([409, true]);
    expect(await conta("acessos where pessoa_id = $1", [q.id])).toBe(0); // sem conta, o acesso não é dado
    m.caminho("b", "cortado");
    expect(lido(await preencher(nav, await abrir(nav, `/jogador/liberar?id=${q.id}&sistema=b`), "/jogador/liberar"))).toContain("O Sistema B não respondeu agora. Espere um minuto e tente de novo.");
  });
  it("liberar quem já tem acesso com outro papel não o rebaixa", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("coach_teste", { criouSenha: true });
    await m.H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'coach', $1)", [p.id]);
    expect(titulo(await preencher(nav, await abrir(nav, `/jogador/liberar?id=${p.id}&sistema=a`), "/jogador/liberar", { conta_a: "nova" }))).toBe("Liberado no Sistema A");
    expect(await m.um(m.H.db, "select papel from acessos where pessoa_id = $1", [p.id])).toBe("coach");
  });

  // --------------------------------------------------------------------------------------- 13c, 13d: a provisória

  it("definir a provisória: confirma antes, vale uma vez, aparece uma vez, e quem fez fica no histórico", async () => {
    const { nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "nova" } });
    const tela = await abrir(nav, `/jogador/provisoria?id=${p.id}`);
    expect(lido(tela)).toContain("Para ana_teste. Confirme antes que foi ele quem pediu.");
    expect(lido(tela)).toContain(`Ele sai do ${marca.nome} em todos os aparelhos. Se já entra no Sistema A por ele, sai de lá também.`);
    expect((await m.entrar(new Navegador(), "ana_teste", CADASTRO)).status).toBe(200); // abrir a página não mudou nada
    const outra = await preencher(nav, tela, "/jogador/provisoria", { acao: "sortear" });
    const senha = provisoria(outra)!;
    expect(senha).not.toBe(provisoria(tela));
    const fim = await preencher(nav, outra, "/jogador/provisoria");
    expect([titulo(fim), provisoria(fim)]).toEqual(["Senha definida", senha]);
    expect(lido(fim)).toContain("Ao entrar com ela, ele cria a dele.");
    expect(titulo(await m.ir(nav, fim.url))).toBe("A senha já foi mostrada");
    const denovo = await preencher(nav, outra, "/jogador/provisoria");
    expect(denovo.texto).not.toContain(senha);
    expect(await conta("auditoria where o_que = 'troca_exigida'")).toBe(1);
    expect((await m.entrar(new Navegador(), "ana_teste", CADASTRO)).status).toBe(401);
    expect(titulo(await m.entrar(new Navegador(), "ana_teste", senha))).toBe("Crie a sua senha");
    expect(lido(await abrir(nav, `/jogador?id=${p.id}`))).toContain("time_teste definiu uma senha provisória");
    expect(JSON.stringify((await m.H.db.query("select * from auditoria")).rows) + registros.join()).not.toContain(senha);
    // Três toques ao mesmo tempo: uma troca só, e os três caem no mesmo resultado.
    const f = campos(await abrir(nav, `/jogador/provisoria?id=${p.id}`));
    const toques = await Promise.all([0, 1, 2].map(() => nav.ir(`${m.web.hub}/jogador/provisoria`, { metodo: "POST", formulario: f, pararEm: () => true })));
    expect(new Set(toques.map((v) => v.destino)).size).toBe(1);
    expect(await conta("auditoria where o_que = 'troca_exigida'")).toBe(2);
    // O sorteio de uma pessoa não serve para outra.
    const q = await m.pessoa("bia_teste", { criouSenha: true });
    const dela = campos(await abrir(nav, `/jogador/provisoria?id=${p.id}`));
    expect(titulo(await enviar(nav, "/jogador/provisoria", { ...dela, id: q.id }))).toBe("Esta página venceu");
  });
  it("provisória para alguém da equipe: só um dono define", async () => {
    const equipe = await m.daEquipe("time_teste");
    const colega = await m.daEquipe("colega_teste");
    const dono = await m.daEquipe("dono_teste", "dono");
    for (const [p, saida] of [[colega.p, null], [equipe.p, "/conta"]] as const) {
      expect((await abrir(equipe.nav, `/jogador/provisoria?id=${p.id}`)).status).toBe(403);
      const pagina = await abrir(equipe.nav, `/jogador?id=${p.id}`);
      expect(botoes(pagina).map(([t]) => t)).not.toContain("Definir senha provisória"); // nem o botão aparece
      if (saida) expect(botoes(pagina)).toContainEqual(["Ir para a minha conta", saida]);
    }
    expect(titulo(await preencher(dono.nav, await abrir(dono.nav, `/jogador/provisoria?id=${colega.p.id}`), "/jogador/provisoria"))).toBe("Senha definida");
  });
  it("a recusa que vem do banco, porque o papel mudou com a página aberta, aparece com o motivo", async () => {
    const equipe = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true });
    const tela = await abrir(equipe.nav, `/jogador/provisoria?id=${p.id}`);
    // Vira da equipe entre a conferência da página e o ato.
    m.H.tropeco = async (c) => {
      if (c.endsWith("/rpc/exigir_troca_de_senha")) await m.H.db.query("select public.por_papel($1, 'equipe')", [p.id]);
      return null;
    };
    const v = await preencher(equipe.nav, tela, "/jogador/provisoria");
    expect([v.status, lido(v).includes("Só um dono mexe na conta de alguém do time.")]).toEqual([403, true]);
    expect((await m.entrar(new Navegador(), "ana_teste", CADASTRO)).status).toBe(200);
  });

  // ------------------------------------------------------------------------------------------- o que o sistema responde

  it("as duas perguntas novas ao sistema exigem o segredo do Hub, devolvem o mínimo e não mudam nada", async () => {
    const p = await m.pessoa("ana_teste", { conta: { a: "de sempre" } });
    const ref = await m.um<string>(m.S.a.db, "select id from perfis where nick = 'ana_teste'");
    const pedir = async (rota: string, corpo: unknown, segredo = "do-hub-a") => {
      const v = await new Navegador().ir(`${m.web.a}/api/hub/${rota}`, { metodo: "POST", json: corpo, cabecalhos: { authorization: `Bearer ${segredo}` } });
      return [v.status, JSON.parse(v.texto)];
    };
    const foto = async () => JSON.stringify([(await m.S.a.db.query("select * from hub_estado")).rows, (await m.S.a.db.query("select * from hub_convivencia")).rows, (await m.S.a.db.query("select * from perfis")).rows]);
    const antes = await foto();
    for (const ruim of ["", "do-hub-b", "chave-a", "sb_p"]) {
      expect((await pedir("situacoes", { contas: [ref] }, ruim))[0]).toBe(401);
      expect((await pedir("conta", { nick: "ana_teste" }, ruim))[0]).toBe(401);
    }
    const ninguem = "00000000-0000-4000-8000-000000000000";
    expect(await pedir("situacoes", { contas: [ref, ninguem] })).toEqual([200, { situacoes: { [ref]: "liberado", [ninguem]: "nao_liberado" } }]);
    expect(await pedir("conta", { nick: "ANA_TESTE" })).toEqual([200, { conta: ref, nick: "ana_teste" }]);
    for (const nick of ["anaXteste", "ana_test", "ana.teste"]) expect(await pedir("conta", { nick }), nick).toEqual([200, {}]);
    for (const nick of ["ana%", "*", "", null]) expect((await pedir("conta", { nick }))[0], String(nick)).toBe(400);
    for (const contas of ["x", [ref, "x"], Array(201).fill(ref), null]) expect((await pedir("situacoes", { contas }))[0]).toBe(400);
    expect(await foto()).toBe(antes);
    expect(p.id).not.toBe(ref);
  });

  // ------------------------------------------------------------------------------------------------ o caminho inteiro

  it("do cadastro à volta: a equipe entra com o código, cadastra, ele cria a senha, a situação muda, provisória, retira e libera", async () => {
    const { codigo } = await m.daEquipe("time_teste");
    const nav = new Navegador();
    await m.entrar(nav, "time_teste", CADASTRO, "/jogadores");
    expect(titulo(await preencher(nav, await abrir(nav, "/jogadores"), "/conta/duas-etapas/confirmar", { codigo }))).toBe("Jogadores");
    const feito = await preencher(nav, await abrir(nav, "/jogadores/cadastrar"), "/jogadores/cadastrar", { nick: "river.tardio", conta_a: "nova" });
    expect(await ate(async () => (await m.um<number>(m.H.db, "select count(*)::int from contas_ligadas where estado = 'confirmada'")) === 1)).toBe(true);
    const linha = async () => linhaDe(await abrir(nav, "/jogadores"), "river.tardio");
    expect(await linha()).toContain("Ainda não criou a senha dele.");
    /** O jogador, do botão do sistema até dentro dele. */
    const entrar = async (s: Sistema, senha: string, nova?: string) => {
      const dele = new Navegador();
      const ida = await m.ir(dele, `${m.web[s]}/entrar`);
      const v = await m.entrar(dele, "river.tardio", senha, new URL(ida.url).searchParams.get("next")!);
      return { dele, v: nova ? await m.trocar(dele, { senha: nova, repetir: nova }, new URL(v.url).searchParams.get("next")!) : v };
    };
    const primeira = await entrar("a", provisoria(feito)!, NOVA);
    expect(primeira.v.texto).toContain("logado: ");
    expect(await linha()).toBe(`river.tardio Abrir Sistema A: já entra pelo ${marca.nome} Sistema B: sem acesso`);
    const id = await m.um<string>(m.H.db, "select id from pessoas where nick = 'river.tardio'");
    const prov = provisoria(await preencher(nav, await abrir(nav, `/jogador/provisoria?id=${id}`), "/jogador/provisoria"))!;
    expect(quemEsta((await m.ir(primeira.dele, `${m.web.hub}/`)).texto)).toBeNull(); // saiu do Hub
    expect(await linha()).toContain("Ainda não criou a senha dele.");
    const segunda = await entrar("a", prov, "guarda-chuva-roxo-9");
    expect(segunda.v.texto).toContain("logado: ");
    await preencher(nav, await abrir(nav, `/jogador/retirar?id=${id}&sistema=a`), "/jogador/retirar");
    expect(await ate(async () => (await segunda.dele.ir(`${m.web.a}/api/dados`)).status !== 200)).toBe(true);
    expect(await linha()).toContain("Sistema A: retirado");
    expect(titulo((await entrar("a", "guarda-chuva-roxo-9")).v)).toBe("Sem acesso ao Sistema A");
    expect(titulo(await preencher(nav, await abrir(nav, `/jogador/liberar?id=${id}&sistema=a`), "/jogador/liberar"))).toBe("Liberado no Sistema A");
    expect(await ate(async () => (await entrar("a", "guarda-chuva-roxo-9")).v.texto.includes("logado: "))).toBe(true);
    expect(await linha()).toBe(`river.tardio Abrir Sistema A: já entra pelo ${marca.nome} Sistema B: sem acesso`);
  });
});

describe("a senha sorteada", () => {
  it("a que ninguém viu some sozinha depois do tempo dela, sem nenhum outro pedido; a que foi vista, na hora", () => {
    vi.useFakeTimers();
    try {
      const m = new Passageiro<string>(30 * 60_000, 3);
      m.guardar("a", "uma");
      m.guardar("b", "outra");
      vi.advanceTimersByTime(29 * 60_000);
      expect([m.ver("a"), m.tirar("b"), m.tamanho]).toEqual(["uma", "outra", 1]);
      vi.advanceTimersByTime(61_000);
      expect(m.tamanho).toBe(0); // ninguém perguntou por ela
      for (const x of ["1", "2", "3", "4"]) m.guardar(x, x);
      expect([m.tamanho, m.ver("1"), m.ver("4")]).toEqual([3, undefined, "4"]);
      expect(vi.getTimerCount()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
  it("quatro palavras simples, de uma lista grande, que passam pela regra de senha", () => {
    expect(new Set(PALAVRAS_DO_SORTEIO).size).toBe(PALAVRAS_DO_SORTEIO.length);
    expect(PALAVRAS_DO_SORTEIO.every((p) => /^[a-z]{3,11}$/.test(p))).toBe(true);
    expect(COMBINACOES).toBeGreaterThan(7e12);
    const vistas = new Set<string>();
    const usadas = new Set<string>();
    for (let i = 0; i < 5000; i++) {
      const s = sortearSenha("river.tardio");
      vistas.add(s);
      s.split("-").forEach((p) => usadas.add(p));
      if (!/^[a-z]+(-[a-z]+){3}$/.test(s) || problemaDaSenha(s, "river.tardio") !== null || Buffer.byteLength(s) > 72) throw new Error(s);
    }
    expect(vistas.size).toBe(5000);
    expect(usadas.size).toBe(PALAVRAS_DO_SORTEIO.length); // o sorteio alcança a lista inteira
  });
});
