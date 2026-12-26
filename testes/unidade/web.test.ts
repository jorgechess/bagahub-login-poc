// Testa o código da prova (páginas do Hub, servidor do sistema, provedor falso, navegador dos testes)
// contra um Supabase de MENTIRA, feito aqui. Prova que o nosso código decide certo dado o que o Auth
// responde; NÃO prova que o Auth de verdade responde assim. Isso é o trabalho do GitHub Actions.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { criarHub, depoisDaTentativa } from "../../src/web/hub.ts";
import { criarSistema } from "../../src/web/sistema.ts";
import { criarFalso } from "../../src/falso/servidor.ts";
import { Navegador, quemEsta } from "../../src/prova/navegador.ts";
import { DOMINIO_INTERNO, PROVEDOR_HUB, retornoDoSistema } from "../../src/config.ts";
import { enderecoInterno } from "../../src/lib/regras.ts";

/** Todo identificador que chega de fora é conferido: os testes usam números de verdade, inventados. */
const CONTA = "c0c0c0c0-0000-4000-8000-000000000001";
const SUB = "5b5b5b5b-0000-4000-8000-000000000001";

interface Chamada {
  metodo: string;
  caminho: string;
  corpo: unknown;
  bearer: string;
}
type Responder = (c: Chamada) => [number, unknown] | undefined;

class Mentira {
  chamadas: Chamada[] = [];
  responder: Responder = () => undefined;
  private readonly servidor: Server;
  base = "";
  constructor() {
    this.servidor = createServer(async (req, res) => {
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      const cru = Buffer.concat(partes).toString("utf8");
      let corpo: unknown = cru;
      try {
        corpo = cru ? JSON.parse(cru) : null;
      } catch {
        /* formulário */
      }
      const chamada: Chamada = { metodo: req.method ?? "", caminho: req.url ?? "", corpo, bearer: (req.headers.authorization ?? "").replace(/^Bearer /, "") };
      this.chamadas.push(chamada);
      const [status, saida] = this.responder(chamada) ?? [200, chamada.metodo === "GET" ? [] : {}];
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(saida));
    });
  }
  async ligar(): Promise<void> {
    await new Promise<void>((ok) => this.servidor.listen(0, "127.0.0.1", () => ok()));
    this.base = `http://127.0.0.1:${(this.servidor.address() as AddressInfo).port}`;
  }
  desligar = () => new Promise<void>((ok) => this.servidor.close(() => ok()));
  teve = (metodo: string, trecho: string) => this.chamadas.filter((c) => c.metodo === metodo && c.caminho.includes(trecho));
}

