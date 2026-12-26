// O que acontece quando uma proteção falta: a instalação para, a entrada pelo Hub para, e quem só sabe a
// senha antiga não tranca o dono do lado de fora. E a limpeza do registro das sessões.
//
// O que isto NÃO prova: que o Auth de verdade grava a senha nestas colunas e devolve a recusa como lido no
// código dele, nem o que um projeto hospedado deixa criar. Isso é da rodada de integração e do teste no ar.
import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { SOBE_UM_BANCO, bancoSemMigracao, como, gancho, migracao, mundo, novoBanco, novoUsuario, type Decisao } from "./apoio.ts";
import { MSG_CREDENCIAL, MSG_S2_SEM_PROTECAO, MSG_SENHA_NO_HUB } from "../../src/config.ts";
import { SQL_ADIANTA_A_VOLTA, SQL_DESLIGA_GATILHOS, SQL_LIGA_GATILHOS } from "../../src/prova/modo.ts";

const P = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; // a pessoa do Hub dona da conta
const Q = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"; // outra pessoa do Hub
const X = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"; // a pessoa errada

let db: PGlite;
let conta: string;
type Sessao = Decisao & { sessao: string; nasceuPor: string };

const identidade = (sub: string) => db.query("insert into auth.identities (user_id, provider, provider_id) values ($1,'custom:hub',$2)", [conta, sub]);
const gravar = async (sub: string, ativo: boolean, origem = "aviso", versao: number | null = null) =>
  (await db.query<{ r: string }>("select public.gravar_estado_do_hub($1, $2, $3, null, null, $4, true, $5) as r", [conta, sub, ativo, origem, versao])).rows[0]!.r;
const reserva = (ligado: boolean) => db.query("update hub_reserva set ligado = $1, expira_em = now() + interval '12 hours'", [ligado]);
const situacao = async () => (await db.query<{ s: string }>("select public.situacao_das_protecoes() as s")).rows[0]!.s;
const vigia = async () => (await db.query<{ r: { ok: boolean; protecoes: string } }>("select public.limpar_identidades_estranhas() as r")).rows[0]!.r;

async function emite(metodo: string, sessao: string = randomUUID(), nasceuPor: string = metodo): Promise<Sessao> {
  const claims = { sub: conta, role: "authenticated", session_id: sessao, amr: [{ method: nasceuPor, timestamp: 1 }] };
  const d = await gancho(db, JSON.stringify({ user_id: conta, authentication_method: metodo, claims }));
  // Como no Auth: se o gancho nega, a sessão é desfeita na mesma transação.
  if (d.deixou && metodo !== "token_refresh") await db.query("insert into auth.sessions (id, user_id) values ($1, $2)", [sessao, conta]);
  return { ...d, sessao, nasceuPor };
}
const renova = (s: Sessao) => emite("token_refresh", s.sessao, s.nasceuPor);
const le = async (s: Sessao) => (await como<{ texto: string }>(db, "authenticated", s.claims ?? {}, "select texto from registros")).linhas.length;

/** Conta ligada e em ordem, com a dona dentro pelo Hub. */
async function contaLigada(): Promise<Sessao> {
  await gravar(P, true);
  await identidade(P);
  const dona = await emite("oauth");
  await gravar(P, true, "entrada");
  return dona;
}

beforeAll(async () => {
  db = await novoBanco("sistema-a");
});
beforeEach(async () => {
  await db.exec(`${SQL_LIGA_GATILHOS} alter table auth.users enable trigger hub_guardar_credencial; ${SQL_ADIANTA_A_VOLTA}`);
  await reserva(false);
  await db.exec("update hub_reserva set encerrada_em = null; delete from auth.users; delete from auth.sessions; delete from auth.flow_state; delete from hub_sessao");
  conta = await novoUsuario(db, "dono@exemplo.test");
  await db.exec(`begin; select set_config('hub.trocando_senha', '1', true); update auth.users set encrypted_password = 'senha-antiga' where id = '${conta}'; commit`);
  await db.query("insert into registros (dono, texto) values ($1,'registro do dono')", [conta]);
});

// ------------------------------------------------------------------------------------------------ instalação

