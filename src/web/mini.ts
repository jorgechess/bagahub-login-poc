// Servidor web mínimo sobre node:http: rotas exatas, formulário, JSON e sessão em memória por cookie.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { Tokens } from "../lib/supabase.ts";

export interface Sessao {
  tokens?: Tokens;
  /** Verificador PKCE do login em andamento. */
  verificador?: string;
  /** Para onde voltar depois do login (já validado). */
  depois?: string;
  /** O que o retorno do provedor está concluindo. */
  fluxo?: "entrar" | "ligar";
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  sessao: Sessao;
  corpo: () => Promise<Record<string, string>>;
  json: () => Promise<Record<string, unknown>>;
}

export type Rota = (c: Ctx) => Promise<void> | void;

const escapar = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export function html(res: ServerResponse, status: number, titulo: string, corpo: string): void {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>${escapar(titulo)}</title><body><h1>${escapar(titulo)}</h1>${corpo}</body></html>`);
}
export function json(res: ServerResponse, status: number, corpo: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(corpo));
}
export function redirecionar(res: ServerResponse, para: string): void {
  res.writeHead(302, { location: para, "cache-control": "no-store" });
  res.end();
}
export const texto = escapar;

async function lerCorpo(req: IncomingMessage): Promise<string> {
  const partes: Buffer[] = [];
  let total = 0;
  for await (const p of req) {
    total += (p as Buffer).length;
    if (total > 64 * 1024) throw new Error("corpo grande demais");
    partes.push(p as Buffer);
  }
  return Buffer.concat(partes).toString("utf8");
}

export function criarApp(nomeDoCookie: string) {
  const rotas = new Map<string, Rota>();
  const sessoes = new Map<string, Sessao>();

  function sessaoDe(req: IncomingMessage, res: ServerResponse): Sessao {
    const cookies = Object.fromEntries(
      (req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=") as [string, string]).filter((p) => p.length === 2),
    );
    const id = cookies[nomeDoCookie];
    const existente = id ? sessoes.get(id) : undefined;
    if (existente) return existente;
    const novo = randomBytes(24).toString("base64url");
    const s: Sessao = {};
    sessoes.set(novo, s);
    res.setHeader("set-cookie", `${nomeDoCookie}=${novo}; Path=/; HttpOnly; SameSite=Lax`);
    return s;
  }

  const servidor: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const rota = rotas.get(`${req.method} ${url.pathname}`);
    if (!rota) return json(res, 404, { erro: "rota não existe" });
    const ctx: Ctx = {
      req,
      res,
      url,
      sessao: sessaoDe(req, res),
      corpo: async () => Object.fromEntries(new URLSearchParams(await lerCorpo(req))),
      json: async () => {
        const t = await lerCorpo(req);
        return t ? (JSON.parse(t) as Record<string, unknown>) : {};
      },
    };
    Promise.resolve(rota(ctx)).catch((e: unknown) => {
      console.error(`[${nomeDoCookie}] ${req.method} ${url.pathname}:`, e instanceof Error ? e.message : e);
      if (!res.headersSent) json(res, 500, { erro: "falha interna" });
    });
  });

  return {
    get: (caminho: string, r: Rota) => rotas.set(`GET ${caminho}`, r),
    post: (caminho: string, r: Rota) => rotas.set(`POST ${caminho}`, r),
    apagar: (caminho: string, r: Rota) => rotas.set(`DELETE ${caminho}`, r),
    servidor,
    ouvir: (porta: number) => new Promise<void>((ok) => servidor.listen(porta, "0.0.0.0", () => ok())),
  };
}

export type App = ReturnType<typeof criarApp>;
