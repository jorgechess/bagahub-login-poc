// O pacote de padrao/ contra o que já foi testado, e o que é só dele. Os testes da prova rodam sobre ele em os-mesmos.*.test.ts, e os
// três sistemas inventados, do começo ao fim, em tres-sistemas.test.ts.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SOBE_UM_BANCO, bancoSemMigracao, migracao, migracaoDaConvivencia, migracaoDoCadastro, migracaoDoVigia } from "../sql/apoio.ts";
import { DOMINIO_DO_HUB, conteudo, diagnosticar, doPadrao, embaralhada, estrutura, mundo, type Mundo } from "./mundos.ts";

const K = embaralhada("K");
const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** Corpo sem comentário nem espaço, com o esquema trocado: o que sobra é a lógica. */
const logica = (s: string) => s.replace(/--[^\n]*/g, "").replace(/\bpublic\./g, "hub_login.").replace(/\s+/g, " ").trim();
interface Funcao { nome: string; corpo: string; resto: string; busca: string }
async function funcoes(db: PGlite, esquema: string): Promise<Map<string, Funcao>> {
  const r = await db.query<Funcao>(`select proname nome, prosrc corpo, concat_ws(' ', pg_get_function_identity_arguments(oid), pg_get_function_arguments(oid), pg_get_function_result(oid), provolatile, prosecdef, proisstrict) resto, array_to_string(proconfig, ',') busca
    from pg_proc where pronamespace = '${esquema}'::regnamespace`);
  return new Map(r.rows.map((f) => [f.nome, { ...f, corpo: logica(f.corpo), resto: f.resto.replace(/\bpublic\./g, "hub_login.") }]));
}
const tabelas = async (db: PGlite, esquema: string) =>
  (await db.query<{ x: string }>(`
    select concat_ws(' ', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) x from pg_attribute a join pg_class c on c.oid = a.attrelid left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum where c.relnamespace = '${esquema}'::regnamespace and c.relkind = 'r' and a.attnum > 0
    union all select concat_ws(' ', conrelid::regclass, pg_get_constraintdef(oid)) from pg_constraint where connamespace = '${esquema}'::regnamespace and conrelid <> 0
    union all select pg_get_triggerdef(t.oid) from pg_trigger t where not tgisinternal
    union all select concat_ws(' ', 'rls', relname, relrowsecurity) from pg_class where relnamespace = '${esquema}'::regnamespace and relkind = 'r' `)).rows.map((l) => l.x.replace(/\b(public|hub_login)\./g, "")).sort();

describe("o pacote é o SQL já testado", () => {
  let prova: PGlite;
  let m: Mundo;
  beforeAll(async () => {
    prova = await bancoSemMigracao();
    await prova.exec(migracao("sistema-a") + migracaoDaConvivencia() + migracaoDoVigia("sistema-a") + migracaoDoCadastro("sistema-a"));
    m = await mundo("liga");
    expect(await m.instalar()).toBeNull();
  });

  // ESTA É A LISTA do que mudou na lógica. O porquê de cada uma está em padrao/LEIA.md ("O que mudou em relação à prova").
  const MUDARAM = ["acesso_valido", "existe_conta", "guardar_credencial", "liberar_para_o_hub", "limpar_sessoes_antigas", "registrar_conta_do_hub", "sessao_nao_e_de_sempre", "tirar_entrada_social"];
  const NOVAS = ["achar_conta", "conferir_instalacao", "configurar", "endereco_reservado", "ensaio_a_seco", "nome_da_conta", "por_trava", "tirar_trava", "travas"];
  it("função por função: o corpo, os parâmetros e o poder são os mesmos, menos nas oito da lista", async () => {
    const [de, para] = [await funcoes(prova, "public"), await funcoes(m.db, "hub_login")];
    expect([...de.keys()].filter((n) => !para.has(n)).sort()).toEqual(["excluir_pool_daqui", "gancho_antes_de_criar", "gravar_cadastro_daqui", "nick_serve_aqui"]); // menos o gancho, são o modelo: cada sistema escreve as dele
    expect([...para.keys()].filter((n) => !de.has(n)).sort()).toEqual(NOVAS);
    expect([...de].filter(([n, f]) => para.has(n) && para.get(n)!.corpo !== f.corpo).map(([n]) => n).sort()).toEqual(MUDARAM);
    expect([...de].filter(([n, f]) => para.has(n) && para.get(n)!.resto !== f.resto).map(([n]) => n)).toEqual([]);
  });
  it("tabela por tabela: colunas, limites, gatilhos e RLS são os mesmos, menos as de exemplo e a de configuração", async () => {
    const deExemplo = /\b(perfis|registros|linha_de_base|pools_daqui|nicks_com_permissao)\b/;
    const [de, para] = [await tabelas(prova, "public"), await tabelas(m.db, "hub_login")];
    expect(para.filter((x) => !/hub_config|ao_trocar_email/.test(x))).toEqual(de.filter((x) => !deExemplo.test(x)));
  });
  it("toda função procura nomes só no próprio esquema, e a pasta temporária vem por último", async () => {
    for (const f of (await funcoes(m.db, "hub_login")).values()) if (!/^(nega|amr_tem_oauth|nasceu_pelo_login_antigo|vigia_dia)$/.test(f.nome)) expect(f.busca, f.nome).toMatch(/^search_path=(hub_login|pg_catalog), pg_temp/);
  });

  it("quem pode chamar o quê: cada papel tem exatamente a lista dele", async () => {
    const pode = async (papel: string) => (await m.linhas<{ n: string }>("select proname n from pg_proc where pronamespace = 'hub_login'::regnamespace and has_function_privilege($1, oid, 'execute') order by 1", [papel])).map((l) => l.n);
    const fora = ["vigia_de_fora", "vigia_de_fora_avisou", "vigia_de_fora_dia", "vigia_de_fora_esquecer", "vigia_sinal"];
    expect(await pode("anon")).toEqual(fora);
    expect(await pode("authenticated")).toEqual(["acesso_valido", "eh_do_time", "reserva_ligada", ...fora].sort());
    expect(await pode("supabase_auth_admin")).toEqual(["gancho_token", "guardar_credencial", "identidade_mudou", "nega", "vigiar_identidades"]);
    const servidor = await pode("service_role");
    // Só pelo painel do banco: nem a chave do servidor.
    for (const f of ["configurar", "ensaio_a_seco", "por_trava", "tirar_trava", "travas", "conferir_instalacao", "autorizar_time_pelo_painel", "vigia_nova_chave", "gancho_token", "marcar_no_auth", "tirar_identidade"]) expect(servidor, f).not.toContain(f);
    const t = await m.linhas<{ x: string }>(`select g.rolname || ' ' || c.relname || ' ' || p x from pg_class c, unnest(array['select','insert','update','delete']) p, pg_roles g
      where c.relnamespace = 'hub_login'::regnamespace and c.relkind = 'r' and g.rolname in ('anon','authenticated','service_role','supabase_auth_admin') and has_table_privilege(g.oid, c.oid, p) order by 1`);
    expect(t.map((l) => l.x)).toEqual(["authenticated hub_estado select", "service_role hub_estado select", "service_role hub_reserva select", "service_role hub_reserva update"]);
  });
});

