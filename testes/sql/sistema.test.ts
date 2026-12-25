import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { como, evento, gancho, novoBanco, novoUsuario } from "./apoio.ts";
import { RAIZ } from "../../src/config.ts";

// O que este arquivo prova: a lógica do SQL do sistema, num Postgres em memória com um esqueleto do Auth.
// O que NÃO prova: o comportamento do Auth de verdade (o que ele grava em auth.identities e em que ordem,
// se uma recusa do gancho desfaz a ligação feita na mesma chamada, se o gatilho em auth.identities pode
// ser criado e dispara num projeto hospedado). Isso é da rodada de integração.

const SUB_CAIO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SUB_OUTRA = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SUB_TERCEIRA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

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

/** Como o Auth grava: passa pelos gatilhos do banco (se existirem). */
const identidade = (user: string, sub: string) =>
  db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [user, sub]);
/** Põe a identidade na conta SEM os gatilhos: é o mundo em que o gatilho não pôde ser instalado. */
async function forcada(user: string, sub: string) {
  await db.exec("alter table auth.identities disable trigger user");
  try {
    await identidade(user, sub);
  } finally {
    await db.exec("alter table auth.identities enable trigger user");
  }
}
const identidadesDe = async (user: string) =>
  (await db.query<{ provider_id: string }>("select provider_id from auth.identities where user_id = $1 and provider = 'custom:hub' order by provider_id", [user])).rows.map((l) => l.provider_id);
const sessoesDe = async (user: string) => (await db.query("select 1 from auth.sessions where user_id = $1", [user])).rows.length;
const abrirSessao = (user: string) => db.query("insert into auth.sessions (user_id) values ($1)", [user]);

/**
 * As declarações de um token da conta `user`. `marca`: a pessoa do Hub escrita no token. Com marca, a
 * sessão do token é registrada direto na tabela (como o gancho faria ao vê-la nascer pelo Hub): estes
 * testes olham as outras condições da trava. O nascimento e o fim das sessões estão em sessoes.test.ts.
 */
async function tokenDe(user: string, marca: string | null): Promise<Record<string, unknown>> {
  const sessao = randomUUID();
  if (!marca) return { sub: user, session_id: sessao };
  await db.query("insert into hub_sessao (session_id, user_id, hub_sub, metodo) values ($1,$2,$3,'hub')", [sessao, user, marca]);
  return { sub: user, hub_sub: marca, session_id: sessao };
}
/** Lê os registros com um token da conta `user`. */
const ler = async (user: string, marca: string | null) => como<{ texto: string }>(db, "authenticated", await tokenDe(user, marca), "select texto from registros");
const g = (user: string, metodo: string) => gancho(db, evento(user, { authentication_method: metodo }));
/** Uma sessão que nasce por `metodo` e depois renova: o mesmo número de sessão nas duas chamadas. */
const pedido = (user: string, metodo: string, sessao: string, nasceuPor: string) =>
  JSON.stringify({ user_id: user, authentication_method: metodo, claims: { sub: user, role: "authenticated", session_id: sessao, amr: [{ method: nasceuPor, timestamp: 1 }] } });
async function nasceERenova(user: string, metodo: string) {
  const sessao = randomUUID();
  const nasceu = await gancho(db, pedido(user, metodo, sessao, metodo));
  return { nasceu, renovar: () => gancho(db, pedido(user, "token_refresh", sessao, metodo)) };
}
const expirarQuarentena = () => db.query("update hub_quarentena set ate = now() - interval '1 second'");
const faxina = async () =>
  (await db.query<{ r: { ok: boolean; removidas: { conta: string; hub_sub: string }[]; erro?: string } }>("select public.limpar_identidades_estranhas() as r")).rows[0]!.r;

