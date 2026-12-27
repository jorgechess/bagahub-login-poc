// As telas do dono, pelas páginas e sobre os bancos de verdade, com DUAS cópias de cada servidor: dois pedidos seguidos nunca
// caem na mesma. Quem pode, o que o banco recusa, o que fica quando um passo falha. Só o Auth é de mentira.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Navegador, type Visita } from "../../src/prova/navegador.ts";
import { como } from "../sql/apoio.ts";
import { CADASTRO, subirMundo, type MundoDasTelas, type PessoaDaTela } from "./mundo-das-telas.ts";
import { chaveDaPagina, codigoDaChave } from "./servidores.ts";

const solta = (t: string) => t.replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n)));
const lido = (v: Visita) => solta((/<main>([\s\S]*)<\/main>/.exec(v.texto)?.[1] ?? "").replace(/<\/(p|dd|dt|h1|h2|h3|li|a|span|strong|button)>/g, " ").replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").replace(/ ([.,?:])/g, "$1").trim();
const titulo = (v: Visita) => solta(/<h1[^>]*>([^<]*)<\/h1>/.exec(v.texto)?.[1] ?? "");
const botoes = (v: Visita) => [...v.texto.matchAll(/<a class="botao[^"]*" href="([^"]*)">([^<]*)</g)].map((x) => [solta(x[2]!), solta(x[1]!)]);
const provisoria = (v: Visita) => /id="prov"[^>]*>([^<]+)</.exec(v.texto)?.[1];
const secoes = (v: Visita) => Object.fromEntries([...v.texto.matchAll(/<section class="secao"><h2>([^<]*)<\/h2>([\s\S]*?)<\/section>/g)].map((x) => [solta(x[1]!), [...x[2]!.matchAll(/<span class="nick">([^<]*)</g)].map((y) => y[1])]));
const campos = (v: Visita) => Object.fromEntries([...v.texto.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((x) => [x[1]!, solta(x[2]!)]));
const D = "/equipe-e-donos";

describe("as telas do dono, em duas cópias", { timeout: 60_000 }, () => {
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

  const abrir = (nav: Navegador, caminho: string) => m.ir(nav, `${m.web.hub}${caminho}`);
  const enviar = (nav: Navegador, caminho: string, formulario: Record<string, string>) => m.ir(nav, `${m.web.hub}${caminho}`, { metodo: "POST", formulario });
  /** Abre a página e envia o formulário dela, com o que mudar. */
  const seguir = async (nav: Navegador, pagina: Visita, caminho: string, mudar: Record<string, string> = {}) => enviar(nav, caminho, { ...campos(pagina), ...mudar });
  const sql = <T,>(q: string, p: unknown[] = []) => m.um<T>(m.H.db, q, p);
  const papelDe = (p: PessoaDaTela) => sql<string>("select papel_hub from pessoas where id = $1", [p.id]);
  const atos = (oQue: string, p: PessoaDaTela) => sql<number>("select count(*)::int from auditoria where o_que = $1 and alvo ->> 'pessoa' = $2", [oQue, p.id]);
  const hashDe = (p: PessoaDaTela) => sql<string>("select encrypted_password from auth.users where id = $1", [p.id]);
  const codigosDe = (p: PessoaDaTela) => sql<number>("select count(*)::int from auth.mfa_factors where user_id = $1 and status = 'verified'", [p.id]);
  const foto = () => sql<string>("select md5(concat((select string_agg(p::text, ',' order by id) from pessoas p), (select string_agg(a::text, ',' order by id) from auditoria a), (select string_agg(c::text, ',' order by pessoa_id, sistema_id) from contas_ligadas c), (select string_agg(encrypted_password, ',' order by id) from auth.users), (select string_agg(f::text, ',' order by id) from auth.mfa_factors f)))");
  /** A pessoa entra e liga o código do celular, como jogador. */
  async function ligar(p: PessoaDaTela, senha = CADASTRO): Promise<Navegador> {
    const nav = new Navegador();
    await m.entrar(nav, p.nick, senha);
    const codigo = codigoDaChave(chaveDaPagina((await enviar(nav, "/conta/duas-etapas/ligar", {})).texto));
    await enviar(nav, "/conta/duas-etapas/confirmar", { codigo });
    return nav;
  }
  const quemLigou = async (nick: string) => {
    const p = await m.pessoa(nick, { criouSenha: true });
    return { p, nav: await ligar(p) };
  };

  // ------------------------------------------------------------------------------------------------ quem pode

  const PAGINAS = (id: string) => [D, `${D}/por`, ...["pessoa", "conferir", "pronto", "mudar", "tirar", "celular", "codigo", "nao-foi-ele", "protegida"].map((x) => `${D}/${x}?id=${id}`)];
  const ENVIOS = (id: string, fator: string): [string, Record<string, string>][] => [
    [`${D}/por`, { nick: "alvo_teste" }],
    ...["nenhum", "equipe", "dono"].map((papel): [string, Record<string, string>] => [`${D}/papel`, { id, papel, fator }]),
    [`${D}/celular`, { id }],
    [`${D}/nao-foi-ele`, { id, sorteio: "x" }],
  ];

  it("só um dono, com o código confirmado: ninguém mais vê um nick nem muda nada", async () => {
    const alvo = await m.daEquipe("alvo_teste");
    const fator = await sql<string>("select fator_id from fatores_da_equipe where pessoa_id = $1", [alvo.p.id]);
    const equipe = await m.daEquipe("time_teste");
    const dono = await m.daEquipe("dono_teste", "dono");
    const donoSemCodigo = new Navegador();
    await m.entrar(donoSemCodigo, "dono_teste", CADASTRO);
    await m.pessoa("ana_teste", { criouSenha: true });
    const jogador = new Navegador();
    await m.entrar(jogador, "ana_teste", CADASTRO);
    const antes = await foto();
    for (const caminho of PAGINAS(alvo.p.id)) {
      expect(new URL((await abrir(new Navegador(), caminho)).url).pathname, caminho).toBe("/login");
      const vistas = [await abrir(jogador, caminho), await abrir(donoSemCodigo, caminho), await abrir(equipe.nav, caminho)];
      expect(vistas.map(titulo), caminho).toEqual(["Esta área é da equipe", "Código do celular", "Só um dono abre isto"]);
      expect([vistas[0]!.status, vistas[2]!.status]).toEqual([403, 403]);
      for (const v of vistas) expect(v.texto).not.toMatch(/alvo_teste|dono_teste/);
    }
    for (const [caminho, f] of ENVIOS(alvo.p.id, fator)) {
      expect(new URL((await enviar(new Navegador(), caminho, f)).url).pathname, caminho).toBe("/login");
      for (const nav of [jogador, donoSemCodigo, equipe.nav]) expect((await enviar(nav, caminho, f)).status, caminho).toBe(403);
    }
    expect(await foto()).toBe(antes);
    expect((await abrir(equipe.nav, "/jogadores")).texto).not.toContain("Equipe e donos");
    expect(botoes(await abrir(dono.nav, "/jogadores"))).toContainEqual(["Equipe e donos", D]);
    for (const caminho of PAGINAS(alvo.p.id)) expect([200, 410], caminho).toContain((await abrir(dono.nav, caminho)).status);
  });
  it("a trava é o banco: com a página enganada, o pedido de quem não é dono ainda é recusado", async () => {
    const alvo = await m.daEquipe("alvo_teste");
    const equipe = await m.daEquipe("time_teste");
    const sessao = await sql<string>("select id from auth.sessions where user_id = $1 and aal = 'aal2'", [equipe.p.id]);
    const claims = { sub: equipe.p.id, role: "authenticated", session_id: sessao, aal: "aal2" };
    for (const [q, dito] of [["select * from public.ver_equipe()", /Só um dono/], [`select public.conferir_aparelho('${alvo.p.id}')`, /Só um dono/], [`select public.mudar_papel('${alvo.p.id}', 'nenhum')`, /Só um dono/], [`select public.tirar_segunda_etapa('${alvo.p.id}')`, /Só um dono/], [`select public.exigir_troca_de_senha('${alvo.p.id}')`, /Só um dono/], [`select public.apagar_ligacao('${alvo.p.id}', 'a')`, /Só um dono/]] as const) expect((await como(m.H.db, "authenticated", claims, q)).erro, q).toMatch(dito);
    expect((await como(m.H.db, "anon", {}, "select * from public.ver_equipe()")).erro).toMatch(/permission denied/);
    await expect(m.H.db.transaction(async (tx) => { await tx.exec("set local role service_role"); await tx.query("select * from public.ver_equipe()"); })).rejects.toThrow(/permission denied/);
    expect(await papelDe(alvo.p)).toBe("equipe");
  });
  it("deixou de ser dono com a página aberta: o envio seguinte não faz nada", async () => {
    const alvo = await m.daEquipe("alvo_teste");
    const dono = await m.daEquipe("dono_teste", "dono");
    const tirar = await abrir(dono.nav, `${D}/tirar?id=${alvo.p.id}`);
    const invasor = await abrir(dono.nav, `${D}/nao-foi-ele?id=${alvo.p.id}`);
    await m.H.db.query("select public.por_papel($1, 'equipe')", [dono.p.id]);
    const antes = await foto();
    for (const [v, caminho] of [[tirar, `${D}/papel`], [tirar, `${D}/celular`], [invasor, `${D}/nao-foi-ele`]] as const) expect(titulo(await seguir(dono.nav, v, caminho))).toBe("Só um dono abre isto");
    expect(await foto()).toBe(antes);
  });
  it("em si mesmo: as páginas dizem por quê, e nenhum envio passa. Sozinho, a tela manda pôr outro dono", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const fator = await sql<string>("select fator_id from fatores_da_equipe where pessoa_id = $1", [dono.p.id]);
    const sozinho = await abrir(dono.nav, `${D}/pessoa?id=${dono.p.id}`);
    expect([titulo(sozinho), botoes(sozinho)]).toEqual(["Este é você", [["Pôr outro dono", `${D}/por`]]]);
    expect(lido(sozinho)).toContain("Tenha dois donos Hoje só você consegue agir como dono.");
    await m.daEquipe("dono_dois", "dono");
    const antes = await foto();
    for (const x of ["pessoa", "conferir", "mudar", "tirar", "celular", "nao-foi-ele"]) {
      const v = await abrir(dono.nav, `${D}/${x}?id=${dono.p.id}`);
      expect([v.status, lido(v)], x).toEqual([200, "Este é você Ninguém muda o próprio papel, nem o próprio acesso. Se quer sair, ou vai trocar de celular, peça a outro dono. Voltar para a equipe"]);
    }
    for (const [caminho, f] of ENVIOS(dono.p.id.toUpperCase(), fator).slice(1)) expect([(await enviar(dono.nav, caminho, f)).status, caminho]).toEqual([409, caminho]);
    expect(lido(await enviar(dono.nav, `${D}/por`, { nick: "DONO_teste" }))).toContain("Este é você. Ninguém muda o próprio papel.");
    expect(await foto()).toBe(antes);
  });

  // --------------------------------------------------------------------------------------------- a lista

  it("a lista: quem espera, os donos e a equipe; quem foi tirado não espera, até ligar outro código", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const { p: novo } = await quemLigou("valete_torto");
    const naipe = await m.daEquipe("naipe_guia");
    await m.pessoa("so_joga", { criouSenha: true });
    const lista = await abrir(dono.nav, D);
    expect(secoes(lista)).toEqual({ "Esperando um dono": ["valete_torto"], Donos: ["dono_teste (você)"], Equipe: ["naipe_guia"] });
    expect(lido(lista)).toMatch(/valete_torto Conferir Ligou o código em \d\d\/\d\d\/\d{4}, às \d\dh\d\d Confirme com ele antes de liberar\./);
    // Tirado da equipe, continua com o código ligado, e não está pedindo nada.
    expect((await seguir(dono.nav, await abrir(dono.nav, `${D}/tirar?id=${naipe.p.id}`), `${D}/papel`)).url).toBe(`${m.web.hub}${D}`);
    expect([await papelDe(naipe.p), await codigosDe(naipe.p)]).toEqual(["nenhum", 1]);
    expect(secoes(await abrir(dono.nav, D))).toEqual({ "Esperando um dono": ["valete_torto"], Donos: ["dono_teste (você)"] });
    await m.H.db.query("delete from auth.mfa_factors where user_id = $1", [naipe.p.id]);
    await ligar(naipe.p);
    expect(secoes(await abrir(dono.nav, D))["Esperando um dono"]).toEqual(["naipe_guia", "valete_torto"]);
    expect(novo.nick).toBe("valete_torto");
  });
  it("“Tenha dois donos” conta só o dono que consegue agir", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const dois = await m.daEquipe("dono_dois", "dono");
    const avisa = async () => (await abrir(dono.nav, D)).texto.includes("Tenha dois donos");
    expect(await avisa()).toBe(false);
    const quedas: [string, string, RegExp][] = [
      ["update pessoas set trocar_senha = true where id = $1", "update pessoas set trocar_senha = false where id = $1", /Ainda não criou a senha nova: não consegue agir como dono\./],
      ["update pessoas set ativo = false where id = $1", "update pessoas set ativo = true where id = $1", /Conta desativada/],
      ["update auth.mfa_factors set status = 'unverified' where user_id = $1", "update auth.mfa_factors set status = 'verified' where user_id = $1", /Sem código do celular/],
      ["delete from fatores_da_equipe where pessoa_id = $1", "insert into fatores_da_equipe (pessoa_id, fator_id) select user_id, id from auth.mfa_factors where user_id = $1", /sem autorização/],
    ];
    for (const [cai, volta, dito] of quedas) {
      await m.H.db.query(cai, [dois.p.id]);
      const v = await abrir(dono.nav, D);
      expect([await avisa(), lido(v).match(dito) !== null], cai).toEqual([true, true]);
      await m.H.db.query(volta, [dois.p.id]);
      expect(await avisa(), volta).toBe(false);
    }
    // Sem ele, você fica como único dono: nas quatro telas, e só quando é verdade.
    const dele = ["pessoa", "mudar", "tirar", "celular", "nao-foi-ele"];
    for (const x of dele) expect((await abrir(dono.nav, `${D}/${x}?id=${dois.p.id}`)).texto, x).toMatch(/fica como único dono/);
    await m.daEquipe("dono_tres", "dono");
    for (const x of dele) expect((await abrir(dono.nav, `${D}/${x}?id=${dois.p.id}`)).texto, x).not.toMatch(/fica como único dono/);
  });

  // ---------------------------------------------------------------------------------------- pôr, mudar e tirar

  it("pôr alguém: do nick ao Pronto, com o código que o dono viu; depois dono, equipe de novo, e fora", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const { p, nav } = await quemLigou("valete_torto");
    const por = await abrir(dono.nav, `${D}/por`);
    expect(solta(por.texto).replace(/<wbr>/g, "")).toContain(`>${m.web.hub}/conta/duas-etapas<`);
    for (const [nick, dito] of [["nao_existe", `Não achei esse nick. Confira na lista de ${"Jogadores"}. Se ele não estiver lá, cadastre antes.`], ["", "Não achei esse nick."], ["valete%", "Não achei esse nick."]] as const) expect(lido(await enviar(dono.nav, `${D}/por`, { nick })), nick).toContain(dito);
    const foiEle = await enviar(dono.nav, `${D}/por`, { nick: " VALETE_torto " });
    expect([foiEle.url, titulo(foiEle)]).toEqual([`${m.web.hub}${D}/conferir?id=${p.id}`, "Foi ele quem ligou?"]);
    const pronto = await seguir(dono.nav, foiEle, `${D}/papel`, { papel: "equipe" });
    expect(lido(pronto)).toBe("Ele é da equipe valete_torto já pode abrir a área da equipe. Avise que ele pode tocar em “Ver se já liberou”. Voltar para a equipe");
    expect(titulo(await abrir(nav, "/jogadores"))).toBe("Jogadores");
    expect(lido(await enviar(dono.nav, `${D}/por`, { nick: "valete_torto" }))).toContain("valete_torto já é da equipe. Para mudar o papel, abra a página dele em Equipe.");
    // Da equipe para dono.
    const mudar = await abrir(dono.nav, `${D}/conferir?id=${p.id}`);
    expect(titulo(mudar)).toBe("Mudar para dono?");
    expect(lido(mudar)).toContain("Não lembra o dia? Isso não quer dizer que foi outra pessoa. Cancele e confira com ele pessoalmente. Use “Não foi ele” só se ele disser que não ligou.");
    expect(lido(await seguir(dono.nav, mudar, `${D}/papel`, { papel: "dono" }))).toBe("Ele é dono valete_torto já pode cuidar da equipe. Voltar para a equipe");
    expect(titulo(await abrir(nav, D))).toBe("Equipe");
    // De dono para equipe: a área do dono fecha na hora.
    const menos = await seguir(dono.nav, await abrir(dono.nav, `${D}/mudar?id=${p.id}`), `${D}/papel`);
    expect([menos.url, await papelDe(p)]).toEqual([`${m.web.hub}${D}/pessoa?id=${p.id}`, "equipe"]);
    expect((await abrir(nav, D)).status).toBe(403);
    await seguir(dono.nav, await abrir(dono.nav, `${D}/tirar?id=${p.id}`), `${D}/papel`);
    expect([await papelDe(p), titulo(await abrir(nav, "/jogadores")), titulo(await abrir(nav, "/conta"))]).toEqual(["nenhum", "Esta área é da equipe", "valete_torto"]);
    expect(await sql("select string_agg(alvo ->> 'papel', ',' order by id) from auditoria where o_que = 'papel' and alvo ->> 'pessoa' = $1", [p.id])).toBe("equipe,dono,equipe,nenhum");
    expect(await sql("select count(distinct quem)::int from auditoria where o_que = 'papel'")).toBe(1);
  });
  it("trocaram o código no meio, ou o pedido veio sem ele: nada muda, nem para pôr, nem para mudar", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const { p } = await quemLigou("valete_torto");
    const vista = await abrir(dono.nav, `${D}/conferir?id=${p.id}`);
    await m.H.db.query("delete from auth.mfa_factors where user_id = $1", [p.id]);
    await ligar(p);
    for (const mudar of [{}, { fator: "" }, { fator: "x" }] as Record<string, string>[]) {
      const v = await seguir(dono.nav, vista, `${D}/papel`, { papel: "dono", ...mudar });
      expect([v.status, titulo(v), botoes(v).map((b) => b[0])]).toEqual([409, "Foi ligado outro código", ["Conferir de novo", "Não foi ele"]]);
    }
    expect([await papelDe(p), await atos("papel", p)]).toEqual(["nenhum", 0]);
    expect(titulo(await seguir(dono.nav, await abrir(dono.nav, `${D}/conferir?id=${p.id}`), `${D}/papel`, { papel: "equipe" }))).toBe("Ele é da equipe");
  });
  it("baixar um dono para equipe não autoriza um código que ninguém conferiu: nem pela página, nem pela rota, nem no banco", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const dois = await m.daEquipe("dono_dois", "dono");
    const mudar = () => abrir(dono.nav, `${D}/mudar?id=${dois.p.id}`);
    const aberta = await mudar(); // com o código certo ainda ligado
    expect(titulo(aberta)).toBe("Mudar para equipe?");
    // Quem invadiu a conta troca o código pelo dele.
    await m.H.db.query("delete from auth.mfa_factors where user_id = $1", [dois.p.id]);
    const invasor = await ligar(dois.p);
    const novo = await sql<string>("select id from auth.mfa_factors where user_id = $1 and status = 'verified'", [dois.p.id]);
    const autorizado = () => sql<number>("select count(*)::int from fatores_da_equipe where fator_id = $1", [novo]);
    const antes = await atos("papel", dois.p);

    const levou = await mudar();
    expect([titulo(levou), new URL(levou.url).pathname]).toEqual(["Foi ele quem ligou?", `${D}/conferir`]);
    expect(levou.texto).not.toContain('value="equipe"');
    for (const fator of [campos(aberta).fator!, novo]) {
      const v = await enviar(dono.nav, `${D}/papel`, { id: dois.p.id, papel: "equipe", fator });
      expect([v.status, titulo(v)]).toEqual([409, "Foi ligado outro código"]);
    }
    const visto = JSON.parse((await dono.nav.ir(`${m.web.hub}/equipe/papel?pessoa_id=${dois.p.id}`)).texto) as { fator_id: string };
    const json = await dono.nav.ir(`${m.web.hub}/equipe/papel`, { metodo: "POST", json: { pessoa_id: dois.p.id, papel: "equipe", fator_id: visto.fator_id } });
    expect([json.status, (JSON.parse(json.texto) as { motivo?: string }).motivo]).toEqual([409, "outro_codigo"]);
    const sessao = await sql<string>("select id from auth.sessions where user_id = $1 and aal = 'aal2'", [dono.p.id]);
    const noBanco = await como(m.H.db, "authenticated", { sub: dono.p.id, role: "authenticated", session_id: sessao, aal: "aal2" }, `select public.mudar_papel('${dois.p.id}', 'equipe', '${novo}')`);
    expect(noBanco.erro).toMatch(/confira antes/);
    expect([await papelDe(dois.p), await autorizado(), await atos("papel", dois.p)]).toEqual(["dono", 0, antes]);
    expect(titulo(await abrir(invasor, "/jogadores"))).not.toBe("Jogadores");

    // Tirar da equipe continua livre, e não autoriza nada.
    await seguir(dono.nav, await abrir(dono.nav, `${D}/tirar?id=${dois.p.id}`), `${D}/papel`);
    expect([await papelDe(dois.p), await autorizado()]).toEqual(["nenhum", 0]);
  });
  it("falta a senha, falta o código, há dois códigos: cada um a sua tela, também se faltar só na hora do envio", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const p = await m.pessoa("trinca77");
    const conferir = () => abrir(dono.nav, `${D}/conferir?id=${p.id}`);
    expect(lido(await conferir())).toBe("Falta ele criar a senha trinca77 ainda usa a senha que recebeu da equipe. Nada mudou. Peça para ele entrar no Hub Exemplo e criar a dele. Depois ele liga o código. Voltar para a equipe".replace("Hub Exemplo", /no ([^<]*?) e criar a dele/.exec(lido(await conferir()))![1]!));
    await m.H.db.query("update pessoas set trocar_senha = false where id = $1", [p.id]);
    expect([titulo(await conferir()), botoes(await conferir())]).toEqual(["Falta ligar o código", [["Ver de novo", `${D}/conferir?id=${p.id}`]]]);
    await ligar(p);
    const vista = await conferir();
    await m.H.db.query("insert into auth.mfa_factors (user_id, status) values ($1, 'verified')", [p.id]);
    for (const v of [await conferir(), await seguir(dono.nav, vista, `${D}/papel`, { papel: "equipe" })]) expect([titulo(v), botoes(v)[0]]).toEqual(["Há mais de um código", ["Não foi ele", `${D}/nao-foi-ele?id=${p.id}`]]);
    expect([await papelDe(p), await atos("papel", p)]).toEqual(["nenhum", 0]);
    // Um dono que ainda não criou a senha nova: o banco não o baixa para equipe, e a tela não fala em ligar código.
    const dois = await m.daEquipe("dono_dois", "dono");
    await m.H.db.query("update pessoas set trocar_senha = true where id = $1", [dois.p.id]);
    const v = await abrir(dono.nav, `${D}/mudar?id=${dois.p.id}`);
    expect([titulo(v), lido(v).includes("Depois ele liga o código")]).toEqual(["Falta ele criar a senha", false]);
  });
  it("pedir o papel que a pessoa já tem é recusado com frase própria, e não vira mudança; dois toques, uma anotação", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const { p } = await quemLigou("valete_torto");
    const vista = campos(await abrir(dono.nav, `${D}/conferir?id=${p.id}`));
    const toques = await Promise.all([0, 1, 2, 3].map(() => enviar(dono.nav, `${D}/papel`, { ...vista, papel: "equipe" })));
    for (const v of toques) expect(["Ele já é da equipe", "Ele é da equipe"]).toContain(titulo(v)); // quantas de cada depende da ordem de chegada
    expect([await papelDe(p), await atos("papel", p)]).toEqual(["equipe", 1]);
    const json = await dono.nav.ir(`${m.web.hub}/equipe/papel`, { metodo: "POST", json: { pessoa_id: p.id, papel: "equipe", fator_id: vista.fator } });
    expect([json.status, JSON.parse(json.texto)]).toEqual([409, { erro: "A pessoa já tem esse papel. Nada mudou.", motivo: "ja_tem" }]);
    for (let i = 0; i < 2; i++) await enviar(dono.nav, `${D}/papel`, { id: p.id, papel: "nenhum" });
    expect([await papelDe(p), await atos("papel", p)]).toEqual(["nenhum", 2]);
    // O mesmo papel com outro código é mudança de verdade: autoriza o novo.
    const { p: q } = await m.daEquipe("naipe_guia");
    await m.H.db.query("delete from auth.mfa_factors where user_id = $1", [q.id]);
    await ligar(q);
    const outra = await abrir(dono.nav, `${D}/conferir?id=${q.id}`);
    expect(titulo(outra)).toBe("Foi ele quem ligou?");
    expect(titulo(await seguir(dono.nav, outra, `${D}/papel`, { papel: "equipe" }))).toBe("Ele é da equipe");
  });

  // ------------------------------------------------------------------------------------------ perdeu o celular

  it("perdeu o celular: sai da equipe e do Hub; se o código não sai, a tela diz e deixa tentar de novo", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const alvo = await m.daEquipe("naipe_guia");
    const tela = await abrir(dono.nav, `${D}/celular?id=${alvo.p.id}`);
    m.H.tropeco = (c) => (/\/admin\/users\/.*\/factors\//.test(c) ? new Response("{}", { status: 500 }) : null);
    const falta = await seguir(dono.nav, tela, `${D}/celular`);
    expect(lido(falta)).toBe("Falta um passo naipe_guia já saiu da equipe, mas o código antigo ainda está na conta. Sem tirar, ele não consegue ligar o celular novo. Tentar de novo");
    expect([await papelDe(alvo.p), await codigosDe(alvo.p), new URL((await abrir(alvo.nav, "/conta")).url).pathname]).toEqual(["nenhum", 1, "/login"]);
    m.H.tropeco = null;
    const pronto = await seguir(dono.nav, falta, `${D}/celular`);
    expect([titulo(pronto), await codigosDe(alvo.p)]).toEqual(["Código tirado", 0]);
    expect(botoes(pronto)).toContainEqual(["Definir senha provisória", `/jogador/provisoria?id=${alvo.p.id}`]);
    const antes = await atos("segunda_etapa_tirada", alvo.p);
    await seguir(dono.nav, falta, `${D}/celular`); // outro toque: já não há o que tirar
    expect(await atos("segunda_etapa_tirada", alvo.p)).toBe(antes);
  });
  it("o banco não tirou: nada mudou, e a tela não diz que ele saiu", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const alvo = await m.daEquipe("naipe_guia");
    const tela = await abrir(dono.nav, `${D}/celular?id=${alvo.p.id}`);
    m.H.tropeco = (c) => (c.endsWith("/rpc/tirar_segunda_etapa") ? new Response("{}", { status: 500 }) : null);
    expect(titulo(await seguir(dono.nav, tela, `${D}/celular`))).toBe("Não sei se o código saiu");
    expect([await papelDe(alvo.p), await codigosDe(alvo.p)]).toEqual(["equipe", 1]);
  });

  // ------------------------------------------------------------------------------------------------ não foi ele

  it("não foi ele: a senha muda, depois o código sai; a senha aparece uma vez, e não fica em lugar nenhum", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const { p, nav: invasor } = await quemLigou("valete_torto");
    const tela = await abrir(dono.nav, `${D}/nao-foi-ele?id=${p.id}`);
    expect([titulo(tela), provisoria(tela)]).toEqual(["Alguém tem a senha dele", undefined]);
    const ordem: string[] = [];
    m.H.tropeco = (c) => { const x = /exigir_troca_de_senha|tirar_segunda_etapa|\/factors\//.exec(c); if (x) ordem.push(x[0]); return null; };
    const v = await seguir(dono.nav, tela, `${D}/nao-foi-ele`);
    expect(ordem).toEqual(["exigir_troca_de_senha", "tirar_segunda_etapa", "/factors/"]);
    const senha = provisoria(v)!;
    expect([titulo(v), senha.split("-").length]).toEqual(["Conta protegida", 4]);
    expect([await codigosDe(p), new URL((await abrir(invasor, "/conta")).url).pathname]).toEqual([0, "/login"]);
    expect(titulo(await abrir(dono.nav, v.url.replace(m.web.hub, "")))).toBe("A senha já foi mostrada");
    expect((await m.H.db.query("select alvo::text a from auditoria")).rows.map((x) => JSON.stringify(x)).join()).not.toContain(senha);
    expect(registros.join()).not.toContain(senha);
    // A pessoa certa entra com ela, cria a dele e liga o código: volta a esperar um dono.
    const dele = new Navegador();
    expect(titulo(await m.entrar(dele, p.nick, senha))).toBe("Crie a sua senha");
    await m.trocar(dele, { senha: "barco-verde-22", repetir: "barco-verde-22" });
    await ligar(p, "barco-verde-22");
    expect(secoes(await abrir(dono.nav, D))["Esperando um dono"]).toEqual(["valete_torto"]);
  });
  it("o código não saiu, de um jeito ou do outro: a senha aparece mesmo assim, e tentar de novo não gera outra", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    for (const [i, falha] of [/\/factors\//, /\/rpc\/tirar_segunda_etapa$/].entries()) {
      const alvo = await m.daEquipe(`naipe_${i}`);
      const tela = await abrir(dono.nav, `${D}/nao-foi-ele?id=${alvo.p.id}`);
      expect(lido(tela)).toContain("Ele sai da equipe na hora. Volta quando ligar um código novo e um dono liberar.");
      m.H.tropeco = (c) => (falha.test(c) ? new Response("{}", { status: 500 }) : null);
      const v = await seguir(dono.nav, tela, `${D}/nao-foi-ele`);
      const [senha, hash] = [provisoria(v), await hashDe(alvo.p)];
      expect([titulo(v), senha?.split("-").length, await codigosDe(alvo.p)]).toEqual(["Falta tirar o código", 4, 1]);
      if (i === 0) {
        // Recarregou e perdeu a tela: o caminho para tirar o código continua lá.
        const perdida = await abrir(dono.nav, v.url.replace(m.web.hub, ""));
        expect(botoes(perdida)).toEqual([["Ver o que falta", `${D}/codigo?id=${alvo.p.id}&de=senha`]]);
        expect(titulo(await abrir(dono.nav, `${D}/codigo?id=${alvo.p.id}&de=senha`))).toBe("Falta um passo");
      }
      m.H.tropeco = null;
      const pronto = await seguir(dono.nav, v, `${D}/celular`);
      expect([titulo(pronto), await codigosDe(alvo.p), await papelDe(alvo.p)]).toEqual(["Código tirado", 0, "nenhum"]);
      expect(await hashDe(alvo.p)).toBe(hash);
      expect(await atos("troca_exigida", alvo.p)).toBe(1);
      expect(titulo(await m.entrar(new Navegador(), alvo.p.nick, senha!))).toBe("Crie a sua senha");
    }
  });
  it("a senha não mudou: nada é tirado, e o mesmo botão ainda serve", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const alvo = await m.daEquipe("naipe_guia");
    const antes = await foto();
    const tela = await abrir(dono.nav, `${D}/nao-foi-ele?id=${alvo.p.id}`);
    m.H.tropeco = (c) => (c.endsWith("/rpc/exigir_troca_de_senha") ? new Response("{}", { status: 400 }) : null);
    const v = await seguir(dono.nav, tela, `${D}/nao-foi-ele`);
    expect(lido(v)).toContain("Não consegui trocar a senha. Tente de novo.");
    expect(await foto()).toBe(antes);
    m.H.tropeco = null;
    expect(titulo(await seguir(dono.nav, v, `${D}/nao-foi-ele`))).toBe("Conta protegida");
  });
  it("quatro toques no botão, em duas cópias: uma senha só, para um só", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const { p } = await quemLigou("valete_torto");
    const f = campos(await abrir(dono.nav, `${D}/nao-foi-ele?id=${p.id}`));
    const v = await Promise.all([0, 1, 2, 3].map(() => enviar(dono.nav, `${D}/nao-foi-ele`, f)));
    expect(v.filter((x) => provisoria(x)).length).toBeLessThanOrEqual(1);
    expect([await atos("troca_exigida", p), await atos("segunda_etapa_tirada", p)]).toEqual([1, 1]);
    // O sorteio de uma pessoa não serve para outra.
    const outra = await m.pessoa("so_joga", { criouSenha: true });
    expect(titulo(await enviar(dono.nav, `${D}/nao-foi-ele`, { ...campos(await abrir(dono.nav, `${D}/nao-foi-ele?id=${p.id}`)), id: outra.id }))).toBe("Esta página venceu");
    expect(await atos("troca_exigida", outra)).toBe(0);
  });

  // ------------------------------------------------------------------------------------------ a ligação errada

  it("desfazer e ligar a certa: qualquer um da equipe, num jogador; a conta errada fica fechada, e a certa abre", async () => {
    const equipe = await m.daEquipe("time_teste");
    // A equipe confirmou, por engano, a conta de outra pessoa, e ela já virou.
    const p = await m.pessoa("river.tardio", { criouSenha: true });
    const errada = await m.contaDeSempre("a", "rio_tardio");
    await m.H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, 'confirmada', $1)", [p.id, errada]);
    await m.H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [p.id]);
    await m.S.a.db.query("insert into hub_convivencia (user_id, estado) values ($1, 'virou') on conflict (user_id) do update set estado = 'virou'", [errada]);
    const certa = await m.contaDeSempre("a", "river_certo");
    const pagina = await abrir(equipe.nav, `/jogador?id=${p.id}`);
    expect(lido(pagina)).toContain("Conta ligada: rio_tardio");
    const desfazer = await abrir(equipe.nav, `/jogador/desfazer?id=${p.id}&sistema=a`);
    expect(lido(desfazer)).toMatch(/^Desfazer a ligação\? river\.tardio deixa de estar ligado à conta rio_tardio, do .*Sai do .* em até 5 minutos\..*O que acontece com a conta rio_tardio Ela só abre pelo/);
    const feita = await seguir(equipe.nav, desfazer, "/jogador/desfazer");
    expect([titulo(feita), lido(feita).includes("E a conta rio_tardio?")]).toEqual(["Ligação desfeita", true]);
    expect([await sql("select count(*)::int from contas_ligadas where pessoa_id = $1", [p.id]), await atos("ligacao_apagada", p)]).toEqual([0, 1]);
    await seguir(equipe.nav, desfazer, "/jogador/desfazer"); // outro toque
    expect(await atos("ligacao_apagada", p)).toBe(1);
    const ligar = await abrir(equipe.nav, botoes(feita)[0]![1]!);
    expect([titulo(ligar), ligar.texto.includes("Procurar a conta")]).toEqual(["Ligar a conta certa", true]);
    const eEssa = await seguir(equipe.nav, ligar, "/jogador/liberar", { conta_a: "tem", nick_a: "river_certo" });
    expect([titulo(eEssa), eEssa.texto.includes("É ele, ligar esta conta")]).toEqual(["É a conta dele?", true]);
    await seguir(equipe.nav, eEssa, "/jogador/liberar");
    expect(await sql("select conta_ref from contas_ligadas where pessoa_id = $1", [p.id])).toBe(certa);
    expect(lido(await abrir(equipe.nav, `/jogador?id=${p.id}`))).toContain("Conta ligada: river_certo");
    // A página de desfazer que ficou aberta falava de outra conta: não desfaz a certa.
    expect(titulo(await seguir(equipe.nav, desfazer, "/jogador/desfazer"))).toBe("A conta ligada mudou");
    expect(await sql("select conta_ref from contas_ligadas where pessoa_id = $1", [p.id])).toBe(certa);
  });
  it("a ligação muda entre a página conferir e o banco apagar: nada sai, e a tela diz que mudou", async () => {
    const equipe = await m.daEquipe("time_teste");
    const p = await m.pessoa("river.tardio", { criouSenha: true, conta: { a: "de sempre" } });
    const outra = await m.contaDeSempre("a", "river_certo");
    const tela = await abrir(equipe.nav, `/jogador/desfazer?id=${p.id}&sistema=a`);
    m.H.tropeco = async (c) => {
      if (/\/rpc\/(apagar|desfazer)_ligacao$/.test(c)) await m.H.db.query("update contas_ligadas set conta_ref = $2 where pessoa_id = $1", [p.id, outra]);
      return null;
    };
    const v = await seguir(equipe.nav, tela, "/jogador/desfazer");
    expect([v.status, titulo(v)]).toEqual([409, "A conta ligada mudou"]);
    expect([await sql("select conta_ref from contas_ligadas where pessoa_id = $1", [p.id]), await atos("ligacao_apagada", p)]).toEqual([outra, 0]);
  });
  it("na conta de quem é da equipe, ou na de um dono, só um dono; na própria, ninguém", async () => {
    const equipe = await m.daEquipe("time_teste");
    const dono = await m.daEquipe("dono_teste", "dono");
    const alvo = await m.pessoa("colega_x", { criouSenha: true, conta: { a: "de sempre" } });
    await m.H.db.query("select public.por_papel($1, 'equipe')", [alvo.id]);
    const conta = await sql<string>("select conta_ref from contas_ligadas where pessoa_id = $1", [alvo.id]);
    const f = { id: alvo.id, sistema: "a", conta };
    for (const v of [await abrir(equipe.nav, `/jogador/desfazer?id=${alvo.id}&sistema=a`), await enviar(equipe.nav, "/jogador/desfazer", f)]) expect([v.status, titulo(v)]).toEqual([403, "Só um dono faz isso"]);
    expect(botoes(await abrir(equipe.nav, `/jogador?id=${alvo.id}`)).map((b) => b[0])).not.toContain("Esta não é a conta dele");
    expect(await sql("select count(*)::int from contas_ligadas where pessoa_id = $1", [alvo.id])).toBe(1);
    expect((await enviar(dono.nav, "/jogador/desfazer", { id: dono.p.id, sistema: "a", conta })).status).toBe(403);
    expect(titulo(await enviar(dono.nav, "/jogador/desfazer", f))).toBe("Ligação desfeita");
    const jogador = new Navegador();
    await m.pessoa("ana_teste", { criouSenha: true });
    await m.entrar(jogador, "ana_teste", CADASTRO);
    expect((await enviar(jogador, "/jogador/desfazer", f)).status).toBe(403);
  });
  it("a tela diz o que acontece com a conta pela situação dela no sistema, e o que não conseguiu ler", async () => {
    const equipe = await m.daEquipe("time_teste");
    const p = await m.pessoa("river.tardio", { criouSenha: true, conta: { a: "de sempre" }, aberta: false });
    const conta = await sql<string>("select conta_ref from contas_ligadas where pessoa_id = $1", [p.id]);
    const ver = async () => lido(await abrir(equipe.nav, `/jogador/desfazer?id=${p.id}&sistema=a`));
    expect(await ver()).toContain("Nada. Ela ainda usa o login de sempre");
    await m.S.a.db.query("select public.liberar_para_o_hub($1)", [conta]);
    expect(await ver()).toContain("Nada. Ela ainda usa o login de sempre");
    await m.S.a.db.query("select public.retirar_local($1)", [conta]);
    expect(await ver()).toMatch(/Continua fechada\. Ela foi retirada dentro do .*, e só lá se libera\./);
    m.caminho("a", "cortado");
    expect(await ver()).toMatch(/Não consegui ler o nick dela agora\..*não respondeu agora\. Se ela só abre pelo .* Se ainda usa o login de sempre/);
    expect(lido(await abrir(equipe.nav, `/jogador?id=${p.id}`))).toContain("Conta ligada: não consegui ler o nick agora.");
    // Desfazer não depende do sistema.
    expect(titulo(await enviar(equipe.nav, "/jogador/desfazer", { id: p.id, sistema: "a", conta }))).toBe("Ligação desfeita");
  });
  it("quem está retirado: desfazer não o devolve, e a tela não oferece uma porta que o liberaria", async () => {
    const equipe = await m.daEquipe("time_teste");
    const p = await m.pessoa("river.tardio", { criouSenha: true, conta: { a: "nova" } });
    await m.H.db.query("delete from acessos where pessoa_id = $1", [p.id]);
    const v = await seguir(equipe.nav, await abrir(equipe.nav, `/jogador/desfazer?id=${p.id}&sistema=a`), "/jogador/desfazer");
    expect([titulo(v), botoes(v)]).toEqual(["Ligação desfeita", [["Abrir a página dele", `/jogador?id=${p.id}`]]]);
    expect(await sql("select count(*)::int from acessos where pessoa_id = $1", [p.id])).toBe(0);
  });
  it("o nick de uma conta: só com o segredo do Hub, só o nick, e nada se escreve", async () => {
    const conta = await m.contaDeSempre("a", "river_certo");
    const pedir = (corpo: unknown, segredo = "do-hub-a") => new Navegador().ir(`${m.web.a}/api/hub/nick`, { metodo: "POST", json: corpo, cabecalhos: { authorization: `Bearer ${segredo}` } });
    expect(JSON.parse((await pedir({ conta })).texto)).toEqual({ nick: "river_certo" });
    expect(JSON.parse((await pedir({ conta: crypto.randomUUID() })).texto)).toEqual({});
    expect([(await pedir({ conta }, "outro")).status, (await pedir({ conta: "x" })).status, (await pedir({})).status]).toEqual([401, 400, 400]);
  });
});
