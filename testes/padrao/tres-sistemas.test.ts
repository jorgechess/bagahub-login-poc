// Três sistemas inventados que já têm gente, um por jeito de entrar, do diagnóstico à desinstalação: o passo a passo de padrao/LEIA.md.
// O Auth é imitado (mundos.ts). O que isto NÃO prova está no fim do LEIA.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { Server } from "node:http";
import { COM_TRAVA, DADO, DOMINIO, DOMINIO_DO_HUB, conteudo, diagnosticar, doPadrao, embaralhada, estrutura, mundo, type Jeito, type Mundo, type Sessao } from "./mundos.ts";
import { SOBE_UM_BANCO, bancoDoHub } from "../sql/apoio.ts";
import { SupabaseLocal, abrir, ponte } from "../hospedada/servidores.ts";
import { ATENCAO_CRIE_A_CONTA, criarVigiaDoSistema } from "../../src/vigia/sistema.ts";
import { novaLembranca, olharDeFora } from "../../src/vigia/fora.ts";
import { hashDaChave } from "../../src/lib/regras.ts";

const [DE_SEMPRE, DO_HUB, OUTRA] = [embaralhada("K"), embaralhada("N"), embaralhada("T")];
const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // a pessoa do Hub dona da conta de ana
const X = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // alguém do Hub sem conta confirmada aqui

const deu = (s: Sessao | string): Sessao => {
  if (typeof s === "string") throw new Error(`devia ter entrado: ${s}`);
  return s;
};
/** O jeito de entrar de cada sistema. */
const deSempre = (m: Mundo, quem: string, senha = DE_SEMPRE) => (m.jeito === "painel" ? m.entrarPeloLink(`${quem}@${DOMINIO.painel}`) : m.entrarComSenha(quem, senha));
const ROTULO: Record<Jeito, string> = { clube: "nick e senha, com e-mail interno", liga: "e-mail e senha", painel: "link no e-mail" };

/**
 * Tudo o que alguém faz hoje sem o Hub, com uma conta de passagem. Devolve o que aconteceu em cada passo, sem o que varia. Roda
 * antes e depois de instalar: as duas listas têm de ser iguais.
 */