beforeAll(async () => {
  db = await novoBanco("sistema-a");
  caio = await novoUsuario(db, "caio_teste@contas.interno.test");
  bia = await novoUsuario(db, "bia@exemplo.test");
  solta = await novoUsuario(db, "solta@exemplo.test");
  await db.query("insert into perfis (id, nick) values ($1,'caio_teste'), ($2,'bia_teste')", [caio, bia]);
  await db.query("insert into registros (dono, texto) values ($1,'registro do caio'), ($2,'registro da bia')", [caio, bia]);
  await db.query("insert into linha_de_base (dono, texto) values ($1,'base do caio'), ($2,'base da bia')", [caio, bia]);
});

beforeEach(async () => {
  await db.exec("alter table auth.identities disable trigger user");
  await semTrava("delete from hub_estado; delete from hub_ligacao_pendente; delete from auth.identities; delete from auth.sessions; delete from auth.flow_state; delete from hub_sessao; delete from hub_quarentena");
  await db.exec("alter table auth.identities enable trigger user");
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
    await abrirSessao(bia);
    await retirar(bia);
    expect(await linha(bia)).toEqual({ ativo: false, origem: "local", hub_sub: null });
    expect(await pendencia(bia)).toBe(false);
    expect(await sessoesDe(bia)).toBe(0);
    expect((await g(bia, "oauth")).deixou).toBe(false);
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
    expect((await como(db, "authenticated", { sub: caio }, "select public.limpar_identidades_estranhas()")).erro).toMatch(/permission denied/);
  });
});

describe("a pendência da primeira ligação acompanha a ligação confirmada pelo time", () => {
  it("acesso dado antes da ligação: sem conta prevista nada nasce; quando a ligação chega, a pendência nasce", async () => {
    expect((await db.query<{ n: number }>("select public.limpar_hub_sub($1) as n", [SUB_OUTRA])).rows[0]!.n).toBe(0);
    expect(await pendencia(bia)).toBe(false);
    expect((await g(bia, "password")).deixou).toBe(false);
    expect(await gravar(bia, SUB_OUTRA, true, "aviso", true)).toBe("gravado");
    expect(await pendencia(bia)).toBe(true);
    expect((await g(bia, "password")).deixou).toBe(true);
  });
  it("troca de conta: a pendência e o estado saem da conta antiga e passam para a certa", async () => {
    await gravar(bia, SUB_OUTRA, true);
    await abrirSessao(bia);
    expect(await gravar(solta, SUB_OUTRA, true)).toBe("gravado"); // o time trocou a conta prevista
    expect(await linha(bia)).toBeNull();
    expect(await pendencia(bia)).toBe(false);
    expect(await sessoesDe(bia)).toBe(0);
    expect(await pendencia(solta)).toBe(true);
    expect((await g(bia, "password")).deixou).toBe(false); // a exceção acabou na antiga
    expect((await g(solta, "password")).deixou).toBe(true);
  });
  it("troca de conta com a antiga já ligada: a identidade sai da conta antiga e a conta certa consegue ligar", async () => {
    await gravar(bia, SUB_OUTRA, true);
    await identidade(bia, SUB_OUTRA);
    await gravar(bia, SUB_OUTRA, true, "entrada");
    await abrirSessao(bia);
    expect(await gravar(solta, SUB_OUTRA, true)).toBe("gravado");
    expect(await identidadesDe(bia)).toEqual([]); // antes ficava, e a mesma identidade não cabe em duas contas
    expect(await sessoesDe(bia)).toBe(0);
    expect(await pendencia(solta)).toBe(true);
    await identidade(solta, SUB_OUTRA);
    expect((await g(solta, "oauth")).deixou).toBe(true);
    expect((await g(bia, "oauth")).deixou).toBe(false);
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
    expect((await g(bia, "password")).deixou).toBe(false);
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
    const lerArquivo = (s: string) => readFileSync(join(RAIZ, s, "supabase", "migrations", "20261224000001_sistema.sql"), "utf8");
    expect(lerArquivo("sistema-b")).toBe(lerArquivo("sistema-a"));
  });
});

