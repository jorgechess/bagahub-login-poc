// O banco do Hub: a senha que vale em todos os sistemas, e o time que só existe com a segunda etapa.
//
// O que isto NÃO prova: que o Auth de verdade manda aal e session_id no token, que grava factor_id na sessão, nem que
// devolve a recusa da guarda com 403. Foi lido no código dele (v2.200.0: internal/models/sessions.go,
// internal/api/token.go, internal/api/mfa.go, internal/utilities/postgres.go); quem prova é a rodada de integração.
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SOBE_UM_BANCO, bancoDoHub, bancoSemMigracao, como, evento, gancho, migracao, novoUsuario, sessaoDaEquipe } from "./apoio.ts";
import { hashDaChave } from "../../src/lib/regras.ts";
import { MSG_SENHA_SO_PELA_PAGINA, RAIZ } from "../../src/config.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const emb = (letra: string) => ["$2", "b$10$", letra.repeat(53)].join("");
const [ANTIGA, NOVA, OUTRA] = [emb("A"), emb("N"), emb("O")];
let db: PGlite;
let dono: string, time: string, ana: string;
type Claims = Record<string, unknown>;
const um = async <T>(sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;

async function pessoa(nick: string, papel = "nenhum"): Promise<string> {
  const id = await novoUsuario(db, `${nick}@contas.interno.test`);
  await db.exec(`begin; select set_config('hub.trocando_senha','1',true), set_config('hub.mudando_papel','1',true);
    update auth.users set encrypted_password = '${ANTIGA}' where id = '${id}'; insert into pessoas (id, nick, papel_hub) values ('${id}', '${nick}', '${papel}'); commit`);
  return id;
}
const sessao = (p: string) => um<string>("insert into auth.sessions (user_id) values ($1) returning id", [p]);
const trocar = async (p: string, hash = NOVA, vista = ANTIGA, s?: string) => um<string>("select public.trocar_senha($1,$2,$3,$4)", [p, vista, hash, s ?? (await sessao(p))]);
const senhaDe = (p: string) => um<string>("select encrypted_password from auth.users where id = $1", [p]);
const para = (p: string, s = "a") => um<{ senha: string; versao: number } | null>("select public.senha_para_o_sistema($1,$2)", [p, s]);
const anotar = (p: string, v: number, sit = "valendo", s = "a") => um<boolean>("select public.anotar_senha($1,$2,$3,$4)", [p, s, v, sit]);
const dizer = (p: string, v: number | null, s = "a", chave = `chave-${s}`) => um<boolean>("select public.dizer_senha($1,$2,$3,$4)", [s, chave, p, v]);
const esperando = async (p: string) => (await db.query<{ sistema_id: string }>("select sistema_id from fila_avisos where pessoa_id = $1 and tipo = 'senha' and entregue_em is null order by 1", [p])).rows.map((l) => l.sistema_id);
const ligar = async (p: string, s: string, conta: string | null = randomUUID()) => {
  await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,$2,'jogador',$1)", [p, s]);
  await db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1,$2,$3,$4,$1)", [p, s, conta, conta ? "confirmada" : "a_criar"]);
};
/** Chama uma função com o token da pessoa e grava o efeito, como a API de dados. */
async function comToken<T>(claims: Claims, sql: string, p: unknown[] = []): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await tx.exec("set local role authenticated");
    return Object.values((await tx.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  });
}
const papelEmVigor = (c: Claims) => comToken<string>(c, "select public.papel_em_vigor()");

beforeAll(async () => {
  db = await bancoDoHub();
  await db.query("insert into sistemas (id, nome, client_id, chave_hash) values ('a','A',gen_random_uuid(),$1), ('b','B',gen_random_uuid(),$2)", [hashDaChave("chave-a"), hashDaChave("chave-b")]);
});
beforeEach(async () => {
  await db.exec("delete from fila_avisos; delete from acessos; delete from contas_ligadas; delete from pessoas; delete from nicks_usados; delete from auth.users; delete from auth.sessions");
  dono = await pessoa("dono_teste", "dono");
  time = await pessoa("time_teste", "equipe");
  ana = await pessoa("ana_teste");
});