async function umDiaComum(m: Mundo): Promise<Record<string, unknown>> {
  const quem = `passagem_${randomUUID().slice(0, 8)}`;
  const id = await m.conta(quem, { senha: m.jeito === "painel" ? undefined : DE_SEMPRE, provedores: m.jeito === "liga" ? ["email", "google"] : ["email"] });
  const log: Record<string, unknown> = {};
  const token = (s: Sessao | string) => (typeof s === "string" ? s : { campos: Object.keys(s.claims).sort(), metodos: (s.claims.amr as { method: string }[]).map((a) => a.method), papel: s.claims.role });
  const anota = async (passo: string, s: Sessao | string) => {
    log[passo] = token(s);
    if (typeof s !== "string") log[`${passo}: lê`] = (await m.ler(s)).map((t) => t.replace(quem, "ela"));
    return s;
  };
  const muda = (campo: string, v: string | null) => m.db.query(`update auth.users set ${campo} = $2 where id = $1`, [id, v]).then(() => "mudou", (e: Error) => e.message);
  const s = await anota("entra", await deSempre(m, quem));
  await anota("renova", await m.renovar(deu(s)));
  for (const metodo of ["password", "magiclink", "otp", "recovery", "invite", "email_change", "anonymous", ...(m.jeito === "liga" ? ["oauth"] : [])]) await anota(metodo, await m.emitir(id, metodo));
  if (m.jeito === "liga") {
    const google = deu(await m.emitir(id, "oauth"));
    await m.db.query("delete from auth.identities where user_id = $1 and provider = 'google'", [id]);
    await anota("desliga o Google e continua na mesma sessão", await m.renovar(google));
    await m.db.query("insert into auth.identities (user_id, provider, provider_id) values ($1, 'google', $2)", [id, randomUUID()]);
    await anota("liga outro Google", await m.emitir(id, "oauth"));
  }
  log.trocaASenha = await muda("encrypted_password", OUTRA);
  if (m.jeito !== "painel") {
    log.senhaVelha = token(await m.entrarComSenha(quem, DE_SEMPRE));
    await anota("senha nova", await m.entrarComSenha(quem, OUTRA));
  }
  log.pedeTrocaDeEmail = await muda("email_change", "novo@correio.test");
  log.trocaOEmail = await muda("email", `${quem}_novo@${DOMINIO[m.jeito]}`); // no clube, é trocar o nick
  log.trocaOTelefone = await muda("phone", null);
  if (m.jeito === "clube") log.gravaTreino = (await m.como("authenticated", deu(await m.emitir(id, "password")).claims, "insert into treinos (dono, texto) values (auth.uid(), 'novo') returning texto").catch((e: Error) => e.message)) as unknown;
  if (m.jeito === "liga") log.gravaPartida = await m.como("authenticated", deu(await m.emitir(id, "password")).claims, "insert into partidas (dono, texto) values (auth.uid(), 'novo') returning texto").catch((e: Error) => e.message);
  await m.db.query("update auth.users set banned_until = now() + interval '1 day' where id = $1", [id]);
  log.bloqueadaPeloTime = await m.emitir(id, "password");
  await m.db.query("update auth.users set banned_until = null where id = $1", [id]);
  // Quem não tem conta e pede o link: ganha uma, se o sistema deixa.
  const nova = await m.entrarPeloLink(`nova_${quem}@correio.test`);
  log.contaNovaPeloLink = token(nova);
  await m.db.query("delete from auth.users where id = $1", [deu(nova).user]);
  log.apagaAConta = (await m.db.query("delete from auth.users where id = $1", [id])).affectedRows;
  await m.db.query("delete from auth.sessions where user_id not in (select id from auth.users)");
  if (m.jeito !== "clube") await m.db.query(`delete from ${DADO[m.jeito]} where dono not in (select id from auth.users)`);
  if (m.jeito === "clube") await m.db.exec("delete from boas_vindas where conta not in (select id from auth.users)");
  return log;
}

