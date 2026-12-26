// Porteiro: o endereço público temporário do Hub NÃO aponta para o Supabase. Aponta para este servidor,
// que deixa passar só as cinco rotas que um sistema precisa alcançar para usar o Hub como provedor OIDC.
// Todo o resto (API de dados, rotas de administração do Auth, cadastro, login por senha, páginas) responde
// 404 aqui, sem chegar ao Hub. Só ouve em 127.0.0.1.
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_SEGREDOS, PORTAS, urlApi, type Chaves } from "../config.ts";

export const ROTAS_ABERTAS: readonly (readonly [string, string])[] = [
  ["GET", "/auth/v1/.well-known/openid-configuration"], // descoberta
  ["GET", "/auth/v1/.well-known/jwks.json"], // chaves públicas
  ["GET", "/auth/v1/oauth/authorize"], // começo do login (navegador)
  ["POST", "/auth/v1/oauth/token"], // troca do código (exige o segredo do cliente)
  ["GET", "/auth/v1/oauth/userinfo"], // dados da pessoa (exige o token dela)
];

const LIMITE_DO_CORPO = 16 * 1024;
const CABECALHOS_DE_IDA = ["authorization", "content-type", "accept"];
const CABECALHOS_DE_VOLTA = ["content-type", "location", "cache-control", "www-authenticate"];

export const rotaAberta = (metodo: string, caminho: string) => ROTAS_ABERTAS.some(([m, c]) => m === metodo && c === caminho);

/**
 * `destino`: o Supabase local do Hub. `chave`: a chave pública (anon) do Hub, que o portão local exige em
 * algumas rotas; o sistema que chama de fora não a manda. Sem a chave ainda, o porteiro responde 503.
 */
export function criarPorteiro(destino: string, chave: () => string | null): Server {
  return createServer(async (req, res) => {
    // "//" não vira URL, e a exceção derrubaria o porteiro, que é a porta aberta para fora.
    const url = URL.canParse(req.url ?? "/", "http://porteiro.invalid") ? new URL(req.url ?? "/", "http://porteiro.invalid") : new URL("http://porteiro.invalid/endereco-invalido");
    const metodo = req.method ?? "";
    const responder = (status: number, corpo: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(corpo));
      console.log(`${metodo} ${url.pathname} -> ${status}`); // sem consulta, sem cabeçalho e sem corpo: o registro é público
    };
    try {
      if (!rotaAberta(metodo, url.pathname)) return responder(404, { erro: "rota fechada" });
      const apikey = chave();
      if (!apikey) return responder(503, { erro: "o Hub ainda não subiu" });

      // O corpo da troca do código é um formulário em texto (application/x-www-form-urlencoded).
      let corpo: string | undefined;
      if (metodo === "POST") {
        const partes: Buffer[] = [];
        let total = 0;
        for await (const p of req) {
          total += (p as Buffer).length;
          if (total > LIMITE_DO_CORPO) return responder(413, { erro: "corpo grande demais" });
          partes.push(p as Buffer);
        }
        corpo = Buffer.concat(partes).toString("utf8");
      }
      const ida: Record<string, string> = { apikey };
      for (const nome of CABECALHOS_DE_IDA) {
        const v = req.headers[nome];
        if (typeof v === "string") ida[nome] = v;
      }
      const r = await fetch(`${destino}${url.pathname}${url.search}`, { method: metodo, headers: ida, body: corpo, redirect: "manual", signal: AbortSignal.timeout(15000) });
      const volta: Record<string, string> = {};
      for (const nome of CABECALHOS_DE_VOLTA) {
        const v = r.headers.get(nome);
        if (v) volta[nome] = v;
      }
      res.writeHead(r.status, volta);
      res.end(Buffer.from(await r.arrayBuffer()));
      console.log(`${metodo} ${url.pathname} -> ${r.status}`);
    } catch {
      if (!res.headersSent) responder(502, { erro: "o Hub não respondeu" });
    }
  });
}

if (process.argv[1]?.endsWith("porteiro.ts")) {
  // A chave pública do Hub só existe depois que ele sobe: é lida de .segredos/chaves.json a cada pedido, até aparecer.
  let guardada: string | null = null;
  const chave = () => {
    if (guardada) return guardada;
    const caminho = join(PASTA_SEGREDOS, "chaves.json");
    if (existsSync(caminho)) guardada = (JSON.parse(readFileSync(caminho, "utf8")) as Chaves).hub.anon;
    return guardada;
  };
  criarPorteiro(urlApi("hub"), chave).listen(PORTAS.porteiro, "127.0.0.1", () => console.log(`[porteiro] ouvindo em 127.0.0.1:${PORTAS.porteiro}; rotas abertas: ${ROTAS_ABERTAS.length}`));
}
