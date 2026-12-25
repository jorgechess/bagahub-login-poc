import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { como, evento, gancho, novoBanco, novoUsuario } from "./apoio.ts";
import { RAIZ } from "../../src/config.ts";

const SUB_CAIO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUB_OUTRA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

let db: PGlite;
let caio: string, bia: string, solta: string;

// Preparar o cenário exige passar por cima da trava da retirada local; só aqui, e dentro de uma transação.
const semTrava = (sql: string) => db.exec(`begin; select set_config('hub.liberando', '1', true); ${sql}; commit;`);
const linha = async (user: string) =>
  (await db.query<{ ativo: boolean; origem: string; hub_sub: string | null }>("select ativo, origem, hub_sub from hub_estado where user_id = $1", [user])).rows[0] ?? null;
const pendencia = async (user: string) => (await db.query("select 1 from hub_ligacao_pendente where user_id = $1", [user])).rows.length === 1;
const gravar = async (user: string, sub: string, ativo: boolean, origem = "aviso", confirmada = true) =>
  (await db.query<{ r: string }>("select public.gravar_estado_do_hub($1, $2, $3, null, null, $4, $5) as r", [user, sub, ativo, origem, confirmada])).rows[0]!.r;

async function estado(user: string, sub: string, ativo: boolean, origem: string, idadeS = 0) {
  await semTrava(`delete from hub_estado where user_id = '${user}'`);
  await db.query(
    `insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem)
     values ($1, $2, $3, now() - make_interval(secs => $4), $5)`,
    [user, sub, ativo, idadeS, origem],
  );
}
const reserva = (ligado: boolean, horas = 12) =>
  db.query("update hub_reserva set ligado = $1, desde = now(), expira_em = now() + make_interval(hours => $2)", [ligado, horas]);
const identidade = (user: string, sub: string) =>
  db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [user, sub]);
const leRegistros = (user: string) =>
  como<{ texto: string }>(db, "authenticated", { sub: user }, "select texto from registros");

beforeAll(async () => {
  db = await novoBanco("sistema-a");
  caio = await novoUsuario(db, "caio_teste@contas.interno.test");
  bia = await novoUsuario(db, "bia@exemplo.test");
  solta = await novoUsuario(db, "solta@exemplo.test");
  await db.query("insert into perfis (id, nick) values ($1,'caio_teste'), ($2,'bia_teste')", [caio, bia]);
  await db.query("insert into registros (dono, texto) values ($1,'registro do caio'), ($2,'registro da bia')", [caio, bia]);
  await db.query("insert into linha_de_base (dono, texto) values ($1,'base do caio')", [caio]);
});

beforeEach(async () => {
  await semTrava("delete from hub_estado; delete from hub_ligacao_pendente; delete from auth.identities; delete from auth.sessions");
  await reserva(false);
});