describe("a instalação para, e não deixa resto", SOBE_UM_BANCO, () => {
  const casos: [string, string, RegExp][] = [
    ["o esquema já existe", "create schema hub_login", /já existe neste banco/],
    ["a prova está no banco", "create table public.hub_estado (x int)", /prova de conceito/],
    ["já há conta ligada a custom:hub", "insert into auth.users (email) values ('zoe@correio.test'); insert into auth.identities (user_id, provider, provider_id) select id, 'custom:hub', 'x' from auth.users where email like 'zoe%'", /já há 1 conta/],
    ["quem instala não vê todas as contas", "alter role instalador nobypassrls", /não vê todas as contas/],
    ["quem instala não pode bloquear", "revoke update on auth.users from instalador", /não pode gravar o bloqueio/],
    ["quem instala não pode criar gatilho", "revoke trigger on auth.identities from instalador", /não consegui criar os gatilhos/],
    ["há um gatilho com o nosso nome", "create function public.x() returns trigger language plpgsql as $$ begin return new; end $$; create trigger hub_guardar_credencial before update on auth.users for each row execute function public.x()", /não consegui criar os gatilhos/],
    ["algo desliga os gatilhos", "alter role instalador set session_replication_role = 'replica'; grant set on parameter session_replication_role to instalador; set session_replication_role = 'replica'", /INSTALAÇÃO PARADA/],
  ];
  it.each(casos)("%s", async (_nome, antes, erro) => {
    const m = await mundo("liga");
    await m.conta("ana", { senha: K });
    await m.db.exec(antes);
    const foto = [await estrutura(m.db), await conteudo(m.db)];
    expect(await m.instalar()).toMatch(erro);
    expect([await estrutura(m.db), await conteudo(m.db)]).toEqual(foto);
  });
  it("instalar duas vezes: a segunda para, e a primeira continua inteira", async () => {
    const m = await mundo("liga");
    expect(await m.instalar()).toBeNull();
    const foto = await estrutura(m.db);
    expect(await m.instalar()).toMatch(/já está instalado/);
    expect(await estrutura(m.db)).toEqual(foto);
  });
});

describe("os dados do sistema", SOBE_UM_BANCO, () => {
  const configurar = (m: Mundo, ...a: (string | null)[]) => m.painel<Record<string, unknown>>(`select hub_login.configurar(${a.map((_, i) => `$${i + 1}`).join(",")})`, a);
  it("nome numa coluna: acha pelo nome inteiro, sem diferenciar maiúsculas; repetido e parecido não acham", async () => {
    const m = await mundo("clube");
    const ana = await m.conta("Ana_Um", { senha: K });
    const semNick = await m.conta("sem_nick", { senha: K });
    await m.db.query("delete from socios where id = $1", [semNick]);
    await m.instalar();
    expect(await m.servidor("achar_conta", "ana_um")).toEqual({}); // ainda não configurado: não acha, e não dá erro
    expect(await m.servidor("nome_da_conta", ana)).toBeNull();
    expect(await configurar(m, "c", DOMINIO_DO_HUB, "coluna", "public.socios", "id", "nick")).toEqual({ contas: 2, nomes_repetidos: 0, sem_nome: 1, contas_no_dominio_do_hub: true });
    expect(await m.servidor("achar_conta", "ana_um")).toEqual({ conta: ana, nome: "Ana_Um" });
    for (const x of ["ana", "ana%", "", "' or 1=1 --"]) expect(await m.servidor("achar_conta", x), x).toEqual({});
    await m.db.exec("drop index public.socios_nick");
    await m.conta("ANA_UM", { senha: K, email: "outra@correio.test" });
    expect(await m.servidor("achar_conta", "ana_um")).toEqual({ repetido: true });
    expect(await m.servidor("existe_conta", "ana_um", "nada@x.test")).toBe(true);
    expect(await configurar(m, "c", DOMINIO_DO_HUB, "coluna", "public.socios", "id", "nick")).toMatchObject({ nomes_repetidos: 2 });
  });
  it("nome no e-mail interno: quem tem e-mail de verdade aparece com ele inteiro; nome no e-mail: o e-mail", async () => {
    const m = await mundo("clube");
    const ana = await m.conta("ana", { senha: K });
    const chefe = await m.conta("chefe", { senha: K, email: "Chefe@correio.test" });
    await m.instalar();
    await configurar(m, "c", DOMINIO_DO_HUB, "email_interno");
    expect(await m.servidor("achar_conta", "ANA")).toEqual({ conta: ana, nome: "ana" });
    expect(await m.servidor("achar_conta", "chefe")).toEqual({}); // o nome dele no Hub não prova que esta conta é dele
    expect(await m.servidor("achar_conta", "chefe@correio.test")).toEqual({ conta: chefe, nome: "Chefe@correio.test" });
    await configurar(m, "c", DOMINIO_DO_HUB, "email");
    expect(await m.servidor("achar_conta", "ana")).toEqual({});
    expect(await m.servidor("nome_da_conta", ana)).toBe(`ana@${DOMINIO_DO_HUB}`);
    // A checagem de colisão, com e sem a conta que o time quer confirmar.
    expect(await m.servidor("existe_conta", "x", `ANA@${DOMINIO_DO_HUB}`)).toBe(true);
    expect(await m.servidor("existe_conta", "x", `ana@${DOMINIO_DO_HUB}`, ana)).toBe(false);
    expect(await m.servidor("existe_conta", "x", `ana@${DOMINIO_DO_HUB}`, chefe)).toBe(true);
    expect(await m.servidor("existe_conta", "x", "ninguem@x.test")).toBe(false);
  });
  it("recusa o que está errado, e recusa mudar depois que alguém foi aberto", async () => {
    const m = await mundo("clube");
    const ana = await m.conta("ana", { senha: K });
    await m.instalar();
    for (const [a, erro] of [
      [["A B", "x.test", "email"], /código do sistema/], [["a", "@x.test", "email"], /domínio interno/], [["a", "x.test", "nick"], /o nome vem de/], [["a", "x.test", "coluna", "public.nao_existe", "id", "nick"], /tabela não existe/],
      [["a", "x.test", "coluna", "public.socios", "nick", "nick"], /não é uuid/], [["a", "x.test", "coluna", "public.socios", "id", "nick; drop table x"], /coluna do nome/],
    ] as [string[], RegExp][]) await expect(configurar(m, ...a)).rejects.toThrow(erro);
    await configurar(m, "c", DOMINIO_DO_HUB, "email");
    await m.servidor("liberar_para_o_hub", ana);
    await expect(configurar(m, "d", "outro.test", "email")).rejects.toThrow(/já há gente aberta/);
  });
});

