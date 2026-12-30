// A convivência dos dois logins, a virada e a volta atrás, contas que não viraram ao lado de contas que viraram.
//
// O Auth aqui é de mentira e mínimo: confere a senha e o bloqueio da conta (banned_until), chama o gancho se ele
// estiver ligado e guarda a sessão. NÃO prova que o Auth de verdade recusa uma conta com banned_until, que manda
// amr com a hora, nem que o banco pode gravar esse campo num projeto hospedado.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SOBE_UM_BANCO, bancoComConvivencia, bancoSemMigracao, como, gancho, migracao, migracaoDaConvivencia, mundo, novoBanco, novoUsuario } from "./apoio.ts";
import { MSG_CREDENCIAL, MSG_GATILHO_IDENTIDADE, MSG_S2_NAO_LIBERADA, MSG_S2_SENHA_VENCIDA, MSG_SENHA_NO_HUB, RAIZ } from "../../src/config.ts";
import { SQL_DESLIGA_GATILHOS } from "../../src/prova/modo.ts";

const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // a pessoa do Hub dona da conta
const Q = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // outra pessoa do Hub, com a conta dela
const X = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // alguém do Hub sem nada a ver com as contas
const embaralhada = (letra: string) => ["$2", "b$10$", letra.repeat(53)].join("");
const ANTIGA = embaralhada("A");
const NOVA = embaralhada("N");

let db: PGlite;
let ganchoLigado = true;
/** Há quantos segundos nascem as sessões do Auth de mentira. */
let idade = 100;

type Claims = Record<string, unknown>;
interface Sessao {
  id: string;
  user: string;
  claims: Claims;
}
const um = async <T>(sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
const banida = (user: string) => um<boolean>("select coalesce(banned_until > now(), false) from auth.users where id = $1", [user]);
const situacao = (user: string) => um<string>("select public.situacao_da_conta($1)", [user]);
const senhaDe = (user: string) => um<string>("select encrypted_password from auth.users where id = $1", [user]);
const identidades = (user: string) => um<number>("select count(*)::int from auth.identities where user_id = $1 and provider = 'custom:hub'", [user]);

/** O Auth emite: cria a sessão, chama o gancho (se ligado) e, se ele nega, desfaz a sessão. */
async function emitir(user: string, metodo: string, sessao: string = randomUUID(), amr?: unknown): Promise<Sessao | string> {
  if (await banida(user)) return "conta bloqueada no Auth";
  const agora = Math.floor(Date.now() / 1000);
  const claims: Claims = { sub: user, role: "authenticated", session_id: sessao, iat: agora - idade, amr: amr ?? [{ method: metodo, timestamp: agora - idade }] };
  if (metodo !== "token_refresh") await db.query("insert into auth.sessions (id, user_id) values ($1, $2)", [sessao, user]);
  if (!ganchoLigado) return { id: sessao, user, claims };
  const d = await gancho(db, JSON.stringify({ user_id: user, authentication_method: metodo, claims }));
  if (d.deixou) return { id: sessao, user, claims: d.claims! };
  if (metodo !== "token_refresh") await db.query("delete from auth.sessions where id = $1", [sessao]);
  return d.mensagem ?? "negado";
}
const deu = (s: Sessao | string): Sessao => {
  if (typeof s === "string") throw new Error(`devia ter entrado: ${s}`);
  return s;
};
const entra = async (user: string, senha: string) => ((await senhaDe(user)) === senha ? emitir(user, "password") : "senha errada");
async function renova(s: Sessao): Promise<Sessao | string> {
  if ((await um<number>("select count(*)::int from auth.sessions where id = $1", [s.id])) === 0) return "sessão não existe";
  return emitir(s.user, "token_refresh", s.id, s.claims.amr);
}
const le = async (s: Sessao) => {
  const r = await como<{ texto: string }>(db, "authenticated", s.claims, "select texto from registros");
  if (r.erro) throw new Error(r.erro);
  return r.linhas.map((l) => l.texto);
};

const gravar = (user: string, sub: string, ativo: boolean, origem = "aviso", versao = 10, confirmada = true) =>
  um<string>("select public.gravar_estado_do_hub($1,$2,$3,null,null,$4,$5,$6)", [user, sub, ativo, origem, confirmada, versao]);
const liberar = (user: string) => um<string>("select public.liberar_para_o_hub($1)", [user]);
const confirmarSenha = (user: string, sub: string, hash = NOVA) => um<string>("select public.confirmar_senha_nova($1,$2,$3)", [user, sub, hash]);
const concluir = (user: string, sub: string, sessao: string) => um<string>("select public.concluir_virada($1,$2,$3)", [user, sub, sessao]);
const tirar = (user: string, hub?: string) => (hub ? um<string>("select public.tirar_do_grupo($1,$2)", [user, hub]) : um<string>("select public.tirar_do_grupo($1)", [user]));
const retirar = (user: string) => um<boolean>("select public.retirar_local($1)", [user]);
const devolver = (user: string) => um<{ liberado: boolean; hub_sub?: string | null; falta?: string }>("select public.liberar_retirada_local($1)", [user]);
const reserva = (ligado: boolean) => db.query("update hub_reserva set ligado = $1, expira_em = now() + interval '12 hours'", [ligado]);
const desligamento = () => um<string[]>("select public.conferir_desligamento()");

/** O navegador entra pelo Hub direto no Auth: liga a identidade (se ainda não está) e troca o código por token. */
async function pedeEntradaPeloHub(user: string, sub: string): Promise<Sessao | string> {
  if (await banida(user)) return "conta bloqueada no Auth";
  if ((await identidades(user)) === 0) {
    try {
      await db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [user, sub]);
    } catch (e) {
      return (e as Error).message;
    }
  }
  return emitir(user, "oauth");
}
/** Liga a identidade do Hub direto no Auth. Devolve o erro do banco, ou null. */
const ligar = (user: string, provedor: string, id: string) =>
  db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,$2,$3)", [user, provedor, id]).then(() => null, (e: Error) => e.message);
const pedeLigarHub = (user: string, sub: string) => ligar(user, "custom:hub", sub);
const social = (user: string, id = "g1") => ligar(user, "google", id);
/** Tudo o que dá para tentar para virar, sem parar em recusa: o que interessa é o que sobra no fim. */
async function insisteEmVirar(user: string, sub: string): Promise<void> {
  await gravar(user, sub, true);
  await liberar(user);
  const s = await pedeEntradaPeloHub(user, sub);
  await gravar(user, sub, true, "entrada");
  await confirmarSenha(user, sub);
  await concluir(user, sub, typeof s === "string" ? randomUUID() : s.id);
}
/** Conta criada pelo servidor a pedido do Hub, como o Auth a deixa: com uma senha sorteada, e com a nossa marca. */
async function contaCriadaPeloHub(sub: string, ativo = true): Promise<string> {
  const id = await novoUsuario(db, `${randomUUID()}@contas.interno.test`);
  await db.query(`update auth.users set encrypted_password = $2, raw_app_meta_data = '{"provider":"email","hub_criou":true}' where id = $1`, [id, embaralhada("S")]);
  await db.query("insert into registros (dono, texto) values ($1,'registro de nova')", [id]);
  await um("select public.registrar_conta_do_hub($1)", [id]);
  // O registro tem os testes dele. Aqui a conta precisa existir de qualquer jeito, para o caso medir a saída.
  await db.query("insert into hub_convivencia (user_id, estado, conta_do_hub) values ($1,'virou',true) on conflict do nothing", [id]);
  await gravar(id, sub, ativo, "aviso", 5);
  return id;
}
/** O caminho inteiro da virada, como o servidor faz. */
async function vira(user: string, sub: string, hash = NOVA): Promise<Sessao> {
  await gravar(user, sub, true);
  expect(await liberar(user)).toBe("liberado");
  const s = deu(await pedeEntradaPeloHub(user, sub));
  expect(await gravar(user, sub, true, "entrada")).toBe("gravado");
  expect(await confirmarSenha(user, sub, hash)).toBe("confirmada");
  expect(await concluir(user, sub, s.id)).toBe("virou");
  return s;
}
async function conta(nick: string, senha = ANTIGA): Promise<string> {
  const id = await novoUsuario(db, `${nick}@exemplo.test`);
  await db.query("update auth.users set encrypted_password = $2 where id = $1", [id, senha]);
  await db.query("insert into perfis (id, nick) values ($1,$2)", [id, nick]);
  await db.query("insert into registros (dono, texto) values ($1,$2)", [id, `registro de ${nick}`]);
  return id;
}

let ana: string; // a conta de cada caso
let vizinha: string; // outra conta, do outro lado da virada
beforeEach(async () => {
  db ??= await bancoComConvivencia();
  ganchoLigado = true;
  idade = 100;
  await db.exec("delete from auth.users; delete from auth.sessions; delete from auth.flow_state; delete from auth.custom_oauth_providers; delete from hub_sessao; update hub_reserva set ligado = false, encerrada_em = null");
  await db.exec("update hub_reserva set encerrada_em = null");
  ana = await conta("ana_teste");
  vizinha = await conta("vizinha_teste");
});

/** Tudo o que o login de sempre faz hoje, sem o Hub. */
async function loginDeSempreInteiro(user: string, nick: string, senha = ANTIGA) {
  const s = deu(await entra(user, senha));
  expect(s.claims.hub_sub).toBeUndefined();
  expect(await le(s)).toEqual([`registro de ${nick}`]);
  expect(await le(deu(await renova(s)))).toEqual([`registro de ${nick}`]);
  for (const m of ["magiclink", "otp", "recovery", "invite", "email_change", "totp"]) expect(typeof (await emitir(user, m)), m).toBe("object");
  await db.query("update auth.users set encrypted_password = $2 where id = $1", [user, embaralhada("T")]);
  await db.query("update auth.users set encrypted_password = $2 where id = $1", [user, senha]);
  await db.query("update auth.users set email_change = 'outra@exemplo.test' where id = $1", [user]);
  await db.query("update auth.users set email_change = '' where id = $1", [user]);
  return s;
}
async function foraDeTudo(user: string, senhas: string[], sub: string) {
  for (const s of senhas) expect(typeof (await entra(user, s)), "senha").toBe("string");
  for (const m of ["magiclink", "otp", "recovery"]) expect(typeof (await emitir(user, m)), m).toBe("string");
  expect(typeof (await pedeEntradaPeloHub(user, sub)), "Hub").toBe("string");
  await reserva(true);
  for (const s of senhas) expect(typeof (await entra(user, s)), "reserva").toBe("string");
  await reserva(false);
}

// ------------------------------------------------------------------------------------ a tabela da convivência

