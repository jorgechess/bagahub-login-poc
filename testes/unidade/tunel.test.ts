// O endereço público temporário do Hub: como ele é lido do registro do túnel, como vira o emissor, o que
// o porteiro deixa passar, o que a checagem curta confere e o que a limpeza tira dos registros.
// Nada aqui abre túnel nem fala com a internet: o "Hub" é um servidor local de mentira.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { comEmissor, emissorDe, enderecoNoRegistro } from "../../src/prova/tunel.ts";
import { ROTAS_ABERTAS, criarPorteiro, rotaAberta } from "../../src/prova/porteiro.ts";
import { problemasDaDescoberta } from "../../src/prova/preparar.ts";
import { limpar } from "../../src/prova/limpar-registros.ts";
import { EMISSOR_LOCAL, RAIZ } from "../../src/config.ts";

const TUNEL = "https://quatro-palavras-de-teste.trycloudflare.com";
const EMISSOR = `${TUNEL}/auth/v1`;

describe("endereço do túnel no registro do cloudflared", () => {
  it("acha o endereço no meio das linhas e ignora o endereço da API", () => {
    const registro = [
      "2026-12-25T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...",
      "2026-12-25T10:00:01Z INF POST https://api.trycloudflare.com/tunnel",
      "2026-12-25T10:00:02Z INF +--------------------------------------------------------+",
      `2026-12-25T10:00:02Z INF |  ${TUNEL}  |`,
      "2026-12-25T10:00:02Z INF +--------------------------------------------------------+",
    ].join("\n");
    expect(enderecoNoRegistro(registro)).toBe(TUNEL);
  });
  it("sem endereço ainda, devolve nulo (o roteiro espera e tenta de novo)", () => {
    expect(enderecoNoRegistro("INF Requesting new quick Tunnel on trycloudflare.com...\n")).toBeNull();
    expect(enderecoNoRegistro("")).toBeNull();
  });
  it("o emissor é o endereço + /auth/v1, sem barra no fim", () => {
    expect(emissorDe(TUNEL)).toEqual({ tunel: TUNEL, emissor: EMISSOR });
    expect(emissorDe(`${TUNEL}/`)).toEqual({ tunel: TUNEL, emissor: EMISSOR });
  });
  it("recusa endereço que não seja https do túnel rápido", () => {
    for (const ruim of ["http://quatro-palavras.trycloudflare.com", "https://exemplo.test", "https://quatro.trycloudflare.com/caminho", "https://quatro.trycloudflare.com:8443"]) {
      expect(() => emissorDe(ruim), ruim).toThrow(/fora do formato/);
    }
  });
});

describe("emissor no config.toml do Hub", () => {
  const config = readFileSync(join(RAIZ, "hub", "supabase", "config.toml"), "utf8").replace(/\r\n/g, "\n");

  it("o arquivo do repositório tem uma linha jwt_issuer só, com o valor local", () => {
    expect(config.match(/^jwt_issuer\s*=.*$/gm)).toEqual([`jwt_issuer = "${EMISSOR_LOCAL}"`]);
  });
  it("troca só essa linha", () => {
    const novo = comEmissor(config, EMISSOR);
    expect(novo.match(/^jwt_issuer\s*=.*$/gm)).toEqual([`jwt_issuer = "${EMISSOR}"`]);
    const diferentes = novo.split("\n").filter((l, i) => l !== config.split("\n")[i]);
    expect(diferentes).toEqual([`jwt_issuer = "${EMISSOR}"`]);
  });
  it("a volta do Google falso vai para o Hub local, também depois da troca, porque o porteiro a mantém fechada", () => {
    for (const texto of [config, comEmissor(config, EMISSOR)]) {
      const secao = texto.split("[auth.external.keycloak]")[1] ?? "";
      expect(secao).toMatch(/^redirect_uri = "http:\/\/127\.0\.0\.1:54321\/auth\/v1\/callback"$/m);
    }
    expect(rotaAberta("GET", "/auth/v1/callback")).toBe(false);
  });
  it("falha se a linha sumir ou duplicar, em vez de subir o Hub com o emissor errado", () => {
    expect(() => comEmissor("[auth]\nenabled = true\n", EMISSOR)).toThrow(/achei 0/);
    expect(() => comEmissor('jwt_issuer = "a"\njwt_issuer = "b"\n', EMISSOR)).toThrow(/achei 2/);
  });
});