describe("a trava, tabela por tabela", SOBE_UM_BANCO, () => {
  it("põe só na tabela dita, não liga a RLS, diz quando não serve, e sai", async () => {
    const m = await mundo("liga");
    await m.db.exec("create table public.aberta (dono uuid, texto text)");
    await m.instalar();
    const foto = await estrutura(m.db);
    const por = (t: string) => m.painel<string>("select hub_login.por_trava($1)", [t]);
    expect(await por("public.aberta")).toBe("sem_rls");
    for (const t of ["public.nao_existe", "public.resumo", "auth.users", "hub_login.hub_estado"]) expect(await por(t), t).toBe("nao_e_tabela");
    expect(await estrutura(m.db)).toEqual(foto);
    expect(await por("public.partidas")).toBe("posta");
    expect(await por("public.partidas")).toBe("ja_tinha");
    expect((await estrutura(m.db)).filter((x) => !foto.includes(x))).toEqual(["regra public partidas hub_login_trava RESTRICTIVE {authenticated} ALL ( SELECT hub_login.acesso_valido() AS acesso_valido)"]);
    expect(await m.linhas("select * from hub_login.travas()")).toEqual([{ tabela: "public.membros", situacao: "sem_trava" }, { tabela: "public.aberta", situacao: "sem_rls" }, { tabela: "public.partidas", situacao: "com_trava" }]);
    expect(await m.painel("select hub_login.tirar_trava('public.partidas')")).toBe("tirada");
    expect(await m.painel("select hub_login.tirar_trava('public.partidas')")).toBe("nao_tinha");
    expect(await estrutura(m.db)).toEqual(foto);
  });
});

/** Os blocos de comando de um .md, sem o ">" da citação. */
const comandos = (arquivo: string) => [...doPadrao(arquivo).replace(/^>[ \t]?/gm, "").matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]!);

it("permissão só de gravar, ou só em algumas colunas: a tabela aparece nas duas listas", SOBE_UM_BANCO, async () => {
  const m = await mundo("liga");
  await m.db.exec(`set role instalador;
    create table public.so_coluna (dono uuid, texto text); revoke all on public.so_coluna from anon, authenticated; grant select (texto) on public.so_coluna to authenticated;
    create table public.so_grava (dono uuid, texto text); revoke all on public.so_grava from anon, authenticated; grant insert on public.so_grava to anon;
    create table public.so_apaga (dono uuid); revoke all on public.so_apaga from anon, authenticated; grant delete on public.so_apaga to authenticated;
    create table public.so_servidor (dono uuid); revoke all on public.so_servidor from anon, authenticated; reset role`);
  expect((await diagnosticar(m.db)).find((l) => l.item === "tabelas_sem_rls")!.medida).toBe("3: public.so_apaga, public.so_coluna, public.so_grava");
  await m.instalar();
  expect((await m.linhas<{ tabela: string; situacao: string }>("select * from hub_login.travas()")).filter((l) => l.situacao === "sem_rls").map((l) => l.tabela)).toEqual(["public.so_apaga", "public.so_coluna", "public.so_grava"]);
});

it("banco ocupado: a instalação diz que parou, e não deixa resto", SOBE_UM_BANCO, async () => {
  const m = await mundo("liga");
  const foto = await estrutura(m.db);
  // Uma conexão só não espera por ninguém: aqui o banco faz de conta que a espera venceu.
  const sql = doPadrao("2-instalar.sql");
  const ocupado = sql.replace(/lock table auth\.users, auth\.identities in [a-z ]+ mode;/, "raise lock_not_available;");
  expect(ocupado).not.toBe(sql);
  expect(await m.instalar(ocupado)).toMatch(/INSTALAÇÃO PARADA: o banco está ocupado/);
  expect(await estrutura(m.db)).toEqual(foto);
});