describe("acesso_valido() · a trava no banco", () => {
  it("sem linha em hub_estado o banco não entrega", async () => {
    await forcada(caio, SUB_CAIO);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
  });
  it("ativo, conferido agora, com a identidade certa e o token da pessoa certa: lê só o que é seu", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([{ texto: "registro do caio" }]);
  });
  it("conferência com mais de 240 s: não entrega; com 200 s: entrega", async () => {
    await estado(caio, SUB_CAIO, true, "consulta", 241);
    await identidade(caio, SUB_CAIO);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
    await estado(caio, SUB_CAIO, true, "consulta", 200);
    expect((await ler(caio, SUB_CAIO)).linhas.length).toBe(1);
  });
  it("retirado: não entrega, mesmo conferido agora", async () => {
    await estado(caio, SUB_CAIO, false, "aviso");
    await identidade(caio, SUB_CAIO);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
  });
  it("reserva ligada aceita conferência velha; reserva vencida não", async () => {
    await estado(caio, SUB_CAIO, true, "consulta", 3600);
    await identidade(caio, SUB_CAIO);
    await reserva(true);
    expect((await ler(caio, SUB_CAIO)).linhas.length).toBe(1);
    await reserva(true, -1);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
  });
  it("reserva ligada não devolve acesso a quem foi retirado", async () => {
    await estado(caio, SUB_CAIO, false, "aviso");
    await identidade(caio, SUB_CAIO);
    await reserva(true);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
  });
  it("sem a identidade do Hub (sessão da exceção da primeira ligação): não entrega", async () => {
    await estado(bia, SUB_OUTRA, true, "aviso");
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    expect((await ler(bia, null)).linhas).toEqual([]);
    expect((await ler(bia, SUB_OUTRA)).linhas).toEqual([]);
  });
  it("identidade de outra pessoa do Hub na conta: não entrega", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await forcada(caio, SUB_OUTRA);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
    expect((await ler(caio, SUB_OUTRA)).linhas).toEqual([]);
  });
  it("conta já ativa que recebe uma segunda identidade do Hub para de entregar na hora (nick igual)", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    expect((await ler(caio, SUB_CAIO)).linhas.length).toBe(1);
    await forcada(caio, SUB_OUTRA);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
    await db.query("select public.remover_identidade_hub($1, $2)", [caio, SUB_OUTRA]);
    expect((await ler(caio, SUB_CAIO)).linhas.length).toBe(1);
  });
  it("a tabela da linha de base não tem a trava: entrega mesmo retirado (é o que o teste 5 usa de controle)", async () => {
    await estado(caio, SUB_CAIO, false, "aviso");
    const r = await como(db, "authenticated", { sub: caio }, "select texto from linha_de_base");
    expect(r.linhas.length).toBe(1);
  });
  it("ninguém logado escreve em hub_estado nem lê a reserva ou o registro da instalação", async () => {
    const w = await como(db, "authenticated", { sub: caio }, "update hub_estado set ativo = true where user_id = $1", [caio]);
    expect(w.erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: caio }, "select * from hub_reserva")).erro).toMatch(/permission denied/);
    expect((await como(db, "authenticated", { sub: caio }, "select * from hub_instalacao")).erro).toMatch(/permission denied/);
    expect((await como(db, "anon", {}, "select * from registros")).erro).toMatch(/permission denied/);
  });
});