describe("a trava da retirada local é do banco, não do servidor", () => {
  const retirar = (user: string) => db.query("select public.retirar_local($1)", [user]);

  it("gravação direta não reativa, não troca a origem e não apaga a linha", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await retirar(caio);
    await expect(db.query("update hub_estado set ativo = true where user_id = $1", [caio])).rejects.toThrow(/só o time libera/);
    await expect(db.query("update hub_estado set origem = 'aviso' where user_id = $1", [caio])).rejects.toThrow(/só o time libera/);
    await expect(db.query("delete from hub_estado where user_id = $1", [caio])).rejects.toThrow(/só o time libera/);
    // é exatamente o que o servidor fazia antes: gravar por cima com "on conflict"
    await expect(
      db.query(
        `insert into hub_estado (user_id, hub_sub, ativo, conferido_em, origem) values ($1, $2, true, now(), 'aviso')
         on conflict (user_id) do update set ativo = excluded.ativo, origem = excluded.origem`,
        [caio, SUB_CAIO],
      ),
    ).rejects.toThrow(/só o time libera/);
    expect(await linha(caio)).toMatchObject({ ativo: false, origem: "local" });
  });
  it("o que o Hub manda gravar devolve 'retirada_local' e não muda nada", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await retirar(caio);
    for (const origem of ["aviso", "consulta", "entrada"]) expect(await gravar(caio, SUB_CAIO, true, origem), origem).toBe("retirada_local");
    expect(await linha(caio)).toMatchObject({ ativo: false, origem: "local" });
  });
  it("gravação que chega atrasada, depois da retirada, não a desfaz (a corrida)", async () => {
    expect(await gravar(caio, SUB_CAIO, true)).toBe("gravado"); // o servidor decidiu gravar "ativo"...
    await retirar(caio); // ...o time retirou no meio...
    expect(await gravar(caio, SUB_CAIO, true)).toBe("retirada_local"); // ...e a gravação atrasada não passa
    expect(await linha(caio)).toMatchObject({ ativo: false, origem: "local" });
  });
  it("retirar apaga a pendência e as sessões; vale também para conta que nunca teve estado", async () => {
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    await db.query("insert into auth.sessions (user_id) values ($1)", [bia]);
    await retirar(bia);
    expect(await linha(bia)).toEqual({ ativo: false, origem: "local", hub_sub: null });
    expect(await pendencia(bia)).toBe(false);
    expect((await db.query("select 1 from auth.sessions where user_id = $1", [bia])).rows.length).toBe(0);
    expect((await gancho(db, evento(bia, { authentication_method: "oauth" }))).deixou).toBe(false);
    expect(await gravar(bia, SUB_OUTRA, true)).toBe("retirada_local");
  });
  it("só a liberação do time destrava; depois dela a linha volta a seguir o Hub", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await retirar(caio);
    const lib = await db.query<{ r: { liberado: boolean; hub_sub: string } }>("select public.liberar_retirada_local($1) as r", [caio]);
    expect(lib.rows[0]!.r).toEqual({ liberado: true, hub_sub: SUB_CAIO });
    expect(await linha(caio)).toMatchObject({ ativo: false, origem: "consulta" }); // liberar não reativa sozinho
    expect(await gravar(caio, SUB_CAIO, true)).toBe("gravado");
    expect((await linha(caio))!.ativo).toBe(true);
    // a marca da liberação não fica valendo depois da função
    await retirar(caio);
    await expect(db.query("update hub_estado set ativo = true where user_id = $1", [caio])).rejects.toThrow(/só o time libera/);
  });
  it("liberar quem não está retirado não faz nada; liberar retirada sem estado anterior apaga a linha", async () => {
    const nada = await db.query<{ r: { liberado: boolean } }>("select public.liberar_retirada_local($1) as r", [solta]);
    expect(nada.rows[0]!.r.liberado).toBe(false);
    await retirar(solta);
    await db.query("select public.liberar_retirada_local($1)", [solta]);
    expect(await linha(solta)).toBeNull();
  });
  it("apagar a conta leva a retirada local junto (é a única exclusão aceita)", async () => {
    const temp = await novoUsuario(db, "temporaria@exemplo.test");
    await retirar(temp);
    await db.query("delete from auth.users where id = $1", [temp]);
    expect(await linha(temp)).toBeNull();
  });
  it("quem está logado não chama as funções do time", async () => {
    for (const f of ["retirar_local", "liberar_retirada_local"]) {
      expect((await como(db, "authenticated", { sub: caio }, `select public.${f}($1)`, [caio])).erro, f).toMatch(/permission denied/);
    }
    expect((await como(db, "authenticated", { sub: caio }, "select public.gravar_estado_do_hub($1,$2,true,null,null,'aviso',true)", [caio, SUB_CAIO])).erro).toMatch(/permission denied/);
  });
});