describe("não liberado", () => {
  it("o login de sempre faz tudo o que fazia, inclusive com o Hub dizendo que a pessoa está inativa e com a reserva ligada", async () => {
    await loginDeSempreInteiro(ana, "ana_teste");
    await gravar(ana, P, false, "aviso", 10); // o Hub fala da conta; ela não está sob o controle dele
    await reserva(true);
    const s = await loginDeSempreInteiro(ana, "ana_teste");
    await gravar(ana, P, false, "consulta", 11);
    await um("select public.limpar_hub_sub($1)", [P]);
    expect(await le(s)).toEqual(["registro de ana_teste"]); // e nada do que o Hub manda derruba a sessão dela
    expect(typeof (await renova(s))).toBe("object");
    expect(await banida(ana)).toBe(false);
  });
  it("tenta pelo Hub: recusada, sem ligar nada; liberada depois, nada do que ela tentou antes vale", async () => {
    await gravar(ana, P, true); // o time já confirmou a conta no Hub, mas não abriu este sistema
    expect(await pedeEntradaPeloHub(ana, P)).toContain(MSG_GATILHO_IDENTIDADE);
    expect(await pedeEntradaPeloHub(ana, X)).toContain(MSG_GATILHO_IDENTIDADE);
    expect(await emitir(ana, "oauth")).toContain(MSG_S2_NAO_LIBERADA);
    const rastros = await db.query("select (select count(*) from auth.identities)::int i, (select count(*) from hub_sessao)::int s, (select count(*) from hub_virada)::int v, (select count(*) from hub_convivencia)::int c");
    expect(rastros.rows[0]).toEqual({ i: 0, s: 0, v: 0, c: 0 });
    expect(await confirmarSenha(ana, P)).toBe("nao_liberado");
    expect(await concluir(ana, P, randomUUID())).toBe("nao_liberado");
    await loginDeSempreInteiro(ana, "ana_teste");
    await liberar(ana);
    expect(await identidades(ana)).toBe(0);
    expect(await situacao(ana)).toBe("liberado");
  });
  it("com os gatilhos caídos a identidade nasce, mas o gancho nega e a faxina a tira", SOBE_UM_BANCO, async () => {
    const outro = await bancoComConvivencia();
    const guardado = db;
    db = outro;
    try {
      const u = await conta("sem_gatilho");
      await gravar(u, P, true);
      await db.exec(SQL_DESLIGA_GATILHOS);
      expect(await pedeEntradaPeloHub(u, P)).toContain(MSG_S2_NAO_LIBERADA);
      expect(await identidades(u)).toBe(1);
      expect(await le(deu(await entra(u, ANTIGA)))).toEqual(["registro de sem_gatilho"]);
      await um("select public.limpar_identidades_estranhas()");
      expect(await identidades(u)).toBe(0);
    } finally {
      db = guardado;
    }
  });
  it("entrada social que o sistema já tinha continua igual, e a conta não recebe o Hub nem a liberação", async () => {
    await social(ana);
    const s = deu(await emitir(ana, "oauth"));
    expect(await le(s)).toEqual(["registro de ana_teste"]);
    expect(await le(deu(await renova(s)))).toEqual(["registro de ana_teste"]);
    await gravar(ana, P, true);
    expect(await liberar(ana)).toBe("entrada_social");
    expect(await situacao(ana)).toBe("nao_liberado");
    expect(await pedeLigarHub(ana, P)).toContain(MSG_GATILHO_IDENTIDADE);
    expect(await le(deu(await renova(s)))).toEqual(["registro de ana_teste"]);
  });
});

describe("liberado, ainda não virou", () => {
  it("o login de sempre não muda, antes e depois de a identidade do Hub entrar na conta", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    await loginDeSempreInteiro(ana, "ana_teste");
    deu(await pedeEntradaPeloHub(ana, P));
    await loginDeSempreInteiro(ana, "ana_teste");
  });
  it("só a pessoa que o time confirmou entra pelo Hub; sem o aviso do Hub, ninguém", async () => {
    await liberar(ana);
    expect(await pedeEntradaPeloHub(ana, P)).toContain(MSG_GATILHO_IDENTIDADE);
    await gravar(ana, P, true);
    expect(await pedeEntradaPeloHub(ana, X)).toContain(MSG_GATILHO_IDENTIDADE);
    expect(typeof (await pedeEntradaPeloHub(ana, P))).toBe("object");
  });
  it("liberar não vale para conta retirada, e repetir não muda nada", async () => {
    await retirar(ana);
    expect(await liberar(ana)).toBe("bloqueada");
    expect(await liberar(vizinha)).toBe("liberado");
    expect(await liberar(vizinha)).toBe("liberado");
    expect(await liberar(randomUUID())).toBe("sem_conta");
  });
});

describe("a virada é inteira ou não acontece", () => {
  it("inteira: as sessões de sempre acabam, a senha antiga morre, a do Hub lê, e a reserva só abre com a nova", async () => {
    const antes = deu(await entra(ana, ANTIGA));
    expect(await le(antes)).toEqual(["registro de ana_teste"]); // controle
    const doHub = await vira(ana, P);
    expect(await situacao(ana)).toBe("virou");
    expect(await le(antes)).toEqual([]); // o token que já existia
    expect(typeof (await renova(antes))).toBe("string");
    expect(await um("select count(*)::int from auth.sessions where user_id = $1", [ana])).toBe(1);
    expect(await le(doHub)).toEqual(["registro de ana_teste"]);
    expect(await le(deu(await renova(doHub)))).toEqual(["registro de ana_teste"]);
    expect(await senhaDe(ana)).toBe(NOVA);
    expect(await entra(ana, NOVA)).toBe("Entre pelo Hub.");
    await reserva(true);
    expect(await entra(ana, ANTIGA)).toBe("senha errada");
    expect(await le(deu(await entra(ana, NOVA)))).toEqual(["registro de ana_teste"]);
    expect(await um("select count(*)::int from hub_virada")).toBe(0); // a senha embaralhada não fica guardada
  });

  /** Para em cada ponto e devolve o que o caminho já tinha feito. */
  const paradas: Record<string, () => Promise<Sessao | null>> = {
    "só liberada": async () => null,
    "o Hub ligou a identidade, e ela fechou o navegador": async () => {
      await db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [ana, P]);
      return null;
    },
    "saiu token do Hub, e o servidor caiu antes de conferir": async () => deu(await pedeEntradaPeloHub(ana, P)),
    "conferida, sem a senha nova": async () => {
      const s = deu(await pedeEntradaPeloHub(ana, P));
      await gravar(ana, P, true, "entrada");
      expect(await concluir(ana, P, s.id)).toBe("espera_senha");
      return s;
    },
    "senha nova confirmada, sem a entrada": async () => {
      expect(await confirmarSenha(ana, P)).toBe("confirmada");
      expect(await concluir(ana, P, randomUUID())).toBe("sem_entrada");
      return null;
    },
    "tudo pronto, e ninguém concluiu": async () => {
      const s = deu(await pedeEntradaPeloHub(ana, P));
      await gravar(ana, P, true, "entrada");
      await confirmarSenha(ana, P);
      return s;
    },
    "a senha nova venceu (15 minutos)": async () => {
      const s = deu(await pedeEntradaPeloHub(ana, P));
      await gravar(ana, P, true, "entrada");
      await confirmarSenha(ana, P);
      await db.exec("update hub_virada set confirmada_em = now() - interval '16 minutes'");
      expect(await concluir(ana, P, s.id)).toBe("espera_senha");
      return s;
    },
  };
  for (const [nome, parar] of Object.entries(paradas)) {
    it(`parou em "${nome}": o login de sempre e a senha antiga seguem inteiros, a sessão do Hub não lê, e dá para recomeçar`, async () => {
      await gravar(ana, P, true);
      await liberar(ana);
      const aberta = deu(await entra(ana, ANTIGA));
      const doHub = await parar();
      expect(await situacao(ana)).toBe("liberado");
      expect(await senhaDe(ana)).toBe(ANTIGA);
      expect(await le(aberta)).toEqual(["registro de ana_teste"]);
      expect(typeof (await renova(aberta))).toBe("object");
      await loginDeSempreInteiro(ana, "ana_teste");
      if (doHub) {
        expect(await le(doHub)).toEqual([]);
        expect(typeof (await renova(doHub))).toBe("string");
      }
      expect(await le(await vira(ana, P))).toEqual(["registro de ana_teste"]);
    });
  }
  // Uma falha no meio da própria função: cada gravação dela, uma de cada vez.
  const falhas: Record<string, string> = {
    "ao mudar a situação": "before update on public.hub_convivencia",
    "ao pôr a senha": "before update of encrypted_password on auth.users",
    "ao marcar no Auth": "before update of raw_app_meta_data on auth.users",
    "ao tirar a pendência e a senha guardada": "before delete on public.hub_virada",
    "ao travar a credencial": "before insert on public.hub_credencial",
  };
  for (const [nome, onde] of Object.entries(falhas)) {
    it(`erro dentro da função, ${nome}: nada fica pela metade`, async () => {
      await gravar(ana, P, true);
      await liberar(ana);
      const aberta = deu(await entra(ana, ANTIGA));
      const s = deu(await pedeEntradaPeloHub(ana, P));
      await gravar(ana, P, true, "entrada");
      await confirmarSenha(ana, P);
      await db.exec(`create or replace function public.quebra() returns trigger language plpgsql as $$ begin raise exception 'quebrou'; end $$; create trigger quebra ${onde} for each row execute function public.quebra()`);
      try {
        await expect(concluir(ana, P, s.id)).rejects.toThrow(/quebrou/);
      } finally {
        await db.exec(`drop trigger quebra on ${onde.split(" on ")[1]}`);
      }
      expect(await situacao(ana)).toBe("liberado");
      expect(await senhaDe(ana)).toBe(ANTIGA);
      expect(await le(aberta)).toEqual(["registro de ana_teste"]);
      expect(await le(s)).toEqual([]);
      expect(await concluir(ana, P, s.id)).toBe("virou"); // e basta repetir
    });
  }
  it("não conclui com a sessão de outra entrada, com outra pessoa, com o Hub dizendo inativa, nem sem as proteções", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    const s = deu(await pedeEntradaPeloHub(ana, P));
    await gravar(ana, P, true, "entrada");
    expect(await confirmarSenha(ana, X)).toBe("outra_pessoa");
    expect(await confirmarSenha(ana, P, ANTIGA)).toBe("senha_antiga");
    await expect(confirmarSenha(ana, P, "em claro")).rejects.toThrow(/bcrypt/);
    await confirmarSenha(ana, P);
    expect(await concluir(ana, X, s.id)).toBe("sem_entrada");
    const daVizinha = deu(await entra(vizinha, ANTIGA));
    expect(await concluir(ana, P, daVizinha.id)).toBe("sem_entrada");
    await db.exec("update hub_estado set conferido_em = now() - interval '5 minutes'");
    expect(await concluir(ana, P, s.id)).toBe("sem_entrada");
    await db.exec("update hub_estado set conferido_em = now(), ativo = false, origem = 'aviso'");
    expect(await concluir(ana, P, s.id)).toBe("sem_entrada");
    await db.exec("update hub_estado set ativo = true");
    await db.exec("update hub_protecao set valendo_desde = now()");
    expect(await concluir(ana, P, s.id)).toBe("sem_protecao");
    await db.exec("update hub_protecao set valendo_desde = '-infinity'");
    await retirar(ana);
    expect(await concluir(ana, P, s.id)).toBe("bloqueada");
  });
  it("o que o login de sempre deixou preparado não passa pela virada: troca de e-mail pedida antes, código e link guardados", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    await db.query("update auth.users set email_change = 'ladrao@exemplo.test' where id = $1", [ana]);
    await db.query("insert into auth.one_time_tokens (user_id, token_hash) values ($1,'t')", [ana]);
    await db.query("insert into auth.flow_state (user_id, auth_code) values ($1,'c')", [ana]);
    await vira(ana, P);
    expect(await um("select (select count(*) from auth.one_time_tokens) + (select count(*) from auth.flow_state)")).toBe(0);
    await db.exec("update hub_credencial set ate = now() - interval '1 second'"); // passados os 2 minutos
    // o Auth, ao confirmar, copia o pedido para o e-mail; o pedido foi apagado
    await expect(db.query("update auth.users set email = coalesce(email_change, '') where id = $1", [ana])).rejects.toThrow(/não permitida/);
    await expect(db.query("update auth.users set email = 'ladrao@exemplo.test', encrypted_password = $2 where id = $1", [vizinha, NOVA])).resolves.toBeDefined(); // controle: quem não virou troca
  });
  it("logo depois da virada, uma troca de senha que já estava em curso não passa por cima da nova", async () => {
    await vira(ana, P);
    await expect(db.query("update auth.users set encrypted_password = $2 where id = $1", [ana, embaralhada("L")])).rejects.toThrow(new RegExp(MSG_CREDENCIAL));
    await db.exec("update hub_credencial set ate = now() - interval '1 second'");
    // Passada a trava, a troca direta segue recusada, até para a dona, por outro motivo: ela é feita no Hub.
    await expect(db.query("update auth.users set encrypted_password = $2 where id = $1", [ana, embaralhada("D")])).rejects.toThrow(new RegExp(MSG_SENHA_NO_HUB));
    await db.query("update auth.users set email_change = 'outro@exemplo.test' where id = $1", [ana]); // controle: só a senha
    expect(await senhaDe(ana)).toBe(NOVA);
  });
  const registrar = (user: string) => um<boolean>("select public.registrar_conta_do_hub($1)", [user]);
  const comMarca = async (senha: string) => {
    const id = await novoUsuario(db, `${randomUUID()}@contas.interno.test`);
    await db.query(`update auth.users set encrypted_password = $2, raw_app_meta_data = '{"provider":"email","hub_criou":true}' where id = $1`, [id, senha]);
    return id;
  };
  it("conta que o sistema criou a pedido do Hub, com a senha que o Auth sorteia, nasce virada; a marca vale uma vez", async () => {
    const nova = await comMarca(embaralhada("S"));
    expect(await registrar(nova)).toBe(true);
    expect(await situacao(nova)).toBe("virou");
    expect(await emitir(nova, "magiclink")).toBe("Entre pelo Hub.");
    expect(await um("select raw_app_meta_data from auth.users where id = $1", [nova])).toEqual({ provider: "email", hub_virou: true });
    expect(await registrar(nova)).toBe(false);
  });
  it("conta que já era de alguém não passa por nova: sem a marca, ou já usada, ou com sessão, ou já no grupo", async () => {
    expect(await registrar(ana)).toBe(false);
    expect(await registrar(await novoUsuario(db, "vazia@exemplo.test"))).toBe(false); // senha vazia não é prova de nada
    const usada = await comMarca(embaralhada("S"));
    await db.query("update auth.users set last_sign_in_at = now() where id = $1", [usada]);
    expect(await registrar(usada)).toBe(false);
    const comSessao = await comMarca(embaralhada("S"));
    await db.query("insert into auth.sessions (user_id) values ($1)", [comSessao]);
    expect(await registrar(comSessao)).toBe(false);
    const noGrupo = await comMarca(embaralhada("S"));
    await db.query("insert into hub_convivencia (user_id, estado) values ($1,'liberado')", [noGrupo]);
    expect(await registrar(noGrupo)).toBe(false);
    for (const u of [ana, usada, comSessao]) expect(await situacao(u)).toBe("nao_liberado");
  });
});