describe("gancho do token do sistema", () => {
  it("entrada pelo Hub: só com a identidade que o time confirmou; deixa ativa e retirada pelo Hub (é o que permite devolver o acesso)", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    expect(await g(caio, "oauth")).toMatchObject({ deixou: true, marca: SUB_CAIO });
    await estado(caio, SUB_CAIO, false, "aviso");
    expect(await g(caio, "oauth")).toMatchObject({ deixou: true, marca: SUB_CAIO });
  });
  it("retirada local: nega tudo, inclusive a entrada pelo Hub e com a reserva ligada", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await estado(caio, SUB_CAIO, false, "local");
    await reserva(true);
    for (const m of ["oauth", "token_refresh", "password", "magiclink", "otp", "recovery"]) {
      expect((await g(caio, m)).deixou, m).toBe(false);
    }
  });
  it("renovação: só para quem está ativo e com a identidade certa", async () => {
    expect((await g(caio, "token_refresh")).deixou).toBe(false);
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    const s = await nasceERenova(caio, "oauth");
    expect(await s.renovar()).toMatchObject({ deixou: true, marca: SUB_CAIO });
    expect((await g(caio, "token_refresh")).deixou).toBe(false); // sessão que não nasceu com a marca não a ganha depois
    await estado(caio, SUB_CAIO, false, "aviso");
    expect((await s.renovar()).deixou).toBe(false);
  });
  it("login antigo com a reserva desligada: negado, mesmo para quem está ativo", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    for (const m of ["password", "magiclink", "otp"]) expect((await g(caio, m)).deixou, m).toBe(false);
  });
  it("login antigo com a reserva ligada: só para quem estava ativo e ligado", async () => {
    await reserva(true);
    expect((await g(solta, "password")).deixou).toBe(false); // sem linha
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    expect(await g(caio, "password")).toMatchObject({ deixou: true, marca: SUB_CAIO });
    await estado(caio, SUB_CAIO, false, "aviso");
    expect((await g(caio, "password")).deixou).toBe(false);
  });
  it("reserva vencida volta a negar", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await reserva(true, -1);
    expect((await g(caio, "password")).deixou).toBe(false);
  });
  it("exceção da primeira ligação: vale com pendência e sem identidade, sai sem a marca, e acaba quando a identidade existe", async () => {
    expect((await g(bia, "password")).deixou).toBe(false); // sem pendência
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    expect(await g(bia, "password")).toMatchObject({ deixou: true, marca: null });
    expect(await g(bia, "token_refresh")).toMatchObject({ deixou: true, marca: null });
    await estado(bia, SUB_OUTRA, true, "aviso");
    expect((await g(bia, "password")).deixou).toBe(true);
    expect((await g(bia, "token_refresh")).deixou).toBe(true); // sessão da exceção, com o estado já avisado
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
    await identidade(caio, SUB_CAIO);
    await reserva(true);
    for (const m of ["recovery", "invite", "email_change", "anonymous", "sso/saml", "metodo_novo", ""]) {
      expect((await g(caio, m)).deixou, m).toBe(false);
    }
  });
  it("uma declaração hub_sub que já viesse no pedido não passa adiante", async () => {
    await db.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [bia, SUB_OUTRA]);
    const ev = JSON.stringify({ user_id: bia, authentication_method: "password", claims: { sub: bia, role: "authenticated", hub_sub: SUB_CAIO } });
    expect(await gancho(db, ev)).toMatchObject({ deixou: true, marca: null });
  });
});

// ---------------------------------------------------------------------------------------------------------
// Os furos de quem fala direto com o Auth e com a API, sem passar pela página do sistema.
// Cada caso abaixo falha com a regra anterior (o gancho deixava toda entrada pelo Hub; a trava olhava só a
// conta) e passa com a nova. Rodam nos dois mundos: com o gatilho em auth.identities e sem ele.
// ---------------------------------------------------------------------------------------------------------

describe("furo 1 · sessão na conta de outra pessoa (nick igual, login direto no Auth)", () => {
  it("identidade errada ao lado da certa: o gancho não emite na entrada pelo Hub, não renova e não aceita a reserva", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await forcada(caio, SUB_OUTRA); // o Auth ligou a pessoa de nick igual pelo endereço
    const entrada = await g(caio, "oauth");
    expect(entrada.deixou).toBe(false);
    expect(entrada.mensagem).toMatch(/não é a que o time confirmou/);
    expect((await g(caio, "token_refresh")).deixou).toBe(false);
    await reserva(true);
    expect((await g(caio, "password")).deixou).toBe(false);
  });
  it("identidade errada sozinha, numa conta que o time ainda não confirmou para ninguém: o gancho não emite", async () => {
    await forcada(caio, SUB_OUTRA);
    const entrada = await g(caio, "oauth");
    expect(entrada.deixou).toBe(false);
    expect(entrada.mensagem).toMatch(/ainda não confirmada/);
  });
  it("na dúvida, nega: conta ligada à pessoa certa no Auth, mas o sistema ainda não recebeu a confirmação", async () => {
    await forcada(caio, SUB_CAIO);
    expect((await g(caio, "oauth")).deixou).toBe(false);
    await gravar(caio, SUB_CAIO, true); // o aviso chegou
    expect(await g(caio, "oauth")).toMatchObject({ deixou: true, marca: SUB_CAIO });
  });
  it("identidade errada no lugar da certa (a conta é de outra pessoa do Hub): o gancho não emite", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await forcada(caio, SUB_OUTRA);
    expect((await g(caio, "oauth")).deixou).toBe(false);
  });
});

