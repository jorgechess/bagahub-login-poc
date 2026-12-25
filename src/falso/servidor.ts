// Provedor falso: faz o papel do "Google" para o Hub. Imita os caminhos de um Keycloak, porque o provedor
// keycloak embutido no Supabase aceita endereço próprio. Identidades fictícias; nada aqui é de verdade.
//
// A "tela de login" é um cookie: o teste visita /escolher?quem=<id> e, daí em diante, o falso responde
// como aquela identidade. Sem cookie, o falso recusa.
import { createServer, type Server } from "node:http";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PORTAS } from "../config.ts";

export interface IdentidadeFalsa {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
}

/** Identidades de mentira. Os endereços usam domínios reservados para teste. */
export const IDENTIDADES: Record<string, IdentidadeFalsa> = {
  desconhecida: { sub: "falso-0001", email: "desconhecida@exemplo.test", email_verified: true, name: "Pessoa Desconhecida" },
  google_da_ana: { sub: "falso-0002", email: "ana.pessoal@exemplo.test", email_verified: true, name: "Ana Teste" },
  contato_da_bia: { sub: "falso-0003", email: "bia.contato@exemplo.test", email_verified: true, name: "Outra Pessoa" },
};

export function criarFalso(clientId: string, clientSecret: string): Server {
  const codigos = new Map<string, IdentidadeFalsa>();
  const tokens = new Map<string, IdentidadeFalsa>();

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const enviar = (status: number, corpo: unknown, cab: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cab });
      res.end(JSON.stringify(corpo));
    };

    if (req.method === "GET" && url.pathname === "/escolher") {
      const quem = url.searchParams.get("quem") ?? "";
      if (!IDENTIDADES[quem]) return enviar(404, { erro: "identidade desconhecida" });
      return enviar(200, { quem }, { "set-cookie": `quem=${quem}; Path=/; HttpOnly` });
    }

    if (req.method === "GET" && url.pathname === "/google/protocol/openid-connect/auth") {
      const quem = /(?:^|;\s*)quem=([a-z_]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
      const identidade = IDENTIDADES[quem];
      const volta = url.searchParams.get("redirect_uri");
      if (url.searchParams.get("client_id") !== clientId || !volta) return enviar(400, { erro: "pedido inválido" });
      if (!identidade) return enviar(401, { erro: "ninguém escolhido no provedor falso" });
      const codigo = randomBytes(16).toString("hex");
      codigos.set(codigo, identidade);
      const destino = new URL(volta);
      destino.searchParams.set("code", codigo);
      const state = url.searchParams.get("state");
      if (state) destino.searchParams.set("state", state);
      res.writeHead(302, { location: destino.toString() });
      return res.end();
    }

    if (req.method === "POST" && url.pathname === "/google/protocol/openid-connect/token") {
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      const f = new URLSearchParams(Buffer.concat(partes).toString("utf8"));
      const basico = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const [idBasico, segredoBasico] = basico ? Buffer.from(basico, "base64").toString("utf8").split(":") : [];
      const id = f.get("client_id") ?? decodeURIComponent(idBasico ?? "");
      const segredo = f.get("client_secret") ?? decodeURIComponent(segredoBasico ?? "");
      if (id !== clientId || segredo !== clientSecret) return enviar(401, { error: "invalid_client" });
      const identidade = codigos.get(f.get("code") ?? "");
      if (!identidade) return enviar(400, { error: "invalid_grant" });
      codigos.delete(f.get("code") ?? "");
      const acesso = randomBytes(24).toString("hex");
      tokens.set(acesso, identidade);
      return enviar(200, { access_token: acesso, token_type: "Bearer", expires_in: 300 });
    }

    if (req.method === "GET" && url.pathname === "/google/protocol/openid-connect/userinfo") {
      const acesso = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "";
      const identidade = tokens.get(acesso);
      if (!identidade) return enviar(401, { error: "invalid_token" });
      return enviar(200, identidade);
    }

    if (req.method === "GET" && url.pathname === "/saude") return enviar(200, { ok: true });
    enviar(404, { erro: "rota não existe" });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { lerSegredos, CLIENTE_NO_FALSO } = await import("../config.ts");
  const s = lerSegredos();
  criarFalso(CLIENTE_NO_FALSO, s.segredoGoogleFalso).listen(PORTAS.falso, "0.0.0.0", () =>
    console.log(`[falso] ouvindo na porta ${PORTAS.falso}`),
  );
}