describe("entrada social própria do sistema e o Hub nunca ficam na mesma conta", () => {
  it("quem sabia a senha antiga ligou o próprio Google; o dono tenta virar; pelo Google ninguém recebe a marca do Hub", async () => {
    await social(ana);
    await insisteEmVirar(ana, P);
    const s = await emitir(ana, "oauth"); // o invasor, pelo Google
    if (typeof s !== "string") expect(s.claims.hub_sub).toBeUndefined();
    expect(await situacao(ana)).not.toBe("virou");
  });
  it("quem entra pelo Google e tenta a virada no meio do caminho não perde a sessão de sempre", async () => {
    await social(ana);
    const pelaSocial = deu(await emitir(ana, "oauth"));
    await gravar(ana, P, true);
    await liberar(ana);
    await pedeLigarHub(ana, P);
    expect(await le(pelaSocial)).toEqual(["registro de ana_teste"]);
    expect(typeof (await renova(pelaSocial))).toBe("object");
    expect(await le(deu(await emitir(ana, "oauth")))).toEqual(["registro de ana_teste"]);
  });
  it("ligada entre a liberação e a virada: o Hub é recusado na conta, o Google segue, e a lista do grupo diz por quê", async () => {
    await gravar(ana, P, true);
    expect(await liberar(ana)).toBe("liberado");
    expect(await social(ana)).toBeNull();
    expect(await pedeLigarHub(ana, P)).toContain("outra entrada social");
    expect(await confirmarSenha(ana, P)).toBe("entrada_social");
    expect(await concluir(ana, P, randomUUID())).toBe("entrada_social");
    expect(await le(deu(await emitir(ana, "oauth")))).toEqual(["registro de ana_teste"]);
    expect((await db.query("select estado, impedimento from pessoas_no_grupo()")).rows).toEqual([{ estado: "liberado", impedimento: "entrada_social" }]);
  });
  it("ligada depois de o Hub já estar na conta: recusada; e se entrou com os gatilhos caídos, a virada não conclui", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    const s = deu(await pedeEntradaPeloHub(ana, P));
    expect(await social(ana)).toContain("outra entrada social");
    await gravar(ana, P, true, "entrada");
    await confirmarSenha(ana, P);
    await forcar(ana);
    expect(await concluir(ana, P, s.id)).toBe("entrada_social");
    expect(await senhaDe(ana)).toBe(ANTIGA);
  });
  it("ligada depois da virada: recusada; e se entrou com os gatilhos caídos, ela não abre sessão, nem com a reserva ligada", async () => {
    const dona = await vira(ana, P);
    expect(await social(ana)).toContain("outra entrada social");
    await forcar(ana);
    expect(await emitir(ana, "oauth")).toContain("outra entrada social");
    await reserva(true);
    expect(await emitir(ana, "oauth")).toContain("outra entrada social");
    await reserva(false);
    expect(await le(dona)).toEqual(["registro de ana_teste"]); // a dona, que já estava dentro, segue
  });
  it("o Auth atualizar uma identidade social que já existia não é ligar: passa; e-mail e telefone também não contam", async () => {
    await social(ana);
    await db.query("update auth.identities set identity_data = '{\"x\":1}', updated_at = now() where user_id = $1", [ana]);
    await ligar(vizinha, "email", vizinha);
    expect(await liberar(vizinha)).toBe("liberado");
    await vira(vizinha, Q);
  });
  /** Põe a identidade social sem os gatilhos, e deixa as proteções como de pé. */
  async function forcar(user: string) {
    await db.exec("alter table auth.identities disable trigger user");
    try {
      expect(await social(user)).toBeNull();
    } finally {
      await db.exec("alter table auth.identities enable trigger user; update hub_protecao set assinatura = assinatura_das_protecoes(), valendo_desde = '-infinity'");
    }
  }
});

describe("retirado depois de virar", () => {
  it("pelo Hub: fora de tudo, com o bloqueio na conta do Auth; devolver no Hub desfaz", async () => {
    const s = await vira(ana, P);
    await gravar(ana, P, false, "aviso", 11);
    expect(await banida(ana)).toBe(true);
    expect(await le(s)).toEqual([]);
    expect(typeof (await renova(s))).toBe("string");
    await foraDeTudo(ana, [ANTIGA, NOVA], P);
    expect(await um<string[]>("select array_agg(p) from public.pessoas_a_conferir() p")).toEqual([P]); // o vigia pergunta por ela
    await gravar(ana, P, true, "consulta", 12);
    expect(await banida(ana)).toBe(false);
    expect(await le(deu(await pedeEntradaPeloHub(ana, P)))).toEqual(["registro de ana_teste"]);
  });
  it("pelo time: aviso do Hub não desfaz; liberar faz voltar a seguir o Hub", async () => {
    await vira(ana, P);
    await retirar(ana);
    expect(await gravar(ana, P, true, "aviso", 11)).toBe("retirada_local");
    expect(await banida(ana)).toBe(true);
    await foraDeTudo(ana, [ANTIGA, NOVA], P);
    expect((await devolver(ana)).liberado).toBe(true);
    expect(await banida(ana)).toBe(true); // ainda falta o Hub confirmar
    await gravar(ana, P, true, "consulta", 11);
    expect(await banida(ana)).toBe(false);
    expect(await le(deu(await pedeEntradaPeloHub(ana, P)))).toEqual(["registro de ana_teste"]);
  });
});

describe("quem não virou, retirado pelo time no próprio sistema", () => {
  it("fica fora de tudo; devolver traz o login de sempre de volta", async () => {
    const s = deu(await entra(ana, ANTIGA));
    await retirar(ana);
    expect(await le(s)).toEqual([]);
    expect(await banida(ana)).toBe(true);
    await foraDeTudo(ana, [ANTIGA], P);
    expect((await devolver(ana)).liberado).toBe(true);
    expect(await banida(ana)).toBe(false);
    await loginDeSempreInteiro(ana, "ana_teste");
  });
});

// --------------------------------------------------------------------------------------- sem depender do Hub

describe("uma peça do Hub que falha não impede quem não virou, e não abre nada para quem virou", SOBE_UM_BANCO, () => {
  const quebrar: Record<string, string> = {
    "a tabela da convivência sumiu": "drop table hub_convivencia cascade",
    "a tabela do estado sumiu": "drop table hub_estado cascade",
    "o registro das sessões sumiu": "drop table hub_sessao cascade",
    "a função da situação sumiu": "drop function situacao_da_conta(uuid)",
    "a função da situação dá erro": "create or replace function situacao_da_conta(p_user uuid) returns text language plpgsql stable as $$ begin raise exception 'quebrada'; end $$",
    "a função que recusa sumiu": "drop function nega(text) cascade",
    "o gancho de quem virou sumiu": "drop function gancho_de_quem_virou(jsonb)",
    "os gatilhos do Auth caíram": SQL_DESLIGA_GATILHOS,
  };
  for (const [nome, sql] of Object.entries(quebrar)) {
    it(nome, async () => {
      const guardado = db;
      db = await bancoComConvivencia();
      try {
        const fora = await conta("fora_teste");
        const meio = await conta("meio_teste");
        const virada = await conta("virada_teste");
        const retirada = await conta("retirada_teste");
        await gravar(meio, Q, true);
        await liberar(meio);
        await vira(virada, P);
        await retirar(retirada);
        await db.exec(sql);
        for (const [u, nick] of [[fora, "fora_teste"], [meio, "meio_teste"]] as const) {
          const s = deu(await entra(u, ANTIGA));
          expect(await le(s), nick).toEqual([`registro de ${nick}`]);
          expect(await le(deu(await renova(s))), nick).toEqual([`registro de ${nick}`]);
          await db.query("update auth.users set encrypted_password = $2 where id = $1", [u, NOVA]);
          expect(await social(u, `g-${nick}`), nick).toBeNull(); // e liga a entrada social, como hoje
          expect(await le(deu(await emitir(u, "oauth"))), nick).toEqual([`registro de ${nick}`]);
        }
        // Ninguém que já não entrava passa a entrar. Um erro do gancho é recusa: o Auth não emite.
        for (const u of [virada, retirada]) {
          await db.query("alter table auth.users disable trigger user");
          await db.query("update auth.users set encrypted_password = $2 where id = $1", [u, NOVA]);
          await db.query("alter table auth.users enable trigger user");
          for (const m of ["password", "magiclink", "recovery"]) {
            const r = await emitir(u, m).catch((e: Error) => e.message);
            expect(typeof r, `${nome} / ${m}`).toBe("string");
          }
          const forjado = { id: "x", user: u, claims: { sub: u, role: "authenticated", session_id: randomUUID(), amr: [{ method: "password", timestamp: 1 }] } };
          expect(await le(forjado).catch(() => []), nome).toEqual([]);
        }
      } finally {
        db = guardado;
      }
    });
  }
});

