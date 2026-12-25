// Prova com DOIS projetos Supabase hospedados e descartáveis: o Hub de verdade e um sistema. Só dado inventado.
// O MESMO arquivo é publicado nos dois; o papel de cada um está no banco dele (prova_controle.papel).
//
//   no sistema   /rodar     o roteiro (só o próprio banco dispara)
//                /publica   a chave pública com que o Hub cifra os segredos para ele
//                /aviso     recebe o aviso do Hub e pergunta ao Hub o que mudou
//   no Hub       /pacote    cria os clientes OAuth e devolve os segredos CIFRADOS para o sistema
//                /comando   o que o time faria nas telas do Hub (só com o segredo que foi no pacote)
//
// Como os segredos circulam sem ninguém ver: o sistema sorteia um par de chaves e guarda a privada no banco dele.
// O Hub busca a pública no endereço do sistema, cria o cliente OAuth e cifra tudo para ela. Só o sistema abre.
// Quem chamar /pacote de fora recebe um texto que não consegue ler.
//
// Não há página publicada: a tela de consentimento é uma chamada de API, e o roteiro faz o papel do navegador.
// NUNCA publicar num projeto de verdade: /comando cria e apaga pessoas.

export interface Ambiente {
  url: string;
  publica: string;
  secreta: string;
  /** Só para o ensaio: relógio e espera. */
  agora?: () => number;
  dormir?: (ms: number) => Promise<void>;
}
type Buscar = (url: string, init?: RequestInit) => Promise<Response>;
export type Estado = "passou" | "falhou" | "erro";
export type Etapa = "preparar" | "entrada" | "ligacao" | "recusas" | "correcao" | "retirada" | "sumiu" | "reserva";
// deno-lint-ignore no-explicit-any
type Livre = any;
interface Resp {
  ok: boolean;
  status: number;
  corpo: Livre;
  texto: string;
}
interface Pacote {
  cliente: { id: string; segredo: string };
  clienteB: { id: string };
  chaveDoSistema: string;
  segredoEntreEles: string;
  publicaDoHub: string;
}
interface Pessoa {
  nick: string;
  hubId: string;
  email: string;
  senha: string;
  conta: { id: string; email: string; senha: string };
}

const PROVEDOR = "custom:hub";
const INTERNO = "contas.interno.test";
export const MSG = {
  semCadastro: "Pessoa sem cadastro ativo no Hub",
  semAcesso: "Sem acesso a este sistema",
  peloHub: "Entre pelo Hub",
  retiradaLocal: "Acesso retirado neste sistema",
  encerrada: "Sessão encerrada: sem acesso confirmado pelo Hub",
  identidade: "Error creating identity",
};

// A regra de todos os itens: tropeço do serviço (429, 5xx, resposta que não se entende) é sempre "erro".
// "passou" e "falhou" pedem prova do motivo, porque "falhou" fica para sempre no resumo.
/** O gancho do SISTEMA recusou: 403 e a mensagem dele. */
const ganchoRecusou = (r: { status: number; texto: string }, ...mensagens: string[]) => r.status === 403 && mensagens.some((m) => r.texto.includes(m));
/**
 * O Auth não tem mais a sessão: 400 com um destes códigos. O Auth v2.200.0 (internal/tokens/service.go) manda
 * {"code":400,"error_code":"refresh_token_not_found","msg":"Invalid Refresh Token: Refresh Token Not Found"}; na
 * versão nova da API dele (internal/api/errors.go) o código vem em "code".
 */
const sessaoSumiu = (r: Resp) => r.status === 400 && ["refresh_token_not_found", "session_not_found"].includes(r.corpo?.error_code ?? r.corpo?.code);
/** O gancho do HUB recusou por falta de acesso: 4xx de recusa (429 não é) e a mensagem dele. */
const hubNegou = (t: Livre) => t.status >= 400 && t.status < 500 && t.status !== 429 && String(t.resposta).includes(MSG.semAcesso);

const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const deB64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const sortear = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const erroDe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const parte = (jwt: string, i: number): Livre => JSON.parse(new TextDecoder().decode(deB64(jwt.split(".")[i]!)));

// ------------------------------------------------------------------------- cifrar de um projeto para o outro
const CURVA = { name: "ECDH", namedCurve: "P-256" } as const;
async function chaveComum(privada: CryptoKey, publica: CryptoKey, uso: "encrypt" | "decrypt") {
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: publica }, privada, 256);
  return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", bits), "AES-GCM", false, [uso]);
}
async function cifrar(dados: unknown, publicaDoOutro: JsonWebKey): Promise<Livre> {
  const par = await crypto.subtle.generateKey(CURVA, true, ["deriveBits"]);
  const k = await chaveComum(par.privateKey, await crypto.subtle.importKey("jwk", publicaDoOutro, CURVA, false, []), "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const texto = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, new TextEncoder().encode(JSON.stringify(dados)));
  return { epk: await crypto.subtle.exportKey("jwk", par.publicKey), iv: b64url(iv), texto: b64url(new Uint8Array(texto)) };
}
async function decifrar(p: Livre, privada: JsonWebKey): Promise<Livre> {
  const k = await chaveComum(await crypto.subtle.importKey("jwk", privada, CURVA, false, ["deriveBits"]), await crypto.subtle.importKey("jwk", p.epk, CURVA, false, []), "decrypt");
  return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: deB64(p.iv) }, k, deB64(p.texto))));
}

// ------------------------------------------------------------------------------------- um projeto, por HTTP
class Projeto {
  constructor(
    readonly amb: Ambiente,
    readonly buscar: Buscar,
  ) {}
  // As chaves novas (sb_...) vão só no cabeçalho apikey; as antigas (JWT) vão nos dois.
  static cab(chave: string, pessoa?: string): Record<string, string> {
    const bearer = pessoa ?? (chave.startsWith("sb_") ? undefined : chave);
    return { apikey: chave, "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
  }
  async pedir(url: string, init: RequestInit = {}): Promise<Resp> {
    const r = await this.buscar(url, { redirect: "manual", signal: AbortSignal.timeout(20_000), ...init });
    const texto = await r.text();
    let corpo: unknown = null;
    try {
      corpo = JSON.parse(texto);
    } catch { /* não é JSON */ }
    return { ok: r.ok, status: r.status, corpo, texto: texto.slice(0, 300) };
  }
  /** Só o destino do redirecionamento: é o que o navegador seguiria. */
  async destino(url: string, cab: Record<string, string> = {}): Promise<URL> {
    const r = await this.buscar(url, { redirect: "manual", headers: cab, signal: AbortSignal.timeout(20_000) });
    const texto = await r.text();
    const para = r.headers.get("location");
    if (!para) throw new Error(`esperava um redirecionamento e veio ${r.status}: ${texto.slice(0, 200)}`);
    return new URL(para);
  }
  ler = (tabela: string, consulta: string, pessoa?: string) =>
    this.pedir(`${this.amb.url}/rest/v1/${tabela}?${consulta}`, { headers: pessoa ? Projeto.cab(this.amb.publica, pessoa) : Projeto.cab(this.amb.secreta) });
  mudar = async (metodo: "POST" | "PATCH" | "DELETE", tabela: string, consulta: string, corpo?: unknown): Promise<void> => {
    const r = await this.pedir(`${this.amb.url}/rest/v1/${tabela}${consulta ? `?${consulta}` : ""}`, {
      method: metodo,
      headers: { ...Projeto.cab(this.amb.secreta), prefer: consulta.startsWith("on_conflict") ? "resolution=merge-duplicates" : "return=minimal" },
      ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
    });
    if (!r.ok) throw new Error(`${metodo} em ${tabela} respondeu ${r.status}: ${r.texto}`);
  };
  rpc = (nome: string, args: Livre = {}) => this.pedir(`${this.amb.url}/rest/v1/rpc/${nome}`, { method: "POST", headers: Projeto.cab(this.amb.secreta), body: JSON.stringify(args) });
  admin = (caminho: string, corpo?: unknown, metodo = "POST") =>
    this.pedir(`${this.amb.url}/auth/v1/admin${caminho}`, { method: metodo, headers: Projeto.cab(this.amb.secreta), ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }) });
  lembrar = (nome: string, valor: unknown) => this.mudar("POST", "prova_memoria", "on_conflict=nome", { nome, valor });
  async memoria(nome: string): Promise<Livre> {
    const r = await this.ler("prova_memoria", `select=valor&nome=eq.${nome}`);
    if (!r.ok) throw new Error(`não li a memória (${r.status}): ${r.texto}`);
    return r.corpo[0]?.valor ?? null;
  }
  async criarConta(email: string, senha: string): Promise<string> {
    const r = await this.admin("/users", { email, password: senha, email_confirm: true });
    if (!r.corpo?.id) throw new Error(`a conta ${email} não foi criada (${r.status}): ${r.texto}`);
    return r.corpo.id;
  }
}

