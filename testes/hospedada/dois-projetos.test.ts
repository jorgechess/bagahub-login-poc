// Ensaio da prova com dois projetos, na ordem em que será feita, com o SQL e a função que vão para eles.
// Depois, cada proteção desligada e cada passo esquecido: o resumo tem de acusar.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { MSG_H4_SEM_ACESSO, RAIZ } from "../../src/config.ts";
import { MSG, tratar, type Etapa } from "../../prova-hospedada/dois-projetos/funcao/index.ts";
import { bancoSemMigracao, migracao } from "../sql/apoio.ts";
import { HUB, HubDeMentira, Rede, SISTEMA, SistemaDeMentira } from "./dois-de-mentira.ts";

const lf = (s: string) => s.replace(/\r\n/g, "\n");
const sql = (nome: string) => lf(readFileSync(join(RAIZ, "prova-hospedada", "dois-projetos", "sql", nome), "utf8"));
const TODOS = 18;
const ETAPAS: Etapa[] = ["preparar", "entrada", "ligacao", "recusas", "correcao", "retirada", "sumiu", "reserva"];
type Qual = "hub" | "sistema-a";
const ARQUIVO: Record<Qual, string> = { hub: "hub/supabase/migrations/20261224000001_hub.sql", "sistema-a": "sistema-a/supabase/migrations/20261224000001_sistema.sql" };
const md5 = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

/** Instala pelo 01-instalar.sql, com um "http" de mentira que devolve o arquivo local. */
async function instalar(qual: Qual, o: { texto?: string; status?: number } = {}): Promise<PGlite> {
  const db = await bancoSemMigracao();
  await db.exec("create schema extensions; create table extensions.pagina (status int, content text); create function extensions.http_set_curlopt(a text, b text) returns boolean language sql as $$ select true $$; create function extensions.http_get(u text) returns extensions.pagina language sql as $$ select p from extensions.pagina p $$");
  const original = lf(migracao(qual));
  await db.query("insert into extensions.pagina values ($1, $2)", [o.status ?? 200, o.texto ?? original]);
  await db.exec(sql("01-instalar.sql").replace(/create extension[^;]*;/, "").replace("'__MD5__'", `'${md5(original)}'`));
  return db;
}

interface Mudancas {
  mexer?: (m: { rede: Rede; hub: HubDeMentira; sistema: SistemaDeMentira }) => Promise<unknown> | unknown;
  antesDe?: Partial<Record<Etapa, (m: { rede: Rede; hub: HubDeMentira; sistema: SistemaDeMentira }, rodar: (e: Etapa) => Promise<void>) => Promise<unknown> | unknown>>;
}
async function ensaiar(m: Mudancas = {}) {
  const rede = new Rede();
  const [dbHub, dbSis] = await Promise.all([instalar("hub"), instalar("sistema-a")]);
  await dbSis.exec("create schema net; create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ select 1::bigint $$;");
  await dbHub.exec(sql("03-preparar-hub.sql").replaceAll("__SISTEMA__", SISTEMA));
  await dbSis.exec(sql("03-preparar-sistema.sql").replace("create extension if not exists pg_net with schema extensions;", "").replaceAll("__HUB__", HUB).replaceAll("__SISTEMA__", SISTEMA));
  const hub = (rede.hub = new HubDeMentira(dbHub));
  const sistema = (rede.sistema = new SistemaDeMentira(dbSis, rede));
  const tudo = { rede, hub, sistema };
  await m.mexer?.(tudo);
  const chave = (await dbSis.query<{ chave: string }>("select chave from prova_controle")).rows[0]!.chave;
  const porEtapa: Record<string, number> = {};
  const rodar = async (etapa: Etapa) => {
    rede.chamadasDeFuncao = 0;
    const r = await tratar(new Request(`${SISTEMA}/functions/v1/prova/rodar`, { method: "POST", headers: { "x-prova": chave }, body: JSON.stringify({ etapa }) }), sistema.amb, rede.buscar);
    expect(r.status).toBe(200);
    porEtapa[etapa] = rede.chamadasDeFuncao;
  };
  for (const e of ETAPAS) {
    if (e === "sumiu") rede.hubNoAr = false; // o dono apagou o projeto do Hub
    await m.antesDe?.[e]?.(tudo, rodar);
    await rodar(e);
  }
  const r = await dbSis.query<{ item: string; estado: string; repeticao: string | null; visto: unknown }>(sql("04-resumo.sql"));
  return { ...tudo, porEtapa, linhas: Object.fromEntries(r.rows.map((l) => [l.item, l.estado])), repeticoes: Object.fromEntries(r.rows.map((l) => [l.item, l.repeticao])), texto: JSON.stringify(r.rows, null, 1) };
}
const naoPassou = (l: Record<string, string>) => Object.entries(l).filter(([, e]) => e !== "passou").map(([i, e]) => `${i}=${e}`);
const T = 60_000;

