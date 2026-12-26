// O ensaio da vigilância hospedada, na ordem em que será feito, com o SQL e a função que vão para os projetos. Depois, cada
// passo esquecido, cada tropeço do serviço e cada proteção quebrada: o resumo tem de acusar do jeito certo.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { ESPERA_S, ETAPAS, tratar } from "../../prova-hospedada/vigilancia/funcao/index.ts";
import { FUNCOES, juntar } from "../../src/prova/juntar.ts";
import { Mundo, ORDEM, SISTEMA, arquivo, instalar, md5, percorrer, projetoVazio, sql } from "./vigilancia-de-mentira.ts";

const T = 240_000;
vi.setConfig({ testTimeout: T });
const TODOS = 24;
let m: Mundo;
const novo = async () => {
  m = await Mundo.criar();
  vi.stubGlobal("fetch", m.buscar);
  return m;
};
const naoPassou = (e: Record<string, string>) => Object.entries(e).filter(([, x]) => x !== "passou").map(([i, x]) => `${i}=${x}`);
const falhas = (e: Record<string, string>) => Object.entries(e).filter(([, x]) => x === "falhou").map(([i]) => i);
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("o ensaio inteiro", () => {
  it("com tudo de pé, os 24 itens passam; nenhum segredo sai; o fim apaga tudo; ninguém chega perto do limite de chamadas", async () => {
    await novo();
    const chamadas: Record<string, number> = {};
    await percorrer(m, { antes: Object.fromEntries(ORDEM.map(([e]) => [e, () => void (chamadas[e] = 0)])) });
    const { estados, texto } = await m.resumo();
    expect(naoPassou(estados), texto).toEqual([]);
    expect(Object.keys(estados).length, texto).toBe(TODOS);

    // Os tempos medidos são os do desenho.
    const c2 = await m.visto("c2.retirada_com_aviso_perdido");
    expect(c2.parouDeLer_s).toBeGreaterThanOrEqual(230);
    expect(c2.parouDeLer_s).toBeLessThanOrEqual(260);
    expect((await m.visto("c1.retirada_avisada")).parouDeLer_s).toBeLessThanOrEqual(60);
    expect((await m.visto("e1.reserva_liga_sozinha")).segundos).toBeLessThanOrEqual(150);
    // O Hub ouve do sistema a volta ANTERIOR: o prazo dele começa uma volta antes, e o aviso sai a partir dos 90 segundos.
    expect((await m.visto("g1.vigia_do_sistema_parado")).segundos).toBeGreaterThan(80);
    expect((await m.visto("g2.vigia_do_hub_parado")).segundos).toBeGreaterThan(110);

    // Nenhum segredo no resultado, nos avisos, nos marcos nem no que viajou entre as funções.
    const ler = async (lado: "hub" | "sistema") => {
      const mem = (await m.db[lado].query<{ v: string }>("select valor::text v from prova_memoria")).rows.map((x) => x.v).join("\n");
      const con = (await m.db[lado].query<{ chave: string; vigia_segredo: string }>("select chave::text, vigia_segredo from prova_controle")).rows[0]!;
      return [...[...mem.matchAll(/"(?:senha|acesso|renovacao|d)": ?"([^"]+)"/g)].map((x) => x[1]!), con.chave, con.vigia_segredo];
    };
    const segredos = [...(await ler("hub")), ...(await ler("sistema"))];
    expect(segredos.length).toBeGreaterThan(10);
    const guardado = JSON.stringify((await m.db.sistema.query("select visto from prova_resultado")).rows) + JSON.stringify((await m.db.sistema.query("select * from prova_aviso")).rows) + JSON.stringify((await m.db.sistema.query("select * from prova_marco")).rows);
    // As senhas dos inventados vão ao Hub no comando que os cria: é o único segredo que viaja, por https, e nunca num endereço.
    const publica = m.viajou.filter((v) => v.startsWith(`${SISTEMA}/functions/v1/ensaio/publica`)).join();
    for (const s of segredos) {
      expect(guardado).not.toContain(s);
      expect(publica).not.toContain(s);
      expect(m.viajou.some((v) => v.split(" ")[0]!.includes(s))).toBe(false);
    }

    // Terminar: nada agendado, nada no cofre, e as portas não abrem.
    for (const lado of ["hub", "sistema"] as const) {
      const r = await m.db[lado].exec(sql("04-encerrar.sql"));
      expect(r.at(-1)!.rows[0]).toEqual({ tarefas: 0, segredos: 0, memoria: 0 });
    }
    expect((await m.buscar(`${SISTEMA}/functions/v1/ensaio/vigia`, { method: "POST" })).status).toBe(503);
    expect(Object.keys((await m.resumo()).estados).length).toBe(TODOS);
  });
  it("nenhuma etapa faz mais de 20 chamadas de função para função (o limite é 30 por minuto)", async () => {
    await novo();
    for (const [e, espera] of ORDEM.slice(0, 5)) {
      await m.rodar(e);
      expect(m.chamadasDeFuncao, e).toBeLessThan(20);
      await m.andar(espera);
    }
  });
  it("as esperas do roteiro cobrem as que a função exige; antes da hora, fora de ordem ou de novo, a etapa diz isso e não mede nada", async () => {
    ORDEM.slice(1).forEach(([e], i) => expect(ORDEM[i]![1], e).toBeGreaterThanOrEqual(ESPERA_S[e]));
    expect([...ORDEM.map(([e]) => e), "fim"]).toEqual([...ETAPAS]);
    await novo();
    await m.rodar("retirada");
    expect((await m.visto("etapa.retirada")).motivo).toContain("falta a etapa anterior");
    await m.rodar("preparar");
    await m.andar(30);
    await m.rodar("pessoas");
    expect((await m.visto("etapa.pessoas")).motivo).toContain("cedo demais");
    await m.andar(160);
    await m.rodar("pessoas");
    await m.rodar("pessoas");
    expect((await m.visto("etapa.pessoas")).motivo).toContain("já terminou");
    const { estados, texto } = await m.resumo();
    expect(falhas(estados), texto).toEqual([]);
    expect(estados["b1.vigias_acordam_sozinhos"], texto).toBe("passou");
    expect(estados["c1.retirada_avisada"]).toBe("não rodou");
  });
});

describe("passo esquecido é 'erro', com o motivo, e a repetição resolve", () => {
  const NEUTRO = "create or replace function public.gancho_token(event jsonb) returns jsonb language sql as $$ select jsonb_build_object('claims', event -> 'claims') $$";
  it("no painel (gancho e ligação manual) e na publicação: a preparar diz os três de uma vez, e nada mais começa", async () => {
    await novo();
    const gancho = (await m.db.sistema.query<{ d: string }>("select pg_get_functiondef('public.gancho_token(jsonb)'::regprocedure) d")).rows[0]!.d;
    await m.db.sistema.exec(NEUTRO);
    m.ligacaoManual = false;
    m.vigiaPublicada = false;
    await m.rodar("preparar");
    let r = await m.resumo();
    expect([r.estados["a1.funcao_do_vigia_publicada"], r.estados["a2.gancho_ligado"], r.estados["a3.ligacao_manual_ligada"]], r.texto).toEqual(["erro", "erro", "erro"]);
    for (const t of ['publicar nos dois projetos, com verify_jwt desligado', "o gancho do token não está ligado no painel do sistema", "não está ligado no painel do sistema"]) expect(r.texto).toContain(t);
    expect(falhas(r.estados)).toEqual([]);
    expect((await m.db.hub.query("select 1 from pessoas")).rows.length).toBe(0);
    await m.db.sistema.exec(gancho);
    m.ligacaoManual = m.vigiaPublicada = true;
    await m.rodar("preparar");
    r = await m.resumo();
    expect(["a1.funcao_do_vigia_publicada", "a2.gancho_ligado", "a3.ligacao_manual_ligada"].map((i) => r.estados[i]), r.texto).toEqual(["passou", "passou", "passou"]);
    expect(r.texto).toContain("rodou 2 vezes, 1 com erro");
  });
  it("a tarefa agendada de um projeto não foi ligada: b1 é 'erro', e a etapa seguinte não começa", async () => {
    await novo();
    await m.rodar("preparar");
    await m.db.sistema.exec("update cron.job set active = false where jobname = 'hub-vigia'");
    await m.andar(190);
    await m.rodar("pessoas");
    const { estados, texto } = await m.resumo();
    expect(estados["b1.vigias_acordam_sozinhos"], texto).toBe("erro");
    expect(falhas(estados)).toEqual([]);
    expect((await m.db.sistema.query("select 1 from prova_marco where o_que = 'retirada'")).rows.length).toBe(0);
  });
  it("desinstalar antes de 1 hora não muda nada; e medir o fim sem desinstalar é 'erro'", async () => {
    await novo();
    await percorrer(m, { ate: "vigia_sistema" });
    await expect(m.desinstalar()).rejects.toThrow(/DESINSTALAÇÃO PARADA.*passo 4/);
    await m.rodar("fim");
    expect((await m.visto("etapa.fim")).motivo).toContain("falta desinstalar");
    expect(falhas((await m.resumo()).estados)).toEqual([]);
  });
  it("um item que não sai do erro não prende o resto: com 'seguir', a parte seguinte começa, e ele continua em erro", async () => {
    await novo();
    await percorrer(m, { ate: "volta" });
    m.ligacaoManual = false; // alguém desligou a opção no meio
    await m.rodar("volta");
    expect((await m.visto("etapa.volta")).motivo).toContain("Repita esta etapa");
    await m.rodar("volta", true);
    await m.andar(220);
    await percorrer(m, { de: "vigia_sistema" });
    const { estados, texto } = await m.resumo();
    expect(naoPassou(estados), texto).toEqual(["f1.identidade_nao_sai=erro"]);
  });
  it("recomeçar pela preparar no meio de tudo (Hub cortado, vigia parado, proteção caída) volta ao começo e passa", async () => {
    await novo();
    await percorrer(m, { ate: "reserva" }); // o Hub está "fora"
    await m.db.sistema.exec("select prova_vigia(false), prova_proteger(true)");
    await percorrer(m);
    const { estados, texto } = await m.resumo();
    expect(naoPassou(estados), texto).toEqual([]);
  });
});

describe("tropeço do serviço nunca vira 'falhou'", () => {
  it("um 503 ou 429 em cada chamada, de cada medida, uma por vez; e o item que a fez só passa nos casos listados", async () => {
    await novo();
    const passaram = new Set<string>();
    const porEtapa: Record<string, number> = {};
    const varrer = async (etapa: (typeof ETAPAS)[number]) => {
      m.amb.sistema.soMedir = true;
      const dormir = m.amb.sistema.dormir!;
      m.amb.sistema.dormir = async () => m.escoar(); // sem deixar o tempo correr
      for (let n = 1; ; n++) {
        let vez = 0;
        let anotados = 0;
        let onde: { chamada: string; antes: number } | null = null;
        const ultimo = (await m.db.sistema.query<{ id: number }>("select coalesce(max(id), 0)::int id from prova_resultado")).rows[0]!.id;
        m.tropeco = (u, i) => {
          if (u.pathname.endsWith("/prova_controle") || u.pathname.endsWith("/rodar")) return null;
          if (u.pathname.endsWith("/prova_resultado")) {
            anotados++;
            return null;
          }
          if (++vez !== n) return null;
          onde = { chamada: `${i.method ?? "GET"} ${u.origin.includes("hub") ? "hub" : "sistema"}${u.pathname.replace(/[0-9a-f-]{36}/g, "*")}`, antes: anotados };
          return new Response(JSON.stringify({ code: n % 2 ? 503 : 429, msg: "tropeço plantado" }), { status: n % 2 ? 503 : 429 });
        };
        await m.rodar(etapa);
        m.tropeco = null;
        if (vez < n) break;
        porEtapa[etapa] = n;
        const { chamada, antes } = onde as unknown as { chamada: string; antes: number };
        const novos = (await m.db.sistema.query<{ item: string; estado: string }>("select item, estado from prova_resultado where id > $1 order by id", [ultimo])).rows;
        if (novos[antes]?.estado === "passou") passaram.add(`${novos[antes].item} <- ${chamada}`);
      }
      m.amb.sistema.soMedir = false;
      m.amb.sistema.dormir = dormir;
      expect((await m.db.sistema.query("select item, visto from prova_resultado where estado = 'falhou'")).rows, etapa).toEqual([]);
    };
    await percorrer(m, { ate: "limites", antes: Object.fromEntries(ORDEM.slice(1).map(([e]) => [e, () => varrer(e)])) });
    await varrer("limites");
    await m.rodar("limites");
    await m.passar(3600);
    await m.desinstalar();
    await varrer("fim");
    await m.rodar("fim");
    const { estados, texto } = await m.resumo(); // depois de todos os tropeços, cada etapa repetida termina bem
    expect(naoPassou(estados), texto).toEqual([]);
    for (const [e, minimo] of Object.entries({ pessoas: 15, retirada: 15, reserva: 15, volta: 12, vigia_sistema: 8, vigia_hub: 8, protecao: 5, limites: 60, fim: 8 })) expect(porEtapa[e], e).toBeGreaterThanOrEqual(minimo);
    expect([...passaram].sort()).toEqual([]);
  });
});

describe("proteção quebrada é 'falhou'", () => {
  it("o banco não consegue gravar o bloqueio: d1 e d2", async () => {
    await novo();
    await m.db.sistema.exec("create function sem_permissao() returns trigger language plpgsql as $$ begin if new.banned_until is distinct from old.banned_until then new.banned_until := old.banned_until; end if; return new; end $$; create trigger zz_sem_permissao before update on auth.users for each row execute function sem_permissao()");
    await percorrer(m, { ate: "reserva" });
    const { estados, texto } = await m.resumo();
    expect([estados["d1.banco_grava_o_bloqueio"], estados["d2.bloqueio_sozinho_basta"]], texto).toEqual(["falhou", "falhou"]);
  });
  it("a trava não olha a hora da última conferência: quem teve o aviso perdido lê para sempre, e c2 falha", async () => {
    await novo();
    await percorrer(m, { ate: "retirada", antes: { pessoas: async () => {
      const d = (await m.db.sistema.query<{ d: string }>("select pg_get_functiondef('public.acesso_valido_de_quem_virou()'::regprocedure) d")).rows[0]!.d;
      await m.db.sistema.exec(d.replace("interval '240 seconds'", "interval '2400 seconds'"));
    } } });
    await m.rodar("retirada");
    const { estados, texto } = await m.resumo();
    expect(estados["c2.retirada_com_aviso_perdido"], texto).toBe("falhou");
    expect(estados["c1.retirada_avisada"], texto).toBe("passou");
  });
  it("a reserva não liga, e os avisos não chegam: depois de 5 minutos, e1 e e2 falham", async () => {
    await novo();
    await percorrer(m, { ate: "retirada" });
    await m.rodar("retirada");
    m.avisosNoAr = false;
    await m.db.sistema.exec("create or replace function public.queda_falhou(p_vez uuid) returns jsonb language sql as $$ select jsonb_build_object('falhas', 9, 'fora', true, 'reserva_ligada', false) $$");
    await m.andar(320);
    await m.rodar("reserva");
    const { estados, texto } = await m.resumo();
    expect([estados["e1.reserva_liga_sozinha"], estados["e2.queda_avisada"]], texto).toEqual(["falhou", "falhou"]);
    expect(estados["e3.ativa_entra_na_reserva"], texto).toBe("erro"); // sem a reserva não há o que medir
  });
  it("aviso forjado por alguém de fora não conta: o banco do vigia não o confirma", async () => {
    await novo();
    await percorrer(m, { ate: "vigia_sistema" });
    await m.db.hub.exec("delete from hub_vigia_problema; update prova_controle set vigia_segredo = vigia_segredo");
    await m.db.sistema.exec("delete from prova_aviso");
    await m.buscar(`${SISTEMA}/functions/v1/ensaio/avisos`, { method: "POST", body: JSON.stringify({ quem: "vigia do Hub", texto: "forjado", itens: [{ chave: "vigia_sistema:a", tipo: "problema" }] }) });
    await m.rodar("vigia_sistema");
    expect((await m.resumo()).estados["g1.vigia_do_sistema_parado"]).toBe("erro");
    for (const corpo of ["x", "{}", JSON.stringify({ quem: "outro", texto: "x", itens: [] })]) expect((await m.buscar(`${SISTEMA}/functions/v1/ensaio/avisos`, { method: "POST", body: corpo })).status).toBe(400);
  });
  it("o Auth não limita os códigos (h1), e a identidade do Hub sai a pedido da pessoa (f1)", async () => {
    await novo();
    m.limiteDoCodigo = false;
    await percorrer(m, { ate: "vigia_sistema", antes: { volta: () => m.db.sistema.exec("create or replace function public.vigiar_identidades() returns trigger language plpgsql as $$ begin if tg_op = 'DELETE' then return old; end if; return new; end $$") } });
    await m.rodar("limites");
    const { estados, texto } = await m.resumo();
    expect([estados["f1.identidade_nao_sai"], estados["h1.limite_do_codigo"]], texto).toEqual(["falhou", "falhou"]);
    expect(estados["h2.chave_publica_invalida"]).toBe("passou");
  });
  it("h1: a primeira onda passa inteira e só a segunda é barrada: há limite, só que mais folgado, e é 'erro'", async () => {
    await novo();
    await m.rodar("preparar");
    m.folgaDoCodigo = 70;
    await m.rodar("limites");
    const { estados, texto } = await m.resumo();
    expect(estados["h1.limite_do_codigo"], texto).toBe("erro");
    const v = (await m.visto("h1.limite_do_codigo")) as { motivo: string; primeiraOnda: { barrados: number }; segundaOnda_1minutoDepois: { barrados: number } };
    expect(v.primeiraOnda.barrados).toBe(0);
    expect(v.segundaOnda_1minutoDepois.barrados).toBeGreaterThan(0);
    expect(v.motivo).toContain("só apareceu na segunda onda");
  });
  it("a desinstalação devolve a entrada a quem foi retirado: i2", async () => {
    await novo();
    await percorrer(m, { antes: { fim: () => m.db.sistema.exec("update auth.users set banned_until = null") } });
    const { estados, texto } = await m.resumo();
    expect(estados["i2.retirados_seguem_fora"], texto).toBe("falhou");
    expect(estados["i1.ativa_volta_ao_de_sempre"]).toBe("passou");
  });
});

describe("a instalação, as portas e o plano B", () => {
  it("os md5 escritos no SQL são os dos arquivos de hoje", () => {
    const listados = [...sql("01-instalar.sql").matchAll(/'([\w./-]+\.sql)',\s+'([0-9a-f]{32})'/g)].map((x) => [x[1]!, x[2]!]);
    expect(listados.length).toBe(10);
    listados.push(["desinstalar/sistema.sql", /'([0-9a-f]{32})'/.exec(sql("03-desinstalar.sql"))![1]!]);
    expect(Object.fromEntries(listados)).toEqual(Object.fromEntries(listados.map(([c]) => [c!, md5(arquivo(c!))])));
  });
  it("um byte diferente, um arquivo que não veio ou uma marca esquecida: para, e nada fica instalado", async () => {
    await expect(instalar("hub", (c, t) => (c.endsWith("comum.sql") ? `${t} ` : t))).rejects.toThrow(/PAREI: .*comum\.sql não é o esperado/);
    await expect(instalar("sistema", (c, t) => (c.endsWith("20261226000001_vigia.sql") ? null : t))).rejects.toThrow(/PAREI: .*não veio/);
    expect(sql("01-instalar.sql")).toContain("troque as quatro marcas");
  });
  /** Tudo o que o instalador criaria, fora os stubs do teste: se algo mudou, esta lista muda. */
  const retrato = async (db: PGlite) =>
    JSON.stringify([
      (await db.query("select n.nspname, c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'auth') order by 1, 2")).rows,
      (await db.query("select proname from pg_proc where pronamespace = 'public'::regnamespace order by 1")).rows,
      (await db.query("select tgname from pg_trigger where not tgisinternal order by 1")).rows,
      (await db.query("select jobname from cron.job order by 1")).rows,
      (await db.query("select name from vault.secrets order by 1")).rows,
      (await db.query("select id, email from auth.users order by 1")).rows,
    ]);
  const cheios: [string, string, RegExp][] = [
    ["já tem uma conta", "insert into auth.users (email) values ('alguem@exemplo.test')", /PAREI: este projeto não está vazio \(1 conta\(s\); em public: nada\)/],
    ["já tem uma tabela", "create table public.clientes (id int)", /PAREI: este projeto não está vazio \(0 conta\(s\); em public: clientes\)/],
    ["já tem uma visão", "create view public.painel as select 1 as x", /em public: painel/],
  ];
  it.each(cheios)("projeto que %s: o instalador, o 03 e o 04 param, e nada muda", async (_nome, comando, motivo) => {
    const db = await projetoVazio();
    await db.exec(`${comando}; select cron.schedule('hub-vigia', '30 seconds', 'select 1'); select vault.create_secret('de verdade', 'vigia_segredo')`);
    const antes = await retrato(db);
    for (const papel of ["hub", "sistema"] as const) await expect(instalar(papel, undefined, db)).rejects.toThrow(motivo);
    for (const s of ["03-desinstalar.sql", "04-encerrar.sql"]) await expect(db.exec(sql(s)), s).rejects.toThrow("PAREI: este projeto não é do ensaio");
    expect(await retrato(db)).toBe(antes);
  });
  it("a conferência vem antes de qualquer mudança, inclusive da extensão, e tudo cabe num bloco só", () => {
    const codigo = sql("01-instalar.sql").replace(/^\s*--.*$/gm, "").trim();
    expect(codigo.startsWith("do $instalar$")).toBe(true);
    const primeiraMudanca = codigo.search(/create extension|create table|insert into|execute r\.content/);
    expect(codigo.indexOf("não está vazio")).toBeGreaterThan(0);
    expect(codigo.indexOf("não está vazio")).toBeLessThan(primeiraMudanca);
    expect(codigo.slice(codigo.indexOf("end $instalar$;")).match(/;/g)!.length).toBe(2); // depois do bloco, só a consulta do fim
  });
  it("falhou no meio: o projeto volta a ficar vazio, e repetir instala; depois de instalado, repetir para sem mudar nada", async () => {
    const db = await projetoVazio();
    const antes = await retrato(db);
    // O último arquivo não veio: tudo o que os outros criaram é desfeito.
    await expect(instalar("sistema", (c, t) => (c === "agendar/vigia.sql" ? null : t), db)).rejects.toThrow(/PAREI: agendar\/vigia\.sql não veio/);
    expect(await retrato(db)).toBe(antes);
    await instalar("sistema", undefined, db);
    const instalado = await retrato(db);
    await expect(instalar("sistema", undefined, db)).rejects.toThrow("o ensaio já está instalado");
    expect(await retrato(db)).toBe(instalado);
    expect(instalado).toContain("prova_projeto");
  });
  it("no Hub do ensaio, a desinstalação do sistema para; e o encerrar pode ser repetido", async () => {
    const db = await instalar("hub");
    const antes = await retrato(db);
    await expect(db.exec(sql("03-desinstalar.sql"))).rejects.toThrow("não é o sistema do ensaio");
    expect(await retrato(db)).toBe(antes);
    for (let i = 0; i < 2; i++) expect((await db.exec(sql("04-encerrar.sql"))).at(-1)!.rows[0]).toEqual({ tarefas: 0, segredos: 0, memoria: 0 });
  });
  it("a função ensaio publicada antes de instalar responde 500 'não terminou': é o sinal de que ela carregou", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "PGRST205", message: "Could not find the table" }), { status: 404 }));
    const r = await tratar(new Request(`${SISTEMA}/functions/v1/ensaio/vigia`, { method: "POST" }), { url: SISTEMA, publica: "p", secreta: "s" });
    expect([r.status, await r.json()]).toEqual([500, { erro: "não terminou" }]);
  });
  it("o gatilho que o ensaio derruba volta letra por letra como na migração", () => {
    const g = /create trigger hub_identidade_mudou[^;]+;/;
    expect(g.exec(sql("sistema.sql"))![0]).toBe(g.exec(arquivo("sistema-a/supabase/migrations/20261224000001_sistema.sql"))![0]);
  });
  it("sem o segredo de cada porta, ninguém acorda o vigia, dispara o ensaio, comanda o Hub nem fala como ele", async () => {
    await novo();
    for (const [base, rota] of [["https://hub.invalid", "vigia"], ["https://hub.invalid", "comando"], [SISTEMA, "vigia"], [SISTEMA, "rodar"], [SISTEMA, "api/hub/aviso"], [SISTEMA, "api/hub/senha"]] as const) {
      for (const headers of [{}, { authorization: "Bearer undefined", "x-ensaio": "undefined" }] as Record<string, string>[]) expect((await m.buscar(`${base}/functions/v1/ensaio/${rota}`, { method: "POST", headers, body: "[]" })).status, rota).toBe(401);
    }
    expect((await m.buscar(`${SISTEMA}/functions/v1/ensaio/comando`, { method: "POST" })).status).toBe(404);
    expect(await (await m.buscar(`${SISTEMA}/functions/v1/ensaio/publica`)).text()).not.toContain('"d"'); // a parte privada da chave
  });
  it("cada função juntada num arquivo só não carrega mais nada, sobe e responde como a original", async () => {
    for (const [nome, entrada] of Object.entries(FUNCOES)) {
      const texto = await juntar(entrada);
      expect(texto, nome).not.toMatch(/^\s*import\s/m);
      let atende: ((r: Request) => Promise<Response>) | null = null;
      vi.stubGlobal("Deno", { env: { get: () => undefined }, serve: (h: (r: Request) => Promise<Response>) => void (atende = h) });
      await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(texto).toString("base64")}#${nome}`);
      expect(atende, nome).not.toBeNull();
      if (nome !== "ensaio") {
        const r = await atende!(new Request("https://p.invalid/vigia", { method: "POST" }));
        expect([r.status, await r.json()]).toEqual([401, { erro: "não autorizado" }]);
      }
    }
  });
});
