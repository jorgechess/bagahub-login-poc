// A senha nova nos dois lugares e a segunda etapa do time, de ponta a ponta: o servidor do Hub, o do Sistema A e o do B,
// de verdade, cada um sobre o banco de verdade dele. Só o Auth é de mentira (servidores.ts). Cada teste anda pelas
// páginas, como a pessoa, e confere nos bancos o que vale em cada lugar.
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import bcrypt from "bcryptjs";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { criarHub } from "../../src/web/hub.ts";
import { criarSistema } from "../../src/web/sistema.ts";
import { criarApp } from "../../src/web/mini.ts";
import { MSG_S2_SENHA_VENCIDA, retornoDoSistema, urlApi, type Sistema } from "../../src/config.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { Auth } from "../../src/lib/supabase.ts";
import { Navegador, quemEsta, type OpcoesDeVisita, type Visita } from "../../src/prova/navegador.ts";
import { bancoComConvivencia, bancoDoHub } from "../sql/apoio.ts";
import { SupabaseLocal, abrir, chaveDaPagina, codigoDaChave, ponte } from "./servidores.ts";

type Obj = Record<string, unknown>;
const VELHA = "velha-senha-1";
const NOVA = "barco-verde-22";
const OUTRA = "outra-senha-333";

describe("a senha nova nos dois lugares", { timeout: 40_000 }, () => {
  const servidores: Server[] = [];
  const parar: (() => void)[] = [];
  let H: SupabaseLocal;
  const S = {} as Record<Sistema, SupabaseLocal>;
  const web = { hub: "", a: "", b: "" };
  const cfgHub = { api: "", web: "", anon: "sb_p", servico: "sb_s", hubParaSistema: { a: "do-hub-a", b: "do-hub-b" }, webDoSistema: { a: "", b: "" }, modoTeste: true, chaveDaSessao: randomBytes(32) };
  let registros: string[] = [];

  beforeAll(async () => {
    const [h, a, b] = await Promise.all([bancoDoHub(), bancoComConvivencia(), bancoComConvivencia()]);
    H = new SupabaseLocal(h);
    S.a = new SupabaseLocal(a);
    S.b = new SupabaseLocal(b);
    for (const p of [H, S.a, S.b]) {
      const s = ponte((u, i) => p.buscar(u, i));
      servidores.push(s);
      p.api = await abrir(s);
    }
    for (const s of ["a", "b"] as const) {
      const cliente = (await h.query<{ c: string }>("insert into sistemas (id, nome, client_id, chave_hash) values ($1, $3, gen_random_uuid(), $2) returning client_id c", [s, hashDaChave(`chave-${s}`), `Sistema ${s.toUpperCase()}`])).rows[0]!.c;
      S[s].hub = { auth: H, cliente, volta: retornoDoSistema(s) };
      const cfg = { sistema: s, api: S[s].api, web: "", anon: "sb_p", servico: "sb_s", hubApi: H.api, hubAnon: "sb_p", chaveSistema: `chave-${s}`, segredoDoHub: `do-hub-${s}`, modoTeste: true, vigiaS: 3600, chaveDaSessao: randomBytes(32) };
      const app = criarSistema(cfg);
      servidores.push(app.servidor);
      parar.push(app.parar);
      web[s] = cfg.web = cfgHub.webDoSistema[s] = await abrir(app.servidor);
    }
    cfgHub.api = H.api;
    const hub = criarHub(cfgHub);
    servidores.push(hub.servidor);
    parar.push(hub.parar);
    web.hub = cfgHub.web = H.web = await abrir(hub.servidor);
    vi.spyOn(console, "error").mockImplementation((...x: unknown[]) => void registros.push(x.join(" ")));
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    for (const p of parar) p();
    for (const s of servidores) s.close();
  });
  beforeEach(async () => {
    registros = [];
    cfgHub.webDoSistema.a = web.a;
    cfgHub.webDoSistema.b = web.b;
    for (const p of [H, S.a, S.b]) {
      p.tropeco = null;
      p.noAr = true;
    }
    await H.db.exec("delete from fila_avisos; delete from acessos; delete from contas_ligadas; delete from pessoas; delete from nicks_usados; delete from auth.oauth_consents; delete from auth.users; delete from auth.sessions");
    for (const s of ["a", "b"] as const) await S[s].db.exec("delete from auth.users; delete from auth.sessions; delete from hub_sessao; update hub_reserva set ligado = false; update hub_reserva set encerrada_em = null");
  });

  // ------------------------------------------------------------------------------------------------- apoio

  const um = async <T>(db: PGlite, sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  const ate = async (cond: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await cond()) return true;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    return false;
  };
  /** Segue os redirecionamentos. O endereço de volta cadastrado no Hub é o fixo da prova: aqui ele vira o da ponte. */
  async function ir(nav: Navegador, endereco: string, op: OpcoesDeVisita = {}): Promise<Visita> {
    const volta = (d: string) => (["a", "b"] as const).find((s) => d.startsWith(retornoDoSistema(s)));
    let v = await nav.ir(endereco, { ...op, pararEm: (d) => volta(d) !== undefined });
    while (v.destino) v = await nav.ir(v.destino.replace(urlApi(volta(v.destino)!), S[volta(v.destino)!].api), { pararEm: (d) => volta(d) !== undefined });
    return v;
  }
  interface Pessoa {
    id: string;
    nick: string;
    conta: Partial<Record<Sistema, string>>;
  }
  /** Alguém que já usava os sistemas com a senha VELHA. O Hub recebeu a mesma, embaralhada, e o time abriu o Hub para ela. */
  async function pessoa(nick: string, sistemas: Sistema[] = ["a"], liberar = true): Promise<Pessoa> {
    const hash = bcrypt.hashSync(VELHA, 4);
    const email = `${nick}@contas.interno.test`;
    const id = await um<string>(H.db, "insert into auth.users (email, encrypted_password) values ($1, $2) returning id", [email, hash]);
    await H.db.query("insert into pessoas (id, nick, trocar_senha) values ($1, $2, true)", [id, nick]);
    const p: Pessoa = { id, nick, conta: {} };
    for (const s of sistemas) {
      const c = (p.conta[s] = await um<string>(S[s].db, "insert into auth.users (email, email_confirmed_at, encrypted_password) values ($1, now(), $2) returning id", [email, hash]));
      await S[s].db.query("insert into perfis (id, nick) values ($1, $2)", [c, nick]);
      await S[s].db.query("insert into registros (dono, texto) values ($1, $2)", [c, `registro de ${nick}`]);
      await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, $2, $3, 'confirmada', $1)", [id, s, c]);
      await H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, $2, 'jogador', $1)", [id, s]);
      expect((await aviso(s, id)).status).toBe(200);
      if (liberar) expect(await um(S[s].db, "select public.liberar_para_o_hub($1)", [c])).toBe("liberado");
    }
    return p;
  }
  const aviso = (s: Sistema, id: string) => new Navegador().ir(`${web[s]}/api/hub/aviso`, { metodo: "POST", json: { hub_sub: id }, cabecalhos: { authorization: `Bearer do-hub-${s}` } });
  const mandarSenha = (s: Sistema, corpo: unknown, segredo = `do-hub-${s}`) => new Navegador().ir(`${web[s]}/api/hub/senha`, { metodo: "POST", json: corpo, cabecalhos: { authorization: `Bearer ${segredo}` } });
  const vigiar = (s: Sistema) => new Navegador().ir(`${web[s]}/__teste/vigiar`, { metodo: "POST", json: {}, cabecalhos: { "x-chave-local": `chave-${s}` } });
  const loginNoHub = (nav: Navegador, nick: string, senha: string, next = "/") => ir(nav, `${web.hub}/login`, { metodo: "POST", formulario: { nick, senha, next } });
  const nextDe = (v: Visita) => new URL(v.url).searchParams.get("next") ?? "/";
  const trocar = (nav: Navegador, senha: string, extra: Record<string, string> = {}) => ir(nav, `${web.hub}/trocar-senha`, { metodo: "POST", formulario: { senha, repetir: senha, next: "/", ...extra } });
  /** Do botão do sistema até onde a pessoa parar, com esta senha do Hub. */
  async function entrar(nav: Navegador, p: Pessoa, senha: string, s: Sistema = "a"): Promise<Visita> {
    const v = await ir(nav, `${web[s]}/entrar`);
    return v.url.startsWith(`${web.hub}/login`) ? loginNoHub(nav, p.nick, senha, nextDe(v)) : v;
  }
  const deSempre = (p: Pessoa, senha: string, s: Sistema = "a", nav = new Navegador()) => ir(nav, `${web[s]}/entrar-antigo`, { metodo: "POST", formulario: { identificador: p.nick, senha } });
  const leu = (v: Visita, p: Pessoa) => v.status === 200 && v.texto.includes(`registro de ${p.nick}`);
  const noHub = async (p: Pessoa) => um<string>(H.db, "select encrypted_password from auth.users where id = $1", [p.id]);
  const noSistema = async (p: Pessoa, s: Sistema = "a") => um<string>(S[s].db, "select encrypted_password from auth.users where id = $1", [p.conta[s]]);
  /** O que vale em cada lugar: qual das senhas confere. */
  const vale = async (p: Pessoa, s: Sistema = "a") => {
    const qual = (h: string) => [VELHA, NOVA, OUTRA].find((x) => bcrypt.compareSync(x, h));
    return { hub: qual(await noHub(p)), sistema: qual(await noSistema(p, s)) };
  };
  const situacao = (p: Pessoa, s: Sistema = "a") => um<string>(S[s].db, "select public.situacao_da_conta($1)", [p.conta[s]]);
  const diferentes = async () => (await H.db.query<Obj>("select nick, sistema_id, situacao from senhas_diferentes()")).rows;
  const reserva = (s: Sistema, ligado: boolean) => S[s].db.query("update hub_reserva set ligado = $1, expira_em = now() + interval '1 hour'", [ligado]);
  /** A virada inteira pelas páginas. Devolve o navegador, com sessão no Hub e no sistema. */
  async function virar(p: Pessoa, s: Sistema = "a"): Promise<Navegador> {
    const nav = new Navegador();
    const v = await entrar(nav, p, VELHA, s);
    expect(new URL(v.url).pathname).toBe("/trocar-senha");
    expect(leu(await trocar(nav, NOVA, { next: nextDe(v) }), p)).toBe(true);
    return nav;
  }
  /** O login de sempre com a senha velha funciona inteiro, e o Hub não mexeu na conta. */
  async function comoAntes(p: Pessoa) {
    expect(leu(await deSempre(p, VELHA), p)).toBe(true);
    expect((await vale(p)).sistema).toBe(VELHA);
    expect(await situacao(p)).toBe("liberado");
  }

  // ------------------------------------------------------------------------------------- o caminho do jogador

  it("o jogador entra com a senha atual, cria a nova, cai logado no sistema; as duas ficam iguais e a velha morre nos dois", async () => {
    const p = await pessoa("ana_teste", ["a", "b"]);
    const sempre = new Navegador();
    expect(leu(await deSempre(p, VELHA, "a", sempre), p)).toBe(true);

    const nav = new Navegador();
    const v = await entrar(nav, p, VELHA);
    expect(new URL(v.url).pathname).toBe("/trocar-senha");
    expect(v.texto).not.toContain('name="atual"'); // acabou de digitá-la
    // Não dá para pular: voltar ao sistema traz de novo para cá. (A ida que vale é a última: cada uma tem a sua prova.)
    const denovo = await ir(nav, `${web.a}/entrar`);
    expect(new URL(denovo.url).pathname).toBe("/trocar-senha");
    const next = nextDe(denovo);
    for (const [ruim, motivo] of [[VELHA, /diferente da anterior/], ["curta", /pelo menos 8/], ["x".repeat(73), /longa demais/]] as const) {
      const r = await trocar(nav, ruim, { next });
      expect(r.status).toBe(400);
      expect(r.texto).toMatch(motivo);
    }
    expect((await trocar(nav, NOVA, { next, repetir: OUTRA })).texto).toContain("não são iguais");
    expect(await vale(p)).toEqual({ hub: VELHA, sistema: VELHA });

    const fim = await trocar(nav, NOVA, { next });
    expect(leu(fim, p)).toBe(true);
    expect(fim.url).toBe(`${web.a}/`);
    expect(await noHub(p)).toBe(await noSistema(p)); // o mesmo embaralhado
    expect(await vale(p)).toEqual({ hub: NOVA, sistema: NOVA });
    expect((await sempre.ir(`${web.a}/api/dados`)).status).toBe(401); // a sessão do login de sempre acabou
    expect((await deSempre(p, VELHA)).status).toBe(401);
    expect((await loginNoHub(new Navegador(), p.nick, VELHA)).status).toBe(401);
    await reserva("a", true);
    expect((await deSempre(p, VELHA)).status).toBe(401);
    expect(leu(await deSempre(p, NOVA), p)).toBe(true);

    // O segundo sistema: sem senha nenhuma, e vira com a mesma.
    const envios = nav.enviosDeSenha;
    expect(leu(await ir(nav, `${web.b}/entrar`), p)).toBe(true);
    expect(nav.enviosDeSenha).toBe(envios);
    expect(await vale(p, "b")).toEqual({ hub: NOVA, sistema: NOVA });
    expect(await diferentes()).toEqual([]);
    // E a segunda entrada no primeiro, com o consentimento antigo, também não pede nada.
    expect(leu(await ir(nav, `${web.a}/entrar`), p)).toBe(true);
  });

  it("nem a senha nem o embaralhado aparecem em página, resposta ou registro, nem quando tudo falha", async () => {
    const p = await pessoa("ana_teste");
    const vistos: string[] = [];
    const nav = new Navegador();
    const v = await entrar(nav, p, VELHA);
    S.a.tropeco = (c) => (c.includes("receber_senha") ? new Response(JSON.stringify({ message: "falha" }), { status: 500 }) : null);
    vistos.push(v.texto, (await trocar(nav, NOVA, { next: nextDe(v) })).texto);
    S.a.tropeco = null;
    vistos.push((await ir(nav, `${web.a}/entrar`)).texto);
    vistos.push((await mandarSenha("a", { hub_sub: p.id, senha: NOVA, versao: 1 })).texto, (await mandarSenha("a", { hub_sub: p.id, senha: await noHub(p), versao: 1 })).texto);
    const cru = await fetch(`${web.a}/api/hub/senha`, { method: "POST", headers: { authorization: "Bearer do-hub-a" }, body: `{"senha":"${await noHub(p)}` });
    vistos.push(await cru.text());
    expect(registros.join("\n")).toContain("/api/hub/senha"); // controle: o erro foi registrado
    for (const [db, tabela] of [[H.db, "auditoria"], [H.db, "fila_avisos"], [H.db, "senhas_nos_sistemas"]] as const) vistos.push(JSON.stringify((await db.query(`select * from ${tabela}`)).rows));
    for (const t of [...vistos, ...registros]) {
      expect(t).not.toContain(NOVA);
      expect(t).not.toMatch(/\$2[aby]\$/);
    }
  });

  // --------------------------------------------------------------------------------- parar em cada ponto

  const falha = (trecho: string) => (c: string) => (c.includes(trecho) ? new Response("{}", { status: 500 }) : null);
  describe("parou no meio: o login de sempre e a senha velha seguem no sistema, e repetir funciona", () => {
    /** Cada um para num ponto, e diz qual senha vale no Hub e o que o time vê. */
    const paradas: Record<string, { hub: string; time: string | null; parar: (p: Pessoa, nav: Navegador, next: string) => Promise<Visita | null> }> = {
      "viu a página da senha nova e fechou o navegador": { hub: VELHA, time: null, parar: async () => null },
      "o banco do Hub falhou ao gravar": {
        hub: VELHA,
        time: null,
        parar: async (_p, nav, next) => {
          H.tropeco = falha("/rpc/trocar_senha");
          const v = await trocar(nav, NOVA, { next });
          H.tropeco = null;
          expect(v.status).toBe(500);
          return v;
        },
      },
      "o sistema estava fora do ar": {
        hub: NOVA,
        time: "por_enviar",
        parar: async (_p, nav, next) => {
          cfgHub.webDoSistema.a = "http://127.0.0.1:1";
          const v = await trocar(nav, NOVA, { next });
          expect(v.status).toBe(403);
          expect(v.texto).toContain("O Sistema A não respondeu");
          return v;
        },
      },
      "o sistema gravou, e a resposta se perdeu": {
        hub: NOVA,
        time: "por_enviar",
        parar: async (p, nav, next) => {
          S.a.tropeco = async (c, corpo) => {
            if (!c.includes("receber_senha_do_hub")) return null;
            expect(await um(S.a.db, "select public.receber_senha_do_hub($1,$2,$3)", [corpo.p_sub, corpo.p_hash, corpo.p_versao])).toBe("confirmada");
            return new Response("{}", { status: 500 });
          };
          const v = await trocar(nav, NOVA, { next });
          expect(v.status).toBe(403);
          expect(await um(S.a.db, "select count(*)::int from hub_virada where user_id = $1", [p.conta.a])).toBe(1);
          return v;
        },
      },
      "criou a senha e fechou antes de ir ao sistema": {
        hub: NOVA,
        time: "confirmada",
        parar: async (_p, nav) => {
          const v = await trocar(nav, NOVA);
          expect(v.texto).toContain('id="feito"');
          return v;
        },
      },
      "a senha guardada venceu (15 minutos)": {
        hub: NOVA,
        time: "confirmada",
        parar: async (_p, nav) => {
          await trocar(nav, NOVA);
          await S.a.db.exec("update hub_virada set confirmada_em = now() - interval '16 minutes'");
          return null;
        },
      },
      "o Hub não autorizou o código": {
        hub: NOVA,
        time: "confirmada",
        parar: async (_p, nav, next) => {
          H.tropeco = (c) => (c.endsWith("/consent") ? new Response("{}", { status: 500 }) : null);
          const v = await trocar(nav, NOVA, { next });
          H.tropeco = null;
          expect(v.status).toBe(503);
          return v;
        },
      },
      "entrou, e a virada falhou no fim": {
        hub: NOVA,
        time: "confirmada",
        parar: async (_p, nav, next) => {
          S.a.tropeco = falha("concluir_virada");
          const v = await trocar(nav, NOVA, { next });
          expect(v.status).toBe(403);
          expect(v.texto).toContain("use o login de sempre");
          return v;
        },
      },
    };
    for (const [nome, { hub, time, parar: ponto }] of Object.entries(paradas)) {
      it(nome, async () => {
        const p = await pessoa("ana_teste");
        const nav = new Navegador();
        const v = await entrar(nav, p, VELHA);
        await ponto(p, nav, nextDe(v));
        expect((await vale(p)).hub).toBe(hub);
        expect(await diferentes()).toEqual(time === null ? [] : [{ nick: p.nick, sistema_id: "a", situacao: time }]);
        S.a.tropeco = null;
        await comoAntes(p);
        // Volta depois, em outro navegador, com a senha que vale no Hub.
        cfgHub.webDoSistema.a = web.a;
        const outro = new Navegador();
        let w = await entrar(outro, p, hub);
        if (hub === VELHA) w = await trocar(outro, NOVA, { next: nextDe(w) });
        expect(leu(w, p)).toBe(true);
        expect(await vale(p)).toEqual({ hub: NOVA, sistema: NOVA });
        expect(await ate(async () => (await diferentes()).length === 0)).toBe(true);
      });
    }
    it("a virada valeu, e quem perdeu a resposta foi a página: entrar de novo basta", async () => {
      const p = await pessoa("ana_teste");
      const nav = new Navegador();
      const v = await entrar(nav, p, VELHA);
      S.a.tropeco = async (c, corpo) => {
        if (!c.includes("concluir_virada")) return null;
        await um(S.a.db, "select public.concluir_virada($1,$2,$3,$4)", [corpo.p_user, corpo.p_sub, corpo.p_sessao, corpo.p_versao]);
        return new Response("{}", { status: 500 });
      };
      expect((await trocar(nav, NOVA, { next: nextDe(v) })).status).toBe(403);
      S.a.tropeco = null;
      expect(await vale(p)).toEqual({ hub: NOVA, sistema: NOVA }); // virou inteira
      expect(leu(await ir(nav, `${web.a}/entrar`), p)).toBe(true);
    });
    it("quem pula a página do Hub e aprova direto na API não vira com senha vencida: o sistema pede a nova sozinho", async () => {
      const p = await pessoa("ana_teste");
      const nav = new Navegador();
      await entrar(nav, p, VELHA);
      await trocar(nav, NOVA);
      await S.a.db.exec("delete from hub_virada");
      await H.db.exec("update fila_avisos set entregue_em = now() - interval '2 minutes'");
      const real = cfgHub.webDoSistema.a;
      cfgHub.webDoSistema.a = "http://127.0.0.1:1"; // a página não consegue mandar...
      await H.db.query("insert into senhas_nos_sistemas (pessoa_id, sistema_id, versao, situacao) values ($1,'a',1,'valendo') on conflict (pessoa_id, sistema_id) do update set situacao = 'valendo'", [p.id]); // ...e deixa passar
      const v = await ir(nav, `${web.a}/entrar`);
      expect(v.texto).toContain("ainda não chegou a este sistema");
      await comoAntes(p);
      cfgHub.webDoSistema.a = real;
      expect(await ate(async () => (await um<number>(S.a.db, "select count(*)::int from hub_virada")) === 1)).toBe(true);
      expect(leu(await ir(nav, `${web.a}/entrar`), p)).toBe(true);
    });
  });

  it("o time ainda não abriu o sistema: a pessoa ouve para usar o login de sempre, sem ligação criada; retirada no meio, não entra", async () => {
    const p = await pessoa("ana_teste", ["a"], false);
    const nav = new Navegador();
    const v = await entrar(nav, p, VELHA);
    const fim = await trocar(nav, NOVA, { next: nextDe(v) });
    expect(fim.status).toBe(403);
    expect(fim.texto).toContain("Entre com o login de sempre");
    expect(await um(S.a.db, "select count(*)::int from auth.identities where provider = 'custom:hub'")).toBe(0);
    expect(leu(await deSempre(p, VELHA), p)).toBe(true);

    const q = await pessoa("bia_teste");
    const navQ = new Navegador();
    const w = await entrar(navQ, q, VELHA);
    await H.db.query("delete from acessos where pessoa_id = $1", [q.id]);
    expect((await trocar(navQ, NOVA, { next: nextDe(w) })).texto).toContain("Sem acesso");
    await comoAntes(q);
  });

  it("duas trocas ao mesmo tempo: uma vale, a outra ouve que mudou; os dois lugares ficam com a que valeu", async () => {
    const p = await pessoa("ana_teste");
    const [n1, n2] = [new Navegador(), new Navegador()];
    await loginNoHub(n1, p.nick, VELHA);
    await loginNoHub(n2, p.nick, VELHA);
    const [r1, r2] = await Promise.all([trocar(n1, NOVA), trocar(n2, OUTRA)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const certa = r1.status === 200 ? NOVA : OUTRA;
    expect(leu(await entrar(new Navegador(), p, certa), p)).toBe(true);
    expect(await vale(p)).toEqual({ hub: certa, sistema: certa });
  });

  // ------------------------------------------------------------------------------------------- trocas futuras

  it("quem já virou troca de novo: pede a atual, vale nos dois sistemas na hora, e as outras sessões acabam", async () => {
    const p = await pessoa("ana_teste", ["a", "b"]);
    const nav = await virar(p);
    await ir(nav, `${web.b}/entrar`);
    const deFora = new Navegador(); // alguém que sabia a senha e estava dentro
    expect(leu(await entrar(deFora, p, NOVA), p)).toBe(true);
    expect((await trocar(nav, OUTRA)).texto).toContain("A senha atual não confere");
    expect((await trocar(nav, OUTRA, { atual: VELHA })).status).toBe(400);
    expect(await vale(p)).toEqual({ hub: NOVA, sistema: NOVA });
    const v = await trocar(nav, OUTRA, { atual: NOVA });
    expect(v.texto).toContain('id="feito"');
    expect(v.texto).not.toContain("Ainda não chegou");
    for (const s of ["a", "b"] as const) expect(await vale(p, s)).toEqual({ hub: OUTRA, sistema: OUTRA });
    expect((await deFora.ir(`${web.a}/api/dados`)).status).toBe(401);
    expect((await deFora.ir(`${web.hub}/`)).url).toBe(`${web.hub}/login`);
    expect(leu(await ir(nav, `${web.a}/entrar`), p)).toBe(true); // ela volta sem digitar nada
  });

  it("um sistema não responde: o outro recebe na hora; o que faltou aparece para a pessoa e para o time, e recebe depois sozinho", async () => {
    const p = await pessoa("ana_teste", ["a", "b"]);
    const nav = await virar(p);
    await ir(nav, `${web.b}/entrar`);
    cfgHub.webDoSistema.b = "http://127.0.0.1:1";
    expect((await trocar(nav, OUTRA, { atual: NOVA })).texto).toContain("Ainda não chegou ao Sistema B");
    expect(await vale(p, "a")).toEqual({ hub: OUTRA, sistema: OUTRA });
    expect(await vale(p, "b")).toEqual({ hub: OUTRA, sistema: NOVA });
    expect(await diferentes()).toEqual([{ nick: p.nick, sistema_id: "b", situacao: "por_enviar" }]);
    // A escolha escrita: sem nenhuma notícia do Hub, a reserva do B ainda abre com a de antes.
    await reserva("b", true);
    expect(leu(await deSempre(p, NOVA, "b"), p)).toBe(true);
    // Basta o B conseguir PERGUNTAR ao Hub: a de antes para de abrir, mesmo sem a nova ter chegado, e a sessão cai.
    await aviso("b", p.id);
    expect((await deSempre(p, NOVA, "b")).status).toBe(401);
    const direto = await new Auth(S.b.api, "sb_p").senha(`${p.nick}@contas.interno.test`, NOVA);
    expect(JSON.stringify(direto.corpo)).toContain(MSG_S2_SENHA_VENCIDA);
    // O caminho volta.
    cfgHub.webDoSistema.b = web.b;
    await H.db.exec("update fila_avisos set proxima_em = now() where entregue_em is null");
    expect(await ate(async () => (await vale(p, "b")).sistema === OUTRA)).toBe(true);
    expect(await ate(async () => (await diferentes()).length === 0)).toBe(true);
    expect(leu(await deSempre(p, OUTRA, "b"), p)).toBe(true);
  });

  it("o sistema foi restaurado de uma cópia, com a senha velha: o vigia percebe, e a do Hub volta sozinha", async () => {
    const p = await pessoa("ana_teste");
    const nav = await virar(p);
    const [hashVelho, versaoVelha] = [await noSistema(p), await um<number>(S.a.db, "select versao from hub_senha")];
    await trocar(nav, OUTRA, { atual: NOVA });
    await S.a.db.exec(`begin; select set_config('hub.trocando_senha','1',true); update auth.users set encrypted_password = '${hashVelho}' where id = '${p.conta.a}'; commit; update hub_senha set versao = ${versaoVelha}, esperada = ${versaoVelha}`);
    await H.db.exec("update fila_avisos set entregue_em = now() - interval '2 minutes'");
    await aviso("a", p.id); // ou a consulta de qualquer página
    expect(await ate(async () => (await vale(p)).sistema === OUTRA)).toBe(true);
    await vigiar("a");
    expect(await um(S.a.db, "select count(*)::int from public.pessoas_a_conferir()")).toBe(0);
  });

  it("conta criada pelo Hub: a reserva passa a abrir quando a pessoa cria a senha dela", async () => {
    const id = await um<string>(H.db, "insert into auth.users (email, encrypted_password) values ('nova_teste@contas.interno.test', $1) returning id", [bcrypt.hashSync(VELHA, 4)]);
    await H.db.query("insert into pessoas (id, nick, trocar_senha) values ($1, 'nova_teste', true)", [id]);
    await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, estado, confirmado_por) values ($1, 'a', 'a_criar', $1)", [id]);
    await H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [id]);
    await aviso("a", id);
    const p: Pessoa = { id, nick: "nova_teste", conta: { a: await um<string>(S.a.db, "select id from auth.users") } };
    await S.a.db.query("insert into registros (dono, texto) values ($1, 'registro de nova_teste')", [p.conta.a]);
    await reserva("a", true);
    expect((await deSempre(p, VELHA)).status).toBe(401); // a que o time cadastrou não vale no sistema
    await virar(p);
    expect(leu(await deSempre(p, NOVA), p)).toBe(true);
  });

  // ------------------------------------------------------------------------------------------- como atacante

  it("trocada direto no Auth do Hub ou do sistema, por quem está logado como o jogador: recusada nos dois", async () => {
    const p = await pessoa("ana_teste");
    await virar(p);
    await S.a.db.exec("update hub_credencial set ate = now() - interval '1 second'");
    const email = `${p.nick}@contas.interno.test`;
    const hub = new Auth(H.api, "sb_p");
    const doHub = await hub.senha(email, NOVA);
    expect(doHub.ok).toBe(true);
    expect((await hub.atualizar(doHub.corpo.access_token, { password: OUTRA })).status).toBe(403);
    await reserva("a", true);
    const sis = new Auth(S.a.api, "sb_p");
    const doSistema = await sis.senha(email, NOVA);
    expect(doSistema.ok).toBe(true);
    expect((await sis.atualizar(doSistema.corpo.access_token, { password: OUTRA })).status).toBe(403);
    expect(await vale(p)).toEqual({ hub: NOVA, sistema: NOVA });
  });

  it("quem roubou só a sessão do Hub não troca a senha, e errar a atual cinco vezes acaba com a sessão", async () => {
    const p = await pessoa("ana_teste");
    const nav = await virar(p);
    for (let i = 0; i < 4; i++) expect((await trocar(nav, OUTRA, { atual: `chute-${i}` })).status).toBe(400);
    expect((await trocar(nav, OUTRA, { atual: "chute-5" })).status).toBe(401);
    expect(await um(H.db, "select count(*)::int from auth.sessions where user_id = $1 and oauth_client_id is null", [p.id])).toBe(0);
    expect((await nav.ir(`${web.hub}/`)).url).toBe(`${web.hub}/login`);
    expect((await vale(p)).hub).toBe(NOVA);
  });

  it("envio forjado, repetido ou fora de ordem: sem o segredo do Hub não entra, e o velho não desfaz o novo", async () => {
    const p = await pessoa("ana_teste");
    const nav = await virar(p);
    const velho = { hub_sub: p.id, senha: await noHub(p), versao: await um<number>(H.db, "select versao from senhas") };
    await trocar(nav, OUTRA, { atual: NOVA });
    const deQuemAtaca = { hub_sub: p.id, senha: bcrypt.hashSync("do-ladrao-1", 4), versao: velho.versao + 1e9 };
    for (const segredo of ["", "chave-a", "do-hub-b", "sb_p"]) expect((await mandarSenha("a", deQuemAtaca, segredo)).status).toBe(401);
    for (const ruim of [{ ...velho, hub_sub: "x" }, { ...velho, senha: "em claro" }, { ...velho, versao: "1" }, { ...velho, versao: -1 }, { ...velho, versao: 1.5 }, {}]) expect((await mandarSenha("a", ruim)).status).toBe(400);
    expect((await mandarSenha("a", velho)).texto).toContain("antiga");
    expect(await vale(p)).toEqual({ hub: OUTRA, sistema: OUTRA });
    expect(leu(await ir(nav, `${web.a}/entrar`), p)).toBe(true);
  });

  it("um sistema ligado mal-intencionado, com a chave dele, não muda a senha no Hub nem no outro sistema", async () => {
    const p = await pessoa("ana_teste", ["a", "b"]);
    const nav = await virar(p);
    await ir(nav, `${web.b}/entrar`);
    const doA = (f: string, corpo: Obj, bearer = "sb_p") => fetch(`${H.api}/rest/v1/rpc/${f}`, { method: "POST", headers: { apikey: "sb_p", authorization: `Bearer ${bearer}` }, body: JSON.stringify(corpo) });
    const chave = { p_sistema: "a", p_chave: "chave-a" };
    expect((await doA("dizer_senha", { ...chave, p_sub: p.id, p_versao: 9e15 })).status).toBe(200); // só fala dele, e não acredita
    expect((await doA("dizer_senha", { p_sistema: "b", p_chave: "chave-a", p_sub: p.id, p_versao: 1 })).status).toBe(400);
    for (const [f, corpo] of [
      ["trocar_senha", { p_pessoa: p.id, p_vista: await noHub(p), p_hash: await noHub(p), p_sessao: p.id }],
      ["senha_para_o_sistema", { p_pessoa: p.id, p_sistema: "b" }],
      ["senha_para_conferir", { p_pessoa: p.id, p_sessao: p.id }],
      ["baixar_senha_sem_envio", { p_aviso: 1 }],
      ["pode_comparar_senha", { p_pessoa: p.id }],
      ["exigir_troca_de_senha", { p_pessoa: p.id }],
    ] as const) expect((await doA(f, corpo)).status, f).toBe(403);
    // Uma resposta fora da lista não vira situação, nem para na tela do time.
    S.a.tropeco = (c) => (c.includes("receber_senha") ? new Response(JSON.stringify("<b>valendo</b>"), { status: 200 }) : null);
    await trocar(nav, OUTRA, { atual: NOVA });
    expect(await vale(p, "b")).toEqual({ hub: OUTRA, sistema: OUTRA });
    expect(await diferentes()).toEqual([{ nick: p.nick, sistema_id: "a", situacao: "por_enviar" }]);
  });

  it("o cookie troca ao entrar e ao sair, no Hub e no sistema; o de antes não vale, e com HTTPS só viaja por ele", async () => {
    const p = await pessoa("ana_teste");
    for (const [base, rota, form] of [[web.hub, "/login", { nick: p.nick, senha: VELHA }], [web.a, "/entrar-antigo", { identificador: p.nick, senha: VELHA }]] as const) {
      const pedir = (caminho: string, cookie: string, corpo?: Record<string, string>) => fetch(`${base}${caminho}`, { method: corpo ? "POST" : "GET", headers: cookie ? { cookie } : {}, ...(corpo ? { body: new URLSearchParams(corpo) } : {}), redirect: "manual" });
      const de = (r: Response) => r.headers.getSetCookie()[0]?.split(";")[0] ?? "";
      const entrou = async (cookie: string) => {
        const r = await pedir("/", cookie);
        const t = await r.text();
        if (base === web.hub) return { "/conta": true, "/login": false }[r.headers.get("location") ?? ""];
        return t.includes("logado: ") ? true : t.includes("<h1>Entrar no Sistema A</h1>") ? false : undefined;
      };
      expect(de(await pedir("/", ""))).toBe(""); // só olhar não cria sessão
      const plantado = de(await pedir(base === web.hub ? "/login/google" : "/entrar", ""));
      expect(plantado).toMatch(/^sid_\w+=.{32}$/);
      const dentro = de(await pedir(rota, plantado, form));
      expect(dentro).not.toBe("");
      expect(dentro).not.toBe(plantado);
      expect(await entrou(plantado)).toBe(false); // quem plantou o número não entrou junto
      expect(await entrou(dentro)).toBe(true);
      const fora = de(await pedir("/sair", dentro, {}));
      expect(fora).not.toBe(dentro);
      expect(await entrou(dentro)).toBe(false);
    }
    const seguro = criarApp("sid_x", true);
    seguro.get("/", (c) => void (c.sessao.fluxo = "entrar"));
    servidores.push(seguro.servidor);
    expect((await fetch(await abrir(seguro.servidor))).headers.getSetCookie()[0]).toMatch(/; HttpOnly; SameSite=Lax; Secure$/);
  });

  // ------------------------------------------------------------------------------------------- o time

  const duasEtapas = (nav: Navegador, rota: string, formulario: Record<string, string> = {}) => ir(nav, `${web.hub}/conta/duas-etapas${rota}`, { metodo: "POST", formulario });
  const pedir = async (nav: Navegador, rota: string, json?: unknown) => {
    const v = await nav.ir(`${web.hub}${rota}`, json === undefined ? {} : { metodo: "POST", json });
    return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
  };
  /** Liga a segunda etapa pelas páginas. Devolve a chave, que é o que fica no celular. */
  async function ligarCelular(nav: Navegador): Promise<string> {
    const chave = chaveDaPagina((await duasEtapas(nav, "/ligar")).texto);
    expect((await duasEtapas(nav, "/confirmar", { codigo: codigoDaChave(chave) })).status).toBe(200);
    return chave;
  }
  /** Alguém do time, com senha própria e o celular ligado. O papel é dado por SQL, como o painel faria. */
  async function doTime(nick: string, papel: "equipe" | "dono"): Promise<{ p: Pessoa; nav: Navegador; chave: string }> {
    const p = await pessoa(nick, []);
    await H.db.query("update pessoas set trocar_senha = false where id = $1", [p.id]);
    const nav = new Navegador();
    await loginNoHub(nav, nick, VELHA);
    const chave = await ligarCelular(nav);
    if (papel === "dono") await H.db.query("select public.nomear_dono_pelo_painel($1)", [p.id]);
    else await H.db.query("select public.autorizar_fator($1, null), public.por_papel($1, 'equipe')", [p.id]);
    return { p, nav, chave };
  }

  it("dono sem a segunda etapa é jogador: entra, e nenhuma rota do time responde; com o código, respondem", async () => {
    const { p, nav, chave } = await doTime("dono_teste", "dono");
    expect((await pedir(nav, "/equipe/senhas")).status).toBe(200);
    const soSenha = new Navegador();
    expect(quemEsta((await loginNoHub(soSenha, p.nick, VELHA)).texto)).toBe(p.nick);
    const rotas: [string, unknown?][] = [["/equipe/senhas"], ["/equipe/avisos"], ["/equipe/pessoas", { nick: "x_teste" }], ["/equipe/ligacoes", {}], ["/equipe/ligacoes/recusar", {}], ["/equipe/ligacoes/apagar", {}], ["/equipe/acessos", {}], ["/equipe/acessos/retirar", {}], ["/equipe/papel", {}], ["/equipe/duas-etapas/tirar", {}], ["/equipe/senha", {}]];
    for (const [rota, corpo] of rotas) expect((await pedir(soSenha, rota, corpo)).status, rota).toBe(403);
    // Direto na API de dados, com o token dessa sessão, também não.
    const t = await new Auth(H.api, "sb_p").senha(`${p.nick}@contas.interno.test`, VELHA);
    const ler = await fetch(`${H.api}/rest/v1/pessoas?select=nick`, { headers: { apikey: "sb_p", authorization: `Bearer ${t.corpo.access_token}` } });
    await pessoa("ana_teste", []);
    expect(((await ler.json()) as Obj[]).length).toBe(1);
    expect((await duasEtapas(soSenha, "/confirmar", { codigo: "000000" })).status).toBe(400);
    expect((await duasEtapas(soSenha, "/confirmar", { codigo: codigoDaChave(chave) })).texto).toContain(">Jogadores</h1>");
    expect((await pedir(soSenha, "/equipe/senhas")).status).toBe(200);
  });

  it("quem só tem a senha de alguém do time não liga outro celular, e chutar o código acaba com a sessão", async () => {
    const { p } = await doTime("time_teste", "equipe");
    const ladrao = new Navegador();
    await loginNoHub(ladrao, p.nick, VELHA);
    expect((await duasEtapas(ladrao, "/ligar")).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await duasEtapas(ladrao, "/confirmar", { codigo: `00000${i}` })).status).toBe(400);
    expect((await duasEtapas(ladrao, "/confirmar", { codigo: "000009" })).status).toBe(401);
    expect((await ladrao.ir(`${web.hub}/`)).url).toBe(`${web.hub}/login`);
  });

  it("equipe cadastra jogador, e não dá papel a ninguém; dono dá, depois que a pessoa liga o celular", async () => {
    const equipe = await doTime("time_teste", "equipe");
    const dono = await doTime("dono_teste", "dono");
    expect((await pedir(equipe.nav, "/equipe/pessoas", { nick: "novo_teste", senha: VELHA, papel_hub: "dono" })).status).toBe(400);
    const novo = await pedir(equipe.nav, "/equipe/pessoas", { nick: "novo_teste", senha: VELHA });
    expect(novo.status).toBe(201);
    expect(JSON.stringify(novo.corpo)).not.toContain(VELHA);
    const id = novo.corpo.id as string;
    expect((await H.db.query("select papel_hub, trocar_senha from pessoas where id = $1", [id])).rows[0]).toEqual({ papel_hub: "nenhum", trocar_senha: true });
    expect((await pedir(equipe.nav, "/equipe/papel", { pessoa_id: id, papel: "equipe" })).status).toBe(403);
    expect((await pedir(equipe.nav, "/equipe/papel", { pessoa_id: equipe.p.id, papel: "dono" })).status).toBe(403);
    expect((await pedir(equipe.nav, "/equipe/duas-etapas/tirar", { pessoa_id: dono.p.id })).status).toBe(403);
    expect((await pedir(equipe.nav, "/equipe/senha", { pessoa_id: dono.p.id })).status).toBe(403);
    expect((await pedir(dono.nav, "/equipe/papel", { pessoa_id: id, papel: "equipe" })).status).toBe(409); // sem celular
    const nav = new Navegador();
    await loginNoHub(nav, "novo_teste", VELHA);
    await trocar(nav, NOVA);
    await ligarCelular(nav);
    expect((await pedir(equipe.nav, `/equipe/papel?pessoa_id=${id}`)).status).toBe(403);
    // A hora do aparelho vem ANTES: sem dizer qual aparelho viu, o dono não promove ninguém.
    const antes = await pedir(dono.nav, "/equipe/papel", { pessoa_id: id, papel: "equipe" });
    expect(antes.status).toBe(409);
    expect(antes.corpo.erro).toContain("confira antes");
    expect(await um(H.db, "select papel_hub from pessoas where id = $1", [id])).toBe("nenhum");
    const visto = await pedir(dono.nav, `/equipe/papel?pessoa_id=${id}`);
    expect(visto.corpo).toMatchObject({ papel: "nenhum", segunda_etapa_ligada_em: expect.any(String), fator_id: expect.any(String), confira: expect.stringContaining("por outro meio") });
    const deu = await pedir(dono.nav, "/equipe/papel", { pessoa_id: id, papel: "equipe", fator_id: visto.corpo.fator_id });
    expect(deu.status, JSON.stringify(deu.corpo)).toBe(200);
    expect(deu.corpo.segunda_etapa_ligada_em).toBeTruthy();
    expect((await pedir(nav, "/equipe/senhas")).status).toBe(200);
  });

  it("perdeu o celular: um dono tira, a pessoa sai do time, liga o novo e só volta quando o dono devolve o papel", async () => {
    const dono = await doTime("dono_teste", "dono");
    const { p, nav } = await doTime("time_teste", "equipe");
    expect((await pedir(dono.nav, "/equipe/duas-etapas/tirar", { pessoa_id: p.id })).corpo.tirada).toBe(true);
    expect((await pedir(nav, "/equipe/senhas")).status).toBe(403);
    const novo = new Navegador();
    await loginNoHub(novo, p.nick, VELHA);
    await ligarCelular(novo);
    expect((await pedir(novo, "/equipe/senhas")).status).toBe(403); // o celular novo, sozinho, não abre
    const { fator_id } = (await pedir(dono.nav, `/equipe/papel?pessoa_id=${p.id}`)).corpo;
    expect((await pedir(dono.nav, "/equipe/papel", { pessoa_id: p.id, papel: "equipe", fator_id })).status).toBe(200);
    expect((await pedir(novo, "/equipe/senhas")).status).toBe(200);
  });

  it("o time manda trocar: a de antes para de abrir a reserva, a pessoa entra com a provisória, não pode voltar para a de antes, e a nova chega a todos", async () => {
    const equipe = await doTime("time_teste", "equipe");
    const p = await pessoa("ana_teste", ["a"]);
    const nav = await virar(p);
    expect((await pedir(equipe.nav, "/equipe/senha", { pessoa_id: p.id, senha: "curta" })).status).toBe(400);
    const r = await pedir(equipe.nav, "/equipe/senha", { pessoa_id: p.id, senha: "chuva-de-prata-1" });
    expect(r).toEqual({ status: 200, corpo: { exigida: true } });
    expect((await nav.ir(`${web.hub}/`)).url).toBe(`${web.hub}/login`);
    // O sistema fica sabendo pelo aviso, sem receber a provisória.
    expect(await ate(async () => (await um<boolean>(S.a.db, "select versao is distinct from esperada from hub_senha")) === true)).toBe(true);
    expect((await nav.ir(`${web.a}/api/dados`)).status).toBe(401);
    expect((await vale(p)).sistema).toBe(NOVA);
    await reserva("a", true);
    expect((await deSempre(p, NOVA)).status).toBe(401);
    const lista = (await pedir(equipe.nav, "/equipe/senhas")).corpo.diferentes as Obj[];
    expect(lista).toEqual([expect.objectContaining({ nick: p.nick, sistema_id: "a", ordem: expect.stringContaining("ainda não escolheu a nova") })]);
    const volta = new Navegador();
    const v = await entrar(volta, p, "chuva-de-prata-1");
    expect(new URL(v.url).pathname).toBe("/trocar-senha");
    expect((await trocar(volta, NOVA, { next: nextDe(v) })).texto).toContain("diferente da anterior");
    expect((await trocar(volta, "chuva-de-prata-1", { next: nextDe(v) })).texto).toContain("diferente da anterior");
    expect(leu(await trocar(volta, OUTRA, { next: nextDe(v) }), p)).toBe(true);
    expect(await vale(p)).toEqual({ hub: OUTRA, sistema: OUTRA });
    expect(leu(await deSempre(p, OUTRA), p)).toBe(true);
  });

  it("a pessoa vê, ao entrar, que alguém da equipe pôs uma provisória, e continua vendo depois; o dono lê quem foi", async () => {
    const equipe = await doTime("time_teste", "equipe");
    const dono = await doTime("dono_teste", "dono");
    const p = await pessoa("ana_teste");
    const q = await pessoa("bia_teste", []);
    await virar(p);
    expect((await pedir(equipe.nav, "/equipe/senha", { pessoa_id: p.id, senha: "chuva-de-prata-2" })).status).toBe(200);
    // Quem sabe a provisória entra no lugar dela e troca: não consegue apagar o rastro.
    const outro = new Navegador();
    const v = await loginNoHub(outro, p.nick, "chuva-de-prata-2");
    expect(new URL(v.url).pathname).toBe("/trocar-senha");
    expect(v.texto).toContain("A equipe definiu uma senha provisória para você");
    await trocar(outro, OUTRA);
    // A dona de verdade fica de fora, pede outra, e vê as DUAS.
    await pedir(equipe.nav, "/equipe/senha", { pessoa_id: p.id, senha: "chuva-de-prata-3" });
    const dela = new Navegador();
    const w = await loginNoHub(dela, p.nick, "chuva-de-prata-3");
    expect(/id="alerta"[\s\S]*?<\/section>/.exec(w.texto)![0].match(/<time /g)).toHaveLength(2);
    await trocar(dela, "guarda-chuva-roxo-9");
    expect((await ir(dela, `${web.hub}/`)).texto).toContain("definiu uma senha provisória"); // e segue ali
    expect((await ir(dela, `${web.hub}/conta`)).texto).toMatch(/a senha foi trocada nesta conta/);
    const navQ = new Navegador();
    expect((await loginNoHub(navQ, q.nick, VELHA)).texto).not.toContain("provisória"); // a de outra pessoa, ninguém vê
    // A auditoria, para gente ler.
    const linhas = (await pedir(dono.nav, "/equipe/auditoria")).corpo.linhas as { frase: string }[];
    expect(linhas.filter((l) => /· time_teste PÔS UMA SENHA PROVISÓRIA na conta de ana_teste$/.test(l.frase))).toHaveLength(2);
    expect(JSON.stringify(linhas)).not.toMatch(/chuva-de-prata|\$2[aby]/);
    expect((await pedir(dela, "/equipe/auditoria")).status).toBe(403);
    await H.db.exec("update auditoria set em = em - interval '31 days'");
    expect((await ir(dela, `${web.hub}/`)).texto).not.toContain("provisória"); // sai depois de 30 dias
  });

  it("trocar a senha de alguém do time pede o código do celular, também quando um dono mandou trocar; sem ele, nada muda", async () => {
    const dono = await doTime("dono_teste", "dono");
    const { p, chave } = await doTime("time_teste", "equipe");
    const soSenha = new Navegador();
    await loginNoHub(soSenha, p.nick, VELHA);
    const nao = await trocar(soSenha, NOVA, { atual: VELHA });
    expect(nao.status).toBe(403);
    expect(nao.texto).toContain("código do celular");
    expect(bcrypt.compareSync(VELHA, await noHub(p))).toBe(true);
    // Com o código, sim; e a sessão que o deu continua.
    await duasEtapas(soSenha, "/confirmar", { codigo: codigoDaChave(chave) });
    expect((await trocar(soSenha, NOVA, { atual: VELHA })).texto).toContain('id="feito"');
    // Com ordem de trocar, ela fica sem papel até trocar, e mesmo assim consegue: ninguém fica preso.
    expect((await pedir(dono.nav, "/equipe/senha", { pessoa_id: p.id, senha: "chuva-de-prata-4" })).status).toBe(200);
    const nav = new Navegador();
    await loginNoHub(nav, p.nick, "chuva-de-prata-4");
    expect((await trocar(nav, OUTRA)).status).toBe(403);
    await duasEtapas(nav, "/confirmar", { codigo: codigoDaChave(chave) });
    expect((await trocar(nav, OUTRA)).texto).toContain('id="feito"');
    expect((await pedir(nav, "/equipe/senhas")).status).toBe(200);
    // Perdeu o celular: um dono tira, e aí basta a senha, porque ela já não manda em nada.
    await pedir(dono.nav, "/equipe/duas-etapas/tirar", { pessoa_id: p.id });
    const semCelular = new Navegador();
    await loginNoHub(semCelular, p.nick, OUTRA);
    expect((await trocar(semCelular, "guarda-chuva-roxo-9", { atual: OUTRA })).texto).toContain('id="feito"');
  });

  it("senha comum não passa em lugar nenhum onde uma senha é escolhida no Hub", async () => {
    const equipe = await doTime("time_teste", "equipe");
    const p = await pessoa("ana_teste");
    const nav = new Navegador();
    await entrar(nav, p, VELHA);
    for (const ruim of ["senha123", "Flamengo2024", "ana_teste1"]) expect((await trocar(nav, ruim)).texto, ruim).toContain("fácil de adivinhar");
    for (const ruim of ["provisoria1", "Ana.Teste99"]) expect((await pedir(equipe.nav, "/equipe/senha", { pessoa_id: p.id, senha: ruim })).status, ruim).toBe(400); // comum, e o nick DELA
    expect((await pedir(equipe.nav, "/equipe/pessoas", { nick: "novo_teste", senha: "12345678" })).status).toBe(400);
    expect((await vale(p)).hub).toBe(VELHA);
  });

  it("a senha nova não pode ser a que a pessoa já usa num dos sistemas, e nem ela nem o embaralhado de lá viajam para saber", async () => {
    const p = await pessoa("ana_teste", ["a", "b"]);
    const noB = bcrypt.hashSync(OUTRA, 4); // no B ela usava outra senha, que o Hub nunca viu
    await S.b.db.query("update auth.users set encrypted_password = $2 where id = $1", [p.conta.b, noB]);
    const nav = new Navegador();
    await entrar(nav, p, VELHA);
    const visto: string[] = [];
    const real = globalThis.fetch;
    const espiao = vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => {
      const r = await real(u, i);
      if (String(u).includes("/api/hub/senha/antes")) visto.push(String(i?.body), await r.clone().text());
      return r;
    });
    let r: Visita;
    try {
      r = await trocar(nav, OUTRA);
    } finally {
      espiao.mockRestore();
    }
    expect(r.status).toBe(400);
    expect(r.texto).toContain("já usa no Sistema B");
    expect((await vale(p)).hub).toBe(VELHA);
    expect(visto.length).toBeGreaterThanOrEqual(6);
    const respostas = visto.filter((_, i) => i % 2 === 1).join();
    expect(respostas).not.toContain(noB);
    expect(visto.join()).not.toContain(OUTRA);
    // Um sistema mudo não segura a troca: não há como saber.
    cfgHub.webDoSistema.b = "http://127.0.0.1:1";
    expect((await trocar(nav, OUTRA)).texto).toContain('id="feito"');
    // Depois da virada a pergunta não responde nada; sem o segredo do Hub, nem antes.
    const perguntar = (corpo: Obj, segredo = "do-hub-a") => new Navegador().ir(`${web.a}/api/hub/senha/antes`, { metodo: "POST", json: corpo, cabecalhos: { authorization: `Bearer ${segredo}` } });
    expect((await perguntar({ hub_sub: p.id }, "chave-a")).status).toBe(401);
    expect((await perguntar({ hub_sub: p.id })).texto).toContain("tempero");
    expect(leu(await entrar(new Navegador(), p, OUTRA), p)).toBe(true);
    expect((await perguntar({ hub_sub: p.id })).texto).toBe("{}");
  });

  it("quem tem a sessão e a senha do Hub não usa a troca para descobrir a senha do sistema, nem com muitos pedidos juntos; quem insiste por engano não gasta o limite", async () => {
    const p = await pessoa("ana_teste", ["a", "b"]);
    await S.b.db.query("update auth.users set encrypted_password = $2 where id = $1", [p.conta.b, bcrypt.hashSync(OUTRA, 4)]);
    const nav = new Navegador();
    await entrar(nav, p, VELHA);
    // Por engano: a mesma, muitas vezes. Sempre recusada com o motivo, e nada se gasta.
    for (let i = 0; i < 8; i++) expect((await trocar(nav, OUTRA)).texto).toContain("já usa no Sistema B");
    // Chutando, todos com a mesma senha atual e ao mesmo tempo: a certa está no fim da lista.
    let comparados = 0;
    S.b.tropeco = (c) => {
      if (c.includes("senha_de_sempre")) comparados++;
      return null;
    };
    const chutes = Array.from({ length: 12 }, (_, i) => `barco-chute-numero-${i}`);
    for (const r of await Promise.all(chutes.map((x) => trocar(nav, x)))) expect(r.texto).not.toContain("já usa no");
    S.b.tropeco = null;
    expect(comparados).toBeLessThanOrEqual(10); // cinco chutes, duas idas cada
    const valendo = await noHub(p);
    const atual = chutes.find((x) => bcrypt.compareSync(x, valendo))!;
    expect(atual).toBeTruthy();
    // Passado o limite a certa também não é apontada; e ninguém fica preso: a troca acontece.
    const r = await trocar(nav, OUTRA, { atual });
    expect(r.texto).not.toContain("já usa no");
    expect(r.texto).toContain('id="feito"');
    // No dia seguinte, volta a comparar.
    await H.db.exec("update senhas_comparadas set desde = desde - interval '25 hours'");
    expect(await um(H.db, "select public.pode_comparar_senha($1)", [p.id])).toBe(true);
    expect(await um(H.db, "select quantas from senhas_comparadas")).toBe(1);
  });

  it("aviso de senha sem nada a mandar: se ela é criada nesse instante, o aviso não é baixado, e a senha vai", async () => {
    const p = await pessoa("ana_teste");
    await virar(p);
    // O time mandou trocar com o envio da senha ainda na fila: por ora não há o que mandar.
    await H.db.query("update senhas set propria = false where pessoa_id = $1", [p.id]);
    await H.db.query("insert into fila_avisos (sistema_id, pessoa_id, tipo) values ('a', $1, 'senha')", [p.id]);
    const id = await um<number>(H.db, "select max(id)::int from fila_avisos");
    let vezes = 0;
    H.tropeco = async (c) => {
      if (!c.includes("baixar_senha_sem_envio") || vezes++ > 0) return null;
      // Ela cria a senha entre o "não há nada" e a baixa. A fila aproveita o aviso que já está lá.
      await H.db.query("select public.gravar_senha($1, $2, true, null), public.enfileirar_senha($1)", [p.id, bcrypt.hashSync(OUTRA, 4)]);
      return null;
    };
    expect(await ate(async () => vezes > 0)).toBe(true);
    expect(await um(H.db, "select count(*)::int from fila_avisos where pessoa_id = $1 and tipo = 'senha' and id > $2", [p.id, id])).toBe(0);
    expect(await ate(async () => (await vale(p)).sistema === OUTRA)).toBe(true);
    // Sem nada a mandar de verdade, a baixa acontece.
    await H.db.query("update senhas set propria = false where pessoa_id = $1", [p.id]);
    await H.db.query("insert into fila_avisos (sistema_id, pessoa_id, tipo) values ('a', $1, 'senha')", [p.id]);
    expect(await ate(async () => (await um<number>(H.db, "select count(*)::int from fila_avisos where tipo = 'senha' and entregue_em is null")) === 0)).toBe(true);
  });

  it("roteiro · senha vencida com o Hub fora do ar: o time do sistema devolve a entrada só com o que há nele, e ela volta ao Hub depois", async () => {
    const p = await pessoa("ana_teste");
    const nav = await virar(p);
    // Trocou no Hub, a nova não chegou, o sistema soube que há uma mais nova, e o Hub caiu.
    cfgHub.webDoSistema.a = "http://127.0.0.1:1";
    await trocar(nav, OUTRA, { atual: NOVA });
    await aviso("a", p.id);
    H.noAr = false;
    await reserva("a", true);
    for (const x of [NOVA, OUTRA]) expect((await deSempre(p, x)).status).toBe(401); // o problema

    const colega = await um<string>(S.a.db, "insert into auth.users (email, encrypted_password) values ('time@exemplo.test', $1) returning id", [bcrypt.hashSync(VELHA, 4)]);
    const navT = new Navegador();
    await ir(navT, `${web.a}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "time@exemplo.test", senha: VELHA } });
    const chave = chaveDaPagina((await ir(navT, `${web.a}/conta/duas-etapas/ligar`, { metodo: "POST", formulario: {} })).texto);
    await ir(navT, `${web.a}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { codigo: codigoDaChave(chave) } });
    await S.a.db.query("select public.autorizar_time_pelo_painel($1, (public.autorizar_time_pelo_painel($1) ->> 'fator_id')::uuid)", [colega]);
    const local = async (rota: string, extra: Obj = {}) => {
      const v = await navT.ir(`${web.a}/local/${rota}`, { metodo: "POST", json: { user_id: p.conta.a, ...extra } });
      return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
    };
    // Os quatro passos do roteiro (roteiros/equipe.md), na ordem.
    expect((await local("senha", { senha: "guarda-chuva-roxo-9" })).corpo.resultado).toBe("troque_no_hub"); // pular os dois primeiros não adianta
    expect((await local("grupo/tirar")).corpo.resultado).toBe("espera_conferencia");
    expect((await local("liberar")).status).toBe(409); // "defina uma senha"
    expect((await local("senha", { senha: "guarda-chuva-roxo-9" })).corpo.resultado).toBe("definida");
    expect((await deSempre(p, NOVA)).status).toBe(401);
    await reserva("a", false); // nem precisa da reserva: ela voltou ao login de sempre
    expect(leu(await deSempre(p, "guarda-chuva-roxo-9"), p)).toBe(true);

    // O Hub voltou: o time libera de novo, e ela vira de novo com a senha do Hub.
    H.noAr = true;
    cfgHub.webDoSistema.a = web.a;
    expect((await local("grupo/liberar")).status).toBe(200);
    await S.a.db.exec("update hub_quarentena set ate = now() - interval '1 second'"); // os 90 segundos
    expect(leu(await entrar(new Navegador(), p, OUTRA), p)).toBe(true);
    expect(await vale(p)).toEqual({ hub: OUTRA, sistema: OUTRA });
  });

  it("identificador fora do formato não chega ao banco, em rota nenhuma do time", async () => {
    const dono = await doTime("dono_teste", "dono");
    const p = await pessoa("ana_teste");
    const antes = await um<number>(H.db, "select count(*)::int from acessos");
    for (const ruim of [`${p.id}&sistema_id=neq.x`, "*", "", null, { a: 1 }, 7]) {
      for (const rota of ["/equipe/ligacoes", "/equipe/ligacoes/recusar", "/equipe/ligacoes/apagar", "/equipe/acessos", "/equipe/acessos/retirar", "/equipe/papel", "/equipe/duas-etapas/tirar", "/equipe/senha"]) {
        expect((await pedir(dono.nav, rota, { pessoa_id: ruim, sistema: "a", papel: "jogador", a_criar: true })).status, rota).toBe(400);
      }
    }
    for (const sistema of ["a&pessoa_id=neq.x", "c", null]) for (const rota of ["/equipe/acessos/retirar", "/equipe/ligacoes/apagar", "/equipe/acessos"]) expect((await pedir(dono.nav, rota, { pessoa_id: p.id, sistema })).status, rota).toBe(400);
    expect((await pedir(dono.nav, "/equipe/acessos", { pessoa_id: p.id, sistema: "a", papel: "dono" })).status).toBe(400);
    expect((await pedir(dono.nav, "/equipe/ligacoes", { pessoa_id: p.id, sistema: "a", conta_ref: "x,y" })).status).toBe(400);
    expect(await um(H.db, "select count(*)::int from acessos")).toBe(antes);
    expect((await pedir(dono.nav, "/equipe/acessos/retirar", { pessoa_id: p.id, sistema: "a" })).corpo.retirados).toBe(1); // controle
  });
});