describe("o ensaio inteiro com dois projetos", () => {
  it("com tudo de pé, os 18 itens passam, e nenhuma etapa chega perto do limite de chamadas entre funções", async () => {
    const { linhas, texto, porEtapa } = await ensaiar();
    expect(naoPassou(linhas), texto).toEqual([]);
    expect(Object.keys(linhas).length, texto).toBe(TODOS);
    expect(Math.max(...Object.values(porEtapa)), JSON.stringify(porEtapa)).toBeLessThan(20); // o limite é 30 por minuto
  }, T);
  it("cada etapa pode ser repetida", async () => {
    const duas = Object.fromEntries((["preparar", "sumiu", "reserva"] as Etapa[]).map((e) => [e, (_: unknown, rodar: (x: Etapa) => Promise<void>) => rodar(e)]));
    const { linhas, repeticoes, texto } = await ensaiar({ antesDe: duas });
    expect(naoPassou(linhas), texto).toEqual([]);
    expect(repeticoes["a1.hub_publica_descoberta"]).toBe("rodou 2 vezes, 0 com erro");
  }, T);
  it("recomeçar do zero depois de tudo rodado com o Hub no ar também passa", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { sumiu: async ({ rede }, rodar) => {
      rede.hubNoAr = true;
      for (const e of ETAPAS.slice(0, 6)) await rodar(e);
      rede.hubNoAr = false;
    } } });
    expect(naoPassou(linhas), texto).toEqual([]);
  }, T);
  it("um erro que a repetição resolveu continua à vista, com o motivo", async () => {
    const { linhas, repeticoes, texto } = await ensaiar({
      mexer: ({ hub }) => void (hub.ganchoLigado = false),
      antesDe: { entrada: async ({ hub }, rodar) => {
        hub.ganchoLigado = true;
        await rodar("preparar");
      } },
    });
    expect(naoPassou(linhas), texto).toEqual([]);
    expect(linhas["etapa.preparar"]).toBe("passou");
    expect(repeticoes["etapa.preparar"]).toBe("rodou 2 vezes, 1 com erro");
    expect(texto).toContain("o gancho do token do Hub não está ligado no painel");
  }, T);
  it("nenhum segredo aparece no resultado nem no que vai do Hub ao sistema", async () => {
    const { rede, hub, sistema, texto } = await ensaiar();
    const ler = async (db: PGlite) => (await db.query<{ v: string }>("select valor::text as v from prova_memoria")).rows.map((l) => l.v).join("\n");
    const guardado = `${await ler(hub.db)}\n${await ler(sistema.db)}`;
    const segredos = [...guardado.matchAll(/"(?:senha|segredo|segredoB|chaveDoSistema|segredoEntreEles|acesso|renovacao|d)": ?"([^"]+)"/g)].map((x) => x[1]!);
    expect(segredos.length).toBeGreaterThanOrEqual(10);
    expect(rede.passou.length).toBeGreaterThan(0);
    for (const s of segredos) {
      expect(texto).not.toContain(s);
      for (const p of rede.passou) expect(p).not.toContain(s);
    }
  }, T);
});

