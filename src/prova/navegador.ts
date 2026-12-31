// "Navegador" dos testes: guarda cookies por endereço e segue redirecionamentos um a um, anotando o caminho.
// Todas as páginas da prova são formulário e redirecionamento, sem script: não precisa de navegador de verdade.
// Redirecionamento aqui é também o da página que segue sozinha (meta refresh, sem espera), que o navegador obedece igual.

export interface Visita {
  status: number;
  url: string;
  texto: string;
  /** Todos os endereços por onde passou, na ordem. */
  caminho: string[];
  /** Se parou num redirecionamento (opção `pararEm`), para onde ele apontava. */
  destino?: string;
}

export interface OpcoesDeVisita {
  metodo?: "GET" | "POST";
  formulario?: Record<string, string>;
  json?: unknown;
  cabecalhos?: Record<string, string>;
  /** Para antes de seguir um redirecionamento cujo destino satisfaz a condição. */
  pararEm?: (destino: string) => boolean;
  maximo?: number;
}

/** Para onde a página segue sozinha, sem espera, ou null. */
export function seguimentoDaPagina(html: string): string | null {
  const m = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html);
  return m ? m[1]!.replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n))) : null;
}

/** O que o formulário da página enviaria, sem ninguém mexer. */
export function camposDaPagina(html: string): Record<string, string> {
  const saida: Record<string, string> = {};
  for (const [i] of html.matchAll(/<input [^>]*>/g)) {
    const de = (a: string) => (new RegExp(` ${a}="([^"]*)"`).exec(i)?.[1] ?? "").replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n)));
    if (["checkbox", "radio"].includes(de("type")) && !/ checked/.test(i)) continue;
    if (de("name")) saida[de("name")] = de("value");
  }
  return saida;
}

/** O nick da conta aberta, na página da conta do Hub. Null se a página não é ela. */
export const quemEsta = (html: string) => /<h1 [^>]*id="quem">([^<]+)</.exec(html)?.[1] ?? null;

export class Navegador {
  private readonly cookies = new Map<string, Map<string, string>>();
  /** Quantas vezes um formulário com campo de senha foi enviado (teste 1). */
  enviosDeSenha = 0;

  private guardar(url: URL, resposta: Response): void {
    const pote = this.cookies.get(url.host) ?? new Map<string, string>();
    for (const linha of resposta.headers.getSetCookie()) {
      const [par, ...atributos] = linha.split(";");
      const corte = par!.indexOf("=");
      if (corte < 1) continue;
      const nome = par!.slice(0, corte).trim();
      const valor = par!.slice(corte + 1).trim();
      const apagou = valor === "" || atributos.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a));
      if (apagou) pote.delete(nome);
      else pote.set(nome, valor);
    }
    this.cookies.set(url.host, pote);
  }

  private cabecalhoDeCookie(url: URL): string {
    return [...(this.cookies.get(url.host) ?? new Map<string, string>())].map(([n, v]) => `${n}=${v}`).join("; ");
  }

  limpar(): void {
    this.cookies.clear();
    this.enviosDeSenha = 0;
  }

  async ir(endereco: string, op: OpcoesDeVisita = {}): Promise<Visita> {
    const caminho: string[] = [];
    let url = new URL(endereco);
    let metodo = op.metodo ?? "GET";
    let corpo: string | undefined;
    const cab: Record<string, string> = { ...op.cabecalhos };
    if (op.formulario) {
      corpo = new URLSearchParams(op.formulario).toString();
      cab["content-type"] = "application/x-www-form-urlencoded";
      if ("senha" in op.formulario) this.enviosDeSenha += 1;
    } else if (op.json !== undefined) {
      corpo = JSON.stringify(op.json);
      cab["content-type"] = "application/json";
    }

    for (let salto = 0; salto <= (op.maximo ?? 15); salto++) {
      caminho.push(url.toString());
      const cookie = this.cabecalhoDeCookie(url);
      const r = await fetch(url, {
        method: metodo,
        body: corpo,
        headers: { ...cab, ...(cookie ? { cookie } : {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
      });
      this.guardar(url, r);
      const local = r.headers.get("location");
      if (r.status >= 300 && r.status < 400 && local) {
        const destino = new URL(local, url).toString();
        await r.arrayBuffer();
        if (op.pararEm?.(destino)) return { status: r.status, url: url.toString(), texto: "", caminho, destino };
        url = new URL(destino);
        // 303 e, na prática dos navegadores, 301 e 302 viram GET sem corpo.
        if (r.status !== 307 && r.status !== 308) {
          metodo = "GET";
          corpo = undefined;
          delete cab["content-type"];
        }
        continue;
      }
      const texto = await r.text();
      const segue = r.status === 200 ? seguimentoDaPagina(texto) : null;
      if (segue) {
        const destino = new URL(segue, url).toString();
        if (op.pararEm?.(destino)) return { status: r.status, url: url.toString(), texto, caminho, destino };
        url = new URL(destino);
        metodo = "GET";
        corpo = undefined;
        delete cab["content-type"];
        continue;
      }
      return { status: r.status, url: url.toString(), texto, caminho };
    }
    throw new Error(`redirecionamentos demais a partir de ${endereco}`);
  }
}