// ------------------------------------------------------------------------------------------------- a porta
export async function tratar(req: Request, amb: Ambiente, buscar: Buscar = fetch): Promise<Response> {
  const rota = new URL(req.url).pathname.split("/").pop();
  const p = new Projeto(amb, buscar);
  const c = (await p.ler("prova_controle", "select=papel,outro,chave")).corpo?.[0] as { papel: string; outro: string; chave: string } | undefined;
  if (!c) return json(503, { erro: "este projeto ainda não foi preparado" });
  try {
    if (c.papel === "hub" && rota === "pacote") return json(200, await pacote(p, c.outro));
    if (c.papel === "hub" && rota === "comando") {
      const seg = (await p.memoria("pacote")) as Pacote | null;
      if (!seg || req.headers.get("x-prova") !== seg.segredoEntreEles) return json(401, { erro: "não autorizado" });
      // Um pedido, vários gestos: chamadas de função para função têm limite por minuto no Supabase.
      const respostas: Livre[] = [];
      for (const gesto of (await req.json()) as Livre[]) respostas.push(await comando(p, c.outro, seg, gesto));
      return json(200, respostas);
    }
    if (c.papel === "sistema" && rota === "publica") {
      const par = await p.memoria("par");
      return par ? json(200, par.publica) : json(404, { erro: "ainda não há chave" });
    }
    if (c.papel === "sistema" && rota === "aviso") {
      const seg = (await p.memoria("pacote")) as Pacote | null;
      if (!seg || req.headers.get("x-prova") !== seg.segredoEntreEles) return json(401, { erro: "não autorizado" });
      return json(200, { feito: await sincronizar(p, c.outro, seg, ((await req.json()) as { sub: string }).sub, "aviso") });
    }
    if (c.papel === "sistema" && rota === "rodar" && req.method === "POST") {
      if (req.headers.get("x-prova") !== c.chave) return json(401, { erro: "só o banco do projeto dispara a prova" });
      const etapa = ((await req.json()) as { etapa?: Etapa }).etapa as Etapa;
      const r = new Roteiro(p, c.outro);
      if (!r.etapas[etapa]) return json(400, { erro: "etapa desconhecida" });
      try {
        await r.etapas[etapa]();
        await r.anotar(etapa, `etapa.${etapa}`, "passou", { foiAteOFim: true });
      } catch (e) {
        await r.anotar(etapa, `etapa.${etapa}`, "erro", { motivo: erroDe(e) });
      }
      return json(200, { etapa });
    }
  } catch (e) {
    return json(500, { erro: erroDe(e) });
  }
  return json(404, { erro: "não existe" });
}

// ------------------------------------------------------------------------------------------------- no Hub

async function pacote(p: Projeto, sistema: string): Promise<Livre> {
  const publica = await p.pedir(`${sistema}/functions/v1/prova/publica`);
  if (!publica.ok) throw new Error(`não busquei a chave pública do sistema (${publica.status}): ${publica.texto}`);
  let seg = (await p.memoria("pacote")) as (Pacote & { segredoB: string }) | null;
  if (!seg) {
    const cliente = async (nome: string, volta: string) => {
      const r = await p.admin("/oauth/clients", { client_name: nome, redirect_uris: [volta], client_type: "confidential", token_endpoint_auth_method: "client_secret_basic", grant_types: ["authorization_code", "refresh_token"] });
      if (!r.corpo?.client_id || !r.corpo?.client_secret) throw new Error(`o Hub não criou o cliente OAuth (${r.status}): ${r.texto}. O servidor OAuth está ligado no painel do Hub?`);
      return { id: r.corpo.client_id as string, segredo: r.corpo.client_secret as string };
    };
    const a = await cliente("Sistema A (prova)", `${sistema}/auth/v1/callback`);
    const b = await cliente("Sistema B (prova)", `${p.amb.url}/functions/v1/prova/volta-b`); // não existe: o roteiro para antes
    seg = { cliente: a, clienteB: { id: b.id }, segredoB: b.segredo, chaveDoSistema: sortear(32), segredoEntreEles: sortear(32), publicaDoHub: p.amb.publica };
    const linha = async (id: string, nome: string, client_id: string, chave: string) => ({ id, nome, client_id, chave_hash: hex(await sha256(chave)) });
    await p.mudar("POST", "sistemas", "on_conflict=id", [await linha("a", "Sistema A", a.id, seg.chaveDoSistema), await linha("b", "Sistema B", b.id, sortear(32))]);
    await p.lembrar("pacote", seg);
  }
  const { segredoB: _fica, ...vai } = seg;
  return cifrar(vai, publica.corpo as JsonWebKey);
}

