// O banco do Hub guarda a pool e o nick: quem muda, o que cada sistema ouve, a cópia que só acontece uma vez, e a saída do grupo.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { bancoDoHub, novoUsuario, sessaoDaEquipe } from "./apoio.ts";
import { RAIZ } from "../../src/config.ts";
import { hashDaChave } from "../../src/lib/regras.ts";

type Claims = Record<string, unknown>;
interface ParaOSistema { versao: number; nick: { manda: boolean; valor?: string }; pool: Record<string, unknown>; dita: string | null }
let db: PGlite;
let dono: string, time: string, ana: string, contaA: string;
let cd: Claims, ct: Claims;
let azul: number, verde: number;

const um = async <T>(sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
async function pessoa(nick: string, papel = "nenhum"): Promise<string> {
  const id = await novoUsuario(db, `${nick}@contas.interno.test`);
  await db.exec(`begin; select set_config('hub.mudando_papel','1',true); insert into pessoas (id, nick, papel_hub) values ('${id}', '${nick}', '${papel}'); commit`);
  return id;
}
/** Acesso e conta confirmada. `entrou`: já entrou pelo Hub lá, como avisar_ligacao anota. */
async function ligar(p: string, s: string, entrou = true): Promise<string> {
  const conta = randomUUID();
  await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,$2,'jogador',$1)", [p, s]);
  await db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,$2,$3,'confirmada',$1)", [p, s, conta]);
  if (entrou) await um("select public.avisar_ligacao($1,$2,$3,$4,true)", [s, `chave-${s}`, p, conta]);
  return conta;
}
async function comPapel<T>(papel: string, claims: Claims, sql: string, p: unknown[] = []): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await tx.exec(`set local role ${papel}`);
    return Object.values((await tx.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  });
}
const como = <T>(claims: Claims, sql: string, p: unknown[] = []) => comPapel<T>("authenticated", claims, sql, p);
const servidor = <T>(sql: string, p: unknown[] = []) => comPapel<T>("service_role", {}, sql, p);
/** "certo", ou o nome do caso recusado (hint), ou a mensagem. */
const tenta = (f: Promise<unknown>) => f.then(() => "certo", (e: Error & { hint?: string }) => e.hint || e.message);
const versao = (p = ana) => um<string>("select cadastro_versao from pessoas where id = $1", [p]).then(Number);
const trocarPool = async (p: string, pool: number | null, c = cd, v?: number) => como(c, "select public.trocar_pool($1,$2,$3)", [p, pool, v ?? (await versao(p))]);
const trocarNick = async (p: string, nick: string, c = cd, v?: number) => como(c, "select public.trocar_nick($1,$2,$3)", [p, nick, v ?? (await versao(p))]);
const ouve = (s = "a", p = ana) => um<{ cadastro: ParaOSistema | null }>("select public.estado_da_pessoa($1,$2,$3)", [s, `chave-${s}`, p]).then((e) => e.cadastro);
const dizer = (v: number, sit: string, s = "a", chave = `chave-${s}`) => comPapel<boolean>("anon", {}, "select public.dizer_cadastro($1,$2,$3,$4,$5)", [s, chave, ana, v, sit]);
const saiu = (s = "a", chave = `chave-${s}`) => comPapel<string | null>("anon", {}, "select public.cadastro_saiu($1,$2,$3)", [s, chave, ana]);
const avisos = async (p = ana) => (await db.query<{ s: string }>("select sistema_id s from fila_avisos where pessoa_id = $1 and tipo = 'mudanca' and entregue_em is null order by 1", [p])).rows.map((l) => l.s);
const semAvisos = () => db.exec("delete from fila_avisos");
const linha = (p = ana) => db.query<{ nick: string; pool: string | null; pm: boolean; nm: boolean; pd: boolean }>("select p.nick, o.nome pool, pool_manda_desde is not null pm, nick_manda_desde is not null nm, pool_por_dono pd from pessoas p left join pools o on o.id = p.pool_id where p.id = $1", [p]).then((r) => r.rows[0]!);
const atos = async (oQue: string) => (await db.query<{ quem: string | null; alvo: Record<string, unknown> }>("select quem, alvo from auditoria where o_que = $1 order by id", [oQue])).rows;