const escutar = async (s: Server): Promise<string> => {
  await new Promise<void>((ok) => s.listen(0, "127.0.0.1", () => ok()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

const identidadeDoHub = (id: string, sub: string) => ({ identity_id: id, id, user_id: CONTA, provider: PROVEDOR_HUB, identity_data: { sub } });

// ------------------------------------------------------------------------------------------------- Hub

describe("páginas do Hub", () => {
  const sb = new Mentira();
  let hub: ReturnType<typeof criarHub>;
  let web = "";
  let acessos: string[] = ["a"];
  let consentimentos: unknown[] = [];

  beforeAll(async () => {
    await sb.ligar();
    hub = criarHub({ api: sb.base, web: "http://hub.invalid", anon: "anon", servico: "servico", hubParaSistema: { a: "x", b: "y" }, webDoSistema: { a: "http://127.0.0.1:1", b: "http://127.0.0.1:1" }, modoTeste: false });
    web = await escutar(hub.servidor);
  });
  afterAll(async () => {
    hub.parar();
    hub.servidor.close();
    await sb.desligar();
  });
  beforeEach(() => {
    acessos = ["a"];
    consentimentos = [];
    sb.chamadas = [];
    sb.responder = (c) => {
      const email = enderecoInterno("ana_teste");
      if (c.metodo === "POST" && c.caminho.includes("/token?grant_type=password")) {
        const f = c.corpo as { email: string; password: string };
        return f.email === email && f.password === "certa" ? [200, { access_token: "tok-ana", refresh_token: "r" }] : [400, { error: "invalid_grant" }];
      }
      if (c.metodo === "GET" && c.caminho === "/auth/v1/user") return c.bearer === "tok-ana" ? [200, { id: "u-ana", email }] : [401, {}];
      if (c.metodo === "GET" && c.caminho.startsWith("/auth/v1/admin/users/u-ana")) return [200, { id: "u-ana", email }];
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/pessoas")) {
        if (c.caminho.includes("nick=ilike.")) return [200, decodeURIComponent(c.caminho).toLowerCase().includes("ilike.ana\\_teste") ? [{ id: "u-ana", nick: "ana_teste", ativo: true }] : []];
        return [200, [{ id: "u-ana", nick: "ana_teste", papel_hub: "nenhum", ativo: true, trocar_senha: false }]];
      }
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/sistemas")) return [200, [{ id: "a", client_id: "cli-a" }, { id: "b", client_id: "cli-b" }]];
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/acessos")) {
        const s = /sistema_id=eq\.([ab])/.exec(c.caminho)?.[1] ?? "";
        return [200, acessos.includes(s) ? [{ sistema_id: s }] : []];
      }
      if (c.metodo === "GET" && c.caminho.endsWith("/oauth/authorizations/AUT-A")) return [200, { authorization_id: "AUT-A", client: { id: "cli-a" } }];
      if (c.metodo === "GET" && c.caminho.endsWith("/oauth/authorizations/AUT-B")) return [200, { authorization_id: "AUT-B", client: { id: "cli-b" } }];
      if (c.metodo === "GET" && c.caminho.endsWith("/oauth/authorizations/ANTIGA-A")) return [200, { redirect_url: `${retornoDoSistema("a")}?code=antigo` }];
      if (c.caminho.includes("/rpc/senha_para_o_sistema")) return [200, null]; // a pessoa ainda não escolheu senha: nada a mandar
      if (c.metodo === "POST" && c.caminho.includes("/consent")) {
        consentimentos.push(c.corpo);
        const aprovou = (c.corpo as { action: string }).action === "approve";
        return [200, { redirect_url: `${retornoDoSistema(c.caminho.includes("AUT-A") ? "a" : "b")}?${aprovou ? "code=novo" : "error=access_denied"}` }];
      }
      return undefined;
    };
  });

  const logada = async (next = "/") => {
    const nav = new Navegador();
    const v = await nav.ir(`${web}/login`, { metodo: "POST", formulario: { nick: "ana_teste", senha: "certa", next } });
    return { nav, v };
  };

  it("nick inexistente tenta um endereço que não existe, nunca o de outra pessoa", async () => {
    const nav = new Navegador();
    const v = await nav.ir(`${web}/login`, { metodo: "POST", formulario: { nick: "ninguem_aqui", senha: "x" } });
    expect(v.status).toBe(401);
    const tentativa = sb.teve("POST", "grant_type=password")[0]!.corpo as { email: string };
    expect(tentativa.email).toMatch(new RegExp(`^nao-existe-[0-9a-f]+@${DOMINIO_INTERNO.replace(/\./g, "\\.")}$`));
  });
  it("nick fora do formato nem consulta o banco", async () => {
    await new Navegador().ir(`${web}/login`, { metodo: "POST", formulario: { nick: "ana%", senha: "x" } });
    expect(sb.teve("GET", "/rest/v1/pessoas").length).toBe(0);
  });
  it("entra com o nick em maiúsculas e senha certa", async () => {
    const nav = new Navegador();
    const v = await nav.ir(`${web}/login`, { metodo: "POST", formulario: { nick: "ANA_TESTE", senha: "certa" } });
    expect(v.status).toBe(200);
    expect(quemEsta(v.texto)).toBe("ana_teste");
  });
  it("o destino do login nunca sai do Hub", async () => {
    for (const next of ["https://fora.test/x", "//fora.test/x", "/\\fora.test"]) {
      const { v } = await logada(next);
      expect(v.url, next).toBe(`${web}/conta`); // o "/" de quem entrou é a conta
    }
  });
  it("consentimento: sem sessão manda para o login e volta para a mesma autorização", async () => {
    const v = await new Navegador().ir(`${web}/oauth/consent?authorization_id=AUT-A`);
    expect(new URL(v.url).pathname).toBe("/login");
    expect(v.texto).toContain("/oauth/consent?authorization_id=AUT-A");
  });
  it("consentimento: com acesso, aprova e devolve o código", async () => {
    const { nav } = await logada();
    const v = await nav.ir(`${web}/oauth/consent?authorization_id=AUT-A`, { pararEm: (d) => d.startsWith(retornoDoSistema("a")) });
    expect(v.destino).toContain("code=novo");
    expect(consentimentos).toEqual([{ action: "approve" }]);
  });
  it("consentimento: sem acesso ao sistema, nega e não redireciona", async () => {
    const { nav } = await logada();
    const v = await nav.ir(`${web}/oauth/consent?authorization_id=AUT-B`, { pararEm: () => true });
    expect(v.status).toBe(403);
    expect(v.destino).toBeUndefined();
    expect(consentimentos).toEqual([{ action: "deny" }]);
  });
  it("consentimento antigo (só redirect_url): com acesso segue; sem acesso não segue", async () => {
    const { nav } = await logada();
    const com = await nav.ir(`${web}/oauth/consent?authorization_id=ANTIGA-A`, { pararEm: (d) => d.startsWith(retornoDoSistema("a")) });
    expect(com.destino).toContain("code=antigo");
    acessos = [];
    const sem = await nav.ir(`${web}/oauth/consent?authorization_id=ANTIGA-A`, { pararEm: () => true });
    expect(sem.status).toBe(403);
    expect(sem.destino).toBeUndefined();
    expect(consentimentos).toEqual([]); // nada a aprovar: o Auth já tinha aprovado
  });
  it("as rotas do time recusam quem não é do time; os atalhos de teste não existem fora do modo de teste", async () => {
    const { nav } = await logada();
    const v = await nav.ir(`${web}/equipe/acessos`, { metodo: "POST", json: { pessoa_id: "u-ana", sistema: "a" } });
    expect(v.status).toBe(403);
    expect(sb.teve("POST", "/rest/v1/acessos").length).toBe(0);
    expect((await nav.ir(`${web}/__teste/caminho`, { metodo: "POST", json: {} })).status).toBe(404);
  });
});

// --------------------------------------------------------------------------------------------- Sistema

describe("servidor do sistema: conferência da conta a cada entrada, aviso e retirada local", () => {
  const sb = new Mentira();
  const hubMentira = new Mentira();
  let sis: ReturnType<typeof criarSistema>;
  const navTime = new Navegador();
  const comoTime = (caminho: string, corpo: unknown, nav = navTime) => nav.ir(`${web}${caminho}`, { metodo: "POST", json: corpo });
  let web = "";
  let contaPrevista: string | null = CONTA;
  let linhaLocal: Record<string, unknown>[] = [];
  let identidades = [identidadeDoHub("iid-1", SUB)];
  /** O que o banco responde à função que grava o estado (a decisão é dele, não do servidor). */
  let respostaDoBanco: [number, unknown] = [200, "gravado"];
  let respostaDaLimpeza: [number, unknown] = [200, 0];
  let respostaDosRegistros: [number, unknown] = [200, [{ texto: "registro" }]];

  beforeAll(async () => {
    await sb.ligar();
    await hubMentira.ligar();
    sis = criarSistema({ sistema: "a", api: sb.base, web: "http://sis.invalid", anon: "anon", servico: "servico", hubApi: hubMentira.base, hubAnon: "hub-anon", chaveSistema: "chave-a", segredoDoHub: "do-hub", segredoDoVigia: "segredo-do-vigia-de-teste", modoTeste: true, vigiaS: 3600 });
    web = await escutar(sis.servidor);
    // Alguém do time entra com o login de sempre: a sessão dela é o que abre as rotas do time.
    sb.responder = (c) => (c.caminho.includes("grant_type=password") ? [200, { access_token: "tok-time", refresh_token: "r" }] : undefined);
    await navTime.ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "time@exemplo.test", senha: "s" }, pararEm: () => true });
  });
  afterAll(async () => {
    sis.parar();
    sis.servidor.close();
    await sb.desligar();
    await hubMentira.desligar();
  });
  beforeEach(() => {
    contaPrevista = CONTA;
    linhaLocal = [];
    identidades = [identidadeDoHub("iid-1", SUB)];
    sb.chamadas = [];
    hubMentira.chamadas = [];
    sb.responder = (c) => {
      if (c.caminho.includes("/rpc/eh_do_time")) return [200, c.bearer === "tok-time"];
      if (c.metodo === "POST" && c.caminho.includes("grant_type=pkce")) return [200, { access_token: "tok", refresh_token: "r", provider_token: "token-do-hub" }];
      if (c.metodo === "GET" && c.caminho === "/auth/v1/user") return [200, { id: CONTA, identities: identidades }];
      if (c.metodo === "GET" && c.caminho.startsWith("/auth/v1/admin/users/")) return [200, { id: CONTA, email: "x@exemplo.test" }];
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/hub_estado")) return [200, linhaLocal];
      if (c.metodo === "POST" && c.caminho.includes("/rpc/identidades_hub")) return [200, identidades.map((i) => i.identity_data.sub)];
      if (c.metodo === "POST" && c.caminho.includes("/rpc/gravar_estado_do_hub")) return respostaDoBanco;
      if (c.metodo === "POST" && c.caminho.includes("/rpc/limpar_hub_sub")) return respostaDaLimpeza;
      if (c.metodo === "POST" && c.caminho.includes("/rpc/retirar_local")) return [200, true];
      if (c.metodo === "POST" && c.caminho.includes("/rpc/liberar_retirada_local")) return [200, { liberado: true, hub_sub: SUB }];
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/registros")) return respostaDosRegistros;
      if (c.metodo === "PATCH" && c.caminho.startsWith("/rest/v1/hub_reserva")) return [200, [{ id: true }]];
      // O vigia tem a vez, e não há queda aberta. O que o banco decide de verdade está em testes/sql/vigia.test.ts.
      if (/\/rpc\/(vigia_(comecar|continua|terminar)|queda_acabou)$/.test(c.caminho)) return [200, true];
      if (c.caminho.includes("/rpc/queda_aberta")) return [200, false];
      if (/\/rpc\/vigia_(problemas|medir)$/.test(c.caminho)) return [200, []];
      return undefined;
    };
    respostaDoBanco = [200, "gravado"];
    respostaDaLimpeza = [200, 0];
    respostaDosRegistros = [200, [{ texto: "registro" }]];
    hubMentira.responder = (c) => {
      if (c.caminho.includes("/rpc/estado_da_pessoa")) {
        const f = c.corpo as { p_chave: string; p_sistema: string };
        if (f.p_chave !== "chave-a" || f.p_sistema !== "a") return [400, { message: "chave do sistema invalida" }];
        return [200, { existe: true, ativo: true, papel: "jogador", conta_ref: contaPrevista, estado_da_ligacao: contaPrevista ? "confirmada" : "a_criar" }];
      }
      if (c.caminho.includes("/rpc/avisar_ligacao")) return [200, true];
      return undefined;
    };
  });

  async function entrar() {
    const nav = new Navegador();
    await nav.ir(`${web}/entrar`, { pararEm: () => true });
    return nav.ir(`${web}/auth/retorno?code=abc`, { pararEm: () => true });
  }
  const gravouEstado = () => sb.teve("POST", "/rpc/gravar_estado_do_hub");
  const removidasPeloBanco = () => sb.teve("POST", "/rpc/remover_identidade_hub").map((c) => (c.corpo as { p_sub: string }).p_sub);
  const aviso = (bearer = "do-hub", corpo: unknown = { hub_sub: SUB, tipo: "concessao" }) =>
    new Navegador().ir(`${web}/api/hub/aviso`, { metodo: "POST", json: corpo, cabecalhos: { authorization: `Bearer ${bearer}` } });
  const linhaAtiva = () => [{ user_id: CONTA, hub_sub: SUB, ativo: true, origem: "entrada", conferido_em: new Date().toISOString() }];

  it("começa a entrada pelo provedor do Hub, com PKCE", async () => {
    const v = await new Navegador().ir(`${web}/entrar`, { pararEm: () => true });
    const u = new URL(v.destino!);
    expect(u.pathname).toBe("/auth/v1/authorize");
    expect(u.searchParams.get("provider")).toBe(PROVEDOR_HUB);
    expect(u.searchParams.get("code_challenge")).toBeTruthy();
  });
  it("conta que confere com a do time: entra, manda o banco gravar o estado e avisa o Hub", async () => {
    const v = await entrar();
    expect(v.status).toBe(302);
    expect(v.destino).toBe(`${web}/`);
    expect(gravouEstado()[0]!.corpo).toMatchObject({ p_user: CONTA, p_sub: SUB, p_ativo: true, p_origem: "entrada", p_confirmada: true });
    expect((hubMentira.teve("POST", "avisar_ligacao")[0]!.corpo as { p_entrou: boolean; p_conta_ref: string })).toMatchObject({ p_entrou: true, p_conta_ref: CONTA });
  });
  it("o servidor nunca grava hub_estado direto: toda gravação passa pela função do banco", async () => {
    await entrar();
    await aviso();
    expect(sb.chamadas.filter((c) => c.metodo !== "GET" && c.caminho.startsWith("/rest/v1/hub_estado")).length).toBe(0);
    expect(sb.chamadas.filter((c) => c.metodo !== "GET" && c.caminho.startsWith("/rest/v1/hub_ligacao_pendente")).length).toBe(0);
  });
  it("gravação do estado falhou: não entra e encerra a sessão (erro não vira sucesso)", async () => {
    respostaDoBanco = [500, { message: "falha" }];
    const v = await entrar();
    expect(v.status).toBe(403);
    expect(sb.teve("POST", "/auth/v1/logout").length).toBe(1);
    expect(hubMentira.teve("POST", "avisar_ligacao").length).toBe(0);
  });
  it("a conta já é de outra pessoa do Hub (resposta do banco): não entra", async () => {
    respostaDoBanco = [200, "outra_pessoa"];
    expect((await entrar()).status).toBe(403);
  });
  it("conta diferente da confirmada pelo time: desfaz a identidade, encerra a sessão e não grava estado", async () => {
    contaPrevista = "conta-de-outra-pessoa";
    const v = await entrar();
    expect(v.status).toBe(403);
    expect(removidasPeloBanco()).toEqual([SUB]);
    expect(sb.teve("DELETE", "/auth/v1/user/identities/").length).toBe(0); // nunca pelo "desligar" do Auth
    expect(sb.teve("POST", "/auth/v1/logout").length).toBe(1);
    expect(sb.teve("POST", "/rpc/encerrar_sessoes").length).toBe(1);
    expect(gravouEstado().length).toBe(0);
  });
  it("ligação ainda 'a_criar' na entrada (nick igual): não vale; desfaz", async () => {
    contaPrevista = null;
    expect((await entrar()).status).toBe(403);
    expect(removidasPeloBanco()).toEqual([SUB]);
    expect(gravouEstado().length).toBe(0);
  });
  it("conta com duas identidades do Hub: desfaz só a que não confere e encerra a sessão", async () => {
    identidades.push(identidadeDoHub("iid-2", "SUB-INTRUSA"));
    hubMentira.responder = (c) => {
      if (!c.caminho.includes("/rpc/estado_da_pessoa")) return undefined;
      const sub = (c.corpo as { p_sub: string }).p_sub;
      return [200, { existe: true, ativo: true, conta_ref: sub === SUB ? CONTA : null, estado_da_ligacao: sub === SUB ? "confirmada" : "a_criar" }];
    };
    expect((await entrar()).status).toBe(403);
    expect(removidasPeloBanco()).toEqual(["SUB-INTRUSA"]);
  });
  it("o aviso que encontra a conta com outra pessoa, com a ligação confirmada: 409, não conta como entregue", async () => {
    respostaDoBanco = [200, "outra_pessoa"];
    const v = await aviso();
    expect(v.status).toBe(409);
    expect(sb.teve("POST", "/rpc/limpar_hub_sub").length).toBe(0);
    respostaDoBanco = [200, "antigo"]; // resposta atrasada sobre a mesma pessoa: nada a fazer, entregue
    expect((await aviso()).status).toBe(200);
    respostaDoBanco = [200, "gravado"];
  });
  it("o time deu a conta e recusou antes de o aviso chegar: nada a gravar, entregue, sem laço", async () => {
    respostaDoBanco = [200, "outra_pessoa"];
    hubMentira.responder = (c) => (c.caminho.includes("/rpc/estado_da_pessoa") ? [200, { existe: true, ativo: false, conta_ref: CONTA, estado_da_ligacao: "recusada", versao: 9 }] : undefined);
    expect((await aviso()).status).toBe(200); // antes: 500 para sempre
    expect(sb.teve("POST", "/rpc/limpar_hub_sub").map((c) => (c.corpo as { p_sub: string }).p_sub)).toEqual([SUB]);
    respostaDaLimpeza = [500, {}];
    expect((await aviso()).status).toBe(500); // limpeza que falhou não conta como entregue
  });
  it("o vigia só trabalha se o banco der a vez; a tarefa agendada o acorda por /vigia, com o segredo dela", async () => {
    const antes = sb.responder;
    sb.responder = (c) => (c.caminho.includes("/rpc/vigia_comecar") ? [200, false] : antes(c));
    const acordar = (bearer: string) => new Navegador().ir(`${web}/vigia`, { metodo: "POST", json: {}, cabecalhos: { authorization: `Bearer ${bearer}` } });
    for (const ruim of ["", "servico", "do-hub", "segredo-do-vigia-de-test"]) expect((await acordar(ruim)).status, ruim).toBe(401);
    expect(sb.teve("POST", "/rpc/").length).toBe(0);
    expect(JSON.parse((await acordar("segredo-do-vigia-de-teste")).texto)).toEqual({ trabalhou: false });
    expect(sb.teve("POST", "/rpc/").length).toBe(1); // sem a vez, não fez mais nada
    sb.responder = (c) => (c.caminho.includes("/rpc/vigia_comecar") ? [500, {}] : antes(c));
    expect((await acordar("segredo-do-vigia-de-teste")).status).toBe(500);
  });
  it("o número da ligação que o Hub manda segue para o banco, no aviso e na entrada", async () => {
    hubMentira.responder = (c) => (c.caminho.includes("/rpc/estado_da_pessoa") ? [200, { existe: true, ativo: true, conta_ref: CONTA, estado_da_ligacao: "confirmada", versao: 42 }] : c.caminho.includes("/rpc/avisar_ligacao") ? [200, true] : undefined);
    await aviso();
    await entrar();
    expect(gravouEstado().map((c) => (c.corpo as { p_versao: number }).p_versao)).toEqual([42, 42]);
  });
  it("retorno sem código mostra o motivo do Auth e não dispara a faxina", async () => {
    const semCodigo = await new Navegador().ir(`${web}/auth/retorno?error=server_error&error_code=unexpected_failure&error_description=falhou`, { pararEm: () => true });
    expect(semCodigo.status).toBe(403);
    expect(semCodigo.texto).toContain("[unexpected_failure]");
    expect(sb.teve("POST", "/rpc/limpar_identidades_estranhas").length).toBe(0);
  });
  it("Hub sem resposta: não entra, não grava e não desfaz nada", async () => {
    hubMentira.responder = () => [500, {}];
    const v = await entrar();
    expect(v.status).toBe(403);
    expect(gravouEstado().length).toBe(0);
    expect(sb.teve("DELETE", "/auth/v1/user/identities/").length).toBe(0);
  });
  it("retirada local (quem diz é o banco): a entrada pelo Hub não reativa e a sessão é encerrada", async () => {
    respostaDoBanco = [200, "retirada_local"];
    const v = await entrar();
    expect(v.status).toBe(403);
    expect(v.texto).toContain("retirado neste sistema");
    expect(sb.teve("POST", "/auth/v1/logout").length).toBe(1);
  });
  it("erro ao ler o estado interrompe: a página responde erro e nada é gravado", async () => {
    const nav = new Navegador();
    await nav.ir(`${web}/entrar`, { pararEm: () => true });
    await nav.ir(`${web}/auth/retorno?code=abc`, { pararEm: () => true });
    sb.chamadas = [];
    const antes = sb.responder;
    sb.responder = (c) => (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/hub_estado") ? [500, { message: "falha" }] : antes(c));
    const v = await nav.ir(`${web}/api/dados`);
    expect(v.status).toBe(500);
    expect(gravouEstado().length).toBe(0);
    expect(sb.teve("GET", "/rest/v1/registros").length).toBe(0);
  });
  it("/api/dados: erro do banco é 502, leitura vazia é 403, e só registros de verdade dão 200", async () => {
    const nav = new Navegador();
    await nav.ir(`${web}/entrar`, { pararEm: () => true });
    await nav.ir(`${web}/auth/retorno?code=abc`, { pararEm: () => true });
    linhaLocal = linhaAtiva();
    expect((await nav.ir(`${web}/api/dados`)).status).toBe(200);
    respostaDosRegistros = [500, { message: "falha" }];
    expect((await nav.ir(`${web}/api/dados`)).status).toBe(502);
    respostaDosRegistros = [200, []];
    expect((await nav.ir(`${web}/api/dados`)).status).toBe(403);
  });
  it("o token do Hub que vem junto no retorno não é guardado na sessão", async () => {
    const nav = new Navegador();
    await nav.ir(`${web}/entrar`, { pararEm: () => true });
    await nav.ir(`${web}/auth/retorno?code=abc`, { pararEm: () => true });
    const t = await nav.ir(`${web}/__teste/token`, { cabecalhos: { "x-chave-local": "chave-a" } });
    expect(t.texto).toContain("tok");
    expect(t.texto).not.toContain("token-do-hub");
  });
  it("aviso: recusa quem não é o Hub; grava pelo banco e diz o que o banco respondeu", async () => {
    expect((await aviso("errado")).status).toBe(401);
    expect(hubMentira.chamadas.length).toBe(0);

    const normal = await aviso();
    expect(normal.status).toBe(200);
    expect(gravouEstado()[0]!.corpo).toMatchObject({ p_user: CONTA, p_sub: SUB, p_origem: "aviso", p_ativo: true, p_confirmada: true });

    respostaDoBanco = [200, "retirada_local"];
    const comBloqueio = await aviso();
    expect(comBloqueio.status).toBe(200);
    expect(comBloqueio.texto).toContain("retirada_local");
  });
  it("cenário: a leitura do estado falha (500) e chega um aviso de concessão; o servidor não decide nada, e o banco mantém a retirada local", async () => {
    const antes = sb.responder;
    sb.responder = (c) => (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/hub_estado") ? [500, { message: "falha" }] : antes(c));
    respostaDoBanco = [200, "retirada_local"]; // é o que o banco de verdade responde (provado no SQL em memória)
    const v = await aviso();
    expect(v.status).toBe(200);
    expect(v.texto).toContain("retirada_local");
    expect(sb.teve("GET", "/rest/v1/hub_estado").length).toBe(0); // o aviso nem lê: não há leitura para errar
  });
  it("aviso cuja gravação falha devolve 500: fica na fila do Hub e aparece ao time como não entregue", async () => {
    respostaDoBanco = [500, { message: "falha" }];
    const v = await aviso();
    expect(v.status).toBe(500);
    expect(v.texto).toContain("estado não gravado");
  });
  it("aviso sem conta prevista (acesso antes da ligação, ou ligação apagada): manda limpar; se a limpeza falha, 500", async () => {
    contaPrevista = null;
    hubMentira.responder = (c) => (c.caminho.includes("estado_da_pessoa") ? [200, { existe: true, ativo: false, conta_ref: null, estado_da_ligacao: null }] : undefined);
    expect((await aviso()).status).toBe(200);
    expect((sb.teve("POST", "/rpc/limpar_hub_sub")[0]!.corpo as { p_sub: string }).p_sub).toBe(SUB);
    expect(gravouEstado().length).toBe(0);
    respostaDaLimpeza = [500, { message: "falha" }];
    expect((await aviso()).status).toBe(500);
  });
  it("aviso com o Hub mudo devolve 503, para a fila do Hub tentar de novo", async () => {
    hubMentira.responder = () => [500, {}];
    expect((await aviso()).status).toBe(503);
    expect(gravouEstado().length).toBe(0);
  });
  it("aviso de retirada e de recusa: o banco recebe inativo e 'não confirmada'", async () => {
    hubMentira.responder = (c) => (c.caminho.includes("estado_da_pessoa") ? [200, { existe: true, ativo: false, conta_ref: CONTA, estado_da_ligacao: "recusada" }] : undefined);
    await aviso("do-hub", { hub_sub: SUB, tipo: "mudanca" });
    expect(gravouEstado()[0]!.corpo).toMatchObject({ p_ativo: false, p_confirmada: false });
  });
  it("retirada e liberação locais exigem alguém do time com sessão aqui, e passam pelas funções do banco", async () => {
    expect((await comoTime("/local/retirar", { user_id: CONTA }, new Navegador())).status).toBe(401);
    // A chave única do sistema no cabeçalho deixou de valer, e quem entrou e não é do time também não passa.
    expect((await new Navegador().ir(`${web}/local/retirar`, { metodo: "POST", json: { user_id: CONTA }, cabecalhos: { "x-chave-local": "chave-a" } })).status).toBe(401);
    const jogador = new Navegador();
    await jogador.ir(`${web}/entrar`, { pararEm: () => true });
    await jogador.ir(`${web}/auth/retorno?code=abc`, { pararEm: () => true });
    expect((await comoTime("/local/retirar", { user_id: CONTA }, jogador)).status).toBe(401);
    expect(sb.teve("POST", "/rpc/retirar_local").length).toBe(0);
    sb.chamadas = [];
    const com = await comoTime("/local/retirar", { user_id: CONTA });
    expect(com.status).toBe(200);
    expect((sb.teve("POST", "/rpc/retirar_local")[0]!.corpo as { p_user: string }).p_user).toBe(CONTA);
    const lib = await comoTime("/local/liberar", { user_id: CONTA });
    expect(lib.status).toBe(200);
    expect(sb.teve("POST", "/rpc/liberar_retirada_local").length).toBe(1);
    expect(gravouEstado()[0]!.corpo).toMatchObject({ p_origem: "consulta" });
  });
  it("retirada local que o banco não gravou responde erro, não 'retirado'", async () => {
    const antes = sb.responder;
    sb.responder = (c) => (c.caminho.includes("/rpc/retirar_local") ? [500, {}] : antes(c));
    const v = await comoTime("/local/retirar", { user_id: CONTA });
    expect(v.status).toBe(500);
    expect(v.texto).toContain('"retirado":false');
  });
  it("vigia: quando o Hub volta, sincroniza todos pelo banco; se não consegue ler, não desliga a reserva", async () => {
    const vigiar = () => new Navegador().ir(`${web}/__teste/vigiar`, { metodo: "POST", json: {}, cabecalhos: { "x-chave-local": "chave-a" } });
    const hubNormal = hubMentira.responder;
    hubMentira.responder = () => [500, {}];
    await vigiar(); // uma falha: o Hub "caiu", e quem a conta é o banco
    expect(sb.teve("POST", "/rpc/queda_falhou").length).toBe(1);
    hubMentira.responder = (c) => (c.caminho.includes("sinal_do_vigia") ? [200, { vigia_do_hub_idade_s: 5 }] : hubNormal(c));
    const antes = sb.responder;
    let proximas: [number, unknown] = [500, {}];
    sb.responder = (c) => {
      if (c.caminho.includes("/rpc/queda_aberta")) return [200, true];
      if (c.caminho.includes("/rpc/queda_proximas")) return proximas;
      if (c.caminho.includes("/rpc/queda_acertou")) {
        proximas = [200, []];
        return [200, true];
      }
      return antes(c);
    };
    await vigiar(); // voltou, mas a leitura falhou
    expect(sb.teve("POST", "/rpc/queda_acabou").length).toBe(0);
    expect(gravouEstado().length).toBe(0);
    proximas = [200, [{ user_id: CONTA, hub_sub: SUB }]];
    await vigiar(); // agora lê: sincroniza e só então manda encerrar a queda, que é o que desliga a reserva automática
    expect(gravouEstado()[0]!.corpo).toMatchObject({ p_origem: "consulta", p_sub: SUB });
    expect(sb.teve("POST", "/rpc/queda_acabou").length).toBe(1);
  });
  it("faxina: roda quando a troca do código é recusada e a cada volta do vigia, e o que ela tira fica registrado", async () => {
    const antes = sb.responder;
    sb.responder = (c) => {
      if (c.caminho.includes("/rpc/limpar_identidades_estranhas")) return [200, { ok: true, removidas: [{ conta: "conta-9", hub_sub: "SUB-Z" }] }];
      if (c.metodo === "POST" && c.caminho.includes("grant_type=pkce")) return [403, { msg: "A identidade do Hub desta conta não é a que o time confirmou." }];
      return antes(c);
    };
    const chave = { "x-chave-local": "chave-a" };
    const registradas = async () =>
      (JSON.parse((await new Navegador().ir(`${web}/__teste/desfeitas`, { cabecalhos: chave })).texto) as { desfeitas: { conta: string }[] }).desfeitas.filter((d) => d.conta === "conta-9").length;
    const antesDeTudo = await registradas();
    const v = await entrar();
    expect(v.status).toBe(403);
    expect(v.texto).toContain("não é a que o time confirmou");
    expect(gravouEstado().length).toBe(0); // sem token, a conferência da página nem roda: quem barrou foi o banco
    expect(sb.teve("POST", "/rpc/limpar_identidades_estranhas").length).toBe(1);
    await new Navegador().ir(`${web}/__teste/vigiar`, { metodo: "POST", json: {}, cabecalhos: chave });
    expect(sb.teve("POST", "/rpc/limpar_identidades_estranhas").length).toBe(2);
    expect((await registradas()) - antesDeTudo).toBe(2);
    // a rota do retorno é aberta: recusas repetidas não disparam a faxina de novo em seguida
    await entrar();
    await entrar();
    expect(sb.teve("POST", "/rpc/limpar_identidades_estranhas").length).toBe(2);
  });
  it("faxina que o banco não consegue fazer não derruba a entrada nem o vigia", async () => {
    const antes = sb.responder;
    sb.responder = (c) => (c.caminho.includes("/rpc/limpar_identidades_estranhas") ? [200, { ok: false, removidas: [], erro: "permission denied" }] : antes(c));
    const v = await new Navegador().ir(`${web}/__teste/vigiar`, { metodo: "POST", json: {}, cabecalhos: { "x-chave-local": "chave-a" } });
    expect(v.status).toBe(200);
    expect((await entrar()).status).toBe(302);
  });
  it("checagem de colisão: repassa ao banco a conta prevista, para ele perguntar só pelas outras", async () => {
    const antes = sb.responder;
    sb.responder = (c) => (c.caminho.includes("/rpc/existe_conta") ? [200, true] : antes(c));
    const perguntar = (corpo: unknown) => new Navegador().ir(`${web}/api/hub/existe`, { metodo: "POST", json: corpo, cabecalhos: { authorization: "Bearer do-hub" } });
    expect((await perguntar({ nick: "n_teste", email: "e@exemplo.test", exceto: CONTA })).texto).toContain('"existe":true');
    expect((await perguntar({ nick: "n_teste", email: "e@exemplo.test" })).status).toBe(200);
    const corpos = sb.teve("POST", "/rpc/existe_conta").map((c) => (c.corpo as { p_exceto: string | null }).p_exceto);
    expect(corpos).toEqual([CONTA, null]);
  });

  // ---------------------------------------------------------------- a convivência dos dois logins, na página

  describe("a convivência", () => {
    const comSessao = (id: string) => `x.${Buffer.from(JSON.stringify({ session_id: id })).toString("base64url")}.y`;
    const time = { "x-chave-local": "chave-a" };
    /** O banco responde por estas funções; o resto segue como nos outros testes. */
    const bancoDiz = (respostas: Record<string, [number, unknown]>) => {
      const antes = sb.responder;
      sb.responder = (c) => {
        const f = /\/rpc\/([a-z_]+)/.exec(c.caminho)?.[1];
        if (f && respostas[f]) return respostas[f];
        if (c.metodo === "POST" && c.caminho.includes("grant_type=pkce")) return [200, { access_token: comSessao("sessao-7"), refresh_token: "r" }];
        if (c.metodo === "POST" && c.caminho.includes("grant_type=password")) return [200, { access_token: "tok-antigo", refresh_token: "r" }];
        return antes(c);
      };
    };
    const antigo = async () => {
      const nav = new Navegador();
      const v = await nav.ir(`${web}/entrar-antigo`, { metodo: "POST", formulario: { identificador: "x@exemplo.test", senha: "s" } });
      return { nav, v };
    };

    it("quem não virou entra e lê sem nenhuma chamada ao Hub, mesmo com ele fora e com o estado dizendo inativa", async () => {
      hubMentira.responder = () => [500, {}];
      linhaLocal = [{ ...linhaAtiva()[0], ativo: false, conferido_em: "2020-01-01T00:00:00Z" }];
      for (const s of ["nao_liberado", "liberado"]) {
        bancoDiz({ situacao_da_conta: [200, s] });
        const { nav, v } = await antigo();
        expect(v.texto, s).toContain('class="registro"');
        expect((await nav.ir(`${web}/api/dados`)).status, s).toBe(200);
        expect((await nav.ir(`${web}/api/hub/conferir`)).texto, s).toContain('"ativo":true');
      }
      expect(hubMentira.chamadas.length).toBe(0);
    });
    it("a função da situação sumiu ou deu erro: a página deixa a leitura com o banco, e ninguém entra pelo Hub", async () => {
      for (const status of [404, 500]) {
        bancoDiz({ situacao_da_conta: [status, {}] });
        const { nav, v } = await antigo();
        expect(v.texto).toContain('class="registro"');
        respostaDosRegistros = [200, []]; // para quem virou, a trava não entrega
        expect((await nav.ir(`${web}/api/dados`)).status).toBe(403);
        respostaDosRegistros = [200, [{ texto: "registro" }]];
        expect((await entrar()).status).toBe(403);
      }
    });
    it("o convite para ligar ao Hub só aparece para quem foi liberado, e ligar é recusado para quem não foi", async () => {
      identidades = [];
      bancoDiz({ situacao_da_conta: [200, "nao_liberado"] });
      const fora = await antigo();
      expect(fora.v.texto).not.toContain("/ligar");
      expect((await fora.nav.ir(`${web}/ligar`, { pararEm: () => true })).status).toBe(403);
      bancoDiz({ situacao_da_conta: [200, "liberado"] });
      expect((await antigo()).v.texto).toContain("/ligar");
    });
    it("a virada: o servidor manda concluir com a sessão desta entrada, e só entra se o banco disser que virou", async () => {
      bancoDiz({ situacao_da_conta: [200, "liberado"], concluir_virada: [200, "virou"] });
      expect((await entrar()).status).toBe(302);
      expect(sb.teve("POST", "/rpc/concluir_virada")[0]!.corpo).toEqual({ p_user: CONTA, p_sub: SUB, p_sessao: "sessao-7" });
      expect(hubMentira.teve("POST", "avisar_ligacao").length).toBe(1);
    });
    it("a virada que não acontece não entra, não avisa o Hub e encerra só esta sessão, nunca as outras da pessoa", async () => {
      const casos: [[number, unknown], RegExp][] = [
        [[200, "espera_senha"], /falta criar a senha nova/],
        [[200, "sem_protecao"], /use o login de sempre/],
        [[500, {}], /use o login de sempre/],
      ];
      for (const [resposta, frase] of casos) {
        sb.chamadas = [];
        bancoDiz({ situacao_da_conta: [200, "liberado"], concluir_virada: resposta });
        const v = await entrar();
        expect(v.status).toBe(403);
        expect(v.texto).toMatch(frase);
        expect(sb.teve("POST", "/auth/v1/logout").map((c) => c.caminho)).toEqual(["/auth/v1/logout?scope=local"]);
      }
      expect(hubMentira.teve("POST", "avisar_ligacao").length).toBe(0);
    });
    it("retirada no Hub de quem não virou: o aviso é entregue com o pedido para o time retirar aqui também", async () => {
      hubMentira.responder = (c) => (c.caminho.includes("estado_da_pessoa") ? [200, { existe: true, ativo: false, conta_ref: CONTA, estado_da_ligacao: "confirmada" }] : undefined);
      bancoDiz({ situacao_da_conta: [200, "liberado"] });
      const v = await aviso();
      expect(v.status).toBe(200);
      expect(v.texto).toContain("ainda não virou; retire também no próprio sistema");
      bancoDiz({ situacao_da_conta: [200, "virou"] });
      expect((await aviso()).texto).not.toContain("ainda não virou");
    });
    it("tirar do grupo pergunta ao Hub na hora; mudo, ou com a conta em outra pessoa, vira 'sem resposta'", async () => {
      const respostas: [unknown, string][] = [
        [[200, { existe: true, ativo: true, conta_ref: CONTA, estado_da_ligacao: "confirmada" }], "ativa"],
        [[200, { existe: true, ativo: false, conta_ref: CONTA, estado_da_ligacao: "confirmada" }], "retirada"],
        [[200, { existe: true, ativo: true, conta_ref: "outra", estado_da_ligacao: "confirmada" }], "sem_resposta"],
        [[500, {}], "sem_resposta"],
      ];
      bancoDiz({ pessoas_no_grupo: [200, [{ user_id: CONTA, hub_sub: SUB }, { user_id: "conta-2", hub_sub: null }]], tirar_do_grupo: [200, "login_de_sempre"], conferir_desligamento: [200, []] });
      const pedir = comoTime;
      for (const [r, esperado] of respostas) {
        sb.chamadas = [];
        hubMentira.responder = () => r as [number, unknown];
        expect((await pedir("/local/grupo/tirar", { user_id: CONTA })).status).toBe(200);
        expect(sb.teve("POST", "/rpc/tirar_do_grupo").map((c) => c.corpo)).toEqual([{ p_user: CONTA, p_hub: esperado }]);
      }
      expect((await pedir("/local/grupo/tirar", { user_id: SUB })).status).toBe(404);
      // O que não é um identificador não chega ao banco, em rota nenhuma do time.
      sb.chamadas = [];
      for (const rota of ["retirar", "liberar", "senha", "social/tirar", "grupo/liberar", "grupo/tirar"]) {
        for (const ruim of ["conta-9", `${CONTA}&ativo=eq.true`, "*", null, 7, { a: 1 }]) expect((await pedir(`/local/${rota}`, { user_id: ruim, senha: "senha-boa-1" })).status, rota).toBe(400);
      }
      expect(sb.teve("POST", "/rpc/").filter((c) => !c.caminho.includes("eh_do_time")).length).toBe(0); // nem à auditoria
      sb.chamadas = [];
      const todos = await pedir("/local/grupo/tirar-todos", {});
      expect(todos.status).toBe(200);
      expect(sb.teve("POST", "/rpc/tirar_do_grupo").length).toBe(2);
      sb.chamadas = [];
      for (const rota of ["liberar", "tirar", "tirar-todos"]) expect((await pedir(`/local/grupo/${rota}`, { user_id: CONTA }, new Navegador())).status, rota).toBe(401);
      expect(sb.teve("POST", "/rpc/").length).toBe(0);
    });
    it("liberar conta sem login de sempre diz que falta a senha", async () => {
      bancoDiz({ liberar_retirada_local: [200, { liberado: false, falta: "senha" }] });
      const v = await comoTime("/local/liberar", { user_id: CONTA });
      expect(v.status).toBe(409);
      expect(v.texto).toContain("defina uma senha");
    });
    it("o vigia confere os bloqueios e pergunta ao Hub por quem o banco lista", async () => {
      const hubNormal = hubMentira.responder;
      hubMentira.responder = (c) => (c.caminho.includes("sinal_do_vigia") ? [200, { vigia_do_hub_idade_s: 5 }] : hubNormal(c));
      bancoDiz({ pessoas_a_conferir: [200, ["SUB-FORA"]], conferir_bloqueios: [200, { bloqueadas: 1, sem_bloqueio_no_auth: [] }] });
      await new Navegador().ir(`${web}/__teste/vigiar`, { metodo: "POST", json: {}, cabecalhos: time });
      expect(sb.teve("POST", "/rpc/conferir_bloqueios").length).toBe(1);
      expect(gravouEstado().map((c) => (c.corpo as { p_sub: string; p_origem: string })).map((c) => [c.p_sub, c.p_origem])).toContainEqual(["SUB-FORA", "consulta"]);
    });
    it("conta criada a pedido do Hub é registrada no banco antes de o Hub ser avisado; se não for, é desfeita", async () => {
      hubMentira.responder = (c) => (c.caminho.includes("estado_da_pessoa") ? [200, { existe: true, ativo: true, conta_ref: null, estado_da_ligacao: "a_criar", nick: "nova_teste", email_interno: "nova_teste@contas.interno.test" }] : [200, true]);
      for (const [registrou, status] of [[true, 200], [false, 500]] as const) {
        sb.chamadas = [];
        bancoDiz({ registrar_conta_do_hub: [200, registrou] });
        const antes = sb.responder;
        sb.responder = (c) => (c.metodo === "POST" && c.caminho === "/auth/v1/admin/users" ? [200, { id: "conta-nova" }] : c.metodo === "POST" && c.caminho.startsWith("/rest/v1/perfis") ? [201, [{}]] : antes(c));
        expect((await aviso()).status, String(registrou)).toBe(status);
        expect(sb.teve("DELETE", "/auth/v1/admin/users/conta-nova").length, String(registrou)).toBe(registrou ? 0 : 1);
      }
    });
  });
});