describe("a instalação para se a proteção não puder ser criada ou não disparar", SOBE_UM_BANCO, () => {
  const nadaFicou = async (b: PGlite) => {
    const r = await b.query<{ t: string | null; n: number }>("select to_regclass('public.hub_estado')::text as t, (select count(*)::int from auth.identities) as n");
    expect(r.rows[0]).toEqual({ t: null, n: 0 });
  };
  it("não consegue criar o gatilho: erro claro, com a causa, e nada instalado pela metade", async () => {
    const b = await bancoSemMigracao();
    await b.exec("create function ocupado() returns trigger language plpgsql as $$ begin return new; end $$; create trigger hub_vigiar_identidades before insert on auth.identities for each row execute function ocupado()");
    await expect(b.exec(migracao("sistema-a"))).rejects.toThrow(/INSTALAÇÃO PARADA: não consegui criar os gatilhos.*already exists/);
    await nadaFicou(b);
  });
  it("o papel que instala não tem permissão de criar gatilho na tabela do Auth: para", async () => {
    const b = await bancoSemMigracao();
    await b.exec("create role instalador nologin bypassrls; grant all on schema public, auth to instalador; grant select, insert, update, delete, references on all tables in schema auth to instalador; grant trigger on auth.users to instalador; set role instalador");
    // o resto da migração mexe em permissão de outros papéis; aqui interessa só o bloco que cria os gatilhos
    const sql = migracao("sistema-a");
    const bloco = sql.slice(sql.indexOf("do $$"), sql.indexOf("-- O teste: tenta gravar"));
    await b.exec("create function vigiar_identidades() returns trigger language plpgsql as $$ begin return new; end $$; create function identidade_mudou() returns trigger language plpgsql as $$ begin return new; end $$; create function guardar_credencial() returns trigger language plpgsql as $$ begin return new; end $$");
    await expect(b.exec(bloco)).rejects.toThrow(/INSTALAÇÃO PARADA.*permission denied for table identities/);
  });
  it("o gatilho é criado mas não dispara: o teste da instalação percebe e para", async () => {
    const b = await bancoSemMigracao();
    await b.exec("set session_replication_role = replica"); // o banco cria o gatilho e o ignora
    await expect(b.exec(migracao("sistema-a"))).rejects.toThrow(/INSTALAÇÃO PARADA: o gatilho em auth\.identities foi criado, mas o teste não passou/);
    await nadaFicou(b);
  });
  it("uma recusa por outro motivo não passa por 'o gatilho dispara'", async () => {
    const b = await bancoSemMigracao();
    await b.exec("alter table auth.identities add constraint tudo_barrado check (false)");
    // com a tabela recusando qualquer linha, a errada ainda é barrada pelo gatilho, mas o controle falha
    await expect(b.exec(migracao("sistema-a"))).rejects.toThrow(/Controle: ".*tudo_barrado/);
  });
  it("num banco em uso (já com contas) instala, testa e não deixa resto", async () => {
    const b = await bancoSemMigracao();
    const id = await novoUsuario(b, "antiga@exemplo.test");
    await b.exec(migracao("sistema-a"));
    expect((await b.query<{ email: string }>("select email from auth.users where id = $1", [id])).rows).toEqual([{ email: "antiga@exemplo.test" }]);
    expect((await b.query("select 1 from auth.identities")).rows.length).toBe(0);
    expect((await b.query<{ s: string }>("select public.situacao_das_protecoes() as s")).rows[0]!.s).toBe("de_pe");
  });
});

// ------------------------------------------------------------------------------------------- falhar fechado

describe("sem a proteção de pé NAQUELE momento, a entrada pelo Hub é negada", () => {
  const derrubar: Record<string, string> = {
    "gatilhos desligados": SQL_DESLIGA_GATILHOS,
    "só o que barra a identidade errada, desligado": "alter table auth.identities disable trigger hub_vigiar_identidades",
    "só o que cuida da saída, desligado": "alter table auth.identities disable trigger hub_identidade_mudou",
    "a guarda da senha, desligada": "alter table auth.users disable trigger hub_guardar_credencial",
    "ligado só para réplica": "alter table auth.identities enable replica trigger hub_vigiar_identidades",
  };
  for (const [nome, sql] of Object.entries(derrubar)) {
    it(`${nome}: entrada negada com o motivo; o registro da instalação não engana o gancho`, async () => {
      await contaLigada();
      expect((await emite("oauth")).deixou).toBe(true); // controle
      await db.exec(sql);
      const d = await emite("oauth");
      expect(d.deixou).toBe(false);
      expect(d.mensagem).toContain(MSG_S2_SEM_PROTECAO);
      expect((await db.query("select 1 from hub_protecao")).rows.length).toBe(1); // o registro continua lá
    });
  }
  it("gatilho de mesmo nome em outra tabela, com outra função, ou só para parte dos casos, não conta", async () => {
    const recriar = (depois: string) => `drop trigger if exists hub_vigiar_identidades on auth.identities; drop trigger if exists hub_vigiar_identidades on auth.flow_state; ${depois}`;
    const falsos = [
      "create trigger hub_vigiar_identidades before insert or update or delete on auth.flow_state for each row execute function public.vigiar_identidades()",
      "create or replace function public.finge() returns trigger language plpgsql as $$ begin return new; end $$; create trigger hub_vigiar_identidades before insert or update or delete on auth.identities for each row execute function public.finge()",
      "create trigger hub_vigiar_identidades before insert on auth.identities for each row execute function public.vigiar_identidades()",
      "create trigger hub_vigiar_identidades before insert or update or delete on auth.identities for each row when (false) execute function public.vigiar_identidades()",
      "create trigger hub_vigiar_identidades before insert or update of provider or delete on auth.identities for each row execute function public.vigiar_identidades()",
    ];
    for (const f of falsos) {
      // o "when (false)" com insert e delete juntos não pode citar new nem old; a condição constante é aceita
      await db.exec(recriar(f));
      expect(await situacao(), f).toBe("caida");
    }
    await db.exec(recriar(`create trigger hub_vigiar_identidades before insert or update or delete on auth.identities for each row execute function public.vigiar_identidades(); ${SQL_ADIANTA_A_VOLTA}`));
    expect(await situacao()).toBe("de_pe"); // controle
  });
  it("conexão que ignora gatilhos (session_replication_role): negada", async () => {
    await db.exec("set session_replication_role = replica");
    try {
      expect(await situacao()).toBe("caida");
    } finally {
      await db.exec("set session_replication_role = origin");
    }
  });
  it("o papel com que o Auth chama o gancho consegue a resposta (não falha por permissão)", async () => {
    await contaLigada();
    const ev = JSON.stringify({ user_id: conta, authentication_method: "oauth", claims: { sub: conta, session_id: randomUUID() } });
    const pede = async () => (await como<{ g: { claims?: unknown; error?: { message: string } } }>(db, "supabase_auth_admin", {}, "select public.gancho_token($1::jsonb) as g", [ev]));
    expect((await pede()).linhas[0]!.g.claims).toBeDefined();
    await db.exec(SQL_DESLIGA_GATILHOS);
    const r = await pede();
    expect(r.erro).toBeNull();
    expect(r.linhas[0]!.g.error!.message).toContain(MSG_S2_SEM_PROTECAO);
  });
  it("a primeira ligação também para: é com essa sessão que se liga a identidade errada", async () => {
    await gravar(P, true);
    const s = await emite("password");
    expect(s.deixou).toBe(true); // controle
    await db.exec(SQL_DESLIGA_GATILHOS);
    expect((await emite("password")).mensagem).toContain(MSG_S2_SEM_PROTECAO);
    expect((await renova(s)).deixou).toBe(false);
  });
  it("o que não depende do Hub continua: quem está dentro lê e renova, e a reserva abre", async () => {
    const dona = await contaLigada();
    await db.exec(SQL_DESLIGA_GATILHOS);
    expect(await le(dona)).toBe(1);
    expect((await renova(dona)).deixou).toBe(true);
    await reserva(true);
    const pelaReserva = await emite("password");
    expect(pelaReserva).toMatchObject({ deixou: true, marca: P });
    expect(await le(pelaReserva)).toBe(1);
  });
});

describe("a volta da proteção", () => {
  it("desligar e religar entre duas olhadas não passa despercebido: nega até registrar e por mais 6 minutos", async () => {
    await contaLigada();
    await db.exec(SQL_DESLIGA_GATILHOS);
    await db.exec(SQL_LIGA_GATILHOS); // ninguém olhou no meio
    expect(await situacao()).toBe("mudou");
    expect((await emite("oauth")).deixou).toBe(false);
    expect((await vigia()).protecoes).toBe("voltou_ha_pouco"); // a volta do vigia registra
    expect((await emite("oauth")).deixou).toBe(false);
    await db.exec("update hub_protecao set valendo_desde = now() - interval '5 minutes 30 seconds'");
    expect((await emite("oauth")).deixou).toBe(false);
    await vigia(); // olhar de novo não recomeça a contagem
    await db.exec("update hub_protecao set valendo_desde = now() - interval '6 minutes 1 second'");
    expect((await emite("oauth")).deixou).toBe(true); // volta sozinho
  });
  it("com a proteção caída o vigia não registra volta nenhuma", async () => {
    await db.exec(SQL_DESLIGA_GATILHOS);
    expect((await vigia()).protecoes).toBe("caida");
    await db.exec(SQL_LIGA_GATILHOS);
    expect(await situacao()).toBe("mudou");
  });
  it("o ataque do código guardado durante a queda morre na espera", async () => {
    await gravar(P, true); // primeira ligação pendente; quem tem a senha antiga já estava com a sessão aberta
    await db.exec(SQL_DESLIGA_GATILHOS);
    await identidade(X); // liga a própria identidade e guarda o código
    await db.query("delete from auth.identities where provider_id = $1", [X]); // e desliga direto no Auth
    await db.exec(SQL_LIGA_GATILHOS);
    await identidade(P); // o dono liga a conta
    expect((await emite("oauth")).deixou).toBe(false); // sem a espera, este código daria token com a marca do dono
    await vigia();
    expect((await emite("oauth")).deixou).toBe(false);
  });
});

// ------------------------------------------------------------------------------------- a senha e o e-mail

describe("quem só sabe a senha antiga não tranca o dono", () => {
  const trocar = (campo: string, valor: string) => db.query(`update auth.users set ${campo} = $2 where id = $1`, [conta, valor]);
  const senha = async () => (await db.query<{ s: string }>("select encrypted_password as s from auth.users where id = $1", [conta])).rows[0]!.s;
  const tempoPassa = () => db.exec("update hub_credencial set ate = now() - interval '1 second'; update hub_reserva set encerrada_em = null");
  const recusada = new RegExp(MSG_CREDENCIAL);
  /**
   * O controle: a trava desta seção abriu, e a dona troca. Com a convivência instalada, quem virou troca a senha no Hub:
   * a troca direta é recusada, mas por OUTRO motivo, e é a mensagem que mostra que a trava daqui já não segura.
   */
  const donaTroca = async (valor: string) => {
    if (mundo.todosViraram) return expect(trocar("encrypted_password", valor)).rejects.toThrow(new RegExp(MSG_SENHA_NO_HUB));
    await trocar("encrypted_password", valor);
  };

  it("na sessão da primeira ligação: senha, e-mail, pedido de troca de e-mail e telefone são recusados", async () => {
    await gravar(P, true);
    expect((await emite("password")).deixou).toBe(true); // o ataque: sessão aberta com a senha antiga
    for (const [campo, valor] of [["encrypted_password", "nova"], ["email", "ladrao@exemplo.test"], ["email_change", "ladrao@exemplo.test"], ["phone", "5511"], ["phone_change", "5511"]] as const) {
      await expect(trocar(campo, valor), campo).rejects.toThrow(recusada);
    }
    // e sair da sessão com o pedido em curso não ajuda: enquanto a conta não liga, ninguém troca
    await db.query("delete from auth.sessions where user_id = $1", [conta]);
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
    expect(await senha()).toBe("senha-antiga");
  });
  it("o resto da conta continua gravável: o Auth grava o último acesso e os dados da pessoa em toda entrada", async () => {
    await gravar(P, true);
    await db.query("update auth.users set last_sign_in_at = now() where id = $1", [conta]);
    await db.query("update auth.users set encrypted_password = encrypted_password, email_change = '' where id = $1", [conta]);
  });
  it("pedido que já estava em curso quando a conta ligou não passa, mesmo que ele saia da sessão no meio", async () => {
    await gravar(P, true);
    const ladrao = await emite("password");
    await contaLigada();
    await db.query("delete from auth.sessions where id = $1", [ladrao.sessao]); // saiu, ou foi encerrada
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
  });
  it("se o banco não puder apagar a sessão dele no Auth, a troca segue recusada enquanto ela existir", async () => {
    await gravar(P, true);
    await contaLigada();
    await db.query("insert into auth.sessions (user_id) values ($1)", [conta]); // sessão que o banco não viu nascer pelo Hub
    await tempoPassa();
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
    await db.query("select public.encerrar_sessoes($1)", [conta]);
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada); // encerrada agora: o pedido em curso não passa
    await tempoPassa();
    await emite("oauth");
    await donaTroca("nova"); // controle: sem ela, a dona troca
  });
  it("a troca legítima: a dona, dentro pelo Hub, troca a senha e o e-mail", async () => {
    await contaLigada();
    await tempoPassa();
    await donaTroca("senha-da-dona");
    await trocar("email_change", "nova@exemplo.test");
    await trocar("email", "nova@exemplo.test");
    expect(await senha()).toBe(mundo.todosViraram ? "senha-antiga" : "senha-da-dona");
  });
  it("só sessão nascida pelo Hub libera a troca: a que nasceu na reserva, mesmo registrada, segura", async () => {
    await contaLigada();
    await tempoPassa();
    await reserva(true);
    const pelaReserva = await emite("password");
    expect(pelaReserva.deixou).toBe(true);
    // A reserva venceu sozinha há 10 minutos: ninguém a desligou, e nenhum gatilho encerrou a sessão.
    const venceu = "alter table hub_reserva disable trigger user; update hub_reserva set expira_em = now() - interval '10 minutes', encerrada_em = null; alter table hub_reserva enable trigger user";
    await db.exec(`${venceu}; update hub_credencial set ate = now() - interval '1 second'`);
    // controle: a sessão existe no Auth e está registrada, com o método que não é "hub"
    const r = await db.query<{ metodo: string }>("select h.metodo from hub_sessao h join auth.sessions s on s.id = h.session_id where s.id = $1", [pelaReserva.sessao]);
    expect(r.rows.map((l) => l.metodo)).toEqual(["reserva"]);
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
    // e é essa condição que segura: sem ela, na mesma situação, a troca passaria
    const f = (await db.query<{ d: string }>("select pg_get_functiondef('public.credencial_travada(uuid)'::regprocedure) as d")).rows[0]!.d;
    const semACondicao = f.replace("and h.metodo = 'hub'", "");
    expect(semACondicao).not.toBe(f);
    await db.exec(semACondicao);
    try {
      await donaTroca("passou-sem-a-condicao");
    } finally {
      await db.exec(f);
    }
  });
  it("com a reserva ligada ninguém troca (nela a senha antiga abre sessão), e entrar por ela continua normal", async () => {
    await contaLigada();
    await tempoPassa();
    await reserva(true);
    expect((await emite("password")).deixou).toBe(true);
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
    await db.query("delete from auth.sessions where user_id = $1", [conta]); // sair da sessão no meio não ajuda
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
    await reserva(false);
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada); // acabou agora há pouco
    await tempoPassa();
    await donaTroca("nova");
  });
  it("a reserva que vence sozinha também deixa a folga", async () => {
    await contaLigada();
    await tempoPassa();
    await db.exec("update hub_reserva set ligado = true, expira_em = now() - interval '30 seconds'; update hub_reserva set encerrada_em = null");
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
  });
  it("a conta que muda de pessoa: a sessão que a pessoa anterior tinha não troca a senha", async () => {
    await gravar(P, true, "aviso", 10);
    await identidade(P);
    await emite("oauth");
    await gravar(P, true, "entrada", 10);
    await tempoPassa();
    await gravar(Q, true, "aviso", 20);
    await expect(trocar("encrypted_password", "nova")).rejects.toThrow(recusada);
  });
  it("o time troca a senha de uma conta travada, e isso encerra as sessões de quem estava nela", async () => {
    await gravar(P, true);
    await emite("password");
    const hash = ["$2", "b$10$", "N".repeat(53)].join("");
    expect((await db.query<{ r: boolean }>("select public.trocar_senha_pelo_time($1, $2) as r", [conta, hash])).rows[0]!.r).toBe(true);
    expect(await senha()).toBe(hash);
    expect((await db.query("select 1 from auth.sessions where user_id = $1", [conta])).rows.length).toBe(0);
    // a licença do time não fica valendo, nem para o resto da mesma transação
    await expect(
      db.transaction(async (tx) => {
        await tx.query("select public.trocar_senha_pelo_time($1, $2)", [conta, hash]);
        await tx.query("update auth.users set encrypted_password = 'nova' where id = $1", [conta]);
      }),
    ).rejects.toThrow(recusada);
    await expect(db.query("select public.trocar_senha_pelo_time($1, 'em claro')", [conta])).rejects.toThrow(/bcrypt/);
    expect((await como(db, "authenticated", { sub: conta }, "select public.trocar_senha_pelo_time($1, $2)", [conta, hash])).erro).toMatch(/permission denied/);
  });
  it("conta sem relação com o Hub e sem sessão aberta segue como antes; apagar a conta também", async () => {
    await donaTroca("nova");
    await gravar(P, true);
    await db.query("delete from auth.users where id = $1", [conta]);
    expect((await db.query("select 1 from hub_credencial")).rows.length).toBe(0);
  });
});

