import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { bancoDoHub, como, evento, gancho, novoUsuario, sessaoDaEquipe } from "./apoio.ts";
import { hashDaChave } from "../../src/lib/regras.ts";

const CLIENTE_A = "11111111-1111-4111-8111-111111111111";
const CLIENTE_B = "22222222-2222-4222-8222-222222222222";
const CHAVE_A = "chave-ficticia-do-sistema-a";
/** O número de uma conta de mentira: o mesmo nome dá sempre o mesmo. */
const contaDe = (nome: string) => createHash("md5").update(nome).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");

let db: PGlite;
let dono: string, ana: string, dani: string, eva: string, inativa: string, semCadastro: string;

beforeAll(async () => {
  db = await bancoDoHub();
  dono = await novoUsuario(db, "dono_teste@contas.interno.test");
  ana = await novoUsuario(db, "ana_teste@contas.interno.test");
  dani = await novoUsuario(db, "dani_teste@contas.interno.test");
  eva = await novoUsuario(db, "eva_teste@contas.interno.test");
  inativa = await novoUsuario(db, "ines_teste@contas.interno.test");
  semCadastro = await novoUsuario(db, "solto@contas.interno.test");
  await db.query(
    `insert into pessoas (id, nick, papel_hub, ativo, trocar_senha, email_contato) values
      ($1,'dono_teste','dono',true,false,null), ($2,'ana_teste','nenhum',true,false,'ana@exemplo.test'),
      ($3,'dani_teste','nenhum',true,false,null), ($4,'eva_teste','nenhum',true,true,null),
      ($5,'ines_teste','nenhum',false,false,null)`,
    [dono, ana, dani, eva, inativa],
  );
  await db.query(
    `insert into sistemas (id, nome, client_id, chave_hash) values ('a','Sistema A',$1,$2), ('b','Sistema B',$3,$4)`,
    [CLIENTE_A, hashDaChave(CHAVE_A), CLIENTE_B, hashDaChave("outra-chave-ficticia")],
  );
  for (const p of [ana, eva, inativa]) {
    await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','jogador',$2)", [p, dono]);
    await db.query(
      "insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,'a',$2,'confirmada',$3)",
      [p, contaDe(p), dono],
    );
  }
  // dani: tem ligação no A mas nenhum acesso; ana: acesso ao B sem ligação confirmada
  await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'b','jogador',$2)", [ana, dono]);
});

describe("gancho do token do Hub: a trava de quem entra em qual sistema", () => {
  it("deixa a sessão do próprio Hub de pessoa ativa", async () => {
    expect((await gancho(db, evento(ana))).deixou).toBe(true);
  });
  it("nega quem não tem linha em pessoas", async () => {
    expect((await gancho(db, evento(semCadastro))).deixou).toBe(false);
  });
  it("nega pessoa inativa, com ou sem cliente", async () => {
    expect((await gancho(db, evento(inativa))).deixou).toBe(false);
    expect((await gancho(db, evento(inativa, { client_id: CLIENTE_A }))).deixou).toBe(false);
  });
  it("deixa token de sistema para quem tem acesso e ligação confirmada", async () => {
    expect((await gancho(db, evento(ana, { client_id: CLIENTE_A }))).deixou).toBe(true);
  });
  it("lê o client_id também de dentro das declarações", async () => {
    const ev = JSON.stringify({ user_id: dani, claims: { sub: dani, client_id: CLIENTE_A } });
    expect((await gancho(db, ev)).deixou).toBe(false);
  });
  it("nega sem linha em acessos (o caso de aprovar direto pela API)", async () => {
    const r = await gancho(db, evento(dani, { client_id: CLIENTE_A }));
    expect(r.deixou).toBe(false);
    expect(r.mensagem).toMatch(/Sem acesso/);
  });
  it("nega com troca de senha pendente, mas deixa a sessão do Hub para ela trocar", async () => {
    expect((await gancho(db, evento(eva, { client_id: CLIENTE_A }))).deixou).toBe(false);
    expect((await gancho(db, evento(eva))).deixou).toBe(true);
  });
  it("nega acesso sem ligação confirmada pelo time", async () => {
    const r = await gancho(db, evento(ana, { client_id: CLIENTE_B }));
    expect(r.deixou).toBe(false);
    expect(r.mensagem).toMatch(/não confirmada/);
  });
  it("nega cliente desconhecido", async () => {
    expect((await gancho(db, evento(ana, { client_id: "33333333-3333-4333-8333-333333333333" }))).deixou).toBe(false);
  });
  it("o papel do Auth consegue chamar o gancho; quem está logado não", async () => {
    const auth = await como(db, "supabase_auth_admin", {}, "select public.gancho_token($1::jsonb) as g", [evento(ana)]);
    expect(auth.erro).toBeNull();
    const logado = await como(db, "authenticated", { sub: ana }, "select public.gancho_token($1::jsonb) as g", [evento(ana)]);
    expect(logado.erro).toMatch(/permission denied/);
  });
  it("o gancho antes de criar usuário recusa sempre", async () => {
    const r = await db.query<{ g: { error?: unknown } }>("select public.gancho_antes_de_criar('{}'::jsonb) as g");
    expect(r.rows[0]!.g.error).toBeDefined();
  });
});