describe("os comandos do LEIA", SOBE_UM_BANCO, () => {
  const bloco = (trecho: string) => comandos("LEIA.md").find((c) => c.includes(trecho))!;
  async function comAlguem() {
    const m = await mundo("liga");
    const ana = await m.conta("ana", { senha: K });
    await m.instalar();
    await m.painel("select hub_login.configurar('l', $1, 'email')", [DOMINIO_DO_HUB]);
    await m.servidor("gravar_estado_do_hub", ana, P, true, null, null, "aviso", true, 1);
    return { m, ana };
  }
  it("toda função que ele cita existe no pacote", async () => {
    const { m } = await comAlguem();
    const nomes = new Set([...doPadrao("LEIA.md").matchAll(/hub_login\.([a-z_]+)\(/g)].map((x) => x[1]!));
    expect(nomes.size).toBeGreaterThan(10);
    const ha = await funcoes(m.db, "hub_login");
    expect([...nomes].filter((n) => !ha.has(n))).toEqual([]);
  });
  it("os do time funcionam como estão escritos", async () => {
    const { m, ana } = await comAlguem();
    const rodar = (c: string) => m.db.exec(`set role instalador; ${c.replaceAll("<conta>", ana)}; reset role`);
    await rodar(bloco("liberar_para_o_hub"));
    expect(await m.um("select ativo from hub_login.hub_estado")).toBe(false); // retirou e devolveu: espera o Hub confirmar
    const [liga, desliga] = bloco("hub_reserva").trim().split("\n");
    await rodar(liga!);
    expect(await m.um("select hub_login.reserva_ligada()")).toBe(true);
    await rodar(desliga!);
    expect(await m.um("select hub_login.reserva_ligada()")).toBe(false);
    await rodar(bloco("'retirada')").split("\n")[0]!);
    expect(await m.um("select hub_login.situacao_da_conta($1)", [ana])).toBe("nao_liberado");
    await m.servidor("liberar_para_o_hub", ana);
    await m.db.exec("update hub_login.hub_convivencia set estado = 'virou'");
    await rodar(bloco("select user_id, hub_login"));
    expect(await m.um("select hub_login.situacao_da_conta($1)", [ana])).toBe("bloqueada");
  });
  it("pool e nick: a função do modelo, como está escrita, liga, grava os dois ou nenhum, e a desinstalação sai limpa com ela lá", async () => {
    const m = await mundo("clube");
    await m.db.exec("set role instalador; create table public.quadras (id uuid primary key default gen_random_uuid()); alter table public.quadras enable row level security; alter table public.socios add column pool_id uuid, add column mentor boolean not null default false; create table public.reservados (nick text primary key); alter table public.reservados enable row level security; reset role");
    const [ana] = [await m.conta("ana", { senha: K }), await m.conta("bia", { senha: K })];
    const quadra = await m.um<string>("insert into quadras default values returning id");
    const cru = bloco("create function public.gravar_cadastro").replaceAll("tabela_de_perfis", "public.socios").replaceAll("tabela_de_pools", "public.quadras");
    // Primeiro colada como está; depois só sem as marcas, com as travas ainda nulas; e por fim adaptada, como o exemplo ao lado.
    const semMarca = cru.replaceAll("-- FALTA ADAPTAR", "");
    const modelo = semMarca.replace("nick_abre_algo := null;", "nick_abre_algo := exists (select 1 from public.reservados where lower(nick) = lower(p_nick));").replace("cuida_de_outros := null;", "cuida_de_outros := exists (select 1 from public.socios where id = p_conta and mentor);");
    const por = (f: string) => m.db.exec(`set role instalador; ${f.replace("create function", "create or replace function")}; reset role`);
    await por(modelo);
    const foto = await estrutura(m.db);
    await por(cru);
    await m.instalar();
    await m.painel("select hub_login.configurar('c', $1, 'coluna', 'public.socios', 'id', 'nick')", [DOMINIO_DO_HUB]);
    await m.servidor("gravar_estado_do_hub", ana, P, true, null, null, "aviso", true, 1);
    await m.db.query("insert into hub_login.hub_convivencia (user_id, estado) values ($1, 'virou')", [ana]);
    const aplicar = (versao: number, nick: string, ref: string) => m.servidor<string>("aplicar_cadastro", ana, P, JSON.stringify({ versao, nick: { manda: true, valor: nick }, pool: { manda: true, situacao: "tem", ref, por_dono: true } }));
    const dela = () => m.linhas("select nick, pool_id from socios where id = $1", [ana]);
    expect(await aplicar(5, "ana_nova", quadra)).toBe("nao_usa"); // vem parado
    const [liga, soNick, desliga] = bloco("select hub_login.usar_cadastro('public.gravar_cadastro');").trim().split("\n");
    await expect(m.painel(liga!)).rejects.toThrow(/NÃO LIGADO: a função ainda tem "FALTA ADAPTAR"/);
    await por(semMarca);
    await m.painel(liga!);
    await expect(aplicar(5, "ana_nova", quadra)).rejects.toThrow(/a trava 1, do nick, não respondeu/);
    await expect(m.servidor("aplicar_cadastro", ana, P, JSON.stringify({ versao: 5, nick: { manda: false }, pool: { manda: true, situacao: "tem", ref: quadra } }))).rejects.toThrow(/a trava 2, da pool, não respondeu/);
    expect(await dela()).toEqual([{ nick: "ana", pool_id: null }]);
    await por(modelo);
    await m.db.exec("insert into reservados values ('chefe'); update socios set mentor = true where nick = 'ana'");
    expect(await aplicar(5, "Chefe", quadra)).toBe("nick_reservado");
    expect(await m.servidor("aplicar_cadastro", ana, P, JSON.stringify({ versao: 5, nick: { manda: false }, pool: { manda: true, situacao: "tem", ref: quadra, por_dono: false } }))).toBe("precisa_de_dono");
    const R = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // virou, e não tem linha na tabela do sistema
    const semLinha = await m.um<string>("insert into auth.users (email) values ('rui@correio.test') returning id");
    await m.db.query("delete from socios where id = $1", [semLinha]);
    await m.servidor("gravar_estado_do_hub", semLinha, R, true, null, null, "aviso", true, 1);
    await m.db.query("insert into hub_login.hub_convivencia (user_id, estado) values ($1, 'virou')", [semLinha]);
    expect(await m.servidor("aplicar_cadastro", semLinha, R, JSON.stringify({ versao: 5, nick: { manda: true, valor: "rui_teste" }, pool: { manda: false } }))).toBe("sem_perfil");
    await m.db.query("delete from auth.users where id = $1", [semLinha]);
    expect(await aplicar(5, "BIA", quadra)).toBe("nick_repetido");
    expect(await aplicar(6, "ana_nova", randomUUID())).toBe("pool_nao_existe");
    expect(await dela()).toEqual([{ nick: "ana", pool_id: null }]);
    expect(await aplicar(7, "ana_nova", quadra)).toBe("aplicado");
    expect(await dela()).toEqual([{ nick: "ana_nova", pool_id: quadra }]);
    expect((await m.linhas<{ item: string; situacao: string }>("select * from hub_login.conferir_instalacao()")).at(-1)).toEqual({ item: "pool e nick vindos do Hub", situacao: "ligado, por public.gravar_cadastro" });
    expect(await m.painel(soNick!)).toBe("ligado");
    expect(await m.painel(desliga!)).toBe("desligado");
    await m.painel(liga!);
    await m.servidor("tirar_do_grupo", ana, "ativa");
    await m.db.exec("update hub_login.hub_convivencia set mudou_em = now() - interval '2 hours', saiu_em = null");
    await m.db.exec(`set hub.gancho_desligado = 'sim'; ${doPadrao("3-desinstalar.sql")}`);
    await m.db.exec(doPadrao("4-apagar-o-que-sobrou.sql"));
    expect(await estrutura(m.db)).toEqual(foto);
    expect(await dela()).toEqual([{ nick: "ana_nova", pool_id: quadra }]); // o valor fica
  });
  it("emergência e depois repor: a entrada pelo Hub só reabre passados os 6 minutos; o login de sempre não espera", async () => {
    const { m, ana } = await comAlguem();
    await m.servidor("liberar_para_o_hub", ana);
    await m.db.exec(bloco("drop trigger"));
    m.ganchoLigado = true;
    const situacao = () => m.um("select hub_login.situacao_das_protecoes()");
    expect(await situacao()).toBe("caida");
    expect(await m.entrarPeloHub(P, "ana@correio.test")).toMatch(/Entrada pelo Hub parada/);
    await m.db.exec("delete from auth.identities where provider = 'custom:hub'");
    await m.db.exec(bloco("create trigger"));
    expect(await situacao()).toBe("voltou_ha_pouco");
    expect(await m.entrarPeloHub(P, "ana@correio.test")).toMatch(/Entrada pelo Hub parada/);
    expect(typeof (await m.entrarComSenha("ana", K))).toBe("object");
    await m.db.exec("update hub_login.hub_protecao set valendo_desde = now() - interval '7 minutes'; delete from hub_login.hub_quarentena");
    expect(await situacao()).toBe("de_pe");
    expect(typeof (await m.entrarPeloHub(P, "ana@correio.test"))).toBe("object");
  });
  it("emergência e depois desistir: desinstala, e a estrutura fica como antes", async () => {
    const m = await mundo("liga");
    const foto = await estrutura(m.db);
    await m.instalar();
    await m.db.exec(bloco("drop trigger"));
    await m.db.exec(`set hub.gancho_desligado = 'sim'; ${doPadrao("3-desinstalar.sql")}`);
    await m.db.exec(doPadrao("4-apagar-o-que-sobrou.sql"));
    expect(await estrutura(m.db)).toEqual(foto);
  });
});

it("a migração da prova por cima do pacote, numa transação: para, e não deixa resto", SOBE_UM_BANCO, async () => {
  const m = await mundo("liga");
  await m.instalar();
  const foto = await estrutura(m.db);
  await expect(m.db.exec(`begin; ${migracao("sistema-a")} commit;`)).rejects.toThrow(/INSTALAÇÃO PARADA/);
  await m.db.exec("rollback");
  expect(await estrutura(m.db)).toEqual(foto);
});

// Os dois casos de testes/sql/convivencia.test.ts que comparam com uma versão que o pacote não tem.
describe("bloquear antes da primeira ligação e depois liberar", SOBE_UM_BANCO, () => {
  it.each([["o aviso chega durante o bloqueio", false], ["a ligação já estava pendente quando o time bloqueou", true]])("%s: a ligação volta a ser possível sem esperar outro aviso", async (_nome, antes) => {
    const m = await mundo("liga");
    const ana = await m.conta("ana", { senha: K });
    await m.instalar();
    const aviso = () => m.servidor<string>("gravar_estado_do_hub", ana, P, true, null, null, "aviso", true, 10);
    const pendente = () => m.um<number>("select count(*)::int from hub_login.hub_ligacao_pendente where user_id = $1 and hub_sub = $2", [ana, P]);
    if (antes) await m.db.query("insert into hub_login.hub_ligacao_pendente (user_id, hub_sub) values ($1, $2)", [ana, P]);
    await m.servidor("retirar_local", ana);
    if (!antes) expect(await aviso()).toBe("retirada_local"); // chega, e conta como entregue
    expect(await pendente()).toBe(0);
    const l = await m.servidor<{ liberado: boolean; hub_sub: string | null }>("liberar_retirada_local", ana);
    expect(l).toEqual({ liberado: true, hub_sub: P }); // é o que diz ao servidor por quem perguntar ao Hub
    expect(await aviso()).toBe("gravado");
    expect(await pendente()).toBe(1);
  });
});

describe("o ensaio a seco", SOBE_UM_BANCO, () => {
  const ensaiar = async (m: Mundo, extra = "") => {
    const r = await m.db.exec(`begin read only; select * from hub_login.ensaio_a_seco(${extra}); rollback;`);
    return r.find((x) => x.fields.length > 0)!.rows as { jeito: string; ensaiadas: number; passariam: number; mudariam: number | null; negadas: number | null; veredito: string }[];
  };
  async function povoado() {
    const m = await mundo("liga");
    const ana = await m.conta("ana", { senha: K });
    const gui = await m.conta("gui", { senha: K, provedores: ["email", "google"] });
    const semSenha = await m.conta("nina");
    await m.emitir(ana, "password");
    await m.emitir(gui, "oauth");
    await m.emitir(semSenha, "magiclink");
    expect(await m.instalar()).toBeNull();
    await m.painel("select hub_login.configurar('l', $1, 'email')", [DOMINIO_DO_HUB]);
    return { m, ana, gui, semSenha };
  }
  it("com o grupo vazio: zero negadas, zero mudadas, sem gravar nada e sem dado de ninguém", async () => {
    const { m } = await povoado();
    const foto = await conteudo(m.db);
    const r = await ensaiar(m);
    expect(Object.fromEntries(r.map((l) => [l.jeito, Number(l.ensaiadas)]))).toEqual({ email_change: 3, invite: 3, "leitura com a trava": 3, magiclink: 3, oauth: 1, otp: 3, password: 2, recovery: 3, token_refresh: 3, TOTAL: 24 });
    for (const l of r.slice(0, -1)) expect(l, l.jeito).toMatchObject({ passariam: l.ensaiadas, mudariam: 0, negadas: 0, veredito: "igual a hoje" });
    expect(r.at(-1)!.veredito).toBe("pode ligar");
    expect(await conteudo(m.db)).toEqual(foto);
    expect(JSON.stringify(r)).not.toMatch(/@|ana|gui|nina|[0-9a-f]{8}-/);
  });
  it("quem desligou o Google e continua com a sessão de antes: passa. Com a regra da prova, seria cortado, e o ensaio acusa", async () => {
    const { m, gui } = await povoado();
    await m.db.query("delete from auth.identities where user_id = $1 and provider = 'google'", [gui]);
    expect((await ensaiar(m)).at(-1)!.veredito).toBe("pode ligar");
    const nova = await m.um<string>("select pg_get_functiondef('hub_login.sessao_nao_e_de_sempre(uuid,jsonb)'::regprocedure)");
    const daProva = nova.replace(/ and \(\s*exists \(select 1 from hub_convivencia where user_id = p_user\)[\s\S]*?provider = 'custom:hub'\)\)\)/, ")");
    expect(daProva).not.toBe(nova);
    await m.db.exec(daProva);
    const r = await ensaiar(m);
    expect(r.filter((l) => l.negadas).map((l) => [l.jeito, Number(l.negadas), l.veredito])).toEqual([["leitura com a trava", 1, "NÃO LIGUE"], ["token_refresh", 1, "NÃO LIGUE"]]);
    expect(r.at(-1)!.veredito).toMatch(/^NÃO LIGUE o gancho/);
  });
  it("acusa o gancho que nega, o que muda o token, o que dá erro e o que o Auth não pode chamar", async () => {
    const { m, gui } = await povoado();
    const trocar = (corpo: string) => m.db.exec(`create or replace function hub_login.gancho_token(event jsonb) returns jsonb language plpgsql as $$ begin ${corpo} end $$`);
    const original = await m.um<string>("select pg_get_functiondef('hub_login.gancho_token(jsonb)'::regprocedure)");
    await m.db.query("insert into hub_login.hub_quarentena (user_id, ate) values ($1, now() + interval '1 hour')", [gui]);
    expect((await ensaiar(m)).find((l) => l.jeito === "oauth")).toMatchObject({ negadas: 1, veredito: "NÃO LIGUE" });
    await m.db.exec("delete from hub_login.hub_quarentena");
    await trocar("return jsonb_build_object('claims', event -> 'claims' || '{\"a_mais\": 1}');");
    expect((await ensaiar(m)).find((l) => l.jeito === "password")).toMatchObject({ passariam: 0, mudariam: 2, veredito: "NÃO LIGUE" });
    await trocar("raise exception 'quebrou';");
    expect((await ensaiar(m)).find((l) => l.jeito === "password")).toMatchObject({ negadas: 2, veredito: "NÃO LIGUE" });
    await m.db.exec(original);
    expect((await ensaiar(m)).at(-1)!.veredito).toBe("pode ligar");
    expect((await ensaiar(m, "2")).at(-1)!.veredito).toMatch(/^CONFIRA antes de ligar. Ficaram sem ensaio: 1 sessão/);
    await m.db.exec("revoke execute on function hub_login.gancho_token(jsonb) from supabase_auth_admin");
    expect((await ensaiar(m)).at(-1)!.veredito).toMatch(/^NÃO LIGUE: o Auth não tem permissão/);
    expect((await m.linhas<{ item: string; situacao: string }>("select * from hub_login.conferir_instalacao()")).find((l) => l.item === "gancho do token")!.situacao).toMatch(/NÃO PODE CHAMAR/);
  });
});

