// A memória do vigia, no banco: a vez, a contagem de falhas, o que o time já sabe, e o que cada banco mede.
// PGlite tem uma conexão só: a corrida de verdade entre duas transações não é provada aqui. O que se prova é que a ordem
// em que as chamadas de duas voltas se misturam não muda o resultado.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SOBE_UM_BANCO, bancoComConvivencia, bancoDoHub, bancoSemMigracao, como, migracao, migracaoDaConvivencia, migracaoDoVigia, novoUsuario, passar } from "./apoio.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { RAIZ } from "../../src/config.ts";

type Obj = Record<string, unknown>;
let sis: PGlite;
let hub: PGlite;
const um = async <T>(db: PGlite, sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
const comecar = async (db: PGlite) => {
  const vez = randomUUID();
  return (await um<boolean>(db, "select public.vigia_comecar($1)", [vez])) ? vez : null;
};
const terminar = (db: PGlite, vez: string) => um<boolean>(db, "select public.vigia_terminar($1)", [vez]);

beforeAll(async () => {
  [sis, hub] = await Promise.all([bancoComConvivencia(), bancoDoHub()]);
}, 60_000);
beforeEach(async () => {
  for (const db of [sis, hub]) await db.exec("delete from hub_vigia_problema; update hub_vigia set vez = null, vez_ate = null, ultimo_sinal = null, voltas = 0, chave_de_fora = null, dia_certo = null");
  await sis.exec("delete from auth.users; update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, no_ar_desde = null, por_acertar = null, armou = false, acertado = null, limpeza_em = null; update hub_reserva set ligado = false, motivo = null, expira_em = null; update hub_reserva set encerrada_em = null");
  await hub.exec("delete from fila_avisos; delete from hub_vigia_dos_sistemas; delete from acessos; delete from contas_ligadas; delete from pessoas; delete from nicks_usados; delete from auth.users; delete from sistemas");
});

describe("os arquivos", () => {
  it("a migração do vigia é a mesma nos dois sistemas, e a parte comum é igual à do Hub", () => {
    expect(migracaoDoVigia("sistema-a")).toBe(migracaoDoVigia("sistema-b"));
    const comum = (s: string) => /-- >>> PARTE COMUM[\s\S]*-- <<< FIM DA PARTE COMUM/.exec(s)![0];
    expect(comum(migracaoDoVigia("hub"))).toBe(comum(migracaoDoVigia("sistema-a")));
    expect(migracaoDaConvivencia("sistema-a")).toBe(migracaoDaConvivencia("sistema-b"));
  });
  it("instalar o vigia num sistema em uso não muda conta, reserva nem situação de ninguém", SOBE_UM_BANCO, async () => {
    const b = await bancoSemMigracao();
    await b.exec(migracao("sistema-a") + migracaoDaConvivencia());
    await novoUsuario(b, "alguem@exemplo.test");
    await b.exec("update hub_reserva set ligado = true, motivo = 'manual', expira_em = now() + interval '1 hour'");
    const foto = async () => (await b.query("select (select jsonb_agg(u) from auth.users u) u, (select jsonb_agg(r) from hub_reserva r) r")).rows[0];
    const antes = await foto();
    await b.exec(migracaoDoVigia("sistema-a"));
    expect(await foto()).toEqual(antes);
  });
});

describe("a vez: duas voltas ao mesmo tempo não se atrapalham", () => {
  it("só uma pega a vez; a outra não faz nada, e quem termina devolve a vez e dá o sinal", async () => {
    const a = (await comecar(sis))!;
    expect(a).toBeTruthy();
    expect(await comecar(sis)).toBeNull();
    expect(await um(sis, "select public.vigia_idade_s()")).toBeNull(); // começar não é sinal
    expect(await terminar(sis, a)).toBe(true);
    expect(Number(await um(sis, "select public.vigia_idade_s()"))).toBeLessThan(5);
    expect(await comecar(sis)).toBeTruthy();
  });
  it("a volta que morreu no meio perde a vez em 45 segundos, e acorda sem poder gravar por cima da nova", async () => {
    const morta = (await comecar(sis))!;
    await passar(sis, 44);
    expect(await comecar(sis)).toBeNull();
    await passar(sis, 2);
    const nova = (await comecar(sis))!;
    expect(nova).toBeTruthy();
    await um(sis, "select public.queda_falhou($1)", [nova]);
    expect(await um(sis, "select public.queda_falhou($1)", [morta])).toBeNull();
    expect(await um(sis, "select public.queda_acabou($1)", [morta])).toBe(false);
    expect(await um(sis, "select public.queda_acertou($1, $2)", [morta, randomUUID()])).toBe(false);
    expect(await terminar(sis, morta)).toBe(false);
    expect(await um(sis, "select falhas from hub_queda")).toBe(1);
    expect(await um(sis, "select voltas::int from hub_vigia")).toBe(0);
    expect(await terminar(sis, nova)).toBe(true);
  });
  it("uma volta comprida segura a vez enquanto dá notícia", async () => {
    const a = (await comecar(sis))!;
    for (let i = 0; i < 4; i++) {
      await passar(sis, 40);
      expect(await um(sis, "select public.vigia_continua($1)", [a])).toBe(true);
      expect(await comecar(sis)).toBeNull();
    }
  });
});

describe("a contagem de falhas e a reserva", () => {
  const falhar = async () => {
    const v = (await comecar(sis))!;
    const r = await um<{ falhas: number; fora: boolean; reserva_ligada: boolean }>(sis, "select public.queda_falhou($1)", [v]);
    await terminar(sis, v);
    return r;
  };
  const reserva = async () => (await sis.query<Obj>("select ligado, motivo, round(extract(epoch from expira_em - now()) / 3600)::int as horas from hub_reserva")).rows[0]!;

  it("liga com 3 falhas em 90 segundos ou mais, cada uma numa execução diferente, e por 12 horas", async () => {
    expect(await falhar()).toEqual({ falhas: 1, fora: false, reserva_ligada: false });
    await passar(sis, 30);
    await falhar();
    await passar(sis, 30);
    expect(await falhar()).toEqual({ falhas: 3, fora: false, reserva_ligada: false }); // 60 segundos: ainda não
    await passar(sis, 31);
    expect(await falhar()).toEqual({ falhas: 4, fora: true, reserva_ligada: true });
    expect(await reserva()).toEqual({ ligado: true, motivo: "automatica", horas: 12 });
  });
  it("muitas falhas em poucos segundos não ligam a reserva", async () => {
    for (let i = 0; i < 6; i++) await falhar();
    expect((await reserva()).ligado).toBe(false);
  });
  const respondeu = async () => {
    const v = (await comecar(sis))!;
    const s = await um<string>(sis, "select public.hub_respondeu($1)", [v]);
    await terminar(sis, v);
    return Number(s);
  };
  it("falhas separadas não somam: uma resposta no meio recomeça a conta, mesmo que o acerto com o Hub não tenha terminado", async () => {
    for (let i = 0; i < 12; i++) {
      await falhar();
      await passar(sis, 30);
      await falhar();
      await passar(sis, 30);
      await respondeu(); // respondeu, e a volta caiu antes de queda_acabou
      expect(await um(sis, "select public.queda_aberta()")).toBe(true); // o acerto continua devido
      await passar(sis, 30);
    }
    expect((await reserva()).ligado).toBe(false);
    expect(await falhar()).toMatchObject({ falhas: 1, fora: false });
    // Controle: seguidas de verdade, liga.
    for (let i = 0; i < 3; i++) {
      await passar(sis, 31);
      await falhar();
    }
    expect((await reserva()).ligado).toBe(true);
  });
  it("vigia parado no meio também não soma: a falha de uma hora atrás não conta com as de agora", async () => {
    await falhar();
    await passar(sis, 3600);
    expect(await falhar()).toMatchObject({ falhas: 1, fora: false });
    await passar(sis, 30);
    await falhar();
    await passar(sis, 30);
    expect(await falhar()).toMatchObject({ falhas: 3, fora: false }); // 60 segundos
    expect((await reserva()).ligado).toBe(false);
    await passar(sis, 31);
    expect(await falhar()).toMatchObject({ fora: true, reserva_ligada: true });
  });
  it("numa queda que já era queda, o vigia parar não esquece que o time desligou a reserva", async () => {
    await doTime(true);
    await queda();
    await doTime(false);
    expect((await reserva()).ligado).toBe(false);
    await passar(sis, 3600);
    await sis.exec("update hub_reserva set encerrada_em = encerrada_em - interval '1 hour'");
    expect(await falhar()).toMatchObject({ fora: true, reserva_ligada: false });
    for (let i = 0; i < 4; i++) {
      await passar(sis, 31);
      await falhar();
    }
    expect((await reserva()).ligado).toBe(false);
  });
  it("a reserva venceu durante uma recusa longa, e o Hub cai de verdade: é outra queda, e a automática liga de novo", async () => {
    await queda();
    expect((await reserva()).motivo).toBe("automatica");
    for (let i = 0; i < 3; i++) await respondeu(); // o Hub recusa: responde, e nada é acertado
    await sis.exec("update hub_reserva set expira_em = now() - interval '1 hour'");
    expect(await respondeu()).toBeGreaterThanOrEqual(0);
    expect(await um(sis, "select public.reserva_ligada()")).toBe(false); // responder não a religa
    await passar(sis, 600);
    await queda();
    expect(await reserva()).toEqual({ ligado: true, motivo: "automatica", horas: 12 });
  });
  it("mas a que o time desligou à mão continua desligada nas quedas seguintes, até o Hub atender e o estado ser acertado", async () => {
    for (const antes of ["automatica", "manual"]) {
      await sis.exec("update hub_queda set falhas = 0, primeira_falha = null, ultima_falha = null, por_acertar = null, armou = false; update hub_reserva set ligado = false, motivo = null, expira_em = null; update hub_reserva set encerrada_em = null");
      if (antes === "manual") await doTime(true);
      await queda();
      expect((await reserva()).motivo).toBe(antes);
      await doTime(false);
      await respondeu();
      await queda();
      await queda();
      expect((await reserva()).ligado, antes).toBe(false);
    }
    const v = (await comecar(sis))!;
    await um(sis, "select public.queda_acabou($1)", [v]);
    await terminar(sis, v);
    await passar(sis, 60);
    await sis.exec("update hub_reserva set encerrada_em = encerrada_em - interval '1 hour'");
    await queda();
    expect((await reserva()).motivo).toBe("automatica");
  });
  it("a resposta do Hub conta há quanto tempo ele está de pé, uma falha recomeça, e ela não desliga a reserva", async () => {
    await sis.exec("update hub_reserva set ligado = true, motivo = 'automatica', expira_em = now() + interval '3 hours'");
    expect(await respondeu()).toBeLessThan(5);
    await passar(sis, 100);
    expect(await respondeu()).toBeGreaterThanOrEqual(100);
    await falhar();
    expect(await respondeu()).toBeLessThan(5);
    expect((await reserva()).ligado).toBe(true);
    expect(await um(sis, "select public.hub_respondeu($1)", [randomUUID()])).toBeNull(); // sem a vez, nada
  });
  it("arma uma vez por queda: vencida, ou desligada pelo time, não liga de novo sozinha", async () => {
    for (let i = 0; i < 4; i++) {
      await falhar();
      await passar(sis, 31);
    }
    expect((await reserva()).ligado).toBe(true);
    await sis.exec("update hub_reserva set expira_em = now() - interval '1 minute'");
    expect(await falhar()).toMatchObject({ fora: true, reserva_ligada: false });
    // O Hub volta e cai outra vez: é outra queda.
    const v = (await comecar(sis))!;
    expect(await um(sis, "select public.queda_acabou($1)", [v])).toBe(true);
    await terminar(sis, v);
    expect(await um(sis, "select falhas from hub_queda")).toBe(0);
    for (let i = 0; i < 4; i++) {
      await falhar();
      await passar(sis, 31);
    }
    expect((await reserva()).ligado).toBe(true);
  });
  it("uma reserva manual que venceu, e ficou marcada como ligada, não impede a automática", async () => {
    await sis.exec("update hub_reserva set ligado = true, motivo = 'manual', expira_em = now() - interval '1 day'");
    for (let i = 0; i < 4; i++) {
      await falhar();
      await passar(sis, 31);
    }
    expect(await reserva()).toEqual({ ligado: true, motivo: "automatica", horas: 12 });
  });
  // O que a página do sistema grava quando o time liga ou desliga a reserva.
  const doTime = (ligado: boolean) => sis.query("update hub_reserva set ligado = $1, motivo = 'manual', expira_em = case when $1 then now() + interval '1 hour' end", [ligado]);
  const queda = async () => {
    for (let i = 0; i < 4; i++) {
      await falhar();
      await passar(sis, 31);
    }
  };
  it("a manual valia quando o Hub caiu e vence no meio da queda: a automática entra na volta seguinte, por 12 horas", async () => {
    await doTime(true);
    await queda();
    expect(await reserva()).toMatchObject({ ligado: true, motivo: "manual" }); // enquanto vale, ninguém mexe nela
    await sis.exec("update hub_reserva set expira_em = now() - interval '1 second'");
    expect(await falhar()).toMatchObject({ fora: true, reserva_ligada: true });
    expect(await reserva()).toEqual({ ligado: true, motivo: "automatica", horas: 12 });
    await sis.exec("update hub_reserva set expira_em = now() - interval '1 second'");
    expect(await falhar()).toMatchObject({ reserva_ligada: false }); // a automática vencida só o time renova
  });
  it("a que o time DESLIGOU no meio da queda continua desligada, antes ou depois de o vigia contar 90 segundos", async () => {
    for (const cedo of [true, false]) {
      await sis.exec("update hub_queda set falhas = 0, primeira_falha = null, armou = false");
      await doTime(true);
      if (cedo) await falhar();
      else await queda();
      await doTime(false);
      await queda();
      expect((await reserva()).ligado, String(cedo)).toBe(false);
      expect(await falhar(), String(cedo)).toMatchObject({ fora: true, reserva_ligada: false });
    }
    // Desligada numa queda que já passou não segura a próxima.
    await sis.exec("update hub_reserva set encerrada_em = now() - interval '1 hour'; update hub_queda set falhas = 0, primeira_falha = null");
    await queda();
    expect((await reserva()).motivo).toBe("automatica");
  });
  it("a volta do Hub desliga a automática, e nunca a que o time ligou à mão", async () => {
    await sis.exec("update hub_reserva set ligado = true, motivo = 'automatica', expira_em = now() + interval '3 hours'");
    expect(await um(sis, "select public.queda_aberta()")).toBe(true); // mesmo sem falha anotada
    const v = (await comecar(sis))!;
    await um(sis, "select public.queda_acabou($1)", [v]);
    expect((await reserva()).ligado).toBe(false);
    expect(await um(sis, "select public.queda_aberta()")).toBe(false);
    await sis.exec("update hub_reserva set ligado = true, motivo = 'manual', expira_em = now() + interval '3 hours'; update hub_queda set falhas = 5, armou = true");
    await um(sis, "select public.queda_acabou($1)", [v]);
    expect(await reserva()).toMatchObject({ ligado: true, motivo: "manual" });
  });
  it("o acerto com o Hub segue de onde parou, e recomeça se ele cair de novo", async () => {
    const contas: string[] = [];
    for (let i = 0; i < 3; i++) {
      contas.push(await novoUsuario(sis, `c${i}@exemplo.test`));
      await sis.query("insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem) values ($1, $2, true, now(), 'aviso')", [contas[i], randomUUID()]);
    }
    contas.sort();
    const faltam = async () => (await sis.query<{ user_id: string }>("select user_id from public.queda_proximas()")).rows.map((l) => l.user_id);
    expect(await faltam()).toEqual(contas);
    const v = (await comecar(sis))!;
    await um(sis, "select public.queda_acertou($1, $2)", [v, contas[1]]);
    expect(await faltam()).toEqual([contas[2]]);
    await um(sis, "select public.queda_falhou($1)", [v]);
    expect(await faltam()).toEqual(contas);
  });
  it("a limpeza das sessões roda uma vez por hora", async () => {
    expect(await um(sis, "select public.vigia_limpeza()")).toBe(0);
    expect(await um(sis, "select public.vigia_limpeza()")).toBeNull();
    await passar(sis, 3601);
    expect(await um(sis, "select public.vigia_limpeza()")).toBe(0);
  });
});

describe("o que dizer ao time", () => {
  interface Item { chave: string; tipo: string | null; situacao: string; presente: boolean }
  const medir = async (problemas: string[], medidos: string[] = ["x", "y"], dono = "dentro") =>
    (await um<Item[]>(sis, "select public.vigia_problemas($1, $2, $3)", [dono, JSON.stringify(medidos), JSON.stringify(problemas.map((chave) => ({ chave, texto: `texto de ${chave}` })))])).map((i) => `${i.chave} ${i.tipo ?? "-"} ${i.situacao}`);
  const avisou = (chaves: string[], certo = true) => sis.query("select public.vigia_avisou('dentro', $1, $2)", [JSON.stringify(chaves), certo]);

  it("avisa uma vez, cala enquanto continua, lembra em 24 horas e avisa quando normaliza", async () => {
    expect(await medir(["x"])).toEqual(["x problema enviar"]);
    await avisou(["x"]);
    for (let i = 0; i < 5; i++) {
      await passar(sis, 30);
      expect(await medir(["x"])).toEqual(["x - ja_avisado"]);
    }
    await passar(sis, 86_400);
    expect(await medir(["x"])).toEqual(["x lembrete enviar"]);
    await avisou(["x"]);
    expect(await medir([])).toEqual(["x - ja_avisado"]); // sumiu agora: espera 1 minuto
    await passar(sis, 61);
    expect(await medir([])).toEqual(["x normalizou enviar"]);
    await avisou(["x"]);
    expect(await medir([])).toEqual([]);
    expect(await medir(["x"])).toEqual(["x problema enviar"]); // de novo é problema novo
  });
  it("o que vai e volta a cada volta não vira uma mensagem por volta", async () => {
    await medir(["x"]);
    await avisou(["x"]);
    for (let i = 0; i < 6; i++) {
      await passar(sis, 30);
      expect(await medir(i % 2 ? ["x"] : [])).toEqual(["x - ja_avisado"]);
    }
  });
  it("mensagem que não saiu é tentada de novo; o que se resolveu antes de sair não é contado", async () => {
    await medir(["x"]);
    await avisou(["x"], false);
    expect(await medir(["x"])).toEqual(["x problema enviar"]);
    await avisou(["x"], false);
    expect(await medir([])).toEqual([]);
  });
  it("o que não foi medido não volta ao normal; um alvo não fecha o outro", async () => {
    await medir(["x:a", "x:b", "y"]);
    await avisou(["x:a", "x:b", "y"]);
    await medir(["x:b"], ["x"]); // y não foi medido
    await passar(sis, 61);
    expect((await medir(["x:b"], ["x"])).sort()).toEqual(["x:a normalizou enviar", "x:b - ja_avisado", "y - ja_avisado"]);
  });
  it("duas execuções com o mesmo problema: a segunda sabe que a primeira está mandando", async () => {
    expect(await medir(["x"])).toEqual(["x problema enviar"]);
    expect(await medir(["x"])).toEqual(["x problema outro_enviando"]);
    await passar(sis, 51); // a primeira morreu sem dizer
    expect(await medir(["x"])).toEqual(["x problema enviar"]);
  });
  it("o de dentro e o de fora não se misturam", async () => {
    await medir(["x"]);
    await avisou(["x"]);
    expect(await medir(["x"], ["x"], "fora")).toEqual(["x problema enviar"]);
  });
});

describe("o vigia de fora e as portas", () => {
  it("só entra com a chave dele; trocada, a antiga não vale; e o recado sai uma vez por dia", async () => {
    for (const db of [sis, hub]) {
      await expect(um(db, "select public.vigia_sinal('')")).rejects.toThrow(/chave do vigia de fora/); // sem chave sorteada, ninguém entra
      const velha = await um<string>(db, "select public.vigia_nova_chave()");
      const chave = await um<string>(db, "select public.vigia_nova_chave()");
      expect(chave).toMatch(/^[0-9a-f]{64}$/);
      expect(await um(db, "select chave_de_fora <> $1 from hub_vigia", [chave])).toBe(true); // guardada só em resumo
      for (const f of ["vigia_sinal($1)", "vigia_de_fora($1, '[]', '[]')", "vigia_de_fora_avisou($1, '[]', true)", "vigia_de_fora_dia($1)", "vigia_de_fora_esquecer($1, '[]')"]) {
        await expect(um(db, `select public.${f}`, [velha]), f).rejects.toThrow(/chave do vigia de fora/);
        expect((await como(db, "anon", {}, `select public.${f}`, [chave])).erro, f).toBeNull();
      }
      expect(await um(db, "select public.vigia_sinal($1)", [chave])).toEqual({ idade_s: null, dia_feito: false });
      expect(await um(db, "select public.vigia_de_fora_dia($1)", [chave])).toBe(true);
      expect(await um(db, "select public.vigia_de_fora_dia($1)", [chave])).toBe(false);
      expect(await um(db, "select public.vigia_sinal($1)", [chave])).toMatchObject({ dia_feito: true });
      await um(db, "select public.vigia_de_fora_dia($1, true)", [chave]);
      expect(await um(db, "select public.vigia_de_fora_dia($1)", [chave])).toBe(true);
      await db.exec("update hub_vigia set dia_certo = dia_certo - 1");
      expect(await um(db, "select public.vigia_de_fora_dia($1)", [chave])).toBe(true);
    }
  });
  it("ninguém logado, nem anônimo, mexe na memória do vigia; nem o servidor a lê direto ou sorteia a chave", async () => {
    const id = randomUUID();
    for (const db of [sis, hub]) {
      for (const papel of ["anon", "authenticated"] as const) {
        for (const sql of ["select * from hub_vigia", "select * from hub_vigia_problema", `select public.vigia_comecar('${id}')`, `select public.vigia_terminar('${id}')`, "select public.vigia_problemas('dentro','[]','[]')", "select public.vigia_avisou('dentro','[]',true)", "select public.vigia_nova_chave()", "select * from public.vigia_medir()", "select public.vigia_idade_s()"])
          expect((await como(db, papel, { sub: id }, sql)).erro, `${papel}: ${sql}`).toMatch(/permission denied/);
      }
      await db.exec("begin; set local role service_role");
      await expect(db.query("select public.vigia_nova_chave()")).rejects.toThrow(/permission denied/);
      await db.exec("rollback");
    }
    for (const sql of [`select public.queda_falhou('${id}')`, `select public.queda_acabou('${id}')`, "select * from hub_queda", "select * from public.queda_proximas()"]) expect((await como(sis, "authenticated", { sub: id }, sql)).erro, sql).toMatch(/permission denied/);
  });
});

describe("o que o Hub mede", () => {
  let p: string;
  const EMB = `$2a$10$${"k".repeat(53)}`;
  beforeEach(async () => {
    for (const s of ["a", "b"]) await hub.query("insert into sistemas (id, nome, client_id, chave_hash) values ($1, $1, gen_random_uuid(), $2)", [s, hashDaChave(`chave-${s}`)]);
    p = await novoUsuario(hub, "ana_teste@contas.interno.test");
    await hub.query("insert into pessoas (id, nick) values ($1, 'ana_teste')", [p]);
    await hub.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, 'confirmada', $1)", [p, randomUUID()]);
    await hub.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [p]);
    await hub.exec("update fila_avisos set entregue_em = now()");
    await hub.exec("select public.vigia_medir()");
  });
  const medir = async () => (await hub.query<{ grupo: string; alvo: string | null; quantos: number }>("select * from public.vigia_medir()")).rows.map((l) => [l.grupo, l.alvo, l.quantos].join(" ")).sort();
  const sinal = (s: string, idade: number | null) => um<{ vigia_do_hub_idade_s: number | null }>(hub, "select public.sinal_do_vigia($1, $2, $3)", [s, `chave-${s}`, idade]);
  const senha = () => hub.query("select public.gravar_senha($1, $2, true, null)", [p, EMB]);

  it("cada sistema tem 2 minutos para dar sinal, desde que o Hub passou a esperar por ele", async () => {
    expect(await medir()).toEqual([]);
    await passar(hub, 121);
    expect(await medir()).toEqual(["vigia_sistema a 1", "vigia_sistema b 1"]);
    await sinal("a", 20);
    expect(await medir()).toEqual(["vigia_sistema b 1"]);
    await passar(hub, 90);
    await sinal("a", 110); // a tarefa bate, mas a última volta inteira é velha: ela começa e não termina
    await passar(hub, 15);
    expect(await medir()).toEqual(["vigia_sistema a 1", "vigia_sistema b 1"]);
    await hub.exec("update sistemas set ativo = false where id = 'b'");
    expect(await medir()).toEqual(["vigia_sistema a 1"]);
  });
  it("o sinal exige a chave do próprio sistema, conta a idade do vigia do Hub, e um número absurdo não quebra", async () => {
    await expect(um(hub, "select public.sinal_do_vigia('a', 'chave-b', 1)")).rejects.toThrow(/chave do sistema/);
    await hub.exec("update sistemas set ativo = false where id = 'a'");
    await expect(um(hub, "select public.sinal_do_vigia('a', 'chave-a', 1)")).rejects.toThrow(/desativado/); // só com a chave certa
    await expect(um(hub, "select public.sinal_do_vigia('a', 'chave-b', 1)")).rejects.toThrow(/chave do sistema/);
    await hub.exec("update sistemas set ativo = true where id = 'a'");
    expect(Number((await sinal("a", null)).vigia_do_hub_idade_s)).toBeLessThan(5); // nunca deu, mas ninguém o esperava
    await passar(hub, 130);
    expect(Number((await sinal("a", null)).vigia_do_hub_idade_s)).toBeGreaterThanOrEqual(130);
    const v = (await comecar(hub))!;
    await terminar(hub, v);
    await passar(hub, 50);
    expect(Number((await sinal("a", 1e30)).vigia_do_hub_idade_s)).toBeGreaterThanOrEqual(50);
    await sinal("a", -500); // o futuro não vale: conta como agora
    expect(await um(hub, "select ultimo_sinal <= now() from hub_vigia_dos_sistemas where sistema_id = 'a'")).toBe(true);
  });
  it("aviso de acesso parado há 3 minutos; desistência fica até algo mais novo chegar", async () => {
    await hub.query("insert into fila_avisos (sistema_id, pessoa_id, tipo, criado_em) values ('a', $1, 'retirada', now() - interval '170 seconds')", [p]);
    expect(await medir()).toEqual([]);
    await hub.exec("update fila_avisos set criado_em = now() - interval '181 seconds' where entregue_em is null");
    expect(await medir()).toEqual(["aviso_parado a 1"]);
    await hub.exec("update fila_avisos set desistiu_em = now() where entregue_em is null");
    expect(await medir()).toEqual(["aviso_desistiu a 1"]);
    await hub.query("insert into fila_avisos (sistema_id, pessoa_id, tipo, entregue_em) values ('a', $1, 'mudanca', now())", [p]);
    expect(await medir()).toEqual([]);
  });
  it("senha parada: 5 minutos, com ou sem aviso na fila; acesso que acabou de nascer não conta", async () => {
    await senha();
    expect(await medir()).toEqual([]);
    await hub.exec("update senhas set em = now() - interval '6 minutes'");
    expect(await medir()).toEqual(["senha_parada a 1"]); // o aviso sumiu da fila e a senha não chegou
    await hub.query("select public.enfileirar_senha($1)", [p]); // foi posta de novo agora: tem 5 minutos para chegar
    expect(await medir()).toEqual([]);
    await hub.exec("update fila_avisos set criado_em = now() - interval '6 minutes' where tipo = 'senha'");
    expect(await medir()).toEqual(["senha_parada a 1"]);
    await hub.query("select public.anotar_senha($1, 'a', (select versao from senhas), 'valendo')", [p]);
    expect(await medir()).toEqual([]);
  });
  it("sistema que respondeu ter uma mais nova, e troca feita por fora, uma linha por pessoa", async () => {
    await senha();
    await hub.query("select public.anotar_senha($1, 'a', (select versao from senhas), 'antiga')", [p]);
    expect(await medir()).toEqual([`sistema_a_frente a:${p} 1`]);
    await hub.query("select public.anotar_senha($1, 'a', (select versao from senhas), 'valendo')", [p]);
    await hub.exec("update senhas set marca = 'outra'"); // o que se vê quando alguém tira a guarda e troca
    expect(await medir()).toEqual([`trocada_por_fora ${p} 1`]);
  });
  it("uma guarda do banco do Hub desligada ou apagada", async () => {
    for (const [cair, voltar] of [
      ["alter table auth.users disable trigger guardar_senha", "alter table auth.users enable trigger guardar_senha"],
      ["alter table pessoas disable trigger guardar_papel", "alter table pessoas enable trigger guardar_papel"],
    ] as const) {
      await hub.exec(cair);
      expect(await medir(), cair).toEqual(["protecao_do_hub  1"]);
      await hub.exec(voltar);
      expect(await medir()).toEqual([]);
    }
  });
});

