// O grupo "a pool e o nick" da prova, inteiro, sobre os servidores e os bancos deste ensaio: o mesmo código que roda no GitHub
// (src/prova/casos.ts), com as mesmas consultas e as mesmas telas. O que é de mentira: o Auth, o psql (as consultas vão ao banco em
// memória) e o relógio (o vigia do Hub anda quando o caso escuta o time). NÃO prova os três Supabase de verdade.
import type { Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Papel } from "../../src/config.ts";
import { criarFalso } from "../../src/falso/servidor.ts";
import { GRUPOS, gruposDoModo, type Parcial } from "../../src/prova/casos.ts";
import { Mundo, type PessoaTeste } from "../../src/prova/mundo.ts";
import { Navegador } from "../../src/prova/navegador.ts";
import { criarVigiaDoHub } from "../../src/vigia/hub.ts";
import { CADASTRO, subirMundo, type MundoDasTelas } from "./mundo-das-telas.ts";
import { abrir } from "./servidores.ts";

const grupo = GRUPOS.find((g) => g.nome === "3 · a pool e o nick")!;
const curto = (id: string) => id.replace("3.cadastro.", "");

describe("o grupo da pool e do nick da prova, em memória", { timeout: 120_000 }, () => {
  let w: MundoDasTelas;
  let canal: Server;
  let avisos = "";
  beforeAll(async () => {
    w = await subirMundo();
    canal = criarFalso("c", "s");
    avisos = `${await abrir(canal)}/avisos`;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    canal.close();
    w.fechar();
  });
  beforeEach(async () => {
    await w.limpar();
    await w.H.db.exec("delete from hub_vigia_problema");
  });

  /** O Mundo da prova, com o que toca o ambiente trocado pelo daqui. `paciencia`: quanto esperar, no máximo, por algo. */
  async function rodar(paciencia: number): Promise<Record<string, Parcial>> {
    const dono = await w.daEquipe("dono_teste", "dono");
    await w.contaDeSempre("a", "time_teste"); // na prova, quem a cria é a semeadura do time de cada sistema
    const banco = (p: Papel) => (p === "hub" ? w.H.db : w.S[p].db);
    let cortado = false;
    const vigia = criarVigiaDoHub({ api: w.H.api, servico: "sb_s", hubParaSistema: { a: "do-hub-a", b: "do-hub-b" }, webDoSistema: { a: w.web.a, b: w.web.b }, aviso: { tipo: "json", url: avisos }, cortado: (s) => s === "a" && cortado });
    const entrar = (nav: Navegador, nick: string, senha: string) => w.entrar(nav, nick, senha);
    const pele = {
      equipe: dono.nav,
      dono: { nick: dono.p.nick, hubId: dono.p.id, senha: CADASTRO, email: "", conta: {} },
      async sql(p: Papel, consulta: string) {
        const texto = (v: unknown) => (v === null ? "" : typeof v === "boolean" ? (v ? "t" : "f") : String(v));
        return (await banco(p).exec(consulta, { rowMode: "array" })).flatMap((r) => (r.rows as unknown as unknown[][]).map((l) => l.map(texto)));
      },
      async time(caminho: string, json: unknown) {
        const v = await dono.nav.ir(`${w.web.hub}${caminho}`, { metodo: "POST", json });
        return { status: v.status, corpo: JSON.parse(v.texto) as unknown };
      },
      noHub: (nav: Navegador, caminho: string, formulario?: Record<string, string>) => w.ir(nav, `${w.web.hub}${caminho}`, formulario ? { metodo: "POST", formulario } : {}),
      entrarNoHub: entrar,
      renovarSessoesDoTime: async () => undefined,
      async cortarAvisos(s: "a", valor: boolean) {
        await Mundo.prototype.cortarAvisos.call(mundo, s, valor); // a rota de verdade, do servidor de verdade
        cortado = valor;
      },
      async semearPessoa(nick: string, _sistemas: unknown, op: { naoVirou?: boolean } = {}): Promise<PessoaTeste> {
        const p = await w.pessoa(nick, { conta: { a: "de sempre" }, aberta: false, criouSenha: true });
        const id = await w.um<string>(w.H.db, "select conta_ref from contas_ligadas where pessoa_id = $1", [p.id]);
        if (!op.naoVirou) await w.S.a.db.exec(`insert into public.hub_convivencia (user_id, estado) values ('${id}', 'virou'); select public.marcar_no_auth('${id}', true)`); // como em contaNoSistema
        const email = `${nick}@contas.interno.test`;
        return { nick, hubId: p.id, senha: CADASTRO, email, conta: { a: { id, email, senha: CADASTRO } } };
      },
      async garantirLigacao(p: PessoaTeste) {
        const nav = new Navegador();
        await entrar(nav, p.nick, p.senha);
        const v = await w.ir(nav, `${w.web.a}/entrar`);
        if (!v.texto.includes("logado:")) throw new Error(`a pessoa não entrou (${v.status})`);
        return { semeado: false };
      },
      async esperar(condicao: () => boolean | Promise<boolean>, limiteS: number) {
        const inicio = Date.now();
        while (Date.now() - inicio <= Math.min(limiteS, paciencia) * 1000) {
          if (await condicao()) return (Date.now() - inicio) / 1000;
          await new Promise((ok) => setTimeout(ok, 50));
        }
        return null;
      },
      async avisosDoTime() {
        await vigia.vigiar();
        return ((await (await fetch(avisos)).json()) as { avisos: unknown[] }).avisos;
      },
    };
    const mundo = Object.assign(Object.create(Mundo.prototype) as object, pele) as unknown as Mundo;
    const saiu: Record<string, Parcial> = {};
    await grupo.rodar!(mundo, (id, r) => void (saiu[curto(id)] = r));
    return saiu;
  }
  const estados = (r: Record<string, Parcial>) => Object.fromEntries(Object.entries(r).map(([id, x]) => [id, x.estado]));

  it("vem por último, e a origem não fica definida", async () => {
    expect(gruposDoModo("com-gatilho").at(-1)).toBe(grupo);
    const r = await rodar(20);
    expect(estados(r), JSON.stringify(r, null, 1)).toEqual({ troca: "passou", corte: "passou", recusa: "passou", antes: "passou", proprio: "passou" });
    expect(Object.keys(r).sort()).toEqual(grupo.previstos.map((p) => curto(p.id)).sort());
    expect(await w.um(w.H.db, "select count(*)::int from origem_do_cadastro")).toBe(0);
  });

  it("um sistema que grava o nick e recusa a pool, ou que mexe em quem o Hub ainda não manda, sai 'falhou'", async () => {
    w.S.a.tropeco = async (caminho, corpo) => {
      if (!caminho.endsWith("/rpc/aplicar_cadastro")) return null;
      const pietra = JSON.stringify(corpo.p_cadastro).includes('"pietra_outra"');
      const norma = (await w.um<string>(w.S.a.db, "select nick from perfis where id = $1", [corpo.p_user])).startsWith("norma");
      if (!pietra && !norma) return null;
      await w.S.a.db.query("update perfis set nick = $2 where id = $1", [corpo.p_user, pietra ? "pietra_outra" : "norma_nova"]);
      return new Response(JSON.stringify(pietra ? "pool_nao_existe" : "nao_manda"));
    };
    const r = await rodar(10);
    expect(estados(r), JSON.stringify(r, null, 1)).toMatchObject({ troca: "passou", corte: "passou", recusa: "falhou", antes: "falhou", proprio: "passou" });
  });

  it("um sistema que diz 'aplicado' sem gravar nada não passa em nenhum caso que dependa dele", async () => {
    w.S.a.tropeco = (caminho) => (caminho.endsWith("/rpc/aplicar_cadastro") ? new Response('"aplicado"') : null);
    const r = await rodar(3);
    expect(estados(r), JSON.stringify(r, null, 1)).toMatchObject({ troca: "falhou", corte: "falhou" });
    expect(["falhou", "erro"]).toContain(r.recusa!.estado);
    expect(await w.um(w.H.db, "select count(*)::int from origem_do_cadastro")).toBe(0);
  });
});