describe("o ensaio diz o que não ensaiou, e não libera sem os dados do sistema", SOBE_UM_BANCO, () => {
  const ensaiar = (m: Mundo) => m.linhas<{ jeito: string; ensaiadas: number; veredito: string }>("select jeito, ensaiadas::int, veredito from hub_login.ensaio_a_seco()");
  it("sem configurar: AINDA NÃO; conta só de telefone é ensaiada; a que não tem por onde entrar aparece, e o veredito a conta", async () => {
    const m = await mundo("liga");
    const soTelefone = await m.conta("tel", { email: null, provedores: ["phone"] });
    await m.instalar();
    expect((await ensaiar(m)).at(-1)!.veredito).toMatch(/^AINDA NÃO: falta rodar hub_login\.configurar/);
    await m.painel("select hub_login.configurar('l', $1, 'email')", [DOMINIO_DO_HUB]);
    expect(await ensaiar(m)).toEqual([{ jeito: "otp", ensaiadas: 1, veredito: "igual a hoje" }, { jeito: "TOTAL", ensaiadas: 1, veredito: "pode ligar" }]);
    const nada = await m.conta("nada", { email: null, provedores: [] });
    await m.db.query("update auth.users set phone = null where id = $1", [nada]);
    const r = await ensaiar(m);
    expect(r.at(-2)).toEqual({ jeito: "contas sem ensaio", ensaiadas: 1, veredito: "não sei por onde entram" });
    expect(r.at(-1)!.veredito).toBe("CONFIRA antes de ligar. Ficaram sem ensaio: 1 conta(s) sem jeito de entrar conhecido");
    expect(soTelefone).toBeTruthy();
  });
});