/** O que o time faz nas telas do Hub. As mudanças viram avisos no banco do Hub; "entregar" os leva ao sistema. */
async function comando(p: Projeto, sistema: string, seg: Pacote, f: Livre): Promise<Livre> {
  const dono = async () => (await p.memoria("dono")).id as string;
  if (f.acao === "recomecar") {
    const r = await p.rpc("prova_recomecar");
    if (!r.ok) throw new Error(`não consegui recomeçar (${r.status}): ${r.texto}`);
    await p.mudar("POST", "enderecos_autorizados", "on_conflict=email", { email: `time_prova@${INTERNO}` });
    const id = await p.criarConta(`time_prova@${INTERNO}`, sortear(18));
    await p.mudar("POST", "pessoas", "", { id, nick: "time_prova", papel_hub: "dono" });
    await p.lembrar("dono", { id });
    return { ok: true };
  }
  if (f.acao === "gancho_ligado") {
    // Uma conta sem cadastro de pessoa: o gancho do Hub tem de negar a entrada. Se ela entra, ele está desligado.
    const senha = sortear(18);
    const id = await p.criarConta(`sem_cadastro_${sortear(6).toLowerCase().replace(/[^a-z0-9]/g, "x")}@${INTERNO}`, senha);
    const u = await p.admin(`/users/${id}`, undefined, "GET");
    const r = await p.pedir(`${p.amb.url}/auth/v1/token?grant_type=password`, { method: "POST", headers: Projeto.cab(p.amb.publica), body: JSON.stringify({ email: u.corpo?.email, password: senha }) });
    return { ligado: ganchoRecusou(r, MSG.semCadastro), entrou: r.ok, status: r.status, resposta: r.ok ? "(entrou)" : r.texto };
  }
  if (f.acao === "revogacao_funciona") {
    // A função do banco do Hub engole o próprio erro e devolve false; o gatilho da retirada ignora esse retorno.
    // Aqui ela é chamada de novo, com o mesmo dono e as mesmas permissões, só para o retorno aparecer.
    const r = await p.rpc("revogar_consentimento", { p_pessoa: f.pessoa, p_client: seg.cliente.id });
    return { consegue: r.ok && typeof r.corpo === "boolean" ? r.corpo : `não respondeu (${r.status}): ${r.texto}` };
  }
  if (f.acao === "pessoa") {
    const email = `${f.nick}@${INTERNO}`;
    await p.mudar("POST", "enderecos_autorizados", "on_conflict=email", { email });
    const id = await p.criarConta(email, f.senha);
    await p.mudar("POST", "pessoas", "", { id, nick: f.nick });
    return { id, email };
  }
  if (f.acao === "ligar") {
    await p.mudar("POST", "contas_ligadas", "on_conflict=pessoa_id,sistema_id", { pessoa_id: f.pessoa, sistema_id: f.sistema ?? "a", conta_ref: f.conta, estado: "confirmada", confirmado_por: await dono() });
    return { ok: true };
  }
  if (f.acao === "dar_acesso") {
    await p.mudar("POST", "acessos", "on_conflict=pessoa_id,sistema_id", { pessoa_id: f.pessoa, sistema_id: f.sistema ?? "a", papel: "jogador", concedido_por: await dono() });
    return { ok: true };
  }
  if (f.acao === "tirar_acesso") {
    await p.mudar("DELETE", "acessos", `pessoa_id=eq.${f.pessoa}&sistema_id=eq.a`);
    return { ok: true };
  }
  if (f.acao === "entregar") {
    const fila = await p.ler("fila_avisos", "select=id,pessoa_id&sistema_id=eq.a&entregue_em=is.null&order=id");
    if (!fila.ok) throw new Error(`não li a fila de avisos (${fila.status}): ${fila.texto}`);
    // Um aviso por pessoa basta: ao recebê-lo, o sistema pergunta ao Hub o estado de agora.
    const pessoas = [...new Set((fila.corpo as { pessoa_id: string }[]).map((a) => a.pessoa_id))];
    let entregues = 0;
    for (const pessoa_id of pessoas) {
      const r = await p.pedir(`${sistema}/functions/v1/prova/aviso`, { method: "POST", headers: { "x-prova": seg.segredoEntreEles }, body: JSON.stringify({ sub: pessoa_id }) });
      if (!r.ok) throw new Error(`o sistema não recebeu o aviso (${r.status}): ${r.texto}`);
      await p.mudar("PATCH", "fila_avisos", `sistema_id=eq.a&pessoa_id=eq.${pessoa_id}&entregue_em=is.null`, { entregue_em: new Date(agoraDe(p.amb)).toISOString() });
      entregues++;
    }
    return { entregues };
  }
  if (f.acao === "trocar") {
    // Troca um código no Hub como o sistema faria, para ver a resposta do Hub por inteiro. O token não sai daqui.
    const c = f.cliente === "b" ? { id: seg.clienteB.id, segredo: (seg as Livre).segredoB, volta: `${p.amb.url}/functions/v1/prova/volta-b` } : { ...seg.cliente, volta: `${sistema}/auth/v1/callback` };
    const r = await p.pedir(`${p.amb.url}/auth/v1/oauth/token`, {
      method: "POST",
      headers: { apikey: p.amb.publica, authorization: `Basic ${btoa(`${c.id}:${c.segredo}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: f.codigo, redirect_uri: c.volta, code_verifier: f.verificador }).toString(),
    });
    // Saiu token, com ou sem token de identidade: o Hub deixou entrar. É isso que decide "sem acesso" e "retirada".
    const saiuToken = r.ok && Boolean(r.corpo?.access_token || r.corpo?.id_token);
    if (!saiuToken) return { saiuToken, status: r.status, resposta: r.ok ? "(200 sem token nenhum)" : r.texto };
    if (!r.corpo.id_token) return { saiuToken, status: r.status, resposta: "(saiu token, sem token de identidade)", naoConferi: "não veio token de identidade" };
    return { saiuToken, status: r.status, resposta: "(saiu token)", ...(await conferirTokenDeIdentidade(p, r.corpo.id_token, c.id, f.nonce)) };
  }
  throw new Error("comando desconhecido");
}

/**
 * A mesma conferência que um sistema faz no token de identidade: assinatura com a chave publicada, emissor e destino.
 * Devolve `identidade` (conferi, e isto é o que vi) ou `naoConferi` (faltou com que conferir): são coisas diferentes.
 */
async function conferirTokenDeIdentidade(p: Projeto, token: string, cliente: string, nonce: string): Promise<{ identidade: Livre } | { naoConferi: string }> {
  const cab = parte(token, 0);
  const dados = parte(token, 1);
  if (cab.alg !== "ES256") return { naoConferi: `o token veio assinado em ${cab.alg}, e a prova só sabe conferir ES256` };
  const publicadas = await p.pedir(`${p.amb.url}/auth/v1/.well-known/jwks.json`);
  if (!publicadas.ok || !Array.isArray(publicadas.corpo?.keys)) return { naoConferi: `as chaves do Hub não vieram (${publicadas.status}): ${publicadas.texto}` };
  const jwk = (publicadas.corpo.keys as (JsonWebKey & { kid?: string })[]).find((k) => k.kid === cab.kid);
  if (!jwk) return { naoConferi: "a chave que assinou o token não está entre as publicadas" };
  const k = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const [a, b, s] = token.split(".");
  const assinatura = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, k, deB64(s!), new TextEncoder().encode(`${a}.${b}`));
  return { identidade: { algoritmo: cab.alg, assinaturaConfere: assinatura, emissorCerto: dados.iss === `${p.amb.url}/auth/v1`, destinoCerto: [dados.aud].flat().includes(cliente), nonceCerto: dados.nonce === nonce, sub: dados.sub } };
}

// --------------------------------------------------------------------------------------------- no sistema

const agoraDe = (a: Ambiente) => (a.agora ?? Date.now)();

/** O que o servidor do sistema faz ao receber um aviso: pergunta ao Hub, com a própria chave, e manda o banco gravar. */
async function sincronizar(p: Projeto, hub: string, seg: Pacote, sub: string, origem: "aviso" | "entrada"): Promise<string> {
  const e = await p.pedir(`${hub}/rest/v1/rpc/estado_da_pessoa`, { method: "POST", headers: Projeto.cab(seg.publicaDoHub), body: JSON.stringify({ p_sistema: "a", p_chave: seg.chaveDoSistema, p_sub: sub }) });
  if (!e.ok || typeof e.corpo?.ativo !== "boolean") throw new Error(`o Hub não respondeu sobre a pessoa (${e.status}): ${e.texto}`);
  const r = e.corpo.conta_ref
    ? await p.rpc("gravar_estado_do_hub", { p_user: e.corpo.conta_ref, p_sub: sub, p_ativo: e.corpo.ativo, p_papel: e.corpo.papel ?? null, p_nivel: null, p_origem: origem, p_confirmada: e.corpo.estado_da_ligacao === "confirmada", p_versao: e.corpo.versao ?? null })
    : await p.rpc("limpar_hub_sub", { p_sub: sub });
  if (!r.ok) throw new Error(`o banco do sistema não gravou (${r.status}): ${r.texto}`);
  return String(r.corpo);
}

interface Volta {
  codigo: string | null;
  verificador: string;
  recusa: string;
  consentimento: "pedido" | "já dado";
  /** O erro que o próprio Hub pôs no endereço de volta, ou null se ele mandou um código. */
  erroDoHub: string | null;
}

