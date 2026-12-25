// Ensaio da prova hospedada inteira, na ordem em que será feita, com o SQL e a função que vão para o projeto.
// Depois, cada proteção desligada: o resumo tem de acusar. O Auth aqui é de mentira (ver auth-de-mentira.ts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { MSG_CREDENCIAL, MSG_S2_SEM_PROTECAO, RAIZ } from "../../src/config.ts";
import { MSG, PESSOAS, lerAmbiente, tratar, type Etapa } from "../../prova-hospedada/funcao/index.ts";
import { bancoSemMigracao, migracao } from "../sql/apoio.ts";
import { SupabaseDeMentira } from "./auth-de-mentira.ts";

const sql = (nome: string) => readFileSync(join(RAIZ, "prova-hospedada", "sql", nome), "utf8").replace(/\r\n/g, "\n");
/** O pg_net não existe no PGlite: no ensaio, um substituto que só recebe o pedido. */
const REDE = "create schema if not exists net; create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ select 1::bigint $$;";
const TODOS = 22;

interface Mudancas {
  /** Troca feita na migração, para desligar uma proteção: [o que sai, o que entra]. */
  migracao?: [string, string];
  semGancho?: boolean;
  vidaDoCodigo?: number;
  parar?: Etapa;
  /** Planta um defeito antes de uma etapa. */
  antesDe?: Partial<Record<Etapa, (sb: SupabaseDeMentira, rodar: (e: Etapa) => Promise<void>) => Promise<void> | void>>;
}

async function ensaiar(m: Mudancas = {}): Promise<{ db: PGlite; sb: SupabaseDeMentira; linhas: Record<string, string>; repeticoes: Record<string, string | null>; texto: string }> {
  const db = await bancoSemMigracao();
  await db.exec(REDE);
  // O arquivo pode vir com quebra LF ou CRLF, conforme a máquina: a troca procura sempre em LF.
  const original = migracao("sistema-a").replace(/\r\n/g, "\n");
  const texto = m.migracao ? original.replace(m.migracao[0], () => m.migracao![1]) : original;
  if (m.migracao) expect(texto, "a troca não achou o trecho na migração").not.toBe(original);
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
    const plantar = m.antesDe?.[etapa];
    if (plantar) {
      delete m.antesDe![etapa]; // uma vez só: dentro dele a mesma etapa pode ser rodada
      await plantar(sb, rodar);
    }
    const r = await tratar(new Request("http://projeto.invalid/functions/v1/prova/rodar", { method: "POST", headers: { "x-prova": chave }, body: JSON.stringify({ etapa }) }), sb.amb, sb.buscar);
    expect(r.status).toBe(200);
  };
  await rodar("preparar");
  await rodar("entrada");
  await db.exec(sql("04-derrubar.sql"));
  await rodar("queda");
  await db.exec(sql("05-recriar.sql"));
  await rodar("volta");
  sb.agora += 7 * 60_000;
  await db.exec("update hub_protecao set valendo_desde = valendo_desde - interval '7 minutes'; update hub_quarentena set ate = ate - interval '7 minutes'");
  await rodar("fim");
  const r = await db.query<{ item: string; estado: string; repeticao: string | null; visto: unknown }>(sql("06-resumo.sql"));
  return { db, sb, linhas: Object.fromEntries(r.rows.map((l) => [l.item, l.estado])), repeticoes: Object.fromEntries(r.rows.map((l) => [l.item, l.repeticao])), texto: JSON.stringify(r.rows) };
}
/** `comErro`: etapas que deram erro e foram repetidas. Continuam à vista no resumo, uma linha cada. */
const tudoPassou = (linhas: Record<string, string>, texto: string, comErro: Etapa[] = []) => {
  expect(Object.keys(linhas).filter((i) => i.startsWith("etapa.")), texto).toEqual(comErro.map((e) => `etapa.${e}`));
  expect(Object.keys(linhas).length, texto).toBe(TODOS + comErro.length);
  expect(Object.entries(linhas).filter(([, e]) => e !== "passou"), texto).toEqual([]);
};