beforeAll(async () => {
  db = await bancoDoHub();
  await db.query("insert into sistemas (id, nome, client_id, chave_hash) values ('a','A',gen_random_uuid(),$1), ('b','B',gen_random_uuid(),$2)", [hashDaChave("chave-a"), hashDaChave("chave-b")]);
});
beforeEach(async () => {
  await db.exec("delete from acessos; delete from contas_ligadas; delete from fila_avisos; delete from auditoria; delete from pessoas; delete from nicks_usados; delete from pools_nos_sistemas; delete from pools; delete from auth.users; delete from auth.sessions; select public.definir_origem_do_cadastro('a')");
  dono = await pessoa("dono_teste", "dono");
  time = await pessoa("time_teste", "equipe");
  ana = await pessoa("ana_teste");
  [cd, ct] = [await sessaoDaEquipe(db, dono), await sessaoDaEquipe(db, time)];
  contaA = await ligar(ana, "a");
  azul = Number(await como(cd, "select public.criar_pool('Azul')"));
  verde = Number(await como(cd, "select public.criar_pool('Verde')"));
  await como(cd, "select public.ligar_pool($1,'a','la-azul',null)", [azul]);
  await como(cd, "select public.ligar_pool($1,'a','la-verde',null)", [verde]);
  await semAvisos();
});

describe("o padrão é o Hub ainda não mandar", () => {
  it("quem ninguém tocou: a resposta diz que não manda, sem valor nenhum; sem conta confirmada, nem isso", async () => {
    expect(await ouve()).toEqual({ versao: 0, nick: { manda: false }, pool: { manda: false }, dita: null });
    expect(await ouve("b")).toBeNull();
    await db.query("delete from acessos where pessoa_id = $1", [ana]);
    expect(await ouve()).toBeNull();
  });
  it("'sem pool' só existe porque um dono escolheu; o banco não aceita pool sem ordem", async () => {
    await expect(db.query("update pessoas set pool_id = $2 where id = $1", [ana, azul])).rejects.toThrow(/pessoas_pool_so_quando_manda/);
    await trocarPool(ana, null);
    expect((await ouve())!.pool).toEqual({ manda: true, situacao: "sem_pool", por_dono: true });
    expect((await ouve())!.nick).toEqual({ manda: false }); // um não puxa o outro
  });
});

describe("só um dono, e nunca em si", () => {
  const ATOS: [string, (c: Claims) => Promise<unknown>][] = [
    ["trocar_pool", (c) => trocarPool(ana, azul, c)],
    ["trocar_nick", (c) => trocarNick(ana, "outro_nick", c)],
    ["trazer_cadastro", (c) => como(c, "select public.trazer_cadastro($1,$2,'la-azul','ana_teste')", [ana, contaA])],
    ["mandar_cadastro_de_novo", (c) => como(c, "select public.mandar_cadastro_de_novo($1)", [ana])],
    ["criar_pool", (c) => como(c, "select public.criar_pool('Rosa')")],
    ["mudar_pool", (c) => como(c, "select public.mudar_pool($1,'Rosa',true)", [azul])],
    ["ligar_pool", (c) => como(c, "select public.ligar_pool($1,'a',null,'la-azul')", [azul])],
    ["ver_cadastro", (c) => como(c, "select public.ver_cadastro($1)", [ana])],
    ["ver_pools", (c) => como(c, "select * from public.ver_pools()")],
    ["cadastros_por_trazer", (c) => como(c, "select * from public.cadastros_por_trazer()")],
  ];
  it.each(ATOS)("%s: equipe, jogador, dono sem o código do celular, token de sistema, anônimo e a chave do servidor não passam", async (nome, ato) => {
    const antes = [await linha(), await versao()];
    const semCodigo = { sub: dono, role: "authenticated", session_id: await um("insert into auth.sessions (user_id) values ($1) returning id", [dono]), aal: "aal1" };
    for (const c of [ct, { sub: ana, role: "authenticated" }, semCodigo, { ...cd, client_id: randomUUID() }]) await expect(ato(c), nome).rejects.toThrow(/Só um dono/);
    for (const papel of ["anon", "service_role"]) expect(await um(`select bool_or(has_function_privilege('${papel}', oid, 'execute')) from pg_proc where proname = $1`, [nome]), papel).toBe(false);
    expect([await linha(), await versao()]).toEqual(antes);
  });
  it("em si mesmo, nem o dono", async () => {
    await ligar(dono, "a");
    for (const f of [trocarPool(dono, azul), trocarNick(dono, "outro_nick"), como(cd, "select public.mandar_cadastro_de_novo($1)", [dono]), como(cd, "select public.trazer_cadastro($1,$2,null,'dono_teste')", [dono, randomUUID()])]) expect(await tenta(f)).toBe("a_propria");
  });
  it("direto nas tabelas, ninguém: nem lendo", async () => {
    for (const papel of ["service_role", "authenticated", "anon"]) {
      const sql = ["update pessoas set nick = 'x_teste'", "update pessoas set pool_id = 1", "insert into pools (nome) values ('x')", "update pools_nos_sistemas set ref = 'x'", "insert into origem_do_cadastro (sistema_id) values ('b')", "insert into cadastros_a_copiar (pessoa_id) values (gen_random_uuid())", "select * from nicks_usados", "select * from pools", "select public.definir_origem_do_cadastro('b')", "select public.copiar_cadastro(null,null,null,null,true)", "select public.parar_de_mandar(null,null,null)"];
      for (const q of sql) await expect(comPapel(papel, cd, q), `${papel}: ${q}`).rejects.toThrow(/permission denied/);
    }
    // A chave do servidor cadastra gente, e só: ninguém nasce com pool.
    const novo = await novoUsuario(db, "novo@contas.interno.test");
    await expect(servidor("insert into pessoas (id, nick, pool_id, pool_manda_desde) values ($1,'novo_teste',$2,now())", [novo, azul])).rejects.toThrow(/escolhida depois, por um dono/);
    await expect(servidor("insert into pessoas (id, nick, nick_manda_desde) values ($1,'novo_teste',now())", [novo])).rejects.toThrow(/escolhida depois/);
    await servidor("insert into pessoas (id, nick) values ($1,'novo_teste')", [novo]); // controle
  });
});