class Roteiro {
  readonly etapas: Record<Etapa, () => Promise<void>>;
  constructor(
    private readonly p: Projeto,
    private readonly hub: string,
  ) {
    this.etapas = {
      preparar: () => this.preparar(), entrada: () => this.entrada(), ligacao: () => this.ligacao(), recusas: () => this.recusas(),
      correcao: () => this.correcao(), retirada: () => this.retirada(), sumiu: () => this.sumiu(), reserva: () => this.reserva(),
    };
  }
  anotar = (etapa: string, item: string, estado: Estado, visto: Livre) => this.p.mudar("POST", "prova_resultado", "", { etapa, item, estado, visto });
  private seg = async () => {
    const s = (await this.p.memoria("pacote")) as Pacote | null;
    if (!s) throw new Error("falta a etapa preparar");
    return s;
  };
  private pessoa = async (nick: string) => {
    const x = (await this.p.memoria(`pessoa_${nick}`)) as Pessoa | null;
    if (!x) throw new Error(`falta a etapa preparar (${nick})`);
    return x;
  };
  private time = async (f: Livre): Promise<Livre> => (await this.gestos([f]))[0];
  private gestos = async (f: Livre[]): Promise<Livre[]> => {
    const r = await this.p.pedir(`${this.hub}/functions/v1/prova/comando`, { method: "POST", headers: { "x-prova": (await this.seg()).segredoEntreEles, "content-type": "application/json" }, body: JSON.stringify(f) });
    if (!r.ok) throw new Error(`o Hub não fez "${f.map((g) => g.acao).join(", ")}" (${r.status}): ${r.texto}`);
    return r.corpo;
  };

  // -------------------------------------------------------------------------- o que o navegador faria

  private async pkce() {
    const verificador = sortear(48);
    return { verificador, desafio: b64url(await sha256(verificador)) };
  }
  /** Entra no Hub com a senha do Hub. É a única vez em que uma senha é digitada. */
  private async sessaoNoHub(x: Pessoa): Promise<string> {
    const r = await this.p.pedir(`${this.hub}/auth/v1/token?grant_type=password`, { method: "POST", headers: Projeto.cab((await this.seg()).publicaDoHub), body: JSON.stringify({ email: x.email, password: x.senha }) });
    if (!r.ok) throw new Error(`${x.nick} não entrou no Hub (${r.status}): ${r.texto}`);
    return r.corpo.access_token;
  }
  /** Do pedido de autorização até o Hub mandar de volta. É o que a página de consentimento faria. */
  private async consentir(pedido: URL, tokenDoHub: string, decisao: "approve" | "deny"): Promise<{ volta: string; consentimento: Volta["consentimento"] }> {
    const cab = Projeto.cab((await this.seg()).publicaDoHub, tokenDoHub);
    const tela = await this.p.destino(pedido.href);
    const id = tela.searchParams.get("authorization_id");
    if (!id) throw new Error(`o Hub não abriu a autorização: ${tela.searchParams.get("error_description") ?? "sem motivo"}`);
    const d = await this.p.pedir(`${this.hub}/auth/v1/oauth/authorizations/${id}`, { headers: cab });
    if (!d.ok) throw new Error(`o Hub não mostrou o pedido (${d.status}): ${d.texto}`);
    if (d.corpo.redirect_url) return { volta: d.corpo.redirect_url, consentimento: "já dado" };
    const c = await this.p.pedir(`${this.hub}/auth/v1/oauth/authorizations/${id}/consent`, { method: "POST", headers: cab, body: JSON.stringify({ action: decisao }) });
    if (!c.corpo?.redirect_url) throw new Error(`o Hub não aceitou a decisão (${c.status}): ${c.texto}`);
    return { volta: c.corpo.redirect_url, consentimento: "pedido" };
  }
  /** O login pelo Hub, do começo ao código do sistema. `ligar`: com a sessão antiga aberta, liga a conta. */
  private async pelaPorta(tokenDoHub: string, o: { ligar?: string; decisao?: "approve" | "deny" } = {}): Promise<Volta> {
    const { verificador, desafio } = await this.pkce();
    const q = new URLSearchParams({ provider: PROVEDOR, code_challenge: desafio, code_challenge_method: "s256", ...(o.ligar ? { skip_http_redirect: "true" } : {}) });
    const base = `${this.p.amb.url}/auth/v1`;
    let pedido: URL;
    if (o.ligar) {
      const r = await this.p.pedir(`${base}/user/identities/authorize?${q}`, { headers: Projeto.cab(this.p.amb.publica, o.ligar) });
      if (!r.corpo?.url) throw new Error(`o sistema não deixou ligar a conta (${r.status}): ${r.texto}. "Allow manual linking" está ligado no painel do sistema?`);
      pedido = new URL(r.corpo.url);
    } else pedido = await this.p.destino(`${base}/authorize?${q}`, Projeto.cab(this.p.amb.publica));
    const { volta, consentimento } = await this.consentir(pedido, tokenDoHub, o.decisao ?? "approve");
    const fim = (await this.p.destino(volta)).searchParams;
    return { codigo: fim.get("code"), verificador, consentimento, erroDoHub: new URL(volta).searchParams.get("error"), recusa: fim.get("code") ? "" : `${fim.get("error_code") ?? fim.get("error") ?? ""}: ${fim.get("error_description") ?? ""}` };
  }
  private token = (tipo: string, corpo: Livre) => this.p.pedir(`${this.p.amb.url}/auth/v1/token?grant_type=${tipo}`, { method: "POST", headers: Projeto.cab(this.p.amb.publica), body: JSON.stringify(corpo) });
  private async entrar(tokenDoHub: string, o: { ligar?: string } = {}): Promise<Volta & { r: Resp | null; acesso: string | null; renovacao: string | null }> {
    const v = await this.pelaPorta(tokenDoHub, o);
    const r = v.codigo ? await this.token("pkce", { auth_code: v.codigo, code_verifier: v.verificador }) : null;
    return { ...v, r, acesso: r?.ok ? r.corpo.access_token : null, renovacao: r?.ok ? r.corpo.refresh_token : null };
  }
  /** Só 200 com lista é resposta; outro status para a etapa como erro. */
  private async linhas(tabela: string, token: string): Promise<string[]> {
    const r = await this.p.ler(tabela, "select=texto", token);
    if (r.status !== 200 || !Array.isArray(r.corpo)) throw new Error(`a leitura de ${tabela} respondeu ${r.status}: ${r.texto}`);
    return (r.corpo as { texto: string }[]).map((l) => l.texto);
  }
  private le = async (token: string | null, x: Pessoa) => {
    if (!token) return false;
    const l = await this.linhas("registros", token);
    return l.length === 1 && l[0] === `registro de ${x.conta.id}`;
  };
  /**
   * Controle de quem devia ler e não leu: o mesmo token lê a tabela sem trava? Se lê, quem barrou foi a trava, e
   * "falhou" está provado. Se não lê, o defeito é outro, e o item é "erro".
   */
  private semTrava = async (token: string | null) => (token ? (await this.linhas("linha_de_base", token)).length : 0);
  /** A conferência que o servidor do sistema faz depois de cada entrada. */
  private conferir = async (x: Pessoa) => {
    const g = await sincronizar(this.p, this.hub, await this.seg(), x.hubId, "entrada");
    if (g !== "gravado") throw new Error(`o sistema não gravou a entrada de ${x.nick}: ${g}`);
  };
  /**
   * A mesma troca que o Auth do sistema faz com o Hub, para ler a resposta por inteiro: no sistema ela vira só
   * "não consegui trocar o código", que pode ter muitos motivos.
   */
  private async oQueOHubDiz(tokenDoHub: string): Promise<Livre> {
    const { verificador, desafio } = await this.pkce();
    const pedido = new URL(`${this.hub}/auth/v1/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: (await this.seg()).cliente.id, redirect_uri: `${this.p.amb.url}/auth/v1/callback`, scope: "openid email profile", state: sortear(8), code_challenge: desafio, code_challenge_method: "S256" })}`);
    const codigo = new URL((await this.consentir(pedido, tokenDoHub, "approve")).volta).searchParams.get("code");
    return codigo ? this.time({ acao: "trocar", cliente: "a", codigo, verificador }) : { saiuToken: false, status: 0, resposta: "o Hub não deu código" };
  }
  /** Renova a sessão guardada: o token vale 1 hora, e a prova pode demorar mais que isso. */
  private async sessaoRenovada(nome: string): Promise<{ acesso: string; renovacao: string }> {
    const s = await this.p.memoria(nome);
    if (!s?.renovacao) throw new Error(`falta a etapa anterior (${nome})`);
    const r = await this.token("refresh_token", { refresh_token: s.renovacao });
    if (!r.ok) throw new Error(`a sessão guardada não renovou (${r.status}): ${r.texto}`);
    const nova = { acesso: r.corpo.access_token, renovacao: r.corpo.refresh_token };
    await this.p.lembrar(nome, nova);
    return nova;
  }
  private identidades = async (conta: string): Promise<string[]> => {
    const r = await this.p.rpc("identidades_hub", { p_user: conta });
    if (!Array.isArray(r.corpo)) throw new Error(`não li as identidades (${r.status}): ${r.texto}`);
    return r.corpo;
  };

