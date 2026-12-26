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
  /** Entrou digitando a senha do Hub, nesta sessão: a troca obrigatória não a pede de novo. */
  provouSenha?: boolean;
  /** Quantas vezes errou a senha atual na troca. Passou do limite, a sessão acaba. */
  errosDeSenha?: number;
  /** A segunda etapa que está sendo ligada, até a pessoa digitar o primeiro código. */
  fatorNovo?: string;
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  sessao: Sessao;
  /**
   * Troca o número da sessão deste navegador, ao entrar e ao sair. O número de antes morre na hora: quem o tivesse
   * plantado ou copiado fica com uma sessão que não existe. `levar`: o que passa da sessão velha para a nova.
   */
  trocarSessao: (levar?: Sessao) => void;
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

/** O corpo como objeto JSON. O erro nunca leva o texto recebido: a mensagem do JSON.parse traz um pedaço dele, e ele pode ter senha. */
function objetoDe(t: string): Record<string, unknown> {
  if (!t) return {};
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    throw new Error("o corpo não é JSON");
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error("o corpo não é um objeto JSON");
  return v as Record<string, unknown>;
}

/** `seguro`: a página é servida por HTTPS, e o cookie só viaja por ele. */
export function criarApp(nomeDoCookie: string, seguro = false) {
  const rotas = new Map<string, Rota>();
  const sessoes = new Map<string, Sessao>();

  function nova(res: ServerResponse, s: Sessao): string {
    const id = randomBytes(24).toString("base64url");
    sessoes.set(id, s);
    res.setHeader("set-cookie", `${nomeDoCookie}=${id}; Path=/; HttpOnly; SameSite=Lax${seguro ? "; Secure" : ""}`);
    return id;
  }
  function sessaoDe(req: IncomingMessage, res: ServerResponse): { id: string; s: Sessao } {
    const cookies = Object.fromEntries(
      (req.headers.cookie ?? "").split(";").map((c) => c.trim().split("=") as [string, string]).filter((p) => p.length === 2),
    );
    const id = cookies[nomeDoCookie];
    const existente = id ? sessoes.get(id) : undefined;
    if (existente) return { id: id!, s: existente };
    const s: Sessao = {};
    return { id: nova(res, s), s };
  }

  const servidor: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const rota = rotas.get(`${req.method} ${url.pathname}`);
    if (!rota) return json(res, 404, { erro: "rota não existe" });
    let { id, s } = sessaoDe(req, res);
    const ctx: Ctx = {
      req,
      res,
      url,
      sessao: s,
      trocarSessao: (levar = {}) => {
        sessoes.delete(id);
        // Quem ainda segura a sessão velha (um pedido em curso) não pode ficar com os tokens dela.
        for (const k of Object.keys(s) as (keyof Sessao)[]) delete s[k];
        s = { ...levar };
        id = nova(res, s);
        ctx.sessao = s;
      },
      corpo: async () => Object.fromEntries(new URLSearchParams(await lerCorpo(req))),
      json: async () => objetoDe(await lerCorpo(req)),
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