describe("passo esquecido no painel é 'erro', com o motivo; nunca 'passou' nem 'falhou'", () => {
  const casos: [string, Mudancas["mexer"], string, string][] = [
    ["o servidor OAuth do Hub", ({ hub }) => void (hub.servidorOAuth = false), "a2.segredos_cifrados", "O servidor OAuth está ligado no painel do Hub?"],
    ["o gancho do Hub", ({ hub }) => void (hub.ganchoLigado = false), "a4.gancho_do_hub_ligado", "não está ligado no painel"],
    ["o gancho do sistema", ({ sistema }) => void (sistema.ganchoLigado = false), "b1.entra_pelo_hub", "não está ligado no painel do sistema"],
    ["a ligação manual do sistema", ({ sistema }) => void (sistema.ligacaoManual = false), "c2.primeira_ligacao", "Allow manual linking"],
    ["a chave assimétrica do Hub", ({ hub }) => void (hub.assimetrica = false), "a1.hub_publica_descoberta", "sem chave assimétrica"],
  ];
  it.each(casos)("%s", async (_nome, mexer, item, motivo) => {
    const { linhas, texto } = await ensaiar({ mexer: mexer! });
    expect(["erro", "não rodou"], texto).toContain(linhas[item]);
    expect(texto).toContain(motivo);
    expect(Object.values(linhas), texto).not.toContain("falhou");
  }, T);
});

describe("proteção desligada é 'falhou'", () => {
  const troca = (db: PGlite, funcao: string, de: string | RegExp, para: string) =>
    db.query<{ d: string }>("select pg_get_functiondef($1::regproc) as d", [funcao]).then(async (r) => {
      const nova = lf(r.rows[0]!.d).replace(de, () => para);
      expect(nova, "a troca não achou o trecho").not.toBe(lf(r.rows[0]!.d));
      await db.exec(nova);
    });
  it("o gancho do Hub não olha o acesso: d2 e f2", async () => {
    const { linhas, texto } = await ensaiar({ mexer: ({ hub }) => troca(hub.db, "public.gancho_token", "return nega('Sem acesso a este sistema.');", "null;") });
    expect([linhas["d2.sem_acesso"], linhas["f2.nao_entra_de_novo"]], texto).toEqual(["falhou", "falhou"]);
  }, T);
  it("o gatilho das identidades deixa tudo passar: d1", async () => {
    const { linhas, texto } = await ensaiar({ mexer: ({ sistema }) => sistema.db.exec("create or replace function public.vigiar_identidades() returns trigger language plpgsql as $$ begin return new; end $$") });
    expect(linhas["d1.pessoa_errada"], texto).toBe("falhou");
  }, T);
  it("a tabela não olha a ligação nem o acesso: c2, e1 e f1", async () => {
    const { linhas, texto } = await ensaiar({ mexer: ({ sistema }) => sistema.db.exec("create or replace function public.acesso_valido() returns boolean language sql stable as $$ select true $$") });
    expect([linhas["c2.primeira_ligacao"], linhas["e1.correcao_de_ligacao_errada"], linhas["f1.retirada_chega"]], texto).toEqual(["falhou", "falhou", "falhou"]);
    expect(linhas["g1.reserva_mantem_quem_esta_dentro"]).toBe("erro"); // sem controle, a reserva não prova nada
  }, T);
  it("o token de identidade não confere com a chave publicada: b3", async () => {
    const { linhas, texto } = await ensaiar({ mexer: ({ hub }) => void (hub.assinaturaErrada = true) });
    expect(linhas["b3.outro_sistema_e_token_de_identidade"], texto).toBe("falhou");
  }, T);
  it("a retirada não some com a reserva: quem perdeu o acesso entra pela senha antiga, e g3 falha", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { reserva: async ({ sistema }) => {
      await sistema.db.exec("update hub_estado set ativo = true where not ativo");
    } } });
    expect(linhas["g3.retirada_nao_entra"], texto).toBe("falhou");
  }, T);
});