// ------------------------------------------------------------------- Hub: colisão ao confirmar uma conta

describe("Hub: a checagem de colisão vale também quando o time confirma uma conta que já existe", () => {
  const sb = new Mentira();
  const sistema = new Mentira();
  let hub: ReturnType<typeof criarHub>;
  let web = "";
  let outraContaTem = false;

  beforeAll(async () => {
    await sb.ligar();
    await sistema.ligar();
    hub = criarHub({ api: sb.base, web: "http://hub.invalid", anon: "anon", servico: "servico", hubParaSistema: { a: "x", b: "y" }, webDoSistema: { a: sistema.base, b: sistema.base }, modoTeste: false });
    web = await escutar(hub.servidor);
  });
  afterAll(async () => {
    hub.parar();
    hub.servidor.close();
    await sb.desligar();
    await sistema.desligar();
  });
  beforeEach(() => {
    outraContaTem = false;
    sb.chamadas = [];
    sistema.chamadas = [];
    sistema.responder = (c) => (c.caminho === "/api/hub/existe" ? [200, { existe: outraContaTem }] : undefined);
    sb.responder = (c) => {
      if (c.metodo === "POST" && c.caminho.includes("/token?grant_type=password")) return [200, { access_token: "tok-time", refresh_token: "r" }];
      if (c.metodo === "GET" && c.caminho === "/auth/v1/user") return [200, { id: "u-time", email: enderecoInterno("time_teste") }];
      if (c.metodo === "GET" && c.caminho.startsWith("/auth/v1/admin/users/")) return [200, { id: SUB, email: enderecoInterno("xis_teste") }];
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/pessoas")) {
        if (c.caminho.includes(`id=eq.${SUB}`)) return [200, [{ id: SUB, nick: "xis_teste" }]];
        if (c.caminho.includes("nick=ilike.")) return [200, [{ id: "u-time", nick: "time_teste", ativo: true }]];
        return [200, [{ id: "u-time", nick: "time_teste", papel_hub: "equipe", ativo: true, trocar_senha: false }]];
      }
      if (c.metodo === "POST" && c.caminho.startsWith("/rest/v1/contas_ligadas")) return [201, [{}]];
      if (c.caminho.includes("/rpc/papel_em_vigor")) return [200, c.bearer === "tok-time" ? "equipe" : "nenhum"];
      return undefined;
    };
  });

  const confirmar = async (corpo: Record<string, unknown>) => {
    const nav = new Navegador();
    await nav.ir(`${web}/login`, { metodo: "POST", formulario: { nick: "time_teste", senha: "certa", next: "/" } });
    return nav.ir(`${web}/equipe/ligacoes`, { metodo: "POST", json: { pessoa_id: SUB, sistema: "a", ...corpo } });
  };
  const gravou = () => sb.teve("POST", "/rest/v1/contas_ligadas").length;

  it("outra conta do sistema tem o nick ou o endereço da pessoa: para com 409 e nada é gravado", async () => {
    outraContaTem = true;
    const v = await confirmar({ conta_ref: CONTA });
    expect(v.status).toBe(409);
    expect(gravou()).toBe(0);
    expect(sistema.teve("POST", "/api/hub/existe")[0]!.corpo).toEqual({ nick: "xis_teste", email: enderecoInterno("xis_teste"), exceto: CONTA });
  });
  it("sem colisão, grava; e o atalho de pular a checagem não existe fora do modo de teste", async () => {
    expect((await confirmar({ conta_ref: CONTA })).status).toBe(201);
    expect(gravou()).toBe(1);
    outraContaTem = true;
    expect((await confirmar({ conta_ref: CONTA, pular_colisao: true })).status).toBe(409);
    expect(gravou()).toBe(1);
  });
  it("sistema mudo: não grava (não dá para saber se há colisão)", async () => {
    sistema.responder = () => [500, {}];
    expect((await confirmar({ conta_ref: CONTA })).status).toBe(503);
    expect(gravou()).toBe(0);
  });
  it("pessoa nova (a_criar) continua perguntando por qualquer conta, sem exceção", async () => {
    outraContaTem = true;
    expect((await confirmar({ a_criar: true })).status).toBe(409);
    expect(sistema.teve("POST", "/api/hub/existe")[0]!.corpo).toEqual({ nick: "xis_teste", email: enderecoInterno("xis_teste") });
  });
});

