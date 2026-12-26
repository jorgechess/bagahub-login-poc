// Toda credencial que existe num sistema (código pendente, token, renovação) contra todo evento que muda a
// situação da conta. Cada caso de risco da tabela do desenho tem um teste aqui.
//
// Os dois ataques do topo falham com a regra anterior (gancho que só olhava a conta no momento da troca;
// marca dada na renovação a qualquer sessão) e passam com a nova.
//
// O que isto NÃO prova: que o Auth manda session_id ao gancho como lido no código dele, que deixa o gancho
// gravar em tabela nossa, que guarda o código pendente em auth.flow_state e que a função do banco pode
// apagar ali. Isso é da rodada de integração.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { como, gancho, gatilhosDasIdentidades, novoBanco, novoUsuario, type Decisao } from "./apoio.ts";

const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // a pessoa do Hub dona da conta
const Q = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // outra pessoa do Hub
const X = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // a pessoa errada

let db: PGlite;
let conta: string, outra: string;

type Sessao = Decisao & { sessao: string; nasceuPor: string };

const semTrava = (sql: string) => db.exec(`begin; select set_config('hub.liberando', '1', true); ${sql}; commit;`);
const gatilhos = (ligados: boolean) => gatilhosDasIdentidades(db, ligados);
const identidade = (user: string, sub: string) => db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [user, sub]);
async function forcada(user: string, sub: string) {
  await gatilhos(false);
  try {
    await identidade(user, sub);
  } finally {
    await gatilhos(true);
  }
}
const identidadesDe = async (user: string) =>
  (await db.query<{ provider_id: string }>("select provider_id from auth.identities where user_id = $1 and provider = 'custom:hub' order by 1", [user])).rows.map((l) => l.provider_id);
const gravar = async (user: string, sub: string, ativo: boolean, origem = "aviso", confirmada = true, versao: number | null = null) =>
  versao === null
    ? (await db.query<{ r: string }>("select public.gravar_estado_do_hub($1, $2, $3, null, null, $4, $5) as r", [user, sub, ativo, origem, confirmada])).rows[0]!.r
    : (await db.query<{ r: string }>("select public.gravar_estado_do_hub($1, $2, $3, null, null, $4, $5, $6) as r", [user, sub, ativo, origem, confirmada, versao])).rows[0]!.r;
const reserva = (ligado: boolean, horas = 12) =>
  db.query("update hub_reserva set ligado = $1, desde = now(), expira_em = now() + make_interval(hours => $2)", [ligado, horas]);
const faxina = async () => (await db.query<{ r: { ok: boolean; removidas: { conta: string; hub_sub: string }[] } }>("select public.limpar_identidades_estranhas() as r")).rows[0]!.r;
const codigoPendente = (user: string) => db.query("insert into auth.flow_state (user_id, auth_code) values ($1, $2)", [user, randomUUID()]);
const codigosDe = async (user: string) => (await db.query("select 1 from auth.flow_state where user_id = $1", [user])).rows.length;
const expirarQuarentena = () => db.query("update hub_quarentena set ate = now() - interval '1 second'");

/** Uma emissão de token pelo Auth: nasce uma sessão (ou renova a que já existe) e o gancho decide. */
async function emite(user: string, metodo: string, sessao: string = randomUUID(), nasceuPor: string = metodo): Promise<Sessao> {
  if (metodo !== "token_refresh") await db.query("insert into auth.sessions (id, user_id) values ($1, $2) on conflict do nothing", [sessao, user]);
  // amr: os métodos pelos quais a sessão nasceu, como o Auth manda (não muda na renovação)
  const claims = { sub: user, role: "authenticated", session_id: sessao, amr: [{ method: nasceuPor, timestamp: 1 }] };
  const ev = JSON.stringify({ user_id: user, authentication_method: metodo, claims });
  return { ...(await gancho(db, ev)), sessao, nasceuPor };
}
const renova = (user: string, s: Sessao) => emite(user, "token_refresh", s.sessao, s.nasceuPor);
/** Lê com o token que o gancho devolveu (as declarações dele são o que a trava enxerga). */
const le = async (s: Sessao) => (s.claims ? (await como<{ texto: string }>(db, "authenticated", s.claims, "select texto from registros")).linhas.map((l) => l.texto) : null);
const sessaoViva = async (s: Sessao) => (await db.query("select 1 from auth.sessions where id = $1", [s.sessao])).rows.length === 1;