describe("trocar a pool", () => {
  it("uma por pessoa: grava, anota de onde para onde, cresce o número e avisa só os sistemas dela", async () => {
    await ligar(ana, "b", false);
    await semAvisos();
    await trocarPool(ana, azul);
    expect(await linha()).toEqual({ nick: "ana_teste", pool: "Azul", pm: true, nm: false, pd: true });
    expect(await avisos()).toEqual(["a", "b"]);
    const v1 = await versao();
    expect(await ouve()).toEqual({ versao: v1, nick: { manda: false }, pool: { manda: true, situacao: "tem", ref: "la-azul", nome: "Azul", por_dono: true }, dita: null });
    expect((await ouve("b"))!.pool).toEqual({ manda: true, situacao: "sem_par" });
    await trocarPool(ana, verde);
    expect(await versao()).toBeGreaterThan(v1);
    expect((await atos("pool")).map((l) => [l.quem, l.alvo.de, l.alvo.para, l.alvo.mandava])).toEqual([[dono, null, "Azul", false], [dono, "Azul", "Verde", true]]);
  });
  it("recusa: a mesma, a fechada, a que não existe, o número que já passou, e quem ainda não entrou pelo Hub no sistema-origem", async () => {
    await trocarPool(ana, azul);
    const v = await versao();
    expect(await tenta(trocarPool(ana, azul))).toBe("ja_tem");
    expect(await tenta(trocarPool(ana, 999_999))).toBe("pool_fechada");
    await como(cd, "select public.mudar_pool($1,'Verde',false)", [verde]);
    expect(await tenta(trocarPool(ana, verde))).toBe("pool_fechada");
    expect(await tenta(trocarPool(ana, null, cd, v - 1))).toBe("mudou");
    expect(await versao()).toBe(v);
    // Entrou no B, e no A (de onde a pool vem) ainda não: quem manda é o A.
    const bia = await pessoa("bia_teste");
    await ligar(bia, "a", false);
    await ligar(bia, "b");
    expect(await tenta(trocarPool(bia, azul))).toBe("ainda_nao_entrou");
    // Só tem conta no B: basta ter entrado lá.
    const caio = await pessoa("caio_teste");
    await ligar(caio, "b");
    expect(await tenta(trocarPool(caio, azul))).toBe("certo");
  });
  it("trocar o nick depois não muda quem escolheu a pool", async () => {
    await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [ana, contaA]);
    await servidor("select public.copiar_na_virada($1,$2,'la-azul','ana_teste')", [ana, contaA]);
    expect((await linha()).pd).toBe(false); // veio sozinha do sistema
    await trocarNick(ana, "ana_nova");
    expect((await linha()).pd).toBe(false);
    // Escolher a mesma confirma: vai de novo aos sistemas, agora por um dono. Confirmada, repetir não muda nada.
    await semAvisos();
    await trocarPool(ana, azul);
    expect([(await linha()).pd, await avisos()]).toEqual([true, ["a"]]);
    expect(await tenta(trocarPool(ana, azul))).toBe("ja_tem");
  });
});