// ------------------------------------------------------------------------------------- a fila de avisos

describe("fila de avisos do Hub: insiste, espera cada vez mais, e não trava", () => {
  const agora = new Date("2026-01-01T00:00:00Z");
  const espera = (status: number, tentativas: number) => {
    const p = depoisDaTentativa(status, "falhou", tentativas, agora);
    return p.proxima_em ? (Date.parse(String(p.proxima_em)) - agora.getTime()) / 1000 : null;
  };
  it("a espera cresce e tem teto: 1 minuto se o sistema não respondeu, 10 se respondeu com erro", () => {
    expect([1, 2, 3, 4].map((n) => espera(500, n))).toEqual([4, 8, 16, 32]);
    expect(espera(500, 1000)).toBe(600);
    expect(espera(0, 1000)).toBe(60);
  });
  it("conta com outra pessoa (409): tenta algumas vezes e desiste; os outros erros não desistem", () => {
    expect(espera(409, 4)).toBe(32);
    expect(depoisDaTentativa(409, "falhou", 5, agora)).toEqual({ tentativas: 5, ultimo_erro: "falhou", desistiu_em: agora.toISOString() });
    for (const s of [0, 500, 503]) expect(depoisDaTentativa(s, "falhou", 500, agora).desistiu_em, String(s)).toBeUndefined();
  });

  it("aviso entregue com um pedido ao time guarda a frase, e a lista de avisos a mostra", async () => {
    const sb = new Mentira();
    const sisA = new Mentira();
    let gravado: Record<string, unknown> | null = null;
    sb.responder = (c) => {
      if (c.metodo === "POST" && c.caminho.includes("/token?grant_type=password")) return [200, { access_token: "tok-time", refresh_token: "r" }];
      if (c.metodo === "GET" && c.caminho === "/auth/v1/user") return [200, { id: "u-time" }];
      if (c.metodo === "GET" && c.caminho.startsWith("/rest/v1/pessoas")) return [200, [{ id: "u-time", nick: "time_teste", papel_hub: "equipe", ativo: true, trocar_senha: false }]];
      if (c.caminho.includes("/rpc/papel_em_vigor")) return [200, "equipe"];
      if (!c.caminho.startsWith("/rest/v1/fila_avisos")) return undefined;
      if (c.metodo === "PATCH") {
        gravado = c.corpo as Record<string, unknown>;
        return [200, [gravado]];
      }
      if (c.caminho.includes("entregue_em=gt.")) return [200, gravado ? [{ id: 1, sistema_id: "a", pessoa_id: "p1", ultimo_erro: gravado.ultimo_erro }] : []];
      return [200, !gravado && c.caminho.includes("sistema_id=eq.a") ? [{ id: 1, pessoa_id: "p1", tipo: "retirada", tentativas: 0 }] : []];
    };
    sisA.responder = () => [200, { atencao: "ainda não virou; retire também no próprio sistema" }];
    await sb.ligar();
    await sisA.ligar();
    const hub = criarHub({ api: sb.base, web: "http://hub.invalid", anon: "anon", servico: "servico", hubParaSistema: { a: "x", b: "y" }, webDoSistema: { a: sisA.base, b: "http://127.0.0.1:1" }, modoTeste: false });
    const web = await escutar(hub.servidor);
    try {
      for (let i = 0; i < 60 && !gravado; i++) await new Promise((ok) => setTimeout(ok, 100));
      expect(gravado).toMatchObject({ entregue_em: expect.any(String), ultimo_erro: "ainda não virou; retire também no próprio sistema" });
      const nav = new Navegador();
      await nav.ir(`${web}/login`, { metodo: "POST", formulario: { nick: "time_teste", senha: "certa" } });
      const lista = JSON.parse((await nav.ir(`${web}/equipe/avisos`)).texto) as { atencao: { ordem: string }[]; nao_entregues: unknown[] };
      expect(lista.atencao[0]!.ordem).toContain("ainda não virou; retire também");
      expect(lista.nao_entregues).toEqual([]);
    } finally {
      hub.parar();
      hub.servidor.close();
      await sb.desligar();
      await sisA.desligar();
    }
  }, 10_000);

  /** Uma fila de mentira que obedece aos filtros da consulta, como a API de dados faria. */
  interface Linha { id: number; sistema_id: string; pessoa_id: string; tipo: string; tentativas: number; entregue_em: string | null; desistiu_em: string | null; proxima_em: string }
  it("50 avisos que falham sempre não seguram o 51º, e um sistema fora do ar não segura o outro", async () => {
    const sb = new Mentira();
    const sisA = new Mentira();
    const fila: Linha[] = [];
    const por = (id: number, sistema_id: string, pessoa_id: string) => fila.push({ id, sistema_id, pessoa_id, tipo: "mudanca", tentativas: 0, entregue_em: null, desistiu_em: null, proxima_em: new Date(Date.now() - 1000).toISOString() });
    for (let i = 1; i <= 50; i++) por(i, "a", "ruim");
    por(51, "a", "boa");
    por(52, "b", "do-outro");
    sb.responder = (c) => {
      const u = new URL(c.caminho, "http://x.invalid");
      if (!u.pathname.endsWith("/fila_avisos")) return undefined;
      if (c.metodo === "PATCH") {
        const l = fila.find((x) => `eq.${x.id}` === u.searchParams.get("id"))!;
        Object.assign(l, c.corpo);
        return [200, [l]];
      }
      const ate = (u.searchParams.get("proxima_em") ?? "lte.9999").slice(4);
      const s = u.searchParams.get("sistema_id");
      const saida = fila
        .filter((l) => !l.entregue_em && (!u.searchParams.has("desistiu_em") || !l.desistiu_em) && l.proxima_em <= ate && (!s || s === `eq.${l.sistema_id}`))
        .sort((x, y) => x.proxima_em.localeCompare(y.proxima_em) || x.id - y.id)
        .slice(0, Number(u.searchParams.get("limit")));
      return [200, saida];
    };
    sisA.responder = (c) => ((c.corpo as { hub_sub: string }).hub_sub === "ruim" ? [409, { erro: "conflito" }] : [200, {}]);
    await sb.ligar();
    await sisA.ligar();
    // o sistema B está fora do ar: ninguém escuta na porta 1
    const hub = criarHub({ api: sb.base, web: "http://hub.invalid", anon: "anon", servico: "servico", hubParaSistema: { a: "x", b: "y" }, webDoSistema: { a: sisA.base, b: "http://127.0.0.1:1" }, modoTeste: false });
    try {
      for (let i = 0; i < 60 && !fila[50]!.entregue_em; i++) await new Promise((ok) => setTimeout(ok, 100));
      expect(fila[50]!.entregue_em).toBeTruthy(); // na segunda volta: os 50 foram para trás
      expect(fila[0]).toMatchObject({ tentativas: 1, entregue_em: null });
      expect(fila[51]!.entregue_em).toBeNull();
      expect(fila[51]!.tentativas).toBeGreaterThanOrEqual(1);
    } finally {
      hub.parar();
      hub.servidor.close();
      await sb.desligar();
      await sisA.desligar();
    }
  }, 10_000);
});