describe("Permissões do Hub", () => {
  it("a pessoa lê só a própria linha", async () => {
    const r = await como<{ nick: string }>(db, "authenticated", { sub: ana }, "select nick from pessoas");
    expect(r.linhas.map((l) => l.nick)).toEqual(["ana_teste"]);
  });
  it("a equipe lê todas, na sessão que passou pela segunda etapa; sem ela, só a própria linha", async () => {
    const r = await como<{ nick: string }>(db, "authenticated", await sessaoDaEquipe(db, dono), "select nick from pessoas");
    expect(r.linhas.length).toBe(5);
    const sem = await como<{ nick: string }>(db, "authenticated", { sub: dono }, "select nick from pessoas");
    expect(sem.linhas.map((l) => l.nick)).toEqual(["dono_teste"]);
  });
  it("token de sistema (com client_id) não lê nenhuma tabela, nem a da própria pessoa", async () => {
    const claims = { sub: ana, client_id: CLIENTE_A };
    for (const sql of ["select id from pessoas", "select pessoa_id from acessos", "select pessoa_id from contas_ligadas"]) {
      const semCliente = await como(db, "authenticated", { sub: ana }, sql);
      expect(semCliente.linhas.length, sql).toBeGreaterThan(0); // o controle: sem client_id ela lê
      const r = await como(db, "authenticated", claims, sql);
      expect(r.erro, sql).toBeNull();
      expect(r.linhas.length, sql).toBe(0);
    }
    const equipe = await como(db, "authenticated", { sub: dono, client_id: CLIENTE_A }, "select id from sistemas");
    expect(equipe.linhas.length).toBe(0);
  });
  it("ninguém logado lê email_contato nem chave_hash", async () => {
    expect((await como(db, "authenticated", { sub: ana }, "select email_contato from pessoas")).erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: dono }, "select chave_hash from sistemas")).erro).toMatch(/permission denied/);
  });
  it("ninguém logado escreve: nem a própria pessoa, nem a equipe", async () => {
    const sql = "insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','admin',$1)";
    expect((await como(db, "authenticated", { sub: dani }, sql, [dani])).erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: dono }, sql, [dani])).erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: ana }, "update pessoas set papel_hub = 'dono' where id = $1", [ana])).erro).toMatch(/permission denied/);
  });
  it("sem sessão não lê nada, e as tabelas só do servidor ficam fechadas", async () => {
    expect((await como(db, "anon", {}, "select id from pessoas")).erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: dono }, "select * from fila_avisos")).erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: dono }, "select * from enderecos_autorizados")).erro).toMatch(/permission denied/);
  });
});