describe("a pessoa troca a senha no Hub", () => {
  it("entra a nova, sai a obrigação de trocar, acabam as outras sessões, e cada sistema dela entra na fila", async () => {
    await ligar(ana, "a");
    await ligar(ana, "b");
    await db.query("update pessoas set trocar_senha = true where id = $1", [ana]);
    const [esta, outra] = [await sessao(ana), await sessao(ana)];
    expect(await esperando(ana)).toEqual([]); // a senha do cadastro não é mandada a ninguém
    expect(await para(ana)).toBeNull();
    expect(await trocar(ana, NOVA, ANTIGA, esta)).toBe("trocada");
    expect(await senhaDe(ana)).toBe(NOVA);
    expect(await um("select trocar_senha from pessoas where id = $1", [ana])).toBe(false);
    expect((await db.query<{ id: string }>("select id from auth.sessions where user_id = $1", [ana])).rows).toEqual([{ id: esta }]);
    expect(outra).not.toBe(esta);
    expect(await esperando(ana)).toEqual(["a", "b"]);
    expect((await para(ana))!.senha).toBe(NOVA);
    expect(JSON.stringify((await db.query("select * from auditoria")).rows)).not.toContain(NOVA);
    expect(JSON.stringify((await db.query("select * from fila_avisos")).rows)).not.toContain(NOVA);
  });
  it("duas trocas ao mesmo tempo: a segunda foi conferida com a senha de antes e não passa", async () => {
    const [s1, s2] = [await sessao(ana), await sessao(ana)];
    expect(await trocar(ana, NOVA, ANTIGA, s1)).toBe("trocada");
    expect(await trocar(ana, OUTRA, ANTIGA, s2)).toBe("mudou");
    expect(await senhaDe(ana)).toBe(NOVA);
  });
  it("sessão encerrada, de outra pessoa, ou pessoa desativada: nada muda", async () => {
    expect(await trocar(ana, NOVA, ANTIGA, randomUUID())).toBe("sem_sessao");
    expect(await trocar(ana, NOVA, ANTIGA, await sessao(time))).toBe("sem_sessao");
    await db.query("update pessoas set ativo = false where id = $1", [ana]);
    expect(await trocar(ana)).toBe("inativa");
    expect(await senhaDe(ana)).toBe(ANTIGA);
  });
  it("trocada por fora (a pessoa direto no Auth, a API de administrador ou o painel): recusada; o resto da conta segue gravável", async () => {
    await expect(db.query("update auth.users set encrypted_password = $2 where id = $1", [ana, NOVA])).rejects.toThrow(new RegExp(MSG_SENHA_SO_PELA_PAGINA));
    await expect(db.query("update auth.users set encrypted_password = null where id = $1", [ana])).rejects.toThrow(new RegExp(MSG_SENHA_SO_PELA_PAGINA));
    await db.query("update auth.users set last_sign_in_at = now() where id = $1", [ana]);
    // a licença não sobra para o resto da mesma transação
    await expect(db.transaction(async (tx) => {
      await tx.query("select public.trocar_senha($1,$2,$3,$4)", [ana, ANTIGA, NOVA, (await tx.query<{ id: string }>("insert into auth.sessions (user_id) values ($1) returning id", [ana])).rows[0]!.id]);
      await tx.query("update auth.users set encrypted_password = $2 where id = $1", [ana, OUTRA]);
    })).rejects.toThrow(new RegExp(MSG_SENHA_SO_PELA_PAGINA));
  });
  it("com a guarda desligada, a troca por fora aparece para o time", async () => {
    await trocar(ana);
    expect((await db.query("select * from senhas_diferentes()")).rows).toEqual([]);
    await db.exec("alter table auth.users disable trigger guardar_senha");
    await db.query("update auth.users set encrypted_password = $2 where id = $1", [ana, OUTRA]);
    await db.exec("alter table auth.users enable trigger guardar_senha");
    expect((await db.query("select nick, situacao from senhas_diferentes()")).rows).toEqual([{ nick: "ana_teste", situacao: "trocada_por_fora" }]);
  });
  it("a instalação para se a guarda não puder ser criada", SOBE_UM_BANCO, async () => {
    const b = await bancoSemMigracao();
    await b.exec(migracao("hub"));
    await b.exec("create function ocupado() returns trigger language plpgsql as $$ begin return new; end $$; create trigger guardar_senha before update on auth.users for each row execute function ocupado()");
    await expect(b.exec(readFileSync(join(RAIZ, "hub", "supabase", "migrations", "20261225000001_senha_e_equipe.sql"), "utf8"))).rejects.toThrow(/INSTALAÇÃO PARADA/);
  });
});