// ------------------------------------------------------------------------- provedor falso e navegador

describe("provedor falso (faz o papel do Google)", () => {
  let base = "";
  let servidor: Server;
  beforeAll(async () => {
    servidor = criarFalso("cliente", "segredo-de-teste");
    base = await escutar(servidor);
  });
  afterAll(() => void servidor.close());
  const pedir = (q: string) => `${base}/google/protocol/openid-connect/auth?client_id=cliente&redirect_uri=${encodeURIComponent("http://volta.invalid/cb")}&state=s1${q}`;

  it("sem identidade escolhida, recusa", async () => {
    expect((await new Navegador().ir(pedir(""), { pararEm: () => true })).status).toBe(401);
  });
  it("fluxo completo: escolher, código, token e dados da pessoa", async () => {
    const nav = new Navegador();
    await nav.ir(`${base}/escolher?quem=google_da_ana`);
    const v = await nav.ir(pedir(""), { pararEm: () => true });
    const volta = new URL(v.destino!);
    expect(volta.searchParams.get("state")).toBe("s1");
    const codigo = volta.searchParams.get("code")!;
    const token = async (segredo: string) =>
      fetch(`${base}/google/protocol/openid-connect/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: codigo, client_id: "cliente", client_secret: segredo }) });
    expect((await token("errado")).status).toBe(401);
    const t = (await (await token("segredo-de-teste")).json()) as { access_token: string };
    const info = await fetch(`${base}/google/protocol/openid-connect/userinfo`, { headers: { authorization: `Bearer ${t.access_token}` } });
    expect(await info.json()).toMatchObject({ sub: "falso-0002", email: "ana.pessoal@exemplo.test", email_verified: true });
    expect((await token("segredo-de-teste")).status).toBe(400); // o código vale uma vez
  });
  it("aceita o segredo também por cabeçalho Basic", async () => {
    const nav = new Navegador();
    await nav.ir(`${base}/escolher?quem=desconhecida`);
    const codigo = new URL((await nav.ir(pedir(""), { pararEm: () => true })).destino!).searchParams.get("code")!;
    const r = await fetch(`${base}/google/protocol/openid-connect/token`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from("cliente:segredo-de-teste").toString("base64")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: codigo }),
    });
    expect(r.status).toBe(200);
  });
});

describe("navegador dos testes", () => {
  let base = "";
  let servidor: Server;
  beforeAll(async () => {
    servidor = createServer((req, res) => {
      if (req.url === "/a") {
        res.writeHead(302, { location: "/b", "set-cookie": "visto=1; Path=/" });
        return res.end();
      }
      if (req.url === "/b") {
        res.writeHead(200);
        return res.end(`cookie:${req.headers.cookie ?? ""}`);
      }
      if (req.url === "/volta") {
        res.writeHead(302, { location: "/volta" });
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
    base = await escutar(servidor);
  });
  afterAll(() => void servidor.close());

  it("segue o redirecionamento, guarda o cookie e anota o caminho", async () => {
    const v = await new Navegador().ir(`${base}/a`);
    expect(v.texto).toBe("cookie:visto=1");
    expect(v.caminho).toEqual([`${base}/a`, `${base}/b`]);
  });
  it("para antes do destino pedido e conta os envios de senha", async () => {
    const nav = new Navegador();
    const v = await nav.ir(`${base}/a`, { metodo: "POST", formulario: { senha: "x" }, pararEm: (d) => d.endsWith("/b") });
    expect(v.destino).toBe(`${base}/b`);
    expect(nav.enviosDeSenha).toBe(1);
  });
  it("desiste de um laço de redirecionamentos em vez de travar", async () => {
    await expect(new Navegador().ir(`${base}/volta`, { maximo: 5 })).rejects.toThrow(/redirecionamentos demais/);
  });
});