// -------------------------------------------------------------------------------------- limpeza das sessões

describe("o registro das sessões não cresce para sempre", () => {
  const limpar = async () => (await db.query<{ n: number }>("select public.limpar_sessoes_antigas() as n")).rows[0]!.n;
  const envelhecer = (dias: number) => db.query("update hub_sessao set criada_em = now() - make_interval(days => $1)", [dias]);
  const registradas = async () => (await db.query("select 1 from hub_sessao")).rows.length;

  it("sai a que o Auth já não tem; a que ainda existe fica e continua lendo, por mais velha que seja", async () => {
    const dona = await contaLigada();
    const outroAparelho = await emite("oauth");
    await db.query("delete from auth.sessions where id = $1", [outroAparelho.sessao]); // ela saiu desse aparelho
    await envelhecer(400);
    expect(await limpar()).toBe(1);
    expect(await registradas()).toBe(1);
    expect(await le(dona)).toBe(1);
    expect((await renova(dona)).deixou).toBe(true);
  });
  it("a recente fica, mesmo que o Auth não a tenha mais", async () => {
    const s = await contaLigada();
    await db.query("delete from auth.sessions where id = $1", [s.sessao]);
    expect(await limpar()).toBe(0);
  });
  it("se o banco não enxerga as sessões do Auth, não limpa nada ('não vi' não é 'não existe')", async () => {
    const dona = await contaLigada();
    await envelhecer(400);
    await db.exec("alter table auth.sessions rename to sessions_fora");
    try {
      expect(await limpar()).toBe(-1);
    } finally {
      await db.exec("alter table auth.sessions_fora rename to sessions");
    }
    // tabela com trava por linha que esconde tudo de quem não a pode pular
    await db.exec("create role sem_pular nologin; grant all on schema public, auth to sem_pular; grant all on all tables in schema public, auth to sem_pular; alter table auth.sessions enable row level security; alter function public.limpar_sessoes_antigas(int) owner to sem_pular; alter function public.credencial_travada(uuid) owner to sem_pular");
    try {
      expect(await limpar()).toBe(-1);
      expect((await db.query<{ t: boolean }>("select public.credencial_travada($1) as t", [conta])).rows[0]!.t).toBe(true);
    } finally {
      await db.exec("alter table auth.sessions disable row level security; alter function public.limpar_sessoes_antigas(int) owner to postgres; alter function public.credencial_travada(uuid) owner to postgres");
    }
    expect(await registradas()).toBe(1);
    expect(await le(dona)).toBe(1);
  });
});