describe("o ensaio inteiro", () => {
  it("com tudo de pé, os 22 itens passam", async () => {
    const { linhas, texto } = await ensaiar();
    tudoPassou(linhas, texto);
  }, 20_000);
  it("gancho esquecido no painel: a entrada dá erro; liga, repete, e tudo passa, com a repetição registrada", async () => {
    const { linhas, repeticoes, texto } = await ensaiar({
      semGancho: true,
      antesDe: {
        entrada: async (sb, rodar) => {
          await rodar("entrada"); // sem o gancho: para no e1
          sb.ganchoLigado = true; // o dono liga; a etapa roda de novo
        },
      },
    });
    tudoPassou(linhas, texto, ["entrada"]);
    expect(texto).toContain("esta etapa deu erro e foi repetida até o fim");
    expect(repeticoes["e1.pessoa_certa"]).toBe("rodou 2 vezes, 1 com erro");
    expect(repeticoes["e3.primeira_ligacao"]).toBeNull();
  }, 20_000);
  it("cada etapa pode ser repetida, inclusive a de preparar, e continua passando", async () => {
    const duas = (e: Etapa) => ({ [e]: (_: SupabaseDeMentira, rodar: (x: Etapa) => Promise<void>) => rodar(e) });
    const { linhas, repeticoes, texto } = await ensaiar({ antesDe: { ...duas("preparar"), ...duas("entrada"), ...duas("queda"), ...duas("volta"), ...duas("fim") } });
    tudoPassou(linhas, texto);
    expect(repeticoes["p1.contas"]).toBe("rodou 2 vezes, 0 com erro");
  }, 30_000);
  it("a etapa final cedo demais dá erro com o motivo, e repetida na hora certa passa", async () => {
    const { linhas, texto } = await ensaiar({
      antesDe: {
        fim: async (sb, rodar) => {
          sb.agora -= 5 * 60_000;
          await rodar("fim");
          const r = await sb.db.query<{ m: string }>("select visto ->> 'motivo' as m from prova_resultado where item = 'etapa.fim'");
          expect(r.rows[0]!.m).toMatch(/cedo demais/);
          sb.agora += 5 * 60_000;
        },
      },
    });
    tudoPassou(linhas, texto, ["fim"]);
  }, 20_000);
  it("a etapa final tarde demais também não vale: 'erro', e o item do código não passa", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { fim: (sb) => void (sb.agora += 10 * 60_000) } });
    expect(linhas["etapa.fim"], texto).toBe("erro");
    expect(linhas["f1.codigo_guardado_venceu"]).toBe("não rodou");
    expect(texto).toContain("tarde demais");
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
    const { linhas } = await ensaiar({ migracao: ["select case\n    when a.v is null", "select case when true then 'de_pe'\n    when a.v is null"] });
    for (const i of ["q1.entrada_para", "q2.primeira_ligacao_para", "v1.nao_reabre_na_hora"]) expect(linhas[i], i).toBe("falhou");
  }, 20_000);
  it("sem a guarda da senha: a troca passa e o item falha", async () => {
    const { linhas } = await ensaiar({ migracao: ["if credencial_travada(new.id) then", "if false then"] });
    expect(linhas["e4.senha_antiga_nao_troca"]).toBe("falhou");
  }, 20_000);
  it("a pessoa errada não entrou, mas por outro motivo (o Auth não falou com o provedor): e2 é 'erro', não 'passou'", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { entrada: (sb) => void (sb.trocaExternaFalhaPara = PESSOAS.errada) } });
    expect(linhas["e2.pessoa_errada"]).toBe("erro");
    expect(texto).toContain("Unable to exchange external code");
    expect(linhas["q4.saida_vista_pelo_gatilho"]).toBe("erro"); // a identidade não nasceu: nada foi medido
  }, 20_000);
  it("o Auth diz que foi ao gravar a identidade, mas quem recusa não é o gatilho: e2 é 'erro'", async () => {
    const { linhas, texto } = await ensaiar({
      antesDe: {
        entrada: async (sb) => {
          // outra trava, mais cedo que a nossa pela ordem do nome, com outra mensagem
          await sb.db.exec(`create function outra() returns trigger language plpgsql as $$ begin if new.provider_id = '${PESSOAS.errada}' then raise exception 'outra trava'; end if; return new; end $$; create trigger aaa before insert on auth.identities for each row execute function outra()`);
        },
      },
    });
    expect(linhas["e2.pessoa_errada"]).toBe("erro");
    expect(texto).toContain("outro motivo: outra trava");
  }, 20_000);
  it("o banco não consegue apagar os códigos (a suspensão sai de 15 minutos): q4 e q5 falham", async () => {
    const { linhas, texto } = await ensaiar({ migracao: ["delete from auth.flow_state where user_id = p_user;", "raise exception 'sem permissão';"] });
    expect([linhas["q4.saida_vista_pelo_gatilho"], linhas["q5.sistema_tira_identidade"]], texto).toEqual(["falhou", "falhou"]);
  }, 20_000);
  it("o terceiro gatilho não faz nada: só q4 falha", async () => {
    const { linhas } = await ensaiar({ migracao: ["    perform saida_de_identidade(old.user_id, coalesce(old.provider_id", "    perform coalesce(false, coalesce(old.provider_id"] });
    expect([linhas["q4.saida_vista_pelo_gatilho"], linhas["q5.sistema_tira_identidade"]]).toEqual(["falhou", "passou"]);
  }, 20_000);
  it("o banco não consegue apagar as sessões: f4 falha", async () => {
    const { linhas } = await ensaiar({ migracao: ["    delete from auth.sessions where user_id = p_user;", "    raise exception 'sem permissão';"] });
    expect(linhas["f4.sistema_encerra_sessoes"]).toBe("falhou");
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
  it("repetir não apaga uma falha: 'falhou' fica, mesmo com 'passou' depois", async () => {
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
