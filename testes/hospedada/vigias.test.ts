// Os vigias trabalhando, de ponta a ponta: o servidor do Hub, os dos dois sistemas e o vigia de fora, de verdade, cada um
// sobre o banco de verdade dele. Só o Auth e o canal de avisos são de mentira. Os relógios dos servidores ficam longe: cada
// volta é pedida aqui pela mesma porta que a tarefa agendada usa, e o tempo passa empurrando os bancos para trás.
// NÃO prova que o Supabase e a Vercel chamam na hora certa, nem que o Deno carrega o código.
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { retornoDoSistema, type Sistema } from "../../src/config.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { Navegador } from "../../src/prova/navegador.ts";
import type { Destino } from "../../src/vigia/aviso.ts";
import { novaLembranca, olharDeFora, type Vigiado } from "../../src/vigia/fora.ts";
import { criarFalso } from "../../src/falso/servidor.ts";
import { criarVigiaDoHub } from "../../src/vigia/hub.ts";
import { criarHub } from "../../src/web/hub.ts";
import { criarSistema } from "../../src/web/sistema.ts";
import { SQL_ADIANTA_A_VOLTA, SQL_VIGIAS_ACUSADOS } from "../../src/prova/modo.ts";
import { bancoComConvivencia, bancoDoHub, passar } from "../sql/apoio.ts";
import { SupabaseLocal, abrir, ponte } from "./servidores.ts";

const SEGREDO = "segredo-do-vigia-de-teste";
const SENHA = "senha-do-hub-1";