describe("a sequência do desligar · a pessoa errada desliga a própria identidade e tenta ler, renovar e ficar", () => {
  // Monta o pior caso: a conta do Caio está em ordem (ativa, conferida agora) e a pessoa errada tem em mãos
  // um token dessa conta, emitido quando a regra ainda deixava. Token antigo = sem a marca; ou com a dela.
  async function cenario() {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await forcada(caio, SUB_OUTRA);
    await abrirSessao(caio);
  }
  it("controle: antes de desligar, a trava já não entrega nada a ninguém nessa conta", async () => {
    await cenario();
    expect((await ler(caio, null)).linhas).toEqual([]);
    expect((await ler(caio, SUB_OUTRA)).linhas).toEqual([]);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
  });
  it("depois de desligar a identidade errada, o MESMO token continua sem ler (antes: lia o registro do dono)", async () => {
    await cenario();
    await db.query("delete from auth.identities where user_id = $1 and provider_id = $2", [caio, SUB_OUTRA]);
    expect(await identidadesDe(caio)).toEqual([SUB_CAIO]); // a conta voltou a parecer em ordem
    expect((await ler(caio, null)).linhas).toEqual([]);
    expect((await ler(caio, SUB_OUTRA)).linhas).toEqual([]);
    // controle positivo: o dono, com o token dele, lê
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([{ texto: "registro do caio" }]);
  });
  it("com o gatilho, desligar a identidade errada pelo próprio Auth suspende a entrada pelo Hub na conta", async () => {
    await cenario();
    await db.query("delete from auth.identities where user_id = $1 and provider_id = $2", [caio, SUB_OUTRA]);
    const entrada = await g(caio, "oauth"); // um código que ela tivesse guardado
    expect(entrada.deixou).toBe(false);
    expect(entrada.mensagem).toMatch(/suspensa/);
    expect(await sessoesDe(caio)).toBe(1); // a sessão que o dono tinha não cai: a identidade que saiu era a errada
  });
  it("sem o gatilho, a faxina tira a identidade errada, suspende a entrada e a certa fica", async () => {
    await cenario();
    const f = await faxina();
    expect(f.ok).toBe(true);
    expect(f.removidas).toEqual([{ conta: caio, hub_sub: SUB_OUTRA }]);
    expect(await identidadesDe(caio)).toEqual([SUB_CAIO]);
    expect((await faxina()).removidas).toEqual([]); // a identidade certa fica
    expect((await g(caio, "oauth")).deixou).toBe(false); // suspensa: um código guardado não vale
    await expirarQuarentena();
    expect(await g(caio, "oauth")).toMatchObject({ deixou: true, marca: SUB_CAIO }); // o dono volta a entrar
  });
  it("quem desliga a identidade CERTA da própria conta fica sem renovar e sem ler (antes: renovava)", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    const s = await nasceERenova(caio, "oauth");
    expect((await s.renovar()).deixou).toBe(true); // controle
    await db.exec("alter table auth.identities disable trigger user"); // mundo sem o gatilho: o Auth deixa desligar
    await db.query("delete from auth.identities where user_id = $1", [caio]);
    await db.exec("alter table auth.identities enable trigger user");
    expect((await s.renovar()).deixou).toBe(false);
    expect((await g(caio, "password")).deixou).toBe(false);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
  });
});