describe("checagem curta da descoberta (o que o Auth dos sistemas vai exigir)", () => {
  const certo = {
    issuer: EMISSOR,
    authorization_endpoint: `${EMISSOR}/oauth/authorize`,
    token_endpoint: `${EMISSOR}/oauth/token`,
    jwks_uri: `${EMISSOR}/.well-known/jwks.json`,
    userinfo_endpoint: `${EMISSOR}/oauth/userinfo`,
    id_token_signing_alg_values_supported: ["RS256", "HS256", "ES256"],
  };
  it("documento certo: nenhum problema", () => {
    expect(problemasDaDescoberta(certo, EMISSOR)).toEqual([]);
  });
  it("emissor diferente, mesmo que só por uma barra, é problema", () => {
    expect(problemasDaDescoberta({ ...certo, issuer: `${EMISSOR}/` }, EMISSOR).length).toBe(1);
    expect(problemasDaDescoberta({ ...certo, issuer: EMISSOR_LOCAL }, EMISSOR).length).toBe(1);
  });
  it("endereço que não começa pelo emissor, ou que falta, é problema", () => {
    expect(problemasDaDescoberta({ ...certo, token_endpoint: `${EMISSOR_LOCAL}/oauth/token` }, EMISSOR)[0]).toMatch(/token_endpoint/);
    const { jwks_uri: _fora, ...semChaves } = certo;
    expect(problemasDaDescoberta(semChaves, EMISSOR)[0]).toMatch(/jwks_uri/);
  });
  it("Hub local sem https: reprovado em tudo (é o que aconteceu sem o endereço público)", () => {
    const local = Object.fromEntries(Object.entries(certo).map(([k, v]) => [k, typeof v === "string" ? v.replace(EMISSOR, EMISSOR_LOCAL) : v]));
    expect(problemasDaDescoberta(local, EMISSOR).length).toBe(5);
  });
  it("sem ES256 na lista, é problema", () => {
    expect(problemasDaDescoberta({ ...certo, id_token_signing_alg_values_supported: ["RS256"] }, EMISSOR)).toEqual(["o documento não lista ES256"]);
  });
});