/** Conta do dono em ordem: ativa, conferida agora, com a identidade certa. */
async function contaEmOrdem() {
  await gravar(conta, P, true);
  await identidade(conta, P);
  await gravar(conta, P, true, "entrada");
}

beforeAll(async () => {
  db = await novoBanco("sistema-a");
  conta = await novoUsuario(db, "dono_teste@contas.interno.test");
  outra = await novoUsuario(db, "outra@exemplo.test");
  await db.query("insert into registros (dono, texto) values ($1,'registro do dono')", [conta]);
});

beforeEach(async () => {
  await gatilhos(false);
  await semTrava("delete from hub_estado; delete from hub_ligacao_pendente; delete from auth.identities; delete from auth.sessions; delete from auth.flow_state");
  await db.exec("do $$ begin delete from public.hub_sessao; delete from public.hub_quarentena; exception when undefined_table then null; end $$");
  // A conta é a mesma em todos os casos, e alguns a passam de uma pessoa a outra: cada caso começa com a senha dela.
  await db.exec("do $$ begin update public.hub_convivencia set conta_do_hub = false; delete from public.hub_senha; exception when undefined_table then null; end $$");
  await gatilhos(true);
  await reserva(false);
});

// ------------------------------------------------------------------------------------------------ ataque 1

describe("ataque 1 · código guardado (mundo sem o gatilho em auth.identities)", () => {
  beforeEach(() => gatilhos(false));
  afterAll(() => gatilhos(true));

  it("a errada entra direto, guarda o código, a faxina tira a identidade dela, e a troca do código NÃO dá token", async () => {
    await contaEmOrdem();
    await identidade(conta, X); // o Auth ligou a pessoa errada pelo endereço...
    await codigoPendente(conta); // ...e prendeu um código à conta do dono, válido por 5 minutos
    expect((await emite(conta, "oauth")).deixou).toBe(false); // controle: com a errada na conta já não saía
    expect((await faxina()).removidas).toEqual([{ conta, hub_sub: X }]);
    expect(await identidadesDe(conta)).toEqual([P]); // a conta voltou a parecer em ordem
    const troca = await emite(conta, "oauth"); // ela troca o código guardado
    expect(troca.deixou).toBe(false); // antes: saía token com a marca do dono
    expect(troca.mensagem).toMatch(/suspensa/);
  });
  it("a faxina apaga os códigos pendentes da conta e a suspensão é curta; passada, o dono entra", async () => {
    await contaEmOrdem();
    await identidade(conta, X);
    await codigoPendente(conta);
    await faxina();
    expect(await codigosDe(conta)).toBe(0);
    const q = await db.query<{ s: number }>("select extract(epoch from ate - now())::int as s from hub_quarentena where user_id = $1", [conta]);
    expect(q.rows[0]!.s).toBeGreaterThan(30);
    expect(q.rows[0]!.s).toBeLessThanOrEqual(120);
    await expirarQuarentena();
    const dono = await emite(conta, "oauth");
    expect(dono).toMatchObject({ deixou: true, marca: P });
    expect(await le(dono)).toEqual(["registro do dono"]);
  });
  it("se o banco não pode apagar os códigos, a suspensão dura mais que a vida do código", async () => {
    await contaEmOrdem();
    await identidade(conta, X);
    await db.exec("alter table auth.flow_state rename to flow_state_fora");
    try {
      expect((await faxina()).removidas.length).toBe(1);
    } finally {
      await db.exec("alter table auth.flow_state_fora rename to flow_state");
    }
    const q = await db.query<{ s: number }>("select extract(epoch from ate - now())::int as s from hub_quarentena where user_id = $1", [conta]);
    expect(q.rows[0]!.s).toBeGreaterThan(300 + 120);
    expect((await emite(conta, "oauth")).deixou).toBe(false);
  });
  it("a sessão que o dono já tinha continua valendo: a suspensão é só para entrada nova", async () => {
    await contaEmOrdem();
    const dono = await emite(conta, "oauth");
    await identidade(conta, X);
    expect(await le(dono)).toEqual([]); // custo conhecido: com a errada na conta o dono para de ler
    await faxina();
    expect(await le(dono)).toEqual(["registro do dono"]);
    expect((await renova(conta, dono)).deixou).toBe(true);
  });
  it("quando quem tira a identidade errada é um aviso sobre a pessoa errada, a sessão do dono também continua", async () => {
    await contaEmOrdem();
    const dono = await emite(conta, "oauth");
    await gatilhos(false);
    await identidade(conta, X);
    await codigoPendente(conta);
    expect(await gravar(outra, X, true)).toBe("gravado"); // o Hub fala da pessoa errada, que tem a conta dela
    expect(await identidadesDe(conta)).toEqual([P]);
    expect(await codigosDe(conta)).toBe(0);
    expect((await emite(conta, "oauth")).deixou).toBe(false); // entrada nova: suspensa
    expect(await sessaoViva(dono)).toBe(true);
    expect(await le(dono)).toEqual(["registro do dono"]);
    expect((await renova(conta, dono)).marca).toBe(P);
  });
  it("o outro lado: na conta que ainda não ligou, esse mesmo aviso ENCERRA as sessões abertas nela", async () => {
    await gravar(conta, P, true); // primeira ligação pendente: a única sessão possível é a de quem tem a senha antiga
    const deFora = await emite(conta, "password");
    expect(deFora.deixou).toBe(true);
    await gatilhos(false);
    await identidade(conta, X);
    expect(await gravar(outra, X, true)).toBe("gravado");
    expect(await identidadesDe(conta)).toEqual([]); // a certa não estava lá para justificar que a sessão fique
    expect(await sessaoViva(deFora)).toBe(false);
  });

  it("ligação errada pedida direto numa conta com a primeira ligação pendente: o código guardado não vale depois que a certa liga", async () => {
    await gravar(conta, P, true); // pendência: o time confirmou P
    await identidade(conta, X); // outra pessoa ligou a identidade dela direto no Auth e guardou o código
    await codigoPendente(conta);
    await faxina();
    await identidade(conta, P); // a pessoa certa liga
    expect((await emite(conta, "oauth")).deixou).toBe(false); // o código guardado, ou a própria P: ninguém, por ora
    await expirarQuarentena();
    expect(await emite(conta, "oauth")).toMatchObject({ deixou: true, marca: P });
  });
  it("a identidade errada que a própria página desfaz passa pelo mesmo caminho (suspensão e códigos)", async () => {
    await contaEmOrdem();
    await identidade(conta, X);
    await codigoPendente(conta);
    expect((await db.query<{ r: boolean }>("select public.remover_identidade_hub($1, $2) as r", [conta, X])).rows[0]!.r).toBe(true);
    expect(await codigosDe(conta)).toBe(0);
    expect((await emite(conta, "oauth")).deixou).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ ataque 2

describe("ataque 2 · a sessão da primeira ligação não vira sessão completa", () => {
  it("quem abriu a sessão da exceção e esperou: depois que o dono liga, a renovação é negada e o token antigo não lê", async () => {
    await gravar(conta, P, true); // pendência
    const parada = await emite(conta, "password"); // quem tem a senha antiga abre a sessão da exceção
    expect(parada).toMatchObject({ deixou: true, marca: null });
    expect((await renova(conta, parada)).deixou).toBe(true); // controle: enquanto a conta não liga, ela renova (sem marca)
    await identidade(conta, P); // o dono liga a conta...
    const dono = await emite(conta, "oauth"); // ...e entra pelo Hub
    await gravar(conta, P, true, "entrada");
    expect(await le(dono)).toEqual(["registro do dono"]); // controle positivo
    const depois = await renova(conta, parada);
    expect(depois.deixou).toBe(false); // antes: renovava e saía COM a marca do dono
    expect(await le(parada)).toEqual([]);
  });
  it("uma marca copiada para o token da sessão parada não abre a trava: a sessão não está registrada", async () => {
    await gravar(conta, P, true);
    const parada = await emite(conta, "password");
    await identidade(conta, P);
    await emite(conta, "oauth");
    await gravar(conta, P, true, "entrada");
    const forjado = { ...parada, claims: { ...parada.claims!, hub_sub: P } };
    expect(await le(forjado)).toEqual([]);
  });
  it("quando a ligação se completa, as sessões que não nasceram pelo Hub são encerradas; a que nasceu fica", async () => {
    await gravar(conta, P, true);
    const parada = await emite(conta, "password");
    await identidade(conta, P);
    const dono = await emite(conta, "oauth");
    await gravar(conta, P, true, "entrada");
    expect(await sessaoViva(parada)).toBe(false);
    expect(await sessaoViva(dono)).toBe(true);
  });
  it("sem session_id no pedido, nenhum token sai com a marca (na dúvida, nega)", async () => {
    await contaEmOrdem();
    const ev = JSON.stringify({ user_id: conta, authentication_method: "oauth", claims: { sub: conta, role: "authenticated" } });
    expect((await gancho(db, ev)).deixou).toBe(false);
  });
  it("a renovação só devolve a marca à MESMA sessão que nasceu com ela", async () => {
    await contaEmOrdem();
    const dono = await emite(conta, "oauth");
    expect(await renova(conta, dono)).toMatchObject({ deixou: true, marca: P });
    expect((await emite(conta, "token_refresh", randomUUID(), "oauth")).deixou).toBe(false); // sessão que o banco não viu nascer
  });
  it("sessão da exceção sem a lista de métodos (amr), ou com método que não é do login antigo, não renova", async () => {
    await gravar(conta, P, true);
    const excecao = await emite(conta, "password");
    expect((await emite(conta, "token_refresh", excecao.sessao, "oauth")).deixou).toBe(false);
    const semAmr = JSON.stringify({ user_id: conta, authentication_method: "token_refresh", claims: { sub: conta, role: "authenticated", session_id: excecao.sessao } });
    expect((await gancho(db, semAmr)).deixou).toBe(false);
    const comoTexto = JSON.stringify({ user_id: conta, authentication_method: "token_refresh", claims: { sub: conta, session_id: excecao.sessao, amr: ["password"] } });
    expect((await gancho(db, comoTexto)).deixou).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------- sessão da reserva

describe("sessão aberta na reserva acaba quando a reserva desliga", () => {
  it("lê e renova com a reserva ligada; desligou, não renova e o token que já existia não lê", async () => {
    await contaEmOrdem();
    await reserva(true);
    const pelaReserva = await emite(conta, "password");
    expect(pelaReserva).toMatchObject({ deixou: true, marca: P });
    expect(await le(pelaReserva)).toEqual(["registro do dono"]);
    expect((await renova(conta, pelaReserva)).deixou).toBe(true);
    await reserva(false); // o Hub voltou
    expect((await renova(conta, pelaReserva)).deixou).toBe(false); // antes: seguia renovando
    expect(await le(pelaReserva)).toEqual([]);
    expect(await sessaoViva(pelaReserva)).toBe(false);
  });
  it("reserva que vence sozinha (sem ninguém desligar) também derruba a sessão dela", async () => {
    await contaEmOrdem();
    await reserva(true);
    const pelaReserva = await emite(conta, "password");
    await db.query("update hub_reserva set expira_em = now() - interval '1 minute'");
    expect((await renova(conta, pelaReserva)).deixou).toBe(false);
    expect(await le(pelaReserva)).toEqual([]);
  });
  it("a sessão que entrou pelo Hub não é afetada pela reserva ligar e desligar", async () => {
    await contaEmOrdem();
    const dono = await emite(conta, "oauth");
    await reserva(true);
    await reserva(false);
    expect(await le(dono)).toEqual(["registro do dono"]);
    expect((await renova(conta, dono)).deixou).toBe(true);
    expect(await sessaoViva(dono)).toBe(true);
  });
});

// ----------------------------------------------------------------------------------- troca de pessoa na conta

describe("o time tira a conta de uma pessoa e dá a outra", () => {
  it("de P para Q: o sistema passa a esperar Q, a identidade e as sessões de P saem, e Q liga e entra", async () => {
    await gravar(conta, P, true, "aviso", true, 10);
    await identidade(conta, P);
    const deP = await emite(conta, "oauth");
    await gravar(conta, P, true, "entrada", true, 10);
    await codigoPendente(conta); // um código que P pediu e guardou
    expect(await gravar(conta, Q, true, "aviso", true, 20)).toBe("gravado"); // antes: 'outra_pessoa', e a conta ficava presa a P
    expect(await identidadesDe(conta)).toEqual([]);
    expect(await le(deP)).toEqual([]);
    expect((await renova(conta, deP)).deixou).toBe(false);
    expect(await codigosDe(conta)).toBe(0);
    expect((await emite(conta, "password")).deixou).toBe(true); // a exceção da primeira ligação vale para Q
    await identidade(conta, Q);
    expect((await emite(conta, "oauth")).deixou).toBe(false); // o código guardado de P, na janela da suspensão
    await expirarQuarentena();
    const deQ = await emite(conta, "oauth");
    expect(deQ).toMatchObject({ deixou: true, marca: Q });
    await gravar(conta, Q, true, "entrada", true, 20);
    expect(await le(deQ)).toEqual(["registro do dono"]);
  });
  it("aviso antigo de P, que chega depois da troca, não a desfaz", async () => {
    await gravar(conta, P, true, "aviso", true, 10);
    await gravar(conta, Q, true, "aviso", true, 20);
    expect(await gravar(conta, P, true, "aviso", true, 10)).toBe("outra_pessoa");
    expect(await gravar(conta, P, true, "aviso", true, 15)).toBe("outra_pessoa");
    const l = await db.query<{ hub_sub: string }>("select hub_sub from hub_estado where user_id = $1", [conta]);
    expect(l.rows[0]!.hub_sub).toBe(Q);
  });
  it("só troca quando o Hub diz que a ligação de Q está confirmada e é mais nova", async () => {
    await gravar(conta, P, true, "aviso", true, 10);
    expect(await gravar(conta, Q, true, "aviso", false, 20)).toBe("outra_pessoa"); // não confirmada
    expect(await gravar(conta, Q, true, "aviso", true, null)).toBe("outra_pessoa"); // sem versão: não dá para saber qual é a mais nova
    expect(await gravar(conta, Q, true, "aviso", true, 10)).toBe("outra_pessoa"); // empate não troca
  });
  it("a retirada local da conta não é desfeita pela troca", async () => {
    await gravar(conta, P, true, "aviso", true, 10);
    await db.query("select public.retirar_local($1)", [conta]);
    expect(await gravar(conta, Q, true, "aviso", true, 20)).toBe("retirada_local");
  });
  it("resposta atrasada sobre a MESMA pessoa (versão mais velha que a gravada) não grava por cima", async () => {
    await gravar(conta, P, true, "aviso", true, 20);
    expect(await gravar(conta, P, false, "aviso", false, 10)).toBe("antigo");
    const l = await db.query<{ ativo: boolean }>("select ativo from hub_estado where user_id = $1", [conta]);
    expect(l.rows[0]!.ativo).toBe(true);
  });
});

// --------------------------------------------------------------------- a tabela: credencial contra evento

describe("tabela · sessão que entrou pelo Hub contra cada evento", () => {
  let dono: Sessao;
  beforeEach(async () => {
    await contaEmOrdem();
    dono = await emite(conta, "oauth");
    expect(await le(dono)).toEqual(["registro do dono"]);
  });

  it("retirada pelo Hub: não lê, não renova, e a sessão é encerrada", async () => {
    await gravar(conta, P, false, "aviso", true);
    expect(await le(dono)).toEqual([]);
    expect((await renova(conta, dono)).deixou).toBe(false);
    expect(await sessaoViva(dono)).toBe(false);
  });
  it("devolução: a sessão antiga não ressuscita; uma entrada nova pelo Hub lê", async () => {
    await gravar(conta, P, false, "aviso", true);
    await gravar(conta, P, true, "aviso", true);
    expect(await le(dono)).toEqual([]);
    expect((await renova(conta, dono)).deixou).toBe(false);
    expect(await le(await emite(conta, "oauth"))).toEqual(["registro do dono"]);
  });
  it("retirada local: não lê, não renova, e nem entrada nova sai", async () => {
    await db.query("select public.retirar_local($1)", [conta]);
    expect(await le(dono)).toEqual([]);
    expect((await renova(conta, dono)).deixou).toBe(false);
    expect((await emite(conta, "oauth")).deixou).toBe(false);
  });
  it("a identidade certa sai da conta (mundo sem gatilho): não lê e não renova; se voltar, a entrada nova espera a suspensão", async () => {
    await gatilhos(false);
    try {
      await db.query("delete from auth.identities where user_id = $1", [conta]); // o Auth deixou desligar
      expect(await le(dono)).toEqual([]);
      expect((await renova(conta, dono)).deixou).toBe(false);
    } finally {
      await gatilhos(true);
    }
  });
  it("a identidade certa sai pelo time (com o gatilho): sessões encerradas, códigos apagados e entrada suspensa", async () => {
    await codigoPendente(conta);
    expect((await db.query<{ r: boolean }>("select public.remover_identidade_hub($1, $2) as r", [conta, P])).rows[0]!.r).toBe(true);
    expect(await sessaoViva(dono)).toBe(false);
    expect(await codigosDe(conta)).toBe(0);
    expect(await le(dono)).toEqual([]);
    expect((await renova(conta, dono)).deixou).toBe(false);
  });
  it("conferência velha: não lê; com a reserva ligada volta a ler; a sessão é a mesma", async () => {
    await db.query("update hub_estado set conferido_em = now() - interval '1 hour' where user_id = $1", [conta]);
    expect(await le(dono)).toEqual([]);
    await reserva(true);
    expect(await le(dono)).toEqual(["registro do dono"]);
  });
  it("token de uma sessão não vale em outra conta nem com o número de sessão de outra pessoa", async () => {
    await gravar(outra, Q, true);
    await identidade(outra, Q);
    await gravar(outra, Q, true, "entrada");
    const roubado = { ...dono, claims: { ...dono.claims!, sub: outra, hub_sub: Q } }; // mesma sessão, outra conta
    expect(await le(roubado)).toEqual([]);
  });
});

describe("tabela · sessão da exceção da primeira ligação contra cada evento", () => {
  let excecao: Sessao;
  beforeEach(async () => {
    await gravar(conta, P, true);
    excecao = await emite(conta, "password");
    expect(excecao).toMatchObject({ deixou: true, marca: null });
  });

  it("nunca lê tabela com trava, em nenhum momento", async () => {
    expect(await le(excecao)).toEqual([]);
    await identidade(conta, P);
    await gravar(conta, P, true, "entrada");
    expect(await le(excecao)).toEqual([]);
  });
  it("retirada pelo Hub, retirada local e ligação recusada: não renova", async () => {
    await gravar(conta, P, false, "aviso", false);
    expect((await renova(conta, excecao)).deixou).toBe(false);
    await gravar(conta, P, true);
    const de_novo = await emite(conta, "password");
    await db.query("select public.retirar_local($1)", [conta]);
    expect((await renova(conta, de_novo)).deixou).toBe(false);
  });
  it("identidade errada ligada por cima dela (mundo sem gatilho): não renova, e depois da faxina segue sem marca", async () => {
    await forcada(conta, X);
    expect((await renova(conta, excecao)).deixou).toBe(false);
    await faxina();
    expect(await renova(conta, excecao)).toMatchObject({ deixou: true, marca: null });
  });
  it("a reserva ligar não promove a sessão da exceção", async () => {
    await reserva(true);
    expect(await renova(conta, excecao)).toMatchObject({ deixou: true, marca: null });
    expect(await le(excecao)).toEqual([]);
  });
});

describe("tabela · link por e-mail, código de uso único e recuperação de senha", () => {
  it("link e código seguem a regra do login antigo; recuperação, convite e troca de e-mail nunca dão token", async () => {
    await contaEmOrdem();
    for (const m of ["magiclink", "otp", "recovery", "invite", "email_change"]) expect((await emite(conta, m)).deixou, m).toBe(false);
    await reserva(true);
    for (const m of ["magiclink", "otp"]) expect(await emite(conta, m), m).toMatchObject({ deixou: true, marca: P });
    for (const m of ["recovery", "invite", "email_change"]) expect((await emite(conta, m)).deixou, m).toBe(false);
  });
});