  // ------------------------------------------------------------------------------------------ as etapas

  /** Contas no sistema com um registro só delas; pessoas no Hub; ligação e acesso, como o time faria. */
  private async semear(quem: { nick: string; emailNoSistema: string; acesso?: boolean }[]): Promise<Record<string, Pessoa>> {
    const senhas = quem.map(() => sortear(18));
    const noHub = await this.gestos(quem.map((q, i) => ({ acao: "pessoa", nick: q.nick, senha: senhas[i] })));
    const saida: Record<string, Pessoa> = {};
    const gestos: Livre[] = [];
    for (const [i, q] of quem.entries()) {
      const x: Pessoa = { nick: q.nick, hubId: noHub[i].id, email: noHub[i].email, senha: senhas[i]!, conta: await this.contaNoSistema(q.emailNoSistema) };
      gestos.push({ acao: "ligar", pessoa: x.hubId, conta: x.conta.id });
      if (q.acesso !== false) gestos.push({ acao: "dar_acesso", pessoa: x.hubId });
      await this.p.lembrar(`pessoa_${q.nick}`, x);
      saida[q.nick] = x;
    }
    await this.gestos(gestos);
    return saida;
  }
  private async contaNoSistema(email: string): Promise<Pessoa["conta"]> {
    const senha = sortear(18);
    const id = await this.p.criarConta(email, senha);
    for (const [t, texto] of [["registros", `registro de ${id}`], ["linha_de_base", `base de ${id}`]] as const) await this.p.mudar("POST", t, "", { dono: id, texto });
    return { id, email, senha };
  }

  private async preparar(): Promise<void> {
    const limpou = await this.p.rpc("prova_recomecar");
    if (!limpou.ok) throw new Error(`não consegui recomeçar (${limpou.status}): ${limpou.texto}`);
    await this.p.lembrar("entrada", { provada: false });

    // a1: o Hub hospedado publica o que um sistema precisa para confiar nele
    const emissor = `${this.hub}/auth/v1`;
    const doc = (await this.p.pedir(`${emissor}/.well-known/openid-configuration`)).corpo ?? {};
    const chaves = ((await this.p.pedir(`${emissor}/.well-known/jwks.json`)).corpo?.keys ?? []) as { kty?: string; alg?: string }[];
    const enderecos = ["authorization_endpoint", "token_endpoint", "jwks_uri", "userinfo_endpoint"].every((k) => String(doc[k] ?? "").startsWith(`${emissor}/`));
    const assimetrica = chaves.some((k) => k.kty === "EC");
    await this.anotar("preparar", "a1.hub_publica_descoberta", doc.issuer === emissor && enderecos && assimetrica ? "passou" : "erro", { emissorIgual: doc.issuer === emissor, enderecosDoHub: enderecos, chaves: chaves.map((k) => k.alg ?? k.kty), dica: assimetrica ? undefined : "sem chave assimétrica o Hub não emite token de identidade" });

    if (!assimetrica) throw new Error("o Hub não publica chave assimétrica: trocar a chave de assinatura no painel do Hub antes de seguir");

    // a2: os segredos vão do Hub ao sistema cifrados
    const par = await crypto.subtle.generateKey(CURVA, true, ["deriveBits"]);
    const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", par.publicKey);
    await this.p.lembrar("par", { privada: await crypto.subtle.exportKey("jwk", par.privateKey), publica: { kty, crv, x, y } });
    const cifrado = await this.p.pedir(`${this.hub}/functions/v1/prova/pacote`);
    if (!cifrado.ok) throw new Error(`o Hub não entregou o pacote (${cifrado.status}): ${cifrado.texto}`);
    const seg = (await decifrar(cifrado.corpo, (await this.p.memoria("par")).privada)) as Pacote;
    await this.p.lembrar("pacote", seg);
    const aVista = Object.values({ ...seg, ...seg.cliente }).some((v) => typeof v === "string" && JSON.stringify(cifrado.corpo).includes(v));
    await this.anotar("preparar", "a2.segredos_cifrados", aVista ? "falhou" : "passou", { algumSegredoAVistaNoPacote: aVista });

    // a3: o sistema aceita o Hub como provedor, por OIDC: o Auth dele busca a descoberta agora
    await this.p.admin(`/custom-providers/${PROVEDOR}`, undefined, "DELETE");
    const prov = await this.p.admin("/custom-providers", { provider_type: "oidc", identifier: PROVEDOR, name: "Hub", client_id: seg.cliente.id, client_secret: seg.cliente.segredo, issuer: emissor, scopes: ["openid", "email", "profile"] });
    await this.anotar("preparar", "a3.sistema_aceita_o_hub", prov.ok ? "passou" : "erro", { status: prov.status, resposta: prov.ok ? "aceito" : prov.texto });
    if (!prov.ok) throw new Error("sem o provedor, nada adiante responde");

    // a4: o gancho do Hub está ligado? Sem ele, "sem acesso" e "retirada" falhariam por esquecimento no painel.
    const [, g] = await this.gestos([{ acao: "recomecar" }, { acao: "gancho_ligado" }]);
    await this.anotar("preparar", "a4.gancho_do_hub_ligado", g.ligado ? "passou" : "erro", { status: g.status, resposta: g.resposta });
    if (!g.ligado) throw new Error(g.entrou ? "o gancho do token do Hub não está ligado no painel" : `não deu para saber se o gancho do Hub está ligado (${g.status}): ${g.resposta}`);

    // As pessoas. O e-mail da conta no sistema decide o caminho: igual ao do Hub, o Auth liga sozinho.
    const { ana_prova: ana, beto_real: beto } = (await this.semear([
      { nick: "ana_prova", emailNoSistema: `ana_prova@${INTERNO}` }, // e-mail igual
      { nick: "beto_real", emailNoSistema: `beto_prova@${INTERNO}` }, // e-mail diferente: precisa ligar
      { nick: "beto_prova", emailNoSistema: "outro_prova@exemplo.test" }, // a pessoa errada: o e-mail dela é o da conta do Beto
      { nick: "yuri_prova", emailNoSistema: `yuri_prova@${INTERNO}`, acesso: false }, // cadastrado, sem acesso
      // Engano do time: a Zoe foi ligada à conta de outra pessoa, que por acaso tem o e-mail dela.
      { nick: "zoe_prova", emailNoSistema: `zoe_prova@${INTERNO}` },
    ])) as { ana_prova: Pessoa; beto_real: Pessoa };
    await this.p.lembrar("conta_certa_da_zoe", await this.contaNoSistema("zoe_antiga@exemplo.test"));
    const [, , a] = await this.gestos([{ acao: "ligar", pessoa: ana.hubId, sistema: "b", conta: "conta-b-da-ana" }, { acao: "dar_acesso", pessoa: ana.hubId, sistema: "b" }, { acao: "entregar" }]);
    const esperado = (await this.p.rpc("hub_sub_esperado", { p_user: beto.conta.id })).corpo;
    if (esperado !== beto.hubId) throw new Error(`os ${a.entregues} avisos do Hub não chegaram ao banco do sistema`);
  }