describe("o roteiro de restaurar um sistema", () => {
  it("a consulta do Hub lista quem está retirado de qualquer jeito, e só eles", async () => {
    const blocos = [...readFileSync(join(RAIZ, "roteiros", "equipe.md"), "utf8").replace(/\r\n/g, "\n").matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!);
    const sql = blocos.find((b) => b.includes("left join public.acessos"))!.replace("<letra>", "a");
    for (const b of blocos.filter((x) => x.includes("hub_estado"))) await sis.exec(b); // e as do sistema também rodam
    for (const s of ["a", "b"]) await hub.query("insert into sistemas (id, nome, client_id, chave_hash) values ($1, $1, gen_random_uuid(), 'x')", [s]);
    for (const [nick, estado, ativo, acesso] of [["ativa_teste", "confirmada", true, "a"], ["sem_acesso", "confirmada", true, null], ["acesso_so_no_b", "confirmada", true, "b"], ["inativa_teste", "confirmada", false, "a"], ["recusada_teste", "recusada", true, "a"]] as const) {
      const p = await novoUsuario(hub, `${nick}@contas.interno.test`);
      await hub.query("insert into pessoas (id, nick, ativo) values ($1, $2, $3)", [p, nick, ativo]);
      await hub.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, $3, $1)", [p, randomUUID(), estado]);
      if (acesso) await hub.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, $2, 'jogador', $1)", [p, acesso]);
    }
    const r = await hub.query<{ nick: string; conta_ref: string }>(sql);
    expect(r.rows.map((l) => l.nick).sort()).toEqual(["acesso_so_no_b", "inativa_teste", "recusada_teste", "sem_acesso"]);
    expect(r.rows.every((l) => l.conta_ref)).toBe(true);
    // Roteiro 1: de quem é a conta que vai ser aberta. O número pode vir em maiúsculas; conta de ninguém não devolve nada.
    const deQuem = blocos.find((b) => b.includes("lower('<conta>')"))!.replace("<letra>", "a");
    const nickDe = async (conta: string) => (await hub.query(deQuem.replace("<conta>", conta))).rows;
    const recusada = r.rows.find((l) => l.nick === "recusada_teste")!.conta_ref;
    expect(await nickDe(recusada.toUpperCase())).toEqual([{ nick: "recusada_teste" }]);
    expect(await nickDe(randomUUID())).toEqual([]);
  });
});