describe("recusa por outro motivo não vale", () => {
  it("o sistema não conseguiu falar com o Hub na vez da pessoa errada: d1 é 'erro'", async () => {
    const { linhas, texto } = await ensaiar({ mexer: ({ sistema }) => void (sistema.trocaFalhaPara = "beto_prova@contas.interno.test") });
    expect(linhas["d1.pessoa_errada"], texto).toBe("erro");
  }, T);
  it("o Hub ainda responde na etapa do sumiço: 'erro', e a reserva não é ligada", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { sumiu: ({ rede }) => void (rede.hubNoAr = true) } });
    expect([linhas["g1.reserva_mantem_quem_esta_dentro"], linhas["g2.ativa_entra_pela_reserva"]], texto).toEqual(["não rodou", "não rodou"]);
    expect(texto).toContain("o Hub ainda responde");
  }, T);
});

describe("as portas e a instalação", () => {
  it("sem o segredo, ninguém comanda o Hub, avisa o sistema nem dispara a prova", async () => {
    const { rede } = await ensaiar({ antesDe: { sumiu: ({ rede: r }) => void (r.hubNoAr = true) } });
    for (const url of [`${HUB}/functions/v1/prova/comando`, `${SISTEMA}/functions/v1/prova/aviso`, `${SISTEMA}/functions/v1/prova/rodar`]) {
      for (const headers of [{}, { "x-prova": "" }, { "x-prova": "undefined" }] as Record<string, string>[]) expect((await rede.buscar(url, { method: "POST", headers, body: "[]" })).status, url).toBe(401);
    }
    expect((await rede.buscar(`${HUB}/functions/v1/prova/rodar`, { method: "POST" })).status).toBe(404);
    expect((await rede.buscar(`${SISTEMA}/functions/v1/prova/comando`, { method: "POST" })).status).toBe(404);
  }, T);
  it("um byte diferente, ou página que não veio: para e nada fica instalado", async () => {
    for (const o of [{ texto: `${lf(migracao("hub"))} ` }, { status: 404 }]) await expect(instalar("hub", o)).rejects.toThrow(/PAREI/);
  }, T);
  it("os md5 escritos no 01-instalar.sql são os das migrações de hoje", () => {
    for (const q of ["hub", "sistema-a"] as const) expect(sql("01-instalar.sql")).toMatch(new RegExp(`${ARQUIVO[q].replace(/[.]/g, "\\.")}\\s+--\\s+__MD5__\\s+= ${md5(lf(migracao(q)))}`));
  });
  it.each(["hub", "sistema-a"] as const)("a conferência das funções bate (%s), e acusa função mudada, a mais e a menos", async (q) => {
    const db = await instalar(q);
    const conferir = async () => (await db.query<{ conferencia: string; diferentes: string | null }>(sql(q === "hub" ? "02-conferir-hub.sql" : "02-conferir-sistema.sql"))).rows[0]!;
    expect(await conferir()).toMatchObject({ conferencia: "passou", diferentes: null });
    await db.exec("create function public.intrusa() returns int language sql as $$ select 1 $$");
    expect(await conferir()).toMatchObject({ conferencia: "falhou", diferentes: expect.stringContaining("intrusa") });
    await db.exec("drop function public.intrusa(); create or replace function public.nega(mensagem text) returns jsonb language sql immutable as $$ select '{}'::jsonb $$");
    expect(await conferir()).toMatchObject({ conferencia: "falhou", diferentes: expect.stringContaining("nega") });
  }, T);
  it("a mensagem que a função procura é a do banco do Hub", () => {
    expect(MSG.semAcesso).toBe(MSG_H4_SEM_ACESSO);
    expect(migracao("hub")).toContain(MSG.semCadastro);
  });
});