  private async entrada(): Promise<void> {
    const ana = await this.pessoa("ana_prova");
    const noHub = await this.sessaoNoHub(ana);

    // b1: o login inteiro, com o consentimento pedido na primeira vez
    const um = await this.entrar(noHub);
    if (!um.acesso) {
      await this.anotar("entrada", "b1.entra_pelo_hub", "erro", { recusa: um.recusa, status: um.r?.status, resposta: um.r?.texto });
      throw new Error("sem a entrada da pessoa certa, nenhuma recusa provaria nada");
    }
    const marca = parte(um.acesso, 1).hub_sub;
    if (marca === undefined) {
      await this.anotar("entrada", "b1.entra_pelo_hub", "erro", { motivo: "saiu token sem a marca: o gancho do token não está ligado no painel do sistema" });
      throw new Error("o gancho do token do sistema não está ligado");
    }
    await this.conferir(ana);
    const leu = await this.le(um.acesso, ana);
    const base = await this.semTrava(um.acesso);
    await this.anotar("entrada", "b1.entra_pelo_hub", marca !== ana.hubId || (!leu && base === 1) ? "falhou" : leu && um.consentimento === "pedido" ? "passou" : "erro", { marcaCerta: marca === ana.hubId, leuOProprioRegistro: leu, tabelaSemTrava: base, consentimento: um.consentimento });

    await this.p.lembrar("entrada", { provada: marca === ana.hubId && leu });

    // b2: de novo, com a mesma sessão do Hub: sem senha e sem nova pergunta
    const dois = await this.entrar(noHub);
    const leuDeNovo = await this.le(dois.acesso, ana);
    const baseDeNovo = await this.semTrava(dois.acesso);
    // Pedir o consentimento de novo já é a falha, saia token ou não: o Hub respondeu 200 e perguntou outra vez.
    const falhouDeNovo = dois.consentimento === "pedido" || (dois.acesso !== null && !leuDeNovo && baseDeNovo === 1);
    await this.anotar("entrada", "b2.segunda_vez_sem_senha", falhouDeNovo ? "falhou" : leuDeNovo ? "passou" : "erro", { senhasDigitadas: 1, consentimento: dois.consentimento, leuOProprioRegistro: leuDeNovo, tabelaSemTrava: baseDeNovo, recusa: dois.recusa, status: dois.r?.status, resposta: dois.acesso ? "(saiu token)" : dois.r?.texto });
    await this.p.lembrar("sessao_ana", { acesso: dois.acesso, renovacao: dois.renovacao });

    // b3: outro sistema, a mesma sessão do Hub. Aqui o token de identidade é aberto e conferido
    const { verificador, desafio } = await this.pkce();
    const nonce = sortear(12);
    const pedido = new URL(`${this.hub}/auth/v1/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: (await this.seg()).clienteB.id, redirect_uri: `${this.hub}/functions/v1/prova/volta-b`, scope: "openid email profile", state: sortear(8), nonce, code_challenge: desafio, code_challenge_method: "S256" })}`);
    const volta = new URL((await this.consentir(pedido, noHub, "approve")).volta);
    const t = await this.time({ acao: "trocar", cliente: "b", codigo: volta.searchParams.get("code"), verificador, nonce });
    const i = t.identidade; // só existe se a assinatura pôde ser conferida; senão, t.naoConferi diz por quê
    const certo = i && i.assinaturaConfere && i.emissorCerto && i.destinoCerto && i.nonceCerto && i.sub === ana.hubId;
    await this.anotar("entrada", "b3.outro_sistema_e_token_de_identidade", !i ? "erro" : certo ? "passou" : "falhou", { ...t, ...(i ? { identidade: { ...i, sub: i.sub === ana.hubId ? "(a pessoa certa)" : "(outra pessoa)" } } : {}) });
  }

  /** "falhou" fica para sempre no resumo. Sem a entrada da pessoa certa provada, o defeito pode ser da montagem. */
  private async soDepoisDaEntrada(): Promise<void> {
    if (!(await this.p.memoria("entrada"))?.provada) throw new Error("a entrada da pessoa certa ainda não foi provada: consertar a montagem e recomeçar pela etapa preparar");
  }

  private async ligacao(): Promise<void> {
    await this.soDepoisDaEntrada();
    const beto = await this.pessoa("beto_real");
    if ((await this.identidades(beto.conta.id)).length > 0) throw new Error("a conta do Beto já está ligada, de uma vez anterior: recomeçar pela etapa preparar");
    const noHub = await this.sessaoNoHub(beto);
    const antigo = await this.token("password", { email: beto.conta.email, password: beto.conta.senha });
    if (!antigo.ok) throw new Error(`a sessão da primeira ligação não abriu (${antigo.status}): ${antigo.texto}`);
    const tk = antigo.corpo.access_token as string;

    // c1: dizer não na tela de consentimento. Só mede se a pergunta foi feita.
    const nao = await this.pelaPorta(noHub, { ligar: tk, decisao: "deny" });
    const ids = await this.identidades(beto.conta.id);
    const perguntou = nao.consentimento === "pedido";
    const negou = nao.erroDoHub === "access_denied" && nao.recusa.includes("access_denied");
    await this.anotar("ligacao", "c1.negar_consentimento", !perguntou ? "erro" : nao.codigo || ids.length > 0 ? "falhou" : negou ? "passou" : "erro", { consentimento: nao.consentimento, respostaDoHub: nao.erroDoHub, recusa: nao.recusa, identidadesNaConta: ids.length });
    if (!perguntou) throw new Error("o Hub já tinha o consentimento do Beto, e o \"não\" nem foi perguntado: recomeçar pela etapa preparar");

    // c2: a primeira ligação, de quem tem conta com outro e-mail
    const antes = { registros: (await this.linhas("registros", tk)).length, tabelaSemTrava: (await this.linhas("linha_de_base", tk)).length };
    const lig = await this.entrar(noHub, { ligar: tk });
    if (lig.acesso) await this.conferir(beto);
    const leu = await this.le(lig.acesso, beto);
    const base = await this.semTrava(lig.acesso);
    await this.anotar("ligacao", "c2.primeira_ligacao", antes.registros > 0 || (lig.acesso && !leu && base === 1) ? "falhou" : leu && antes.tabelaSemTrava === 1 ? "passou" : "erro", { antesDeLigar: antes, leuDepoisDeLigar: leu, tabelaSemTravaDepois: base, recusa: lig.recusa || lig.r?.texto.slice(0, lig.acesso ? 0 : 200) });
    await this.p.lembrar("sessao_beto", { acesso: lig.acesso, renovacao: lig.renovacao });
  }