describe("furo 2 · identidade errada numa conta com a primeira ligação pendente", () => {
  it("com a errada na conta ninguém consegue sessão; a faxina tira, e a pessoa certa liga e entra", async () => {
    await gravar(bia, SUB_OUTRA, true); // o time confirmou a conta para a pessoa SUB_OUTRA
    await forcada(bia, SUB_TERCEIRA); // outra pessoa do Hub ligou a identidade dela direto no Auth
    expect((await g(bia, "oauth")).deixou).toBe(false);
    expect((await ler(bia, SUB_TERCEIRA)).linhas).toEqual([]);
    const f = await faxina();
    expect(f.removidas).toEqual([{ conta: bia, hub_sub: SUB_TERCEIRA }]);
    expect((await g(bia, "password")).deixou).toBe(true); // a exceção voltou: a pessoa certa recomeça
    await identidade(bia, SUB_OUTRA);
    expect((await g(bia, "oauth")).deixou).toBe(false); // entrada suspensa enquanto um código guardado pudesse valer
    await expirarQuarentena();
    expect(await g(bia, "oauth")).toMatchObject({ deixou: true, marca: SUB_OUTRA });
  });
  it("a faxina não toca na identidade certa, nem na de conta com a ligação pendente", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await gravar(bia, SUB_OUTRA, true);
    await identidade(bia, SUB_OUTRA);
    await abrirSessao(caio);
    expect(await faxina()).toMatchObject({ ok: true, removidas: [] });
    expect(await identidadesDe(caio)).toEqual([SUB_CAIO]);
    expect(await identidadesDe(bia)).toEqual([SUB_OUTRA]);
    expect(await sessoesDe(caio)).toBe(1);
  });
});

describe("o gatilho em auth.identities", () => {
  it("o banco registra se conseguiu instalar o gatilho", async () => {
    const r = await db.query<{ instalado: boolean; detalhe: string | null }>("select instalado, detalhe from hub_instalacao where item = 'gatilho_identidades'");
    expect(r.rows).toEqual([{ instalado: true, detalhe: null }]);
  });
  it("a identidade errada nem nasce: conta sem confirmação, conta de outra pessoa e segunda identidade", async () => {
    await expect(identidade(solta, SUB_TERCEIRA)).rejects.toThrow(/não prevista para esta conta/);
    await estado(caio, SUB_CAIO, true, "entrada");
    await expect(identidade(caio, SUB_OUTRA)).rejects.toThrow(/não prevista para esta conta/);
    await identidade(caio, SUB_CAIO); // controle: a prevista entra
    await expect(identidade(caio, SUB_OUTRA)).rejects.toThrow(/não prevista para esta conta/);
    await gravar(bia, SUB_OUTRA, true);
    await expect(identidade(bia, SUB_TERCEIRA)).rejects.toThrow(/não prevista para esta conta/);
    await identidade(bia, SUB_OUTRA); // controle: a da ligação pendente entra
    expect(await identidadesDe(caio)).toEqual([SUB_CAIO]);
    expect(await identidadesDe(bia)).toEqual([SUB_OUTRA]);
  });
  it("identidade de outro provedor não é da conta deste gatilho", async () => {
    await db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'email',$2)", [solta, solta]);
    await db.query("delete from auth.identities where user_id = $1 and provider = 'email'", [solta]);
  });
  it("a pessoa não desliga sozinha a identidade certa; a errada sai; apagar a conta leva tudo", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await expect(db.query("delete from auth.identities where user_id = $1", [caio])).rejects.toThrow(/Só o time desliga/);
    await forcada(caio, SUB_OUTRA);
    await db.query("delete from auth.identities where user_id = $1 and provider_id = $2", [caio, SUB_OUTRA]);
    expect(await identidadesDe(caio)).toEqual([SUB_CAIO]);
    const temp = await novoUsuario(db, "temporaria2@exemplo.test");
    await gravar(temp, SUB_TERCEIRA, true);
    await identidade(temp, SUB_TERCEIRA);
    await db.query("delete from auth.users where id = $1", [temp]);
    expect(await identidadesDe(temp)).toEqual([]);
  });
  it("trocar a pessoa ou a conta de uma identidade do Hub também é barrado", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await expect(db.query("update auth.identities set provider_id = $2 where user_id = $1", [caio, SUB_OUTRA])).rejects.toThrow(/não prevista para esta conta/);
    await expect(db.query("update auth.identities set user_id = $2 where user_id = $1", [caio, solta])).rejects.toThrow(/não prevista para esta conta/);
  });
});

