// Ensaio da prova com dois projetos, na ordem em que será feita, com o SQL e a função que vão para eles.
// Depois, cada proteção desligada e cada passo esquecido: o resumo tem de acusar.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { MSG_H4_SEM_ACESSO, RAIZ } from "../../src/config.ts";
import { MSG, tratar, type Etapa } from "../../prova-hospedada/dois-projetos/funcao/index.ts";
import { SOBE_UM_BANCO, bancoSemMigracao, migracao } from "../sql/apoio.ts";
import { HUB, HubDeMentira, Rede, SISTEMA, SistemaDeMentira } from "./dois-de-mentira.ts";

vi.setConfig({ testTimeout: SOBE_UM_BANCO.timeout }); // aqui cada ensaio sobe dois bancos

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
const vistoDe = async (s: SistemaDeMentira, item: string) => (await s.db.query<{ visto: Record<string, unknown> }>("select visto from prova_resultado where item = $1 order by id desc limit 1", [item])).rows[0]!.visto;
const T = 60_000;

describe("o ensaio inteiro com dois projetos", () => {
  it("com tudo de pé, os 18 itens passam, e nenhuma etapa chega perto do limite de chamadas entre funções", async () => {
    const { linhas, texto, porEtapa } = await ensaiar();
    expect(naoPassou(linhas), texto).toEqual([]);
    expect(Object.keys(linhas).length, texto).toBe(TODOS);
    expect(Math.max(...Object.values(porEtapa)), JSON.stringify(porEtapa)).toBeLessThan(20); // o limite é 30 por minuto
  }, T);
  it("f1, caminho a: o Auth fiel não acha a sessão apagada (400), o banco mostra a retirada, e os 18 passam", async () => {
    const { linhas, texto, sistema } = await ensaiar();
    const f1 = await vistoDe(sistema, "f1.retirada_chega");
    expect(f1.renovacao, texto).toBe(400);
    expect(f1.respostaDaRenovacao).toContain("Invalid Refresh Token: Refresh Token Not Found");
    expect(f1.recusaProvada).toMatch(/^a sessão foi apagada/);
    expect(f1.oBancoMostra).toEqual({ contaInativa: true, sessoesNoRegistro: 0 });
    expect(Object.values(linhas), texto).toEqual(Array(TODOS).fill("passou"));
  }, T);
  it("f1, caminho b: o banco não consegue apagar a sessão no Auth; o gancho recusa (403), e os 18 passam", async () => {
    const { linhas, texto, sistema } = await ensaiar({ antesDe: { retirada: ({ sistema: s }) => s.db.exec("create function sem_permissao() returns trigger language plpgsql as $$ begin raise exception 'sem permissão'; end $$; create trigger sem_permissao before delete on auth.sessions for each row execute function sem_permissao()") } });
    const f1 = await vistoDe(sistema, "f1.retirada_chega");
    expect(f1.renovacao, texto).toBe(403);
    expect(f1.recusaProvada).toMatch(/^o gancho recusou/);
    expect(Object.values(linhas), texto).toEqual(Array(TODOS).fill("passou"));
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

const troca = (db: PGlite, funcao: string, de: string | RegExp, para: string) =>
  db.query<{ d: string }>("select pg_get_functiondef($1::regproc) as d", [funcao]).then(async (r) => {
    const nova = lf(r.rows[0]!.d).replace(de, () => para);
    expect(nova, "a troca não achou o trecho").not.toBe(lf(r.rows[0]!.d));
    await db.exec(nova);
  });
const resp = (status: number, msg = "tropeço plantado") => new Response(JSON.stringify({ code: status, msg }), { status });
const pede = (url: URL, init: RequestInit, tipo: string, email = "") => url.origin === SISTEMA && url.searchParams.get("grant_type") === tipo && String(init.body).includes(email);
const B3 = "b3.outro_sistema_e_token_de_identidade";

describe("tropeço do serviço é 'erro', nunca 'passou' nem 'falhou'", () => {
  it.each([[503, "indisponível"], [429, "muitos pedidos"], [403, "outra recusa"], [503, "Sessão encerrada: sem acesso confirmado pelo Hub."]])("f1: a renovação depois da retirada responde %i (%s)", async (status, msg) => {
    let renovacoes = 0; // a primeira é o controle, antes de o time tirar o acesso
    const { linhas, texto } = await ensaiar({ antesDe: { retirada: ({ rede }) => void (rede.tropeco = (u, i) => (pede(u, i, "refresh_token") && ++renovacoes === 2 ? resp(status, msg) : null)) } });
    expect(linhas["f1.retirada_chega"], texto).toBe("erro");
    expect(texto).toContain(msg);
  }, T);
  const lista = (linhas: unknown[]) => new Response(JSON.stringify(linhas));
  const semProva: [string, (u: URL, i: RequestInit) => Response | null][] = [
    ["a conta segue ativa", (u) => (u.pathname.endsWith("/hub_estado") ? lista([{ ativo: true }]) : null)],
    ["o sistema não tem linha da conta", (u) => (u.pathname.endsWith("/hub_estado") ? lista([]) : null)],
    ["o estado da conta não foi lido (503)", (u) => (u.pathname.endsWith("/hub_estado") ? resp(503) : null)],
    ["o registro das sessões não foi lido (503)", (u) => (u.pathname.endsWith("/hub_sessao") ? resp(503) : null)],
  ];
  it.each(semProva)("f1: 400 de sessão que não existe, sem a prova no banco: %s", async (_nome, tropeco) => {
    const { linhas, texto, sistema } = await ensaiar({ antesDe: { retirada: ({ rede }) => void (rede.tropeco = tropeco), sumiu: ({ rede }) => void (rede.tropeco = null) } });
    expect((await vistoDe(sistema, "f1.retirada_chega")).renovacao, texto).toBe(400);
    expect(linhas["f1.retirada_chega"], texto).toBe("erro");
  }, T);
  it("f1: 400, com a sessão ainda no registro do sistema: 'erro'", async () => {
    const { linhas, texto, sistema } = await ensaiar({ antesDe: { retirada: ({ sistema: s }) => troca(s.db, "public.encerrar_sessoes", "delete from hub_sessao where user_id = p_user;", "") } });
    expect(await vistoDe(sistema, "f1.retirada_chega"), texto).toMatchObject({ renovacao: 400, oBancoMostra: { contaInativa: true, sessoesNoRegistro: 2 } }); // as duas entradas dela, b1 e b2
    expect(linhas["f1.retirada_chega"]).toBe("erro");
  }, T);
  it("f1: com a prova no banco, mas um 400 de outro motivo: 'erro'", async () => {
    let renovacoes = 0;
    const { linhas, texto } = await ensaiar({ antesDe: { retirada: ({ rede }) => void (rede.tropeco = (u, i) => (pede(u, i, "refresh_token") && ++renovacoes === 2 ? new Response(JSON.stringify({ code: 400, error_code: "validation_failed", msg: "Refresh token is not valid" }), { status: 400 }) : null)) } });
    expect(linhas["f1.retirada_chega"], texto).toBe("erro");
  }, T);
  it.each([429, 503, 400])("g2 e g3: o login pela reserva responde %i; repetida a etapa, os dois passam e o motivo fica à vista", async (status) => {
    const { linhas, texto, repeticoes } = await ensaiar({ antesDe: { reserva: async ({ rede, sistema }, rodar) => {
      rede.tropeco = (u, i) => (pede(u, i, "password") ? resp(status, "motivo do tropeço") : null);
      await rodar("reserva");
      const r = await sistema.db.query<{ estado: string }>("select estado from prova_resultado where item like 'g2%' or item like 'g3%'");
      expect(r.rows.map((l) => l.estado)).toEqual(["erro", "erro"]);
      rede.tropeco = null;
    } } });
    expect(naoPassou(linhas), texto).toEqual([]);
    expect(repeticoes["g2.ativa_entra_pela_reserva"]).toBe("rodou 2 vezes, 1 com erro");
    expect(texto).toContain("motivo do tropeço"); // o motivo do erro de um item continua no resumo
  }, T);
  it("g2: saiu token, mas nem a tabela sem trava foi lida: 'erro'", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { reserva: ({ rede }) => void (rede.tropeco = (u) => (/\/rest\/v1\/(registros|linha_de_base)$/.test(u.pathname) ? new Response("[]") : null)) } });
    expect(linhas["g2.ativa_entra_pela_reserva"], texto).toBe("erro");
  }, T);
  it("g1: a reserva não chegou a ligar: 'erro'", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { sumiu: ({ rede }) => void (rede.tropeco = (u, i) => (u.pathname.endsWith("/hub_reserva") && i.method === "PATCH" ? new Response(null, { status: 204 }) : null)) } });
    expect(linhas["g1.reserva_mantem_quem_esta_dentro"], texto).toBe("erro");
  }, T);
  it("g3: recusada, mas o sistema ainda a tem como ativa: o motivo é outro, e é 'erro'", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { reserva: async ({ rede, sistema }) => {
      await sistema.db.exec("update hub_estado set ativo = true where not ativo");
      rede.tropeco = (u, i) => (pede(u, i, "password", "ana_prova") ? resp(403, "Entre pelo Hub.") : null);
    } } });
    expect(linhas["g3.retirada_nao_entra"], texto).toBe("erro");
  }, T);
  const semConferir: [string, (m: { rede: Rede; hub: HubDeMentira }) => void, string][] = [
    ["a busca das chaves dá 503", ({ rede }) => void (rede.tropeco = (u) => (u.pathname.endsWith("/jwks.json") ? resp(503) : null)), "as chaves do Hub não vieram (503)"],
    ["a chave do token não está publicada", ({ hub }) => void (hub.cabecalho = { alg: "ES256", kid: "outra" }), "não está entre as publicadas"],
    ["o token veio em outro algoritmo", ({ hub }) => void (hub.cabecalho = { alg: "HS256", kid: "k1" }), "assinado em HS256"],
    ["não veio token de identidade", ({ rede, hub }) => void (rede.tropeco = (u, i) => ((hub.semIdentidade = u.pathname.endsWith("/comando") && String(i.body).includes('"cliente":"b"') ? true : hub.semIdentidade), null)), "não veio token de identidade"],
  ];
  it.each(semConferir)("b3: %s", async (_nome, plantar, motivo) => {
    const { linhas, texto } = await ensaiar({ antesDe: { entrada: plantar } });
    expect(linhas[B3], texto).toBe("erro");
    expect(texto).toContain(motivo);
  }, T);
  it("d2 e f2: o Hub tropeça, mesmo com a mensagem certa no corpo: 'erro'", async () => {
    const plantar = ({ rede }: { rede: Rede }) => void (rede.tropeco = (u) => (u.origin === HUB && u.pathname.endsWith("/oauth/token") ? resp(503, "Sem acesso a este sistema.") : null));
    const { linhas, texto } = await ensaiar({ antesDe: { recusas: plantar, correcao: ({ rede }) => void (rede.tropeco = null), retirada: plantar } });
    expect([linhas["d2.sem_acesso"], linhas["f2.nao_entra_de_novo"]], texto).toEqual(["erro", "erro"]);
  }, T);
  it("c1: a etapa repetida sozinha, com a conta já ligada ou o consentimento já dado, não vira 'falhou'", async () => {
    const { linhas, texto, repeticoes } = await ensaiar({ antesDe: {
      ligacao: async ({ hub }, rodar) => {
        await hub.db.exec("insert into auth.oauth_consents (user_id, client_id) select u.id, s.client_id from auth.users u, sistemas s where u.email = 'beto_real@contas.interno.test' and s.id = 'a'");
        await rodar("ligacao"); // o consentimento já tinha sido dado: o "não" nem é perguntado, e a conta se liga
        await rodar("preparar"); // o que o roteiro manda fazer
        await rodar("entrada");
      },
      recusas: (_, rodar) => rodar("ligacao"), // a conta já está ligada
    } });
    expect(repeticoes["etapa.ligacao"], texto).toBe("rodou 3 vezes, 2 com erro");
    expect(texto).toContain("já está ligada, de uma vez anterior");
    expect(texto).toContain("nem foi perguntado");
    expect(Object.values(linhas), texto).not.toContain("falhou");
  }, T);
  it("um tropeço em qualquer chamada, de qualquer etapa, nunca vira 'falhou', nem 'passou' no item que a fez", async () => {
    // Um ambiente só. Para cada etapa e cada chamada dela: tudo de novo até ali, e um 503 naquela chamada.
    // O item que fez a chamada é o primeiro anotado depois dela.
    let falhas: unknown[] = [];
    let varridas = 0;
    const passaram = new Set<string>();
    const varrer = async ({ rede, sistema }: { rede: Rede; sistema: SistemaDeMentira }, rodar: (e: Etapa) => Promise<void>, etapas: Etapa[], antes: (e: Etapa) => Etapa[]) => {
      for (const e of etapas) {
        for (let n = 1; ; n++) {
          for (const a of antes(e)) await rodar(a);
          let vez = 0;
          let anotados = 0;
          let tropecou: { chamada: string; antes: number } | null = null;
          const ultimo = (await sistema.db.query<{ id: number }>("select coalesce(max(id), 0)::int as id from prova_resultado")).rows[0]!.id;
          rede.tropeco = (u, i) => {
            if (u.pathname.endsWith("/prova_controle")) return null;
            if (u.pathname.endsWith("/prova_resultado")) {
              anotados++;
              return null;
            }
            if (++vez !== n) return null;
            const gesto = u.pathname.endsWith("/comando") ? ` ${(JSON.parse(String(i.body)) as { acao: string }[]).map((g) => g.acao).join("+")}` : "";
            tropecou = { chamada: `${i.method ?? "GET"} ${u.origin === HUB ? "hub" : "sistema"}${u.pathname.replace(/[0-9a-f-]{36}/g, "*")}${gesto}`, antes: anotados };
            return resp(n % 2 ? 503 : 429);
          };
          await rodar(e);
          rede.tropeco = null;
          if (vez < n) break;
          varridas++;
          const { chamada, antes: quantos } = tropecou as unknown as { chamada: string; antes: number };
          const novos = (await sistema.db.query<{ item: string; estado: string; atencao: boolean }>("select item, estado, coalesce(visto ? 'ATENCAO', false) as atencao from prova_resultado where id > $1 order by id", [ultimo])).rows;
          const item = novos[quantos];
          if (item?.estado === "passou") passaram.add(`${item.item} <- ${chamada}${item.atencao ? " (com ATENCAO)" : ""}`);
        }
      }
      falhas = falhas.concat((await sistema.db.query("select item, visto from prova_resultado where estado = 'falhou'")).rows);
    };
    await ensaiar({ antesDe: {
      sumiu: async (m, rodar) => {
        m.rede.hubNoAr = true;
        await varrer(m, rodar, ETAPAS.slice(0, 6), (e) => ETAPAS.slice(0, ETAPAS.indexOf(e)));
        for (const e of ETAPAS.slice(0, 6)) await rodar(e);
        m.rede.hubNoAr = false;
        await varrer(m, rodar, ["sumiu"], () => []);
      },
      reserva: (m, rodar) => varrer(m, rodar, ["reserva"], () => []),
    } });
    expect(falhas).toEqual([]);
    // Os únicos "passou" com tropeço no caminho, um por um. Qualquer outro que apareça aqui é indevido.
    expect([...passaram].sort()).toEqual([
      // A troca feita pelo Auth do sistema tropeçou: ele diz a mesma frase para todo motivo, então o item não a usa
      // como prova. Quem prova é a segunda troca, em que o Hub respondeu "Sem acesso a este sistema".
      "d2.sem_acesso <- POST hub/auth/v1/oauth/token",
      // A pergunta sobre a revogação do consentimento não decide o f2, e o tropeço dela aparece como ATENCAO.
      "f2.nao_entra_de_novo <- GET hub/rest/v1/prova_memoria (com ATENCAO)",
      "f2.nao_entra_de_novo <- GET sistema/rest/v1/prova_memoria (com ATENCAO)",
      "f2.nao_entra_de_novo <- POST hub/auth/v1/oauth/token",
      "f2.nao_entra_de_novo <- POST hub/functions/v1/prova/comando revogacao_funciona (com ATENCAO)",
      "f2.nao_entra_de_novo <- POST hub/rest/v1/rpc/revogar_consentimento (com ATENCAO)",
      // O Hub já foi apagado: um 503 no lugar dele é só outra cara de "não respondeu".
      "g1.reserva_mantem_quem_esta_dentro <- POST hub/rest/v1/rpc/ping_sistema",
      "g2.ativa_entra_pela_reserva <- POST hub/rest/v1/rpc/ping_sistema",
    ]);
    expect(varridas).toBeGreaterThan(100);
  }, 600_000);
});