describe("a senha a caminho dos sistemas", () => {
  it("trocou de novo enquanto a anterior ia: a resposta da velha não dá o envio por feito, e a nova vai", async () => {
    await ligar(ana, "a");
    await trocar(ana);
    const velha = (await para(ana))!;
    await trocar(ana, OUTRA, NOVA);
    const nova = (await para(ana))!;
    expect(nova.versao).toBeGreaterThan(velha.versao);
    expect(await anotar(ana, velha.versao)).toBe(false);
    expect(await esperando(ana)).toEqual(["a"]); // um só, que agora leva a nova
    expect(await anotar(ana, nova.versao)).toBe(true);
    expect(await esperando(ana)).toEqual([]);
    expect(await anotar(ana, nova.versao)).toBe(true); // o sistema respondeu duas vezes
  });
  it("sem acesso, com a ligação recusada ou desativada, o embaralhado não sai do Hub", async () => {
    await trocar(ana);
    expect(await para(ana)).toBeNull();
    await ligar(ana, "a");
    expect(await para(ana)).not.toBeNull(); // controle
    expect(await para(ana, "b")).toBeNull();
    await db.query("update contas_ligadas set estado = 'recusada' where pessoa_id = $1", [ana]);
    expect(await para(ana)).toBeNull();
    await db.query("update contas_ligadas set estado = 'confirmada' where pessoa_id = $1", [ana]);
    await db.query("delete from acessos where pessoa_id = $1", [ana]);
    expect(await para(ana)).toBeNull();
    await db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1,'a','jogador',$1)", [ana]);
    await db.query("update pessoas set ativo = false where id = $1", [ana]);
    expect(await para(ana)).toBeNull();
  });
  it("conta que o sistema acabou de criar, ou que mudou de dona, recebe a senha de quem já escolheu a dela", async () => {
    await trocar(ana);
    await ligar(ana, "a", null);
    expect(await esperando(ana)).toEqual([]);
    expect(await um("select public.avisar_ligacao('a','chave-a',$1,$2,false)", [ana, randomUUID()])).toBe(true);
    expect(await esperando(ana)).toEqual(["a"]);
    await anotar(ana, (await para(ana))!.versao);
    await db.query("update contas_ligadas set conta_ref = $2 where pessoa_id = $1", [ana, randomUUID()]);
    expect(await um("select count(*)::int from senhas_nos_sistemas")).toBe(0); // a resposta era sobre a outra conta
    expect(await esperando(ana)).toEqual(["a"]);
  });
  it("o time vê onde a senha está diferente e o que falta", async () => {
    await ligar(ana, "a");
    await ligar(ana, "b");
    await trocar(ana);
    const v = (await para(ana))!.versao;
    await anotar(ana, v);
    await anotar(ana, v, "confirmada", "b");
    const lista = async () => (await db.query("select sistema_id, situacao from senhas_diferentes() order by 1")).rows;
    expect(await lista()).toEqual([{ sistema_id: "b", situacao: "confirmada" }]);
    await trocar(ana, OUTRA, NOVA);
    expect(await lista()).toEqual([{ sistema_id: "a", situacao: "por_enviar" }, { sistema_id: "b", situacao: "por_enviar" }]);
  });
});