describe("os caminhos que não podem quebrar", () => {
  const valido = async (user: string, marca: string | null) =>
    (await como<{ v: boolean }>(db, "authenticated", await tokenDe(user, marca), "select public.acesso_valido() as v")).linhas[0]!.v;

  it("primeira ligação: barrada, entra pela exceção sem ler, liga, entra pelo Hub e lê; o login antigo acaba", async () => {
    await gravar(bia, SUB_OUTRA, true, "aviso", true);
    const excecao = await g(bia, "password");
    expect(excecao).toMatchObject({ deixou: true, marca: null });
    expect((await ler(bia, null)).linhas).toEqual([]);
    expect((await como(db, "authenticated", { sub: bia }, "select texto from linha_de_base")).linhas.length).toBe(1); // controle
    await identidade(bia, SUB_OUTRA);
    expect(await g(bia, "oauth")).toMatchObject({ deixou: true, marca: SUB_OUTRA });
    expect(await gravar(bia, SUB_OUTRA, true, "entrada", true)).toBe("gravado");
    expect((await ler(bia, SUB_OUTRA)).linhas).toEqual([{ texto: "registro da bia" }]);
    expect((await g(bia, "password")).deixou).toBe(false);
  });
  it("pessoa nova: o sistema cria a conta ao receber o aviso, e a primeira entrada pelo Hub liga e vale", async () => {
    const nova = await novoUsuario(db, "nova_teste@contas.interno.test");
    expect(await gravar(nova, SUB_TERCEIRA, true, "aviso", false)).toBe("gravado");
    expect(await pendencia(nova)).toBe(false);
    expect((await g(nova, "password")).deixou).toBe(false);
    await identidade(nova, SUB_TERCEIRA); // o Auth liga pelo endereço interno
    expect(await g(nova, "oauth")).toMatchObject({ deixou: true, marca: SUB_TERCEIRA });
    expect(await valido(nova, SUB_TERCEIRA)).toBe(true);
    expect(await valido(nova, null)).toBe(false);
    await db.query("delete from auth.users where id = $1", [nova]);
  });
  it("devolver o acesso: retirada pelo Hub, a entrada pelo Hub sai, não lê, e volta a ler quando o estado volta", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    expect(await gravar(caio, SUB_CAIO, false, "aviso", true)).toBe("gravado");
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
    const s = await nasceERenova(caio, "oauth");
    expect(s.nasceu).toMatchObject({ deixou: true, marca: SUB_CAIO });
    expect((await s.renovar()).deixou).toBe(false);
    expect((await como(db, "authenticated", s.nasceu.claims!, "select texto from registros")).linhas).toEqual([]);
    expect(await gravar(caio, SUB_CAIO, true, "entrada", true)).toBe("gravado");
    expect((await como(db, "authenticated", s.nasceu.claims!, "select texto from registros")).linhas).toEqual([{ texto: "registro do caio" }]);
    expect((await s.renovar()).deixou).toBe(true);
  });
  it("reserva: quem estava ativo e ligado entra pelo login antigo e lê com a conferência velha", async () => {
    await estado(caio, SUB_CAIO, true, "consulta", 3600);
    await identidade(caio, SUB_CAIO);
    await reserva(true);
    expect(await g(caio, "password")).toMatchObject({ deixou: true, marca: SUB_CAIO });
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([{ texto: "registro do caio" }]);
  });
  it("retirada local: nada entra nem lê, com a identidade certa e a reserva ligada", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await db.query("select public.retirar_local($1)", [caio]);
    await reserva(true);
    for (const m of ["oauth", "token_refresh", "password"]) expect((await g(caio, m)).deixou, m).toBe(false);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]);
    expect((await faxina()).removidas).toEqual([]); // a faxina não mexe na identidade de quem tem retirada local
    expect(await identidadesDe(caio)).toEqual([SUB_CAIO]);
  });
});

