// O diagnóstico de padrao/1-diagnostico.sql: nos três sistemas inventados, e num torto de propósito.
import { describe, expect, it } from "vitest";
import { SOBE_UM_BANCO } from "../sql/apoio.ts";
import { conteudo, diagnosticar, doPadrao, embaralhada, estrutura, mundo, type Jeito, type Linha } from "./mundos.ts";

const de = (l: Linha[], item: string) => l.find((x) => x.item === item)!;
// "extensoes" fica de fora: o banco em memória não tem as três do vigia, e o diagnóstico diz isso (há um teste dela).
const situacoes = (l: Linha[], s: string) => l.filter((x) => x.situacao === s && x.grupo !== "RESUMO" && x.item !== "extensoes").map((x) => x.item);

async function povoado(jeito: Jeito) {
  const m = await mundo(jeito);
  const senha = jeito === "painel" ? undefined : embaralhada("K");
  for (const quem of ["ana_segreda", "bruno_segredo", "caio_segredo"]) await m.conta(quem, { senha });
  if (jeito === "clube") await m.conta("chefe_segredo", { senha, email: "chefe.de.verdade@correio.test" });
  if (jeito === "liga") await m.conta("dora_segreda", { senha, provedores: ["email", "google"] });
  for (const { id } of await m.linhas<{ id: string }>("select id from auth.users")) await m.emitir(id, jeito === "painel" ? "magiclink" : "password");
  return m;
}

describe.each<[Jeito, string[]]>([
  ["clube", ["funcoes_que_passam_por_fora"]],
  ["liga", ["entrada_social_propria", "gatilhos_existentes", "regras_para_quem_nao_entrou"]],
  ["painel", []],
])("%s, em ordem", (jeito, falta) => {
  it("não acusa nada que impeça, diz o que conferir, não muda nada e não mostra dado de ninguém", SOBE_UM_BANCO, async () => {
    const m = await povoado(jeito);
    const antes = [await estrutura(m.db), await conteudo(m.db)];
    const l = await diagnosticar(m.db);
    expect([await estrutura(m.db), await conteudo(m.db)]).toEqual(antes);
    expect(situacoes(l, "nao_serve")).toEqual([]);
    expect(situacoes(l, "falta").sort()).toEqual([...falta].sort());
    expect(l.length).toBeLessThan(100); // o painel corta em 100 linhas
    expect(new Set(l.map((x) => x.situacao))).toEqual(new Set(["pronto", ...(falta.length ? ["falta"] : []), "pergunta", "nao_serve"])); // nao_serve: só "extensoes"
    for (const x of l) if (x.situacao !== "pronto") expect(x.o_que_fazer, x.item).toBeTruthy();

    // Todo valor de texto guardado nas tabelas do Auth e nas deles, menos os que são nomes de estrutura.
    const texto = JSON.stringify(l);
    const segredos = await m.linhas<{ v: string }>(`
      select v from (select id::text v from auth.users union select email from auth.users union select split_part(email, '@', 1) from auth.users union select split_part(email, '@', 2) from auth.users
        union select phone from auth.users union select encrypted_password from auth.users union select id::text from auth.sessions union select provider_id from auth.identities) x where coalesce(v, '') <> ''`);
    expect(segredos.length).toBeGreaterThan(10);
    for (const { v } of segredos) expect(texto.includes(v), v).toBe(false);
    expect(/dado de \w+_|segred[ao]|\+55|@/.exec(texto)?.[0]).toBeUndefined();
  });
});

it("conta certo: provedores, senhas, sessões, e o jeito de entrar", SOBE_UM_BANCO, async () => {
  const liga = await diagnosticar((await povoado("liga")).db);
  expect(de(liga, "quantas").medida).toBe("4 conta(s)");
  expect(de(liga, "como_entram").medida).toBe("email: 4, google: 1");
  expect(de(liga, "sem_senha").medida).toBe("0 de 4");
  expect(de(liga, "formato_das_senhas").medida).toBe("bcrypt: 4");
  expect(de(liga, "sessoes_abertas").medida).toContain("4 sessão(ões), de 4 conta(s)");
  expect(de(liga, "gatilhos_existentes").medida).toContain("ao_trocar_email em auth.users (mudar)");
  const painel = await diagnosticar((await povoado("painel")).db);
  expect(de(painel, "sem_senha").medida).toBe("3 de 3");
  expect(de(painel, "tabelas_com_rls").medida).toContain("dados.assinantes, dados.relatorios"); // não olha só o esquema public
  expect(de(painel, "extensoes").medida).toBe("pg_cron: não existe aqui, pg_net: não existe aqui, supabase_vault: não existe aqui");
  const clube = await diagnosticar((await povoado("clube")).db);
  expect(de(clube, "endereco_interno").medida).toContain("3 conta(s) dividem o mesmo domínio de e-mail, de 4");
});

