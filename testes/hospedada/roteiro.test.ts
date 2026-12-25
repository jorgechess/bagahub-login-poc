// Ensaio da prova hospedada inteira, na ordem em que será feita, com o SQL e a função que vão para o projeto.
// Depois, cada proteção desligada: o resumo tem de acusar. O Auth aqui é de mentira (ver auth-de-mentira.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { MSG_CREDENCIAL, MSG_S2_SEM_PROTECAO, RAIZ } from "../../src/config.ts";
import { MSG, lerAmbiente, tratar, type Etapa } from "../../prova-hospedada/funcao/index.ts";
import { bancoSemMigracao, migracao } from "../sql/apoio.ts";
import { SupabaseDeMentira } from "./auth-de-mentira.ts";

const sql = (nome: string) => readFileSync(join(RAIZ, "prova-hospedada", "sql", nome), "utf8").replace(/\r\n/g, "\n");
/** O pg_net não existe no PGlite: no ensaio, um substituto que só recebe o pedido. */
const REDE = "create schema if not exists net; create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ select 1::bigint $$;";
const TODOS = 19;

interface Mudancas {
  /** Troca feita na migração, para desligar uma proteção. */
  migracao?: (s: string) => string;
  semGancho?: boolean;
  vidaDoCodigo?: number;
  parar?: Etapa;
}

async function ensaiar(m: Mudancas = {}): Promise<{ db: PGlite; sb: SupabaseDeMentira; linhas: Record<string, string>; texto: string }> {
  const db = await bancoSemMigracao();
  await db.exec(REDE);
  const texto = (m.migracao ?? ((s: string) => s))(migracao("sistema-a"));
  await db.exec(sql("01-antes.sql"));
  await expect(db.exec(texto)).rejects.toThrow(/INSTALAÇÃO PARADA/); // a sabotagem
  await db.exec(sql("02-depois-da-parada.sql"));
  await db.exec(texto);
  await db.exec(sql("03-preparar.sql").replace("create extension if not exists pg_net with schema extensions;", "").replace("__ENDERECO__", "http://projeto.invalid"));
  const sb = new SupabaseDeMentira(db);
  sb.ganchoLigado = !m.semGancho;
  sb.vidaDoCodigo = m.vidaDoCodigo ?? sb.vidaDoCodigo;
  const chave = (await db.query<{ chave: string }>("select chave from prova_controle")).rows[0]!.chave;
  const rodar = async (etapa: Etapa) => {
    if (m.parar === etapa) return;
    const r = await tratar(new Request("http://projeto.invalid/functions/v1/prova/rodar", { method: "POST", headers: { "x-prova": chave }, body: JSON.stringify({ etapa }) }), sb.amb, sb.buscar);
    expect(r.status).toBe(200);
  };
  await rodar("preparar");
  await rodar("entrada");
  await db.exec(sql("04-derrubar.sql"));
  await rodar("queda");
  await db.exec(sql("05-recriar.sql"));
  await rodar("volta");
  sb.agora += 6.5 * 60_000;
  await db.exec("update hub_protecao set valendo_desde = valendo_desde - interval '6 minutes 30 seconds'");
  await rodar("fim");
  const r = await db.query<{ item: string; estado: string; visto: unknown }>(sql("06-resumo.sql"));
  return { db, sb, linhas: Object.fromEntries(r.rows.map((l) => [l.item, l.estado])), texto: JSON.stringify(r.rows) };
}