describe("proteção desligada é 'falhou'", () => {
  it("f1: a sessão de quem perdeu o acesso renova", async () => {
    // Para renovar, a sessão tem de sobrar no Auth e o gancho tem de deixar: são duas proteções, e caem as duas.
    const { linhas, texto } = await ensaiar({ antesDe: { retirada: async ({ sistema }) => {
      await troca(sistema.db, "public.gancho_token", "if metodo = 'token_refresh' then", "if metodo = 'token_refresh' then return com_marca;");
      await troca(sistema.db, "public.encerrar_sessoes", "delete from auth.sessions where user_id = p_user;", "null;");
    } } });
    expect(linhas["f1.retirada_chega"], texto).toBe("falhou");
  }, T);
  it("g2: o gancho recusa a pessoa ativa; ou ela entra e a trava não a deixa ler", async () => {
    const recusada = await ensaiar({ antesDe: { reserva: ({ sistema }) => sistema.db.exec("update hub_estado set ativo = false") } });
    expect(recusada.linhas["g2.ativa_entra_pela_reserva"], recusada.texto).toBe("falhou");
    const naoLe = await ensaiar({ antesDe: { reserva: ({ sistema }) => sistema.db.exec("create or replace function public.acesso_valido() returns boolean language sql stable as $$ select false $$") } });
    expect(naoLe.linhas["g2.ativa_entra_pela_reserva"], naoLe.texto).toBe("falhou");
  }, T);
  it("g1: com a reserva ligada, a trava não deixa ler", async () => {
    const { linhas, texto } = await ensaiar({ antesDe: { sumiu: ({ sistema }) => sistema.db.exec("create or replace function public.acesso_valido() returns boolean language sql stable as $$ select false $$") } });
    expect(linhas["g1.reserva_mantem_quem_esta_dentro"], texto).toBe("falhou");
  }, T);
  it("d2 e f2: o Hub dá token a quem não tem acesso, mesmo sem token de identidade", async () => {
    const { linhas, texto } = await ensaiar({
      mexer: ({ hub }) => troca(hub.db, "public.gancho_token", "return nega('Sem acesso a este sistema.');", "null;"),
      antesDe: { recusas: ({ hub }) => void (hub.semIdentidade = true), correcao: ({ hub }) => void (hub.semIdentidade = false), retirada: ({ hub }) => void (hub.semIdentidade = true) },
    });
    expect([linhas["d2.sem_acesso"], linhas["f2.nao_entra_de_novo"]], texto).toEqual(["falhou", "falhou"]);
    expect(texto).toContain("sem token de identidade");
  }, T);
  it("o banco do Hub não consegue revogar o consentimento: f2 segue 'passou', com o aviso à vista", async () => {
    const boa = await ensaiar();
    expect(boa.texto).not.toContain("ATENCAO");
    const { linhas, texto } = await ensaiar({ mexer: ({ hub }) => troca(hub.db, "public.revogar_consentimento", /update auth\.oauth_consents/, "raise exception 'sem permissão'; update auth.oauth_consents") });
    expect(linhas["f2.nao_entra_de_novo"], texto).toBe("passou");
    expect(texto).toContain("ATENCAO");
    expect(texto).toMatch(/"consentimentoPedidoDeNovo": false/);
    expect(texto).toMatch(/"oBancoDoHubConsegueRevogar": false/);
  }, T);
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