describe("trocar o nick", () => {
  it("passa a mandar nele, avisa, anota; o nick velho não vai para outra pessoa, e ela pode voltar a ele", async () => {
    await trocarNick(ana, "ana_nova");
    expect(await linha()).toMatchObject({ nick: "ana_nova", nm: true, pm: false });
    expect((await ouve())!.nick).toEqual({ manda: true, valor: "ana_nova" });
    expect(await avisos()).toEqual(["a"]);
    expect((await atos("nick")).map((l) => [l.alvo.de, l.alvo.para])).toEqual([["ana_teste", "ana_nova"]]);
    const bia = await pessoa("bia_teste");
    for (const n of ["ana_teste", "ANA_Teste", "ana_nova"]) expect(await tenta(trocarNick(bia, n)), n).toBe("nick_ocupado");
    const novo = await novoUsuario(db, "novo@contas.interno.test");
    await expect(servidor("insert into pessoas (id, nick) values ($1,'Ana_Teste')", [novo])).rejects.toThrow(/já foi de outra pessoa/);
    expect(await servidor("select public.nick_ja_usado('ANA_teste')")).toBe(true);
    expect(await tenta(trocarNick(ana, "ana_teste"))).toBe("certo");
    await db.query("delete from pessoas where id = $1", [ana]); // nem depois de apagada
    expect(await tenta(trocarNick(bia, "ana_nova"))).toBe("nick_ocupado");
    // Só fica livre o de quem nunca foi ligado a sistema nenhum: dá para refazer um cadastro errado.
    const engano = await pessoa("engano_teste");
    await db.query("delete from pessoas where id = $1", [engano]);
    expect(await tenta(trocarNick(bia, "engano_teste"))).toBe("certo");
  });
  it("fora do formato, o mesmo, ou com o número velho: nada muda. O mesmo nick, com o Hub ainda sem mandar, é escolher que ele fica", async () => {
    for (const n of ["ab", "com espaço", "x".repeat(31), "a@b", ""]) expect(await tenta(trocarNick(ana, n)), n).toBe("formato");
    expect(await tenta(trocarNick(ana, "outro_nick", cd, 7))).toBe("mudou");
    expect(await versao()).toBe(0);
    await trocarNick(ana, "ana_teste");
    expect(await linha()).toMatchObject({ nick: "ana_teste", nm: true });
    expect(await tenta(trocarNick(ana, "ana_teste"))).toBe("ja_tem");
  });
  it("de quem ainda não entrou pelo Hub: muda o login daqui, e nenhum sistema passa a segui-lo", async () => {
    const bia = await pessoa("bia_teste");
    await ligar(bia, "a", false);
    await trocarNick(bia, "bia_nova");
    expect(await linha(bia)).toMatchObject({ nick: "bia_nova", nm: false });
    expect((await ouve("a", bia))!.nick).toEqual({ manda: false });
  });
});

describe("o par de cada pool", () => {
  it("é pelo identificador; mudar o par avisa quem está nela, com número novo, e só quem usa aquele sistema", async () => {
    await trocarPool(ana, azul);
    const v = await versao();
    await semAvisos();
    expect(await como(cd, "select public.ligar_pool($1,'a','la-nova','la-azul')", [azul])).toBe(1);
    expect((await ouve())!.pool).toMatchObject({ situacao: "tem", ref: "la-nova" });
    expect(await versao()).toBeGreaterThan(v);
    expect(await avisos()).toEqual(["a"]);
    expect(await como(cd, "select public.ligar_pool($1,'b','no-b',null)", [azul])).toBe(0);
    await como(cd, "select public.ligar_pool($1,'a',null,'la-nova')", [azul]);
    expect((await ouve())!.pool).toEqual({ manda: true, situacao: "sem_par" });
    await como(cd, "select public.mudar_pool($1,'Anil',true)", [azul]); // o nome não é o par
    expect((await linha()).pool).toBe("Anil");
  });
  it("recusa: o de outra, o que mudou no meio, identificador estranho, pool ou sistema que não existe, nome repetido ou vazio", async () => {
    const par = (p: number, s: string, ref: string | null, vista: string | null) => tenta(como(cd, "select public.ligar_pool($1,$2,$3,$4)", [p, s, ref, vista]));
    expect(await par(azul, "a", "la-verde", "la-azul")).toBe("par_ocupado");
    expect(await par(azul, "a", "outra", "x")).toBe("mudou");
    expect(await par(azul, "a", "'; drop", "la-azul")).toBe("ref");
    expect(await par(999_999, "a", "x", null)).toMatch(/não encontrado/);
    expect(await par(azul, "z", "x", null)).toMatch(/não encontrado/);
    expect(await um("select ref from pools_nos_sistemas where pool_id = $1", [azul])).toBe("la-azul");
    expect(await tenta(como(cd, "select public.criar_pool(' AZUL ')"))).toBe("nome_repetido");
    for (const n of ["", "   ", null, "x".repeat(61)]) expect(await tenta(como(cd, "select public.criar_pool($1)", [n]))).toBe("nome");
    expect(await tenta(como(cd, "select public.mudar_pool($1,'azul',true)", [verde]))).toBe("nome_repetido");
  });
});