// Sem o gatilho, o que segura é o gancho, a trava, o registro das sessões e a suspensão depois da faxina.
// O caminho que fica aberto nesse mundo (alguém com sessão na conta desliga a identidade errada direto na
// API do Auth, antes da faxina) está descrito no README; o último caso abaixo o mostra.
describe("o mundo sem o gatilho em auth.identities", () => {
  beforeAll(() => db.exec("alter table auth.identities disable trigger user"));
  afterAll(() => db.exec("alter table auth.identities enable trigger user"));
  // o beforeEach de cima religa o gatilho; aqui ele é desligado de novo antes de cada caso
  beforeEach(() => db.exec("alter table auth.identities disable trigger user"));

  it("a identidade errada nasce, mas não vira sessão, não lê, e a dona fica parada só até a faxina", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await identidade(caio, SUB_OUTRA); // nasceu
    expect((await g(caio, "oauth")).deixou).toBe(false);
    expect((await ler(caio, SUB_OUTRA)).linhas).toEqual([]);
    expect((await ler(caio, SUB_CAIO)).linhas).toEqual([]); // custo: a dona para de ler enquanto a errada existe
    await db.query("delete from auth.identities where user_id = $1 and provider_id = $2", [caio, SUB_OUTRA]); // ela mesma desliga
    expect((await ler(caio, null)).linhas).toEqual([]);
    expect((await ler(caio, SUB_OUTRA)).linhas).toEqual([]);
    expect((await ler(caio, SUB_CAIO)).linhas.length).toBe(1);
  });
  it("a faxina resolve o que o gatilho teria impedido", async () => {
    await gravar(bia, SUB_OUTRA, true);
    await identidade(bia, SUB_TERCEIRA);
    expect((await g(bia, "password")).deixou).toBe(false);
    expect((await faxina()).removidas).toEqual([{ conta: bia, hub_sub: SUB_TERCEIRA }]);
    expect((await g(bia, "password")).deixou).toBe(true);
  });
  it("o que fica ABERTO sem o gatilho: a identidade errada sai pelo próprio Auth e o código guardado vale", async () => {
    await estado(caio, SUB_CAIO, true, "entrada");
    await identidade(caio, SUB_CAIO);
    await identidade(caio, SUB_OUTRA); // a errada nasceu e guardou um código
    // alguém com sessão na conta chama o "desligar" do Auth: o banco do sistema não fica sabendo
    await db.query("delete from auth.identities where user_id = $1 and provider_id = $2", [caio, SUB_OUTRA]);
    const troca = await g(caio, "oauth");
    expect(troca.deixou).toBe(true); // é o furo que resta; com o gatilho, o mesmo passo suspende a entrada (caso acima)
    expect((await db.query("select 1 from hub_quarentena where user_id = $1", [caio])).rows.length).toBe(0);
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
  it("existe_conta com a conta prevista de fora: só acusa quando o ENDEREÇO é de outra conta (é por ele que o Auth liga)", async () => {
    const q = "select public.existe_conta($1, $2, $3) as e";
    expect((await db.query<{ e: boolean }>(q, ["caio_teste", "caio_teste@contas.interno.test", caio])).rows[0]!.e).toBe(false);
    expect((await db.query<{ e: boolean }>(q, ["ninguem", "CAIO_teste@contas.interno.test", bia])).rows[0]!.e).toBe(true);
    // nick igual em outra conta, com outro endereço: não liga ninguém, e o time precisa poder trocar a conta
    expect((await db.query<{ e: boolean }>(q, ["caio_teste", "x@y.test", bia])).rows[0]!.e).toBe(false);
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