// --------------------------------------------------------------------------------------- volta atrás · uma pessoa

describe("tirar uma pessoa do grupo", () => {
  it("está ativa: a sessão para, a ligação sai, os códigos morrem, e volta ao login de sempre com a senha nova", async () => {
    const s = await vira(ana, P);
    const antigaDeAntes = { ...s, claims: { ...s.claims, hub_sub: undefined, session_id: randomUUID(), amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) - 50 }] } };
    await db.query("insert into auth.flow_state (user_id, auth_code) values ($1,'guardado')", [ana]);
    expect(await tirar(ana, "ativa")).toBe("login_de_sempre");
    expect(await le(s)).toEqual([]);
    expect(typeof (await renova(s))).toBe("string");
    expect(await le(antigaDeAntes)).toEqual([]); // nem um token do login antigo de antes da virada, ainda na validade
    expect(await identidades(ana)).toBe(0);
    expect(await um("select count(*)::int from auth.flow_state where user_id = $1", [ana])).toBe(0);
    expect(await emitir(ana, "oauth")).toContain(MSG_S2_NAO_LIBERADA); // um código que tivesse escapado
    expect(await pedeEntradaPeloHub(ana, P)).toContain(MSG_GATILHO_IDENTIDADE); // e o Hub não se liga de novo sozinho
    expect(await gravar(ana, P, true, "aviso", 12)).toBe("gravado"); // nem depois de outro aviso
    expect(await pedeEntradaPeloHub(ana, P)).toContain(MSG_GATILHO_IDENTIDADE);
    idade = 0;
    expect(await entra(ana, ANTIGA)).toBe("senha errada");
    await loginDeSempreInteiro(ana, "ana_teste", NOVA);
    expect(await banida(ana)).toBe(false);
    expect(await tirar(ana, "ativa")).toBe("nao_estava");
  });
  it("se o banco não puder apagar as sessões no Auth, a do Hub continua sem ler e sem renovar depois da saída", async () => {
    const s = await vira(ana, P);
    await db.exec("create function nao_apaga() returns trigger language plpgsql as $$ begin raise exception 'sem permissão'; end $$; create trigger nao_apaga before delete on auth.sessions for each row execute function nao_apaga()");
    try {
      expect(await tirar(ana, "ativa")).toBe("login_de_sempre");
      expect(await renova(s)).toContain("Sessão encerrada");
      expect(await le(s)).toEqual([]);
      // E o desligamento a enxerga: sem o gancho, ela voltaria a renovar.
      await db.exec("update hub_convivencia set saiu_em = now() + interval '1 second'");
      expect((await desligamento()).join()).toContain("1 sessão(ões)");
      await gravar(vizinha, Q, true);
      await liberar(vizinha);
      deu(await pedeEntradaPeloHub(vizinha, Q));
      await tirar(vizinha, "ativa"); // saiu sem virar: a do Hub também sobrou
      expect((await desligamento()).join()).toContain("2 sessão(ões)");
    } finally {
      await db.exec("drop trigger nao_apaga on auth.sessions; drop function nao_apaga()");
    }
    expect((await desligamento()).join()).not.toContain("sessão(ões)"); // podendo, a conferência as apaga
  });
  it("conta que passou de uma pessoa a outra: ao sair, a senha da anterior não abre nada", async () => {
    for (const caminho of ["troca direta", "a anterior ganhou outra conta antes"]) {
      const u = await conta(`troca_${caminho.length}`);
      const [de, para] = [randomUUID(), randomUUID()];
      await vira(u, de);
      if (caminho !== "troca direta") await gravar(await conta("destino_teste"), de, true, "aviso", 20); // some o estado da conta antiga
      expect(await gravar(u, para, true, "aviso", 30), caminho).toBe("gravado");
      await db.exec("update hub_quarentena set ate = now() - interval '1 second'");
      deu(await pedeEntradaPeloHub(u, para));
      await gravar(u, para, true, "entrada", 30);
      expect(await tirar(u, "ativa"), caminho).toBe("espera_senha");
      idade = 0;
      expect(typeof (await entra(u, NOVA)), caminho).toBe("string"); // NOVA é a senha da anterior
      expect(await devolver(u)).toEqual({ liberado: false, falta: "senha" });
      await um("select public.trocar_senha_pelo_time($1,$2)", [u, embaralhada("Q")]);
      deu(await entra(u, embaralhada("Q")));
      idade = 100;
    }
  });
  it("saiu esperando uma senha e DEPOIS foi retirada (pelo time, pelo Hub, ou a ligação foi apagada lá): definir a senha não a devolve", async () => {
    for (const quem of ["time", "Hub", "ligação apagada"]) {
      for (const jaTentouDevolver of [false, true]) {
        const nome = `${quem}, ${jaTentouDevolver ? "depois de um devolver que pediu a senha" : "logo depois da saída"}`;
        const sub = randomUUID();
        const u = await contaCriadaPeloHub(sub);
        expect(await tirar(u, "ativa")).toBe("espera_senha");
        if (jaTentouDevolver) expect(await devolver(u)).toEqual({ liberado: false, falta: "senha" });
        if (quem === "time") await retirar(u);
        if (quem === "Hub") expect(await gravar(u, sub, false, "aviso", 6)).toBe("retirada_local");
        if (quem === "ligação apagada") await um("select public.limpar_hub_sub($1)", [sub]);
        await um("select public.trocar_senha_pelo_time($1,$2)", [u, NOVA]);
        expect(await banida(u), nome).toBe(true);
        expect(typeof (await entra(u, NOVA)), nome).toBe("string");
        expect(await devolver(u), nome).toEqual({ liberado: false, falta: "senha" }); // liberar de novo...
        await um("select public.trocar_senha_pelo_time($1,$2)", [u, NOVA]); // ...e só então a senha
        expect(await banida(u), nome).toBe(false);
      }
    }
  });
  it("saiu esperando uma senha e o Hub só repete que está ativa: a senha basta, como antes", async () => {
    const sub = randomUUID();
    const u = await contaCriadaPeloHub(sub);
    await tirar(u, "ativa");
    await gravar(u, sub, true, "aviso", 6);
    await um("select public.trocar_senha_pelo_time($1,$2)", [u, NOVA]);
    expect(await banida(u)).toBe(false);
  });
  it("saiu antes de virar: volta ao login de sempre com a senha antiga, e a sessão aberta nem percebe", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    const aberta = deu(await entra(ana, ANTIGA));
    const doHub = deu(await pedeEntradaPeloHub(ana, P));
    await gravar(ana, P, true, "entrada");
    await confirmarSenha(ana, P);
    expect(await tirar(ana, "sem_resposta")).toBe("login_de_sempre"); // fora do controle do Hub: a resposta dele não pesa
    expect(await identidades(ana)).toBe(0);
    expect(await le(doHub)).toEqual([]);
    expect(await le(aberta)).toEqual(["registro de ana_teste"]);
    await loginDeSempreInteiro(ana, "ana_teste");
    expect(await um("select count(*)::int from hub_virada")).toBe(0);
  });
  it("foi retirada (pelo Hub, pelo time, ou o Hub diz agora): continua bloqueada; só o time devolve, ao login de sempre", async () => {
    for (const como_ of ["hub", "time", "agora"] as const) {
      const u = await conta(`ret_${como_}`);
      const sub = randomUUID();
      await vira(u, sub);
      if (como_ === "hub") await gravar(u, sub, false, "aviso", 11);
      if (como_ === "time") await retirar(u);
      expect(await tirar(u, como_ === "agora" ? "retirada" : "ativa"), como_).toBe("bloqueada");
      expect(await banida(u), como_).toBe(true);
      expect(await gravar(u, sub, true, "aviso", 12), como_).toBe("retirada_local"); // o Hub já não a devolve aqui
      await foraDeTudo(u, [ANTIGA, NOVA], sub);
      expect(await identidades(u)).toBe(0);
      idade = 0;
      expect((await devolver(u)).liberado, como_).toBe(true);
      expect(await banida(u), como_).toBe(false);
      await loginDeSempreInteiro(u, `ret_${como_}`, NOVA);
      idade = 100;
    }
  });
  it("conta criada pelo Hub: bloqueada até o time definir uma senha; liberar sozinho não basta", async () => {
    const nova = await contaCriadaPeloHub(X);
    deu(await pedeEntradaPeloHub(nova, X));
    expect(await tirar(nova, "ativa")).toBe("espera_senha");
    expect(await banida(nova)).toBe(true);
    expect(await devolver(nova)).toEqual({ liberado: false, falta: "senha" });
    expect(await liberar(nova)).toBe("bloqueada");
    expect(await banida(nova)).toBe(true);
    idade = 0;
    expect(await um("select public.trocar_senha_pelo_time($1,$2)", [nova, NOVA])).toBe(true);
    expect(await banida(nova)).toBe(false);
    expect(await le(deu(await entra(nova, NOVA)))).toEqual(["registro de nova"]);
  });
  it("conta criada pelo Hub E retirada: pôr uma senha não a devolve; é preciso liberar e só depois a senha", async () => {
    const nova = await contaCriadaPeloHub(X, false);
    expect(await tirar(nova, "retirada")).toBe("bloqueada");
    await um("select public.trocar_senha_pelo_time($1,$2)", [nova, NOVA]);
    expect(await banida(nova)).toBe(true);
    expect(await devolver(nova)).toEqual({ liberado: false, falta: "senha" });
    await um("select public.trocar_senha_pelo_time($1,$2)", [nova, NOVA]);
    expect(await banida(nova)).toBe(false);
  });
  it("o Hub não responde (e é isso que vale se ninguém disser nada): bloqueada até o time conferir", async () => {
    await vira(ana, P);
    expect(await tirar(ana)).toBe("espera_conferencia");
    expect(await banida(ana)).toBe(true);
    await foraDeTudo(ana, [ANTIGA, NOVA], P);
    idade = 0;
    expect((await devolver(ana)).liberado).toBe(true);
    await loginDeSempreInteiro(ana, "ana_teste", NOVA);
  });
  it("quem saiu pode ser liberada e virar de novo", async () => {
    await vira(ana, P);
    await tirar(ana, "ativa");
    idade = 0;
    await db.exec("update hub_quarentena set ate = now() - interval '1 second'"); // os 90 s da saída da identidade
    expect(await le(await vira(ana, P, embaralhada("M")))).toEqual(["registro de ana_teste"]);
  });
});

