// Ensaio da vigilância: dois projetos Supabase hospedados e descartáveis (o Hub e um sistema), com os vigias trabalhando
// sozinhos pela tarefa agendada. Só dado inventado. A MESMA função, chamada "ensaio", vai nos dois; o papel de cada um está
// no banco dele (prova_controle).
//
//   nos dois     /vigia            quem bate é a tarefa agendada: roda o vigia de verdade (src/vigia), sem mudança
//                /publica          a chave pública de onde saem, dos dois lados, os mesmos segredos
//   no sistema   /rodar            o roteiro (só o próprio banco dispara)
//                /avisos           o destino de teste dos avisos ao time
//                /api/hub/aviso    o que o servidor do sistema faria ao receber um aviso ou uma senha do Hub
//                /api/hub/senha
//   no Hub       /comando          o que o time faria nas telas do Hub
//
// Segredos: cada projeto sorteia um par de chaves e guarda a privada no banco dele. Da própria privada com a pública do
// outro, os dois chegam ao mesmo valor (ECDH). Nenhum segredo viaja, e ninguém precisa ver nenhum.
//
// Cada etapa primeiro MEDE o que a anterior começou e só depois COMEÇA a seguinte. As esperas acontecem entre uma etapa e
// outra, no banco: a função nunca fica parada esperando minutos.
// NUNCA publicar num projeto de verdade: /comando cria e apaga pessoas.
import { ehEmbaralhado, ehUuid } from "../../../src/lib/formatos.ts";
import { Auth, Dados, type Resposta } from "../../../src/lib/supabase.ts";
import { configurarHub, configurarSistema } from "../../../src/vigia/configurar.ts";
import { criarVigiaDoHub } from "../../../src/vigia/hub.ts";
import { atenderPedido } from "../../../src/vigia/pedido.ts";
import { causaDaRecusa, criarVigiaDoSistema } from "../../../src/vigia/sistema.ts";

export interface Ambiente {
  url: string;
  publica: string;
  secreta: string;
  /** Só para o ensaio em memória. */
  dormir?: (ms: number) => Promise<void>;
  /** Só para o ensaio em memória: mede e não começa a parte seguinte. */
  soMedir?: boolean;
}
export type Estado = "passou" | "falhou" | "erro";
export const ETAPAS = ["preparar", "pessoas", "retirada", "reserva", "volta", "vigia_sistema", "vigia_hub", "protecao", "limites", "fim"] as const;
export type Etapa = (typeof ETAPAS)[number];
/** Quantos segundos esperar depois do começo de cada uma antes de medir. O roteiro diz os mesmos números. */
export const ESPERA_S: Record<Etapa, number> = { preparar: 0, pessoas: 180, retirada: 330, reserva: 210, volta: 120, vigia_sistema: 210, vigia_hub: 210, protecao: 60, limites: 0, fim: 0 };
/** O prazo do aviso ao time e o da retirada. */
const AVISO_S = 180;
const RETIRADA_S = 300;
/** Um endereço que não existe: é a queda do Hub vista do sistema (ninguém responde). */
export const HUB_FORA = "https://hub-fora-do-ar.invalid";

// deno-lint-ignore no-explicit-any
type Livre = any;
type Achado = [estado: Estado, visto: Record<string, unknown>];
interface Pessoa {
  sub: string;
  email: string;
  senha: string;
  conta?: string;
}
interface Marco {
  o_que: string;
  detalhe: Livre;
  em: string;
}
interface Aviso {
  quem: string;
  texto: string;
  itens: { chave: string; tipo: string | null }[];
  em: string;
}
interface Controle {
  papel: "hub" | "sistema";
  eu: string;
  outro: string;
  chave: string;
  vigia_segredo: string;
}