describe("as regras que mudaram", SOBE_UM_BANCO, () => {
  const trocaEmail = (m: Mundo, conta: string, email: string) => m.db.query("update auth.users set email = $2 where id = $1", [conta, email]).then(() => "trocou", (e: Error) => e.message);
  it("endereço do domínio do Hub: livre com o grupo vazio; depois, reservado, menos em sistema que já usa esse domínio e para quem não foi aberto", async () => {
    const liga = await mundo("liga");
    const [a, b, c] = [await liga.conta("a", { senha: K }), await liga.conta("b", { senha: K }), await liga.conta("c", { senha: K })];
    await liga.instalar();
    expect(await trocaEmail(liga, a, `um@${DOMINIO_DO_HUB}`)).toBe("trocou"); // nem configurado
    await trocaEmail(liga, a, "a@correio.test");
    await liga.painel("select hub_login.configurar('l', $1, 'email')", [DOMINIO_DO_HUB]);
    expect(await trocaEmail(liga, a, `dois@${DOMINIO_DO_HUB}`)).toBe("trocou");
    await liga.servidor("liberar_para_o_hub", b);
    for (const x of [b, c]) expect(await trocaEmail(liga, x, `x@${DOMINIO_DO_HUB.toUpperCase()}`)).toBe("Troca de e-mail não permitida.");
    expect(await trocaEmail(liga, c, "c2@correio.test")).toBe("trocou");

    const clube = await mundo("clube");
    const [d, e] = [await clube.conta("d", { senha: K }), await clube.conta("e", { senha: K })];
    await clube.instalar();
    await clube.painel("select hub_login.configurar('c', $1, 'email_interno')", [DOMINIO_DO_HUB]);
    await clube.servidor("liberar_para_o_hub", d);
    expect(await trocaEmail(clube, e, `nick_novo@${DOMINIO_DO_HUB}`)).toBe("trocou"); // trocar o nick de quem não foi aberto
    expect(await trocaEmail(clube, d, `outro_nick@${DOMINIO_DO_HUB}`)).toBe("Troca de e-mail não permitida.");
    // A peça que falha não segura quem não virou.
    await clube.db.exec("alter table hub_login.hub_config rename to sumiu");
    expect(await trocaEmail(clube, e, `mais_um@${DOMINIO_DO_HUB}`)).toBe("trocou");
    await clube.db.query("update auth.users set raw_app_meta_data = '{\"hub_virou\": true}' where id = $1", [d]);
    expect(await trocaEmail(clube, d, `mais_dois@${DOMINIO_DO_HUB}`)).toBe("Troca de e-mail não permitida.");
  });
  it("sem configurar, ninguém entra no grupo: nem a conta que existe, nem a criada a pedido do Hub", async () => {
    const m = await mundo("liga");
    const a = await m.conta("a", { senha: K });
    const nova = await m.conta("nova", { senha: K });
    await m.db.query("update auth.users set raw_app_meta_data = '{\"hub_criou\": true}' where id = $1", [nova]);
    await m.instalar();
    expect(await m.servidor("liberar_para_o_hub", a)).toBe("sem_configuracao");
    expect(await m.servidor("registrar_conta_do_hub", nova)).toBe(false);
    expect(await m.um("select count(*)::int from hub_login.hub_convivencia")).toBe(0);
    await m.painel("select hub_login.configurar('l', $1, 'email')", [DOMINIO_DO_HUB]);
    expect(await m.servidor("liberar_para_o_hub", a)).toBe("liberado");
    expect(await m.servidor("registrar_conta_do_hub", nova)).toBe(true);
    expect(await trocaEmail(m, a, `x@${DOMINIO_DO_HUB}`)).toBe("Troca de e-mail não permitida.");
  });
  it("token com id que não é uuid, ou sem id: a trava nega, sem dar erro", async () => {
    const m = await mundo("liga");
    const a = await m.conta("a", { senha: K });
    await m.db.exec("set role instalador; create table public.mural (texto text); insert into public.mural values ('aviso'); alter table public.mural enable row level security; create policy todos on public.mural for select to authenticated using (true); reset role");
    await m.instalar();
    const le = (claims: Record<string, unknown>) => m.como("authenticated", claims, "select texto from mural").then((l) => l.length);
    for (const c of [{ sub: "pessoa|123" }, {}]) expect(await le(c)).toBe(1); // antes da trava, liam
    await m.painel("select hub_login.por_trava('public.mural')");
    for (const c of [{ sub: "pessoa|123" }, {}]) expect(await le(c)).toBe(0);
    expect(await le({ sub: a, amr: [{ method: "password", timestamp: 1 }] })).toBe(1);
  });
  it("sessão nascida por 'oauth' sem entrada social na conta: vale se o Hub nunca tocou nela; tocou, não vale mais, nem um dia depois", async () => {
    const m = await mundo("liga");
    const gui = await m.conta("gui", { senha: K, provedores: ["email", "google"] });
    await m.instalar();
    m.ganchoLigado = true;
    await m.painel("select hub_login.por_trava('public.partidas')");
    const s = await m.emitir(gui, "oauth");
    if (typeof s === "string") throw new Error(s);
    await m.db.query("delete from auth.identities where user_id = $1 and provider = 'google'", [gui]);
    expect(await m.ler(s)).toEqual(["dado de gui"]);
    expect(typeof (await m.renovar(s))).toBe("object");
    expect(await m.emitir(gui, "oauth")).toMatch(/ainda não abriu/); // entrada nova por "oauth", sem identidade nenhuma: recusada
    // Com os gatilhos caídos, a identidade do Hub nasceu e a faxina a tirou: a sessão que veio dela não vale, nem depois da limpeza.
    await m.db.exec("alter table auth.identities disable trigger hub_vigiar_identidades");
    await m.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [gui, P]);
    expect(await m.ler(s)).toEqual([]);
    await m.db.exec("alter table auth.identities enable trigger hub_vigiar_identidades");
    await m.servidor("limpar_identidades_estranhas");
    await m.db.exec("update hub_login.hub_quarentena set ate = now() - interval '3 days'");
    await m.servidor("limpar_sessoes_antigas", 100);
    expect(await m.ler(s)).toEqual([]);
    expect(await m.renovar(s)).toMatch(/Sessão encerrada/);
    expect(typeof (await m.emitir(gui, "password"))).toBe("object"); // e ela entra como sempre
  });
  it("tirar a entrada social pelo time corta na hora a entrada já emitida por ela, mesmo em conta nunca aberta", async () => {
    const m = await mundo("liga");
    const gui = await m.conta("gui", { senha: K, provedores: ["email", "google"] });
    await m.instalar();
    m.ganchoLigado = true;
    await m.painel("select hub_login.por_trava('public.partidas')");
    const s = await m.emitir(gui, "oauth");
    if (typeof s === "string") throw new Error(s);
    expect(await m.servidor("tirar_entrada_social", gui)).toMatchObject({ resultado: "tirada" });
    expect(await m.ler(s)).toEqual([]);
    const deSempre = await m.emitir(gui, "password");
    expect(await m.ler(deSempre as Exclude<typeof deSempre, string>)).toEqual(["dado de gui"]);
  });
});