describe("Portas do Hub para os sistemas", () => {
  it("recusa chave errada e chave de outro sistema", async () => {
    const errada = await como(db, "anon", {}, "select public.estado_da_pessoa('a', 'errada', $1)", [ana]);
    expect(errada.erro).toMatch(/chave do sistema invalida/);
    const trocada = await como(db, "anon", {}, "select public.estado_da_pessoa('b', $1, $2)", [CHAVE_A, ana]);
    expect(trocada.erro).toMatch(/chave do sistema invalida/);
  });
  it("devolve o estado da pessoa naquele sistema", async () => {
    const r = await como<{ e: Record<string, unknown> }>(db, "anon", {}, "select public.estado_da_pessoa('a', $1, $2) as e", [CHAVE_A, ana]);
    expect(r.erro).toBeNull();
    expect(r.linhas[0]!.e).toMatchObject({ existe: true, ativo: true, papel: "jogador", conta_ref: contaDe(ana), estado_da_ligacao: "confirmada" });
    expect(Number(r.linhas[0]!.e.versao)).toBeGreaterThan(0); // o número da ligação vai junto
  });
  it("o número da ligação cresce a cada mudança, e a ligação de quem recebe a conta depois é sempre maior", async () => {
    // direto na tabela: o que se confere aqui é o gatilho que numera, não a porta dos sistemas
    const versaoDe = async (quem: string) =>
      (await db.query<{ versao: string }>("select versao from contas_ligadas where pessoa_id = $1 and sistema_id = 'b'", [quem])).rows.map((l) => Number(l.versao))[0] ?? null;
    const um = await novoUsuario(db, "versao_um@contas.interno.test");
    const dois = await novoUsuario(db, "versao_dois@contas.interno.test");
    await db.query("insert into pessoas (id, nick) values ($1,'versao_um'), ($2,'versao_dois')", [um, dois]);
    expect(await versaoDe(um)).toBeNull(); // sem ligação, sem número
    await db.query(`insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,'b','${contaDe("conta-v")}','confirmada',$2)`, [um, dono]);
    const v1 = (await versaoDe(um))!;
    await db.query("update contas_ligadas set ligado_em = now() where pessoa_id = $1 and sistema_id = 'b'", [um]);
    const v2 = (await versaoDe(um))!;
    expect(v2).toBeGreaterThan(v1);
    // ninguém escolhe o número: o que vier escrito é trocado
    await db.query("update contas_ligadas set versao = 1 where pessoa_id = $1 and sistema_id = 'b'", [um]);
    const v3 = (await versaoDe(um))!;
    expect(v3).toBeGreaterThan(v2);
    // o time tira a conta de uma pessoa e dá a outra
    await db.query("delete from contas_ligadas where pessoa_id = $1 and sistema_id = 'b'", [um]);
    await db.query(`insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por, versao) values ($1,'b','${contaDe("conta-v")}','confirmada',$2, 0)`, [dois, dono]);
    expect((await versaoDe(dois))!).toBeGreaterThan(v3);
  });
  it("sem acesso, inativa ou desconhecida: ativo falso", async () => {
    const q = "select public.estado_da_pessoa('a', $1, $2) as e";
    for (const quem of [dani, inativa, semCadastro]) {
      const r = await como<{ e: { ativo: boolean } }>(db, "anon", {}, q, [CHAVE_A, quem]);
      expect(r.linhas[0]!.e.ativo).toBe(false);
    }
  });
  it("avisar_ligacao: só aceita a conta prevista; a_criar vira confirmada uma vez", async () => {
    const q = "select public.avisar_ligacao('a', $1, $2, $3, $4) as ok";
    const errada = await db.query<{ ok: boolean }>(q, [CHAVE_A, ana, contaDe("outra-conta"), true]);
    expect(errada.rows[0]!.ok).toBe(false);
    const certa = await db.query<{ ok: boolean }>(q, [CHAVE_A, ana, contaDe(ana), true]);
    expect(certa.rows[0]!.ok).toBe(true);
    const ligado = await db.query<{ ligado_em: string | null }>("select ligado_em from contas_ligadas where pessoa_id = $1 and sistema_id = 'a'", [ana]);
    expect(ligado.rows[0]!.ligado_em).not.toBeNull();

    await db.query("insert into contas_ligadas (pessoa_id, sistema_id, estado, confirmado_por) values ($1,'a','a_criar',$2)", [dani, dono]);
    expect((await db.query<{ ok: boolean }>(q, [CHAVE_A, dani, contaDe("conta-nova"), true])).rows[0]!.ok).toBe(false); // entrada com a_criar nunca vale
    expect((await db.query<{ ok: boolean }>(q, [CHAVE_A, dani, contaDe("conta-nova"), false])).rows[0]!.ok).toBe(true);
    expect((await db.query<{ ok: boolean }>(q, [CHAVE_A, dani, contaDe("conta-trocada"), false])).rows[0]!.ok).toBe(false);
  });
  it("uma conta do sistema pertence a uma pessoa só", async () => {
    await expect(
      db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,'a',$2,'confirmada',$3)", [dono, contaDe(ana), dono]),
    ).rejects.toThrow(/duplicate key/);
  });
});