describe("a senha que vem do Hub", () => {
  const receber = (sub: string, hash: string, versao: number) => um<string>("select public.receber_senha_do_hub($1,$2,$3)", [sub, hash, versao]);
  const anunciar = (user: string, sub: string, versao: number | null, sessao: string | null = null) => um<boolean>("select public.senha_anunciada($1,$2,$3,$4)", [user, sub, versao, sessao]);
  const definir = (user: string, hash: string) => um<string>("select public.definir_senha($1,$2)", [user, hash]);
  const OUTRA = embaralhada("O");
  const semTravas = () => db.exec("update hub_quarentena set ate = now() - interval '1 second'; update hub_credencial set ate = now() - interval '1 second'");
  /** Vira pelo caminho da senha numerada, como o servidor faz. */
  async function viraCom(user: string, sub: string, hash: string, versao: number) {
    await gravar(user, sub, true);
    await liberar(user);
    const s = deu(await pedeEntradaPeloHub(user, sub));
    await gravar(user, sub, true, "entrada");
    expect(await receber(sub, hash, versao)).toBe("confirmada");
    expect(await um("select public.concluir_virada($1,$2,$3,$4)", [user, sub, s.id, versao])).toBe("virou");
    return s;
  }

  it("antes da virada só guarda; repetir renova o prazo, a mais velha não passa por cima da mais nova, e virar com a que o Hub já trocou não vale", async () => {
    expect(await receber(P, NOVA, 100)).toBe("sem_conta");
    await gravar(ana, P, true);
    expect(await receber(P, NOVA, 100)).toBe("nao_liberado");
    await liberar(ana);
    const s = deu(await pedeEntradaPeloHub(ana, P));
    await gravar(ana, P, true, "entrada");
    expect(await receber(P, NOVA, 100)).toBe("confirmada");
    expect(await receber(P, OUTRA, 200)).toBe("confirmada");
    expect(await receber(P, NOVA, 100)).toBe("antiga");
    await db.exec("update hub_virada set confirmada_em = now() - interval '16 minutes'");
    expect(await receber(P, OUTRA, 200)).toBe("confirmada");
    expect(await senhaDe(ana)).toBe(ANTIGA);
    expect(await um("select public.concluir_virada($1,$2,$3,$4)", [ana, P, s.id, 300])).toBe("espera_senha"); // o Hub já está na 300
    expect(await senhaDe(ana)).toBe(ANTIGA);
    expect(await um("select public.concluir_virada($1,$2,$3,$4)", [ana, P, s.id, 200])).toBe("virou");
    expect(await senhaDe(ana)).toBe(OUTRA);
  });
  it("a senha guardada para a virada some do banco quando os 15 minutos vencem, e não antes; o login de sempre não sente", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    await gravar(vizinha, Q, true);
    await liberar(vizinha);
    await receber(P, NOVA, 100);
    await receber(Q, NOVA, 100);
    const guardadas = () => um<number>("select count(*)::int from hub_virada");
    await db.query("update hub_virada set confirmada_em = now() - interval '14 minutes' where user_id = $1", [ana]);
    await um("select public.vigia_limpeza()");
    expect(await guardadas()).toBe(2);
    await db.query("update hub_virada set confirmada_em = now() - interval '15 minutes' where user_id = $1", [ana]);
    await um("select public.vigia_limpeza()"); // a segunda na mesma hora: a de sessões não roda, esta sim
    expect((await db.query<{ u: string }>("select user_id u from hub_virada")).rows).toEqual([{ u: vizinha }]);
    // Vigia parado: quem tenta virar com a vencida também a apaga.
    const s = deu(await pedeEntradaPeloHub(vizinha, Q));
    await gravar(vizinha, Q, true, "entrada");
    await db.exec("update hub_virada set confirmada_em = now() - interval '16 minutes'");
    expect(await um("select public.concluir_virada($1,$2,$3,$4)", [vizinha, Q, s.id, 100])).toBe("espera_senha");
    expect(await guardadas()).toBe(0);
    await loginDeSempreInteiro(ana, "ana_teste");
    expect(await receber(P, NOVA, 100)).toBe("confirmada"); // chega de novo: recomeça
  });
  it("a senha de sempre, para comparar com a nova: só de quem não virou", async () => {
    const deSempre = () => um<string | null>("select public.senha_de_sempre($1)", [P]);
    expect(await deSempre()).toBeNull();
    await gravar(ana, P, true);
    expect(await deSempre()).toBe(ANTIGA);
    await viraCom(ana, P, NOVA, 100);
    expect(await deSempre()).toBeNull();
    expect((await como(db, "authenticated", { sub: ana }, `select public.senha_de_sempre('${P}')`)).erro).toMatch(/permission denied/);
  });
  it("depois da virada vale na hora: as sessões acabam uma vez só, a repetida e a atrasada não mudam nada, e a reserva só abre com a nova", async () => {
    const s = await viraCom(ana, P, NOVA, 100);
    expect(await receber(P, OUTRA, 200)).toBe("valendo");
    expect(await le(s)).toEqual([]);
    expect(await um("select count(*)::int from auth.sessions where user_id = $1", [ana])).toBe(0);
    const depois = deu(await pedeEntradaPeloHub(ana, P));
    expect(await receber(P, OUTRA, 200)).toBe("valendo"); // o sistema respondeu duas vezes, ou o aviso se repetiu
    expect(await receber(P, NOVA, 100)).toBe("antiga"); // fora de ordem
    expect(await le(depois)).toEqual(["registro de ana_teste"]);
    expect(await senhaDe(ana)).toBe(OUTRA);
    await reserva(true);
    expect(await entra(ana, NOVA)).toBe("senha errada");
    expect(await le(deu(await entra(ana, OUTRA)))).toEqual(["registro de ana_teste"]);
  });
  it("o Hub anunciou uma mais nova que ainda não chegou: a antiga não abre a reserva, a sessão dela cai, e a chegada não derruba quem entrou no meio", async () => {
    await viraCom(ana, P, NOVA, 100);
    await reserva(true);
    const naReserva = deu(await entra(ana, NOVA)); // controle: antes do anúncio abre
    expect(await le(naReserva)).toEqual(["registro de ana_teste"]);
    expect(await anunciar(ana, P, 100)).toBe(true);
    expect(await le(naReserva)).toEqual(["registro de ana_teste"]);
    expect(await anunciar(ana, P, 200)).toBe(false);
    expect(await le(naReserva)).toEqual([]);
    expect(await entra(ana, NOVA)).toContain(MSG_S2_SENHA_VENCIDA);
    expect(await emitir(ana, "magiclink")).toContain(MSG_S2_SENHA_VENCIDA);
    expect((await db.query("select senha_em_dia from pessoas_no_grupo()")).rows).toEqual([{ senha_em_dia: false }]);
    expect(await um<string[]>("select array_agg(p) from public.pessoas_a_conferir() p")).toEqual([P]); // o vigia pede de novo
    const peloHub = deu(await pedeEntradaPeloHub(ana, P));
    expect(await anunciar(ana, P, 200)).toBe(false);
    expect(await receber(P, NOVA, 100)).toBe("antiga"); // um envio atrasado da velha não a revalida
    expect(await receber(P, OUTRA, 200)).toBe("valendo");
    expect(await le(peloHub)).toEqual(["registro de ana_teste"]);
    deu(await entra(ana, OUTRA));
    expect(await um("select count(*)::int from public.pessoas_a_conferir()")).toBe(0);
  });
  it("o anúncio poupa a sessão que acabou de nascer pelo Hub, e só ela", async () => {
    const velha = await viraCom(ana, P, NOVA, 100);
    const nova = deu(await pedeEntradaPeloHub(ana, P));
    expect(await anunciar(ana, P, 200, nova.id)).toBe(false);
    expect(await le(nova)).toEqual(["registro de ana_teste"]);
    expect(await le(velha)).toEqual([]);
  });
  it("quem não virou não sente nada: anúncio e senha não mexem na conta, nem na sessão", async () => {
    const s = deu(await entra(ana, ANTIGA));
    await gravar(ana, P, true);
    expect(await anunciar(ana, P, 200)).toBe(true);
    await liberar(ana);
    expect(await anunciar(ana, P, 300)).toBe(true);
    await receber(P, NOVA, 300);
    expect(await le(s)).toEqual(["registro de ana_teste"]);
    await loginDeSempreInteiro(ana, "ana_teste");
  });
  it("conta criada pelo Hub: sem senha não abre a reserva; quando a senha chega, abre, sem derrubar quem está dentro; e ao sair tem login", async () => {
    const nova = await contaCriadaPeloHub(X);
    const dentro = deu(await pedeEntradaPeloHub(nova, X));
    await reserva(true);
    expect(await entra(nova, embaralhada("S"))).toContain(MSG_S2_SENHA_VENCIDA);
    expect(await anunciar(nova, X, 100)).toBe(false);
    expect(await receber(X, NOVA, 100)).toBe("valendo");
    expect(await le(dentro)).toEqual(["registro de nova"]);
    expect(await le(deu(await entra(nova, NOVA)))).toEqual(["registro de nova"]);
    await reserva(false);
    expect(await tirar(nova, "ativa")).toBe("login_de_sempre");
    idade = 0;
    expect(await le(deu(await entra(nova, NOVA)))).toEqual(["registro de nova"]);
  });
  it("a conta mudou de pessoa: a senha da anterior não abre a reserva, a anterior não a troca, e a da nova abre", async () => {
    await viraCom(ana, P, NOVA, 100);
    expect(await gravar(ana, Q, true, "aviso", 20)).toBe("gravado");
    await semTravas();
    deu(await pedeEntradaPeloHub(ana, Q));
    await gravar(ana, Q, true, "entrada", 20);
    await reserva(true);
    expect(await entra(ana, NOVA)).toContain(MSG_S2_SENHA_VENCIDA);
    expect(await receber(P, OUTRA, 900)).toBe("sem_conta");
    expect(await receber(Q, OUTRA, 50)).toBe("valendo"); // o número dela pode ser menor que o da anterior
    deu(await entra(ana, OUTRA));
  });
  it("saiu do grupo com a senha vencida: não volta ao login de sempre com ela; espera uma do time", async () => {
    await viraCom(ana, P, NOVA, 100);
    await anunciar(ana, P, 200);
    expect(await tirar(ana, "ativa")).toBe("espera_senha");
    expect(await receber(P, OUTRA, 200)).toBe("bloqueada"); // fora do grupo, o Hub não manda mais na senha
    expect(await devolver(ana)).toEqual({ liberado: false, falta: "senha" });
    expect(await definir(ana, OUTRA)).toBe("definida");
    idade = 0;
    await loginDeSempreInteiro(ana, "ana_teste", OUTRA);
  });
  it("saiu do grupo e volta com a mesma senha do Hub: vira de novo", async () => {
    await viraCom(ana, P, NOVA, 100);
    expect(await tirar(ana, "ativa")).toBe("login_de_sempre");
    await semTravas();
    idade = 0;
    expect(await le(await viraCom(ana, P, NOVA, 100))).toEqual(["registro de ana_teste"]);
  });
  it("retirada no meio: a senha entra na conta, e a conta continua fora de tudo", async () => {
    await viraCom(ana, P, NOVA, 100);
    await gravar(ana, P, false, "aviso", 11);
    expect(await receber(P, OUTRA, 200)).toBe("valendo");
    expect(await banida(ana)).toBe(true);
    await foraDeTudo(ana, [ANTIGA, NOVA, OUTRA], P);
    // e a que chega entre a senha guardada e a virada: nada vira
    await gravar(vizinha, Q, true);
    await liberar(vizinha);
    const s = deu(await pedeEntradaPeloHub(vizinha, Q));
    await gravar(vizinha, Q, true, "entrada");
    expect(await receber(Q, NOVA, 100)).toBe("confirmada");
    await gravar(vizinha, Q, false, "aviso", 11);
    expect(await um("select public.concluir_virada($1,$2,$3,$4)", [vizinha, Q, s.id, 100])).toBe("sem_entrada");
    expect(await senhaDe(vizinha)).toBe(ANTIGA);
  });
  it("erro no meio de receber a senha: nada fica pela metade, e basta repetir", async () => {
    await viraCom(ana, P, NOVA, 100);
    await db.exec("create or replace function public.quebra() returns trigger language plpgsql as $$ begin raise exception 'quebrou'; end $$; create trigger quebra before update on public.hub_senha for each row execute function public.quebra()");
    try {
      await expect(receber(P, OUTRA, 200)).rejects.toThrow(/quebrou/);
    } finally {
      await db.exec("drop trigger quebra on public.hub_senha");
    }
    expect(await senhaDe(ana)).toBe(NOVA);
    expect(await receber(P, OUTRA, 200)).toBe("valendo");
  });
  it("senha posta pelo banco numa conta virada não passa por senha do Hub; pela página, o time ouve para trocar no Hub", async () => {
    await viraCom(ana, P, NOVA, 100);
    expect(await definir(ana, OUTRA)).toBe("troque_no_hub");
    expect(await senhaDe(ana)).toBe(NOVA);
    await um("select public.trocar_senha_pelo_time($1,$2)", [ana, OUTRA]);
    await reserva(true);
    expect(await entra(ana, OUTRA)).toContain(MSG_S2_SENHA_VENCIDA);
    expect(await anunciar(ana, P, 100)).toBe(false); // a próxima consulta pede a do Hub, com o mesmo número
    expect(await receber(P, NOVA, 100)).toBe("valendo");
    deu(await entra(ana, NOVA));
  });
  it("senha em claro, sem número ou em outro formato é recusada, e a mensagem não a repete", async () => {
    for (const [h, v] of [["segredo-em-claro", 1], [NOVA, 0], [NOVA, null], [null, 1]] as const) {
      const e = await receber(P, h as string, v as number).then(() => null, (x: Error) => x.message);
      expect(e).toMatch(/bcrypt/);
      expect(e).not.toContain("segredo-em-claro");
    }
  });
});