it("o sistema torto: acusa cada coisa, e nenhuma a mais do que está torto", SOBE_UM_BANCO, async () => {
  const m = await povoado("liga");
  await m.db.exec(`
    create function public.gancho_da_casa(event jsonb) returns jsonb language sql as $$ select event $$; grant execute on function public.gancho_da_casa(jsonb) to supabase_auth_admin;
    create table public.aberta (dono uuid, texto text);
    create schema hub_login;
    create function public.nada() returns trigger language plpgsql as $$ begin return new; end $$;
    create trigger hub_guardar_credencial before update on auth.users for each row execute function public.nada();
    insert into auth.users (email, encrypted_password) values ('ANA_segreda@correio.test', 'cifrada.pelo.auth'), (null, '');
    insert into auth.identities (user_id, provider, provider_id) select id, 'custom:hub', 'x' from auth.users where email is null;
    insert into auth.custom_oauth_providers (identifier) values ('custom:hub');
    create view public.vazando as select * from public.partidas;
    create materialized view public.parada as select * from public.partidas;
    create view public.certa with (security_invoker = true) as select * from public.partidas;
    create function public.todas_as_partidas() returns setof public.partidas language sql security definer as $$ select * from public.partidas $$;
    create policy exige_codigo on public.membros as restrictive for select to authenticated using (auth.jwt() ->> 'aal' = 'aal2');
    create role treinador nologin; grant treinador to authenticator;
    create schema storage; create table storage.buckets (id text, public boolean); insert into storage.buckets values ('fotos', true);
    create schema cron; create table cron.job (jobname text, command text); insert into cron.job values ('relatorio', 'select net.http_post(url := ''https://x.test?chave=abc'')');
    grant usage on schema cron, storage to instalador; grant select on cron.job, storage.buckets to instalador;`);
  const l = await diagnosticar(m.db);
  expect(situacoes(l, "nao_serve").sort()).toEqual(["formato_das_senhas", "gancho_em_uso", "nomes_que_colidem", "provedor_do_hub_livre", "provedor_do_hub_nao_cadastrado"].sort());
  expect(situacoes(l, "falta").sort()).toEqual(
    ["arquivos", "codigo_no_celular", "emails_repetidos", "entrada_social_propria", "funcoes_que_passam_por_fora", "gatilhos_existentes", "nao_confirmadas", "outros_papeis", "regras_para_quem_nao_entrou", "sem_email", "tabelas_sem_rls", "tarefas_agendadas", "visoes"].sort(),
  );
  expect(de(l, "gancho_em_uso").medida).toBe("gancho_da_casa(jsonb)");
  expect(de(l, "tabelas_sem_rls").medida).toBe("1: public.aberta");
  expect(de(l, "nomes_que_colidem").medida).toBe("o esquema hub_login, o gatilho hub_guardar_credencial em auth.users");
  expect(de(l, "emails_repetidos").medida).toContain("1 endereço(s)");
  expect(de(l, "visoes").medida).toBe("2: public.parada, public.vazando");
  expect(de(l, "funcoes_que_passam_por_fora").medida).toBe("1 (1 citam uma tabela com dado): todas_as_partidas()");
  expect(de(l, "tarefas_agendadas").medida).toBe("1 tarefa(s), 1 que chamam um endereço de fora");
  expect(de(l, "tudo")).toMatchObject({ n: 0, situacao: "nao_serve" });
  expect(JSON.stringify(l)).not.toMatch(/chave=abc|x\.test/); // o comando de uma tarefa pode ter segredo
});

it("login que não é do Supabase, Auth antigo, papel sem poder e erro no meio: diz, em vez de quebrar", SOBE_UM_BANCO, async () => {
  const outro = await mundo("liga");
  await outro.db.exec("drop schema auth cascade");
  const l = await diagnosticar(outro.db);
  expect(situacoes(l, "nao_serve")).toEqual(["login_do_supabase"]);
  expect(l.some((x) => x.grupo === "contas")).toBe(false);

  const antigo = await mundo("liga");
  await antigo.db.exec("drop table auth.custom_oauth_providers; alter table auth.users drop column banned_until");
  expect(situacoes(await diagnosticar(antigo.db), "nao_serve")).toEqual(["versao_do_auth", "colunas_do_auth", "provedor_do_hub_nao_cadastrado"]);

  const fraco = await mundo("liga");
  await fraco.db.exec("revoke trigger on auth.users from instalador; revoke select on auth.sessions from instalador; alter role instalador nobypassrls");
  const f = await diagnosticar(fraco.db);
  expect(situacoes(f, "nao_serve")).toEqual(["gatilhos_no_auth", "permissoes_no_auth", "ver_todas_as_linhas"]);
  expect(de(f, "sessoes_abertas")).toMatchObject({ situacao: "falta", medida: "não consegui ver (erro 42501)" });
});

it("fora da transação de leitura ele se recusa, e dentro dela o banco recusa gravar", SOBE_UM_BANCO, async () => {
  const m = await mundo("liga");
  const sql = doPadrao("1-diagnostico.sql");
  await expect(diagnosticar(m.db, sql.replace("begin transaction read only;", "begin;"))).rejects.toThrow("PARADO");
  const mal = sql.replace("select 'pronto', count(*) || ' conta(s)', null from auth.users", "insert into public.membros values (gen_random_uuid(), 'x') returning 'pronto', 'gravou', null");
  expect(mal).not.toBe(sql);
  expect(de(await diagnosticar(m.db, mal), "quantas").medida).toBe("não consegui ver (erro 25006)");
  expect(await m.um("select count(*)::int from membros")).toBe(0);
});