describe("porteiro: o que o endereço público alcança", () => {
  let hub: Server;
  let porteiro: Server;
  let base = "";
  let chave: string | null = "chave-publica-do-hub";
  const recebidos: { metodo: string; caminho: string; apikey?: string; autorizacao?: string; outros: string[]; corpo: string }[] = [];

  const escutar = async (s: Server) => {
    await new Promise<void>((ok) => s.listen(0, "127.0.0.1", () => ok()));
    return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  };
  beforeAll(async () => {
    hub = createServer(async (req, res) => {
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      recebidos.push({
        metodo: req.method ?? "",
        caminho: req.url ?? "",
        apikey: req.headers.apikey as string | undefined,
        autorizacao: req.headers.authorization,
        outros: Object.keys(req.headers).filter((h) => ["cookie", "x-forwarded-for", "x-segredo"].includes(h)),
        corpo: Buffer.concat(partes).toString("utf8"),
      });
      if (req.url?.startsWith("/auth/v1/oauth/authorize")) {
        res.writeHead(302, { location: "http://127.0.0.1:3100/oauth/consent?authorization_id=x", "set-cookie": "interno=1" });
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/json", "x-interno": "não deve sair" });
      res.end(JSON.stringify({ ok: true }));
    });
    porteiro = criarPorteiro(await escutar(hub), () => chave);
    base = await escutar(porteiro);
  });
  afterAll(() => {
    hub.close();
    porteiro.close();
  });

  it("são cinco rotas, e só elas", () => {
    expect(ROTAS_ABERTAS.map(([m, c]) => `${m} ${c}`)).toEqual([
      "GET /auth/v1/.well-known/openid-configuration",
      "GET /auth/v1/.well-known/jwks.json",
      "GET /auth/v1/oauth/authorize",
      "POST /auth/v1/oauth/token",
      "GET /auth/v1/oauth/userinfo",
    ]);
  });
  it("fecha a API de dados, a administração, o login por senha, o cadastro, as páginas e o método errado", async () => {
    recebidos.length = 0;
    const fechadas: [string, string][] = [
      ["GET", "/rest/v1/pessoas"],
      ["POST", "/rest/v1/rpc/estado_da_pessoa"],
      ["GET", "/auth/v1/admin/users"],
      ["POST", "/auth/v1/admin/oauth/clients"],
      ["POST", "/auth/v1/token?grant_type=password"],
      ["POST", "/auth/v1/signup"],
      ["GET", "/auth/v1/user"],
      ["GET", "/auth/v1/oauth/authorizations/abc"],
      ["POST", "/auth/v1/oauth/authorizations/abc/consent"],
      ["POST", "/auth/v1/oauth/clients/register"],
      ["GET", "/auth/v1/oauth/token"],
      ["POST", "/auth/v1/oauth/authorize"],
      ["GET", "/auth/v1/.well-known/../admin/users"],
      ["GET", "/auth/v1/oauth/token/"],
      ["GET", "/"],
    ];
    for (const [metodo, caminho] of fechadas) {
      expect((await fetch(`${base}${caminho}`, { method: metodo })).status, `${metodo} ${caminho}`).toBe(404);
    }
    expect(recebidos.length).toBe(0); // nada chegou ao Hub
    expect(rotaAberta("GET", "/auth/v1/oauth/token")).toBe(false);
  });
  it("deixa passar a descoberta e põe a chave pública do Hub, sem repassar cookie nem cabeçalho estranho", async () => {
    recebidos.length = 0;
    const r = await fetch(`${base}/auth/v1/.well-known/openid-configuration`, { headers: { cookie: "a=b", "x-segredo": "1", "x-forwarded-for": "1.2.3.4" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-interno")).toBeNull();
    expect(recebidos[0]).toMatchObject({ metodo: "GET", caminho: "/auth/v1/.well-known/openid-configuration", apikey: "chave-publica-do-hub", outros: [] });
  });
  it("a troca do código leva o corpo e a autorização do cliente como vieram", async () => {
    recebidos.length = 0;
    const corpo = "grant_type=authorization_code&code=abc&code_verifier=xyz";
    const r = await fetch(`${base}/auth/v1/oauth/token`, { method: "POST", headers: { authorization: "Basic Y2xpOnNlZw==", "content-type": "application/x-www-form-urlencoded" }, body: corpo });
    expect(r.status).toBe(200);
    expect(recebidos[0]).toMatchObject({ metodo: "POST", caminho: "/auth/v1/oauth/token", autorizacao: "Basic Y2xpOnNlZw==", corpo });
  });
  it("o começo do login mantém a consulta e devolve o redirecionamento sem segui-lo nem repassar cookie do Hub", async () => {
    recebidos.length = 0;
    const r = await fetch(`${base}/auth/v1/oauth/authorize?client_id=c&state=s`, { redirect: "manual" });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("http://127.0.0.1:3100/oauth/consent?authorization_id=x");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(recebidos[0]!.caminho).toBe("/auth/v1/oauth/authorize?client_id=c&state=s");
  });
  it("endereço malformado é rota fechada, e o porteiro continua de pé", async () => {
    const resposta = await new Promise<string>((ok, erro) => {
      let t = "";
      const s = connect(Number(new URL(base).port), "127.0.0.1", () => s.end("GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
      s.on("data", (d) => (t += String(d))).on("end", () => ok(t)).on("error", erro);
    });
    expect(resposta).toMatch(/^HTTP\/1\.1 404 /);
    expect((await fetch(`${base}/rest/v1/pessoas`)).status).toBe(404);
  });
  it("corpo grande demais é recusado sem chegar ao Hub", async () => {
    recebidos.length = 0;
    const r = await fetch(`${base}/auth/v1/oauth/token`, { method: "POST", body: "x".repeat(20 * 1024) });
    expect(r.status).toBe(413);
    expect(recebidos.length).toBe(0);
  });
  it("antes de o Hub subir (sem a chave) responde 503; com o Hub fora, 502", async () => {
    chave = null;
    expect((await fetch(`${base}/auth/v1/.well-known/jwks.json`)).status).toBe(503);
    chave = "chave-publica-do-hub";
    const semHub = criarPorteiro("http://127.0.0.1:1", () => "k");
    const b = await escutar(semHub);
    expect((await fetch(`${b}/auth/v1/.well-known/jwks.json`)).status).toBe(502);
    semHub.close();
  });
});

describe("limpeza: tokens de renovação curtos e valores ao lado de nomes conhecidos", () => {
  it("tira o token de renovação em JSON, em consulta e em formulário, mesmo curto", () => {
    const curto = "v4kq2mzx7abc";
    const texto = [`{"refresh_token":"${curto}","expires_in":3600}`, `path=/token?grant_type=refresh_token&refresh_token=${curto}&x=1`, `refresh_token: ${curto}`].join("\n");
    const limpo = limpar(texto, []);
    expect(limpo).not.toContain(curto);
    expect(limpo).toContain('"expires_in":3600');
    expect(limpo).toContain("grant_type=refresh_token"); // o nome do tipo de pedido fica; o valor do token sai
    expect(limpo).toContain("&x=1");
  });
  it("tira código de autorização, segredo de cliente, chave de API e cabeçalho de autorização", () => {
    const texto = ['GET /callback?code=abcd1234efgh&state=s1', '"client_secret":"segredinho"', "apikey=chave123456", 'authorization: Bearer abc.def.ghi', '"Authorization":"Basic Y2xpOnNlZw=="'].join("\n");
    const limpo = limpar(texto, []);
    for (const v of ["abcd1234efgh", "segredinho", "chave123456", "abc.def.ghi", "Y2xpOnNlZw=="]) expect(limpo, v).not.toContain(v);
    expect(limpo).toContain("state=s1");
  });
  it("não mexe no que não é segredo: códigos de erro, estado dos casos e o endereço temporário", () => {
    const texto = ['{"code":403,"error_code":"unknown","msg":"Sem acesso a este sistema."}', '"codigoEmitido": true', '"estado": "passou"', `"emissor": "${EMISSOR}"`, '"grant_type":"password"'].join("\n");
    expect(limpar(texto, [])).toBe(texto);
  });
  it("passar duas vezes dá o mesmo resultado", () => {
    const uma = limpar('{"refresh_token":"v4kq2mzx7abc"}', []);
    expect(limpar(uma, [])).toBe(uma);
  });
});
