// O ensaio que roda no GitHub (ensaio-padrao/), aqui em memória: as mesmas etapas, o servidor do Hub de verdade, o SQL de verdade, e o Auth
// imitado. Prova que o roteiro anda até o fim e que ele acusa quando algo está errado. NÃO prova o Auth: isso é a execução no GitHub.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { ITENS, blocoDoLeia, ensaiar, relatorio, type Resultado } from "../../ensaio-padrao/etapas.ts";
import { comOpcoes, type Maquina } from "../../ensaio-padrao/maquina.ts";
import { PORTAS, RAIZ } from "../../src/config.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { criarHub } from "../../src/web/hub.ts";
import { SupabaseLocal, abrir, ponte } from "../hospedada/servidores.ts";
import { bancoDoHub } from "../sql/apoio.ts";
import { bancoComoNoSupabase } from "./mundos.ts";

const abertos: Server[] = [];
const parar: (() => void)[] = [];
afterAll(() => {
  for (const p of parar) p();
  for (const s of abertos) s.close();
});
const portaLivre = async () => {
  const s = createServer();
  await abrir(s);
  const { port } = s.address() as AddressInfo;
  await new Promise((ok) => s.close(ok));
  return port;
};

/** `estraga`: muda a máquina antes de o ensaio começar, para ver se ele acusa. */
async function maquina(estraga: (m: Maquina, S: SupabaseLocal) => void = () => {}): Promise<Maquina> {
  const [H, S] = [new SupabaseLocal(await bancoDoHub()), new SupabaseLocal(await bancoComoNoSupabase())];
  for (const x of [H, S]) {
    const p = ponte(x.buscar);
    abertos.push(p);
    x.api = await abrir(p);
  }
  S.gancho = null;
  S.comoNoAr = true;
  const porta = await portaLivre();
  const cliente = (await H.db.query<{ c: string }>("insert into sistemas (id, nome, client_id, chave_hash) values ('a', 'Sistema do ensaio', gen_random_uuid(), $1) returning client_id c", [hashDaChave("chave-de-teste")])).rows[0]!.c;
  S.hub = { auth: H, cliente, volta: `${S.api}/auth/v1/callback` };
  const cfg = { api: H.api, web: "", anon: "sb_p", servico: "sb_s", hubParaSistema: { a: "do-hub", b: "nenhum" }, webDoSistema: { a: `http://127.0.0.1:${porta}`, b: "http://127.0.0.1:1" }, voltaDoSistema: { a: S.hub.volta, b: "http://127.0.0.1:1" }, modoTeste: true, chaveDaSessao: randomBytes(32), segredoDoVigia: "segredo-do-vigia-de-teste" };
  const hub = criarHub(cfg);
  abertos.push(hub.servidor);
  parar.push(hub.parar);
  cfg.web = H.web = await abrir(hub.servidor);

  const comandos = async (db: PGlite, papel: string | null, sql: string) => {
    try {
      return await db.exec(`${papel ? `set role ${papel};` : ""}${sql};${papel ? "reset role;" : ""}`);
    } catch (e) {
      await db.exec("rollback; reset role");
      throw e;
    }
  };
  // Só o dono da tabela tira um gatilho. No Supabase, uma extensão dá isso ao papel do painel; aqui ela não existe.
  const papelDe = (sql: string) => (/drop trigger/.test(sql) ? null : "instalador");
  const m: Maquina = {
    hub: { api: H.api, web: cfg.web, anon: "sb_p", servico: "sb_s" },
    sistema: { api: S.api, anon: "sb_p", servico: "sb_s" },
    chaveSistema: "chave-de-teste",
    segredoDoHub: "do-hub",
    segredoDoVigia: cfg.segredoDoVigia,
    portaDoSistema: porta,
    linhas: (banco, sql) =>
      (banco === "hub" ? H : S).db.transaction(async (tx) => {
        if (banco === "sistema") await tx.exec("set local role instalador");
        return (await tx.query<{ j: never[] }>(`select coalesce(json_agg(t), '[]') as j from (${sql}) t`)).rows[0]!.j;
      }),
    fazer: async (banco, sql) => void (await comandos(banco === "hub" ? H.db : S.db, banco === "hub" ? null : papelDe(sql), sql)),
    async arquivo(caminho, antes) {
      const sql = readFileSync(join(RAIZ, caminho), "utf8");
      const r = await comandos(S.db, papelDe(sql), `${antes ?? ""};${sql}`);
      const t = r.filter((x) => x.fields.length > 0).at(-1);
      await S.db.exec("reset hub.gancho_desligado");
      return (t?.rows ?? []).map((l) => t!.fields.map((f) => String((l as Record<string, unknown>)[f.name] ?? "")));
    },
    fazerComoDono: async (sql) => void (await S.db.exec(sql)),
    async configurar(o) {
      S.gancho = o.gancho ? "hub_login.gancho_token" : null;
      S.expostos = ["public", ...(o.exposto ? ["hub_login"] : [])];
    },
    async cadastrarHub() {
      await S.db.exec("insert into auth.custom_oauth_providers (identifier) values ('custom:hub')");
      return { ok: true, status: 200, mensagem: "" };
    },
    async descadastrarHub() {
      await S.db.exec("delete from auth.custom_oauth_providers");
      return 200;
    },
    links: async (endereco) => S.caixa.filter((c) => c.para === endereco),
    segurarContas: null,
    dormir: () => new Promise((ok) => setTimeout(ok, 5)),
  };
  estraga(m, S);
  return m;
}
const estados = (r: Resultado[]) => Object.fromEntries(r.map((x) => [x.id, x.estado]));
const SO_COM_DUAS_CONEXOES = ["2.ocupado", "2.gente_entrando"];
const calado = <T>(f: () => Promise<T>) => {
  const e = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {})];
  return f().finally(() => e.forEach((x) => x.mockRestore()));
};

