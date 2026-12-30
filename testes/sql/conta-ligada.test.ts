// Uma conta, uma escrita: contas_ligadas só guarda a forma padrão do número da conta. Sem isso, o mesmo número escrito de
// outro jeito passa por outra conta no Hub, e no sistema a conta troca de dono (o golpe inteiro: trava-da-equipe.test.ts).
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SOBE_UM_BANCO, bancoDoHub, bancoDoHubAntesDaTrava, migracaoDaTrava, novoUsuario } from "./apoio.ts";
import { hashDaChave } from "../../src/lib/regras.ts";

const OUTRAS_FORMAS = [(c: string) => c.toUpperCase(), (c: string) => `{${c}}`, (c: string) => c.replaceAll("-", ""), (c: string) => `{${c.replaceAll("-", "").toUpperCase()}}`];
const NAO_E_CONTA = ["", "x,y", "conta-1", ` ${randomUUID()}`, `${randomUUID()}0`];

const sistemas = (db: PGlite) => db.query("insert into sistemas (id, nome, client_id, chave_hash) values ('a','A',gen_random_uuid(),$1), ('b','B',gen_random_uuid(),$1)", [hashDaChave("chave")]);
async function pessoa(db: PGlite, nick: string): Promise<string> {
  const id = await novoUsuario(db, `${nick}@contas.interno.test`);
  await db.query("insert into pessoas (id, nick) values ($1, $2)", [id, nick]);
  return id;
}
const ligar = (db: PGlite, p: string, conta: string | null, s = "a") =>
  db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, $2, $3, $4, $1)", [p, s, conta, conta === null ? "a_criar" : "confirmada"]);
const ligadas = async (db: PGlite) => (await db.query<{ p: string; c: string | null }>("select pessoa_id p, conta_ref c from contas_ligadas order by sistema_id, conta_ref")).rows;

describe("o número da conta, por todo caminho que o grava", () => {
  let db: PGlite;
  let ana: string, bia: string;
  beforeAll(async () => {
    db = await bancoDoHub();
    await sistemas(db);
  });
  beforeEach(async () => {
    await db.exec("delete from contas_ligadas; delete from pessoas; delete from nicks_usados; delete from auth.users");
    [ana, bia] = [await pessoa(db, "ana_teste"), await pessoa(db, "bia_teste")];
  });
  const avisar = async (p: string, conta: string) => (await db.query<{ ok: boolean }>("select public.avisar_ligacao('a', 'chave', $1, $2) as ok", [p, conta])).rows[0]!.ok;

  it("criar, mudar e a resposta do sistema: fica a forma padrão, e a conta que já é de alguém não entra escrita de outro jeito", async () => {
    for (const forma of OUTRAS_FORMAS) {
      const conta = randomUUID();
      await db.exec("delete from contas_ligadas");
      await ligar(db, ana, forma(conta));
      expect(await ligadas(db)).toEqual([{ p: ana, c: conta }]);
      await expect(ligar(db, bia, forma(conta))).rejects.toThrow(/duplicate key/);
      await ligar(db, bia, null);
      await expect(db.query("update contas_ligadas set conta_ref = $2, estado = 'confirmada' where pessoa_id = $1", [bia, forma(conta)])).rejects.toThrow(/duplicate key/);
      await expect(avisar(bia, forma(conta))).rejects.toThrow(/duplicate key/);
      const nova = randomUUID();
      expect(await avisar(bia, forma(nova))).toBe(true);
      expect((await ligadas(db)).find((l) => l.p === bia)!.c).toBe(nova);
    }
  });
  it("o que não é número de conta é recusado, com o motivo; nulo (conta a criar) continua valendo", async () => {
    await ligar(db, bia, null);
    for (const ruim of NAO_E_CONTA) {
      await expect(ligar(db, ana, ruim), ruim).rejects.toMatchObject({ code: "PT400", message: "O número da conta não é válido." });
      await expect(db.query("update contas_ligadas set conta_ref = $2 where pessoa_id = $1", [bia, ruim]), ruim).rejects.toMatchObject({ code: "PT400" });
    }
    await expect(avisar(bia, "x,y")).rejects.toMatchObject({ code: "PT400" });
    expect(await ligadas(db)).toEqual([{ p: bia, c: null }]);
  });
  it("com o gatilho desligado, a outra forma é recusada em vez de entrar", async () => {
    await db.exec("alter table contas_ligadas disable trigger padronizar_conta");
    try {
      for (const forma of OUTRAS_FORMAS) await expect(ligar(db, ana, forma(randomUUID()))).rejects.toThrow(/contas_ligadas_conta_na_forma_padrao/);
      await ligar(db, ana, randomUUID()); // controle
    } finally {
      await db.exec("alter table contas_ligadas enable trigger padronizar_conta");
    }
  });
});

describe("instalar sobre ligações já gravadas de outro jeito", SOBE_UM_BANCO, () => {
  const instalar = (db: PGlite) => db.transaction((tx) => tx.exec(migracaoDaTrava()));
  async function antes() {
    const db = await bancoDoHubAntesDaTrava();
    await sistemas(db);
    return { db, ana: await pessoa(db, "ana_teste"), bia: await pessoa(db, "bia_teste") };
  }
  it("passa à forma padrão e avisa o sistema; a que já estava certa e a conta a criar não mudam", async () => {
    const { db, ana, bia } = await antes();
    const [c1, c2] = [randomUUID(), randomUUID()];
    await ligar(db, ana, c1.toUpperCase());
    await ligar(db, bia, c2);
    await ligar(db, bia, null, "b");
    await db.exec("update fila_avisos set entregue_em = now()");
    await instalar(db);
    expect((await ligadas(db)).sort((x, y) => String(x.c).localeCompare(String(y.c)))).toEqual([{ p: ana, c: c1 }, { p: bia, c: c2 }, { p: bia, c: null }].sort((x, y) => String(x.c).localeCompare(String(y.c))));
    expect((await db.query("select pessoa_id, sistema_id, tipo from fila_avisos where entregue_em is null")).rows).toEqual([{ pessoa_id: ana, sistema_id: "a", tipo: "mudanca" }]);
  });
  it("duas pessoas na mesma conta: para, diz quais, e nada muda; a mesma conta em sistemas diferentes não é problema", async () => {
    const { db, ana, bia } = await antes();
    const conta = randomUUID();
    await ligar(db, ana, conta);
    await ligar(db, bia, conta.toUpperCase(), "b");
    const semProblema = await ligadas(db);
    await ligar(db, bia, conta.toUpperCase());
    const comDuas = await ligadas(db);
    await expect(instalar(db)).rejects.toThrow(new RegExp(`INSTALAÇÃO PARADA: a mesma conta está ligada a mais de uma pessoa \\(conta ${conta} do sistema a: pessoas ${[ana, bia].sort().join(" e ")}\\)`));
    expect(await ligadas(db)).toEqual(comDuas);
    await db.query("delete from contas_ligadas where pessoa_id = $1 and sistema_id = 'a'", [bia]); // o que a mensagem manda fazer
    expect(await ligadas(db)).toEqual(semProblema);
    await instalar(db);
    expect((await ligadas(db)).map((l) => l.c)).toEqual([conta, conta]);
  });
  it("número que não é de conta: para e diz de quem é a ligação", async () => {
    const { db, ana } = await antes();
    await ligar(db, ana, "conta-1");
    await expect(instalar(db)).rejects.toThrow(new RegExp(`INSTALAÇÃO PARADA.*pessoa ${ana} no sistema a`));
    expect(await ligadas(db)).toEqual([{ p: ana, c: "conta-1" }]);
  });
});