describe.each<Jeito>(["clube", "liga", "painel"])("%s", (jeito) => {
  let m: Mundo;
  let ana: string, bia: string;
  let antes: { comum: Record<string, unknown>; estrutura: string[]; conteudo: Record<string, string>; sessoes: Sessao[] };
  /** O que o servidor do sistema grava quando o Hub responde sobre a pessoa. */
  const doHub = (ativo: boolean, versao: number, origem = "aviso", conta = ana) => m.servidor<string>("gravar_estado_do_hub", conta, P, ativo, "jogador", null, origem, true, versao);
  const situacao = (conta: string) => m.servidor<string>("situacao_da_conta", conta);

  it(`tem gente que entra por ${ROTULO[jeito]}; o diagnóstico não acha impedimento`, SOBE_UM_BANCO, async () => {
    m = await mundo(jeito);
    ana = await m.conta("ana", { senha: jeito === "painel" ? undefined : DE_SEMPRE });
    bia = await m.conta("bia", { senha: jeito === "painel" ? undefined : DE_SEMPRE });
    const comum = await umDiaComum(m);
    const sessoes = [deu(await deSempre(m, "ana")), deu(await deSempre(m, "bia"))];
    antes = { comum, estrutura: await estrutura(m.db), conteudo: await conteudo(m.db), sessoes };
    expect(comum["entra: lê"]).toEqual(["dado de ela"]); // controle: o dia comum mede alguma coisa
    expect((await diagnosticar(m.db)).filter((l) => l.situacao === "nao_serve" && l.item !== "extensoes" && l.grupo !== "RESUMO")).toEqual([]);
  });

  it("instalado parado: nenhuma linha muda, e a estrutura deles só ganha os três gatilhos", async () => {
    expect(await m.instalar()).toBeNull();
    expect(await conteudo(m.db)).toEqual(antes.conteudo);
    const agora = await estrutura(m.db);
    expect(antes.estrutura.filter((x) => !agora.includes(x))).toEqual([]);
    const ganhou = agora.filter((x) => !antes.estrutura.includes(x) && !/RI_ConstraintTrigger/.test(x) && !/^(esquema|relação|coluna|limite|função|padrão|regra|gatilho CREATE TRIGGER \w+ .* ON) hub_login\b/.test(x));
    expect(ganhou.map((x) => x.replace(/ FOR EACH.*/, ""))).toEqual([
      "gatilho CREATE TRIGGER hub_guardar_credencial BEFORE UPDATE ON auth.users",
      "gatilho CREATE TRIGGER hub_identidade_mudou AFTER DELETE OR UPDATE ON auth.identities",
      "gatilho CREATE TRIGGER hub_vigiar_identidades BEFORE INSERT OR DELETE OR UPDATE ON auth.identities",
    ]);
    expect(await umDiaComum(m)).toEqual(antes.comum); // antes de ligar o gancho
  });

  it("ensaio a seco: zero negadas. Ligado o gancho e posta a trava, todos entram, leem, trocam a senha e saem como antes", async () => {
    await m.painel("select hub_login.configurar($1, $2, $3, $4, $5, $6)", jeito === "clube" ? ["c", DOMINIO_DO_HUB, "coluna", "public.socios", "id", "nick"] : [jeito[0], DOMINIO_DO_HUB, "email", null, null, null]);
    const r = (await m.db.exec("set role instalador; begin read only; select * from hub_login.ensaio_a_seco(); rollback; reset role")).find((x) => x.fields.length > 0)!.rows as { jeito: string; negadas: number; mudariam: number; veredito: string }[];
    expect(r.slice(0, -1).map((l) => [l.jeito, Number(l.negadas), Number(l.mudariam)])).toEqual(r.slice(0, -1).map((l) => [l.jeito, 0, 0]));
    expect(r.at(-1)).toMatchObject({ jeito: "TOTAL", veredito: "pode ligar" });
    m.ganchoLigado = true;
    expect(await umDiaComum(m)).toEqual(antes.comum);
    for (const t of COM_TRAVA[jeito]) expect(await m.painel("select hub_login.por_trava($1)", [t])).toBe("posta");
    expect(await umDiaComum(m)).toEqual(antes.comum);
    // Quem já estava dentro nem percebe.
    for (const [i, s] of antes.sessoes.entries()) {
      expect(await m.ler(s)).toEqual([`dado de ${i ? "bia" : "ana"}`]);
      expect(await m.ler(deu(await m.renovar(s)))).toEqual([`dado de ${i ? "bia" : "ana"}`]);
    }
    expect(await m.um("select count(*)::int from hub_login.hub_convivencia")).toBe(0);
    expect((await m.linhas<{ item: string; situacao: string }>("select * from hub_login.conferir_instalacao()")).slice(0, 4).map((l) => l.situacao)).toEqual(["de_pe", "configurado", "o Auth pode chamar; se está ligado, só o painel diz", "0 aberta(s), 0 já virou(aram)"]);
  });

  it("ninguém aberto: o botão do Hub é recusado, não liga nada e não cria conta", async () => {
    const contas = await m.um<number>("select count(*)::int from auth.users");
    expect(await m.entrarPeloHub(X, `bia@${DOMINIO[jeito]}`)).toMatch(/não prevista para esta conta/); // o e-mail bate, e mesmo assim
    expect(await m.entrarPeloHub(X, `ninguem@${DOMINIO_DO_HUB}`)).toMatch(/não prevista para esta conta/); // cadastro aberto: a conta não nasce
    expect(await m.ligar(deu(await deSempre(m, "bia")), X)).toMatch(/não prevista para esta conta/);
    expect(await m.um("select count(*)::int from auth.users")).toBe(contas);
    expect(await m.um("select count(*)::int from auth.identities where provider = 'custom:hub'")).toBe(0);
  });

  let doTime: Sessao; // a sessão de ana pelo Hub
  it("uma pessoa aberta: segue no login de sempre, liga a conta uma vez, vira, e lê os mesmos dados", async () => {
    const dados = await m.ler(antes.sessoes[0]!);
    expect(await doHub(true, 1)).toBe("gravado");
    expect(await m.servidor("liberar_para_o_hub", ana)).toBe("liberado");
    const sessao = deu(await deSempre(m, "ana"));
    expect(await m.ler(sessao)).toEqual(dados); // aberta, ainda não virou
    expect(await m.ligar(sessao, X)).toMatch(/não prevista/); // outra pessoa do Hub, com a sessão dela aberta
    // No clube, o e-mail interno é o mesmo do Hub: basta o botão. Nos outros, ela entra como sempre e liga.
    const pelo = deu(jeito === "clube" ? await m.entrarPeloHub(P, `ana@${DOMINIO_DO_HUB}`) : await m.ligar(sessao, P));
    if (jeito !== "clube") expect(await m.entrarPeloHub(P, `ana@${DOMINIO_DO_HUB}`)).toMatchObject({ user: ana }); // ligada, o botão acha a conta
    expect(await doHub(true, 1, "entrada")).toBe("gravado");
    expect(await m.servidor("concluir_virada", ana, P, pelo.id, 100)).toBe("espera_senha");
    expect(await m.ler(pelo)).toEqual([]); // sem a senha nova, a sessão do Hub ainda não lê, e a de sempre continua
    expect(await m.ler(sessao)).toEqual(dados);
    expect(await m.servidor("receber_senha_do_hub", P, DO_HUB, 100)).toBe("confirmada");
    expect(await m.servidor("concluir_virada", ana, P, pelo.id, 100)).toBe("virou");
    expect(await m.ler(pelo)).toEqual(dados);
    expect(await m.ler(deu(await m.renovar(pelo)))).toEqual(dados);
    expect([await m.ler(sessao), await m.ler(antes.sessoes[0]!)]).toEqual([[], []]);
    expect(typeof (await m.renovar(sessao))).toBe("string");
    for (const s of [await deSempre(m, "ana"), await deSempre(m, "ana", DO_HUB), await m.entrarPeloLink(`ana@${DOMINIO[jeito]}`), await m.entrarPeloLink(`ana@${DOMINIO[jeito]}`, "otp")]) expect(s).toMatch(/Entre pelo Hub|senha errada/);
    doTime = deu(await m.entrarPeloHub(P, `ana@${DOMINIO_DO_HUB}`)); // da segunda vez, direto
    expect(await m.ler(doTime)).toEqual(dados);
  });

  it("quem não foi aberta segue igual, com alguém no grupo", async () => {
    expect(await umDiaComum(m)).toEqual(antes.comum);
    expect(await m.ler(antes.sessoes[1]!)).toEqual(["dado de bia"]);
    expect(await situacao(bia)).toBe("nao_liberado");
  });

  it(`o Hub fora do ar: a reserva abre pelo jeito de sempre (${ROTULO[jeito]}), e fecha quando ele volta`, async () => {
    const reserva = (ligado: boolean) => m.como("service_role", {}, "update hub_login.hub_reserva set ligado = $1, motivo = 'manual', expira_em = now() + interval '1 hour' where id returning ligado", [ligado]);
    await m.db.exec("update hub_login.hub_estado set conferido_em = now() - interval '10 minutes'"); // ninguém confere há 10 minutos
    expect(await m.ler(doTime)).toEqual([]);
    await reserva(true);
    expect(await m.ler(doTime)).toEqual(["dado de ana"]);
    const naReserva = jeito === "painel" ? [await m.entrarPeloLink("ana@correio.test"), await m.entrarPeloLink("ana@correio.test", "otp")] : [await m.entrarComSenha("ana", DO_HUB)];
    for (const s of naReserva) expect(await m.ler(deu(s))).toEqual(["dado de ana"]);
    await reserva(false);
    for (const s of naReserva) {
      expect(await m.ler(deu(s))).toEqual([]);
      expect(typeof (await m.renovar(deu(s)))).toBe("string");
    }
    await doHub(true, 1, "consulta");
    expect(await m.ler(doTime)).toEqual(["dado de ana"]);
  });

  it("a retirada corta na hora, por todos os caminhos; devolver traz de volta; a vizinha nem percebe", async () => {
    expect(await doHub(false, 2)).toBe("gravado");
    expect(await m.ler(doTime)).toEqual([]);
    for (const s of [await m.renovar(doTime), await m.entrarPeloHub(P, `ana@${DOMINIO_DO_HUB}`), await deSempre(m, "ana", DO_HUB), await m.entrarPeloLink(`ana@${DOMINIO[jeito]}`)]) expect(typeof s).toBe("string");
    expect(await m.ler(deu(await deSempre(m, "bia")))).toEqual(["dado de bia"]);
    await doHub(true, 3);
    expect(await m.ler(deu(await m.entrarPeloHub(P, `ana@${DOMINIO_DO_HUB}`)))).toEqual(["dado de ana"]);
  });

  it("com o gancho desligado (a emergência), quem não foi aberta entra e lê; e nada que esteja quebrado do nosso lado a prende", async () => {
    m.ganchoLigado = false;
    expect(await m.ler(deu(await deSempre(m, "bia")))).toEqual(["dado de bia"]);
    m.ganchoLigado = true;
    await m.db.exec("alter table hub_login.hub_convivencia rename to sumiu");
    const comum = await umDiaComum(m);
    if (jeito === "liga") {
      // O único que sente uma peça nossa quebrada: quem desligou o Google e segue na sessão de antes. Ela cai, e a pessoa entra de
      // novo como sempre. Sem as nossas tabelas, essa sessão não se distingue de uma que veio do Hub.
      const passo = "desliga o Google e continua na mesma sessão";
      expect(comum[passo]).toMatch(/Entrada parada/);
      Object.assign(comum, { [passo]: antes.comum[passo], [`${passo}: lê`]: antes.comum[`${passo}: lê`] });
    }
    expect(comum).toEqual(antes.comum);
    expect(typeof (await m.entrarPeloHub(P, `ana@${DOMINIO_DO_HUB}`))).toBe("string"); // e quem virou fica de fora
    await m.db.exec("alter table hub_login.sumiu rename to hub_convivencia");
  });

  it("desinstalar: ana volta ao login de sempre, os dados são os mesmos, e a estrutura fica como estava antes de tudo", async () => {
    expect(await m.servidor("tirar_do_grupo", ana, "ativa")).toBe("login_de_sempre");
    await m.db.exec("update hub_login.hub_convivencia set mudou_em = now() - interval '2 hours', saiu_em = saiu_em - interval '2 hours'");
    m.ganchoLigado = false;
    await m.db.exec(`set hub.gancho_desligado = 'sim'; ${doPadrao("3-desinstalar.sql")}`);
    await m.db.exec(doPadrao("4-apagar-o-que-sobrou.sql"));
    expect(await estrutura(m.db)).toEqual(antes.estrutura);
    expect(await m.ler(deu(await deSempre(m, "ana", DO_HUB)))).toEqual(["dado de ana"]);
    expect(await m.ler(deu(await deSempre(m, "bia")))).toEqual(["dado de bia"]);
    const agora = await conteudo(m.db);
    for (const t of [...COM_TRAVA[jeito], "auth.identities", "auth.mfa_factors"]) expect(agora[t], t).toBe(antes.conteudo[t]);
    expect(await m.um("select count(*)::int from auth.users where raw_app_meta_data ?| array['hub_virou','hub_criou'] or banned_until is not null")).toBe(0);
    expect(await umDiaComum(m)).toEqual(antes.comum);
  });
});