describe("quem o vigia confere por conta própria", () => {
  it("quem virou e ninguém confere há mais de 1 hora, no máximo 25 por volta; os casos urgentes nunca perdem o lugar", async () => {
    const fila = async () => (await sis.query<{ p: string }>("select p from public.pessoas_a_conferir() p")).rows.map((l) => l.p);
    const criar = async (idade: string, estado: string | null, ativo = true) => {
      const [conta, sub] = [await novoUsuario(sis, `${randomUUID()}@exemplo.test`), randomUUID()];
      if (estado) await sis.query("insert into hub_convivencia (user_id, estado) values ($1, $2)", [conta, estado]);
      await sis.query(`insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem) values ($1, $2, $3, now() - interval '${idade}', 'aviso')`, [conta, sub, ativo]);
      return sub;
    };
    await criar("59 minutes", "virou"); // conferida há pouco
    await criar("2 hours", "liberado"); // não virou: o Hub não manda nela
    await criar("2 hours", null);
    expect(await fila()).toEqual([]);
    const retirada = await criar("1 minute", "virou", false);
    const velhas = [];
    for (let i = 0; i < 30; i++) velhas.push(await criar(`${200 - i} hours`, "virou"));
    const f = await fila();
    expect(f).toHaveLength(26);
    expect(f).toContain(retirada);
    expect(f.slice(0, 25)).toEqual(velhas.slice(0, 25)); // as mais antigas primeiro
    // As 25 receberam uma resposta que não renova nada: as seguintes entram, e elas voltam depois de 1 hora.
    for (const v of velhas.slice(0, 25)) await sis.query("select public.marcar_perguntada($1)", [v]);
    expect((await fila()).filter((x) => x !== retirada)).toEqual(velhas.slice(25));
    expect(await um(sis, "select count(*)::int from hub_estado where conferido_em > now() - interval '30 minutes' and ativo")).toBe(0); // a conferência não foi renovada
    await sis.exec("update hub_convivencia set perguntada_em = perguntada_em - interval '61 minutes'");
    expect((await fila()).slice(0, 25)).toEqual(velhas.slice(0, 25));
  });
});