  private async recusas(): Promise<void> {
    // d1: a pessoa errada tem conta e acesso, mas o e-mail dela no Hub é o da conta do Beto
    const beto = await this.pessoa("beto_real");
    const errada = await this.pessoa("beto_prova");
    await this.soDepoisDaEntrada();
    const antes = await this.identidades(beto.conta.id);
    if (antes.length !== 1 || antes[0] !== beto.hubId) throw new Error("a conta do Beto ainda não está ligada: consertar a montagem e recomeçar pela etapa preparar");
    const e = await this.entrar(await this.sessaoNoHub(errada));
    const ids = await this.identidades(beto.conta.id);
    const gatilho = await this.p.rpc("prova_gatilho_recusa", { p_conta: beto.conta.id, p_sub: errada.hubId });
    const provado = e.recusa.includes(MSG.identidade) && gatilho.corpo === "recusou";
    await this.anotar("recusas", "d1.pessoa_errada", e.acesso || ids.length !== 1 || ids[0] !== beto.hubId ? "falhou" : !e.codigo && provado ? "passou" : "erro", { recusaDoAuth: e.recusa, oGatilhoRecusa: gatilho.corpo ?? gatilho.texto, soAIdentidadeCertaNaConta: ids.length === 1 && ids[0] === beto.hubId });

    // d2: cadastrado no Hub, sem acesso ao sistema. Pelo caminho inteiro não entra; e o Hub diz o motivo.
    // Código de entrada no sistema já é falha: o Auth só o cria depois de o Hub ter entregue o token da pessoa.
    const yuri = await this.pessoa("yuri_prova");
    const noHub = await this.sessaoNoHub(yuri);
    const y = await this.entrar(noHub);
    const t = await this.oQueOHubDiz(noHub);
    const nada = (await this.identidades(yuri.conta.id)).length === 0;
    await this.anotar("recusas", "d2.sem_acesso", y.codigo || t.saiuToken || !nada ? "falhou" : hubNegou(t) ? "passou" : "erro", { noSistema: y.recusa || "(o sistema deu código de entrada)", statusDoHub: t.status, respostaDoHub: t.resposta, nadaLigadoNaConta: nada });
  }

  /** O time ligou a pessoa à conta errada, ela entrou, e o time corrige. Não é repasse: a conta certa já era dela. */
  private async correcao(): Promise<void> {
    await this.soDepoisDaEntrada();
    const zoe = await this.pessoa("zoe_prova");
    const certa = (await this.p.memoria("conta_certa_da_zoe")) as Pessoa["conta"];
    const noHub = await this.sessaoNoHub(zoe);
    const antes = await this.entrar(noHub);
    if (antes.acesso) await this.conferir(zoe);
    const lia = await this.le(antes.acesso, zoe); // controle: o engano valia
    if (!lia) {
      await this.anotar("correcao", "e1.correcao_de_ligacao_errada", "erro", { motivo: "o controle falhou: a ligação errada nem chegou a valer", recusa: antes.recusa });
      throw new Error("sem o engano valendo, não há o que corrigir");
    }
    await this.gestos([{ acao: "ligar", pessoa: zoe.hubId, conta: certa.id }, { acao: "entregar" }]);
    const depois = { lidosNaContaErrada: (await this.linhas("registros", antes.acesso!)).length, tabelaSemTrava: (await this.linhas("linha_de_base", antes.acesso!)).length, identidadesNaErrada: (await this.identidades(zoe.conta.id)).length };
    const corrigida: Pessoa = { ...zoe, conta: certa };
    const antigo = await this.token("password", { email: certa.email, password: certa.senha });
    const lig = antigo.ok ? await this.entrar(noHub, { ligar: antigo.corpo.access_token }) : null;
    if (lig?.acesso) await this.conferir(corrigida);
    const leCerta = await this.le(lig?.acesso ?? null, corrigida);
    const baseCerta = await this.semTrava(lig?.acesso ?? null);
    const saiu = depois.lidosNaContaErrada === 0 && depois.identidadesNaErrada === 0;
    await this.anotar("correcao", "e1.correcao_de_ligacao_errada", !saiu || (lig?.acesso && !leCerta && baseCerta === 1) ? "falhou" : leCerta && depois.tabelaSemTrava === 1 ? "passou" : "erro", { oEnganoValia: lia, depoisDaCorrecao: depois, ligouELeuAContaCerta: leCerta, tabelaSemTravaNaCerta: baseCerta, recusa: lig?.recusa ?? antigo.texto.slice(0, antigo.ok ? 0 : 200) });
  }

  /** O que o sistema guardou da conta. Nunca para a etapa: o que não deu para ler vai escrito, e não vale como prova. */
  private async oQueOBancoMostra(conta: string): Promise<{ contaInativa: boolean | string; sessoesNoRegistro: number | string }> {
    const ler = (tabela: string, coluna: string) =>
      this.p.ler(tabela, `select=${coluna}&user_id=eq.${conta}`).then((r) => (r.status === 200 && Array.isArray(r.corpo) ? (r.corpo as Livre[]) : `não li (${r.status}): ${r.texto}`), (e) => `não li: ${erroDe(e)}`);
    const estado = await ler("hub_estado", "ativo");
    const sessoes = await ler("hub_sessao", "metodo");
    return {
      contaInativa: typeof estado === "string" ? estado : estado.length === 1 ? estado[0].ativo === false : `esperava 1 linha e vieram ${estado.length}`,
      sessoesNoRegistro: typeof sessoes === "string" ? sessoes : sessoes.length,
    };
  }

  private async retirada(): Promise<void> {
    const ana = await this.pessoa("ana_prova");
    const s = await this.sessaoRenovada("sessao_ana");
    await this.conferir(ana);
    const lia = await this.le(s.acesso, ana); // controle
    if (!lia) throw new Error("o controle falhou: antes da retirada a pessoa já não lia");
    const noHub = await this.sessaoNoHub(ana);
    const t0 = agoraDe(this.p.amb);
    const [, { entregues }] = await this.gestos([{ acao: "tirar_acesso", pessoa: ana.hubId }, { acao: "entregar" }]);
    const segundos = Math.round((agoraDe(this.p.amb) - t0) / 100) / 10;
    const le = (await this.linhas("registros", s.acesso)).length;
    const semTrava = (await this.linhas("linha_de_base", s.acesso)).length;
    const renova = await this.token("refresh_token", { refresh_token: s.renovacao });
    // A retirada apaga a sessão no Auth, e o token de renovação vai junto: o Auth responde 400 sem chamar o gancho.
    // Esse 400 sozinho não diz por que a sessão sumiu; quem diz é o banco do sistema. Se o banco não conseguiu
    // apagar a sessão, ela ainda existe, e quem recusa é o gancho, com a mensagem dele.
    const banco = await this.oQueOBancoMostra(ana.conta.id);
    const recusa = ganchoRecusou(renova, MSG.encerrada)
      ? "o gancho recusou (a sessão ainda existe no Auth)"
      : sessaoSumiu(renova) && banco.contaInativa === true && banco.sessoesNoRegistro === 0
        ? "a sessão foi apagada (o Auth não a tem mais, e o banco mostra a retirada)"
        : null;
    await this.anotar("retirada", "f1.retirada_chega", le > 0 || renova.ok ? "falhou" : entregues >= 1 && semTrava === 1 && recusa ? "passou" : "erro", { avisosEntregues: entregues, segundos, registrosLidos: le, tabelaSemTrava: semTrava, renovacao: renova.status, respostaDaRenovacao: renova.ok ? "(renovou)" : renova.texto, recusaProvada: recusa ?? "nenhuma", oBancoMostra: banco });
    // f2: e não entra de novo, porque o gancho do Hub nega, com o motivo dele. É só isso que decide o item.
    // O consentimento devia ter sido revogado junto; se não foi, a entrada segue barrada, mas o time precisa saber.
    const de_novo = await this.entrar(noHub);
    const t = await this.oQueOHubDiz(noHub);
    const pediuDeNovo = de_novo.consentimento === "pedido";
    const revogacao = await this.time({ acao: "revogacao_funciona", pessoa: ana.hubId }).then((r) => r.consegue, (e) => `não respondeu: ${erroDe(e)}`);
    await this.anotar("retirada", "f2.nao_entra_de_novo", de_novo.codigo || t.saiuToken ? "falhou" : hubNegou(t) ? "passou" : "erro", {
      ...(pediuDeNovo && revogacao === true ? {} : { ATENCAO: "a revogação do consentimento na retirada não ficou provada: ver consentimentoPedidoDeNovo e oBancoDoHubConsegueRevogar. Não muda o resultado deste item" }),
      consentimentoPedidoDeNovo: pediuDeNovo, oBancoDoHubConsegueRevogar: revogacao, noSistema: de_novo.recusa || "(o sistema deu código de entrada)", statusDoHub: t.status, respostaDoHub: t.resposta,
    });
    // Controle das etapas seguintes: a pergunta que vai servir para notar o sumiço do Hub tem resposta agora.
    if (!(await this.hubResponde())) throw new Error("o Hub está no ar e a pergunta de vida dele não respondeu: o sumiço não poderia ser medido");
    await this.p.lembrar("hub_respondia", { em: agoraDe(this.p.amb) });
  }