describe("um sistema ligado mal-intencionado", () => {
  it("nenhuma porta dos sistemas muda a senha do Hub, nem fala por outro sistema", async () => {
    await ligar(ana, "a");
    await ligar(ana, "b");
    await trocar(ana);
    const v = (await para(ana))!.versao;
    await expect(dizer(ana, v, "b", "chave-a")).rejects.toThrow(/chave do sistema invalida/);
    expect(await dizer(ana, v)).toBe(true);
    expect((await db.query("select sistema_id from senhas_nos_sistemas")).rows).toEqual([{ sistema_id: "a" }]);
    expect(await dizer(ana, v + 1000)).toBe(false); // um número que o Hub não deu não vale
    expect(await senhaDe(ana)).toBe(NOVA);
    for (const f of ["trocar_senha(gen_random_uuid(),'x','y',gen_random_uuid())", "senha_para_o_sistema(gen_random_uuid(),'a')", "senha_para_conferir(gen_random_uuid(),gen_random_uuid())", "baixar_senha_sem_envio(1)", "segunda_etapa_em_dia(gen_random_uuid(),gen_random_uuid())", "aparelho_da_pessoa(gen_random_uuid())", "anotar_senha(gen_random_uuid(),'a',1,'valendo')", "gravar_senha(gen_random_uuid(),'x',true,null)"]) {
      for (const papel of ["anon", "authenticated"] as const) expect((await como(db, papel, { sub: ana }, `select public.${f}`)).erro, f).toMatch(/permission denied/);
    }
  });
  it("pedir a senha de quem não é dele não faz nada; pedir a mesma mil vezes não enche a fila", async () => {
    await trocar(ana);
    expect(await dizer(ana, null)).toBe(false);
    expect(await esperando(ana)).toEqual([]);
    await ligar(ana, "a");
    await db.query("update fila_avisos set entregue_em = now() - interval '2 minutes' where tipo = 'senha'");
    for (let i = 0; i < 5; i++) await dizer(ana, null);
    expect(await esperando(ana)).toEqual(["a"]);
    await anotar(ana, (await para(ana))!.versao, "antiga");
    for (let i = 0; i < 5; i++) await dizer(ana, null);
    expect(await esperando(ana)).toEqual([]);
  });
  it("o estado que o sistema consulta leva o número da senha, nunca o embaralhado", async () => {
    await ligar(ana, "a");
    const estado = () => um<Record<string, unknown>>("select public.estado_da_pessoa('a','chave-a',$1)", [ana]);
    expect((await estado()).senha_versao).toBeNull();
    await trocar(ana);
    expect((await estado()).senha_versao).toBe((await para(ana))!.versao);
    expect(JSON.stringify(await estado())).not.toContain("$2");
  });
});

describe("o time manda trocar", () => {
  const exigir = (c: Claims, p: string, hash: string | null = null) => comToken<string>(c, "select public.exigir_troca_de_senha($1,$2)", [p, hash]);
  it("a senha de antes deixa de ser mandada, os sistemas são avisados, o Hub só abre a troca, e ela fica proibida", async () => {
    await ligar(ana, "a");
    await trocar(ana);
    const antes = (await para(ana))!.versao;
    const s = await sessao(ana);
    await db.exec("update fila_avisos set entregue_em = now()");
    const daEquipe = await sessaoDaEquipe(db, time);
    expect(await exigir(daEquipe, ana, OUTRA)).toBe("exigida");
    expect(await um("select count(*)::int from auth.sessions where id = $1", [s])).toBe(0);
    expect(await para(ana)).toBeNull(); // a provisória não vai a sistema nenhum
    expect(await um<number>("select versao from senhas where pessoa_id = $1", [ana])).toBeGreaterThan(antes);
    expect((await db.query("select tipo from fila_avisos where entregue_em is null")).rows).toEqual([{ tipo: "mudanca" }]);
    const cid = await um<string>("select client_id from sistemas where id = 'a'");
    expect((await gancho(db, evento(ana, { client_id: cid }))).mensagem).toMatch(/Troque a senha/);
    await exigir(daEquipe, ana, emb("Z")); // mandou de novo: a proibida continua sendo a dela
    expect(await um("select public.senha_para_conferir($1, gen_random_uuid())", [ana])).toEqual({ atual: emb("Z"), proibida: NOVA, falta_etapa: false });
    expect(await trocar(ana, emb("K"), emb("Z"))).toBe("trocada");
    expect((await para(ana))!.senha).toBe(emb("K"));
  });
  it("quem é da equipe não mexe na conta de um dono nem de outro da equipe; um dono mexe; ninguém na própria", async () => {
    const outro = await pessoa("outro_teste", "equipe");
    const daEquipe = await sessaoDaEquipe(db, time);
    const doDono = await sessaoDaEquipe(db, dono);
    await expect(exigir(daEquipe, dono, OUTRA)).rejects.toThrow(/Só um dono/);
    await expect(exigir(daEquipe, outro, OUTRA)).rejects.toThrow(/Só um dono/);
    await expect(exigir(daEquipe, time)).rejects.toThrow(/sua conta/);
    expect(await exigir(doDono, outro, OUTRA)).toBe("exigida");
    expect(await senhaDe(dono)).toBe(ANTIGA);
  });
});