describe("os vigias", { timeout: 40_000 }, () => {
  const servidores: Server[] = [];
  const parar: (() => void)[] = [];
  let H: SupabaseLocal;
  const S = {} as Record<Sistema, SupabaseLocal>;
  const web = { hub: "", a: "", b: "" };
  const cfgHub = { api: "", web: "", anon: "sb_p", servico: "sb_s", hubParaSistema: { a: "do-hub-a", b: "do-hub-b" }, webDoSistema: { a: "", b: "" }, modoTeste: true, segredoDoVigia: SEGREDO, aviso: null as Destino };
  let canal = "";
  let destino: Destino;
  let vigiados: Vigiado[];
  let lembranca = novaLembranca();
  let lidos = 0;

  beforeAll(async () => {
    const [h, a, b] = await Promise.all([bancoDoHub(), bancoComConvivencia(), bancoComConvivencia()]);
    const falso = criarFalso("cliente", "segredo");
    servidores.push(falso);
    canal = await abrir(falso);
    destino = { tipo: "json", url: `${canal}/avisos` };
    H = new SupabaseLocal(h);
    S.a = new SupabaseLocal(a);
    S.b = new SupabaseLocal(b);
    for (const p of [H, S.a, S.b]) {
      const s = ponte((u, i) => p.buscar(u, i));
      servidores.push(s);
      p.api = await abrir(s);
    }
    for (const s of ["a", "b"] as const) {
      await h.query("insert into sistemas (id, nome, client_id, chave_hash) values ($1, $1, gen_random_uuid(), $2)", [s, hashDaChave(`chave-${s}`)]);
      const cfg = { sistema: s, api: S[s].api, web: "", anon: "sb_p", servico: "sb_s", hubApi: H.api, hubAnon: "sb_p", chaveSistema: `chave-${s}`, segredoDoHub: `do-hub-${s}`, modoTeste: true, vigiaS: 3600, segredoDoVigia: SEGREDO, aviso: destino };
      const app = criarSistema(cfg);
      servidores.push(app.servidor);
      parar.push(app.parar);
      web[s] = cfg.web = cfgHub.webDoSistema[s] = await abrir(app.servidor);
    }
    cfgHub.api = H.api;
    cfgHub.aviso = destino;
    const hub = criarHub(cfgHub);
    hub.parar(); // sem os relógios: nada anda sozinho neste arquivo
    servidores.push(hub.servidor);
    web.hub = cfgHub.web = H.web = await abrir(hub.servidor);
    vigiados = [];
    for (const [nome, p] of [["do Hub", H], ["do sistema A", S.a], ["do sistema B", S.b]] as const) vigiados.push({ nome, api: p.api, anon: "sb_p", chave: await um<string>(p.db, "select public.vigia_nova_chave()") });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    for (const p of parar) p();
    for (const s of servidores) s.close();
  });
  beforeEach(async () => {
    cfgHub.webDoSistema.a = web.a;
    cfgHub.webDoSistema.b = web.b;
    lembranca = novaLembranca();
    for (const p of [H, S.a, S.b]) {
      p.tropeco = null;
      p.noAr = true;
      await p.db.exec("delete from hub_vigia_problema; update hub_vigia set vez = null, vez_ate = null, ultimo_sinal = null, voltas = 0, dia_certo = null, fora_em = null");
    }
    await H.db.exec("delete from fila_avisos; delete from acessos; delete from contas_ligadas; delete from pessoas; delete from nicks_usados; delete from hub_vigia_dos_sistemas; delete from auth.users; delete from auth.sessions");
    for (const s of ["a", "b"] as const) {
      await S[s].db.exec(`delete from auth.users; delete from auth.sessions; delete from hub_sessao; update hub_reserva set ligado = false, motivo = null, expira_em = null; update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, no_ar_desde = null, por_acertar = null, armou = false, acertado = null; ${SQL_ADIANTA_A_VOLTA}`);
      expect((await cortar(s, false)).status).toBe(200);
    }
    // Duas voltas de cada um, como num dia comum: todos já deram sinal, e cada um já ouviu o outro.
    await volta("a", "b", "hub");
    await volta("a", "b", "hub");
    lidos = (await todos()).length;
  });

  // ------------------------------------------------------------------------------------------------- apoio

  async function um<T>(db: PGlite, sql: string, p: unknown[] = []): Promise<T> {
    return Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  }
  const acordar = async (quem: "hub" | Sistema) => {
    const v = await new Navegador().ir(`${web[quem]}/vigia`, { metodo: "POST", json: {}, cabecalhos: { authorization: `Bearer ${SEGREDO}` } });
    return { status: v.status, corpo: JSON.parse(v.texto) as { trabalhou?: boolean; terminou?: boolean } };
  };
  /** Uma volta de cada um dos que estão vivos, na ordem. */
  const volta = async (...quem: ("hub" | Sistema)[]) => {
    for (const q of quem) await acordar(q);
  };
  const tempo = async (s: number) => {
    for (const p of [H, S.a, S.b]) await passar(p.db, s);
  };
  /** O tempo anda de 30 em 30 segundos, e só os vivos trabalham. Devolve em quantos segundos a frase chegou ao time. */
  async function ateAvisar(frase: RegExp, vivos: ("hub" | Sistema)[], limiteS = 300): Promise<number | null> {
    for (let t = 30; t <= limiteS; t += 30) {
      await tempo(30);
      await volta(...vivos);
      if ((await novos()).some((x) => frase.test(x))) return t;
    }
    return null;
  }
  const todos = async () => ((await (await fetch(`${canal}/avisos`)).json()) as { avisos: { texto: string }[] }).avisos.map((x) => x.texto);
  /** O que o time recebeu desde a última leitura. */
  const novos = async () => {
    const t = await todos();
    const n = t.slice(lidos);
    lidos = t.length;
    return n;
  };
  const cortar = (s: Sistema, cortado: boolean) => new Navegador().ir(`${web[s]}/__teste/caminho`, { metodo: "POST", json: { cortado }, cabecalhos: { "x-chave-local": `chave-${s}` } });
  const reserva = (s: Sistema = "a") => um<boolean>(S[s].db, "select public.reserva_ligada()");
  /** Uma execução do vigia de fora. `esperar`: o que acontece enquanto ele espera; o padrão é o tempo não andar. */
  const olhar = (esperar: (s: number) => Promise<unknown> = async () => undefined) => olharDeFora(vigiados, destino, lembranca, esperar);
  /** Tudo o que chegou ao canal, inteiro, e não só o texto. */
  const crus = async () => ((await (await fetch(`${canal}/avisos`)).json()) as { avisos: { cru: string }[] }).avisos.map((x) => x.cru);

  interface Pessoa { id: string; nick: string; conta: string }
  /** Alguém que já virou, com a mesma senha nos dois lugares e uma sessão aberta pelo Hub no Sistema A. */
  async function pessoa(nick: string): Promise<Pessoa> {
    const hash = bcrypt.hashSync(SENHA, 4);
    const email = `${nick}@contas.interno.test`;
    const id = await um<string>(H.db, "insert into auth.users (email) values ($1) returning id", [email]);
    await H.db.query("insert into pessoas (id, nick) values ($1, $2)", [id, nick]);
    const db = S.a.db;
    const conta = await um<string>(db, "insert into auth.users (email, email_confirmed_at, encrypted_password) values ($1, now(), $2) returning id", [email, hash]);
    await db.query("insert into perfis (id, nick) values ($1, $2)", [conta, nick]);
    await db.query("insert into registros (dono, texto) values ($1, $2)", [conta, `registro de ${nick}`]);
    await db.query("insert into hub_convivencia (user_id, estado) values ($1, 'virou')", [conta]);
    await db.query("select public.marcar_no_auth($1, true)", [conta]);
    await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, 'confirmada', $1)", [id, conta]);
    await conceder(id);
    await H.db.query("select public.gravar_senha($1, $2, true, null)", [id, hash]);
    await H.db.query("select public.enfileirar_senha($1)", [id]);
    await volta("hub"); // é o vigia que entrega: o aviso e a senha
    expect(await um(H.db, "select count(*)::int from fila_avisos where entregue_em is null")).toBe(0);
    await db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [conta, id]);
    await db.query("delete from hub_ligacao_pendente where user_id = $1", [conta]);
    return { id, nick, conta };
  }
  const conceder = (id: string) => H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [id]);
  /** Entra pelo Hub direto na volta do Auth, e devolve a leitura da página. */
  async function entrarPeloHub(p: Pessoa): Promise<Navegador> {
    const nav = new Navegador();
    const v = await nav.ir(`${web.a}/entrar`, { pararEm: () => true });
    const codigo = await S.a.voltaDoHub(p.id, p.conta, new URL(v.destino!).searchParams.get("code_challenge")!);
    expect((await nav.ir(`${web.a}/auth/retorno?code=${codigo}`)).texto).toContain(`registro de ${p.nick}`);
    return nav;
  }
  const le = async (nav: Navegador) => (await nav.ir(`${web.a}/api/dados`)).status === 200;
  /** Lê direto na API de dados, como quem não passa pela página. */
  const leDireto = async (nav: Navegador) => {
    const t = JSON.parse((await nav.ir(`${web.a}/__teste/token`, { cabecalhos: { "x-chave-local": "chave-a" } })).texto) as { access_token: string };
    const r = await fetch(`${S.a.api}/rest/v1/registros?select=texto`, { headers: { apikey: "sb_p", authorization: `Bearer ${t.access_token}` } });
    return ((await r.json()) as unknown[]).length === 1;
  };
  const antigo = async (p: Pessoa) => (await new Navegador().ir(`${web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: p.nick, senha: SENHA } })).texto.includes(`registro de ${p.nick}`);
  const envelhecer = (p: Pessoa, s: number) => S.a.db.query(`update hub_estado set conferido_em = conferido_em - interval '${s} seconds' where user_id = $1`, [p.conta]);
  const mensagens = (t: string[], frase: RegExp) => t.filter((x) => frase.test(x)).length;

  // ------------------------------------------------------------------------------------------- o dia comum

  it("tudo certo: os vigias dão sinal e ninguém é incomodado; a porta só abre com o segredo", async () => {
    for (let i = 0; i < 6; i++) {
      await tempo(30);
      await volta("a", "b", "hub");
    }
    expect(await novos()).toEqual([]);
    for (const p of [H, S.a, S.b]) expect(Number(await um(p.db, "select public.vigia_idade_s()"))).toBeLessThan(20);
    for (const q of ["hub", "a"] as const) expect((await new Navegador().ir(`${web[q]}/vigia`, { metodo: "POST", json: {}, cabecalhos: { authorization: "Bearer sb_s" } })).status).toBe(401);
  });

  it("cinco execuções ao mesmo tempo, em cada um: uma trabalha, as outras saem, e a falha conta uma vez", async () => {
    S.b.noAr = true;
    H.noAr = false;
    const antes = await um<number>(S.a.db, "select voltas::int from hub_vigia");
    const r = await Promise.all(Array.from({ length: 5 }, () => acordar("a")));
    expect(r.filter((x) => x.corpo.trabalhou).length).toBe(1);
    expect(r.every((x) => x.status === 200)).toBe(true);
    expect(await um(S.a.db, "select falhas from hub_queda")).toBe(1);
    expect(await um(S.a.db, "select voltas::int from hub_vigia")).toBe(antes + 1);
    H.noAr = true;
    expect((await Promise.all(Array.from({ length: 5 }, () => acordar("hub")))).filter((x) => x.corpo.trabalhou).length).toBe(1);
  });

  it("o acesso dado no meio de uma entrega vai nela mesma: a conta que já virou não fica bloqueada esperando o vigia", async () => {
    const email = "ana_teste@contas.interno.test";
    const id = await um<string>(H.db, "insert into auth.users (email) values ($1) returning id", [email]);
    await H.db.query("insert into pessoas (id, nick) values ($1, 'ana_teste')", [id]);
    const conta = await um<string>(S.a.db, "insert into auth.users (email, email_confirmed_at) values ($1, now()) returning id", [email]);
    await S.a.db.query("insert into hub_convivencia (user_id, estado) values ($1, 'virou')", [conta]);
    const bloqueada = () => um<boolean>(S.a.db, "select coalesce(banned_until > now(), false) from auth.users where id = $1", [conta]);
    const v = criarVigiaDoHub(cfgHub);
    // O time confirma a ligação; enquanto esse aviso é entregue, dá o acesso, e pede a entrega de novo.
    await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, 'confirmada', $1)", [id, conta]);
    let noMeio: boolean | null = null;
    S.a.tropeco = async (c) => {
      if (!c.includes("atencao") && !c.includes("situacao_da_conta")) return null;
      S.a.tropeco = null;
      noMeio = await bloqueada(); // o Hub ainda dizia "sem acesso"
      await conceder(id);
      await v.entregarAvisos();
      return null;
    };
    await v.entregarAvisos();
    expect(noMeio).toBe(true);
    expect(await um(H.db, "select count(*)::int from fila_avisos where entregue_em is null and tipo <> 'senha'")).toBe(0);
    expect(await bloqueada()).toBe(false);
  });

  it("o sistema voltou de uma cópia, e ninguém aparece: o vigia descobre sozinho a senha nova e quem foi retirado, antes de a reserva precisar", async () => {
    const [p, q] = [await pessoa("ana_teste"), await pessoa("bia_teste")];
    const copia = (await S.a.db.query<{ h: string; v: number }>("select u.encrypted_password h, s.versao v from auth.users u join hub_senha s on s.user_id = u.id where u.id = $1", [p.conta])).rows[0]!;
    const nova = bcrypt.hashSync("outra-senha-22", 4);
    await H.db.query("select public.gravar_senha($1, $2, true, null)", [p.id, nova]);
    await H.db.query("select public.enfileirar_senha($1)", [p.id]);
    await H.db.query("delete from acessos where pessoa_id = $1", [q.id]);
    await volta("hub");
    const naConta = (h: string) => um<boolean>(S.a.db, "select encrypted_password = $2 from auth.users where id = $1", [p.conta, h]);
    expect(await naConta(nova)).toBe(true);
    // A cópia, de duas horas atrás: a senha de antes, a retirada desfeita, e nenhum aviso devido no Hub.
    await S.a.db.exec(`begin; select set_config('hub.trocando_senha','1',true); update auth.users set encrypted_password = '${copia.h}' where id = '${p.conta}'; commit;
      update hub_senha set versao = ${copia.v}, esperada = ${copia.v} where user_id = '${p.conta}'; update hub_estado set ativo = true, conferido_em = now() - interval '2 hours'`);
    await H.db.exec("update fila_avisos set entregue_em = entregue_em - interval '2 minutes'");
    expect(await antigo(q)).toBe(false); // a reserva está desligada; é ela que a cópia abriria
    for (let i = 0; i < 2; i++) {
      await tempo(30);
      await volta("a", "hub");
    }
    expect(await naConta(nova)).toBe(true);
    expect(await um(S.a.db, "select ativo from hub_estado where user_id = $1", [q.conta])).toBe(false);
    expect(await um(S.a.db, "select banned_until > now() from auth.users where id = $1", [q.conta])).toBe(true);
  });

  it("o Hub também voltou de uma cópia: a resposta mais velha não confirma ninguém, e a pessoa dá a vez às outras", async () => {
    const p = await pessoa("ana_teste");
    await S.a.db.exec("update hub_estado set versao = versao + 1000, conferido_em = now() - interval '2 hours'"); // o sistema conhece uma ligação mais nova
    const fila = () => um<number>(S.a.db, "select count(*)::int from public.pessoas_a_conferir()");
    expect(await fila()).toBe(1);
    // Um erro passageiro não tira ninguém da fila: a próxima volta pergunta de novo.
    S.a.tropeco = (c) => (c.includes("gravar_estado_do_hub") ? new Response("{}", { status: 500 }) : null);
    await volta("a");
    S.a.tropeco = null;
    expect(await fila()).toBe(1);
    await tempo(30);
    await volta("a");
    expect(await fila()).toBe(0);
    expect(await um(S.a.db, "select conferido_em < now() - interval '1 hour' from hub_estado where user_id = $1", [p.conta])).toBe(true); // a trava segue fechada
  });

  // ------------------------------------------------------------------- a reserva, com a memória no banco

  it("o Hub cai: a reserva liga sozinha, o time é avisado uma vez, e ela desliga sozinha na volta", async () => {
    const p = await pessoa("ana_teste");
    H.noAr = false;
    const em = await ateAvisar(/O Hub não responde ao sistema A.*A reserva está ligada/, ["a"]);
    expect(em).toBeLessThanOrEqual(120); // no pior caso, 150: até 30 s para a primeira falha, e a que cai logo antes dos 90
    expect(await reserva()).toBe(true);
    expect(await antigo(p)).toBe(true);
    for (let i = 0; i < 6; i++) {
      await tempo(30);
      await volta("a");
    }
    expect(await novos()).toEqual([]); // não repete
    H.noAr = true;
    await volta("a");
    expect(await reserva()).toBe(false);
    expect(await antigo(p)).toBe(false);
    expect(await ateAvisar(/VOLTOU AO NORMAL. O aviso era: O Hub não responde ao sistema A/, ["hub", "a", "b"])).toBeLessThanOrEqual(90);
  });

  it("na volta do Hub, quem foi retirado durante a queda é acertado ANTES de a reserva desligar; se ele some no meio, ela fica", async () => {
    const p = await pessoa("ana_teste");
    const q = await pessoa("bia_teste");
    H.noAr = false;
    await ateAvisar(/A reserva está ligada/, ["a"]);
    await H.db.query("delete from acessos where pessoa_id = $1", [q.id]);
    H.noAr = true;
    let consultas = 0;
    H.tropeco = (c) => (c.includes("estado_da_pessoa") && ++consultas > 1 ? new Response("{}", { status: 503 }) : null);
    await volta("a"); // acertou uma pessoa, e o Hub sumiu
    expect(await reserva()).toBe(true);
    H.tropeco = null;
    let reservaNaHora: boolean | null = null;
    S.a.tropeco = async (c) => {
      if (c.includes("queda_acabou")) reservaNaHora = (await um<boolean>(S.a.db, "select ativo from hub_estado where user_id = $1", [q.conta])) === false;
      return null;
    };
    await volta("a");
    expect(reservaNaHora).toBe(true); // ela já estava retirada quando a reserva foi desligada
    expect(await reserva()).toBe(false);
    expect(await antigo(p)).toBe(false);
  });

  it("o Hub tropeça de vez em quando, e a leitura falha sempre que ele volta: tropeços separados nunca viram queda", async () => {
    S.a.tropeco = (c) => (c.includes("queda_proximas") ? new Response("{}", { status: 500 }) : null);
    for (let i = 0; i < 8; i++) {
      H.noAr = i % 2 === 1;
      await tempo(30);
      await volta("a");
    }
    expect(await reserva()).toBe(false);
    expect((await novos()).filter((t) => /O Hub não responde/.test(t))).toEqual([]);
  });

  describe("o Hub responde, mas RECUSA: não é queda", () => {
    const casos: [string, () => Promise<unknown> | void, () => Promise<unknown> | void, RegExp][] = [
      ["a chave do sistema mudou", () => H.db.query("update sistemas set chave_hash = 'outra' where id = 'a'"), () => H.db.query("update sistemas set chave_hash = $1 where id = 'a'", [hashDaChave("chave-a")]), /a chave deste sistema no Hub não confere/],
      ["o sistema foi desativado", () => H.db.exec("update sistemas set ativo = false where id = 'a'"), () => H.db.exec("update sistemas set ativo = true where id = 'a'"), /este sistema está desativado no Hub/],
      ["falta a migração do vigia no Hub", () => void (H.tropeco = (c) => (c.includes("sinal_do_vigia") ? new Response(JSON.stringify({ code: "PGRST202", message: "Could not find the function" }), { status: 404 }) : null)), () => void (H.tropeco = null), /falta uma migração lá/],
      ["a chave pública não vale", () => void (H.tropeco = () => new Response(JSON.stringify({ message: "Invalid API key" }), { status: 401 })), () => void (H.tropeco = null), /a chave pública do Hub guardada neste sistema não vale/],
    ];
    for (const [nome, quebrar, consertar, causa] of casos) {
      it(`${nome}: o time ouve a causa em 30 segundos, a reserva NÃO liga sozinha, e o time pode ligá-la`, async () => {
        await quebrar();
        try {
          expect(await ateAvisar(causa, ["a", "b"])).toBe(30);
          for (let i = 0; i < 10; i++) {
            await tempo(30);
            await volta("a", "b");
          }
          expect(await reserva()).toBe(false);
          const depois = (await novos()).filter((t) => t.includes("sistema A"));
          expect(depois.join()).not.toMatch(/O Hub não responde ao sistema A|Isto não é queda/); // nem a frase errada, nem repetida
          await S.a.db.exec("update hub_reserva set ligado = true, motivo = 'manual', expira_em = now() + interval '1 hour'");
          await volta("a");
          expect(await reserva()).toBe(true);
        } finally {
          await consertar();
        }
        expect(await ateAvisar(/VOLTOU AO NORMAL. O aviso era: O Hub está no ar, mas recusa o sistema A/, ["a", "b", "hub"])).toBeLessThanOrEqual(90);
      });
    }
    const naoSaoDele: [string, (volta: number) => Response][] = [
      ["402, projeto restrito por cota ou conta atrasada", () => new Response(JSON.stringify({ message: "overdue_payment" }), { status: 402 })],
      ["403 em HTML, de uma proteção no caminho", () => new Response("<html>403 Forbidden</html>", { status: 403 })],
      ["404 sem o código da API de dados", () => new Response(JSON.stringify({ message: "no Route matched" }), { status: 404 })],
      ["503 e 403 alternados", (v) => (v % 2 ? new Response("<html>403</html>", { status: 403 }) : new Response("{}", { status: 503 }))],
    ];
    for (const [nome, resposta] of naoSaoDele) {
      it(`mas ${nome} é queda: a reserva liga, quem entra pelo Hub continua entrando, e ela desliga na volta`, async () => {
        const p = await pessoa("ana_teste");
        let v = 0;
        H.tropeco = (c) => (c.includes("sinal_do_vigia") ? resposta(v++) : resposta(1));
        expect(await ateAvisar(/O Hub não responde ao sistema A \(no lugar da resposta veio um erro 4?5?0[234]\)\. A reserva está ligada/, ["a"])).toBeLessThanOrEqual(150);
        expect(await reserva()).toBe(true);
        expect(await antigo(p)).toBe(true);
        expect(await um(S.a.db, "select count(*)::int from hub_vigia_problema where chave = 'hub_recusa'")).toBe(0);
        H.tropeco = null;
        await volta("a");
        expect(await reserva()).toBe(false);
      });
    }
    it("ele caiu, a reserva ligou, e ele volta recusando: a reserva fica, e só desliga quando ele atender", async () => {
      const p = await pessoa("ana_teste");
      H.noAr = false;
      await ateAvisar(/A reserva está ligada/, ["a"]);
      await H.db.exec("update sistemas set chave_hash = 'outra' where id = 'a'");
      H.noAr = true;
      try {
        expect(await ateAvisar(/recusa o sistema A.*Ela está ligada/, ["a"])).toBe(30);
        expect(await reserva()).toBe(true);
        expect(await antigo(p)).toBe(true); // ninguém fica trancado por causa disso
      } finally {
        await H.db.query("update sistemas set chave_hash = $1 where id = 'a'", [hashDaChave("chave-a")]);
      }
      await volta("a");
      expect(await reserva()).toBe(false);
    });
    it("um tropeço do banco do próprio sistema não conta como queda do Hub", async () => {
      S.a.tropeco = (c) => (c.includes("vigia_idade_s") ? new Response("{}", { status: 500 }) : null);
      for (let i = 0; i < 5; i++) {
        await tempo(30);
        await volta("a", "b", "hub");
      }
      expect(await um(S.a.db, "select falhas from hub_queda")).toBe(0);
      expect(await reserva()).toBe(false);
    });
  });

  it("o Hub volta depois de uma hora: o sistema não acusa o vigia dele antes da primeira volta; se ele não vier mesmo, acusa", async () => {
    H.noAr = false;
    for (let i = 0; i < 6; i++) {
      await tempo(30);
      await volta("a", "b");
    }
    await tempo(3600);
    await volta("a", "b");
    H.noAr = true;
    await novos();
    await volta("a", "b"); // o sistema chega antes da tarefa do Hub
    await tempo(30);
    await volta("a", "b", "hub");
    for (let i = 0; i < 6; i++) {
      await tempo(30);
      await volta("a", "b", "hub");
    }
    expect((await novos()).join()).not.toMatch(/PROBLEMA[^\n]*O vigia do Hub/);
    // O Hub cai e volta, e o vigia dele não: aí é verdade.
    H.noAr = false;
    await tempo(30);
    await volta("a", "b");
    H.noAr = true;
    expect(await ateAvisar(/PROBLEMA: O vigia do Hub/, ["a", "b"])).toBeLessThanOrEqual(180);
  });

  it("a senha guardada para uma virada some na volta seguinte ao fim dos 15 minutos", async () => {
    const c = await um<string>(S.a.db, "insert into auth.users (email) values ('x@exemplo.test') returning id");
    await S.a.db.query("insert into hub_virada (user_id, hub_sub, senha_hash, confirmada_em) values ($1, gen_random_uuid(), 'x', now() - interval '14 minutes')", [c]);
    const guardadas = () => um<number>(S.a.db, "select count(*)::int from hub_virada");
    await volta("a");
    expect(await guardadas()).toBe(1);
    await S.a.db.exec("update hub_virada set confirmada_em = confirmada_em - interval '1 minute'");
    await volta("a");
    expect(await guardadas()).toBe(0);
  });

  it("a reserva vence com o Hub ainda fora: o time ouve que ninguém entra, e só ele a liga de novo", async () => {
    H.noAr = false;
    await ateAvisar(/A reserva está ligada/, ["a"]);
    await S.a.db.exec("update hub_reserva set expira_em = now() - interval '1 second'");
    expect(await ateAvisar(/a reserva do sistema A não está ligada/, ["a"])).toBe(30);
    expect(await reserva()).toBe(false);
  });

  // ---------------------------------------------------------------------------- cada caso de "vigia parado"

  describe("o vigia do SISTEMA para, com o Hub no ar", () => {
    it("o Hub avisa o time em até 3 minutos, uma vez, e avisa quando ele volta", async () => {
      expect(await ateAvisar(/O vigia do sistema A está há mais de 2 minutos/, ["hub", "b"])).toBeLessThanOrEqual(180);
      for (let i = 0; i < 6; i++) {
        await tempo(30);
        await volta("hub", "b");
      }
      expect(await novos()).toEqual([]);
      expect(await ateAvisar(/VOLTOU AO NORMAL. O aviso era: O vigia do sistema A/, ["a", "hub", "b"])).toBeLessThanOrEqual(120);
      expect(mensagens(await todos(), /VOLTOU AO NORMAL. O aviso era: O vigia do sistema B/)).toBe(0);
    });
    // Os três param juntos, como no 6.vigia.agenda da prova. O Hub conhece o sinal do B com uma volta de atraso, e por isso o
    // limite de 2 minutos cai no meio: o segundo da parada decide se ele acusa o B.
    for (const [parados, acusa] of [[85, false], [95, true]] as const) {
      it(`os três param por ${parados} segundos: o Hub ${acusa ? "acusa o B, e o aviso de volta só sai minutos depois; o caso da prova espera por ele" : "não acusa ninguém"}`, async () => {
        const quais = async () => (await H.db.query<{ sistema: string }>(SQL_VIGIAS_ACUSADOS)).rows.map((l) => l.sistema);
        const acusados = async () => (await quais()).length;
        await tempo(30);
        await volta("a", "b", "hub");
        await tempo(parados);
        await volta("hub", "a", "b"); // o Hub mede antes de ouvir os sistemas
        expect(mensagens(await novos(), /PROBLEMA: O vigia do sistema B/)).toBe(acusa ? 1 : 0);
        expect(await quais()).toEqual(acusa ? ["a", "b"] : []);
        let esperou = 0;
        while ((await acusados()) > 0 && esperou < 240) {
          await tempo(30);
          await volta("hub", "a", "b");
          esperou += 30;
        }
        expect(await acusados()).toBe(0);
        expect(esperou > 75).toBe(acusa); // na prova, o caso começava uns 75 segundos depois da primeira volta: o aviso caía dentro dele
        expect(mensagens(await novos(), /VOLTOU AO NORMAL[^\n]*O vigia do sistema B/)).toBe(acusa ? 1 : 0);
        // Daqui em diante, só o A para: do B, nem uma palavra.
        const antes = (await todos()).length;
        expect(await ateAvisar(/PROBLEMA: O vigia do sistema A/, ["hub", "b"])).toBeLessThanOrEqual(180);
        expect(await ateAvisar(/VOLTOU AO NORMAL[^\n]*O vigia do sistema A/, ["a", "hub", "b"])).toBeLessThanOrEqual(150);
        expect(mensagens((await todos()).slice(antes), /O vigia do sistema B/)).toBe(0);
      });
    }
    it("um vigia que começa e quebra no meio conta como parado: a tarefa bater não basta", async () => {
      S.a.tropeco = (c) => (c.includes("vigia_terminar") ? new Response("{}", { status: 500 }) : null);
      expect(await ateAvisar(/O vigia do sistema A está há mais de 2 minutos/, ["a", "hub", "b"])).toBeLessThanOrEqual(180);
    });
    it("quem está navegando continua, porque cada página pergunta ao Hub", async () => {
      const p = await pessoa("ana_teste");
      const nav = await entrarPeloHub(p);
      for (let i = 0; i < 5; i++) {
        await envelhecer(p, 61);
        expect(await le(nav)).toBe(true);
      }
    });
    it("a retirada continua valendo, mesmo com o aviso perdido: até 60 s na página e 4 minutos na leitura direta", async () => {
      const p = await pessoa("ana_teste");
      const nav = await entrarPeloHub(p);
      await H.db.query("delete from acessos where pessoa_id = $1", [p.id]);
      await H.db.exec("delete from fila_avisos where entregue_em is null");
      await envelhecer(p, 239);
      expect(await leDireto(nav)).toBe(true); // controle: ainda dentro da janela
      await envelhecer(p, 2);
      expect(await leDireto(nav)).toBe(false);
      await S.a.db.query("update hub_estado set conferido_em = now() - interval '61 seconds' where user_id = $1", [p.conta]);
      expect(await le(nav)).toBe(false);
    });
    it("se as proteções caírem e voltarem, a entrada pelo Hub fica fechada até ele rodar de novo", async () => {
      const p = await pessoa("ana_teste");
      const db = S.a.db;
      await db.exec("alter table auth.identities disable trigger hub_vigiar_identidades");
      await db.exec("alter table auth.identities enable trigger hub_vigiar_identidades");
      const situacao = () => um<string>(db, "select public.situacao_das_protecoes()");
      const tentar = async () => {
        const nav = new Navegador();
        const v = await nav.ir(`${web.a}/entrar`, { pararEm: () => true });
        const codigo = await S.a.voltaDoHub(p.id, p.conta, new URL(v.destino!).searchParams.get("code_challenge")!);
        return (await nav.ir(`${web.a}/auth/retorno?code=${codigo}`)).status;
      };
      expect(await situacao()).toBe("mudou");
      expect(await tentar()).toBe(403);
      // A entrada recusada dispara a faxina, que também registra a volta. Aqui se desfaz isso, para ver só o vigia.
      await db.exec("update hub_protecao set assinatura = 'velha'");
      expect(await situacao()).toBe("mudou"); // o tempo sozinho não reabre
      await volta("a");
      expect(await situacao()).toBe("voltou_ha_pouco");
      await db.exec(SQL_ADIANTA_A_VOLTA);
      expect(await tentar()).toBe(200);
    });
  });

  describe("o vigia do SISTEMA para e o Hub também cai", () => {
    it("a reserva não liga sozinha: ninguém entra, quem está dentro para de ler em 4 minutos, até o time ligá-la", async () => {
      const p = await pessoa("ana_teste");
      const nav = await entrarPeloHub(p);
      H.noAr = false;
      await tempo(600);
      expect(await reserva()).toBe(false);
      expect(await antigo(p)).toBe(false);
      await envelhecer(p, 200);
      expect(await le(nav)).toBe(true);
      await envelhecer(p, 41);
      expect(await le(nav)).toBe(false);
      await S.a.db.exec("update hub_reserva set ligado = true, motivo = 'manual', expira_em = now() + interval '12 hours'");
      expect(await le(nav)).toBe(true);
      expect(await antigo(p)).toBe(true);
      // Quem avisa é o de fora: os dois de dentro estão calados.
      await olhar();
      expect((await novos()).join()).toMatch(/O banco do Hub não responde[\s\S]*O vigia do sistema A está há \d+ minutos/);
    });
    it("a reserva que já estava ligada continua depois de o Hub voltar, até vencer; ou até o vigia voltar, que a desliga", async () => {
      const p = await pessoa("ana_teste");
      H.noAr = false;
      await ateAvisar(/A reserva está ligada/, ["a"]);
      H.noAr = true; // e o vigia do sistema parou
      await tempo(3600);
      expect(await reserva()).toBe(true);
      expect(await antigo(p)).toBe(true);
      await S.a.db.exec("update hub_reserva set expira_em = now() - interval '1 second'");
      expect(await antigo(p)).toBe(false);
      await S.a.db.exec("update hub_reserva set expira_em = now() + interval '1 hour'");
      await volta("a"); // outra execução, sem memória nenhuma: o que ela sabe está no banco
      expect(await reserva()).toBe(false);
    });
  });

  describe("o vigia do HUB para", () => {
    it("cada sistema avisa o time em até 3 minutos, uma vez, e avisa quando ele volta", async () => {
      const em = await ateAvisar(/O vigia do Hub está há .* sem dar sinal ao sistema A/, ["a", "b"]);
      expect(em).toBeLessThanOrEqual(180);
      for (let i = 0; i < 6; i++) {
        await tempo(30);
        await volta("a", "b");
      }
      expect(mensagens(await todos(), /PROBLEMA: O vigia do Hub.*ao sistema A/)).toBeGreaterThan(0);
      expect(mensagens(await novos(), /ao sistema A/)).toBe(0);
      expect(await ateAvisar(/VOLTOU AO NORMAL. O aviso era: O vigia do Hub/, ["hub", "a", "b"])).toBeLessThanOrEqual(120);
    });
    it("aviso cuja primeira entrega falhou não é reenviado: acesso novo não chega até ele voltar; a retirada, a consulta cobre", async () => {
      const p = await pessoa("ana_teste");
      const nav = await entrarPeloHub(p);
      await H.db.query("delete from acessos where pessoa_id = $1", [p.id]); // o aviso de retirada fica na fila
      await envelhecer(p, 61);
      expect(await le(nav)).toBe(false);
      const nova = await um<string>(H.db, "insert into auth.users (email) values ('nova_teste@contas.interno.test') returning id");
      await H.db.query("insert into pessoas (id, nick) values ($1, 'nova_teste')", [nova]);
      await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, estado, confirmado_por) values ($1, 'a', 'a_criar', $1)", [nova]);
      await conceder(nova);
      for (let i = 0; i < 8; i++) {
        await tempo(30);
        await volta("a", "b");
      }
      const existe = () => um<number>(S.a.db, "select count(*)::int from auth.users where email like 'nova_teste@%'");
      expect(await existe()).toBe(0);
      await volta("hub");
      expect(await existe()).toBe(1);
      await volta("hub"); // a conta criada confirmou a ligação, e isso gera mais um aviso
      expect(await um(H.db, "select count(*)::int from fila_avisos where entregue_em is null")).toBe(0);
    });
    it("senha que não chegou de primeira também é o vigia do Hub que reenvia", async () => {
      const p = await pessoa("ana_teste");
      cfgHub.webDoSistema.a = "http://127.0.0.1:1";
      const nova = bcrypt.hashSync("outra-senha-22", 4);
      await H.db.query("select public.gravar_senha($1, $2, true, null)", [p.id, nova]);
      await H.db.query("select public.enfileirar_senha($1)", [p.id]);
      await volta("hub");
      expect(await um(S.a.db, "select encrypted_password = $2 from auth.users where id = $1", [p.conta, nova])).toBe(false);
      cfgHub.webDoSistema.a = web.a;
      await H.db.exec("update fila_avisos set proxima_em = now() - interval '1 second' where entregue_em is null");
      await volta("hub");
      expect(await um(S.a.db, "select encrypted_password = $2 from auth.users where id = $1", [p.conta, nova])).toBe(true);
    });
  });

  describe("os dois de dentro param juntos, e o de FORA", () => {
    it("avisa em até 3 minutos, uma vez, e avisa quando voltam", async () => {
      expect((await olhar()).dia).toBe("mandou");
      await novos();
      let em = 0;
      let n = ""; // junta tudo: os três podem vencer em chamadas diferentes
      for (let t = 60; t <= 300 && !em; t += 60) {
        await tempo(60);
        await olhar();
        n += (await novos()).join();
        if (/O vigia do Hub está há/.test(n) && /O vigia do sistema A está há/.test(n)) em = t;
      }
      expect(em).toBeGreaterThan(0);
      expect(em).toBeLessThanOrEqual(180);
      lembranca = novaLembranca(); // outra instância da Vercel, sem memória
      for (let i = 0; i < 4; i++) {
        await tempo(60);
        await olhar();
      }
      expect(await novos()).toEqual([]);
      await volta("a", "b", "hub");
      await olhar();
      await tempo(61);
      await volta("a", "b", "hub");
      await olhar();
      const naVolta = await novos();
      // Quem acorda primeiro depois de uma parada geral não acusa os outros, que ainda estão acordando.
      expect(naVolta.join()).not.toContain("PROBLEMA");
      expect(naVolta.join()).toMatch(/VOLTOU AO NORMAL. O aviso era: O vigia do Hub[\s\S]*VOLTOU AO NORMAL. O aviso era: O vigia do sistema A/);
      await olhar();
      expect(await novos()).toEqual([]);
    });
    /**
     * Os três param (cada um deu o último sinal há `atraso` segundos quando a conta começa) e a Vercel chama em `fase` e 119 s
     * depois. Devolve quantos segundos cada um ficou sem sinal até o time ouvir o nome dele, e se saíram numa mensagem só.
     */
    async function paramEm(fase: number, atrasos: [hub: number, a: number, b: number]) {
      const nomes = ["do Hub", "do sistema A", "do sistema B"];
      for (const [k, p] of [H, S.a, S.b].entries()) await p.db.query("delete from hub_vigia_problema").then(() => p.db.exec(`update hub_vigia set fora_em = null, ultimo_sinal = now() - interval '${atrasos[k]} seconds'`));
      lembranca = novaLembranca();
      await novos();
      let agora = 0;
      const ate: (number | null)[] = [null, null, null];
      const vezes = [0, 0, 0];
      let juntos = false;
      const ouvir = async () => {
        for (const t of await novos()) {
          const citados = nomes.map((n) => t.includes(`PROBLEMA: O vigia ${n} está há`));
          juntos ||= citados.every(Boolean);
          citados.forEach((c, k) => {
            if (!c) return;
            vezes[k]!++;
            ate[k] ??= agora + atrasos[k]!;
          });
        }
      };
      const andar = async (s: number) => {
        await ouvir(); // o que saiu antes de o tempo andar
        agora += s;
        await tempo(s);
      };
      for (const chamada of [fase, fase + 119]) {
        if (chamada > agora) await andar(chamada - agora);
        await olhar(andar);
        await ouvir();
      }
      return { ate, vezes, juntos };
    }
    it("a Vercel chama em qualquer ponto do minuto: mesmo com quase 120 s entre duas chamadas, o time ouve de CADA vigia em até 3 minutos do último sinal dele, uma vez", async () => {
      for (const fase of [0, 1, 39, 40, 41, 60, 90, 119]) {
        const { ate, vezes } = await paramEm(fase, [0, 0, 0]);
        for (const s of ate) {
          expect(s, `fase ${fase}: ${JSON.stringify(ate)}`).not.toBeNull();
          expect(s!, `fase ${fase}`).toBeLessThanOrEqual(180);
        }
        expect(vezes, `fase ${fase}`).toEqual([1, 1, 1]);
      }
    });
    it("os vigias não param no mesmo instante: com um já vencido e outro na dúvida, os avisos saem separados, e nenhum se perde nem passa dos 3 minutos", async () => {
      let separados = 0;
      // Na segunda chamada (fase + 119) as idades caem dos dois lados dos 120: décimos de segundo, e depois até uma volta inteira.
      for (const [fase, atrasos] of [
        [1, [0.6, -0.6, 0]], [1, [-0.6, 0.6, -0.6]], [1, [-0.6, -0.6, 0.6]], [0, [5, 0, 1.5]], [1, [0, 15, 29]], [20, [29, 0, 15]], [39, [0, 0.6, 1.6]], [40, [0.6, -0.6, 25]], [90, [29, 0, 15]], [110, [9.4, 10.6, 0]],
      ] as [number, [number, number, number]][]) {
        const { ate, vezes, juntos } = await paramEm(fase, atrasos);
        const caso = `fase ${fase}, atrasos ${atrasos.join(" ")}: ${JSON.stringify(ate)}`;
        for (const s of ate) {
          expect(s, caso).not.toBeNull();
          expect(s!, caso).toBeLessThanOrEqual(180);
          expect(s!, caso).toBeGreaterThan(115); // e ninguém é acusado antes da hora (folga para uma pausa da máquina)
        }
        expect(vezes, caso).toEqual([1, 1, 1]);
        if (!juntos) separados++;
      }
      expect(separados).toBeGreaterThanOrEqual(5); // controle: a situação foi mesmo criada
    });
    it("com os vigias trabalhando de 30 em 30 segundos, e até pulando uma volta, chamadas desiguais não geram alarme", async () => {
      await novos();
      let agora = 0;
      const andar = async (s: number) => {
        for (const fim = agora + s; agora < fim; ) {
          const passo = Math.min(fim - agora, 30 - (agora % 30));
          agora += passo;
          await tempo(passo);
          if (agora % 30 === 0 && agora % 150 !== 0) await volta("a", "b", "hub"); // uma em cada cinco voltas se perde
        }
      };
      for (const intervalo of [1, 119, 61, 5, 119, 119, 29]) {
        await andar(intervalo);
        await olhar(andar);
      }
      expect((await novos()).filter((t) => t.includes("PROBLEMA"))).toEqual([]);
    });
    it("a dúvida sobre um não atrasa o aviso sobre outro", async () => {
      await olhar();
      await novos();
      await S.a.db.exec("update hub_vigia set ultimo_sinal = now() - interval '130 seconds'");
      await S.b.db.exec("update hub_vigia set ultimo_sinal = now() - interval '60 seconds'");
      let naPrimeiraEspera: string[] | null = null;
      await olhar(async () => void (naPrimeiraEspera ??= await novos()));
      expect(naPrimeiraEspera!.join()).toContain("O vigia do sistema A está há");
    });
    it("execuções ao mesmo tempo, inclusive a que ficou olhando e a seguinte: sai uma mensagem, e nem uma a menos", async () => {
      await olhar();
      await novos();
      await tempo(180);
      await Promise.all([olhar(), olhar(), olhar()]);
      expect(mensagens(await novos(), /O vigia do Hub está há/)).toBe(1);
      for (const p of [H, S.a, S.b]) await p.db.exec("delete from hub_vigia_problema; update hub_vigia set ultimo_sinal = now() - interval '110 seconds'");
      await Promise.all([olhar(tempo), olhar(tempo)]);
      expect(mensagens(await novos(), /O vigia do Hub está há/)).toBe(1);
    });
    it("nenhum banco responde: avisa uma vez neste processo, e conta quando voltam", async () => {
      for (const p of [H, S.a, S.b]) p.noAr = false;
      const r = await olhar();
      expect(r).toMatchObject({ mandados: 3, dia: "sem_banco" });
      expect((await olhar()).mandados).toBe(0);
      expect((await novos()).length).toBe(1);
      for (const p of [H, S.a, S.b]) p.noAr = true;
      await olhar();
      expect(mensagens(await novos(), /VOLTOU AO NORMAL. O aviso era: O banco do Hub/)).toBe(1);
    });
    it("o lembrete de 24 horas sai, mesmo que nessa hora um banco tenha acabado de voltar sem saber de nada", async () => {
      await tempo(180);
      await volta("b", "hub");
      await olhar();
      expect((await novos()).join()).toContain("PROBLEMA: O vigia do sistema A");
      for (let i = 0; i < 23; i++) {
        await tempo(3600);
        await volta("b", "hub");
        await olhar();
      }
      expect((await novos()).filter((t) => t.includes("sistema A está há"))).toEqual([]);
      await tempo(3600);
      await volta("b", "hub");
      await H.db.exec("delete from hub_vigia_problema; update hub_vigia set fora_em = null"); // o Hub, restaurado, não lembra de nada
      await olhar();
      const t = (await novos()).filter((x) => x.startsWith("[vigia de fora]")).join();
      expect(t).toContain("CONTINUA: O vigia do sistema A");
      expect(t).not.toContain("PROBLEMA: O vigia do sistema A");
      await tempo(60);
      await volta("b", "hub");
      await olhar();
      expect((await novos()).filter((x) => x.startsWith("[vigia de fora]")).join()).not.toContain("O vigia do sistema A"); // e uma vez só
    });
    it("problema que acaba e reaparece enquanto um banco está fora: é avisado de novo, e continua devido se a mensagem não sair", async () => {
      /** Só o que o vigia de FORA disse: o do Hub também fala do sistema A. */
      const deFora = async () => (await novos()).filter((x) => x.startsWith("[vigia de fora]")).join();
      const andar = async (s: number, vivos: ("hub" | Sistema)[]) => {
        await tempo(s);
        await volta(...vivos);
        await olhar();
      };
      await olhar();
      await andar(180, ["b", "hub"]); // o A parou: todos ouvem, e os três bancos lembram
      expect(await deFora()).toContain("PROBLEMA: O vigia do sistema A");
      S.b.noAr = false; // o B cai lembrando disso
      await andar(60, ["a", "hub"]);
      await andar(61, ["a", "hub"]);
      expect(await deFora()).toContain("VOLTOU AO NORMAL. O aviso era: O vigia do sistema A");
      await tempo(150); // o A para de novo, e o B volta
      S.b.noAr = true;
      await volta("b", "hub");
      const certo = destino;
      destino = { tipo: "json", url: `${canal}/nao-existe` };
      await olhar(); // e nessa hora o canal não aceita
      destino = certo;
      await novos();
      await tempo(60);
      await volta("b", "hub");
      await olhar();
      expect(await deFora()).toContain("PROBLEMA: O vigia do sistema A");
      await tempo(60);
      await volta("b", "hub");
      await olhar();
      expect(await deFora()).not.toContain("O vigia do sistema A");
    });
    it("enquanto espera por um, o que acontece com os outros também é visto: ninguém é dado por parado com uma leitura velha", async () => {
      await olhar();
      await novos();
      // O A está na dúvida (100 s). O B acaba de vencer (125 s), mas volta logo depois da primeira olhada.
      await S.a.db.exec("update hub_vigia set ultimo_sinal = now() - interval '100 seconds'");
      await S.b.db.exec("update hub_vigia set ultimo_sinal = now() - interval '125 seconds'");
      const r = await olhar(async (s) => {
        await tempo(s);
        await volta("b", "hub");
      });
      expect(r.parados).toEqual(["sinal:do sistema A"]);
      // E o contrário: quem estava bem e cai durante a espera aparece nesta mesma execução.
      for (const p of [H, S.a, S.b]) await p.db.exec("delete from hub_vigia_problema; update hub_vigia set ultimo_sinal = now()");
      await S.a.db.exec("update hub_vigia set ultimo_sinal = now() - interval '100 seconds'");
      const q = await olhar(async (s) => {
        await tempo(s);
        S.b.noAr = false;
      });
      expect(q.parados).toContain("banco:do sistema B");
    });
    it("um banco que volta sem saber do que já foi dito não faz o aviso se repetir", async () => {
      await olhar();
      await novos();
      H.noAr = false;
      await tempo(180);
      await volta("b");
      await olhar();
      expect((await novos()).join()).toMatch(/O banco do Hub não responde[\s\S]*O vigia do sistema A/);
      H.noAr = true;
      await tempo(61);
      await volta("b", "hub");
      await olhar();
      expect((await novos()).filter((t) => t.startsWith("[vigia de fora]")).join()).not.toContain("PROBLEMA");
    });
  });

  describe("o de FORA para", () => {
    it("ele manda um recado por dia, com ou sem problema: o dia sem recado é o alarme", async () => {
      expect((await olhar()).dia).toBe("mandou");
      expect((await novos()).join()).toContain("TUDO CERTO: os 3 vigias deram sinal");
      for (let i = 0; i < 3; i++) expect((await olhar()).dia).toBe("ja_feito");
      expect(await novos()).toEqual([]);
      const amanha = async () => {
        for (const p of [H, S.a, S.b]) await p.db.exec("update hub_vigia set dia_certo = dia_certo - 1");
      };
      await amanha();
      await tempo(300);
      await olhar();
      expect((await novos()).join()).toMatch(/RECADO DO DIA: o vigia de fora está funcionando, e há 3 problemas abertos/);
      // O canal não aceitou: o recado não conta como dado, e sai na próxima.
      await amanha();
      const certo = destino;
      destino = { tipo: "json", url: `${canal}/nao-existe` };
      expect((await olhar()).dia).toBe("nao_saiu");
      destino = certo;
      expect((await olhar()).dia).toBe("mandou");
    });
    it("se a chave dele for recusada, isso também é avisado", async () => {
      vigiados[1] = { ...vigiados[1]!, chave: "errada" };
      try {
        await olhar();
        expect((await novos()).join()).toContain("O banco do sistema A recusou a pergunta do vigia de fora");
      } finally {
        vigiados[1]!.chave = await um<string>(S.a.db, "select public.vigia_nova_chave()");
      }
    });
  });

  it("quem não virou não é afetado por nada disso: com tudo parado, entra e lê", async () => {
    const db = S.a.db;
    const c = await um<string>(db, "insert into auth.users (email, email_confirmed_at, encrypted_password) values ('fora@exemplo.test', now(), $1) returning id", [bcrypt.hashSync(SENHA, 4)]);
    await db.query("insert into registros (dono, texto) values ($1, 'registro de fora')", [c]);
    H.noAr = false;
    await tempo(3600);
    const v = await new Navegador().ir(`${web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "fora@exemplo.test", senha: SENHA } });
    expect(v.texto).toContain("registro de fora");
  });

  // -------------------------------------------------------------------------------------- os outros avisos

  it("a proteção do banco cai: avisado na volta seguinte; e quando volta", async () => {
    const db = S.a.db;
    await db.exec("alter table auth.identities disable trigger hub_vigiar_identidades");
    expect(await ateAvisar(/Uma proteção do banco do sistema A caiu/, ["a", "hub", "b"])).toBe(30);
    await db.exec("alter table auth.identities enable trigger hub_vigiar_identidades");
    await volta("a");
    await db.exec(SQL_ADIANTA_A_VOLTA);
    expect(await ateAvisar(/VOLTOU AO NORMAL. O aviso era: .*prote/, ["a", "hub", "b"])).toBeLessThanOrEqual(120);
  });

  it("senha parada, sistema à frente do Hub e troca por fora: o time ouve, sem nome, e-mail nem senha na mensagem", async () => {
    const p = await pessoa("ana_teste");
    await novos();
    cfgHub.webDoSistema.a = "http://127.0.0.1:1";
    await H.db.query("select public.gravar_senha($1, $2, true, null)", [p.id, bcrypt.hashSync("outra-senha-22", 4)]);
    await H.db.query("select public.enfileirar_senha($1)", [p.id]);
    await H.db.exec("update senhas set em = now() - interval '6 minutes'; update fila_avisos set criado_em = now() - interval '6 minutes' where tipo = 'senha'");
    await volta("hub");
    const parada = await novos();
    expect(parada.join()).toMatch(/A senha nova de 1 pessoa não chega ao sistema A/);
    // O Hub foi restaurado de uma cópia: diz valer uma mais velha que a que o sistema conhece.
    cfgHub.webDoSistema.a = web.a;
    await S.a.db.exec("update hub_senha set versao = 9e15, esperada = 9e15");
    await H.db.exec("delete from fila_avisos");
    await S.a.db.query("update hub_estado set conferido_em = now() - interval '61 seconds'");
    await H.db.query("select public.enfileirar_senha($1)", [p.id]);
    await volta("hub");
    const daQuemMandou = await novos();
    expect(daQuemMandou.join()).toMatch(/O sistema A tem, de uma pessoa, uma senha mais nova que a do Hub/);
    // E o sistema percebe sozinho, mesmo que o Hub não mande nada.
    await new Navegador().ir(`${web.a}/api/hub/aviso`, { metodo: "POST", json: { hub_sub: p.id }, cabecalhos: { authorization: "Bearer do-hub-a" } });
    await S.a.db.exec("update hub_senha set hub_atras_desde = hub_atras_desde - interval '3 minutes'");
    await volta("a");
    const doSistema = await novos();
    expect(doSistema.join()).toMatch(/O sistema A tem, de 1 pessoa, uma senha mais nova que a do Hub/);
    // Alguém tirou a guarda, trocou direto e a pôs de volta.
    await H.db.exec("alter table auth.users disable trigger guardar_senha; update auth.users set encrypted_password = 'x'; alter table auth.users enable trigger guardar_senha");
    await volta("hub");
    const porFora = await novos();
    expect(porFora.join()).toContain("foi mudada no Hub por fora da página");
    // O pedido inteiro, como chegou ao canal: as chaves dos itens também, e não só o texto.
    const inteiros = (await crus()).slice(-(parada.length + daQuemMandou.length + doSistema.length + porFora.length));
    expect(inteiros.join()).toContain('"chave":"sistema_a_frente:a"');
    expect(inteiros.join()).toContain('"chave":"trocada_por_fora"');
    for (const t of inteiros) {
      expect(t).not.toMatch(/\$2[aby]\$|@|ana_teste|sb_|do-hub|chave-/);
      expect(t).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
      expect(t).not.toContain(p.id);
      expect(t).not.toContain(SEGREDO);
    }
  });

  it("o canal fora do ar: o aviso espera, a volta termina do mesmo jeito, e ele sai quando o canal volta", async () => {
    const url = (destino as { url: string }).url;
    (destino as { url: string }).url = "http://127.0.0.1:1/avisos";
    H.noAr = false;
    try {
      for (let i = 0; i < 5; i++) {
        await tempo(30);
        expect((await acordar("a")).corpo).toMatchObject({ trabalhou: true, terminou: true });
      }
    } finally {
      (destino as { url: string }).url = url;
    }
    expect(await novos()).toEqual([]);
    await volta("a");
    expect((await novos()).join()).toContain("O Hub não responde ao sistema A");
  });
});