describe("a conta que passa a outra pessoa enquanto está retirada, fora do grupo", () => {
  it("liberar para a nova não reabre a senha da anterior", async () => {
    await vira(ana, P);
    await gravar(ana, P, false, "aviso", 11);
    expect(await tirar(ana, "retirada")).toBe("bloqueada");
    expect(await gravar(ana, Q, true, "aviso", 20)).toBe("retirada_local");
    expect(await devolver(ana)).toEqual({ liberado: false, falta: "senha" });
    expect(typeof (await entra(ana, NOVA))).toBe("string");
    await um("select public.trocar_senha_pelo_time($1,$2)", [ana, embaralhada("Q")]);
    idade = 0;
    deu(await entra(ana, embaralhada("Q")));
  });
  it("aviso mais velho que a ligação da dona não a marca; e a senha de quem nunca virou é a de sempre", async () => {
    await gravar(ana, P, true, "aviso", 15);
    await liberar(ana);
    const s = deu(await pedeEntradaPeloHub(ana, P));
    await gravar(ana, P, true, "entrada", 15);
    await confirmarSenha(ana, P);
    await concluir(ana, P, s.id);
    await tirar(ana, "retirada");
    await gravar(ana, Q, true, "aviso", 12);
    expect((await devolver(ana)).liberado).toBe(true);
    await gravar(vizinha, P, true, "aviso", 30);
    await retirar(vizinha);
    await gravar(vizinha, Q, true, "aviso", 40);
    expect((await devolver(vizinha)).liberado).toBe(true);
  });
});

describe("tirar a entrada social que impede a liberação", () => {
  const tirarSocial = (user: string, hash: string | null = null) => um<{ resultado: string; tiradas?: string[] }>("select public.tirar_entrada_social($1,$2)", [user, hash]);
  it("sai a ligação, acabam as sessões e os códigos dela, a senha continua, e a conta pode ser liberada", async () => {
    await social(ana);
    await ligar(ana, "email", ana);
    const peloGoogle = deu(await emitir(ana, "oauth"));
    await db.query("insert into auth.flow_state (user_id, auth_code) values ($1,'guardado')", [ana]);
    expect(await tirarSocial(ana)).toEqual({ resultado: "tirada", tiradas: ["google"] });
    expect(await le(peloGoogle)).toEqual([]);
    expect(typeof (await renova(peloGoogle))).toBe("string");
    expect(await um("select count(*)::int from auth.flow_state")).toBe(0);
    expect(await um("select count(*)::int from auth.identities where user_id = $1 and provider = 'email'", [ana])).toBe(1);
    await loginDeSempreInteiro(ana, "ana_teste");
    expect(await liberar(ana)).toBe("liberado");
    expect(await tirarSocial(ana)).toEqual({ resultado: "nao_tem" });
  });
  it("não deixa a conta sem forma de entrar: sem senha, ou sem e-mail confirmado, nada sai; com uma senha no pedido, sai", async () => {
    const soGoogle = await conta("so_google", "");
    await social(soGoogle);
    expect(await tirarSocial(soGoogle)).toEqual({ resultado: "ficaria_sem_entrada" });
    expect(await le(deu(await emitir(soGoogle, "oauth")))).toEqual(["registro de so_google"]);
    expect((await tirarSocial(soGoogle, NOVA)).resultado).toBe("tirada");
    expect(await le(deu(await entra(soGoogle, NOVA)))).toEqual(["registro de so_google"]);
    await social(ana, "g2");
    await db.query("update auth.users set email_confirmed_at = null where id = $1", [ana]);
    expect((await tirarSocial(ana, NOVA)).resultado).toBe("ficaria_sem_entrada");
    expect(await senhaDe(ana)).toBe(ANTIGA);
  });
});

describe("o time deste sistema", () => {
  const ehDoTime = async (s: Sessao) => (await como<{ r: boolean }>(db, "authenticated", s.claims, "select public.eh_do_time() r")).linhas[0]!.r;
  /** Passa a sessão pela segunda etapa com um aparelho novo, como o Auth deixa. */
  async function comCelular(s: Sessao): Promise<{ s: Sessao; fator: string }> {
    const fator = await um<string>("insert into auth.mfa_factors (user_id, status) values ($1,'verified') returning id", [s.user]);
    await db.query("update auth.sessions set aal = 'aal2', factor_id = $2 where id = $1", [s.id, fator]);
    return { s: { ...s, claims: { ...s.claims, aal: "aal2" } }, fator };
  }
  it("só com sessão viva do login de sempre, que passou pelo celular conferido, de uma conta que está na lista; retirada, sai na hora", async () => {
    const soSenha = deu(await entra(ana, ANTIGA));
    await db.query("insert into hub_time (user_id) values ($1)", [ana]);
    expect(await ehDoTime(soSenha)).toBe(false); // na lista, e só com a senha
    const { s, fator } = await comCelular(deu(await entra(ana, ANTIGA)));
    expect(await ehDoTime(s)).toBe(false); // passou por um celular que ninguém conferiu
    await db.query("select public.autorizar_time_pelo_painel($1, $2)", [ana, fator]);
    expect(await ehDoTime(s)).toBe(true);
    expect(await ehDoTime({ ...s, claims: { ...s.claims, aal: "aal1" } })).toBe(false);
    expect(await ehDoTime(soSenha)).toBe(false);
    expect(await ehDoTime({ ...s, claims: { ...s.claims, session_id: randomUUID() } })).toBe(false);
    expect(await ehDoTime(deu(await entra(vizinha, ANTIGA)))).toBe(false);
    await retirar(ana);
    expect(await ehDoTime(s)).toBe(false);
  });
  it("conta do time não é liberada para o Hub, e conta do grupo não entra no time: quem manda no Hub não vira dono do sistema", async () => {
    await db.query("insert into hub_time (user_id) values ($1)", [ana]);
    expect(await liberar(ana)).toBe("do_time");
    await liberar(vizinha);
    await expect(db.query("insert into hub_time (user_id) values ($1)", [vizinha])).rejects.toThrow(/login de sempre/);
  });
  it("nem a chave do servidor escreve na lista do time", async () => {
    for (const sql of [`insert into public.hub_time (user_id) values ('${ana}')`, `select public.autorizar_time_pelo_painel('${ana}')`, "delete from public.hub_auditoria", "insert into public.hub_auditoria (o_que) values ('x')"]) {
      await expect(db.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        await tx.query(sql);
      }), sql).rejects.toThrow(/permission denied/);
    }
    await expect(um("select public.anotar_do_time($1, 'retirar')", [ana])).rejects.toThrow(/Só o time/); // nem em nome de quem não é
  });
});

describe("definir a senha diz se a conta voltou", () => {
  it("esperava só a senha: volta. Retirada no meio, ou o Hub voltou dizendo retirada: diz que continua bloqueada", async () => {
    const definir = (user: string, hash: string) => um<string>("select public.definir_senha($1,$2)", [user, hash]);
    const sub = randomUUID();
    const u = await contaCriadaPeloHub(sub);
    await tirar(u, "ativa");
    expect(await gravar(u, sub, false, "consulta", 6)).toBe("retirada_local"); // o Hub voltou, e ainda diz "retirada"
    expect(await definir(u, NOVA)).toBe("continua_bloqueada");
    expect(await banida(u)).toBe(true);
    await devolver(u);
    expect(await definir(u, NOVA)).toBe("definida");
    expect(await banida(u)).toBe(false);
    expect(await definir(randomUUID(), NOVA)).toBe("sem_conta");
  });
});

