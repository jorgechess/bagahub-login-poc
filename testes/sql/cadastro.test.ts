// O lado do sistema: aplicar a pool e o nick que o Hub mandou, tudo ou nada, e só em quem já virou. Roda de novo sobre o pacote de
// padrao/ (testes/padrao/os-mesmos.cadastro.test.ts), sem mudar uma linha.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { bancoComConvivencia, migracaoDoCadastro, novoUsuario } from "./apoio.ts";

const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // a pessoa do Hub dona da conta
const Q = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // outra
let db: PGlite;
let ana: string, bia: string, azul: string, verde: string;

const um = async <T>(sql: string, p: unknown[] = []) => Object.values((await db.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
/** Com a chave do servidor do sistema, que é quem chama. */
const servidor = <T>(sql: string, p: unknown[] = []) =>
  db.transaction(async (tx) => {
    await tx.exec("set local role service_role");
    return Object.values((await tx.query<Record<string, T>>(sql, p)).rows[0] ?? {})[0] as T;
  });
const aplicar = (cadastro: unknown, conta = ana, sub = P) => servidor<string>("select public.aplicar_cadastro($1,$2,$3)", [conta, sub, JSON.stringify(cadastro)]);
const nick = (valor: string) => ({ manda: true, valor });
const pool = (ref: string, por_dono = true) => ({ manda: true, situacao: "tem", ref, nome: "x", por_dono });
const NAO = { manda: false };
const perfil = async (conta = ana) => (await db.query<{ nick: string; pool: string | null }>("select nick, (select nome from pools_daqui o where o.id = pool_id) pool from perfis where id = $1", [conta])).rows[0]!;
const daConta = (conta = ana) => servidor<Record<string, unknown>>("select public.cadastro_da_conta($1)", [conta]);
const aDizer = () => servidor<string | undefined>("select * from public.saidas_por_dizer()");
async function virada(quem: string, sub: string): Promise<string> {
  const id = await novoUsuario(db, `${quem}@correio.test`);
  await db.query("insert into perfis (id, nick) values ($1, $2)", [id, quem]);
  await um("select public.gravar_estado_do_hub($1,$2,true,null,null,'aviso',true,1)", [id, sub]);
  await db.query("insert into hub_convivencia (user_id, estado) values ($1, 'virou')", [id]);
  return id;
}

beforeAll(async () => {
  db = await bancoComConvivencia();
});
beforeEach(async () => {
  await db.exec("delete from auth.users; delete from pools_daqui; delete from nicks_com_permissao; insert into nicks_com_permissao values ('chefe_teste')");
  await um("select public.usar_cadastro('public.gravar_cadastro_daqui')");
  ana = await virada("ana_teste", P);
  bia = await virada("bia_teste", Q);
  azul = await um("insert into pools_daqui (nome) values ('Azul') returning id");
  verde = await um("insert into pools_daqui (nome) values ('Verde') returning id");
  await db.query("update perfis set pool_id = $1", [azul]);
});

it("a migração é a mesma nos dois sistemas", () => expect(migracaoDoCadastro("sistema-a")).toBe(migracaoDoCadastro("sistema-b")));

describe("o Hub ainda não manda: nada é tocado", () => {
  it.each<[string, unknown]>([
    ["não manda em nenhum", { versao: 9, nick: NAO, pool: NAO }],
    ["resposta nula", null],
    ["lista vazia", {}],
    ["sem número", { nick: nick("outro_nick"), pool: { manda: true, situacao: "sem_pool" } }],
    ["número que não é número", { versao: "9", nick: nick("outro_nick"), pool: NAO }],
    ["'manda' que não é verdadeiro de verdade", { versao: 9, nick: { manda: "true", valor: "outro_nick" }, pool: { manda: 1, situacao: "sem_pool" } }],
    ["manda no nick, sem dizer qual", { versao: 9, nick: { manda: true }, pool: NAO }],
    ["manda na pool, sem situação", { versao: 9, nick: NAO, pool: { manda: true } }],
    ["situação que não é da lista", { versao: 9, nick: NAO, pool: { manda: true, situacao: "apagar" } }],
    ["'tem', sem identificador", { versao: 9, nick: NAO, pool: { manda: true, situacao: "tem", ref: "" } }],
  ])("%s", async (_nome, cadastro) => {
    expect(await aplicar(cadastro)).toBe("nao_manda");
    expect(await perfil()).toEqual({ nick: "ana_teste", pool: "Azul" });
    expect(await daConta()).toMatchObject({ virou: true, usa: true, usa_pool: true, nick_do_hub: false, pool_do_hub: false });
  });
});

describe("aplicar", () => {
  it("nick e pool juntos; e diz quem passou a mandar em cada um", async () => {
    expect(await aplicar({ versao: 10, nick: nick("ana_nova"), pool: pool(verde) })).toBe("aplicado");
    expect(await perfil()).toEqual({ nick: "ana_nova", pool: "Verde" });
    expect(await daConta()).toMatchObject({ nick_do_hub: true, pool_do_hub: true, situacao: "aplicado" });
    expect(await perfil(bia)).toEqual({ nick: "bia_teste", pool: "Azul" });
  });
  it("só a pool, ou só o nick: o outro continua daqui", async () => {
    expect(await aplicar({ versao: 10, nick: NAO, pool: pool(verde) })).toBe("aplicado");
    expect([await perfil(), await daConta()]).toMatchObject([{ nick: "ana_teste", pool: "Verde" }, { nick_do_hub: false, pool_do_hub: true }]);
    expect(await aplicar({ versao: 11, nick: nick("ana_nova"), pool: NAO })).toBe("aplicado");
    expect([await perfil(), await daConta()]).toMatchObject([{ nick: "ana_nova", pool: "Verde" }, { nick_do_hub: true, pool_do_hub: false }]);
  });
  it("sem pool, escolhido no Hub: tira", async () => {
    expect(await aplicar({ versao: 10, nick: NAO, pool: { manda: true, situacao: "sem_pool", por_dono: true } })).toBe("aplicado");
    expect((await perfil()).pool).toBeNull();
  });
  it("tudo ou nada: qualquer recusa deixa o nick e a pool como estavam, com o motivo", async () => {
    const casos: [string, unknown][] = [
      ["nick_repetido", { nick: nick("BIA_teste"), pool: pool(verde) }],
      ["nick_reservado", { nick: nick("Chefe_Teste"), pool: pool(verde) }],
      ["pool_sem_par", { nick: nick("ana_nova"), pool: { manda: true, situacao: "sem_par" } }],
      ["pool_nao_existe", { nick: nick("ana_nova"), pool: pool("dddddddd-dddd-4ddd-8ddd-dddddddddddd") }],
      ["pool_nao_existe", { nick: nick("ana_nova"), pool: pool("nao-e-uuid") }],
    ];
    for (const [i, [motivo, c]] of casos.entries()) {
      expect(await aplicar({ versao: 10 + i, ...(c as object) }), motivo).toBe(motivo);
      expect(await perfil(), motivo).toEqual({ nick: "ana_teste", pool: "Azul" });
      expect((await daConta()).situacao).toBe(motivo);
    }
    // Resolvido aqui, o mesmo número ainda serve: ele não tinha sido aplicado.
    await db.query("insert into pools_daqui (id, nome) values ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Nova')");
    expect(await aplicar({ versao: 13, nick: nick("ana_nova"), pool: pool("dddddddd-dddd-4ddd-8ddd-dddddddddddd") })).toBe("aplicado");
    expect(await perfil()).toEqual({ nick: "ana_nova", pool: "Nova" });
  });
  it("quem cuida de uma pool: só muda se foi um dono que escolheu; a mesma pool passa", async () => {
    await db.query("update perfis set cuida_da_pool = true where id = $1", [ana]);
    expect(await aplicar({ versao: 10, nick: nick("ana_nova"), pool: pool(verde, false) })).toBe("precisa_de_dono");
    expect(await perfil()).toEqual({ nick: "ana_teste", pool: "Azul" });
    expect(await aplicar({ versao: 11, nick: nick("ana_nova"), pool: pool(azul, false) })).toBe("aplicado");
    expect(await aplicar({ versao: 12, nick: nick("ana_nova"), pool: pool(verde, true) })).toBe("aplicado");
    expect((await perfil()).pool).toBe("Verde");
  });
  it("o índice único é a última palavra, mesmo se a função do sistema não olhar antes", async () => {
    await db.exec(`create or replace function public.gravar_sem_olhar(p_user uuid, a boolean, p_nick text, b boolean, p_pool text, c boolean) returns text language plpgsql set search_path = public as $$
      begin update perfis set pool_id = p_pool::uuid where id = p_user; update perfis set nick = p_nick where id = p_user; return 'aplicado'; end $$; revoke execute on function public.gravar_sem_olhar(uuid, boolean, text, boolean, text, boolean) from public`);
    await um("select public.usar_cadastro('public.gravar_sem_olhar')");
    expect(await aplicar({ versao: 10, nick: nick("bia_teste"), pool: pool(verde) })).toBe("nick_repetido");
    expect(await perfil()).toEqual({ nick: "ana_teste", pool: "Azul" });
  });
  it("função do sistema que responde fora do combinado: erro, e nada fica", async () => {
    await db.exec(`create or replace function public.gravar_estranho(p_user uuid, a boolean, p_nick text, b boolean, p_pool text, c boolean) returns text language plpgsql set search_path = public as $$
      begin update perfis set nick = p_nick where id = p_user; return 'talvez'; end $$; revoke execute on function public.gravar_estranho(uuid, boolean, text, boolean, text, boolean) from public`);
    await um("select public.usar_cadastro('public.gravar_estranho')");
    await expect(aplicar({ versao: 10, nick: nick("ana_nova"), pool: NAO })).rejects.toThrow(/não é do combinado/);
    expect((await perfil()).nick).toBe("ana_teste");
  });
});

describe("a conta sem perfil, e a pool que sai", () => {
  it("conta virada sem linha no perfil: responde 'sem_perfil', e não 'aplicado'; com o perfil criado, o mesmo número entra", async () => {
    const c = { versao: 10, nick: nick("ana_nova"), pool: pool(verde) };
    await db.query("delete from perfis where id = $1", [ana]);
    for (const x of [c, { ...c, nick: NAO }, { ...c, pool: NAO }]) expect(await aplicar(x)).toBe("sem_perfil");
    expect(await um("select count(*)::int from perfis where id = $1", [ana])).toBe(0);
    expect((await daConta()).situacao).toBe("sem_perfil");
    await db.query("insert into perfis (id, nick) values ($1, 'ana_teste')", [ana]);
    expect(await aplicar(c)).toBe("aplicado");
    expect(await perfil()).toEqual({ nick: "ana_nova", pool: "Verde" });
  });
  it("excluir uma pool: não, se o Hub manda em alguém dela, nem se há gente; vazia, sai", async () => {
    const excluir = (p: string) => servidor<string>("select public.excluir_pool_daqui($1)", [p]);
    await aplicar({ versao: 10, nick: NAO, pool: pool(verde) }); // o Hub manda na pool da ana
    expect([await excluir(verde), await excluir(azul)]).toEqual(["manda_o_hub", "tem_gente"]); // na azul está a bia, que é daqui
    await db.query("update perfis set pool_id = null where id = $1", [bia]);
    expect([await excluir(azul), await excluir(azul)]).toEqual(["excluida", "nao_existe"]);
    expect((await perfil()).pool).toBe("Verde");
    for (const papel of ["anon", "authenticated"]) expect(await um("select has_function_privilege($1, 'public.excluir_pool_daqui(uuid)', 'execute')", [papel])).toBe(false);
  });
});

describe("ordem e repetição", () => {
  it("o repetido não grava de novo; o atrasado não passa por cima", async () => {
    await aplicar({ versao: 10, nick: nick("ana_nova"), pool: pool(verde) });
    await db.query("update perfis set pool_id = $2 where id = $1", [ana, azul]); // alguém mexeu por fora
    expect(await aplicar({ versao: 10, nick: nick("ana_nova"), pool: pool(verde) })).toBe("aplicado");
    expect((await perfil()).pool).toBe("Azul");
    expect(await aplicar({ versao: 9, nick: nick("ana_velha"), pool: pool(verde) })).toBe("antigo");
    expect((await perfil()).nick).toBe("ana_nova");
    expect(await aplicar({ versao: 11, nick: nick("ana_nova"), pool: pool(verde) })).toBe("aplicado"); // "Mandar de novo"
    expect((await perfil()).pool).toBe("Verde");
  });
  it("o Hub deixou de mandar: os campos voltam a ser daqui, com o valor que têm, e uma resposta atrasada não os toma de volta", async () => {
    await aplicar({ versao: 10, nick: nick("ana_nova"), pool: pool(verde) });
    expect(await aplicar({ versao: 12, nick: NAO, pool: NAO })).toBe("nao_manda");
    expect(await daConta()).toMatchObject({ nick_do_hub: false, pool_do_hub: false });
    expect(await perfil()).toEqual({ nick: "ana_nova", pool: "Verde" });
    expect(await aplicar({ versao: 11, nick: nick("ana_tarde"), pool: pool(azul) })).toBe("antigo");
    expect(await perfil()).toEqual({ nick: "ana_nova", pool: "Verde" });
  });
});

describe("quem o Hub não alcança", () => {
  it("quem não virou, foi retirado aqui, ou é de outra pessoa do Hub: nada muda", async () => {
    const c = { versao: 10, nick: nick("ana_nova"), pool: pool(verde) };
    expect(await aplicar(c, ana, Q)).toBe("ainda_nao_virou");
    for (const estado of ["liberado", "fora"]) {
      await db.query("update hub_convivencia set estado = $2 where user_id = $1", [bia, estado]);
      expect(await aplicar(c, bia, Q), estado).toBe("ainda_nao_virou");
    }
    await um("select public.retirar_local($1)", [ana]);
    expect(await aplicar(c)).toBe("ainda_nao_virou");
    expect([await perfil(), await perfil(bia)]).toEqual([{ nick: "ana_teste", pool: "Azul" }, { nick: "bia_teste", pool: "Azul" }]);
  });
  it("a conta passou a outra pessoa do Hub: o número da anterior não conta", async () => {
    await aplicar({ versao: 50, nick: nick("ana_nova"), pool: pool(verde) });
    const R = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    expect(await um("select public.gravar_estado_do_hub($1,$2,true,null,null,'aviso',true,2)", [ana, R])).toBe("gravado");
    expect(await aplicar({ versao: 7, nick: nick("rui_teste"), pool: pool(azul) }, ana, R)).toBe("aplicado");
    expect(await perfil()).toEqual({ nick: "rui_teste", pool: "Azul" });
  });
});

describe("sair do grupo e voltar", () => {
  const voltar = () => db.query("update hub_convivencia set estado = 'virou' where user_id = $1", [ana]);
  it("na saída o sistema volta a mandar, e na volta nada do que o Hub guardava entra antes de ele saber", async () => {
    await aplicar({ versao: 10, nick: nick("ana_nova"), pool: pool(verde) });
    expect(await aDizer()).toBeUndefined();
    expect(await um("select public.tirar_do_grupo($1,'ativa')", [ana])).toBe("login_de_sempre");
    expect(await perfil()).toEqual({ nick: "ana_nova", pool: "Verde" }); // fica o último valor
    expect(await daConta()).toMatchObject({ virou: false, nick_do_hub: false, pool_do_hub: false });
    expect(await aDizer()).toBe(P);
    await db.query("update perfis set pool_id = $2 where id = $1", [ana, azul]); // o time daqui mudou
    await voltar();
    expect(await daConta()).toMatchObject({ virou: false }); // o Hub não copia nem manda enquanto não souber
    expect(await aplicar({ versao: 11, nick: nick("ana_nova"), pool: pool(verde) })).toBe("falta_dizer_saida");
    await servidor("select public.saida_dita($1, 20)", [P]);
    expect(await aDizer()).toBeUndefined();
    // Uma resposta que saiu do Hub antes de ele saber da saída.
    expect(await aplicar({ versao: 11, nick: nick("ana_nova"), pool: pool(verde) })).toBe("antigo");
    expect(await aplicar({ versao: 20, nick: nick("ana_nova"), pool: pool(verde) })).toBe("aplicado"); // e sem gravar: é o limite
    expect((await perfil()).pool).toBe("Azul");
    expect(await aplicar({ versao: 21, nick: nick("ana_nova"), pool: pool(verde) })).toBe("aplicado"); // o que veio depois vale
    expect((await perfil()).pool).toBe("Verde");
  });
  it("também quando o Hub nunca tinha mandado nada, e quando a saída é pelo painel", async () => {
    await db.query("update hub_convivencia set estado = 'fora' where user_id = $1", [ana]);
    expect(await aDizer()).toBe(P);
    await db.query("update hub_convivencia set estado = 'liberado' where user_id = $1", [bia]);
    expect(await servidor("select count(*)::int from public.saidas_por_dizer()")).toBe(2);
    expect(await servidor("select public.saidas_por_dizer($1)", [Q])).toBe(Q);
  });
});

describe("ligar e desligar", () => {
  it("sem dizer quem grava, ou desligado: 'não uso', e nada muda. Sem usar pool: só o nick, e a falta de par não atrapalha", async () => {
    const c = { versao: 10, nick: nick("ana_nova"), pool: { manda: true, situacao: "sem_par" } };
    expect(await um("select public.usar_cadastro(null)")).toBe("desligado");
    expect([await aplicar(c), await perfil(), (await daConta()).usa]).toEqual(["nao_usa", { nick: "ana_teste", pool: "Azul" }, false]);
    await um("select public.usar_cadastro('public.gravar_cadastro_daqui', false)");
    expect(await aplicar({ versao: 9, nick: NAO, pool: pool(verde) })).toBe("nao_usa");
    expect(await aplicar(c)).toBe("aplicado");
    expect([await perfil(), await daConta()]).toMatchObject([{ nick: "ana_nova", pool: "Azul" }, { usa_pool: false, nick_do_hub: true, pool_do_hub: false }]);
  });
  it("desligar, mudar aqui e religar: o mesmo número grava de novo, e só uma vez", async () => {
    const c = { versao: 10, nick: nick("ana_nova"), pool: pool(verde) };
    await aplicar(c);
    await um("select public.usar_cadastro(null)");
    await db.query("update perfis set nick = 'ana_daqui', pool_id = $2 where id = $1", [ana, azul]);
    await um("select public.usar_cadastro('public.gravar_cadastro_daqui')");
    expect([await perfil(), await daConta()]).toMatchObject([{ nick: "ana_daqui", pool: "Azul" }, { nick_do_hub: false, pool_do_hub: false }]); // religar, sozinho, não muda nada
    expect(await aplicar({ ...c, versao: 9 })).toBe("antigo");
    expect(await aplicar(c)).toBe("aplicado");
    expect([await perfil(), await daConta()]).toMatchObject([{ nick: "ana_nova", pool: "Verde" }, { nick_do_hub: true, pool_do_hub: true }]);
    await db.query("update perfis set pool_id = $2 where id = $1", [ana, azul]);
    expect([await aplicar(c), (await perfil()).pool]).toEqual(["aplicado", "Azul"]); // de novo um repetido comum: não grava
  });
  it("religado, e o sistema recusa: diz a recusa, e não 'aplicado'", async () => {
    const c = { versao: 10, nick: nick("ana_nova"), pool: pool(verde) };
    await aplicar(c);
    await um("select public.usar_cadastro(null)");
    await db.query("update perfis set nick = 'ana_daqui' where id = $1", [ana]);
    await db.query("update perfis set nick = 'ana_nova' where id = $1", [bia]); // outra pessoa ficou com o nick
    await um("select public.usar_cadastro('public.gravar_cadastro_daqui')");
    for (let i = 0; i < 2; i++) expect(await aplicar(c)).toBe("nick_repetido");
    await db.query("update perfis set nick = 'bia_teste' where id = $1", [bia]);
    expect([await aplicar(c), (await perfil()).nick]).toEqual(["aplicado", "ana_nova"]);
  });
  it("a pool passou a contar depois: o mesmo número a grava", async () => {
    await um("select public.usar_cadastro('public.gravar_cadastro_daqui', false)");
    const c = { versao: 10, nick: nick("ana_nova"), pool: pool(verde) };
    expect([await aplicar(c), (await perfil()).pool]).toEqual(["aplicado", "Azul"]);
    await um("select public.usar_cadastro('public.gravar_cadastro_daqui')");
    expect([await aplicar(c), (await perfil()).pool, (await daConta()).pool_do_hub]).toEqual(["aplicado", "Verde", true]);
  });
  it("recusa função que não existe, com outros parâmetros, ou que qualquer pessoa logada pudesse chamar pela API", async () => {
    await expect(um("select public.usar_cadastro('public.nao_existe')")).rejects.toThrow(/NÃO LIGADO: a função não existe/);
    await expect(um("select public.usar_cadastro('public.nick_serve_aqui')")).rejects.toThrow(/NÃO LIGADO: a função não existe/);
    await db.exec("create or replace function public.gravar_aberta(uuid, boolean, text, boolean, text, boolean) returns text language sql as $$ select 'aplicado' $$; grant execute on function public.gravar_aberta(uuid, boolean, text, boolean, text, boolean) to authenticated");
    await expect(um("select public.usar_cadastro('public.gravar_aberta')")).rejects.toThrow(/qualquer pessoa poderia chamar/);
    expect(await aplicar({ versao: 10, nick: nick("ana_nova"), pool: NAO })).toBe("aplicado"); // continua a de antes
  });
  it("recusa a função em que ainda falta escrever uma conferência", async () => {
    await db.exec("create or replace function public.gravar_pela_metade(uuid, boolean, text, boolean, text, boolean) returns text language plpgsql as $$ begin /* FALTA ADAPTAR */ return 'aplicado'; end $$; revoke execute on function public.gravar_pela_metade(uuid, boolean, text, boolean, text, boolean) from public, anon, authenticated");
    await expect(um("select public.usar_cadastro('public.gravar_pela_metade')")).rejects.toThrow(/NÃO LIGADO: a função ainda tem "FALTA ADAPTAR"/);
  });
  it("ninguém logado chama nada daqui, nem a função que grava; a chave do servidor não chama a que grava nem liga e desliga", async () => {
    const pode = async (papel: string, f: string) => um<boolean>("select bool_or(has_function_privilege($1, oid, 'execute')) from pg_proc where proname = $2", [papel, f]);
    for (const f of ["aplicar_cadastro", "saidas_por_dizer", "saida_dita", "cadastro_da_conta", "usar_cadastro", "gravar_cadastro_daqui", "nick_serve_aqui"]) for (const papel of ["anon", "authenticated"]) expect(await pode(papel, f), `${papel} ${f}`).toBe(false);
    for (const f of ["usar_cadastro", "gravar_cadastro_daqui"]) expect(await pode("service_role", f), f).toBe(false);
  });
});