describe("a resposta do sistema", () => {
  it("vale só sobre o número de agora, com a chave dele, e fica à vista do dono", async () => {
    await trocarPool(ana, azul);
    const v = await versao();
    await expect(dizer(v, "aplicado", "a", "errada")).rejects.toThrow(/chave do sistema invalida/);
    expect([await dizer(v - 1, "aplicado"), await dizer(v, "aplicado", "b")]).toEqual([false, false]);
    expect(await dizer(v, "nick_repetido")).toBe(true);
    expect((await ouve())!.dita).toBe("nick_repetido");
    const visto = await como<{ sistemas: Record<string, unknown>[] }>(cd, "select public.ver_cadastro($1)", [ana]);
    expect(visto.sistemas).toEqual([{ id: "a", conta: contaA, entrou: true, ref: "la-azul", chegou: true, situacao: "nick_repetido" }]);
    await expect(dizer(v, "inventada")).rejects.toThrow(/check constraint/);
    await como(cd, "select public.mandar_cadastro_de_novo($1)", [ana]);
    expect((await ouve())!.dita).toBeNull();
    expect(await versao()).toBeGreaterThan(v);
  });
  it("mandar de novo, com o Hub sem mandar em nada: recusado, e nenhum aviso sai", async () => {
    expect(await tenta(como(cd, "select public.mandar_cadastro_de_novo($1)", [ana]))).toBe("nao_manda");
    expect(await avisos()).toEqual([]);
  });
  it("o vigia mede o que parou, o que foi recusado e o sistema à frente; e quem não é mandado pelo Hub não conta", async () => {
    const medir = async () => (await db.query<{ grupo: string; alvo: string }>("select * from public.vigia_medir()")).rows.filter((l) => l.grupo.startsWith("cadastro")).map((l) => `${l.grupo} ${l.alvo}`);
    await db.exec("update contas_ligadas set ligado_em = now() - interval '1 day'; update acessos set concedido_em = now() - interval '1 day'");
    expect(await medir()).toEqual([]);
    await trocarPool(ana, azul);
    expect(await medir()).toEqual([]);
    await db.exec("update pessoas set cadastro_mudou_em = now() - interval '6 minutes'");
    expect(await medir()).toEqual(["cadastro_parado a"]);
    for (const [sit, dito] of [["aplicado", []], ["ainda_nao_virou", []], ["nao_usa", []], ["pool_sem_par", ["cadastro_recusado a"]], ["antigo", ["cadastro_a_frente a"]]] as const) {
      await dizer(await versao(), sit);
      expect(await medir(), sit).toEqual(dito);
    }
    const protecao = async () => (await db.query<{ grupo: string }>("select * from public.vigia_medir()")).rows.some((l) => l.grupo === "protecao_do_hub");
    expect(await protecao()).toBe(false);
    for (const g of ["cadastro_nasce_vazio", "guardar_nick", "cadastro_mudou"]) {
      await db.exec(`alter table pessoas disable trigger ${g}`);
      expect(await protecao(), g).toBe(true);
      await db.exec(`alter table pessoas enable trigger ${g}`);
    }
  });
});