describe("o bloqueio na conta do Auth", () => {
  const ate = (user: string) => um<Date | null>("select banned_until from auth.users where id = $1", [user]);
  const porBloqueio = (user: string, quando: string) => db.query(`update auth.users set banned_until = ${quando} where id = $1`, [user]);

  it("bloqueio que o time já tinha posto por outro motivo volta igual quando o nosso sai", async () => {
    for (const quando of ["now() + interval '10 days'", "now() + interval '500 years'", "'infinity'"]) {
      await porBloqueio(ana, quando);
      const antes = await um<string>("select banned_until::text from auth.users where id = $1", [ana]);
      await retirar(ana);
      await devolver(ana);
      expect(await um<string>("select banned_until::text from auth.users where id = $1", [ana]), quando).toBe(antes);
    }
  });
  it("bloqueio que o time pôs DEPOIS do nosso não sai com ele, nem depois de o vigia repor o nosso", async () => {
    await retirar(ana);
    await porBloqueio(ana, "'2099-01-01'");
    await devolver(ana);
    expect((await ate(ana))!.getUTCFullYear()).toBeGreaterThanOrEqual(2098);
    await retirar(vizinha);
    await porBloqueio(vizinha, "'2099-01-01'");
    await um("select public.conferir_bloqueios()");
    await devolver(vizinha);
    expect(await um("select banned_until = '2099-01-01' from auth.users where id = $1", [vizinha])).toBe(true);
  });
  it("bloqueio antigo do time que já venceu não é devolvido; conta sem retirada nunca é tocada", async () => {
    await porBloqueio(ana, "now() - interval '1 day'");
    await retirar(ana);
    await devolver(ana);
    expect(await ate(ana)).toBeNull();
    await porBloqueio(vizinha, "'2099-01-01'");
    await um("select public.conferir_bloqueios()");
    await gravar(vizinha, Q, true);
    expect(await um("select banned_until = '2099-01-01' from auth.users where id = $1", [vizinha])).toBe(true);
  });
  it("alguém tira o nosso bloqueio direto no painel: o vigia repõe", async () => {
    await retirar(ana);
    await porBloqueio(ana, "null");
    expect(await um("select public.conferir_bloqueios()")).toEqual({ bloqueadas: 1, sem_bloqueio_no_auth: [] });
    expect(await banida(ana)).toBe(true);
  });
  it("se o banco não puder gravar o bloqueio, a retirada vale do mesmo jeito, e o vigia e o desligamento acusam", async () => {
    await db.exec("create function sem_poder() returns trigger language plpgsql as $$ begin raise exception 'sem permissão'; end $$; create trigger sem_poder before update of banned_until on auth.users for each row execute function sem_poder()");
    try {
      expect(await retirar(ana)).toBe(true);
      expect(typeof (await entra(ana, ANTIGA))).toBe("string");
      expect(await um("select public.conferir_bloqueios()")).toEqual({ bloqueadas: 0, sem_bloqueio_no_auth: [ana] });
      expect((await desligamento()).join()).toContain("sem o bloqueio na conta do Auth");
    } finally {
      await db.exec("drop trigger sem_poder on auth.users; drop function sem_poder()");
    }
    await um("select public.conferir_bloqueios()");
    expect(await banida(ana)).toBe(true); // na volta seguinte, entra
  });
});

// --------------------------------------------------------------------------------------- volta atrás · desligar tudo

describe("emergência: só o gancho desligado", () => {
  it("quem não virou entra; quem foi retirado não; quem virou lê só com a entrada que já tinha; a volta do gancho não promove ninguém", async () => {
    const dentro = await vira(ana, P);
    const ret = await conta("ret_teste");
    await vira(ret, Q);
    await gravar(ret, Q, false, "aviso", 11);
    ganchoLigado = false;
    await loginDeSempreInteiro(vizinha, "vizinha_teste");
    for (const s of [ANTIGA, NOVA]) expect(typeof (await entra(ret, s))).toBe("string");
    expect(await le(dentro)).toEqual(["registro de ana_teste"]); // até vencer
    expect(await le(deu(await renova(dentro)))).toEqual([]); // renovada sem o gancho: sem a marca
    const semGancho = deu(await entra(ana, NOVA));
    expect(await le(semGancho)).toEqual([]);
    await expect(db.query("update auth.users set encrypted_password = $2 where id = $1", [ana, embaralhada("L")])).rejects.toThrow(new RegExp(MSG_CREDENCIAL));
    ganchoLigado = true;
    expect(typeof (await renova(semGancho))).toBe("string");
    expect(await le(deu(await renova(dentro)))).toEqual(["registro de ana_teste"]);
  });
  it("com o gancho desligado, quem não foi liberado segue sem conseguir ligar o Hub, e a virada pela metade não lê pelo Hub", async () => {
    await gravar(ana, P, true);
    await gravar(vizinha, Q, true);
    await liberar(vizinha);
    ganchoLigado = false;
    expect(await pedeEntradaPeloHub(ana, P)).toContain(MSG_GATILHO_IDENTIDADE);
    expect(await le(deu(await pedeEntradaPeloHub(vizinha, Q)))).toEqual([]);
  });
});

describe("o desligamento inteiro, com gente retirada, na ordem escrita", () => {
  const roteiro = () => readFileSync(join(RAIZ, "desinstalar", "sistema.sql"), "utf8");
  const desinstala = async (banco: PGlite) => {
    try {
      await banco.exec(roteiro());
    } catch (e) {
      await banco.exec("rollback");
      throw e;
    }
  };

  it("para em cada passo que falta; no fim, quem foi retirado continua fora e os outros usam o login de sempre", SOBE_UM_BANCO, async () => {
    const guardado = db;
    db = await bancoComConvivencia();
    try {
      const ativa = await conta("ativa_teste");
      const pelaHub = await conta("pelo_hub");
      const peloTime = await conta("pelo_time");
      const semVirar = await conta("sem_virar");
      const nunca = await conta("nunca_teste");
      const doTime = await conta("outro_motivo");
      await vira(ativa, P);
      await vira(pelaHub, Q);
      await gravar(pelaHub, Q, false, "aviso", 11);
      await vira(peloTime, X);
      await retirar(peloTime);
      await gravar(semVirar, randomUUID(), true);
      await liberar(semVirar);
      const aberta = deu(await entra(nunca, ANTIGA));
      await db.query("update auth.users set banned_until = '2099-01-01' where id = $1", [doTime]);
      await db.exec("insert into auth.custom_oauth_providers (identifier) values ('custom:hub')");

      await expect(desinstala(db)).rejects.toThrow(/PARADA.*passo 2.*passo 3/);
      await db.exec("delete from auth.custom_oauth_providers"); // passo 2
      await expect(desinstala(db)).rejects.toThrow(/PARADA.*passo 3: 4 pessoa/);
      expect((await db.query("select 1 from pessoas_no_grupo()")).rows.length).toBe(4);
      expect(await tirar(ativa, "ativa")).toBe("login_de_sempre"); // passo 3
      expect(await tirar(pelaHub, "retirada")).toBe("bloqueada");
      expect(await tirar(peloTime, "ativa")).toBe("bloqueada");
      expect(await tirar(semVirar, "ativa")).toBe("login_de_sempre");
      await expect(desinstala(db)).rejects.toThrow(/PARADA.*passo 4/);
      await db.exec("update hub_convivencia set mudou_em = now() - interval '61 minutes'; update hub_bloqueio set desde = now() - interval '61 minutes'"); // passo 4
      await expect(desinstala(db)).rejects.toThrow(/PARADA: passo 5/);
      expect(await desligamento()).toEqual([]);
      ganchoLigado = false; // passo 5
      for (const u of [pelaHub, peloTime]) for (const s of [ANTIGA, NOVA]) expect(typeof (await entra(u, s))).toBe("string");
      await db.exec("set hub.gancho_desligado = 'sim'");
      await db.exec("set hub.validade = '2 hours'");
      await expect(desinstala(db)).rejects.toThrow(/PARADA.*passo 4/); // validade maior no Auth: espera mais
      await db.exec("set hub.validade = '1 hour'");
      await desinstala(db); // passo 6

      idade = 0;
      for (const [u, nick, s] of [[ativa, "ativa_teste", NOVA], [semVirar, "sem_virar", ANTIGA], [nunca, "nunca_teste", ANTIGA]] as const) {
        expect(await le(deu(await entra(u, s))), nick).toEqual([`registro de ${nick}`]);
        await db.query("update auth.users set encrypted_password = $2 where id = $1", [u, embaralhada("Z")]);
      }
      expect(await le(aberta)).toEqual(["registro de nunca_teste"]);
      for (const u of [pelaHub, peloTime]) {
        for (const s of [ANTIGA, NOVA]) expect(await entra(u, s)).toMatch(/bloqueada|errada/);
        for (const m of ["magiclink", "recovery", "oauth", "token_refresh"]) expect(await emitir(u, m), m).toBe("conta bloqueada no Auth");
      }
      expect(await um("select banned_until = '2099-01-01' from auth.users where id = $1", [doTime])).toBe(true);
      // sobra a lista de quem segue bloqueado, que ninguém logado lê, os dois ganchos neutros, e o que é do sistema
      expect((await db.query<{ t: string }>("select tablename t from pg_tables where schemaname = 'public' order by 1")).rows.map((l) => l.t)).toEqual(["hub_auditoria", "hub_bloqueio", "linha_de_base", "nicks_com_permissao", "perfis", "pools_daqui", "registros"]);
      expect((await db.query<{ f: string }>("select proname f from pg_proc where pronamespace = 'public'::regnamespace order by 1")).rows.map((l) => l.f)).toEqual(["excluir_pool_daqui", "gancho_antes_de_criar", "gancho_token", "gravar_cadastro_daqui", "nick_serve_aqui"]);
      expect((await db.query("select user_id from hub_bloqueio")).rows.length).toBe(2);
      expect((await como(db, "authenticated", aberta.claims, "select * from hub_bloqueio")).erro).toMatch(/permission denied/);
      expect((await db.query("select 1 from pg_trigger where tgname like 'hub_%'")).rows.length).toBe(0);
      expect((await db.query("select 1 from auth.users where raw_app_meta_data ? 'hub_virou'")).rows.length).toBe(0);
      ganchoLigado = true; // alguém esqueceu o gancho apontado para a função: ela não prende ninguém
      await db.query("update auth.users set encrypted_password = $2 where id = $1", [nunca, ANTIGA]);
      expect(await le(deu(await entra(nunca, ANTIGA)))).toEqual(["registro de nunca_teste"]);
    } finally {
      db = guardado;
    }
  });
  it("sem conseguir ver o cadastro do Hub no Auth, pede que alguém confira e diga", async () => {
    await db.exec("alter table auth.custom_oauth_providers rename to outra_coisa");
    try {
      expect((await desligamento()).join()).toContain("não consegui ver");
      await db.exec("set hub.provedor_descadastrado = 'sim'");
      expect(await desligamento()).toEqual([]);
    } finally {
      await db.exec("reset hub.provedor_descadastrado; alter table auth.outra_coisa rename to custom_oauth_providers");
    }
  });
  it("instalar e desinstalar num banco em uso não muda conta nem registro", SOBE_UM_BANCO, async () => {
    const b = await bancoSemMigracao();
    await b.exec(migracao("sistema-a"));
    await b.exec("insert into auth.users (email, encrypted_password) select 'c' || n || '@exemplo.test', 'x' from generate_series(1,20) n; insert into registros (dono, texto) select id, email from auth.users");
    const foto = async () => (await b.query("select (select jsonb_agg(u order by u.id) from auth.users u) u, (select jsonb_agg(r order by r.id) from registros r) r")).rows[0];
    const antes = await foto();
    await b.exec(migracaoDaConvivencia());
    expect(await foto()).toEqual(antes);
    await b.exec("set hub.gancho_desligado = 'sim'");
    await b.exec(roteiro());
    expect(await foto()).toEqual(antes);
  });
});

// ------------------------------------------------------------------------------------------------ o defeito

