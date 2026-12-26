// Provedor falso: faz o papel do "Google" e do "Discord" para o Hub. Identidades fictícias; nada aqui é de
// verdade, e nenhuma regra dos provedores reais é imitada.
//
// - "Google": responde nos caminhos de um Keycloak, porque o provedor keycloak embutido no Supabase aceita
//   endereço próprio.
// - "Discord": responde nos caminhos de um GitLab, pelo mesmo motivo (o provedor discord embutido não aceita
//   endereço próprio). É só um segundo provedor, com identificador numérico e e-mail confirmado.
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
export interface IdentidadeDoDiscordFalso {
  id: number;
  email: string;
  name: string;
}

/** Identidades de mentira do "Google". Os endereços usam domínios reservados para teste. */
export const IDENTIDADES: Record<string, IdentidadeFalsa> = {
  desconhecida: { sub: "falso-0001", email: "desconhecida@exemplo.test", email_verified: true, name: "Pessoa Desconhecida" },
  google_da_ana: { sub: "falso-0002", email: "ana.pessoal@exemplo.test", email_verified: true, name: "Ana Teste" },
  contato_da_bia: { sub: "falso-0003", email: "bia.contato@exemplo.test", email_verified: true, name: "Outra Pessoa" },
  google_do_dani: { sub: "falso-0004", email: "dani.pessoal@exemplo.test", email_verified: true, name: "Dani Teste" },
};

/** Identidades de mentira do "Discord". */
export const DISCORD: Record<string, IdentidadeDoDiscordFalso> = {
  discord_da_nina: { id: 9001, email: "nina.contato@exemplo.test", name: "Nina Teste" },
};

type Escolhida = { tipo: "google"; quem: IdentidadeFalsa } | { tipo: "discord"; quem: IdentidadeDoDiscordFalso };

export function criarFalso(clientId: string, clientSecret: string): Server {
  const codigos = new Map<string, Escolhida>();
  const tokens = new Map<string, Escolhida>();
  /** `cru`: tudo o que chegou, para os testes verem também o que não está no texto. */
  const avisos: { quem: string; texto: string; cru: string; em: string }[] = [];

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const enviar = (status: number, corpo: unknown, cab: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...cab });
      res.end(JSON.stringify(corpo));
    };
    const escolhida = /(?:^|;\s*)quem=([a-z_]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "";
    const doToken = () => tokens.get(/^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? "");

    if (req.method === "GET" && url.pathname === "/escolher") {
      const quem = url.searchParams.get("quem") ?? "";
      if (!IDENTIDADES[quem] && !DISCORD[quem]) return enviar(404, { erro: "identidade desconhecida" });
      return enviar(200, { quem }, { "set-cookie": `quem=${quem}; Path=/; HttpOnly` });
    }

    // Começo do login, nos dois provedores: devolve um código para a identidade escolhida.
    const tipo = url.pathname === "/google/protocol/openid-connect/auth" ? "google" : url.pathname === "/discord/oauth/authorize" ? "discord" : null;
    if (req.method === "GET" && tipo) {
      const volta = url.searchParams.get("redirect_uri");
      if (url.searchParams.get("client_id") !== clientId || !volta) return enviar(400, { erro: "pedido inválido" });
      const google = IDENTIDADES[escolhida];
      const discord = DISCORD[escolhida];
      const quem: Escolhida | null = tipo === "google" && google ? { tipo, quem: google } : tipo === "discord" && discord ? { tipo, quem: discord } : null;
      if (!quem) return enviar(401, { erro: "ninguém escolhido neste provedor falso" });
      const codigo = randomBytes(16).toString("hex");
      codigos.set(codigo, quem);
      const destino = new URL(volta);
      destino.searchParams.set("code", codigo);
      const state = url.searchParams.get("state");
      if (state) destino.searchParams.set("state", state);
      res.writeHead(302, { location: destino.toString() });
      return res.end();
    }

    // Troca do código, nos dois provedores. O código vale uma vez e só no provedor que o emitiu.
    const troca = url.pathname === "/google/protocol/openid-connect/token" ? "google" : url.pathname === "/discord/oauth/token" ? "discord" : null;
    if (req.method === "POST" && troca) {
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      const f = new URLSearchParams(Buffer.concat(partes).toString("utf8"));
      const basico = /^Basic (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const [idBasico, segredoBasico] = basico ? Buffer.from(basico, "base64").toString("utf8").split(":") : [];
      const id = f.get("client_id") ?? decodeURIComponent(idBasico ?? "");
      const segredo = f.get("client_secret") ?? decodeURIComponent(segredoBasico ?? "");
      if (id !== clientId || segredo !== clientSecret) return enviar(401, { error: "invalid_client" });
      const quem = codigos.get(f.get("code") ?? "");
      if (!quem || quem.tipo !== troca) return enviar(400, { error: "invalid_grant" });
      codigos.delete(f.get("code") ?? "");
      const acesso = randomBytes(24).toString("hex");
      tokens.set(acesso, quem);
      return enviar(200, { access_token: acesso, token_type: "Bearer", expires_in: 300 });
    }

    if (req.method === "GET" && url.pathname === "/google/protocol/openid-connect/userinfo") {
      const quem = doToken();
      if (!quem || quem.tipo !== "google") return enviar(401, { error: "invalid_token" });
      return enviar(200, quem.quem);
    }

    if (req.method === "GET" && url.pathname === "/discord/api/v4/user") {
      const quem = doToken();
      if (!quem || quem.tipo !== "discord") return enviar(401, { error: "invalid_token" });
      return enviar(200, { id: quem.quem.id, name: quem.quem.name, email: quem.quem.email, avatar_url: "", confirmed_at: "2026-01-01T00:00:00Z" });
    }
    if (req.method === "GET" && url.pathname === "/discord/api/v4/user/emails") {
      const quem = doToken();
      if (!quem || quem.tipo !== "discord") return enviar(401, { error: "invalid_token" });
      return enviar(200, []);
    }

    // O canal de avisos do time, de mentira: guarda o que chega, para os casos conferirem.
    if (req.method === "POST" && url.pathname === "/avisos") {
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      try {
        const cru = Buffer.concat(partes).toString("utf8");
        const { quem, texto } = JSON.parse(cru) as { quem?: unknown; texto?: unknown };
        avisos.push({ quem: String(quem), texto: String(texto), cru, em: new Date().toISOString() });
        return enviar(200, { ok: true });
      } catch {
        return enviar(400, { erro: "não é JSON" });
      }
    }
    if (req.method === "GET" && url.pathname === "/avisos") return enviar(200, { avisos });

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