describe("o ensaio inteiro", () => {
  it("com tudo de pé, os 19 itens passam", async () => {
    const { linhas, texto } = await ensaiar();
    expect(linhas, texto).toEqual(Object.fromEntries(Object.keys(linhas).map((k) => [k, "passou"])));
    expect(Object.keys(linhas).length).toBe(TODOS);
  }, 20_000);
  it("nenhum token, senha ou chave aparece no resultado", async () => {
    const { db, texto } = await ensaiar();
    const guardado = await db.query<{ v: string }>("select valor::text as v from prova_memoria union all select chave::text from prova_controle");
    const segredos = guardado.rows.flatMap((l) => [...l.v.matchAll(/"(?:senha|acesso|renovacao|codigo|verificador)": ?"([^"]+)"/g)].map((x) => x[1]!).concat(/^[0-9a-f-]{36}$/.test(l.v) ? [l.v] : []));
    expect(segredos.length).toBeGreaterThanOrEqual(6);
    for (const s of segredos) expect(texto).not.toContain(s);
  }, 20_000);
});

describe("o ensaio acusa o que estiver errado", () => {
  it("o gancho não foi ligado no painel: erro com esse motivo, e o resto não vale como passou", async () => {
    const { linhas, texto } = await ensaiar({ semGancho: true });
    expect(linhas["e1.pessoa_certa"]).toBe("erro");
    expect(texto).toContain("o gancho do token não está ligado no painel");
    expect(linhas["e2.pessoa_errada"]).toBe("não rodou");
    expect(linhas["q1.entrada_para"]).toBe("falhou");
  }, 20_000);
  it("sem o falhar fechado: a queda e a volta falham", async () => {
    const { linhas } = await ensaiar({ migracao: (s) => s.replace("select case\n    when a.v is null", "select case when true then 'de_pe'\n    when a.v is null") });
    for (const i of ["q1.entrada_para", "q2.primeira_ligacao_para", "v1.nao_reabre_na_hora"]) expect(linhas[i], i).toBe("falhou");
  }, 20_000);
  it("sem a guarda da senha: a troca passa e o item falha", async () => {
    const { linhas } = await ensaiar({ migracao: (s) => s.replace("if credencial_travada(new.id) then", "if false then") });
    expect(linhas["e4.senha_antiga_nao_troca"]).toBe("falhou");
  }, 20_000);
  it("espera menor que a vida do código: o código guardado vira token e o item falha", async () => {
    const { linhas } = await ensaiar({ vidaDoCodigo: 3_600_000 });
    expect(linhas["f1.codigo_guardado_venceu"]).toBe("falhou");
  }, 20_000);
  it("etapa que não rodou aparece como 'não rodou'", async () => {
    const { linhas } = await ensaiar({ parar: "volta" });
    expect(linhas["v1.nao_reabre_na_hora"]).toBe("não rodou");
    expect(Object.keys(linhas).length).toBeGreaterThanOrEqual(TODOS);
  }, 20_000);
  it("item repetido: vale o pior; repetir não apaga uma falha", async () => {
    const { db } = await ensaiar();
    await db.exec("insert into prova_resultado (etapa, item, estado) values ('queda','q1.entrada_para','falhou'), ('queda','q1.entrada_para','passou')");
    const r = await db.query<{ item: string; estado: string }>(sql("06-resumo.sql"));
    expect(r.rows.find((l) => l.item === "q1.entrada_para")!.estado).toBe("falhou");
  }, 20_000);
});

describe("a função e o SQL", () => {
  it("sem a chave do banco, o roteiro não roda; caminho desconhecido é 404", async () => {
    const { sb } = await ensaiar();
    const pede = (chave: string | null) => tratar(new Request("http://x.invalid/prova/rodar", { method: "POST", headers: chave ? { "x-prova": chave } : {}, body: '{"etapa":"entrada"}' }), sb.amb, sb.buscar);
    expect((await pede(null)).status).toBe(401);
    expect((await pede("00000000-0000-4000-8000-000000000000")).status).toBe(401);
    expect((await tratar(new Request("http://x.invalid/prova/outra"), sb.amb, sb.buscar)).status).toBe(404);
  }, 20_000);
  it("lê as chaves nos nomes novos e nos antigos, e para se faltarem", () => {
    const de = (o: Record<string, string>) => lerAmbiente((n) => o[n]);
    expect(de({ SUPABASE_URL: "u", SUPABASE_PUBLISHABLE_KEYS: '{"default":"p"}', SUPABASE_SECRET_KEYS: '{"default":"s"}', SUPABASE_ANON_KEY: "velha" })).toEqual({ url: "u", publica: "p", secreta: "s" });
    expect(de({ SUPABASE_URL: "u", SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "r" })).toEqual({ url: "u", publica: "a", secreta: "r" });
    expect(() => de({ SUPABASE_URL: "u" })).toThrow(/não recebeu/);
  });
  it("as mensagens que a função procura são as do banco, e o gatilho recriado é o da migração", () => {
    expect(MSG.semProtecao).toBe(MSG_S2_SEM_PROTECAO);
    expect(MSG.credencial).toBe(MSG_CREDENCIAL);
    const m = migracao("sistema-a").replace(/\r\n/g, "\n");
    expect(m).toContain(`nega('${MSG.peloHub}.')`);
    const gatilho = (s: string) => /create trigger hub_vigiar_identidades[^;]*;/.exec(s)![0].replace(/\s+/g, " ");
    expect(gatilho(sql("05-recriar.sql"))).toBe(gatilho(m));
  });
});