describe("a segunda etapa do time", () => {
  it("conta de dono sem ela é a de um jogador: não lê os outros e não faz nada de equipe, na tela ou direto na API", async () => {
    const semEtapa = { sub: dono, role: "authenticated", session_id: await sessao(dono), aal: "aal1" };
    expect(await papelEmVigor(semEtapa)).toBe("nenhum");
    expect((await como(db, "authenticated", semEtapa, "select id from pessoas")).linhas.length).toBe(1);
    await expect(comToken(semEtapa, "select public.exigir_troca_de_senha($1)", [ana])).rejects.toThrow(/Só o time/);
    await expect(comToken(semEtapa, "select public.mudar_papel($1,'equipe')", [ana])).rejects.toThrow(/Só um dono/);
    await expect(comToken(semEtapa, "select public.tirar_segunda_etapa($1)", [time])).rejects.toThrow(/Só um dono/);
    expect(await papelEmVigor(await sessaoDaEquipe(db, dono))).toBe("dono"); // controle
  });
  it("não basta o token dizer aal2: a sessão tem de existir, com o aparelho autorizado, que continua ligado", async () => {
    const c = await sessaoDaEquipe(db, dono);
    const sessaoComum = await sessao(dono);
    expect(await papelEmVigor({ ...c, session_id: sessaoComum })).toBe("nenhum");
    expect(await papelEmVigor({ ...c, aal: "aal1" })).toBe("nenhum");
    expect(await papelEmVigor({ ...c, client_id: "x" })).toBe("nenhum"); // token de um sistema
    // outro aparelho, ligado depois por quem estava na conta: não vale
    const outro = await um<string>("insert into auth.mfa_factors (user_id, status) values ($1,'verified') returning id", [dono]);
    const s = await um<string>("insert into auth.sessions (user_id, aal, factor_id) values ($1,'aal2',$2) returning id", [dono, outro]);
    expect(await papelEmVigor({ ...c, session_id: s })).toBe("nenhum");
    expect(await papelEmVigor(c)).toBe("dono");
    await db.query("delete from auth.mfa_factors where user_id = $1", [dono]);
    expect(await papelEmVigor(c)).toBe("nenhum");
  });
  it("sair, perder o papel, ser desativada ou ter de trocar a senha derruba na hora, com o mesmo token", async () => {
    for (const sql of ["delete from auth.sessions where user_id = $1", "update pessoas set ativo = false where id = $1", "update pessoas set trocar_senha = true where id = $1"]) {
      const p = await pessoa(`t_${randomUUID().slice(0, 8)}`, "equipe");
      const c = await sessaoDaEquipe(db, p);
      expect(await papelEmVigor(c)).toBe("equipe");
      await db.query(sql, [p]);
      expect(await papelEmVigor(c), sql).toBe("nenhum");
    }
  });
});