describe("desinstalar", SOBE_UM_BANCO, () => {
  const rodar = async (m: Mundo, arquivo: string, antes = "") => {
    try {
      await m.db.exec(`${antes};${doPadrao(arquivo)}`);
      return null;
    } catch (e) {
      await m.db.exec("rollback");
      return (e as Error).message;
    } finally {
      await m.db.exec("reset hub.gancho_desligado; reset hub.lista_guardada; reset hub.validade");
    }
  };
  const SIM = "set hub.gancho_desligado = 'sim'";
  it("para se faltar um passo, ou se algo deles ainda usa o pacote; parado, sai inteiro no mesmo minuto", async () => {
    const m = await mundo("painel");
    await m.conta("ana");
    const foto = [await estrutura(m.db), await conteudo(m.db)];
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toMatch(/não está instalado/);
    await m.instalar();
    await m.painel("select hub_login.por_trava('dados.relatorios')");
    expect(await rodar(m, "3-desinstalar.sql")).toMatch(/passo 5/);
    expect(await rodar(m, "4-apagar-o-que-sobrou.sql", SIM)).toMatch(/ainda está instalado/);
    await m.db.exec("create function public.deles() returns boolean language plpgsql as $$ begin return hub_login.acesso_valido(); end $$; create view public.vista as select hub_login.acesso_valido() as x; create policy outra on dados.assinantes using (hub_login.acesso_valido())");
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toMatch(/a função deles\(\), a regra outra em dados\.assinantes, a visão public\.vista/);
    await m.db.exec("drop function public.deles(); drop view public.vista; drop policy outra on dados.assinantes");
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toBeNull();
    // Alguém esqueceu o gancho ligado: ele deixa passar, igual.
    m.ganchoLigado = true;
    const s = await m.entrarPeloLink("ana@correio.test");
    expect(await m.ler(s as Exclude<typeof s, string>)).toEqual(["dado de ana"]);
    expect(await rodar(m, "4-apagar-o-que-sobrou.sql")).toMatch(/confira no painel/);
    expect(await rodar(m, "4-apagar-o-que-sobrou.sql", SIM)).toBeNull();
    expect(await estrutura(m.db)).toEqual(foto[0]);
    await m.db.exec("delete from auth.sessions; update auth.users set last_sign_in_at = null");
    expect(await conteudo(m.db)).toEqual(foto[1]);
  });
  it("para nos passos 2, 3 e 4, cada um a seu tempo, e nada sai antes", async () => {
    const m = await mundo("liga");
    const ana = await m.conta("ana", { senha: K });
    await m.instalar();
    await m.painel("select hub_login.configurar('l', $1, 'email')", [DOMINIO_DO_HUB]);
    await m.servidor("gravar_estado_do_hub", ana, P, true, null, null, "aviso", true, 1);
    await m.servidor("liberar_para_o_hub", ana);
    await m.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'custom:hub', $2)", [ana, P]);
    await m.db.exec("insert into auth.custom_oauth_providers (identifier) values ('custom:hub')");
    const foto = await estrutura(m.db);
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toMatch(/PARADA.*passo 2.*passo 3: 1 pessoa.*passo 3: 1 ligação/);
    await m.db.exec("delete from auth.custom_oauth_providers");
    const semProvedor = await rodar(m, "3-desinstalar.sql", SIM);
    expect(semProvedor).toMatch(/PARADA.*passo 3/);
    expect(semProvedor).not.toMatch(/passo 2/);
    expect(await m.servidor("tirar_do_grupo", ana, "ativa")).toBe("login_de_sempre");
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toMatch(/PARADA: \["passo 4/);
    await m.db.exec("update hub_login.hub_convivencia set mudou_em = now() - interval '61 minutes'");
    expect(await rodar(m, "3-desinstalar.sql", `${SIM}; set hub.validade = '2 hours'`)).toMatch(/passo 4/); // validade maior no Auth
    expect(await estrutura(m.db)).toEqual(foto);
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toBeNull();
  });
  it("com gente bloqueada: a lista fica, ninguém logado a lê, e apagar o resto pede que ela seja guardada", async () => {
    const m = await mundo("liga");
    const ana = await m.conta("ana", { senha: K });
    await m.instalar();
    await m.servidor("retirar_local", ana);
    await m.db.exec("update hub_login.hub_bloqueio set desde = now() - interval '2 hours'");
    expect(await rodar(m, "3-desinstalar.sql", SIM)).toBeNull();
    expect(await m.um("select user_id from hub_login.hub_bloqueio")).toBe(ana);
    for (const papel of ["authenticated", "service_role"]) await expect(m.como(papel, { sub: randomUUID() }, "select * from hub_login.hub_bloqueio")).rejects.toThrow(/permission denied/);
    expect(await m.entrarComSenha("ana", K)).toBe("conta bloqueada no Auth");
    expect(await rodar(m, "4-apagar-o-que-sobrou.sql", SIM)).toMatch(/Guarde a lista/);
    expect(await rodar(m, "4-apagar-o-que-sobrou.sql", `${SIM}; set hub.lista_guardada = 'sim'`)).toBeNull();
    expect(await m.entrarComSenha("ana", K)).toBe("conta bloqueada no Auth");
  });
});