describe("a cópia inicial", () => {
  const trazer = (ref: string | null, nick: string | null, conta = contaA, p = ana) => como<Record<string, string>>(cd, "select public.trazer_cadastro($1,$2,$3,$4)", [p, conta, ref, nick]);
  const porCopiar = () => servidor<string | undefined>("select pessoa_id from public.copias_da_virada()");
  it("um dono traz: a pool pelo par, o nick só se já é o mesmo; a segunda vez não muda nada, nem o que mudou depois", async () => {
    expect(await trazer("la-azul", "ANA_teste")).toEqual({ pool: "copiada", nick: "igual" });
    expect(await linha()).toEqual({ nick: "ana_teste", pool: "Azul", pm: true, nm: true, pd: true });
    await trocarPool(ana, verde);
    const v = await versao();
    expect(await trazer("la-azul", "ana_teste")).toEqual({ pool: "ja_manda", nick: "ja_manda" });
    expect([(await linha()).pool, await versao()]).toEqual(["Verde", v]);
  });
  it("nick diferente, pool sem par, e sem pool: o Hub continua sem mandar neles, e nada é avisado", async () => {
    expect(await trazer("la-desconhecida", "outra_ana")).toEqual({ pool: "sem_par", nick: "diferente" });
    expect(await trazer(null, null)).toEqual({ pool: "sem_pool", nick: "sem_nick" });
    expect(await linha()).toMatchObject({ nick: "ana_teste", pool: null, pm: false, nm: false });
    expect([await avisos(), await versao(), await atos("cadastro_copiado")]).toEqual([[], 0, []]);
    // Um só dos dois.
    expect(await trazer("la-azul", "outra_ana")).toEqual({ pool: "copiada", nick: "diferente" });
    expect(await linha()).toMatchObject({ pool: "Azul", pm: true, nm: false });
  });
  it("só do sistema-origem, só da conta ligada, e só de quem já entrou por lá", async () => {
    expect(await tenta(trazer("la-azul", "ana_teste", randomUUID()))).toBe("outra_conta");
    const bia = await pessoa("bia_teste");
    const contaB = await ligar(bia, "b");
    expect(await tenta(trazer("la-azul", "bia_teste", contaB, bia))).toBe("outra_conta");
    const contaDaBia = await ligar(bia, "a", false);
    expect(await tenta(trazer("la-azul", "bia_teste", contaDaBia, bia))).toBe("outra_conta");
    await um("select public.definir_origem_do_cadastro(null)");
    expect(await tenta(trazer("la-azul", "ana_teste"))).toBe("outra_conta");
  });
  it("quem acabou de virar entra na lista uma vez, e o servidor só copia quem está nela", async () => {
    expect(await porCopiar()).toBe(ana);
    expect(await servidor("select public.copiar_na_virada($1,$2,'la-azul','ana_teste')", [ana, contaA])).toEqual({ pool: "copiada", nick: "igual" });
    expect(await linha()).toMatchObject({ pool: "Azul", pm: true, nm: true, pd: false });
    expect((await atos("cadastro_copiado")).map((l) => [l.quem, l.alvo.pool, l.alvo.nick])).toEqual([[null, "Azul", true]]);
    expect(await porCopiar()).toBeUndefined();
    // Fora da lista, a chave do servidor não muda ninguém. Entrar de novo não põe ninguém nela.
    await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [ana, contaA]);
    const v = await versao();
    expect(await servidor("select public.copiar_na_virada($1,$2,'la-verde','ana_teste')", [ana, contaA])).toBeNull();
    expect([(await linha()).pool, await versao()]).toEqual(["Azul", v]);
    // Virar no B não traz nada: ele não é a origem.
    const bia = await pessoa("bia_teste");
    await ligar(bia, "b");
    expect(await porCopiar()).toBeUndefined();
  });
  it("retirada antes da cópia: sai da vista, e volta com ela", async () => {
    await db.query("delete from acessos where pessoa_id = $1", [ana]);
    expect(await porCopiar()).toBeUndefined();
    expect(await servidor("select public.copiar_na_virada($1,$2,'la-azul','ana_teste')", [ana, contaA])).toBeNull();
    await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','jogador',$1)", [ana]);
    expect(await porCopiar()).toBe(ana);
  });
});