describe("bloquear antes da primeira ligação e depois liberar", () => {
  /** O que o servidor faz: libera e, se a resposta diz de quem é a conta, pergunta ao Hub e grava. */
  async function cenario(b: PGlite, pendenciaAntes: boolean) {
    const u = await novoUsuario(b, "bloqueada_cedo@exemplo.test");
    const g = "select public.gravar_estado_do_hub($1,$2,true,null,null,'aviso',true,10) as r";
    if (pendenciaAntes) await b.query("insert into hub_ligacao_pendente (user_id, hub_sub) values ($1,$2)", [u, P]);
    await b.query("select public.retirar_local($1)", [u]);
    if (!pendenciaAntes) expect((await b.query<{ r: string }>(g, [u, P])).rows[0]!.r).toBe("retirada_local"); // chega e conta como entregue
    const l = (await b.query<{ r: { liberado: boolean; hub_sub: string | null } }>("select public.liberar_retirada_local($1) as r", [u])).rows[0]!.r;
    expect(l.liberado).toBe(true);
    if (l.hub_sub) await b.query(g, [u, l.hub_sub]);
    return (await b.query("select 1 from hub_ligacao_pendente where user_id = $1", [u])).rows.length === 1;
  }
  for (const [nome, antes] of [["o aviso chega durante o bloqueio", false], ["a ligação já estava pendente quando o time bloqueou", true]] as const) {
    it(`${nome}: a ligação volta a ser possível sem esperar outro aviso`, SOBE_UM_BANCO, async () => {
      expect(await cenario(await novoBanco("sistema-a"), antes)).toBe(false); // controle: o defeito, na versão antiga
      expect(await cenario(db, antes)).toBe(true);
    });
  }
  it("se o Hub não responder na hora de liberar, o vigia pergunta depois; ligação desfeita no Hub esvazia a fila", async () => {
    const fila = async () => (await db.query("select * from public.pessoas_a_conferir()")).rows.length;
    await retirar(ana);
    await gravar(ana, P, true);
    expect(await fila()).toBe(0); // ainda retirada: nada a perguntar
    await devolver(ana);
    expect(await fila()).toBe(1);
    await um("select public.limpar_hub_sub($1)", [P]);
    expect(await fila()).toBe(0);
  });
  it("aviso mais velho que chega depois não troca o guardado", async () => {
    await retirar(ana);
    await gravar(ana, Q, true, "aviso", 20);
    await gravar(ana, P, true, "aviso", 10);
    expect((await devolver(ana)).hub_sub).toBe(Q);
  });
});

// ------------------------------------------------------------------------------------------------ como atacante

describe("ataques, com conta que não virou ao lado de conta que virou", () => {
  it("cada um lê só o que é seu, com qualquer mistura de conta, sessão e marca", async () => {
    const dona = await vira(ana, P);
    const fora = deu(await entra(vizinha, ANTIGA));
    expect(await le(fora)).toEqual(["registro de vizinha_teste"]);
    expect(await le(dona)).toEqual(["registro de ana_teste"]);
    for (const mistura of [
      { ...fora.claims, sub: ana },
      { ...fora.claims, sub: ana, hub_sub: P },
      { ...fora.claims, hub_sub: P },
      { ...dona.claims, sub: vizinha },
      { ...dona.claims, sub: vizinha, hub_sub: undefined },
    ]) expect(await le({ ...fora, claims: mistura }), JSON.stringify(mistura)).toEqual([]);
  });
  it("quem tem a senha antiga da conta liberada não liga a própria identidade, nem antes, nem durante, nem depois da virada", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    const ladrao = deu(await entra(ana, ANTIGA));
    expect(await pedeEntradaPeloHub(ana, X)).toContain(MSG_GATILHO_IDENTIDADE);
    const dona = deu(await pedeEntradaPeloHub(ana, P));
    await expect(db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [ana, X])).rejects.toThrow(MSG_GATILHO_IDENTIDADE);
    await expect(db.query("delete from auth.identities where user_id = $1", [ana])).rejects.toThrow(/Só o time desliga/);
    await gravar(ana, P, true, "entrada");
    await db.query("update auth.users set encrypted_password = $2 where id = $1", [ana, embaralhada("L")]); // ele troca a senha no meio
    await confirmarSenha(ana, P);
    expect(await concluir(ana, P, dona.id)).toBe("virou");
    expect(await senhaDe(ana)).toBe(NOVA); // a dele não ficou
    expect(await le(ladrao)).toEqual([]);
    expect(typeof (await renova(ladrao))).toBe("string");
    await reserva(true);
    expect(await entra(ana, embaralhada("L"))).toBe("senha errada");
  });
  it("a identidade de quem virou não cabe em conta que não virou, e o contrário", async () => {
    await vira(ana, P);
    await expect(db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [vizinha, P])).rejects.toThrow();
    await gravar(vizinha, Q, true);
    await expect(db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [ana, Q])).rejects.toThrow(MSG_GATILHO_IDENTIDADE);
  });
  it("quem não virou não passa o próprio e-mail para o endereço interno de outra pessoa", async () => {
    await expect(db.query("update auth.users set email = 'ana_teste@contas.interno.test' where id = $1", [vizinha])).rejects.toThrow(/não permitida/);
  });
  it("a sessão do Hub que sobrou de uma virada pela metade não vira sessão de sempre quando a pessoa sai do grupo", async () => {
    await gravar(ana, P, true);
    await liberar(ana);
    const s = deu(await pedeEntradaPeloHub(ana, P));
    // só o registro do banco já basta para ela não ler: sem a marca e dizendo que nasceu por senha
    expect(await le({ ...s, claims: { ...s.claims, hub_sub: undefined, amr: [{ method: "password", timestamp: 1 }] } })).toEqual([]);
    await tirar(ana, "ativa");
    await db.query("insert into auth.sessions (id, user_id) values ($1,$2) on conflict do nothing", [s.id, ana]); // o banco não conseguiu apagar
    expect(typeof (await renova(s))).toBe("string");
    expect(await le({ ...s, claims: { ...s.claims, hub_sub: undefined } })).toEqual([]);
  });
  it("ninguém logado, nem anônimo, muda ou lê a própria situação", async () => {
    await vira(ana, P);
    await retirar(ana);
    const chamadas = [
      `select public.liberar_para_o_hub('${ana}')`, `select public.liberar_retirada_local('${ana}')`, `select public.tirar_do_grupo('${ana}', 'ativa')`,
      `select public.confirmar_senha_nova('${ana}', '${P}', 'x')`, `select public.concluir_virada('${ana}', '${P}', '${P}')`, `select public.registrar_conta_do_hub('${ana}')`,
      `select public.situacao_da_conta('${ana}')`, `select public.acertar_bloqueio('${ana}')`, `select public.marcar_no_auth('${ana}', false)`, `select public.gancho_token('{}')`,
      `select public.gancho_de_quem_virou('{}')`, "select public.conferir_bloqueios()", "select public.conferir_desligamento()", "select * from public.pessoas_no_grupo()", "select * from public.pessoas_a_conferir()",
      `select public.encerrar_todas_as_sessoes('${ana}')`, `select public.sessao_nao_e_de_sempre('${ana}', '{}')`, "select public.acesso_valido_de_quem_virou()", `select public.deve_bloquear('${ana}')`,
      `select public.receber_senha_do_hub('${P}', '${NOVA}', 1)`, `select public.senha_anunciada('${ana}', '${P}', 1)`, `select public.definir_senha('${ana}', '${NOVA}')`,
      `select public.tirar_entrada_social('${ana}')`, `select public.senha_nao_vale('${ana}')`, "select * from hub_senha", "select * from hub_time", "select * from hub_auditoria", "select * from public.quem_e_do_time()", "select * from public.ler_auditoria()", `select public.tirar_aparelho('${ana}', '${ana}')`, `select public.autorizar_time_pelo_painel('${ana}')`, `insert into hub_time (user_id) values ('${ana}')`,
      "select * from hub_convivencia", "select * from hub_virada", "select * from hub_bloqueio", "select * from hub_aviso_guardado",
      `insert into hub_convivencia (user_id, estado) values ('${ana}', 'fora')`, `update hub_convivencia set estado = 'fora'`, "delete from hub_convivencia",
    ];
    for (const papel of ["authenticated", "anon"] as const) for (const sql of chamadas) expect((await como(db, papel, { sub: ana }, sql)).erro, `${papel}: ${sql}`).toMatch(/permission denied/);
  });
  it("o papel com que o Auth chama o gancho consegue usá-lo, para quem virou e para quem não virou", async () => {
    await vira(ana, P);
    for (const u of [ana, vizinha]) {
      const r = await como<{ g: { claims?: unknown } }>(db, "supabase_auth_admin", {}, "select public.gancho_token($1::jsonb) as g", [JSON.stringify({ user_id: u, authentication_method: u === ana ? "oauth" : "password", claims: { sub: u, session_id: randomUUID() } })]);
      expect(r.erro).toBeNull();
      expect(r.linhas[0]!.g.claims).toBeDefined();
    }
  });
  it("a pessoa que perdeu a conta para outra não volta por ela", async () => {
    const s = await vira(ana, P);
    expect(await gravar(ana, Q, true, "aviso", 20)).toBe("gravado"); // o time deu a conta a Q
    expect(await le(s)).toEqual([]);
    expect(await situacao(ana)).toBe("virou");
    expect(await emitir(ana, "oauth")).toMatch(/suspensa|confirmou/);
  });
});

// ------------------------------------------------------------------------------------------------ instalação

describe("instalar a convivência", SOBE_UM_BANCO, () => {
  it("por cima de um sistema que já usava o Hub: quem ele conhecia fica virado, e quem estava retirado ganha o bloqueio", async () => {
    const b = await novoBanco("sistema-a");
    const [ligada, pendente, ret, nova] = [await novoUsuario(b, "l@exemplo.test"), await novoUsuario(b, "p@exemplo.test"), await novoUsuario(b, "r@exemplo.test"), await novoUsuario(b, "n@exemplo.test")];
    const g = "select public.gravar_estado_do_hub($1,$2,$3,null,null,'aviso',true,10)";
    await b.query(g, [ligada, P, true]);
    await b.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [ligada, P]);
    await b.query(g, [pendente, Q, true]);
    await b.query(g, [ret, X, false]);
    await b.exec(migracaoDaConvivencia());
    const r = await b.query<{ id: string; s: string; b: boolean; m: boolean }>("select id, public.situacao_da_conta(id) s, coalesce(banned_until > now(), false) b, coalesce(raw_app_meta_data ? 'hub_virou', false) m from auth.users");
    const de = (id: string) => r.rows.find((l) => l.id === id)!;
    expect(de(ligada)).toMatchObject({ s: "virou", b: false, m: true });
    expect(de(pendente)).toMatchObject({ s: "virou", b: false, m: true });
    expect(de(ret)).toMatchObject({ s: "virou", b: true });
    expect(de(nova)).toMatchObject({ s: "nao_liberado", b: false, m: false });
    expect(await (async () => (await b.query<{ s: string }>("select public.situacao_das_protecoes() s")).rows[0]!.s)()).toBe("de_pe");
  });
  it("se o banco não puder gravar o bloqueio na conta do Auth, a instalação para", async () => {
    const b = await novoBanco("sistema-a");
    await b.exec("alter table auth.users drop column banned_until");
    await expect(b.exec(migracaoDaConvivencia())).rejects.toThrow(/INSTALAÇÃO PARADA/);
  });
  it("controle dos arquivos todos-viraram: neles a convivência está mesmo instalada e toda conta nasce virada", async () => {
    mundo.todosViraram = true;
    try {
      const b = await novoBanco("sistema-a");
      const u = await novoUsuario(b, "qualquer@exemplo.test");
      expect((await b.query<{ s: string }>("select public.situacao_da_conta($1) s", [u])).rows[0]!.s).toBe("virou");
    } finally {
      mundo.todosViraram = false;
    }
  });
  it("os dois sistemas recebem o mesmo arquivo", () => {
    expect(migracaoDaConvivencia("sistema-b")).toBe(migracaoDaConvivencia("sistema-a"));
  });
});