describe("Retirada, concessão e a fila de avisos", () => {
  it("conceder enfileira concessão; retirar enfileira retirada, revoga o consentimento e apaga as sessões do cliente", async () => {
    await db.query("insert into auth.oauth_consents (user_id, client_id) values ($1,$2)", [dani, CLIENTE_A]);
    await db.query("insert into auth.sessions (user_id, oauth_client_id) values ($1,$2), ($1,null)", [dani, CLIENTE_A]);
    await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','jogador',$2)", [dani, dono]);
    expect((await gancho(db, evento(dani, { client_id: CLIENTE_A }))).deixou).toBe(true);

    await db.query("delete from acessos where pessoa_id = $1 and sistema_id = 'a'", [dani]);
    // (os avisos "mudanca" que a Dani já tinha vêm das ligações criadas no teste de avisar_ligacao)
    const fila = await db.query<{ tipo: string }>("select tipo from fila_avisos where pessoa_id = $1 and tipo <> 'mudanca' order by id", [dani]);
    expect(fila.rows.map((l) => l.tipo)).toEqual(["concessao", "retirada"]);
    const consent = await db.query<{ revoked_at: string | null }>("select revoked_at from auth.oauth_consents where user_id = $1", [dani]);
    expect(consent.rows[0]!.revoked_at).not.toBeNull();
    const sessoes = await db.query<{ oauth_client_id: string | null }>("select oauth_client_id from auth.sessions where user_id = $1", [dani]);
    expect(sessoes.rows).toEqual([{ oauth_client_id: null }]); // a sessão do próprio Hub fica
    expect((await gancho(db, evento(dani, { client_id: CLIENTE_A }))).deixou).toBe(false);
  });
  it("devolver o acesso volta a deixar", async () => {
    await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','jogador',$2)", [dani, dono]);
    expect((await gancho(db, evento(dani, { client_id: CLIENTE_A }))).deixou).toBe(true);
  });
  it("desativar a pessoa avisa cada sistema dela", async () => {
    await db.query("update pessoas set ativo = false where id = $1", [dani]);
    const fila = await db.query<{ tipo: string }>("select tipo from fila_avisos where pessoa_id = $1 order by id desc limit 1", [dani]);
    expect(fila.rows[0]!.tipo).toBe("retirada");
  });
});

