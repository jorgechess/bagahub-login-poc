// Servidor web mínimo sobre node:http: rotas exatas, formulário, JSON e sessão em memória por cookie.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { Tokens } from "../lib/supabase.ts";
import type { Passageiro } from "../lib/passageiro.ts";
import type { Recurso } from "./marca.ts";

/** Uma senha sorteada que ainda não foi usada, para um ato só. `feito`: o ato que a usou, e a página do resultado. */
export interface Sorteio {
  para: string;
  senha: string;
  feito?: Promise<string>;
}
/** O que a página do resultado mostra UMA vez. */
export interface Entrega {
  titulo: string;
  nick: string;
  pessoaId: string;
  senha: string;
  /** O que falta fazer, já em palavras. */
  recados: [titulo: string, texto: string][];
}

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
  /** Só na memória deste servidor, e só na sessão de quem sorteou: some ao sair, ao confirmar o código e depois de meia hora. */
  sorteios?: Passageiro<Sorteio>;
  entregas?: Passageiro<Entrega>;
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

/**
 * Vão em toda resposta. A página só carrega o que este servidor serve, não abre dentro de outra e só envia formulário para
 * cá. form-action vale também para os redirecionamentos depois do envio: quem precisa sair daqui logo após um formulário
 * passa por uma página (seguirPara, em pagina.ts). Referrer-Policy: com "no-referrer" o navegador mandaria Origin "null"
 * nos nossos próprios formulários, e a conferência de baixo os recusaria.
 */
const PROTECOES = {
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};

/** Os erros que nenhuma tela trata. */
export type ErroGeral = 400 | 403 | 404 | 500;
/** Rotas que falam com programa, e não com gente: o erro delas é sempre JSON, mesmo aberto num navegador. */
const DE_PROGRAMA = /^\/(api|equipe|local|vigia|__teste)(\/|$)/;
const querPagina = (req: IncomingMessage) => (req.headers.accept ?? "").includes("text/html") && !DE_PROGRAMA.test((req.url ?? "").split("?")[0]!);

/** O pedido veio de uma página de outro endereço? Navegador sempre manda Origin num envio; sem ele, é um servidor. */
const veioDeOutroSite = (req: IncomingMessage, origem: string) => {
  const o = req.headers.origin;
  return o !== undefined ? o !== new URL(origem).origin : ["cross-site", "same-site"].includes(String(req.headers["sec-fetch-site"]));
};

export function json(res: ServerResponse, status: number, corpo: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(corpo));
}
export function redirecionar(res: ServerResponse, para: string): void {
  res.writeHead(302, { location: para, "cache-control": "no-store" });
  res.end();
}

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

/**
 * `seguro`: a página é servida por HTTPS, e o cookie só viaja por ele.
 * `origem`: o endereço deste servidor. Com ele, envio que veio de página de outro endereço é recusado. O cookie
 * (SameSite=Lax) já não viaja de outro site; esta conferência pega também o endereço vizinho, do mesmo domínio.
 * `paginaDeErro`: o que mostrar a quem está num navegador quando não há rota, o pedido é recusado ou algo falha.
 */
export function criarApp(nomeDoCookie: string, seguro = false, op: { origem?: () => string; recursos?: ReadonlyMap<string, Recurso>; paginaDeErro?: (res: ServerResponse, status: ErroGeral) => void } = {}) {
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
    for (const [nome, valor] of Object.entries(PROTECOES)) res.setHeader(nome, valor);
    const erroGeral = (status: ErroGeral, erro: string) => (op.paginaDeErro && querPagina(req) ? op.paginaDeErro(res, status) : json(res, status, { erro }));
    // O endereço é o que o outro lado escreveu: "//" não vira URL, e a exceção aqui derrubaria o servidor inteiro. O nome do
    // servidor (Host) também vem de fora, e nada daqui depende dele.
    const url = req.url?.startsWith("/") && !req.url.startsWith("//") && URL.canParse(req.url, "http://interno.invalid") ? new URL(req.url, "http://interno.invalid") : null;
    if (!url) return erroGeral(400, "endereço inválido");
    const recurso = req.method === "GET" ? op.recursos?.get(url.pathname) : undefined;
    if (recurso) {
      // Antes da sessão: arquivo público não cria nem troca cookie.
      res.writeHead(200, { "content-type": recurso.tipo, "cache-control": "public, max-age=3600" });
      return void res.end(recurso.corpo);
    }
    const rota = rotas.get(`${req.method} ${url.pathname}`);
    if (!rota) return erroGeral(404, "rota não existe");
    if (req.method !== "GET" && op.origem && veioDeOutroSite(req, op.origem())) return erroGeral(403, "pedido de outro endereço");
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
    // Dentro da promessa, para pegar também a rota que falha antes de esperar por algo.
    new Promise<void>((ok) => ok(rota(ctx))).catch((e: unknown) => {
      console.error(`[${nomeDoCookie}] ${req.method} ${url.pathname}:`, e instanceof Error ? e.message : e);
      if (!res.headersSent) erroGeral(500, "falha interna");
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