describe("o ensaio do pacote, em memória", { timeout: 120_000 }, () => {
  it("anda do começo ao fim: tudo passa, menos o que pede duas conexões, que diz que não rodou", async () => {
    const r = await calado(async () => ensaiar(await maquina()));
    expect(r.map((x) => x.id)).toEqual(Object.keys(ITENS));
    const ruins = r.filter((x) => x.estado !== "passou" && !SO_COM_DUAS_CONEXOES.includes(x.id) && x.id !== "10.diagnostico");
    expect(ruins.map((x) => [x.id, x.estado, x.motivo, JSON.stringify(x.evidencia)?.slice(0, 1500)])).toEqual([]);
    for (const id of SO_COM_DUAS_CONEXOES) expect(r.find((x) => x.id === id)).toMatchObject({ estado: "nao_rodou" });
    expect(r.find((x) => x.id === "10.diagnostico")).toMatchObject({ estado: "parcial", motivo: expect.stringContaining("extensões do vigia") }); // o banco em memória não as tem
    expect(relatorio(r).saida).toBe(1); // no GitHub, "não rodou" deixa a execução vermelha
    expect(JSON.stringify(r)).not.toMatch(/\$2[aby]\$|ensaio-[0-9a-f]{24}/); // nem senha, nem embaralhado, na evidência
  });
  it("o Auth não chama o gancho: acusa, e o que depende dele não rodou", async () => {
    const e = estados(await calado(async () => ensaiar(await maquina((m, S) => {
      const de = m.configurar;
      m.configurar = async (o) => {
        await de(o);
        S.gancho = null;
      };
    }))));
    expect(e["1.gancho"]).toBe("falhou");
    expect(e["4.bate"]).toBe("falhou");
    for (const id of ["2.trava", "3.com_trava", "6.clube", "6.reserva", "7.retirada", "8.repor"]) expect(e[id], id).toBe("nao_rodou");
    expect(e["9.desinstala"]).toBe("passou"); // e ainda assim mede a saída
  });
  it("instalar mexe em algo do sistema: acusa", async () => {
    const e = estados(await calado(async () => ensaiar(await maquina((m, S) => {
      const de = m.arquivo;
      m.arquivo = async (c, antes) => {
        const r = await de(c, antes);
        if (c.includes("2-instalar")) await S.db.exec("revoke select on public.treinos from authenticated");
        return r;
      };
    }))));
    expect(e["2.instala"]).toBe("falhou");
    expect(e["3.sem_gancho"]).not.toBe("passou");
    expect(e["6.clube"]).toBe("nao_rodou");
  });
  it("a trava não segura e o gatilho das identidades some: acusa a retirada e a pessoa errada", async () => {
    const r = await calado(async () => ensaiar(await maquina((m, S) => {
      const de = m.cadastrarHub;
      m.cadastrarHub = async () => {
        await S.db.exec("alter policy hub_login_trava on public.treinos using (true); drop trigger if exists hub_vigiar_identidades on auth.identities");
        return de();
      };
    })));
    const e = estados(r);
    expect(e["6.botao_fechado"]).toBe("falhou");
    expect(relatorio(r).saida).toBe(1);
  });
  it("o ambiente que não sobe deixa tudo em 'não rodou', e nada em 'passou'", async () => {
    const r = await calado(async () => ensaiar(await maquina((m) => void (m.arquivo = async () => Promise.reject(new Error("caiu"))))));
    expect(new Set(r.map((x) => x.estado))).toEqual(new Set(["nao_rodou"]));
    expect(r).toHaveLength(Object.keys(ITENS).length);
  });
  it("o relatório: verde só com passou e parcial; vazio não é verde", () => {
    const x = (estado: Resultado["estado"]): Resultado => ({ id: "1.gancho", titulo: "t", estado });
    expect(relatorio([x("passou"), x("parcial")]).saida).toBe(0);
    for (const ruim of [[x("passou"), x("falhou")], [x("nao_rodou")], []]) expect(relatorio(ruim).saida).toBe(1);
    expect(relatorio([{ ...x("falhou"), motivo: "a | b\nc" }]).texto).toContain("| a / b c |");
  });
});

