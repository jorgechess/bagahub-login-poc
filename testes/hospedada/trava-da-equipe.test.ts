// Quem mexe no acesso de quem: só um dono mexe em quem é da equipe ou é dono, e ninguém no próprio. A trava é do banco do
// Hub: vale para as rotas JSON, para as páginas e para quem fala direto com a API de dados. E não segura o que não é
// pessoa: o sistema que confirma uma conta, os gatilhos e a entrega dos avisos.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Navegador } from "../../src/prova/navegador.ts";
import { Auth, Dados } from "../../src/lib/supabase.ts";
import { CADASTRO, subirMundo, type MundoDasTelas, type PessoaDaTela } from "./mundo-das-telas.ts";

type Obj = Record<string, unknown>;
const CONTA_DE_FORA = "aaaaaaaa-0000-4000-8000-00000000000a";

describe("só um dono mexe no acesso e nas ligações de quem é da equipe", { timeout: 60_000 }, () => {
  let m: MundoDasTelas;
  beforeAll(async () => {
    m = await subirMundo();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  }, 90_000);
  afterAll(() => {
    vi.restoreAllMocks();
    m.fechar();
  });
  beforeEach(() => m.limpar());

  const pedir = async (nav: Navegador, rota: string, json: Obj) => {
    const v = await nav.ir(`${m.web.hub}${rota}`, { metodo: "POST", json });
    return { status: v.status, corpo: JSON.parse(v.texto) as Obj };
  };
  // pular_colisao (só no modo de teste): a checagem de colisão responderia antes, e quem se quer ouvir é o banco do Hub.
  const ATOS = (id: string): [string, Obj][] => [
    ["/equipe/acessos/retirar", { pessoa_id: id, sistema: "a" }],
    ["/equipe/acessos", { pessoa_id: id, sistema: "a", papel: "admin" }],
    ["/equipe/acessos", { pessoa_id: id, sistema: "b", papel: "jogador" }],
    ["/equipe/ligacoes", { pessoa_id: id, sistema: "a", conta_ref: CONTA_DE_FORA, pular_colisao: true }],
    ["/equipe/ligacoes", { pessoa_id: id, sistema: "b", a_criar: true, pular_colisao: true }],
    ["/equipe/ligacoes/recusar", { pessoa_id: id, sistema: "a" }],
    ["/equipe/ligacoes/apagar", { pessoa_id: id, sistema: "a" }],
  ];
  const foto = async () => JSON.stringify([(await m.H.db.query("select pessoa_id, sistema_id, papel, nivel from acessos order by 1, 2")).rows, (await m.H.db.query("select pessoa_id, sistema_id, conta_ref, estado from contas_ligadas order by 1, 2")).rows, (await m.H.db.query("select count(*)::int from auditoria")).rows]);
  /** Alguém da equipe que também joga: tem conta e acesso no Sistema A. */
  async function comConta(nick: string, papel: "equipe" | "dono") {
    const q = await m.daEquipe(nick, papel);
    await m.H.db.query("insert into contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values ($1, 'a', $2, 'confirmada', $1)", [q.p.id, await m.contaDeSempre("a", nick)]);
    await m.H.db.query("insert into acessos (pessoa_id, sistema_id, papel, concedido_por) values ($1, 'a', 'coach', $1)", [q.p.id]);
    return q;
  }

  it("o golpe: alguém da equipe desliga a conta de um colega e a liga a outra pessoa. Não passa do primeiro passo", async () => {
    const mal = await m.daEquipe("time_teste");
    const colega = await comConta("colega_teste", "equipe");
    const laranja = await m.pessoa("laranja_teste", { criouSenha: true });
    const conta = await m.um<string>(m.H.db, "select conta_ref from contas_ligadas where pessoa_id = $1", [colega.p.id]);
    const apagou = await pedir(mal.nav, "/equipe/ligacoes/apagar", { pessoa_id: colega.p.id, sistema: "a" });
    await pedir(mal.nav, "/equipe/ligacoes", { pessoa_id: laranja.id, sistema: "a", conta_ref: conta });
    expect((await m.H.db.query("select pessoa_id, estado from contas_ligadas where conta_ref = $1", [conta])).rows).toEqual([{ pessoa_id: colega.p.id, estado: "confirmada" }]);
    expect(apagou).toEqual({ status: 403, corpo: { erro: "Só um dono mexe na conta de alguém do time." } });
  });
  it("pelas rotas JSON: a equipe não mexe em colega nem em dono, ninguém mexe em si, e o dono mexe nos outros", async () => {
    const equipe = await comConta("time_teste", "equipe");
    const colega = await comConta("colega_teste", "equipe");
    const dono = await comConta("dono_teste", "dono");
    const outroDono = await comConta("socio_teste", "dono");
    const antes = await foto();
    const recusados: [string, Navegador, PessoaDaTela, number][] = [
      ["equipe em colega", equipe.nav, colega.p, 403],
      ["equipe em dono", equipe.nav, dono.p, 403],
      ["equipe em si", equipe.nav, equipe.p, 409],
      ["dono em si", dono.nav, dono.p, 409],
    ];
    for (const [nome, nav, alvo, status] of recusados) {
      for (const [rota, f] of ATOS(alvo.id)) expect((await pedir(nav, rota, f)).status, `${nome}: ${rota}`).toBe(status);
      expect(await foto(), nome).toBe(antes);
    }
    for (const alvo of [colega.p, outroDono.p]) {
      expect(await pedir(dono.nav, "/equipe/acessos/retirar", { pessoa_id: alvo.id, sistema: "a" })).toEqual({ status: 200, corpo: { retirados: 1 } });
      expect((await pedir(dono.nav, "/equipe/ligacoes/apagar", { pessoa_id: alvo.id, sistema: "a" })).status).toBe(200);
      expect((await pedir(dono.nav, "/equipe/acessos", { pessoa_id: alvo.id, sistema: "b" })).status).toBe(201);
    }
    // Quem saiu da equipe volta a ser um jogador como os outros.
    await m.H.db.query("select public.por_papel($1, 'nenhum')", [colega.p.id]);
    expect((await pedir(equipe.nav, "/equipe/acessos/retirar", { pessoa_id: colega.p.id, sistema: "b" })).corpo).toEqual({ retirados: 1 });
  });
  it("com jogador, a equipe segue fazendo tudo, com quem fez anotado; o que não muda nada não é anotado", async () => {
    const { p: eu, nav } = await m.daEquipe("time_teste");
    const p = await m.pessoa("ana_teste", { criouSenha: true });
    const conta = await m.contaDeSempre("a", "ana_la");
    const alvo = { pessoa_id: p.id, sistema: "a" };
    for (let i = 0; i < 2; i++) {
      expect(await pedir(nav, "/equipe/ligacoes", { ...alvo, conta_ref: conta })).toEqual({ status: 201, corpo: { ok: true } });
      expect(await pedir(nav, "/equipe/acessos", alvo)).toEqual({ status: 201, corpo: { ok: true } });
    }
    expect((await pedir(nav, "/equipe/acessos", { ...alvo, papel: "coach" })).status).toBe(201);
    expect(await pedir(nav, "/equipe/ligacoes/recusar", alvo)).toEqual({ status: 200, corpo: { ok: true } });
    expect((await pedir(nav, "/equipe/acessos/retirar", alvo)).corpo).toEqual({ retirados: 1 });
    expect((await pedir(nav, "/equipe/acessos/retirar", alvo)).corpo).toEqual({ retirados: 0 });
    expect(await pedir(nav, "/equipe/ligacoes/apagar", alvo)).toEqual({ status: 200, corpo: { ok: true } });
    for (const rota of ["recusar", "apagar"]) expect((await pedir(nav, `/equipe/ligacoes/${rota}`, alvo)).status, rota).toBe(400); // já não há ligação
    expect((await m.H.db.query("select o_que from auditoria where alvo ->> 'pessoa' = $1 and quem = $2 order by id", [p.id, eu.id])).rows.map((l) => (l as { o_que: string }).o_que)).toEqual(["ligacao", "concessao", "concessao", "ligacao_recusada", "retirada", "ligacao_apagada"]);
  });
  it("direto na API de dados: as funções conferem o token, e a chave do servidor não grava mais acesso, ligação nem pessoa", async () => {
    const equipe = await m.daEquipe("time_teste");
    const colega = await comConta("colega_teste", "equipe");
    const p = await m.pessoa("ana_teste", { criouSenha: true, conta: { a: "de sempre" } });
    const antes = await foto();
    const auth = new Auth(m.H.api, "sb_p");
    const semCodigo = (await auth.senha("time_teste@contas.interno.test", CADASTRO)).corpo.access_token;
    const jogador = (await auth.senha("ana_teste@contas.interno.test", CADASTRO)).corpo.access_token;
    const chamadas: [string, Obj][] = [["dar_acesso", { p_sistema: "b", p_papel: "admin" }], ["retirar_acesso", { p_sistema: "a" }], ["ligar_conta", { p_sistema: "b" }], ["recusar_ligacao", { p_sistema: "a" }], ["apagar_ligacao", { p_sistema: "a" }]];
    for (const [f, args] of chamadas) {
      for (const bearer of [semCodigo, jogador, undefined]) {
        for (const alvo of [p.id, colega.p.id]) expect((await new Dados(m.H.api, "sb_p", bearer).rpc(f, { p_pessoa: alvo, ...args })).status, f).toBe(403);
      }
      expect((await new Dados(m.H.api, "sb_s").rpc(f, { p_pessoa: p.id, ...args })).status, f).toBe(403);
    }
    const servidor = new Dados(m.H.api, "sb_s");
    const aqui = `pessoa_id=eq.${p.id}&sistema_id=eq.a`;
    expect((await servidor.apagar("acessos", aqui)).status).toBe(403);
    expect((await servidor.mudar("contas_ligadas", aqui, { estado: "recusada" })).status).toBe(403);
    expect((await servidor.inserir("acessos", { pessoa_id: p.id, sistema_id: "b", papel: "jogador", concedido_por: p.id })).status).toBe(403);
    expect((await servidor.mudar("pessoas", `id=eq.${colega.p.id}`, { ativo: false })).status).toBe(403);
    expect((await servidor.ler("acessos", `select=papel&${aqui}`)).corpo).toHaveLength(1); // ler continua
    expect(await foto()).toBe(antes);
    void equipe;
  });
  it("o que não é pessoa segue trabalhando: a conta que o sistema cria para alguém da equipe é confirmada, e os avisos saem", async () => {
    const dono = await m.daEquipe("dono_teste", "dono");
    const colega = await m.daEquipe("colega_teste");
    expect((await pedir(dono.nav, "/equipe/ligacoes", { pessoa_id: colega.p.id, sistema: "a", a_criar: true })).status).toBe(201);
    expect((await pedir(dono.nav, "/equipe/acessos", { pessoa_id: colega.p.id, sistema: "a" })).status).toBe(201);
    const pronto = () => m.um<boolean>(m.H.db, "select exists (select 1 from contas_ligadas where pessoa_id = $1 and estado = 'confirmada' and conta_ref is not null) and not exists (select 1 from fila_avisos where entregue_em is null)", [colega.p.id]);
    for (let i = 0; i < 100 && !(await pronto()); i++) await new Promise((ok) => setTimeout(ok, 50));
    expect(await pronto()).toBe(true);
    // Um dono manda a pessoa trocar a senha, e o Auth a apaga: nada disso passa por estas permissões.
    expect((await pedir(dono.nav, "/equipe/senha", { pessoa_id: colega.p.id })).status).toBe(200);
    expect((await new Auth(m.H.api, "sb_s").apagarUsuario(colega.p.id)).status).toBe(200);
    expect(await m.um(m.H.db, "select count(*)::int from acessos where pessoa_id = $1", [colega.p.id])).toBe(0);
  });
  it("nas páginas: o que a pessoa não pode some, com o motivo numa linha; abrir pelo endereço ou enviar também não passa", async () => {
    const equipe = await comConta("time_teste", "equipe");
    const colega = await comConta("colega_teste", "equipe");
    const dono = await m.daEquipe("dono_teste", "dono");
    const ver = async (nav: Navegador, caminho: string) => nav.ir(`${m.web.hub}${caminho}`);
    const antes = await foto();
    for (const [alvo, motivo] of [[colega.p, "Ele é da equipe: só um dono mexe no acesso e na senha dele."], [equipe.p, "Esta é a sua conta: ninguém mexe no próprio acesso. Peça a um dono."]] as const) {
      const pagina = await ver(equipe.nav, `/jogador?id=${alvo.id}`);
      expect(pagina.texto).toContain(motivo);
      expect(pagina.texto).not.toMatch(/\/jogador\/(liberar|retirar|provisoria)/);
      for (const caminho of [`liberar?id=${alvo.id}&sistema=b`, `retirar?id=${alvo.id}&sistema=a`, `provisoria?id=${alvo.id}`]) {
        const v = await ver(equipe.nav, `/jogador/${caminho}`);
        expect([v.status, v.texto.includes(motivo)], caminho).toEqual([403, true]);
      }
      for (const [rota, f] of [["liberar", { sistema: "b", conta_b: "nova" }], ["retirar", { sistema: "a" }], ["provisoria", {}]] as const) {
        expect((await equipe.nav.ir(`${m.web.hub}/jogador/${rota}`, { metodo: "POST", formulario: { id: alvo.id, ...f } })).status, rota).toBe(403);
      }
    }
    expect(await foto()).toBe(antes);
    expect((await ver(dono.nav, `/jogador?id=${colega.p.id}`)).texto).toMatch(/\/jogador\/retirar[\s\S]*\/jogador\/provisoria/);
  });
});