describe("só um dono dá papel", () => {
  const mudar = async (c: Claims, p: string, papel: string) => comToken<{ papel: string; segunda_etapa_ligada_em: string | null }>(c, "select public.mudar_papel($1,$2,$3)", [p, papel, papel === "nenhum" ? null : ((await conferir(c, p)).fator_id ?? null)]);
  const conferir = (c: Claims, p: string) => comToken<{ fator_id?: string; segunda_etapa_ligada_em?: string; papel?: string }>(c, "select public.conferir_aparelho($1)", [p]);
  it("equipe não cria equipe nem dono, nem para si; dono cria, só para quem ligou a segunda etapa", async () => {
    const daEquipe = await sessaoDaEquipe(db, time);
    const doDono = await sessaoDaEquipe(db, dono);
    for (const alvo of [ana, time]) for (const papel of ["equipe", "dono"]) await expect(mudar(daEquipe, alvo, papel)).rejects.toThrow(/Só um dono/);
    await expect(mudar(doDono, ana, "equipe")).rejects.toThrow(/segunda etapa ligada/);
    const fator = await um<string>("insert into auth.mfa_factors (user_id, status) values ($1,'verified') returning id", [ana]);
    expect((await mudar(doDono, ana, "equipe")).segunda_etapa_ligada_em).toBeTruthy();
    const s = await um<string>("insert into auth.sessions (user_id, aal, factor_id) values ($1,'aal2',$2) returning id", [ana, fator]);
    const daAna = { sub: ana, role: "authenticated", session_id: s, aal: "aal2" };
    expect(await papelEmVigor(daAna)).toBe("equipe");
    await mudar(doDono, ana, "nenhum");
    expect(await papelEmVigor(daAna)).toBe("nenhum");
    await expect(mudar(doDono, dono, "nenhum")).rejects.toThrow(/Outro dono/); // e assim sempre sobra um
  });
  it("a hora do aparelho vem antes do papel: sem dizer qual foi visto, ou se a pessoa ligou outro no meio, ninguém é promovido", async () => {
    const doDono = await sessaoDaEquipe(db, dono);
    const ligar = () => um<string>("insert into auth.mfa_factors (user_id, status, created_at) values ($1,'verified', now() - interval '2 days') returning id", [ana]);
    const primeiro = await ligar();
    const visto = await conferir(doDono, ana);
    expect(visto).toMatchObject({ fator_id: primeiro, papel: "nenhum" });
    expect(Date.now() - Date.parse(visto.segunda_etapa_ligada_em!)).toBeGreaterThan(47 * 3600_000);
    const papel = () => um("select papel_hub from pessoas where id = $1", [ana]);
    const pedir = (fator: string | null) => comToken(doDono, "select public.mudar_papel($1,'dono',$2)", [ana, fator]);
    await expect(pedir(null)).rejects.toThrow(/confira antes/);
    await expect(comToken(doDono, "select public.mudar_papel($1,'dono')", [ana])).rejects.toThrow(/confira antes/);
    await db.query("delete from auth.mfa_factors where id = $1", [primeiro]);
    await ligar(); // outro aparelho, entre a conferência e o papel
    await expect(pedir(primeiro)).rejects.toThrow(/confira antes/);
    expect(await papel()).toBe("nenhum");
    await expect(comToken(await sessaoDaEquipe(db, time), "select public.conferir_aparelho($1)", [ana])).rejects.toThrow(/Só um dono/);
    await mudar(doDono, ana, "dono");
    expect(await papel()).toBe("dono");
  });
  it("a senha de quem tem aparelho conferido só muda na sessão que passou por ele; quem confere é o banco", async () => {
    const comum = await sessao(time);
    const c = await sessaoDaEquipe(db, time);
    expect(await trocar(time, NOVA, ANTIGA, comum)).toBe("falta_etapa");
    const outroAparelho = await um<string>("insert into auth.mfa_factors (user_id, status) values ($1,'verified') returning id", [time]);
    const s = await um<string>("insert into auth.sessions (user_id, aal, factor_id) values ($1,'aal2',$2) returning id", [time, outroAparelho]);
    expect(await trocar(time, NOVA, ANTIGA, s)).toBe("falta_etapa");
    expect(await senhaDe(time)).toBe(ANTIGA);
    expect(await trocar(time, NOVA, ANTIGA, c.session_id as string)).toBe("trocada");
    expect(await trocar(ana)).toBe("trocada"); // jogador: só a senha
  });
  it("a auditoria só cresce: nem a chave do servidor muda ou apaga uma linha", async () => {
    await trocar(ana);
    for (const sql of ["delete from public.auditoria", "update public.auditoria set quem = null", "truncate public.auditoria"]) {
      await expect(db.transaction(async (tx) => {
        await tx.exec("set local role service_role");
        await tx.exec(sql);
      }), sql).rejects.toThrow(/permission denied/);
    }
    for (const papel of ["anon", "authenticated"] as const) expect((await como(db, papel, { sub: ana }, "select * from public.ler_auditoria()")).erro).toMatch(/permission denied|Só o time/);
    expect((await como(db, "authenticated", { sub: ana, client_id: "x" }, "select * from public.historico_da_minha_senha()")).linhas).toEqual([]); // token de um sistema não lê
    expect((await como(db, "authenticated", { sub: ana }, "select * from public.historico_da_minha_senha()")).linhas).toHaveLength(1); // controle
  });
  it("nem a chave do servidor muda papel, cria dono ou se autoriza", async () => {
    const comServico = (sql: string, p: unknown[] = []) =>
      db.transaction(async (tx) => {
        await tx.exec("grant all on all tables in schema public to service_role; revoke all on public.fatores_da_equipe, public.senhas from service_role; set local role service_role");
        await tx.query(sql, p);
      });
    await expect(comServico("update public.pessoas set papel_hub = 'dono' where id = $1", [ana])).rejects.toThrow(/Só um dono/);
    await expect(comServico("update public.pessoas set papel_hub = 'nenhum' where id = $1", [dono])).rejects.toThrow(/Só um dono/);
    const novo = await novoUsuario(db, "novo@contas.interno.test");
    await expect(comServico("insert into public.pessoas (id, nick, papel_hub) values ($1,'novo_teste','equipe')", [novo])).rejects.toThrow(/Só um dono/);
    await expect(comServico("select public.nomear_dono_pelo_painel($1)", [ana])).rejects.toThrow(/permission denied/);
    await expect(comServico("insert into public.fatores_da_equipe (pessoa_id, fator_id) values ($1, gen_random_uuid())", [dono])).rejects.toThrow(/permission denied/);
    await expect(comServico("select * from public.senhas")).rejects.toThrow(/permission denied/);
    await comServico("update public.pessoas set nome = 'x' where id = $1", [ana]); // controle
  });
  it("Hub vazio: o primeiro dono nasce, mas não manda em nada até o painel conferir a segunda etapa dele", async () => {
    await db.exec("delete from pessoas");
    const p = await novoUsuario(db, "primeiro@contas.interno.test");
    await db.query("insert into pessoas (id, nick, papel_hub) values ($1,'primeiro_teste','dono')", [p]);
    await expect(um("select public.nomear_dono_pelo_painel($1)", [p])).rejects.toThrow(/segunda etapa ligada/);
    const fator = await um<string>("insert into auth.mfa_factors (user_id, status) values ($1,'verified') returning id", [p]);
    const s = await um<string>("insert into auth.sessions (user_id, aal, factor_id) values ($1,'aal2',$2) returning id", [p, fator]);
    const c = { sub: p, role: "authenticated", session_id: s, aal: "aal2" };
    expect(await papelEmVigor(c)).toBe("nenhum");
    expect(await um("select public.nomear_dono_pelo_painel($1)", [p])).toBe("dono");
    expect(await papelEmVigor(c)).toBe("dono");
  });
  it("perdeu o celular: um dono tira a etapa e a pessoa sai do time; quem só tem a senha dela não volta sozinho", async () => {
    const doDono = await sessaoDaEquipe(db, dono);
    const daEquipe = await sessaoDaEquipe(db, time);
    await expect(comToken(daEquipe, "select public.tirar_segunda_etapa($1)", [dono])).rejects.toThrow(/Só um dono/);
    await expect(comToken(doDono, "select public.tirar_segunda_etapa($1)", [dono])).rejects.toThrow(/Outro dono/);
    expect((await comToken<string[]>(doDono, "select public.tirar_segunda_etapa($1)", [time])).length).toBe(1);
    expect(await papelEmVigor(daEquipe)).toBe("nenhum");
    await db.query("delete from auth.mfa_factors where user_id = $1", [time]); // o servidor, pela API do Auth
    const novo = await um<string>("insert into auth.mfa_factors (user_id, status) values ($1,'verified') returning id", [time]);
    const s = await um<string>("insert into auth.sessions (user_id, aal, factor_id) values ($1,'aal2',$2) returning id", [time, novo]);
    const denovo = { sub: time, role: "authenticated", session_id: s, aal: "aal2" };
    expect(await papelEmVigor(denovo)).toBe("nenhum"); // ligou um aparelho, e só isso
    await mudar(doDono, time, "equipe");
    expect(await papelEmVigor(denovo)).toBe("equipe");
  });
});