describe("a pendência da primeira ligação acompanha a ligação confirmada pelo time", () => {
  it("acesso dado antes da ligação: sem conta prevista nada nasce; quando a ligação chega, a pendência nasce", async () => {
    expect((await db.query<{ n: number }>("select public.limpar_hub_sub($1) as n", [SUB_OUTRA])).rows[0]!.n).toBe(0);
    expect(await pendencia(bia)).toBe(false);
    expect((await gancho(db, evento(bia, { authentication_method: "password" }))).deixou).toBe(false);
    expect(await gravar(bia, SUB_OUTRA, true, "aviso", true)).toBe("gravado");
    expect(await pendencia(bia)).toBe(true);
    expect((await gancho(db, evento(bia, { authentication_method: "password" }))).deixou).toBe(true);
  });
  it("troca de conta: a pendência e o estado saem da conta antiga e passam para a certa", async () => {
    await gravar(bia, SUB_OUTRA, true);
    await db.query("insert into auth.sessions (user_id) values ($1)", [bia]);
    expect(await gravar(solta, SUB_OUTRA, true)).toBe("gravado"); // o time trocou a conta prevista
    expect(await linha(bia)).toBeNull();
    expect(await pendencia(bia)).toBe(false);
    expect((await db.query("select 1 from auth.sessions where user_id = $1", [bia])).rows.length).toBe(0);
    expect(await pendencia(solta)).toBe(true);
    expect((await gancho(db, evento(bia, { authentication_method: "password" }))).deixou).toBe(false); // a exceção acabou na antiga
    expect((await gancho(db, evento(solta, { authentication_method: "password" }))).deixou).toBe(true);
  });
  it("troca de conta não apaga a retirada local da conta antiga", async () => {
    await gravar(bia, SUB_OUTRA, true);
    await db.query("select public.retirar_local($1)", [bia]);
    expect(await gravar(solta, SUB_OUTRA, true)).toBe("gravado");
    expect(await linha(bia)).toEqual({ ativo: false, origem: "local", hub_sub: null });
    expect((await linha(solta))!.hub_sub).toBe(SUB_OUTRA);
  });
  it("recusada (o Hub passa a dizer inativo e não confirmada): a pendência some e o login antigo é recusado", async () => {
    await gravar(bia, SUB_OUTRA, true);
    expect(await gravar(bia, SUB_OUTRA, false, "aviso", false)).toBe("gravado");
    expect(await pendencia(bia)).toBe(false);
    expect((await gancho(db, evento(bia, { authentication_method: "password" }))).deixou).toBe(false);
  });
  it("ligação apagada no Hub: limpar_hub_sub acaba com a pendência e com o acesso, sem tocar em retirada local", async () => {
    await gravar(bia, SUB_OUTRA, true);
    await estado(caio, SUB_CAIO, true, "entrada");
    await db.query("select public.retirar_local($1)", [caio]);
    expect((await db.query<{ n: number }>("select public.limpar_hub_sub($1) as n", [SUB_OUTRA])).rows[0]!.n).toBe(1);
    expect(await pendencia(bia)).toBe(false);
    expect(await linha(bia)).toMatchObject({ ativo: false, origem: "aviso" });
    await db.query("select public.limpar_hub_sub($1)", [SUB_CAIO]);
    expect(await linha(caio)).toMatchObject({ ativo: false, origem: "local" });
  });
  it("a pendência não nasce para conta que já tem a identidade do Hub, e a entrada conferida a apaga", async () => {
    await gravar(bia, SUB_OUTRA, true);
    expect(await pendencia(bia)).toBe(true);
    await identidade(bia, SUB_OUTRA);
    expect(await gravar(bia, SUB_OUTRA, true, "entrada", true)).toBe("gravado");
    expect(await pendencia(bia)).toBe(false);
    expect(await gravar(bia, SUB_OUTRA, true, "aviso", true)).toBe("gravado");
    expect(await pendencia(bia)).toBe(false);
  });
  it("a conta que já é de outra pessoa do Hub não é tomada", async () => {
    await gravar(caio, SUB_CAIO, true);
    expect(await gravar(caio, SUB_OUTRA, true)).toBe("outra_pessoa");
    expect((await linha(caio))!.hub_sub).toBe(SUB_CAIO);
  });
  it("origem que só o time pode usar é recusada", async () => {
    await expect(gravar(caio, SUB_CAIO, false, "local")).rejects.toThrow(/origem invalida/);
  });
});

describe("O arquivo do Sistema B é o mesmo do Sistema A", () => {
  it("as duas migrações são idênticas", () => {
    const ler = (s: string) => readFileSync(join(RAIZ, s, "supabase", "migrations", "20261224000001_sistema.sql"), "utf8");
    expect(ler("sistema-b")).toBe(ler("sistema-a"));
  });
});