describe("o vigia trabalha no esquema do pacote", SOBE_UM_BANCO, () => {
  let m: Mundo;
  let H: SupabaseLocal, S: SupabaseLocal;
  const portas: Server[] = [];
  let vigia: ReturnType<typeof criarVigiaDoSistema>;
  let ana: string;
  beforeAll(async () => {
    m = await mundo("painel");
    ana = await m.conta("ana");
    expect(await m.instalar()).toBeNull();
    [H, S] = [new SupabaseLocal(await bancoDoHub()), new SupabaseLocal(m.db)];
    for (const x of [H, S]) {
      const p = ponte(x.buscar);
      portas.push(p);
      x.api = await abrir(p);
    }
    await H.db.query("insert into sistemas (id, nome, client_id, chave_hash) values ('a', 'Painel', gen_random_uuid(), $1)", [hashDaChave("chave-de-teste")]);
    await H.db.query("insert into auth.users (id, email) values ($1, 'ana@contas.interno.test')", [P]);
    await H.db.query("insert into pessoas (id, nick, trocar_senha) values ($1, 'ana', false)", [P]);
    await H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [P]);
    await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, 'confirmada', $1)", [P, ana]);
    vigia = criarVigiaDoSistema({ sistema: "a", api: S.api, servico: "sb_s", hubApi: H.api, hubAnon: "sb_p", chaveSistema: "chave-de-teste", esquema: "hub_login" });
    return () => portas.forEach((p) => p.close());
  });

  it("sem o esquema exposto na API, ele diz, e nada muda", async () => {
    await expect(vigia.vigiar()).rejects.toThrow(/406/);
    S.expostos.push("hub_login");
  });
  it("dá a volta inteira, traz do Hub o estado da pessoa e a retirada", async () => {
    expect(await vigia.vigiar()).toMatchObject({ trabalhou: true, terminou: true, hub: true });
    expect(await m.um("select voltas::int from hub_login.hub_vigia")).toBe(1);
    expect(await vigia.sincronizar(P, "aviso")).toMatchObject({ hubRespondeu: true, resultado: "gravado" });
    expect(await m.um("select ativo from hub_login.hub_estado where user_id = $1", [ana])).toBe(true);
    await H.db.query("delete from acessos where pessoa_id = $1", [P]);
    expect(await vigia.sincronizar(P, "aviso")).toMatchObject({ resultado: "gravado", atencao: "ainda não virou; retire também no próprio sistema" });
    expect(await m.um("select ativo from hub_login.hub_estado where user_id = $1", [ana])).toBe(false);
  });
  it("o vigia de fora enxerga o sinal dele, com a chave própria e sem outro poder", async () => {
    const chave = await m.painel<string>("select hub_login.vigia_nova_chave()");
    const olhar = (esquema?: string) => olharDeFora([{ nome: "do painel", api: S.api, anon: "sb_p", chave, ...(esquema ? { esquema } : {}) }], null, novaLembranca(), async () => {});
    expect((await olhar("hub_login")).parados).toEqual([]);
    expect((await olhar()).parados).toEqual(["banco:do painel"]); // sem dizer o esquema, a função não é achada
  });
  it("o Hub manda criar uma conta: ele não cria, e diz ao time o que fazer", async () => {
    const nova = randomUUID();
    await H.db.query("insert into auth.users (id, email) values ($1, 'nova@contas.interno.test')", [nova]);
    await H.db.query("insert into pessoas (id, nick, trocar_senha) values ($1, 'nova', false)", [nova]);
    await H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'jogador', $1)", [nova]);
    await H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, estado, confirmado_por) values ($1, 'a', 'a_criar', $1)", [nova]);
    expect(await vigia.sincronizar(nova, "aviso")).toMatchObject({ hubRespondeu: true, atencao: ATENCAO_CRIE_A_CONTA });
    expect(await m.um("select count(*)::int from auth.users")).toBe(1);
  });
});