  // As duas últimas etapas rodam DEPOIS de o projeto do Hub ser apagado. Não há como repeti-las com o Hub de volta.

  /** O que veio na última pergunta de vida ao Hub. Vai para o resultado: "não respondeu" pode ter muitas caras. */
  private ultimaDoHub = "";
  private async hubResponde(): Promise<boolean> {
    const seg = await this.seg(); // fora do try: um tropeço do próprio sistema não pode contar como sumiço do Hub
    try {
      const r = await this.p.pedir(`${this.hub}/rest/v1/rpc/ping_sistema`, { method: "POST", headers: Projeto.cab(seg.publicaDoHub), body: JSON.stringify({ p_sistema: "a", p_chave: seg.chaveDoSistema }), signal: AbortSignal.timeout(5000) });
      this.ultimaDoHub = `${r.status}: ${r.texto.slice(0, 120)}`;
      return r.ok && r.corpo === true;
    } catch (e) {
      this.ultimaDoHub = `sem resposta: ${erroDe(e)}`;
      return false;
    }
  }
  private async sumiu(): Promise<void> {
    // A regra do sistema: três falhas seguidas, num intervalo de pelo menos 90 segundos
    if (!(await this.p.memoria("hub_respondia"))) throw new Error("falta a etapa retirada: sem ela não se sabe se o Hub respondia antes");
    const t0 = agoraDe(this.p.amb);
    for (let i = 0; i < 4; i++) {
      if (i > 0) await (this.p.amb.dormir ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms))))(31_000);
      if (await this.hubResponde()) throw new Error("o Hub ainda responde: confirmar que o projeto dele foi apagado e repetir");
    }
    await this.p.mudar("PATCH", "hub_reserva", "id=eq.true", { ligado: false, expira_em: null }); // se a etapa for repetida
    const beto = await this.pessoa("beto_real");
    const s = await this.sessaoRenovada("sessao_beto");
    // Sem conferência recente, quem estava dentro para de ler: é a reserva que o mantém. O relógio é adiantado.
    await this.p.mudar("PATCH", "hub_estado", `user_id=eq.${beto.conta.id}`, { conferido_em: new Date(agoraDe(this.p.amb) - 600_000).toISOString() });
    const semReserva = (await this.linhas("registros", s.acesso)).length;
    const agora = agoraDe(this.p.amb);
    await this.p.mudar("PATCH", "hub_reserva", "id=eq.true", { ligado: true, motivo: "automatica", desde: new Date(agora).toISOString(), expira_em: new Date(agora + 12 * 3600_000).toISOString() });
    const comReserva = await this.le(s.acesso, beto);
    // "falhou" só com a reserva comprovadamente ligada e o mesmo token lendo a tabela sem trava
    const ligada = (await this.p.rpc("reserva_ligada")).corpo === true;
    const base = await this.semTrava(s.acesso);
    await this.anotar("sumiu", "g1.reserva_mantem_quem_esta_dentro", semReserva > 0 ? "erro" : comReserva ? "passou" : ligada && base === 1 ? "falhou" : "erro", { segundosSemResposta: Math.round((agora - t0) / 1000), ultimaRespostaDoHub: this.ultimaDoHub, lidosSemAReserva: semReserva, reservaLigada: ligada, leuComAReserva: comReserva, tabelaSemTrava: base, relogioAdiantado: "a idade da última conferência" });
  }
  private async reserva(): Promise<void> {
    if (await this.hubResponde()) throw new Error("o Hub responde: esta etapa só vale sem ele");
    const ligada = await this.p.rpc("reserva_ligada");
    if (!ligada.ok) throw new Error(`não li se a reserva está ligada (${ligada.status}): ${ligada.texto}`);
    if (ligada.corpo !== true) throw new Error("a reserva não está ligada: rodar a etapa sumiu antes");
    const beto = await this.pessoa("beto_real");
    const ana = await this.pessoa("ana_prova");
    const b = await this.token("password", { email: beto.conta.email, password: beto.conta.senha });
    const acesso = b.ok ? (b.corpo.access_token as string) : null;
    const leu = await this.le(acesso, beto);
    const base = await this.semTrava(acesso);
    // "falhou": o gancho recusou, com a mensagem dele, ou saiu token e a trava não deixou ler. Um 429 não é recusa.
    const barrado = ganchoRecusou(b, MSG.peloHub, MSG.retiradaLocal) || (b.ok && !leu && base === 1);
    await this.anotar("reserva", "g2.ativa_entra_pela_reserva", leu ? "passou" : barrado ? "falhou" : "erro", { status: b.status, leu, tabelaSemTrava: base, resposta: b.ok ? "(saiu token)" : b.texto });
    // g3: a mensagem do gancho é a mesma para qualquer recusa. O motivo se prova pelo estado guardado no sistema.
    const estado = await this.p.ler("hub_estado", `select=ativo&user_id=eq.${ana.conta.id}`);
    if (!estado.ok || estado.corpo?.length !== 1) throw new Error(`não li o estado de quem perdeu o acesso (${estado.status}): ${estado.texto}`);
    const retirada = estado.corpo[0].ativo === false;
    const a = await this.token("password", { email: ana.conta.email, password: ana.conta.senha });
    await this.anotar("reserva", "g3.retirada_nao_entra", a.ok ? "falhou" : retirada && ganchoRecusou(a, MSG.peloHub) ? "passou" : "erro", { status: a.status, oSistemaSabeDaRetirada: retirada, resposta: a.ok ? "(saiu token)" : a.texto });
  }
}

/** As chaves que o Supabase entrega à função. Nomes novos primeiro, antigos depois. */
export function lerAmbiente(get: (nome: string) => string | undefined): Ambiente {
  const nova = (nome: string) => {
    try {
      const v = JSON.parse(get(nome) ?? "{}") as Record<string, string>;
      return v.default ?? Object.values(v)[0];
    } catch {
      return undefined;
    }
  };
  const url = get("SUPABASE_URL");
  const publica = nova("SUPABASE_PUBLISHABLE_KEYS") ?? get("SUPABASE_ANON_KEY");
  const secreta = nova("SUPABASE_SECRET_KEYS") ?? get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !publica || !secreta) throw new Error("a função não recebeu o endereço ou as chaves do projeto");
  return { url, publica, secreta };
}

const deno = (globalThis as { Deno?: { env: { get(n: string): string | undefined }; serve(h: (r: Request) => Promise<Response>): void } }).Deno;
if (deno) deno.serve((req) => tratar(req, lerAmbiente((n) => deno.env.get(n))));