describe("mudança na ligação pessoa = conta também avisa o sistema", () => {
  const avisos = async (pessoa: string) => (await db.query<{ n: number }>("select count(*)::int as n from fila_avisos where pessoa_id = $1 and sistema_id = 'b'", [pessoa])).rows[0]!.n;

  it("criar, trocar de conta, recusar e apagar enfileiram aviso; só ligado_em não", async () => {
    const antes = await avisos(eva);
    await db.query(`insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,'b','${contaDe("conta-1")}','confirmada',$2)`, [eva, dono]);
    expect(await avisos(eva)).toBe(antes + 1);
    await db.query("update contas_ligadas set ligado_em = now() where pessoa_id = $1 and sistema_id = 'b'", [eva]);
    expect(await avisos(eva)).toBe(antes + 1);
    await db.query(`update contas_ligadas set conta_ref = '${contaDe("conta-2")}' where pessoa_id = $1 and sistema_id = 'b'`, [eva]);
    expect(await avisos(eva)).toBe(antes + 2);
    await db.query("update contas_ligadas set estado = 'recusada' where pessoa_id = $1 and sistema_id = 'b'", [eva]);
    expect(await avisos(eva)).toBe(antes + 3);
    await db.query("delete from contas_ligadas where pessoa_id = $1 and sistema_id = 'b'", [eva]);
    expect(await avisos(eva)).toBe(antes + 4);
  });
  it("acesso antes da ligação: o estado sai sem conta prevista; com a ligação, sai com ela, e há aviso novo", async () => {
    await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'b','jogador',$2)", [inativa, dono]);
    await db.query("update pessoas set ativo = true where id = $1", [inativa]);
    await db.query("update sistemas set chave_hash = $1 where id = 'b'", [hashDaChave("chave-b")]);
    const q = "select public.estado_da_pessoa('b', 'chave-b', $1) as e";
    const sem = await db.query<{ e: { conta_ref: string | null; ativo: boolean } }>(q, [inativa]);
    expect(sem.rows[0]!.e).toMatchObject({ conta_ref: null, ativo: false });
    const antes = await avisos(inativa);
    await db.query(`insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,'b','${contaDe("conta-da-ines")}','confirmada',$2)`, [inativa, dono]);
    expect(await avisos(inativa)).toBe(antes + 1);
    const com = await db.query<{ e: { conta_ref: string | null; ativo: boolean; estado_da_ligacao: string } }>(q, [inativa]);
    expect(com.rows[0]!.e).toMatchObject({ conta_ref: contaDe("conta-da-ines"), ativo: true, estado_da_ligacao: "confirmada" });
  });
  it("recusada: o estado passa a dizer inativo, e o gancho do token nega", async () => {
    await db.query("update contas_ligadas set estado = 'recusada' where pessoa_id = $1 and sistema_id = 'b'", [inativa]);
    const e = await db.query<{ e: { ativo: boolean } }>("select public.estado_da_pessoa('b', 'chave-b', $1) as e", [inativa]);
    expect(e.rows[0]!.e.ativo).toBe(false);
    expect((await gancho(db, evento(inativa, { client_id: CLIENTE_B }))).deixou).toBe(false);
  });
});

describe("e-mail do Hub não muda para endereço não autorizado", () => {
  it("recusa a troca e mantém o valor no banco", async () => {
    await expect(db.query("update auth.users set email = 'bia@exemplo.test' where id = $1", [ana])).rejects.toThrow(/não permitida/);
    const r = await db.query<{ email: string }>("select email from auth.users where id = $1", [ana]);
    expect(r.rows[0]!.email).toBe("ana_teste@contas.interno.test");
  });
  it("aceita endereço que o time autorizou", async () => {
    await db.query("insert into enderecos_autorizados (email) values ('ana_nova@contas.interno.test')");
    await db.query("update auth.users set email = 'ana_nova@contas.interno.test' where id = $1", [ana]);
    await db.query("insert into enderecos_autorizados (email) values ('ana_teste@contas.interno.test')");
    await db.query("update auth.users set email = 'ana_teste@contas.interno.test' where id = $1", [ana]);
  });
});
