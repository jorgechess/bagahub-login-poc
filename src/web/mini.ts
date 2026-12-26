// Servidor web mínimo sobre node:http: rotas exatas, formulário, JSON e sessão por cookie. Nada do que decide algo fica neste
// processo: a sessão mora na Guarda (guarda.ts), e outra cópia do servidor continua de onde esta parou.
//
// A resposta só sai depois de a sessão estar gravada. Senão o pedido seguinte, noutra cópia, a leria como era antes.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Tokens } from "../lib/supabase.ts";
import { NaoRespondeu } from "./firme.ts";
import { Guarda, SessaoForaDoAr, armarioNaMemoria, type Guardados, type Lida } from "./guarda.ts";
import type { Recurso } from "./marca.ts";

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
  /** A segunda etapa que está sendo ligada, até a pessoa digitar o primeiro código. */
  fatorNovo?: string;
}

/** A resposta, montada aqui e enviada só no fim. Mesma forma da do Node, no que as páginas usam. */
export class Resposta {
  status = 200;
  corpo: string | Buffer = "";
  readonly cabecalhos = new Map<string, string>();
  setHeader(nome: string, valor: string): void {
    this.cabecalhos.set(nome, valor);
  }
  writeHead(status: number, cabecalhos: Record<string, string> = {}): void {
    this.status = status;
    for (const [nome, valor] of Object.entries(cabecalhos)) this.setHeader(nome, valor);
  }
  end(corpo: string | Buffer = ""): void {
    this.corpo = corpo;
  }
}