describe("sair do grupo e voltar", () => {
  const naLista = () => servidor<string | undefined>("select pessoa_id from public.copias_da_virada()");
  beforeEach(async () => {
    await ligar(ana, "b");
    await trocarPool(ana, azul);
    await trocarNick(ana, "ana_nova");
    await semAvisos();
  });
  it("saiu no sistema-origem: o Hub deixa de mandar em todos, e na volta o que vale é o que estiver lá", async () => {
    const antes = await versao();
    const v = Number(await saiu());
    expect(v).toBeGreaterThanOrEqual(antes);
    expect(await linha()).toEqual({ nick: "ana_nova", pool: null, pm: false, nm: false, pd: false });
    for (const s of ["a", "b"]) expect(await ouve(s)).toMatchObject({ nick: { manda: false }, pool: { manda: false } });
    expect(await versao()).toBeGreaterThan(v);
    expect((await atos("cadastro_solto")).map((l) => [l.quem, l.alvo.pool, l.alvo.porque])).toEqual([[null, "Azul", "grupo"]]);
    expect(await tenta(trocarPool(ana, verde))).toBe("ainda_nao_entrou");
    expect(Number(await saiu())).toBe(v); // a resposta se perdeu e o sistema repete
    // Voltou: nada vai sozinho. Ela aparece em "Trazer", e só um dono confirma a pool que está lá agora.
    await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [ana, contaA]);
    expect(await naLista()).toBeUndefined();
    expect(await servidor("select public.copiar_na_virada($1,$2,'la-verde','ana_nova')", [ana, contaA])).toBeNull();
    expect(await linha()).toMatchObject({ pool: null, pm: false, nm: false });
    expect(await como(cd, "select pessoa_id from public.cadastros_por_trazer()")).toBe(ana);
    expect(await como(cd, "select public.trazer_cadastro($1,$2,'la-verde','ana_nova')", [ana, contaA])).toEqual({ pool: "copiada", nick: "igual" });
    expect(await linha()).toMatchObject({ pool: "Verde", pm: true, nm: true, pd: true });
  });
  describe("a pool que um dono escolheu não é trocada sem um dono, e o B não ouve outra", () => {
    beforeEach(async () => {
      await como(cd, "select public.ligar_pool($1,'b','b-azul',null)", [azul]);
      await como(cd, "select public.ligar_pool($1,'b','b-verde',null)", [verde]);
      await servidor("select public.copiar_na_virada($1,$2,'la-verde','ana_nova')", [ana, contaA]); // a primeira virada, já resolvida: o dono tinha escolhido antes
      expect((await ouve("b"))!.pool).toMatchObject({ situacao: "tem", ref: "b-azul", por_dono: true });
    });
    /** O que o vigia faria numa volta, com a origem respondendo Verde. */
    const vigia = async () => (await naLista()) === undefined ? "ninguém na lista" : servidor("select public.copiar_na_virada($1,$2,'la-verde','ana_nova')", [ana, contaA]);
    const mudou = async () => ({ hub: await linha(), nick: (await ouve("b"))!.nick, pool: (await ouve("b"))!.pool });
    const PARADO = { hub: { nick: "ana_nova", pool: null, pm: false, nm: false, pd: false }, nick: { manda: false }, pool: { manda: false } }; // o B fica com a que tem
    it("só com a chave do sistema-origem, quantas vezes for: saiu, voltou, e a cópia", async () => {
      for (let i = 0; i < 2; i++) {
        await saiu();
        await comPapel("anon", {}, "select public.avisar_ligacao('a','chave-a',$1,$2,true)", [ana, contaA]);
        expect(await vigia()).toBe("ninguém na lista");
        expect(await mudou()).toEqual(PARADO);
      }
      expect(await atos("cadastro_copiado")).toEqual([]);
    });
    it("com a sessão da equipe: desligar a conta na origem, ligar de novo, e a pessoa entra", async () => {
      for (const conta of [contaA, randomUUID()]) {
        await como(ct, "select public.apagar_ligacao($1,'a')", [ana]);
        await como(ct, "select public.ligar_conta($1,'a',$2)", [ana, conta]);
        await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [ana, conta]);
        expect(await vigia()).toBe("ninguém na lista");
        expect(await mudou()).toEqual(PARADO);
      }
      expect(await atos("cadastro_copiado")).toEqual([]);
    });
  });
  it("quem já foi copiada uma vez também espera um dono na volta, mesmo que a cópia não tenha achado o que trazer", async () => {
    for (const ref of ["la-azul", null]) {
      const p = await pessoa(ref ? "bia_teste" : "caio_teste");
      const conta = await ligar(p, "a");
      const copiar = () => servidor("select public.copiar_na_virada($1,$2,$3,'outro_de_la')", [p, conta, ref]);
      expect(await copiar()).toEqual({ pool: ref ? "copiada" : "sem_pool", nick: "diferente" });
      await comPapel("anon", {}, "select public.cadastro_saiu('a','chave-a',$1)", [p]);
      await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [p, conta]);
      expect(await copiar()).toBeNull();
    }
  });
  it("a marca não se apaga, nem por quem escreve direto na tabela; e quem saiu antes de qualquer cópia ainda tem a dela", async () => {
    await db.query("update pessoas set copia_feita = false where id = $1", [ana]);
    expect(await um("select copia_feita from pessoas where id = $1", [ana])).toBe(true);
    const bia = await pessoa("bia_teste");
    const conta = await ligar(bia, "a");
    await comPapel("anon", {}, "select public.cadastro_saiu('a','chave-a',$1)", [bia]);
    await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [bia, conta]);
    expect(await servidor("select public.copiar_na_virada($1,$2,'la-azul','bia_teste')", [bia, conta])).toEqual({ pool: "copiada", nick: "igual" });
  });
  it("sem origem definida, a saída de um sistema não solta ninguém, e a entrada não põe ninguém na lista", async () => {
    await um("select public.definir_origem_do_cadastro(null)");
    for (const s of ["a", "b"]) await saiu(s);
    expect(await linha()).toMatchObject({ pool: "Azul", pm: true, nm: true });
    expect(await atos("cadastro_solto")).toEqual([]);
    const bia = await pessoa("bia_teste");
    await ligar(bia, "a");
    expect(await um("select count(*)::int from cadastros_a_copiar where pessoa_id = $1", [bia])).toBe(0);
  });
  it("entrar e sair prendem as linhas na mesma ordem: primeiro a pessoa, depois a ligação", async () => {
    for (const f of ["avisar_ligacao", "cadastro_saiu"]) {
      const corpo = await um<string>("select prosrc from pg_proc where proname = $1", [f]);
      const pessoa = corpo.indexOf("perform 1 from pessoas where id = p_sub for update");
      expect(pessoa, f).toBeGreaterThan(-1);
      expect(corpo.search(/(from|update) contas_ligadas/), f).toBeGreaterThan(pessoa);
    }
    // A função mudou de lugar, e não de regra nem de quem a chama.
    expect(await um("select public.avisar_ligacao('a','chave-a',$1,$2,true)", [ana, randomUUID()])).toBe(false);
    await expect(um("select public.avisar_ligacao('a','errada',$1,$2,true)", [ana, contaA])).rejects.toThrow(/chave do sistema invalida/);
  });
  it("saiu em outro sistema: o Hub continua mandando, e só esquece o que aquele tinha respondido", async () => {
    const v = Number(await saiu("b"));
    expect(await linha()).toMatchObject({ pool: "Azul", pm: true, nm: true });
    expect((await ouve("a"))!.versao).toBeGreaterThan(v); // na volta, o valor de agora é mais novo que o limite
    expect(await atos("cadastro_solto")).toEqual([]);
  });
  it("a chave errada não solta ninguém, e a pessoa que o Hub não conhece não é erro", async () => {
    await expect(saiu("a", "chave-b")).rejects.toThrow(/chave do sistema invalida/);
    expect((await linha()).pool).toBe("Azul");
    expect(await comPapel("anon", {}, "select public.cadastro_saiu('a','chave-a',$1)", [randomUUID()])).toBeNull();
  });
  it("retirar e devolver não mexem na pool nem no nick", async () => {
    await como(ct, "select public.retirar_acesso($1,'a')", [ana]);
    expect(await linha()).toMatchObject({ nick: "ana_nova", pool: "Azul", pm: true, nm: true });
    await trocarPool(ana, verde); // mudou enquanto ela estava fora
    await como(ct, "select public.dar_acesso($1,'a','jogador')", [ana]);
    expect((await ouve())!.pool).toMatchObject({ situacao: "tem", ref: "la-verde" });
  });
  it("a ligação com a conta errada, desfeita ou trocada: a pool que veio dela não segue para a certa", async () => {
    await como(ct, "select public.ligar_conta($1,'a',$2)", [ana, randomUUID()]);
    expect(await linha()).toMatchObject({ pool: null, pm: false, nm: false });
    expect(await um("select ligado_em from contas_ligadas where pessoa_id = $1 and sistema_id = 'a'", [ana])).toBeNull();
    expect((await atos("cadastro_solto")).map((l) => [l.quem, l.alvo.porque])).toEqual([[time, "ligacao"]]);
    // No B, que não é a origem, o Hub continua mandando.
    const bia = await pessoa("bia_teste");
    await ligar(bia, "a");
    await ligar(bia, "b");
    await trocarPool(bia, azul);
    await como(ct, "select public.apagar_ligacao($1,'b')", [bia]);
    expect((await linha(bia)).pool).toBe("Azul");
    await como(ct, "select public.apagar_ligacao($1,'a')", [bia]);
    expect((await linha(bia)).pool).toBeNull();
  });
});