describe("acesso_valido() · a trava no banco", () => {
  it("sem linha em hub_estado o banco não entrega", async () => {
    await identidade(caio, SUB_CAIO);
    expect((await leRegistros(caio)).linhas).toEqual([]);
  });
  it("ativo, conferido agora e com a identidade certa: lê só o que é seu", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, true, "entrada");
    expect((await leRegistros(caio)).linhas).toEqual([{ texto: "registro do caio" }]);
  });
  it("conferência com mais de 240 s: não entrega; com 200 s: entrega", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, true, "consulta", 241);
    expect((await leRegistros(caio)).linhas).toEqual([]);
    await estado(caio, SUB_CAIO, true, "consulta", 200);
    expect((await leRegistros(caio)).linhas.length).toBe(1);
  });
  it("retirado: não entrega, mesmo conferido agora", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, false, "aviso");
    expect((await leRegistros(caio)).linhas).toEqual([]);
  });
  it("reserva ligada aceita conferência velha; reserva vencida não", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, true, "consulta", 3600);
    await reserva(true);
    expect((await leRegistros(caio)).linhas.length).toBe(1);
    await reserva(true, -1);
    expect((await leRegistros(caio)).linhas).toEqual([]);
  });
  it("reserva ligada não devolve acesso a quem foi retirado", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, false, "aviso");
    await reserva(true);
    expect((await leRegistros(caio)).linhas).toEqual([]);
  });
  it("sem a identidade do Hub (sessão da exceção da primeira ligação): não entrega", async () => {
    await estado(bia, SUB_OUTRA, true, "aviso");
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    expect((await leRegistros(bia)).linhas).toEqual([]);
  });
  it("identidade de outra pessoa do Hub na conta: não entrega", async () => {
    await identidade(caio, SUB_OUTRA);
    await estado(caio, SUB_CAIO, true, "entrada");
    expect((await leRegistros(caio)).linhas).toEqual([]);
  });
  it("conta já ativa que recebe uma segunda identidade do Hub para de entregar na hora (nick igual)", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, true, "entrada");
    expect((await leRegistros(caio)).linhas.length).toBe(1);
    await identidade(caio, SUB_OUTRA);
    expect((await leRegistros(caio)).linhas).toEqual([]);
    await db.query("select public.remover_identidade_hub($1, $2)", [caio, SUB_OUTRA]);
    expect((await leRegistros(caio)).linhas.length).toBe(1);
  });
  it("a tabela da linha de base não tem a trava: entrega mesmo retirado (é o que o teste 5 usa de controle)", async () => {
    await estado(caio, SUB_CAIO, false, "aviso");
    const r = await como(db, "authenticated", { sub: caio }, "select texto from linha_de_base");
    expect(r.linhas.length).toBe(1);
  });
  it("ninguém logado escreve em hub_estado nem lê a reserva", async () => {
    const w = await como(db, "authenticated", { sub: caio }, "update hub_estado set ativo = true where user_id = $1", [caio]);
    expect(w.erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: caio }, "select * from hub_reserva")).erro).toMatch(/permission denied/);
    expect((await como(db, "anon", {}, "select * from registros")).erro).toMatch(/permission denied/);
  });
});