describe("o config.toml do sistema do ensaio", () => {
  const toml = readFileSync(join(RAIZ, "ensaio-padrao", "supabase", "config.toml"), "utf8");
  it("começa sem gancho e sem o esquema, e só as duas linhas mudam", () => {
    expect(comOpcoes(toml, { gancho: false, exposto: false })).toBe(toml);
    const mudou = comOpcoes(toml, { gancho: true, exposto: true }).split("\n").filter((l, i) => l !== toml.split("\n")[i]).map((l) => l.trim());
    expect(mudou).toEqual(['schemas = ["public", "graphql_public", "hub_login"]', "enabled = true"]);
    expect(comOpcoes(comOpcoes(toml, { gancho: true, exposto: true }), { gancho: false, exposto: false })).toBe(toml);
    expect(() => comOpcoes("", { gancho: true, exposto: true })).toThrow(/config\.toml/);
  });
  it("usa as portas do Sistema A, e aponta o gancho para hub_login", () => {
    expect(toml).toContain(`port = ${PORTAS.a.api}`);
    expect(toml).toContain('uri = "pg-functions://postgres/hub_login/gancho_token"');
  });
  it("os blocos que o ensaio busca no LEIA existem", () => {
    expect(blocoDoLeia("drop trigger")).toContain("hub_guardar_credencial");
    expect(blocoDoLeia("create trigger")).toContain("limpar_identidades_estranhas");
    expect(() => blocoDoLeia("isto não está lá")).toThrow();
  });
});

describe("o roteiro do GitHub", () => {
  const yml = readFileSync(join(RAIZ, ".github", "workflows", "ensaio-padrao.yml"), "utf8").replace(/\r\n/g, "\n");
  const poc = readFileSync(join(RAIZ, ".github", "workflows", "poc.yml"), "utf8").replace(/\r\n/g, "\n");
  const passos = yml.split(/\n {6}- /).slice(1);
  const passo = (t: string) => passos.find((p) => p.includes(t)) ?? expect.fail(`nenhum passo tem "${t}"`);
  const onde = (t: string) => (yml.includes(t) ? yml.indexOf(t) : expect.fail(`o roteiro não tem "${t}"`));
  it("só dispara à mão, só lê o repositório e não usa segredo do GitHub", () => {
    expect(yml).toMatch(/^on:\n {2}workflow_dispatch:\n\n/m);
    expect(yml).toMatch(/^permissions:\n {2}contents: read\n/m);
    expect(yml).not.toMatch(/secrets\.|\bpush:|\bpull_request:|\bschedule:|\$\{\{ inputs/);
  });
  it("nenhum passo repete chave nem nome, e todo comando npm existe", () => {
    const nomes = passos.map((p) => /^name: (.+)$/m.exec(p)?.[1]).filter(Boolean);
    expect(new Set(nomes).size).toBe(nomes.length);
    const scripts = Object.keys((JSON.parse(readFileSync(join(RAIZ, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts);
    for (const m of yml.matchAll(/npm run ([a-z-]+)/g)) expect(scripts).toContain(m[1]);
  });
  it("o endereço temporário é aberto do mesmo jeito do roteiro da prova, antes do Hub", () => {
    const trecho = (t: string) => t.slice(t.indexOf("      # Fonte oficial"), t.indexOf("      - name: Subir o Hub\n"));
    expect(trecho(yml).length).toBeGreaterThan(1000);
    expect(trecho(yml)).toBe(trecho(poc));
    for (const v of ["CLOUDFLARED_VERSAO", "CLOUDFLARED_SHA256"]) expect(new RegExp(`${v}: (.*)`).exec(yml)![1]).toBe(new RegExp(`${v}: (.*)`).exec(poc)![1]);
  });
  it("a saída do start não vai para o registro, e nada é publicado sem a limpeza", () => {
    const starts = yml.match(/supabase start .*/g)!;
    expect(starts).toHaveLength(2);
    for (const l of starts) expect(l).toContain("> /dev/null");
    expect(onde("npm run limpar-registros")).toBeLessThan(onde("actions/upload-artifact"));
    expect(yml).toContain("steps.limpeza.outcome == 'success'");
    expect(yml).not.toMatch(/resultados\/tunel/);
  });
  it("o preparo para cedo, o ensaio decide, e nenhum dos dois é perdoado", () => {
    for (const p of ["run: npm run preparar-padrao", "run: npm run ensaio-padrao"]) {
      expect(passo(p)).not.toContain("continue-on-error");
      expect(passo(p)).not.toMatch(/^\s*if:/m);
    }
    expect(onde("npm run preparar-padrao")).toBeLessThan(onde("PAPEL=hub nohup"));
    expect(onde("PAPEL=hub nohup")).toBeLessThan(onde("run: npm run ensaio-padrao"));
  });
  it("as portas do Hub e do sistema são reservadas no primeiro passo", () => {
    const faixas = [...passos[0]!.matchAll(/(\d{5})-(\d{5})/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
    for (const pasta of ["hub", "ensaio-padrao"]) for (const m of readFileSync(join(RAIZ, pasta, "supabase", "config.toml"), "utf8").matchAll(/^\w*port\s*=\s*(\d+)/gm)) if (Number(m[1]) >= 32768) expect(faixas.some(([a, b]) => Number(m[1]) >= a && Number(m[1]) <= b), m[1]).toBe(true);
  });
});