export interface Ctx {
  req: IncomingMessage;
  res: Resposta;
  url: URL;
  sessao: Sessao;
  /**
   * Troca o número da sessão deste navegador, ao entrar e ao sair. O de antes morre quando a resposta sai: quem o tivesse
   * plantado ou copiado fica com uma sessão que não existe. `levar`: o que a sessão nova tem.
   */
  trocarSessao: (levar?: Sessao) => void;
  /**
   * Conta uma tentativa de senha ou de código, ANTES de conferir, e diz qual é. Vale para todas as cópias. Null: a sessão já
   * acabou. Acertou: `acertou()` a devolve.
   */
  tentar: () => Promise<number | null>;
  acertou: (todas?: boolean) => Promise<void>;
  /** Ninguém chegou a conferir (o Auth no limite ou mudo): devolve a tentativa, até 20 vezes por sessão. */
  devolver: () => Promise<void>;
  /** A sessão deste pedido ainda existe? Falso: outro pedido entrou, saiu ou a encerrou no meio deste. */
  continua: () => Promise<boolean>;
  /** O que vale uma vez só (a senha sorteada, a página que a mostra). */
  guardados: Guardados;
  /** Trabalho que não precisa segurar a pessoa. Num servidor sempre ligado, segue depois da resposta; na Vercel, termina antes. */
  depois: (trabalho: () => Promise<unknown>) => void;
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
export type ErroGeral = 400 | 403 | 404 | 500 | 503;
/** Rotas que falam com programa, e não com gente: o erro delas é sempre JSON, mesmo aberto num navegador. */
const DE_PROGRAMA = /^\/(api|equipe|local|vigia|__teste)(\/|$)/;
const querPagina = (req: IncomingMessage) => (req.headers.accept ?? "").includes("text/html") && !DE_PROGRAMA.test((req.url ?? "").split("?")[0]!);

/** O pedido veio de uma página de outro endereço? Navegador sempre manda Origin num envio; sem ele, é um servidor. */
const veioDeOutroSite = (req: IncomingMessage, origem: string) => {
  const o = req.headers.origin;
  return o !== undefined ? o !== new URL(origem).origin : ["cross-site", "same-site"].includes(String(req.headers["sec-fetch-site"]));
};

export function json(res: Resposta, status: number, corpo: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(corpo));
}
export function redirecionar(res: Resposta, para: string): void {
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

/** O que o pedido mudou na sessão: as chaves novas, trocadas ou tiradas (estas, com undefined). */
function mudancas(antes: Sessao, agora: Sessao): Partial<Sessao> {
  const chaves = [...new Set([...Object.keys(antes), ...Object.keys(agora)])] as (keyof Sessao)[];
  return Object.fromEntries(chaves.filter((k) => JSON.stringify(antes[k]) !== JSON.stringify(agora[k])).map((k) => [k, agora[k]]));
}
const vazia = (s: Sessao) => Object.values(s).every((v) => v === undefined);

/** Quanto se espera, na Vercel, pelo trabalho que não segura a pessoa. O que não couber, o vigia faz. */
const ESPERA_PELO_TRABALHO_MS = 8_000;

export interface OpcoesDoApp {
  /** O endereço deste servidor. Com ele, envio que veio de página de outro endereço é recusado. O cookie (SameSite=Lax) já não
   * viaja de outro site; esta conferência pega também o endereço vizinho, do mesmo domínio. */
  origem?: () => string;
  recursos?: ReadonlyMap<string, Recurso>;
  /** O que mostrar a quem está num navegador quando não há rota, o pedido é recusado ou algo falha. */
  paginaDeErro?: (res: Resposta, status: ErroGeral) => void;
  /** Sem ela, a sessão fica na memória deste processo: só para teste. */
  guarda?: Guarda;
  /** O processo pode parar assim que a resposta sai (Vercel): o trabalho de `depois` termina antes dela. */
  terminarAntes?: boolean;
}

/** `seguro`: a página é servida por HTTPS, e o cookie só viaja por ele. */
export function criarApp(nomeDoCookie: string, seguro = false, op: OpcoesDoApp = {}) {
  const rotas = new Map<string, Rota>();
  const guarda = op.guarda ?? new Guarda(armarioNaMemoria());
  const cookie = (valor: string, fim = "") => `${nomeDoCookie}=${valor}; Path=/${fim}; HttpOnly; SameSite=Lax${seguro ? "; Secure" : ""}`;
  const registrar = (onde: string, e: unknown) => console.error(`[${nomeDoCookie}] ${onde}:`, e instanceof Error ? e.message : e);

  function numeroDoCookie(req: IncomingMessage): string | null {
    for (const c of (req.headers.cookie ?? "").split(";")) {
      const [nome, valor] = c.trim().split("=");
      if (nome === nomeDoCookie && /^[A-Za-z0-9_-]{32}$/.test(valor ?? "")) return valor!;
    }
    return null;
  }

  /** Atende um pedido inteiro. Nunca lança. */
  async function responderA(req: IncomingMessage): Promise<{ res: Resposta; trabalhos: Promise<unknown>[] }> {
    const res = new Resposta();
    const trabalhos: Promise<unknown>[] = [];
    const pronta = { res, trabalhos };
    for (const [nome, valor] of Object.entries(PROTECOES)) res.setHeader(nome, valor);
    const erroGeral = (status: ErroGeral, erro: string) => {
      res.cabecalhos.delete("location");
      if (op.paginaDeErro && querPagina(req)) op.paginaDeErro(res, status);
      else json(res, status, { erro });
      return pronta;
    };
    // O endereço é o que o outro lado escreveu: "//" não vira URL, e a exceção aqui derrubaria o servidor inteiro. O nome do
    // servidor (Host) também vem de fora, e nada daqui depende dele.
    const url = req.url?.startsWith("/") && !req.url.startsWith("//") && URL.canParse(req.url, "http://interno.invalid") ? new URL(req.url, "http://interno.invalid") : null;
    if (!url) return erroGeral(400, "endereço inválido");
    const onde = `${req.method} ${url.pathname}`;
    const recurso = req.method === "GET" ? op.recursos?.get(url.pathname) : undefined;
    if (recurso) {
      // Antes da sessão: arquivo público não lê nem cria cookie.
      res.writeHead(200, { "content-type": recurso.tipo, "cache-control": "public, max-age=3600" });
      res.end(recurso.corpo);
      return pronta;
    }
    const rota = rotas.get(onde);
    if (!rota) return erroGeral(404, "rota não existe");
    if (req.method !== "GET" && op.origem && veioDeOutroSite(req, op.origem())) return erroGeral(403, "pedido de outro endereço");

    const numero = numeroDoCookie(req);
    let lida: Lida | null = null;
    try {
      if (numero) lida = await guarda.ler(numero);
    } catch (e) {
      // Não é "sem sessão": dizer isso desconectaria todo mundo a cada tropeço do banco.
      registrar(onde, e);
      return erroGeral(503, "não consegui agora; espere um minuto e tente de novo");
    }
    const aberta = lida ? numero : null;
    let trocou = false;
    const ctx: Ctx = {
      req,
      res,
      url,
      sessao: { ...lida?.dados },
      trocarSessao: (levar = {}) => {
        trocou = true;
        ctx.sessao = { ...levar };
      },
      tentar: async () => (aberta ? guarda.tentar(aberta) : null),
      acertou: async (todas = false) => void (aberta && (await guarda.acertou(aberta, todas))),
      devolver: async () => void (aberta && (await guarda.devolver(aberta))),
      continua: async () => aberta !== null && (await guarda.ler(aberta)) !== null,
      guardados: guarda.guardados(aberta),
      depois: (trabalho) => void trabalhos.push(trabalho().catch((e: unknown) => registrar(`${onde}, depois`, e))),
      corpo: async () => Object.fromEntries(new URLSearchParams(await lerCorpo(req))),
      json: async () => objetoDe(await lerCorpo(req)),
    };
    let falhou: unknown = null;
    try {
      await rota(ctx);
    } catch (e) {
      falhou = e ?? new Error("falha sem motivo");
      registrar(onde, falhou);
    }
    try {
      await gravar(ctx.sessao);
    } catch (e) {
      registrar(onde, e);
      res.cabecalhos.delete("set-cookie");
      falhou = new SessaoForaDoAr();
    }
    if (falhou) return falhou instanceof SessaoForaDoAr || falhou instanceof NaoRespondeu ? erroGeral(503, "não consegui agora; espere um minuto e tente de novo") : erroGeral(500, "falha interna");
    return pronta;

    async function gravar(s: Sessao): Promise<void> {
      if (trocou || !lida) {
        if (vazia(s)) {
          // Nada a guardar: visita anônima não cria linha no banco. Quem saiu perde o cookie.
          if (trocou && aberta) await guarda.apagar(aberta);
          if (trocou && numero) res.setHeader("set-cookie", cookie("", "; Max-Age=0"));
          return;
        }
        const novo = guarda.novoNumero();
        await guarda.criar(novo, s, aberta);
        res.setHeader("set-cookie", cookie(novo));
        return;
      }
      const mudou = mudancas(lida.dados, s);
      // Falso = a sessão acabou no meio (saiu noutra aba): não volta por causa deste pedido.
      if (Object.keys(mudou).length > 0) await guarda.gravar(numero!, lida, mudou);
    }
  }

  async function atender(req: IncomingMessage, saida: ServerResponse): Promise<void> {
    const { res, trabalhos } = await responderA(req);
    if (op.terminarAntes && trabalhos.length > 0) {
      let relogio: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled(trabalhos), new Promise((ok) => (relogio = setTimeout(ok, ESPERA_PELO_TRABALHO_MS)))]);
      clearTimeout(relogio);
    }
    saida.writeHead(res.status, Object.fromEntries(res.cabecalhos));
    saida.end(res.corpo);
  }
  const servidor: Server = createServer((req, res) => void atender(req, res));

  return {
    get: (caminho: string, r: Rota) => rotas.set(`GET ${caminho}`, r),
    post: (caminho: string, r: Rota) => rotas.set(`POST ${caminho}`, r),
    apagar: (caminho: string, r: Rota) => rotas.set(`DELETE ${caminho}`, r),
    /** Um pedido só, com o pedido e a resposta do Node. É por aqui que a função da Vercel entra. */
    atender,
    servidor,
    ouvir: (porta: number) => new Promise<void>((ok) => servidor.listen(porta, "0.0.0.0", () => ok())),
  };
}

export type App = ReturnType<typeof criarApp>;