const INTERNO = "contas.interno.test";
const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256 = async (t: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
const sortear = () => `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, "");
const motivoDe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const texto = (corpo: unknown) => (typeof corpo === "string" ? corpo : JSON.stringify(corpo)).slice(0, 300);
const codigo = (r: Resposta<Livre>): string => String(r.corpo?.error_code ?? r.corpo?.code ?? "");
const declaracoes = (jwt: string): Livre => JSON.parse(atob(jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
/** De um horário do banco a outro, em segundos. */
const entre = (de: string, ate: string) => Math.round((Date.parse(ate) - Date.parse(de)) / 100) / 10;
/** O que o Auth disse, sem token nenhum. */
const oQueDisse = (r: Resposta<Livre>) => (r.ok ? "(saiu token)" : `${r.status} ${texto(r.corpo)}`);
const CURVA = { name: "ECDH", namedCurve: "P-256" } as const;

function exigir<T>(r: Resposta<T>, o_que: string): T {
  if (!r.ok) throw new Error(`${o_que} (${r.status}): ${texto(r.corpo)}`);
  return r.corpo;
}

// ------------------------------------------------------------------------------------------- o que os dois têm

class Projeto {
  readonly banco: Dados;
  readonly admin: Auth;
  readonly publico: Auth;
  constructor(
    readonly amb: Ambiente,
    readonly c: Controle,
  ) {
    this.banco = new Dados(amb.url, amb.secreta);
    this.admin = new Auth(amb.url, amb.secreta);
    this.publico = new Auth(amb.url, amb.publica);
  }
  rpc = async <T = Livre>(nome: string, args: Record<string, unknown> = {}): Promise<T> => exigir(await this.banco.rpc<T>(nome, args), `o banco não fez ${nome}`);
  lembrar = async (nome: string, valor: unknown) => void exigir(await this.banco.gravar("prova_memoria", { nome, valor }, "nome"), `não guardei ${nome}`);
  esquecer = async (nome: string) => void exigir(await this.banco.apagar("prova_memoria", `nome=eq.${nome}`), `não apaguei ${nome}`);
  async memoria<T = Livre>(nome: string): Promise<T | null> {
    const l = exigir(await this.banco.ler<{ valor: T }>("prova_memoria", `select=valor&nome=eq.${nome}`), `não li ${nome}`);
    return l[0]?.valor ?? null;
  }
  async par(): Promise<{ privada: JsonWebKey; publica: JsonWebKey }> {
    const ja = await this.memoria("par");
    if (ja) return ja;
    const par = await crypto.subtle.generateKey(CURVA, true, ["deriveBits"]);
    const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", par.publicKey);
    return this.rpc("prova_guardar_se_falta", { p_nome: "par", p_valor: { privada: await crypto.subtle.exportKey("jwk", par.privateKey), publica: { kty, crv, x, y } } });
  }
  /** Os três segredos entre os projetos, iguais dos dois lados, e a chave pública (de API) do outro. */
  async segredos(): Promise<{ doSistema: string; doHub: string; comando: string; anonDoOutro: string }> {
    let outro = await this.memoria("outro");
    if (!outro) {
      const r = await fetch(`${this.c.outro}/functions/v1/ensaio/publica`, { signal: AbortSignal.timeout(8000) });
      const corpo = (await r.json().catch(() => null)) as Livre;
      if (!r.ok || !corpo?.publica || !corpo?.anon) throw new Error(`o outro projeto não mostrou a chave pública dele (${r.status}): a função "ensaio" está publicada lá, com verify_jwt desligado?`);
      outro = await this.rpc("prova_guardar_se_falta", { p_nome: "outro", p_valor: { publica: corpo.publica, anon: corpo.anon } });
    }
    const privada = await crypto.subtle.importKey("jwk", (await this.par()).privada, CURVA, false, ["deriveBits"]);
    const publica = await crypto.subtle.importKey("jwk", outro.publica, CURVA, false, []);
    const comum = hex(await crypto.subtle.deriveBits({ name: "ECDH", public: publica }, privada, 256));
    return { doSistema: await sha256(`${comum}:sistema`), doHub: await sha256(`${comum}:hub`), comando: await sha256(`${comum}:comando`), anonDoOutro: outro.anon };
  }
  /** Os nomes que a função de verdade lê do ambiente, aqui lidos do banco. */
  async ambienteDoVigia(): Promise<(n: string) => string | undefined> {
    const s = await this.segredos();
    const comuns = { SUPABASE_URL: this.amb.url, SUPABASE_SERVICE_ROLE_KEY: this.amb.secreta, AVISO_TIPO: "json" };
    const v: Record<string, string> =
      this.c.papel === "hub"
        ? { ...comuns, AVISO_URL: `${this.c.outro}/functions/v1/ensaio/avisos`, HUB_SISTEMAS: JSON.stringify({ a: { web: `${this.c.outro}/functions/v1/ensaio`, segredo: s.doHub } }) }
        : { ...comuns, AVISO_URL: `${this.c.eu}/functions/v1/ensaio/avisos`, HUB_API: (await this.memoria("corte")) === true ? HUB_FORA : this.c.outro, HUB_ANON: s.anonDoOutro, HUB_SISTEMA: "a", HUB_CHAVE: s.doSistema };
    return (n) => v[n];
  }
  vigiaDoSistema = async () => criarVigiaDoSistema(configurarSistema(await this.ambienteDoVigia()));
}

// ------------------------------------------------------------------------------------------------------ a porta

export async function tratar(req: Request, amb: Ambiente): Promise<Response> {
  const rota = new URL(req.url).pathname.replace(/^.*?\/ensaio(?=\/|$)/, "");
  try {
    const l = exigir(await new Dados(amb.url, amb.secreta).ler<Controle>("prova_controle", "select=papel,eu,outro,chave,vigia_segredo"), "não li a configuração do ensaio");
    if (!l[0]) return json(503, { erro: "este projeto não está preparado" });
    const p = new Projeto(amb, l[0]);
    const { c } = p;
    if (rota === "/publica") return json(200, { publica: (await p.par()).publica, anon: amb.publica });
    if (rota === "/vigia") {
      return atenderPedido(req, c.vigia_segredo, async () => {
        const ler = await p.ambienteDoVigia();
        return c.papel === "hub" ? criarVigiaDoHub(configurarHub(ler)).vigiar() : criarVigiaDoSistema(configurarSistema(ler)).vigiar();
      });
    }
    if (req.method !== "POST") return json(404, { erro: "não existe" });
    if (c.papel === "hub") return rota === "/comando" ? await comandar(p, req) : json(404, { erro: "não existe" });
    if (rota === "/avisos") return await receberAviso(p, req);
    if (rota === "/api/hub/aviso" || rota === "/api/hub/senha") return await doHub(p, req, rota === "/api/hub/senha");
    if (rota === "/rodar") {
      if (req.headers.get("x-ensaio") !== c.chave) return json(401, { erro: "só o banco do projeto dispara o ensaio" });
      const { etapa, seguir } = (await req.json()) as { etapa: Etapa | "olhar"; seguir?: boolean };
      const r = new Roteiro(p);
      if (etapa === "olhar") await r.olhar();
      else if (ETAPAS.includes(etapa)) await r.rodar(etapa, seguir === true);
      else return json(400, { erro: "etapa desconhecida" });
      return json(200, { etapa });
    }
    return json(404, { erro: "não existe" });
  } catch (e) {
    console.error(`[ensaio] ${rota}: ${motivoDe(e)}`);
    return json(500, { erro: "não terminou" });
  }
}

/**
 * O destino de teste dos avisos. Não tem segredo de propósito: ele só poderia ir no endereço, e endereço fica no registro.
 * Por isso a prova não acredita só no que chegou aqui: confere, no banco do vigia que assina, se ele conta como avisado.
 */
async function receberAviso(p: Projeto, req: Request): Promise<Response> {
  const f = (await req.json().catch(() => null)) as Livre;
  if (typeof f?.texto !== "string" || f.texto.length > 2000 || !/^vigia do (Hub|sistema A)$/.test(String(f.quem)) || !Array.isArray(f.itens) || f.itens.length > 30) return json(400, { erro: "não é um aviso" });
  const itens = f.itens.map((i: Livre) => ({ chave: String(i?.chave).slice(0, 80), tipo: i?.tipo ?? null }));
  exigir(await p.banco.inserir("prova_aviso", { quem: f.quem, texto: f.texto, itens }), "não guardei o aviso");
  return json(200, { ok: true });
}

/** As duas portas que o servidor do sistema tem para o Hub (src/web/sistema.ts), com as mesmas respostas. */
async function doHub(p: Projeto, req: Request, senha: boolean): Promise<Response> {
  if (req.headers.get("authorization") !== `Bearer ${(await p.segredos()).doHub}`) return json(401, { erro: "não autorizado" });
  const f = (await req.json()) as { hub_sub: unknown; senha?: unknown; versao?: unknown };
  if (!ehUuid(f.hub_sub)) return json(400, { erro: "pessoa inválida" });
  const v = await p.vigiaDoSistema();
  if (!senha) {
    const r = await v.sincronizar(f.hub_sub, "aviso");
    return json(!r.hubRespondeu ? 503 : r.conflito ? 409 : r.erro ? 500 : 200, r);
  }
  if (!ehEmbaralhado(f.senha) || !Number.isSafeInteger(f.versao)) return json(400, { erro: "pedido inválido" });
  const receber = () => p.banco.rpc<string>("receber_senha_do_hub", { p_sub: f.hub_sub, p_hash: f.senha, p_versao: f.versao });
  let r = await receber();
  if (r.ok && (r.corpo === "sem_conta" || r.corpo === "outra_pessoa")) {
    if (!(await v.sincronizar(f.hub_sub, "aviso")).hubRespondeu) return json(503, { erro: "o Hub não respondeu" });
    r = await receber();
  }
  return r.ok && typeof r.corpo === "string" ? json(200, { situacao: r.corpo }) : json(500, { erro: `senha não gravada (${r.status})` });
}

// ------------------------------------------------------------------------------------------------------ no Hub

async function comandar(p: Projeto, req: Request): Promise<Response> {
  const s = await p.segredos();
  if (req.headers.get("x-ensaio") !== s.comando) return json(401, { erro: "não autorizado" });
  const saida: unknown[] = [];
  for (const g of (await req.json()) as Livre[]) saida.push(await gesto(p, s.doSistema, g));
  return json(200, saida);
}

async function gesto(p: Projeto, chaveDoSistema: string, g: Livre): Promise<unknown> {
  if (g.acao === "recomecar") {
    await p.rpc("prova_recomecar");
    exigir(await p.banco.gravar("sistemas", { id: "a", nome: "Sistema A", client_id: "00000000-0000-4000-8000-00000000000a", chave_hash: await sha256(chaveDoSistema), ativo: true }, "id"), "não cadastrei o sistema");
    return true;
  }
  if (g.acao === "pessoa") {
    const email = `${g.nick}@${INTERNO}`;
    const id = exigir(await p.admin.criarUsuario({ email, password: g.senha, email_confirm: true }), `não criei ${g.nick} no Hub`).id;
    exigir(await p.banco.inserir("pessoas", { id, nick: g.nick }), `não cadastrei ${g.nick}`);
    await p.rpc("prova_semear", { p_pessoa: id });
    return { sub: id, email };
  }
  if (g.acao === "retirar") return p.rpc("prova_retirar", { p_avisa: g.avisa, p_perde: g.perde });
  if (g.acao === "vigia") return p.rpc("prova_vigia", { p_ligar: g.ligar });
  if (g.acao === "voltas") return p.rpc("prova_voltas", { p_ha_s: g.ha_s });
  if (g.acao === "avisado") return p.rpc("prova_avisado", { p_chave: g.chave });
  throw new Error("comando desconhecido");
}

// -------------------------------------------------------------------------------------------------- o roteiro

class Roteiro {
  private erros = 0;
  constructor(private readonly p: Projeto) {}

  /** `seguir`: um item continua em erro depois de repetido, e a equipe decidiu medir o resto assim mesmo. Ele fica em erro. */
  async rodar(etapa: Etapa, seguir = false): Promise<void> {
    try {
      if (etapa !== "preparar" && (await this.p.memoria(`feita_${etapa}`))) throw new Error(`a etapa ${etapa} já terminou, e medir de novo misturaria com o que veio depois. Para refazê-la, recomece pela preparar`);
      const [medir, comecar] = this.partes[etapa];
      await medir();
      if (this.p.amb.soMedir) return;
      if (this.erros > 0 && !seguir) throw new Error("um item deu erro (ver o motivo nele): a parte seguinte não começou. Repita esta etapa");
      await comecar?.();
      if (etapa !== "preparar") await this.p.lembrar(`feita_${etapa}`, true);
      await this.anotar(etapa, `etapa.${etapa}`, ["passou", { foiAteOFim: true, ...(this.erros > 0 ? { seguiuComItensEmErro: this.erros } : {}) }]);
    } catch (e) {
      await this.anotar(etapa, `etapa.${etapa}`, ["erro", { motivo: motivoDe(e) }]);
    }
  }

  private readonly partes: Record<Etapa, [medir: () => Promise<void>, comecar?: () => Promise<void>]> = {
    preparar: [() => this.preparar()],
    pessoas: [() => this.medirPessoas(), () => this.comecarRetirada()],
    retirada: [() => this.medirRetirada(), () => this.comecarQueda()],
    reserva: [() => this.medirReserva(), () => this.comecarVolta()],
    volta: [() => this.medirVolta(), () => this.sairDoGrupo()],
    vigia_sistema: [
      () => this.medirVigiaDoSistemaParado(),
      async () => {
        if (!(await this.p.rpc<boolean>("prova_vigia", { p_ligar: true }))) throw new Error("o vigia do sistema não religou");
        await this.time({ acao: "vigia", ligar: false });
        await this.marcar("parou_hub");
      },
    ],
    vigia_hub: [
      () => this.medirVigiaDoHubParado(),
      async () => {
        await this.time({ acao: "vigia", ligar: true });
        await this.marcar("protecao");
        const s = await this.p.rpc<string>("prova_proteger", { p_cair: true });
        if (s !== "caida") throw new Error(`a proteção não caiu (${s})`);
      },
    ],
    protecao: [() => this.medirProtecao(), async () => void (await this.p.rpc("prova_proteger", { p_cair: false }))],
    limites: [() => this.medirLimites()],
    fim: [() => this.medirFim()],
  };

  // --------------------------------------------------------------------------------------------- apoio

  private anotar = async (etapa: string, item: string, [estado, visto]: Achado) => void exigir(await this.p.banco.inserir("prova_resultado", { etapa, item, estado, visto }), "não anotei o resultado");
  /** Um item. O que quebra no meio é "erro", com o motivo; nunca "falhou". */
  private async item(etapa: Etapa, nome: string, ver: () => Promise<Achado>): Promise<Estado> {
    const a: Achado = await ver().catch((e): Achado => ["erro", { motivo: motivoDe(e) }]);
    if (a[0] === "erro") this.erros++;
    await this.anotar(etapa, nome, a);
    return a[0];
  }
  private async time<T = Livre>(...gestos: Livre[]): Promise<T[]> {
    const r = await fetch(`${this.p.c.outro}/functions/v1/ensaio/comando`, { method: "POST", headers: { "content-type": "application/json", "x-ensaio": (await this.p.segredos()).comando }, body: JSON.stringify(gestos), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`o Hub não fez "${gestos.map((g) => g.acao).join(", ")}" (${r.status})`);
    return (await r.json()) as T[];
  }
  private marcar = async (o_que: string) => void exigir(await this.p.banco.inserir("prova_marco", { o_que }), `não marquei ${o_que}`);
  private agora = () => this.p.rpc<string>("prova_agora");
  /** O último marco com este nome. */
  private async marco(o_que: string): Promise<Marco | null> {
    return exigir(await this.p.banco.ler<Marco & Record<string, unknown>>("prova_marco", `select=o_que,detalhe,em&o_que=eq.${o_que}&order=id.desc&limit=1`), "não li os marcos")[0] ?? null;
  }
  /** Quando a parte começou, e há quanto tempo. Cedo demais ou fora de ordem para a etapa. */
  private async desde(o_que: string, minimo: number): Promise<{ em: string; ha: number }> {
    const m = await this.marco(o_que);
    if (!m) throw new Error(`falta a etapa anterior (${o_que})`);
    const ha = entre(m.em, await this.agora());
    if (ha < minimo) throw new Error(`cedo demais: passaram ${Math.floor(ha)} s, e são precisos ${minimo}`);
    return { em: m.em, ha };
  }
  private async pessoas(): Promise<Record<"ana" | "bia" | "caio", Pessoa>> {
    const x = await this.p.memoria("pessoas");
    if (!x) throw new Error("falta a etapa preparar");
    return x;
  }
  private conta = (x: Pessoa) => this.p.rpc<Livre>("prova_conta", { p_user: x.conta });
  private entrar = (x: Pessoa) => this.p.publico.senha(x.email, x.senha) as Promise<Resposta<Livre>>;
  /** O que esta sessão lê direto na API de dados: com a trava do Hub, e sem ela (o controle). */
  private async ler(token: string): Promise<{ com: number; sem: number }> {
    const d = new Dados(this.p.amb.url, this.p.amb.publica, token);
    const quantas = async (t: string) => {
      const l = exigir(await d.ler(t, "select=texto"), `a leitura de ${t} não respondeu`);
      if (!Array.isArray(l)) throw new Error(`a leitura de ${t} não veio como lista`);
      return l.length;
    };
    return { com: await quantas("registros"), sem: await quantas("linha_de_base") };
  }
  /** Uma sessão como a que nasce pelo Hub. O caminho inteiro do login já foi provado: aqui a sessão nasce pela reserva,
   *  ligada por um instante, e o registro dela passa a dizer "hub". A trava e o gancho a tratam como a verdadeira. */
  private async abrirPeloHub(nome: string, x: Pessoa): Promise<string> {
    const por = (v: Livre) => this.p.banco.mudar("hub_reserva", "id=eq.true", v);
    exigir(await por({ ligado: true, motivo: "ensaio", expira_em: new Date(Date.now() + 120_000).toISOString() }), "não preparei a sessão");
    try {
      const t = exigir(await this.entrar(x), `${nome} não abriu a sessão`);
      const sid = declaracoes(t.access_token).session_id;
      if (exigir(await this.p.banco.mudar("hub_sessao", `session_id=eq.${sid}`, { metodo: "hub" }), "não registrei a sessão").length !== 1) throw new Error("o gancho não registrou a sessão: ele está ligado no painel do sistema?");
      await this.p.lembrar(`sessao_${nome}`, { acesso: t.access_token, renovacao: t.refresh_token });
      return t.access_token;
    } finally {
      exigir(await por({ ligado: false, motivo: "ensaio", expira_em: null }), "não desliguei a reserva do preparo");
    }
  }
  private async renovar(nome: string): Promise<string> {
    const s = await this.p.memoria(`sessao_${nome}`);
    if (!s) throw new Error(`falta a sessão de ${nome}`);
    const t = exigir((await this.p.publico.renovar(s.renovacao)) as Resposta<Livre>, `a sessão de ${nome} não renovou`);
    await this.p.lembrar(`sessao_${nome}`, { acesso: t.access_token, renovacao: t.refresh_token });
    return t.access_token;
  }
  /** O aviso deste problema que chegou depois de `em`, e em quantos segundos. */
  private async aviso(chave: string, quem: string, em: string): Promise<{ s: number; texto: string } | null> {
    const l = exigir(await this.p.banco.ler<Aviso & Record<string, unknown>>("prova_aviso", "select=quem,texto,itens,em&order=id"), "não li os avisos");
    const a = l.find((x) => x.quem === quem && Date.parse(x.em) >= Date.parse(em) && x.itens.some((i) => i.chave === chave && i.tipo === "problema"));
    return a ? { s: entre(em, a.em), texto: a.texto } : null;
  }
  /** Chegou no prazo, e o banco do vigia que o assina confirma? */
  private async julgarAviso(chave: string, quem: string, em: string): Promise<Achado> {
    const a = await this.aviso(chave, quem, em);
    const passaram = entre(em, await this.agora());
    if (!a) return [passaram > RETIRADA_S ? "falhou" : "erro", { motivo: `nenhum aviso em ${passaram} s` }];
    const confirmado = quem === "vigia do Hub" ? (await this.time<boolean>({ acao: "avisado", chave }))[0] === true : await this.p.rpc<boolean>("prova_avisado", { p_chave: chave });
    return [!confirmado ? "erro" : a.s > AVISO_S ? "falhou" : "passou", { segundos: a.s, texto: a.texto, oVigiaConfirma: confirmado }];
  }

  async olhar(): Promise<void> {
    for (const [quem, token] of Object.entries((await this.p.memoria<Record<string, string>>("olhar")) ?? {})) {
      const l = await this.ler(token).then(({ com, sem }) => ({ com_trava: com, sem_trava: sem }), (e) => ({ motivo: motivoDe(e).slice(0, 200) }));
      await this.p.banco.inserir("prova_leitura", { quem, ...l });
    }
  }
  /** As leituras desta pessoa depois de `em` em que o controle respondeu. As outras não provam nada. */
  private async leituras(quem: string, em: string): Promise<{ s: number; leu: boolean }[]> {
    const l = exigir(await this.p.banco.ler<{ com_trava: number | null; sem_trava: number | null; em: string }>("prova_leitura", `select=com_trava,sem_trava,em&quem=eq.${quem}&order=id`), "não li as leituras");
    return l.filter((x) => x.sem_trava === 1 && Date.parse(x.em) >= Date.parse(em)).map((x) => ({ s: entre(em, x.em), leu: x.com_trava === 1 }));
  }

  // ------------------------------------------------------------------------------------------- preparar

  private async preparar(): Promise<void> {
    await this.p.rpc("prova_recomecar");
    await this.time({ acao: "recomecar" });

    await this.item("preparar", "a1.funcao_do_vigia_publicada", async () => {
      const ver = async (base: string) => {
        const r = await fetch(`${base}/functions/v1/vigia`, { method: "POST", body: "{}", signal: AbortSignal.timeout(20_000) });
        const t = (await r.text()).slice(0, 200);
        return { status: r.status, resposta: t, carregou: r.status === 401 && t.includes("não autorizado") };
      };
      const visto = { hub: await ver(this.p.c.outro), sistema: await ver(this.p.c.eu) };
      const ok = visto.hub.carregou && visto.sistema.carregou;
      return [ok ? "passou" : "erro", { ...visto, versaoDoAuth: (await this.p.publico.saude()).corpo?.version, ...(ok ? {} : { motivo: 'a função "vigia" não respondeu como a nossa: publicar nos dois projetos, com verify_jwt desligado' }) }];
    });

    const comum: Pessoa = { sub: "", email: "comum@exemplo.test", senha: sortear() };
    comum.conta = exigir(await this.p.admin.criarUsuario({ email: comum.email, password: comum.senha, email_confirm: true }), "não criei a conta comum").id;
    await this.item("preparar", "a2.gancho_ligado", async () => {
      const x = { sub: "", email: "virada@exemplo.test", senha: sortear() };
      const id = exigir(await this.p.admin.criarUsuario({ email: x.email, password: x.senha, email_confirm: true }), "não criei a conta do teste do gancho").id;
      await this.p.rpc("prova_dar_por_virada", { p_user: id });
      const r = await this.entrar(x);
      exigir(await this.p.admin.apagarUsuario(id), "não apaguei a conta do teste do gancho");
      const ligado = r.status === 403 && texto(r.corpo).includes("Entre pelo Hub");
      return [ligado ? "passou" : "erro", { resposta: oQueDisse(r), ...(ligado ? {} : { motivo: r.ok ? "o gancho do token não está ligado no painel do sistema" : "não deu para saber se o gancho está ligado" }) }];
    });
    await this.item("preparar", "a3.ligacao_manual_ligada", async () => {
      const t = exigir(await this.entrar(comum), "a conta comum não entrou");
      const r = (await this.p.publico.desligar(t.access_token, crypto.randomUUID())) as Resposta<Livre>;
      const ligada = ["single_identity_not_deletable", "identity_not_found"].includes(codigo(r));
      return [ligada ? "passou" : "erro", { resposta: `${r.status} ${texto(r.corpo)}`, ...(ligada ? {} : { motivo: codigo(r) === "manual_linking_disabled" ? '"Allow manual linking" não está ligado no painel do sistema' : "não deu para saber se a ligação manual está ligada" }) }];
    });
    if (this.erros > 0) throw new Error("falta algo antes de começar: ver o motivo de cada item desta etapa, acertar e repetir a preparar");

    const nicks = ["ana", "bia", "caio"] as const;
    const senhas = nicks.map(sortear);
    const criadas = await this.time<{ sub: string; email: string }>(...nicks.map((n, i) => ({ acao: "pessoa", nick: `${n}_ensaio`, senha: senhas[i] })));
    await this.p.lembrar("pessoas", Object.fromEntries(nicks.map((n, i) => [n, { ...criadas[i]!, senha: senhas[i]! }])));
    await this.p.lembrar("comum", comum);
    await this.marcar("preparado");
  }

  // ------------------------------------------------------------------------------- os vigias sozinhos

  private async medirPessoas(): Promise<void> {
    const { ha } = await this.desde("preparado", ESPERA_S.pessoas);
    await this.item("pessoas", "b1.vigias_acordam_sozinhos", async () => {
      const visto = { janela_s: Math.floor(ha), sistema: await this.p.rpc("prova_voltas", { p_ha_s: ha }), hub: (await this.time({ acao: "voltas", ha_s: ha }))[0] };
      const minimo = Math.floor((ha / 30) * 0.8);
      const bem = (v: Livre) => v.tarefa_ligada === true && v.voltas >= minimo && v.maior_intervalo_s <= 90;
      // Só é falha provada se a tarefa estava ligada e a função respondeu bem a tudo, e mesmo assim faltaram voltas.
      const provado = (v: Livre) => !bem(v) && v.tarefa_ligada === true && Object.keys(v.respostas).length > 0 && Object.keys(v.respostas).every((s) => s === "200");
      return [bem(visto.sistema) && bem(visto.hub) ? "passou" : provado(visto.sistema) || provado(visto.hub) ? "falhou" : "erro", { minimoDeVoltas: minimo, ...visto }];
    });
    await this.item("pessoas", "b2.vigia_entrega_sozinho", async () => {
      const ps = await this.pessoas();
      const visto: Record<string, unknown> = {};
      let prontas = 0;
      for (const [n, x] of Object.entries(ps)) {
        x.conta = (await this.p.rpc<string | null>("conta_da_pessoa", { p_sub: x.sub })) ?? undefined;
        const c = x.conta ? await this.conta(x) : null;
        visto[n] = c ? { situacao: c.situacao, ativo: c.ativo, senhaEmDia: c.senha_do_hub_em_dia } : "a conta não nasceu";
        if (c?.situacao === "virou" && c.ativo && c.senha_do_hub_em_dia) prontas++;
      }
      if (prontas === 3) await this.p.lembrar("pessoas", ps);
      return [prontas === 3 ? "passou" : ha > 420 ? "falhou" : "erro", { ...visto, ...(prontas === 3 ? {} : { motivo: `${prontas} de 3 prontas em ${Math.floor(ha)} s` }) }];
    });
  }

  private async comecarRetirada(): Promise<void> {
    const ps = await this.pessoas();
    const v = await this.p.vigiaDoSistema();
    const olhar: Record<string, string> = {};
    for (const [n, x] of Object.entries(ps)) {
      await this.p.rpc("prova_ligar_identidade", { p_user: x.conta, p_sub: x.sub });
      const token = await this.abrirPeloHub(n, x);
      const s = await v.sincronizar(x.sub, "consulta"); // como quem acabou de abrir uma página: os 4 minutos contam daqui
      const l = await this.ler(token);
      if (s.resultado !== "gravado" || l.com !== 1 || l.sem !== 1) throw new Error(`o controle falhou: ${n} devia ler 1 e 1, e leu ${l.com} e ${l.sem} (${s.resultado ?? s.erro ?? "o Hub não respondeu"})`);
      if (n !== "ana") olhar[n] = token;
    }
    await this.p.lembrar("olhar", olhar);
    await this.marcar("retirada");
    await this.time({ acao: "retirar", avisa: ps.bia.sub, perde: ps.caio.sub });
  }

  // ------------------------------------------------------------------------------- retirada e bloqueio

  private async medirRetirada(): Promise<void> {
    const { em } = await this.desde("retirada", ESPERA_S.retirada);
    const { bia, caio } = await this.pessoas();
    const corte = async (quem: string) => {
      const l = await this.leituras(quem, em);
      const ultima = l.filter((x) => x.leu).at(-1)?.s ?? 0;
      return { ultimaLeitura_s: ultima, parouDeLer_s: l.find((x) => !x.leu && x.s > ultima)?.s ?? null, amostras: l.length };
    };
    const julgar = (c: Awaited<ReturnType<typeof corte>>, prova: boolean): Estado => (c.ultimaLeitura_s > RETIRADA_S ? "falhou" : c.parouDeLer_s !== null && c.parouDeLer_s <= RETIRADA_S && prova ? "passou" : "erro");
    await this.item("retirada", "c1.retirada_avisada", async () => {
      const [c, estado] = [await corte("bia"), await this.conta(bia)];
      // Quem está ativo só é perguntado de hora em hora: se o sistema já sabe, e o corte veio antes dos 4 minutos, foi o aviso.
      return [julgar(c, estado.ativo === false && c.parouDeLer_s !== null && c.parouDeLer_s < 200), { ...c, oSistemaSabe: estado.ativo === false }];
    });
    await this.item("retirada", "c2.retirada_com_aviso_perdido", async () => {
      const [c, estado] = [await corte("caio"), await this.conta(caio)];
      // O sistema não pode saber da retirada, e a pessoa tem de ter lido por um bom tempo: senão não foi a espera que a cortou.
      return [julgar(c, estado.ativo === true && c.ultimaLeitura_s >= 150), { ...c, oSistemaSabe: estado.ativo === false }];
    });
    await this.item("retirada", "d1.banco_grava_o_bloqueio", async () => {
      const estado = await this.conta(bia);
      if (estado.ativo !== false) throw new Error("a retirada da Bia não chegou ao sistema: não há bloqueio a medir");
      const s = await this.p.memoria("sessao_bia");
      const [senha, renova] = [await this.entrar(bia), (await this.p.publico.renovar(s.renovacao)) as Resposta<Livre>];
      const recusou = codigo(senha) === "user_banned" && ["user_banned", "refresh_token_not_found", "session_not_found"].includes(codigo(renova));
      const visto = { bloqueioNoAuth: estado.bloqueio_no_auth, oBancoDizQueGravou: estado.o_banco_diz_que_gravou, senha: oQueDisse(senha), renovacao: oQueDisse(renova) };
      return [senha.ok || renova.ok || !estado.bloqueio_no_auth ? "falhou" : recusou ? "passou" : "erro", visto];
    });
    await this.item("retirada", "d2.bloqueio_sozinho_basta", async () => {
      const comum = (await this.p.memoria<Pessoa>("comum"))!;
      await this.p.rpc("prova_bloquear", { p_user: comum.conta, p_por: false }); // se a vez anterior parou antes de desfazer
      const antes = exigir(await this.entrar(comum), "o controle falhou: a conta comum não entrou");
      if ((await this.p.rpc<boolean>("prova_bloquear", { p_user: comum.conta, p_por: true })) !== true) return ["falhou", { motivo: "o banco não conseguiu gravar o bloqueio" }];
      let visto: Record<string, unknown>;
      let estado: Estado;
      try {
        const [senha, renova] = [await this.entrar(comum), (await this.p.publico.renovar(antes.refresh_token)) as Resposta<Livre>];
        visto = { senha: oQueDisse(senha), renovacao: oQueDisse(renova) };
        estado = senha.ok || renova.ok ? "falhou" : codigo(senha) === "user_banned" && codigo(renova) === "user_banned" ? "passou" : "erro";
      } finally {
        await this.p.rpc("prova_bloquear", { p_user: comum.conta, p_por: false });
      }
      const depois = await this.entrar(comum);
      return [estado === "passou" && !depois.ok ? "erro" : estado, { ...visto, semOBloqueioEntraDeNovo: depois.ok }];
    });
  }

  private async comecarQueda(): Promise<void> {
    const { ana, caio } = await this.pessoas();
    // O Caio volta a navegar, e a página pergunta ao Hub: o sistema fica sabendo dele antes da queda.
    const v = await this.p.vigiaDoSistema();
    await v.sincronizar(caio.sub, "consulta");
    if ((await this.conta(caio)).bloqueio_no_auth !== true) throw new Error("o Caio devia estar bloqueado antes da queda");
    const token = await this.renovar("ana");
    await v.sincronizar(ana.sub, "consulta");
    const l = await this.ler(token);
    const r = await this.entrar(ana);
    if (l.com !== 1 || r.status !== 403) throw new Error(`o controle falhou: antes da queda a Ana devia ler (${l.com}) e a senha dela devia ser recusada (${r.status})`);
    await this.p.lembrar("olhar", { ana: token });
    await this.marcar("queda");
    await this.p.lembrar("corte", true);
  }

  // ------------------------------------------------------------------------------------------ a reserva

  private async reservaDepois(em: string, ligada: boolean, motivo: string): Promise<number | null> {
    const l = exigir(await this.p.banco.ler<Marco & Record<string, unknown>>("prova_marco", "select=o_que,detalhe,em&o_que=eq.reserva&order=id"), "não li os marcos da reserva");
    const m = l.find((x) => Date.parse(x.em) >= Date.parse(em) && x.detalhe.ligada === ligada && x.detalhe.motivo === motivo);
    return m ? entre(em, m.em) : null;
  }

  private async medirReserva(): Promise<void> {
    const { em, ha } = await this.desde("queda", ESPERA_S.reserva);
    const ps = await this.pessoas();
    const valendo = async () => (await this.p.rpc<boolean>("reserva_ligada")) === true;
    await this.item("reserva", "e1.reserva_liga_sozinha", async () => {
      const s = await this.reservaDepois(em, true, "automatica");
      return [s === null ? (ha > RETIRADA_S ? "falhou" : "erro") : s <= AVISO_S && (await valendo()) ? "passou" : s > AVISO_S ? "falhou" : "erro", { segundos: s, ...(s === null ? { motivo: `não ligou em ${Math.floor(ha)} s` } : {}) }];
    });
    await this.item("reserva", "e2.queda_avisada", () => this.julgarAviso("hub_fora", "vigia do sistema A", em));
    await this.item("reserva", "e3.ativa_entra_na_reserva", async () => {
      if (!(await valendo())) throw new Error("a reserva não está ligada: nada a medir");
      const r = await this.entrar(ps.ana);
      if (!r.ok) return [r.status === 403 && texto(r.corpo).includes("Hub") ? "falhou" : "erro", { resposta: oQueDisse(r) }];
      await this.p.lembrar("sessao_reserva", { acesso: r.corpo.access_token });
      const l = await this.ler(r.corpo.access_token);
      return [l.com === 1 ? "passou" : l.sem === 1 ? "falhou" : "erro", { leu: l.com, tabelaSemTrava: l.sem }];
    });
    await this.item("reserva", "e4.retirados_ficam_fora", async () => {
      if (!(await valendo())) throw new Error("a reserva não está ligada: nada a medir");
      return this.barrados(ps.bia, ps.caio);
    });
    await this.item("reserva", "e5.quem_esta_dentro_continua", async () => {
      const l = await this.leituras("ana", em);
      const perdeu = l.filter((x) => !x.leu);
      return [perdeu.length > 0 ? "falhou" : l.length >= 10 ? "passou" : "erro", { amostras: l.length, semLer: perdeu.map((x) => x.s) }];
    });
  }
  /** Nenhum dos dois entra, e o motivo é o bloqueio na conta. */
  private async barrados(...quem: Pessoa[]): Promise<Achado> {
    const rs: Resposta<Livre>[] = [];
    for (const x of quem) rs.push(await this.entrar(x));
    return [rs.some((r) => r.ok) ? "falhou" : rs.every((r) => codigo(r) === "user_banned") ? "passou" : "erro", { respostas: rs.map(oQueDisse) }];
  }

  private async comecarVolta(): Promise<void> {
    await this.p.esquecer("olhar");
    await this.marcar("volta_do_hub");
    await this.p.lembrar("corte", false);
  }

  private async medirVolta(): Promise<void> {
    const { em, ha } = await this.desde("volta_do_hub", ESPERA_S.volta);
    const { ana } = await this.pessoas();
    await this.item("volta", "e6.reserva_desliga_na_volta", async () => {
      const s = await this.reservaDepois(em, false, "hub voltou");
      if (s === null) return [ha > RETIRADA_S ? "falhou" : "erro", { motivo: `não desligou em ${Math.floor(ha)} s` }];
      const l = await this.ler((await this.p.memoria("sessao_reserva")).acesso);
      const r = await this.entrar(ana);
      const barrou = r.status === 403 && texto(r.corpo).includes("Entre pelo Hub");
      return [r.ok || l.com > 0 || s > AVISO_S ? "falhou" : barrou && l.sem === 1 ? "passou" : "erro", { segundos: s, senhaDepois: oQueDisse(r), sessaoDaReservaLe: l.com, tabelaSemTrava: l.sem }];
    });
    await this.item("volta", "f1.identidade_nao_sai", async () => {
      const token = await this.renovar("ana");
      const u = exigir(await this.p.publico.usuario(token), "o Auth não mostrou a conta");
      const id = u.identities?.find((i) => i.provider === "custom:hub")?.identity_id;
      if (!id) throw new Error("a identidade do Hub não aparece na conta");
      const r = (await this.p.publico.desligar(token, id)) as Resposta<Livre>;
      if (codigo(r) === "manual_linking_disabled") throw new Error('"Allow manual linking" não está ligado no painel do sistema');
      const ficou = (await this.conta(ana)).identidades_do_hub === 1;
      const guarda = ficou ? await this.p.rpc<string>("prova_quem_guarda_a_identidade", { p_user: ana.conta }) : "ninguém";
      const recusou = !r.ok && ![0, 429, 502, 503, 504].includes(r.status); // 500 é como o Auth conta que o banco recusou
      return [!ficou ? "falhou" : recusou && guarda === "o gatilho" ? "passou" : "erro", { respostaDoAuth: `${r.status} ${texto(r.corpo)}`, continuaLigada: ficou, quemRecusa: guarda }];
    });
  }

  // --------------------------------------------------------------- tirar todos do grupo, e os avisos

  private async sairDoGrupo(): Promise<void> {
    const ps = await this.pessoas();
    const saiu: string[] = [];
    for (const [x, hub, certo] of [[ps.ana, "ativa", "login_de_sempre"], [ps.bia, "retirada", "bloqueada"], [ps.caio, "retirada", "bloqueada"]] as const) {
      const r = await this.p.rpc<string>("tirar_do_grupo", { p_user: x.conta, p_hub: hub });
      if (r !== certo && r !== "nao_estava") saiu.push(`${r} no lugar de ${certo}`);
    }
    if (saiu.length > 0) throw new Error(`a saída do grupo não foi a esperada: ${saiu.join("; ")}`);
    await this.marcar("saida"); // daqui se conta a hora que a desinstalação exige
    if (await this.p.rpc<boolean>("prova_vigia", { p_ligar: false })) throw new Error("o vigia do sistema não parou");
    await this.marcar("parou_sistema");
  }
  private async medirVigiaDoSistemaParado(): Promise<void> {
    await this.desde("parou_sistema", ESPERA_S.vigia_sistema);
    await this.item("vigia_sistema", "g1.vigia_do_sistema_parado", async () => {
      const ultima = await this.marco("volta");
      if (!ultima) throw new Error("não achei o último sinal do vigia do sistema");
      return this.julgarAviso("vigia_sistema:a", "vigia do Hub", ultima.em);
    });
  }
  private async medirVigiaDoHubParado(): Promise<void> {
    await this.desde("parou_hub", ESPERA_S.vigia_hub);
    await this.item("vigia_hub", "g2.vigia_do_hub_parado", async () => {
      const [v] = await this.time({ acao: "voltas", ha_s: 60 });
      if (typeof v?.idade_s !== "number") throw new Error("o Hub não disse a idade do último sinal");
      return this.julgarAviso("vigia_hub", "vigia do sistema A", new Date(Date.parse(await this.agora()) - v.idade_s * 1000).toISOString());
    });
  }
  private async medirProtecao(): Promise<void> {
    const { em } = await this.desde("protecao", ESPERA_S.protecao);
    await this.item("protecao", "g3.protecao_caida", () => this.julgarAviso("protecoes", "vigia do sistema A", em));
  }

  // ------------------------------------------------------------------------------------------ os limites

  private async medirLimites(): Promise<void> {
    await this.item("limites", "h2.chave_publica_invalida", async () => {
      const s = await this.p.segredos();
      const perguntar = (chave: string) => new Dados(this.p.c.outro, chave).rpc("ping_sistema", { p_sistema: "a", p_chave: s.doSistema });
      const certa = await perguntar(s.anonDoOutro);
      if (certa.corpo !== true) throw new Error(`o controle falhou: com a chave certa o Hub não respondeu (${certa.status})`);
      const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
      const chaves = { formatoNovo: `sb_publishable_${sortear().slice(0, 31)}`, formatoAntigo: `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ role: "anon", iss: "supabase", iat: 1, exp: 4102444800 })}.${sortear()}`, qualquerTexto: "chave-inventada" };
      const visto: Record<string, { status: number; corpo: string; oVigiaEntende: string }> = {};
      for (const [n, k] of Object.entries(chaves)) {
        const r = await perguntar(k);
        visto[n] = { status: r.status, corpo: texto(r.corpo), oVigiaEntende: causaDaRecusa(r.status, r.corpo) ? "recusa" : "queda" };
      }
      const st = Object.values(visto).map((x) => x.status);
      const outro = Object.values(visto).some((x) => x.oVigiaEntende === "queda");
      return [st.some((x) => x < 300) ? "falhou" : st.every((x) => x >= 400 && x < 500 && x !== 429) ? "passou" : "erro", { ...(outro ? { ATENCAO: "há resposta que o vigia entende como queda, e não como recusa: decidir se o texto dela entra em causaDaRecusa" } : {}), ...visto }];
    });
    await this.item("limites", "h1.limite_do_codigo", async () => {
      const comum = (await this.p.memoria<Pessoa>("comum"))!;
      const t = exigir(await this.entrar(comum), "a conta comum não entrou");
      const fator = exigir(await this.p.publico.ligarFator(t.access_token, `ensaio-${sortear().slice(0, 8)}`), "o Auth não abriu a segunda etapa").id!;
      const desafio = exigir(await this.p.publico.desafiarFator(t.access_token, fator), "o Auth não abriu o desafio").id!;
      const dormir = this.p.amb.dormir ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
      const onda = async (n: number) => {
        const ids = await this.p.rpc("prova_disparar", { p_url: `${this.p.amb.url}/auth/v1/factors/${fator}/verify`, p_cabecalhos: { "content-type": "application/json", apikey: this.p.amb.publica, authorization: `Bearer ${t.access_token}` }, p_corpo: { challenge_id: desafio, code: "000000" }, p_n: n });
        await dormir(20_000);
        const r = await this.p.rpc<Record<string, { quantas: number; exemplo: string | null }>>("prova_respostas", { p_ids: ids });
        return { conferidos: r["422"]?.quantas ?? 0, barrados: r["429"]?.quantas ?? 0, respostas: r };
      };
      // A primeira onda gasta a folga; a segunda, 1 minuto depois, mostra quanto volta por minuto. Tudo do endereço do banco.
      const primeira = await onda(60);
      await dormir(40_000);
      const segunda = await onda(40);
      // Sem limite é nenhum barrado nas DUAS ondas. Só a primeira passar inteira é um limite mais folgado que o escrito.
      const semLimite = primeira.barrados === 0 && segunda.barrados === 0 && primeira.conferidos >= 55 && segunda.conferidos >= 35;
      const folgado = primeira.barrados === 0 && segunda.barrados > 0;
      const outros = 60 - primeira.conferidos - primeira.barrados + (40 - segunda.conferidos - segunda.barrados);
      const dentro = primeira.barrados > 0 && segunda.barrados > 0 && primeira.conferidos > 0 && primeira.conferidos <= 45 && segunda.conferidos <= 30;
      return [semLimite ? "falhou" : dentro && outros <= 5 ? "passou" : "erro", { ...(semLimite ? { motivo: "100 códigos errados de um endereço só, em duas ondas, e nenhum barrado" } : folgado ? { motivo: "há limite, mas só apareceu na segunda onda: a folga é maior que a documentada" } : {}), primeiraOnda: primeira, segundaOnda_1minutoDepois: segunda, documentado: "30 de uma vez, depois 15 por minuto" }];
    });
  }

  // ------------------------------------------------------------------------- depois de desinstalar tudo

  private async medirFim(): Promise<void> {
    const sobrou = await this.p.rpc<string[]>("prova_sobrou");
    if (sobrou.length > 0) throw new Error(`falta desinstalar (03-desinstalar.sql); ainda está no banco: ${sobrou.join(", ")}`);
    const ps = await this.pessoas();
    await this.item("fim", "i1.ativa_volta_ao_de_sempre", async () => {
      const r = await this.entrar(ps.ana);
      if (!r.ok) return [codigo(r) === "user_banned" || codigo(r) === "invalid_credentials" ? "falhou" : "erro", { resposta: oQueDisse(r) }];
      const l = await this.ler(r.corpo.access_token);
      return [l.com === 1 ? "passou" : l.sem === 1 ? "falhou" : "erro", { leu: l.com }];
    });
    await this.item("fim", "i2.retirados_seguem_fora", async () => {
      const [estado, visto] = await this.barrados(ps.bia, ps.caio);
      const renovacoes: Resposta<Livre>[] = [];
      for (const n of ["bia", "caio"]) renovacoes.push((await this.p.publico.renovar((await this.p.memoria(`sessao_${n}`)).renovacao)) as Resposta<Livre>);
      const recusadas = renovacoes.every((r) => ["user_banned", "refresh_token_not_found", "session_not_found"].includes(codigo(r)));
      return [renovacoes.some((r) => r.ok) ? "falhou" : estado === "passou" && !recusadas ? "erro" : estado, { ...visto, renovacoes: renovacoes.map(oQueDisse) }];
    });
  }
}

/** As chaves que o Supabase entrega à função: as novas primeiro, as antigas depois. */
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