describe("o Hub com uma senha mais velha que a do sistema", () => {
  it("anota desde quando, avisa depois de 2 minutos, pergunta de novo, e limpa quando o Hub alcança", async () => {
    const [conta, sub] = [await novoUsuario(sis, "ana@exemplo.test"), randomUUID()];
    await sis.query("insert into hub_convivencia (user_id, estado) values ($1, 'virou')", [conta]);
    await sis.query("insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem) values ($1, $2, true, now(), 'aviso')", [conta, sub]);
    const anunciar = (v: number | null) => um<boolean>(sis, "select public.senha_anunciada($1, $2, $3)", [conta, sub, v]);
    const medir = async () => (await sis.query("select * from public.vigia_medir()")).rows.length;
    const fila = () => um<number>(sis, "select count(*)::int from public.pessoas_a_conferir()");
    expect(await anunciar(null)).toBe(true); // ninguém escolheu senha ainda: nada errado
    expect(await um(sis, "select count(*)::int from hub_senha")).toBe(0);
    await sis.query("insert into hub_senha (user_id, hub_sub, versao, esperada) values ($1, $2, 200, 200)", [conta, sub]);
    for (const velha of [100, null]) {
      expect(await anunciar(velha)).toBe(true); // a senha daqui segue valendo: quem está atrás é o Hub
      expect(await medir()).toBe(0);
      expect(await fila()).toBe(1);
      await sis.exec("update hub_senha set hub_atras_desde = hub_atras_desde - interval '121 seconds'");
      expect(await anunciar(velha)).toBe(true);
      expect(await medir()).toBe(1); // repetir não zera a conta
      expect(await anunciar(200)).toBe(true); // resposta atrasada, ou o Hub alcançou
      expect([await medir(), await fila()]).toEqual([0, 0]);
    }
    await anunciar(100);
    expect(await anunciar(300)).toBe(false); // ela trocou no Hub: agora quem está atrás é o sistema, e pede a nova
    await anunciar(300);
    expect(await um(sis, "select hub_atras_desde from hub_senha")).toBeNull();
  });
});