describe("gancho do token do sistema", () => {
  const g = (user: string, metodo: string) => gancho(db, evento(user, { authentication_method: metodo }));

  it("entrada pelo Hub: deixa sem linha, ativa e retirada pelo Hub (é o que permite devolver o acesso)", async () => {
    expect((await g(caio, "oauth")).deixou).toBe(true);
    await estado(caio, SUB_CAIO, true, "entrada");
    expect((await g(caio, "oauth")).deixou).toBe(true);
    await estado(caio, SUB_CAIO, false, "aviso");
    expect((await g(caio, "oauth")).deixou).toBe(true);
  });
  it("retirada local: nega tudo, inclusive a entrada pelo Hub e com a reserva ligada", async () => {
    await estado(caio, SUB_CAIO, false, "local");
    await reserva(true);
    for (const m of ["oauth", "token_refresh", "password", "magiclink", "otp", "recovery"]) {
      expect((await g(caio, m)).deixou, m).toBe(false);
    }
  });
  it("renovação: só para quem está ativo", async () => {
    expect((await g(caio, "token_refresh")).deixou).toBe(false);
    await estado(caio, SUB_CAIO, true, "entrada");
    expect((await g(caio, "token_refresh")).deixou).toBe(true);
    await estado(caio, SUB_CAIO, false, "aviso");
    expect((await g(caio, "token_refresh")).deixou).toBe(false);
  });
  it("login antigo com a reserva desligada: negado, mesmo para quem está ativo", async () => {
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, true, "entrada");
    for (const m of ["password", "magiclink", "otp"]) expect((await g(caio, m)).deixou, m).toBe(false);
  });
  it("login antigo com a reserva ligada: só para quem estava ativo", async () => {
    await reserva(true);
    expect((await g(solta, "password")).deixou).toBe(false); // sem linha
    await estado(caio, SUB_CAIO, true, "entrada");
    expect((await g(caio, "password")).deixou).toBe(true);
    await estado(caio, SUB_CAIO, false, "aviso");
    expect((await g(caio, "password")).deixou).toBe(false);
  });
  it("reserva vencida volta a negar", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await reserva(true, -1);
    expect((await g(caio, "password")).deixou).toBe(false);
  });
  it("exceção da primeira ligação: vale com pendência e sem identidade, e acaba quando a identidade existe", async () => {
    expect((await g(bia, "password")).deixou).toBe(false); // sem pendência
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    expect((await g(bia, "password")).deixou).toBe(true);
    expect((await g(bia, "token_refresh")).deixou).toBe(true);
    await estado(bia, SUB_OUTRA, true, "aviso");
    expect((await g(bia, "password")).deixou).toBe(true);
    await identidade(bia, SUB_OUTRA); // ligou
    expect((await g(bia, "password")).deixou).toBe(false);
    await db.query("delete from hub_ligacao_pendente where user_id = $1", [bia]);
    expect((await g(bia, "password")).deixou).toBe(false);
  });
  it("exceção não vale para quem o Hub retirou", async () => {
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    await estado(bia, SUB_OUTRA, false, "aviso");
    expect((await g(bia, "password")).deixou).toBe(false);
  });
  it("método fora da tabela nega por padrão", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await reserva(true);
    for (const m of ["recovery", "invite", "email_change", "anonymous", "sso/saml", "metodo_novo", ""]) {
      expect((await g(caio, m)).deixou, m).toBe(false);
    }
  });
});

describe("troca de e-mail e funções do servidor", () => {
  it("ninguém troca o e-mail para um endereço do domínio interno", async () => {
    await expect(db.query("update auth.users set email = 'ana_teste@contas.interno.test' where id = $1", [bia])).rejects.toThrow(/não permitida/);
    const r = await db.query<{ email: string }>("select email from auth.users where id = $1", [bia]);
    expect(r.rows[0]!.email).toBe("bia@exemplo.test");
  });
  it("existe_conta acha por nick (sem diferenciar maiúsculas) e por endereço", async () => {
    const q = "select public.existe_conta($1, $2) as e";
    expect((await db.query<{ e: boolean }>(q, ["CAIO_TESTE", "x@y.test"])).rows[0]!.e).toBe(true);
    expect((await db.query<{ e: boolean }>(q, ["ninguem", "BIA@exemplo.test"])).rows[0]!.e).toBe(true);
    expect((await db.query<{ e: boolean }>(q, ["caio.teste", "x@y.test"])).rows[0]!.e).toBe(false); // parecido não é igual
  });
  it("encerrar_sessoes apaga só as da pessoa", async () => {
    await db.query("insert into auth.sessions (user_id) values ($1), ($1), ($2)", [caio, bia]);
    await db.query("select public.encerrar_sessoes($1)", [caio]);
    const r = await db.query<{ n: number }>("select count(*)::int as n from auth.sessions");
    expect(r.rows[0]!.n).toBe(1);
  });
  it("as funções do servidor não são chamadas por quem está logado", async () => {
    const r = await como(db, "authenticated", { sub: caio }, "select public.existe_conta('a','b')");
    expect(r.erro).toMatch(/permission denied/);
  });
});