it("o roteiro do dono único, como está escrito: muda a própria pool e o próprio nick pelo painel, anota e avisa os sistemas", async () => {
  await ligar(dono, "a");
  await semAvisos();
  // Sozinho, ele ainda VÊ os próprios, com o motivo de uma recusa: é só leitura.
  expect(await como<{ nick: string }>(cd, "select public.ver_cadastro($1)", [dono])).toMatchObject({ nick: "dono_teste", liberado: true });
  const texto = readFileSync(join(RAIZ, "roteiros", "equipe.md"), "utf8").replace(/\r\n/g, "\n").split("## 8. Dono único")[1]!;
  const [daPool, doNick, deNovo] = [...texto.matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]!);
  const rodar = async (c: string, de: Record<string, string>) => (await db.query(Object.entries(de).reduce((s, [k, v]) => s.replaceAll(k, v), c))).rows.length;
  expect(await rodar(deNovo!, { "<nick>": "Dono_Teste" })).toBe(0); // o Hub ainda não manda
  expect(await rodar(daPool!, { "<nick>": "Dono_Teste", "<pool>": "não há" })).toBe(0);
  expect(await rodar(daPool!, { "<nick>": "Dono_Teste", "<pool>": "azul" })).toBe(1);
  expect(await rodar(doNick!, { "<nick novo>": "dono_novo", "<nick>": "dono_teste" })).toBe(1);
  expect(await linha(dono)).toEqual({ nick: "dono_novo", pool: "Azul", pm: true, nm: true, pd: true });
  expect(await avisos(dono)).toEqual(["a", "a"]);
  expect([(await atos("pool"))[0]!.alvo, (await atos("nick"))[0]!.alvo]).toMatchObject([{ de: null, para: "Azul", mandava: false }, { de: "dono_teste", para: "dono_novo" }]);
  expect((await ouve("a", dono))!.pool).toMatchObject({ ref: "la-azul" });
  const v = await versao(dono);
  expect(await rodar(deNovo!, { "<nick>": "dono_novo" })).toBe(1);
  expect([await versao(dono) > v, await avisos(dono), (await atos("cadastro_de_novo")).length]).toEqual([true, ["a", "a", "a"], 1]);
});
