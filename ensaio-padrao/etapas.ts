// O ensaio do pacote de padrao/ contra o Auth de verdade: um sistema inventado que já tem gente, com contas dos três jeitos de entrar no
// mesmo banco, do diagnóstico à desinstalação, com os arquivos e os comandos que estão no LEIA.
//
// Como se lê: "passou" só com prova; "falhou" quando a medida deu o contrário; "parcial" quando deu certo com uma ressalva escrita;
// "não rodou" quando não houve medida (erro no caminho, ou algo de que dependia não passou). Nada vira "passou" por ausência. Todo item
// de recusa tem, ao lado, a mesma ação dando certo.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DOMINIO_INTERNO, MSG_GATILHO_IDENTIDADE, MSG_S2_SEM_PROTECAO, PROVEDOR_HUB, RAIZ } from "../src/config.ts";
import { novoPkce } from "../src/lib/regras.ts";
import { Auth, Dados, type Tokens } from "../src/lib/supabase.ts";
import { Navegador } from "../src/prova/navegador.ts";
import { SQL_DA_ESTRUTURA, ehDoPacote } from "./estrutura.ts";
import type { Maquina } from "./maquina.ts";
import { criarServidor } from "./servidor.ts";

export type Estado = "passou" | "falhou" | "parcial" | "nao_rodou";
export interface Resultado {
  id: string;
  titulo: string;
  estado: Estado;
  motivo?: string;
  evidencia?: unknown;
  segundos?: number;
}

/** O que o ensaio mede, na ordem do que mais importa. Um item que não aparecer nos resultados sai "não rodou". */
export const ITENS: Record<string, string> = {
  "1.gancho": "O Auth chama um gancho que mora em hub_login",
  "2.instala": "O papel do painel instala o pacote, sem ser superusuário, e nada do que era do sistema muda",
  "2.ocupado": "Com as contas presas por outra conexão, a instalação desiste, diz por quê, e não deixa resto",
  "2.gente_entrando": "Instalar com gente entrando ao mesmo tempo",
  "2.trava": "O papel do painel põe a trava, tabela por tabela",
  "3.sem_gancho": "Instalado, com o gancho desligado: os três jeitos de entrar seguem iguais",
  "3.com_gancho": "Com o gancho ligado: os três seguem iguais, e quem estava dentro continua",
  "3.com_trava": "Com a trava posta: os três seguem iguais, e quem estava dentro continua",
  "3.conta_nova": "Quem pede o link sem ter conta continua ganhando uma",
  "4.seco": "O ensaio a seco diz que pode ligar",
  "4.bate": "O ensaio a seco acusa um gancho que nega, e o Auth nega de fato o mesmo",
  "5.api": "A API entrega hub_login depois de exposto, e só à chave do servidor",
  "6.botao_fechado": "Conta que não foi aberta: o botão do Hub não liga nada nem cria conta, com o cadastro aberto",
  "6.errada": "Outra pessoa do Hub não consegue ligar a conta de alguém",
  "6.clube": "Nick e senha: liga pelo botão, vira e lê os mesmos dados",
  "6.liga": "E-mail e senha: entra como sempre, liga, vira e lê os mesmos dados",
  "6.painel": "Link no e-mail: entra pelo link, liga, vira e lê os mesmos dados",
  "6.vizinhas": "Quem não foi aberta segue igual, com gente no grupo",
  "6.reserva": "Com a reserva ligada, cada uma entra pelo jeito de sempre; desligada, não",
  "7.retirada": "A retirada no Hub corta a leitura, a renovação e a entrada; devolver traz de volta",
  "8.emergencia": "A emergência do LEIA: gancho desligado e gatilhos tirados, e quem não foi aberta entra",
  "8.repor": "Repor os gatilhos: a entrada pelo Hub fica fechada um tempo e reabre; o login de sempre não espera",
  "9.desinstala": "O papel do painel desinstala, e a estrutura e os dados ficam como eram",
  "9.volta": "Desinstalado, todas entram pelo jeito de sempre, inclusive quem tinha virado",
  "10.diagnostico": "O diagnóstico roda como o papel do painel, só lê, e não acusa impedimento",
  "10.sem_dado": "O diagnóstico não mostra dado de ninguém",
};

export type Jeito = "clube" | "liga" | "painel";
const JEITOS: Jeito[] = ["clube", "liga", "painel"];
interface Conta {
  jeito: Jeito;
  id: string;
  email: string;
  /** Nula em quem só entra pelo link. */
  senha: string | null;
}
interface Pessoa {
  id: string;
  nick: string;
  senha: string;
}
type Entrada = { tokens: Tokens; recusa: null } | { tokens: null; recusa: string };

const nova = () => `ensaio-${randomBytes(12).toString("hex")}`;
const HUB = "hub_login";
const VOLTA = "http://127.0.0.1:3101/auth/retorno";
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
const texto = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 400);
const declaracoes = (t: string) => JSON.parse(Buffer.from(t.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
const metodos = (t: string) => (Array.isArray(declaracoes(t).amr) ? (declaracoes(t).amr as { method?: string }[]).map((a) => a.method ?? String(a)) : []);
/** Os blocos de comando do LEIA, sem o ">" da citação: o ensaio roda o que está escrito lá, e não uma cópia. */
export function blocoDoLeia(trecho: string): string {
  const md = readFileSync(join(RAIZ, "padrao", "LEIA.md"), "utf8").replace(/\r\n/g, "\n").replace(/^>[ \t]?/gm, "");
  const b = [...md.matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]!).find((x) => x.includes(trecho));
  if (!b) throw new Error(`o LEIA não tem um bloco com "${trecho}"`);
  return b;
}

export async function ensaiar(m: Maquina, aoTerminar: (r: Resultado) => void = () => {}): Promise<Resultado[]> {
  const feitos = new Map<string, Resultado>();
  const auth = new Auth(m.sistema.api, m.sistema.anon);
  const admin = new Auth(m.sistema.api, m.sistema.servico);
  const servidor = criarServidor({ api: m.sistema.api, anon: m.sistema.anon, servico: m.sistema.servico, hubApi: m.hub.api, hubAnon: m.hub.anon, chaveSistema: m.chaveSistema, segredoDoHub: m.segredoDoHub });
  const { banco } = servidor;

  let inicio = Date.now();
  const registrar = (id: string, estado: Estado, motivo?: string, evidencia?: unknown) => {
    if (!ITENS[id]) throw new Error(`item não previsto: ${id}`);
    if (feitos.has(id)) throw new Error(`o item ${id} foi registrado duas vezes`);
    const r: Resultado = { id, titulo: ITENS[id], estado, ...(motivo ? { motivo } : {}), ...(evidencia === undefined ? {} : { evidencia }), segundos: Math.round((Date.now() - inicio) / 1000) };
    feitos.set(id, r);
    aoTerminar(r);
  };
  /** Passa só se cada conferência for verdade. A que falhou aparece pelo nome. */
  const conferir = (id: string, provas: Record<string, boolean>, evidencia?: unknown) => {
    const ruins = Object.entries(provas).filter(([, v]) => !v).map(([k]) => k);
    registrar(id, ruins.length === 0 ? "passou" : "falhou", ruins.length === 0 ? undefined : `não se confirmou: ${ruins.join("; ")}`, { provas, ...(evidencia === undefined ? {} : { medido: evidencia }) });
  };
  /**
   * Uma etapa registra os itens dela. Se ela quebra, os que faltaram saem "não rodou", com o motivo, e as outras seguem. `precisa`: os
   * itens sem os quais ela não mede nada.
   */
  async function etapa(nome: string, itens: string[], precisa: string[], rodar: () => Promise<void>): Promise<void> {
    inicio = Date.now();
    const falta = precisa.filter((p) => !["passou", "parcial"].includes(feitos.get(p)?.estado ?? ""));
    let motivo = falta.length > 0 ? `depende de ${falta.join(", ")}, que não passou` : "a etapa terminou sem registrar este item";
    if (falta.length === 0) {
      console.log(`== ${nome}`);
      try {
        await rodar();
      } catch (e) {
        motivo = `a etapa parou: ${texto(e)}`;
      }
    }
    for (const i of itens) if (!feitos.has(i)) registrar(i, "nao_rodou", motivo);
  }

  // ------------------------------------------------------------------------------------------------ gestos no sistema

  async function pedir(caminho: string, op: { corpo?: unknown; bearer?: string } = {}): Promise<Response> {
    const chave = m.sistema.anon;
    const bearer = op.bearer ?? (chave.startsWith("sb_") ? undefined : chave);
    return fetch(`${m.sistema.api}/auth/v1${caminho}`, { method: op.corpo === undefined ? "GET" : "POST", headers: { apikey: chave, "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(op.corpo === undefined ? {} : { body: JSON.stringify(op.corpo) }), redirect: "manual", signal: AbortSignal.timeout(15_000) });
  }
  async function comSenha(email: string, senha: string): Promise<Entrada> {
    const r = await auth.senha(email, senha);
    return r.ok ? { tokens: r.corpo, recusa: null } : { tokens: null, recusa: `${r.status} ${JSON.stringify(r.corpo).slice(0, 200)}` };
  }
  const usados = new Set<string>();
  /** Pede o link, lê na caixa de teste e o abre. Com PKCE, o fim é um código, que ainda se troca. */
  async function peloLink(email: string, pkce = false): Promise<Entrada> {
    const p = novoPkce();
    let r = await pedir(`/otp?redirect_to=${encodeURIComponent(VOLTA)}`, { corpo: { email, create_user: true, ...(pkce ? { code_challenge: p.desafio, code_challenge_method: "s256" } : {}) } });
    if (r.status === 429) {
      await m.dormir(3); // o intervalo mínimo entre dois pedidos da mesma pessoa
      r = await pedir(`/otp?redirect_to=${encodeURIComponent(VOLTA)}`, { corpo: { email, create_user: true, ...(pkce ? { code_challenge: p.desafio, code_challenge_method: "s256" } : {}) } });
    }
    if (!r.ok) return { tokens: null, recusa: `pedido do link: ${r.status} ${(await r.text()).slice(0, 200)}` };
    let link: { token: string; tipo: string } | undefined;
    for (let i = 0; i < 20 && !link; i++) {
      link = (await m.links(email)).find((l) => !usados.has(l.token));
      if (!link) await m.dormir(1);
    }
    if (!link) return { tokens: null, recusa: "o Auth aceitou o pedido e nenhum link chegou à caixa de teste em 20 segundos" };
    usados.add(link.token);
    const v = await pedir(`/verify?${new URLSearchParams({ token: link.token, type: link.tipo, redirect_to: VOLTA })}`);
    const destino = v.headers.get("location");
    if (!destino) return { tokens: null, recusa: `link: ${v.status} ${(await v.text()).slice(0, 200)}` };
    const u = new URL(destino);
    const q = new URLSearchParams(`${u.search.slice(1)}&${u.hash.slice(1)}`);
    if (q.get("access_token")) return { tokens: { access_token: q.get("access_token")!, refresh_token: q.get("refresh_token") ?? "" }, recusa: null };
    const codigo = q.get("code");
    if (!codigo) return { tokens: null, recusa: `link: ${q.get("error_code") ?? q.get("error") ?? "sem token"} ${q.get("error_description") ?? ""}` };
    const t = await auth.trocarCodigo(codigo, p.verificador);
    return t.ok ? { tokens: t.corpo, recusa: null } : { tokens: null, recusa: `troca do código do link: ${t.status} ${JSON.stringify(t.corpo).slice(0, 200)}` };
  }
  const deSempre = (c: Conta) => (c.senha === null ? peloLink(c.email) : comSenha(c.email, c.senha));
  const deu = (e: Entrada, quem: string): Tokens => {
    if (!e.tokens) throw new Error(`${quem} devia ter entrado: ${e.recusa}`);
    return e.tokens;
  };
  /** Só 200 com lista é resposta do banco; o resto é erro, e nunca "negou". */
  async function ler(acesso: string): Promise<string[]> {
    const r = await new Dados(m.sistema.api, m.sistema.anon, acesso).ler<{ texto: string }>("treinos", "select=texto&order=id");
    if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`a leitura respondeu ${r.status}: isso é erro, não recusa`);
    return r.corpo.map((l) => l.texto);
  }
  const renovar = async (t: Tokens): Promise<Entrada> => {
    const r = await auth.renovar(t.refresh_token);
    return r.ok ? { tokens: r.corpo, recusa: null } : { tokens: null, recusa: `${r.status} ${JSON.stringify(r.corpo).slice(0, 200)}` };
  };

  /** Tudo o que alguém faz hoje, sem o Hub. O que varia de uma vez para outra fica de fora: duas listas têm de ser iguais. */
  async function umDia(c: Conta): Promise<Record<string, unknown>> {
    const log: Record<string, unknown> = {};
    const anotar = async (passo: string, e: Entrada) => {
      log[passo] = e.tokens ? { campos: Object.keys(declaracoes(e.tokens.access_token)).sort(), metodos: metodos(e.tokens.access_token), le: await ler(e.tokens.access_token) } : "recusada";
      return e.tokens;
    };
    const t = await anotar("entra", await deSempre(c));
    if (!t) return log;
    const r = await anotar("renova", await renovar(t));
    await anotar("pede o link e entra", await peloLink(c.email));
    await anotar("o mesmo, com PKCE", await peloLink(c.email, true));
    if (c.senha !== null && r) {
      const outra = nova();
      log["troca a senha"] = (await auth.atualizar(r.access_token, { password: outra })).status;
      const com = await anotar("entra com a nova", await comSenha(c.email, outra));
      log["a velha não entra"] = (await comSenha(c.email, c.senha)).tokens === null;
      if (com) log["volta a senha"] = (await auth.atualizar(com.access_token, { password: c.senha })).status;
    }
    const s = deu(await deSempre(c), c.email);
    log["sai"] = (await auth.sairDaqui(s.access_token)).status;
    log["depois de sair não renova"] = (await renovar(s)).tokens === null;
    return log;
  }

  // ---------------------------------------------------------------------------------------------------- gestos no Hub

  const hubAdmin = new Auth(m.hub.api, m.hub.servico);
  const hubBanco = new Dados(m.hub.api, m.hub.servico);
  /** Alguém cadastrado no Hub, com a conta daqui confirmada e o acesso dado, como a equipe deixa. */
  async function noHub(nick: string, conta: string): Promise<Pessoa> {
    const [email, senha] = [`${nick}@${DOMINIO_INTERNO}`, nova()];
    const a = await hubBanco.gravar("enderecos_autorizados", { email }, "email");
    if (!a.ok) throw new Error(`o Hub não autorizou o endereço (${a.status})`);
    const u = await hubAdmin.criarUsuario({ email, password: senha, email_confirm: true });
    if (!u.ok || !u.corpo.id) throw new Error(`a pessoa não foi criada no Hub (${u.status}): ${JSON.stringify(u.corpo).slice(0, 200)}`);
    await m.fazer("hub", `insert into public.pessoas (id, nick, trocar_senha) values (${lit(u.corpo.id)}, ${lit(nick)}, true);
      insert into public.contas_ligadas (pessoa_id, sistema_id, conta_ref, estado, confirmado_por) values (${lit(u.corpo.id)}, 'a', ${lit(conta)}, 'confirmada', ${lit(u.corpo.id)});
      insert into public.acessos (pessoa_id, sistema_id, papel, concedido_por) values (${lit(u.corpo.id)}, 'a', 'jogador', ${lit(u.corpo.id)})`);
    return { id: u.corpo.id, nick, senha };
  }
  /** Acorda o vigia do Hub até os avisos dele fazerem efeito no sistema. Devolve os segundos, ou nulo. */
  async function entregar(pronto: () => Promise<boolean>, limiteS = 90): Promise<number | null> {
    const t0 = Date.now();
    while ((Date.now() - t0) / 1000 < limiteS) {
      const r = await fetch(`${m.hub.web}/vigia`, { method: "POST", headers: { authorization: `Bearer ${m.segredoDoVigia}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(60_000) }).catch(() => null);
      if (r) await r.arrayBuffer();
      if (await pronto()) return Math.round((Date.now() - t0) / 100) / 10;
      await m.dormir(2);
    }
    return null;
  }
  const estado = async (conta: string) => (await m.linhas<{ ativo: boolean; banida: boolean }>("sistema", `select e.ativo, coalesce(u.banned_until > now(), false) as banida from ${HUB}.hub_estado e join auth.users u on u.id = e.user_id where e.user_id = ${lit(conta)}`))[0];
  const situacao = async (conta: string) => String((await banco.rpc<string>("situacao_da_conta", { p_user: conta })).corpo);
  async function entrarNoHub(p: Pessoa): Promise<Navegador> {
    const nav = new Navegador();
    const v = await nav.ir(`${m.hub.web}/login`, { metodo: "POST", formulario: { nick: p.nick, senha: p.senha, next: "/" } });
    if (v.status !== 200 || v.url.includes("/login")) throw new Error(`${p.nick} não entrou no Hub (${v.status})`);
    return nav;
  }
  async function criarSenha(nav: Navegador, p: Pessoa): Promise<void> {
    const senha = nova();
    const v = await nav.ir(`${m.hub.web}/trocar-senha`, { metodo: "POST", formulario: { senha, repetir: senha, next: "/" } });
    if (v.status !== 200 || !v.texto.includes('id="feito"')) throw new Error(`${p.nick} não criou a senha no Hub (${v.status})`);
    p.senha = senha;
  }
  /**
   * Do Auth do sistema ao Hub e de volta, até a sessão nova. `sessao`: a de quem está ligando a conta; sem ela, é o botão de entrar.
   * `direto`: a pessoa aprova na API do Auth do Hub, sem passar pela página dele, que barraria antes. É como se mede o banco do sistema.
   */
  async function pelaIdaAoHub(nav: Navegador, sessao?: string, direto?: Pessoa): Promise<Entrada> {
    const p = novoPkce();
    let url = auth.urlProvedor(PROVEDOR_HUB, VOLTA, p.desafio);
    if (sessao) {
      const r = await auth.urlLigar(sessao, PROVEDOR_HUB, VOLTA, p.desafio);
      if (!r.ok || !r.corpo.url) return { tokens: null, recusa: `pedido da ligação: ${r.status} ${JSON.stringify(r.corpo).slice(0, 200)}` };
      url = r.corpo.url;
    }
    let v = await nav.ir(url, { pararEm: (d) => d.startsWith(VOLTA) || (direto !== undefined && d.includes("/oauth/consent")) });
    if (direto && v.destino?.includes("/oauth/consent")) {
      const hubAuth = new Auth(m.hub.api, m.hub.anon);
      const s = await hubAuth.senha(`${direto.nick}@${DOMINIO_INTERNO}`, direto.senha);
      if (!s.ok) throw new Error(`${direto.nick} não entrou no Auth do Hub (${s.status})`);
      const id = new URL(v.destino).searchParams.get("authorization_id") ?? "";
      const d = await hubAuth.detalhesDaAutorizacao(s.corpo.access_token, id);
      const para = d.corpo?.redirect_url ?? (await hubAuth.consentir(s.corpo.access_token, id, "approve")).corpo?.redirect_url;
      if (!para) throw new Error(`a aprovação direta no Hub não andou (${d.status})`);
      v = await nav.ir(para, { pararEm: (x) => x.startsWith(VOLTA) });
    }
    if (!v.destino) throw new Error(`a ida ao Hub parou em ${v.url.split("?")[0]} (${v.status}), sem voltar ao sistema`);
    const q = new URL(v.destino).searchParams;
    const codigo = q.get("code");
    if (!codigo) return { tokens: null, recusa: `volta do Hub: ${q.get("error_code") ?? q.get("error") ?? ""} ${q.get("error_description") ?? ""}` };
    const t = await auth.trocarCodigo(codigo, p.verificador);
    return t.ok ? { tokens: t.corpo, recusa: null } : { tokens: null, recusa: `troca do código: ${t.status} ${JSON.stringify(t.corpo).slice(0, 200)}` };
  }
  /** O banco recusou a identidade? O Auth troca a mensagem por uma dele; então pergunta-se ao banco, sem deixar rastro. */
  async function bancoRecusa(conta: string, sub: string): Promise<boolean> {
    try {
      await m.fazer("sistema", `begin; insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at) values (${lit(sub)}, ${lit(conta)}, 'custom:hub', '{}'::jsonb, now(), now()); rollback;`);
      return false;
    } catch (e) {
      return texto(e).includes(MSG_GATILHO_IDENTIDADE);
    }
  }
  const quantas = async () => (await m.linhas<{ contas: number; ligadas: number }>("sistema", "select (select count(*)::int from auth.users) as contas, (select count(*)::int from auth.identities where provider = 'custom:hub') as ligadas"))[0]!;

  // ------------------------------------------------------------------------------------------------------- as fotos

  const estrutura = async () => (await m.linhas<{ x: string }>("sistema", SQL_DA_ESTRUTURA)).map((l) => l.x);
  const dados = async () => (await m.linhas<{ h: string }>("sistema", "select (select md5(coalesce(string_agg(s::text, '|' order by s::text), '')) from public.socios s) || (select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) from public.treinos t) as h"))[0]!.h;
  /** O que há numa lista e não na outra, contando repetidos. */
  const diferenca = (a: string[], b: string[]) => {
    const resto = [...b];
    return a.filter((x) => {
      const i = resto.indexOf(x);
      if (i >= 0) resto.splice(i, 1);
      return i < 0;
    });
  };

  // ================================================================================================= o sistema já em uso

  const abertas = {} as Record<Jeito, Conta>;
  const vizinhas = {} as Record<Jeito, Conta>;
  const antes = { dias: {} as Record<Jeito, unknown>, sessoes: [] as { quem: string; t: Tokens }[], estrutura: [] as string[], dados: "" };
  let contaDaOutra: Conta;

  async function criarConta(jeito: Jeito, quem: string): Promise<Conta> {
    const email = `${quem}@${jeito === "clube" ? DOMINIO_INTERNO : "correio.test"}`;
    if (jeito === "painel") {
      const t = deu(await peloLink(email), quem); // nasce como nasce no ar: pedindo o link
      return { jeito, id: String(declaracoes(t.access_token).sub), email, senha: null };
    }
    const senha = nova();
    const u = await admin.criarUsuario({ email, password: senha, email_confirm: true });
    if (!u.ok || !u.corpo.id) throw new Error(`a conta ${quem} não foi criada (${u.status}): ${JSON.stringify(u.corpo).slice(0, 200)}`);
    return { jeito, id: u.corpo.id, email, senha };
  }
  const osDias = async () => {
    const d = {} as Record<Jeito, unknown>;
    for (const j of JEITOS) d[j] = await umDia(vizinhas[j]);
    return d;
  };
  /** Os três dias comuns, comparados com os de antes de instalar. */
  async function igualAntes(id: string, comSessoes: boolean): Promise<void> {
    const agora = await osDias();
    const provas: Record<string, boolean> = {};
    for (const j of JEITOS) provas[`${j}: o dia comum é o mesmo`] = JSON.stringify(agora[j]) === JSON.stringify(antes.dias[j]);
    if (comSessoes) {
      for (const s of antes.sessoes) {
        const r = await renovar(s.t);
        const le = r.tokens ? await ler(r.tokens.access_token) : [];
        provas[`${s.quem}: a sessão de antes renova e lê`] = le.length === 1;
        if (r.tokens) s.t = r.tokens;
      }
    }
    const mudou = JEITOS.filter((j) => JSON.stringify(agora[j]) !== JSON.stringify(antes.dias[j]));
    conferir(id, provas, mudou.length > 0 ? { antes: antes.dias, agora } : { dia: agora.painel });
  }

  let pronto = false;
  try {
    console.log("== o sistema inventado, já em uso");
    await m.arquivo("ensaio-padrao/sistema-inventado.sql");
    const nomes: Record<Jeito, [string, string]> = { clube: ["caio_clube", "cida_clube"], liga: ["lia_liga", "luca_liga"], painel: ["pia_painel", "paulo_painel"] };
    for (const j of JEITOS) {
      abertas[j] = await criarConta(j, nomes[j][0]);
      vizinhas[j] = await criarConta(j, nomes[j][1]);
    }
    contaDaOutra = await criarConta("liga", "olga_outra");
    antes.dias = await osDias();
    // Só as que não vivem o dia comum: trocar a senha encerra, no Auth, as outras sessões da pessoa.
    for (const j of JEITOS) antes.sessoes.push({ quem: abertas[j].email.split("@")[0]!, t: deu(await deSempre(abertas[j]), abertas[j].email) });
    // Reiniciar é como o ensaio liga o gancho. Aqui, sem mudar nada, só para saber que reiniciar não derruba ninguém.
    await m.configurar({ gancho: false, exposto: false });
    for (const s of antes.sessoes) if ((await ler(deu(await renovar(s.t).then((r) => ((s.t = r.tokens ?? s.t), r)), s.quem).access_token)).length !== 1) throw new Error("reiniciar o Supabase, sozinho, já derruba uma sessão");
    antes.estrutura = await estrutura();
    antes.dados = await dados();
    pronto = true;
  } catch (e) {
    const motivo = `o sistema inventado não ficou pronto: ${texto(e)}`;
    console.error(motivo);
    for (const i of Object.keys(ITENS)) registrar(i, "nao_rodou", motivo);
  }
  if (!pronto) return [...feitos.values()];

  // =========================================================================================================== etapas

  await etapa("diagnóstico", ["10.diagnostico", "10.sem_dado"], [], async () => {
    const l = await m.arquivo("padrao/1-diagnostico.sql");
    const papel = (await m.linhas<{ u: string; s: boolean }>("sistema", "select current_user as u, (select rolsuper from pg_roles where rolname = current_user) as s"))[0]!;
    const depois = await estrutura();
    const impedem = l.filter((x) => x[3] === "nao_serve" && x[1] !== "RESUMO");
    // As três extensões são só do vigia, que este ensaio não liga. Faltando só elas, o resto foi medido: parcial, e diz.
    const soExtensoes = impedem.length === 1 && impedem[0]![2] === "extensoes";
    const provas = { "veio a tabela inteira": l.length > 30 && l.length < 100, "nenhum impedimento": impedem.length === 0 || soExtensoes, "nenhum item ficou sem ver": !l.some((x) => x[4]?.includes("não consegui ver")), "não criou nada": diferenca(depois, antes.estrutura).length === 0, "o papel não é superusuário": !papel.s };
    const medido = { papel: papel.u, linhas: l.map((x) => x.slice(1, 5)) };
    if (soExtensoes && Object.values(provas).every(Boolean)) registrar("10.diagnostico", "parcial", "este Supabase não tem alguma das extensões do vigia; o resto está certo", { provas, medido });
    else conferir("10.diagnostico", provas, medido);
    const tudo = JSON.stringify(l);
    const valores = await m.linhas<{ v: string }>("sistema", "select v from (select id::text v from auth.users union select email from auth.users union select split_part(email, '@', 1) from auth.users union select split_part(email, '@', 2) from auth.users union select encrypted_password from auth.users union select id::text from auth.sessions) x where coalesce(v, '') <> ''");
    conferir("10.sem_dado", { "havia o que vazar": valores.length > 20, "nenhum valor das contas aparece": !valores.some((x) => tudo.includes(x.v)), "nem o texto de uma linha": !tudo.includes("treino de ") }, { valores_procurados: valores.length });
  });

  await etapa("instalar", ["2.ocupado", "2.gente_entrando", "2.instala", "3.sem_gancho"], [], async () => {
    if (!m.segurarContas) registrar("2.ocupado", "nao_rodou", "esta máquina só tem uma conexão com o banco");
    else {
      const preso = m.segurarContas(10);
      await m.dormir(2);
      const erro = await m.arquivo("padrao/2-instalar.sql").then(() => "instalou", texto);
      await preso;
      conferir("2.ocupado", { "parou e disse que o banco está ocupado": erro.includes("o banco está ocupado"), "não deixou resto": diferenca(await estrutura(), antes.estrutura).length === 0 }, { erro });
    }
    // Gente entrando sem parar enquanto o arquivo roda. Só com mais de uma conexão isso mede alguma coisa.
    let fim = false;
    const entradas = { certas: 0, erradas: [] as string[] };
    const c = vizinhas.liga;
    const entrando = (async () => {
      while (!fim) {
        const e = await comSenha(c.email, c.senha!);
        if (e.tokens) entradas.certas++;
        else entradas.erradas.push(e.recusa);
      }
    })();
    const t0 = Date.now();
    let erro: string | null = null;
    try {
      await m.arquivo("padrao/2-instalar.sql");
    } catch (e) {
      erro = texto(e);
    }
    const levou = Date.now() - t0;
    fim = true;
    await entrando;
    const depoisEntra = (await comSenha(c.email, c.senha!)).tokens !== null;
    if (!m.segurarContas) registrar("2.gente_entrando", "nao_rodou", "esta máquina só tem uma conexão com o banco");
    else if (erro !== null || !depoisEntra) registrar("2.gente_entrando", "falhou", erro ? `a instalação parou: ${erro}` : "depois de instalar, a mesma pessoa não entra", { levou_ms: levou, entradas });
    else if (entradas.erradas.length > 0) registrar("2.gente_entrando", "parcial", `${entradas.erradas.length} entrada(s) recusada(s) durante a instalação; repetir funcionou. É o que o LEIA avisa`, { levou_ms: levou, entradas });
    else registrar("2.gente_entrando", "passou", undefined, { levou_ms: levou, entradas });
    if (erro !== null) await m.arquivo("padrao/2-instalar.sql"); // sem ninguém entrando: o resto do ensaio ainda mede

    const agora = await estrutura();
    const papel = (await m.linhas<{ u: string; s: boolean }>("sistema", "select current_user as u, (select rolsuper from pg_roles where rolname = current_user) as s"))[0]!;
    const sobra = diferenca(agora, antes.estrutura).filter((x) => !ehDoPacote(x));
    const sumiu = diferenca(antes.estrutura, agora);
    conferir("2.instala", { "o papel não é superusuário": !papel.s, "as proteções estão de pé": (await m.linhas<{ s: string }>("sistema", `select ${HUB}.situacao_das_protecoes() as s`))[0]!.s === "de_pe", "nada do que era do sistema sumiu ou mudou": sumiu.length === 0, "só entrou o que é do pacote": sobra.length === 0, "os dados são os mesmos": (await dados()) === antes.dados }, { papel: papel.u, sumiu: sumiu.slice(0, 5), sobra: sobra.slice(0, 5) });
    await m.fazer("sistema", `select ${HUB}.configurar('a', ${lit(DOMINIO_INTERNO)}, 'coluna', 'public.socios', 'id', 'nome')`);
    await igualAntes("3.sem_gancho", true);
  });

  type LinhaDoSeco = { jeito: string; ensaiadas: number; passariam: number; mudariam: number | null; negadas: number | null; veredito: string };
  const seco = () => m.linhas<LinhaDoSeco>("sistema", `select * from ${HUB}.ensaio_a_seco()`);
  await etapa("ensaio a seco e gancho", ["4.seco", "1.gancho", "4.bate", "3.com_gancho"], ["2.instala"], async () => {
    const r = await seco();
    conferir("4.seco", { "pode ligar": r.at(-1)?.veredito === "pode ligar", "ensaiou senha, link e renovação": ["password", "magiclink", "token_refresh"].every((j) => r.some((l) => l.jeito === j && Number(l.ensaiadas) > 0)) }, r);
    if (r.at(-1)?.veredito !== "pode ligar") throw new Error("o ensaio a seco não deixou ligar o gancho");
    await m.configurar({ gancho: true, exposto: false });
    // Para saber que é a função de hub_login que o Auth chama: troca-se o corpo dela por um que nega só a senha, com uma frase nossa.
    const original = (await m.linhas<{ d: string }>("sistema", `select pg_get_functiondef('${HUB}.gancho_token(jsonb)'::regprocedure) as d`))[0]!.d;
    const [frase, c] = [`recusa do ensaio ${randomUUID().slice(0, 8)}`, vizinhas.clube];
    const antesDaTroca = await comSenha(c.email, c.senha!);
    let negou: Entrada, link: Entrada, r2: LinhaDoSeco[];
    try {
      await m.fazer("sistema", `create or replace function ${HUB}.gancho_token(event jsonb) returns jsonb language sql stable security definer set search_path = ${HUB}, pg_temp as $$ select case when event ->> 'authentication_method' = 'password' then jsonb_build_object('error', jsonb_build_object('http_code', 403, 'message', ${lit(frase)})) else jsonb_build_object('claims', event -> 'claims') end $$`);
      negou = await comSenha(c.email, c.senha!);
      link = await peloLink(c.email);
      r2 = await seco();
    } finally {
      await m.fazer("sistema", original);
    }
    const depois = await comSenha(c.email, c.senha!);
    conferir("1.gancho", { "controle: entrava antes": antesDaTroca.tokens !== null, "a recusa traz a frase escrita na função": negou.recusa?.includes(frase) === true, "controle: pelo link, que a função deixa, entra": link.tokens !== null, "controle: com a função de volta, entra": depois.tokens !== null }, { recusa: negou.recusa });
    const de = (l: LinhaDoSeco[], j: string) => l.find((x) => x.jeito === j);
    conferir("4.bate", { "com o gancho que nega a senha, o ensaio diz NÃO LIGUE": r2.at(-1)?.veredito.startsWith("NÃO LIGUE") === true, "e aponta só a senha": Number(de(r2, "password")?.negadas) === Number(de(r2, "password")?.ensaiadas) && Number(de(r2, "magiclink")?.negadas) === 0, "o Auth nega a senha e deixa o link, igual": negou.tokens === null && link.tokens !== null, "de volta, os dois dizem que pode": (await seco()).at(-1)?.veredito === "pode ligar" && depois.tokens !== null }, r2);
    await igualAntes("3.com_gancho", true);
  });

  await etapa("a trava", ["2.trava", "3.com_trava", "3.conta_nova"], ["1.gancho"], async () => {
    const postas: string[] = [];
    for (const t of ["public.socios", "public.treinos"]) postas.push((await m.linhas<{ r: string }>("sistema", `select ${HUB}.por_trava('${t}') as r`))[0]!.r);
    const lista = await m.linhas<{ tabela: string; situacao: string }>("sistema", `select * from ${HUB}.travas()`);
    conferir("2.trava", { "as duas foram postas": postas.every((p) => p === "posta"), "a lista mostra as duas": lista.filter((l) => l.situacao === "com_trava").length === 2 }, lista);
    await igualAntes("3.com_trava", true);
    const a = await quantas();
    const e = await peloLink("nadia_nova@correio.test");
    const le = e.tokens ? await ler(e.tokens.access_token) : [];
    conferir("3.conta_nova", { "entrou": e.tokens !== null, "nasceu uma conta": (await quantas()).contas === a.contas + 1, "lê o que é dela": le.length === 1 && le[0]!.includes("nadia_nova") }, { recusa: e.recusa });
  });

  await etapa("a API", ["5.api"], ["2.instala"], async () => {
    const chamar = async (chave: string, bearer?: string) => (await new Dados(m.sistema.api, chave, bearer, HUB).rpc<string>("situacao_da_conta", { p_user: vizinhas.liga.id })).status;
    const fechada = await chamar(m.sistema.servico);
    await m.configurar({ gancho: true, exposto: true });
    const s = await banco.rpc<string>("situacao_da_conta", { p_user: vizinhas.liga.id });
    const logada = deu(await comSenha(vizinhas.liga.email, vizinhas.liga.senha!), "a vizinha").access_token;
    const [anonima, dela] = [await chamar(m.sistema.anon), await chamar(m.sistema.anon, logada)];
    const painel = await banco.rpc("configurar", { p_sistema: "x", p_dominio_do_hub: "x.test", p_nome_vem_de: "email" });
    const oDela = await new Dados(m.sistema.api, m.sistema.anon, logada, HUB).rpc<boolean>("acesso_valido", {});
    conferir("5.api", { "antes de expor, a API recusa o esquema": fechada === 406, "exposto, a chave do servidor chama": s.ok && s.corpo === "nao_liberado", "sem login, recusa": [401, 403, 404].includes(anonima), "logada, recusa": [401, 403, 404].includes(dela), "controle: logada, chama a que é para ela": oDela.ok && oDela.corpo === true, "o que é só do painel, nem a chave do servidor": !painel.ok }, { antes: fechada, servidor: s.status, anonima, logada: dela, so_do_painel: painel.status });
  });

  // ------------------------------------------------------------------------------------------------------ com o Hub

  const pessoas = {} as Record<Jeito, Pessoa>;
  const navs = {} as Record<Jeito, Navegador>;
  let tentativa: { recusa: string | null; banco: boolean; ligadas: number } | null = null;
  let semTentativa = "a tentativa não chegou a ser feita";
  await etapa("o Hub cadastrado, e ninguém aberto", ["6.botao_fechado"], ["1.gancho", "5.api"], async () => {
    await new Promise<void>((ok, nao) => servidor.servidor.once("error", nao).listen(m.portaDoSistema, "127.0.0.1", ok));
    const c = await m.cadastrarHub();
    if (!c.ok) throw new Error(`o Auth não aceitou o Hub como provedor (${c.status}): ${c.mensagem}`);
    // Ela tem acesso ao sistema, e uma conta nele que ninguém abriu: o Hub a deixa passar, e quem tem de segurar é o banco daqui.
    const outra = await noHub("olga_outra", contaDaOutra.id);
    const nav = await entrarNoHub(outra);
    await criarSenha(nav, outra);
    const a = await quantas();
    const pagina = await pelaIdaAoHub(nav).then((r) => (r.tokens ? "deixou passar" : `recusou: ${r.recusa}`), (x: unknown) => `barrou antes (${texto(x)})`);
    const e = await pelaIdaAoHub(nav, undefined, outra);
    const d = await quantas();
    conferir("6.botao_fechado", { "a página do Hub já barra": pagina !== "deixou passar", "não saiu token": e.tokens === null, "nenhuma conta nasceu": d.contas === a.contas, "nenhuma ligação nasceu": d.ligadas === 0, "o banco recusa essa identidade na conta dela": await bancoRecusa(contaDaOutra.id, outra.id), "ela segue entrando como sempre": (await deSempre(contaDaOutra)).tokens !== null }, { pagina, recusa: e.recusa, observacao: "o controle são os itens 6.clube, 6.liga e 6.painel: o mesmo caminho, com a conta aberta" });
    // Antes de a dona ligar a conta. Se isto quebrar, só o 6.errada fica sem medida.
    await etapaErrada(nav, outra).catch((x: unknown) => void (semTentativa = `a tentativa parou: ${texto(x)}`));
  });
  /** Quem tem a sessão da conta aberta (soube a senha, ou pegou o link) tenta ligar nela a própria pessoa do Hub. Registrado em 6.errada. */
  async function etapaErrada(nav: Navegador, outra: Pessoa): Promise<void> {
    const alvo = abertas.liga;
    pessoas.liga = await noHub("lia_liga", alvo.id);
    if ((await entregar(async () => (await estado(alvo.id))?.ativo === true)) === null) throw new Error("o aviso do Hub não chegou ao sistema em 90 segundos");
    const l = await banco.rpc<string>("liberar_para_o_hub", { p_user: alvo.id });
    if (l.corpo !== "liberado") throw new Error(`a conta não foi aberta: ${JSON.stringify(l.corpo)}`);
    const e = await pelaIdaAoHub(nav, deu(await deSempre(alvo), alvo.email).access_token, outra);
    tentativa = { recusa: e.recusa, banco: await bancoRecusa(alvo.id, outra.id), ligadas: (await quantas()).ligadas };
  }

  /** Uma pessoa do começo ao fim: aberta, liga, cria a senha, vira, lê, e entra de novo. */
  async function virar(j: Jeito): Promise<void> {
    const c = abertas[j];
    const p = (pessoas[j] ??= await noHub(c.email.split("@")[0]!, c.id));
    if ((await entregar(async () => (await estado(c.id))?.ativo === true)) === null) throw new Error("o aviso do Hub não chegou ao sistema em 90 segundos");
    const aberta = (await banco.rpc<string>("liberar_para_o_hub", { p_user: c.id })).corpo;
    const antiga = deu(await deSempre(c), c.email); // aberta, ainda entra como sempre
    const dadosDela = await ler(antiga.access_token);
    const nav = (navs[j] = await entrarNoHub(p));
    await criarSenha(nav, p);
    // Com o e-mail interno igual ao do Hub, basta o botão. Nos outros, ela liga já logada.
    const e = await pelaIdaAoHub(nav, j === "clube" ? undefined : antiga.access_token);
    const fim = e.tokens ? await servidor.conferirEntrada(e.tokens.access_token) : "não entrou";
    const le = e.tokens ? await ler(e.tokens.access_token) : [];
    const renovou = e.tokens ? await renovar(e.tokens) : null;
    const denovo = await pelaIdaAoHub(nav);
    const fimDeNovo = denovo.tokens ? await servidor.conferirEntrada(denovo.tokens.access_token) : "não entrou";
    const comoAntes = j === "painel" ? await peloLink(c.email) : await comSenha(c.email, c.senha!);
    const comALink = await peloLink(c.email, true);
    conferir(`6.${j}`, {
      "foi aberta": aberta === "liberado",
      "controle: aberta e sem virar, lia como sempre": dadosDela.length === 1,
      "ligou e virou": fim === "virou",
      "lê os mesmos dados": le.length === 1 && le[0] === dadosDela[0],
      "a sessão do Hub renova e lê": renovou?.tokens != null && (await ler(renovou.tokens.access_token)).length === 1,
      "a sessão antiga não lê mais": (await ler(antiga.access_token)).length === 0,
      "nem renova": (await renovar(antiga)).tokens === null,
      "a entrada de sempre se fecha para ela": comoAntes.tokens === null && comALink.tokens === null,
      "na segunda vez, entra direto pelo botão e lê": fimDeNovo === "ja_virou" && denovo.tokens !== null && (await ler(denovo.tokens.access_token)).length === 1,
    }, { fim, fimDeNovo, recusa: e.recusa, recusa_de_sempre: comoAntes.recusa, recusa_do_link: comALink.recusa, metodos: e.tokens ? metodos(e.tokens.access_token) : null });
  }
  for (const j of ["liga", "clube", "painel"] as const) await etapa(`${j}: ligar e virar`, [`6.${j}`], ["6.botao_fechado"], () => virar(j));

  await etapa("a pessoa errada", ["6.errada"], ["6.liga"], async () => {
    if (!tentativa) throw new Error(semTentativa);
    conferir("6.errada", { "não saiu token": tentativa.recusa !== null, "nenhuma ligação nasceu": tentativa.ligadas === 0, "o banco recusa essa identidade nessa conta": tentativa.banco, "controle: a dona da conta ligou pelo mesmo caminho": feitos.get("6.liga")!.estado === "passou" }, tentativa);
  });
  const viradas = () => JEITOS.filter((j) => feitos.get(`6.${j}`)?.estado === "passou");
  await etapa("as vizinhas", ["6.vizinhas"], ["6.botao_fechado"], () => igualAntes("6.vizinhas", false));

  /** O que a página do sistema faz a cada minuto por quem está dentro. */
  const conferirAgora = async (j: Jeito) => {
    const r = await servidor.sincronizar(pessoas[j].id, "consulta");
    if (!r.hubRespondeu || r.erro) throw new Error(`a consulta ao Hub falhou: ${r.erro ?? "sem resposta"}`);
  };
  const peloBotao = async (j: Jeito) => {
    const e = await pelaIdaAoHub(navs[j]);
    return { e, fim: e.tokens ? await servidor.conferirEntrada(e.tokens.access_token) : "não entrou" };
  };

  await etapa("a reserva", ["6.reserva"], ["6.liga"], async () => {
    const reserva = async (ligado: boolean) => {
      const r = await banco.mudar("hub_reserva", "id=eq.true", { ligado, motivo: "manual", desde: ligado ? new Date().toISOString() : null, expira_em: ligado ? new Date(Date.now() + 3600_000).toISOString() : null });
      if (!r.ok || r.corpo.length !== 1) throw new Error(`a reserva não mudou (${r.status})`);
    };
    const provas: Record<string, boolean> = {};
    const medido: Record<string, unknown> = {};
    const dentro: { nome: string; t: Tokens }[] = [];
    await reserva(true);
    try {
      for (const j of viradas()) {
        await conferirAgora(j);
        const c = abertas[j];
        const jeitos: [string, Entrada][] = c.senha === null ? [["pelo link", await peloLink(c.email)], ["pelo link, com PKCE", await peloLink(c.email, true)]] : [["com a senha nova", await comSenha(c.email, pessoas[j].senha)]];
        for (const [n, e] of jeitos) {
          provas[`${j}, ${n}: entra e lê`] = e.tokens !== null && (await ler(e.tokens.access_token)).length === 1;
          medido[`${j}, ${n}`] = e.tokens ? metodos(e.tokens.access_token) : e.recusa;
          if (e.tokens) dentro.push({ nome: `${j}, ${n}`, t: e.tokens });
        }
        if (c.senha !== null) provas[`${j}: a senha velha não entra`] = (await comSenha(c.email, c.senha)).tokens === null;
      }
    } finally {
      await reserva(false);
    }
    for (const d of dentro) provas[`${d.nome}: desligada a reserva, não lê nem renova`] = (await ler(d.t.access_token)).length === 0 && (await renovar(d.t)).tokens === null;
    for (const j of viradas()) provas[`${j}: desligada a reserva, não entra`] = (abertas[j].senha === null ? await peloLink(abertas[j].email) : await comSenha(abertas[j].email, pessoas[j].senha)).tokens === null;
    conferir("6.reserva", provas, medido);
  });

  await etapa("retirar e devolver", ["7.retirada"], ["6.liga"], async () => {
    const j: Jeito = viradas().includes("painel") ? "painel" : "liga";
    const [c, p] = [abertas[j], pessoas[j]];
    const { e, fim } = await peloBotao(j);
    if (!e.tokens) throw new Error(`ela não entrou antes da retirada: ${e.recusa}`);
    const lia = (await ler(e.tokens.access_token)).length === 1;
    await m.fazer("hub", `delete from public.acessos where pessoa_id = ${lit(p.id)} and sistema_id = 'a'`);
    const cortou = await entregar(async () => (await ler(e.tokens!.access_token)).length === 0);
    const provas: Record<string, boolean> = {
      "controle: lia antes": lia && fim === "ja_virou",
      "parou de ler em até 5 minutos": cortou !== null,
      "não renova": (await renovar(e.tokens)).tokens === null,
      "não entra pelo jeito de sempre": (await deSempre(c)).tokens === null,
      "não entra pelo Hub": await pelaIdaAoHub(navs[j]).then((r) => r.tokens === null, () => true),
      "ficou bloqueada na conta do Auth": (await estado(c.id))?.banida === true,
      "a vizinha segue lendo": (await ler(deu(await deSempre(vizinhas[j]), "a vizinha").access_token)).length === 1,
    };
    await m.fazer("hub", `insert into public.acessos (pessoa_id, sistema_id, papel, concedido_por) values (${lit(p.id)}, 'a', 'jogador', ${lit(p.id)})`);
    const voltou = await entregar(async () => { const s = await estado(c.id); return s?.ativo === true && !s.banida; });
    const denovo = await peloBotao(j);
    provas["devolvida, entra pelo Hub e lê"] = voltou !== null && denovo.e.tokens !== null && (await ler(denovo.e.tokens.access_token)).length === 1;
    conferir("7.retirada", provas, { quem: j, cortou_em_s: cortou, voltou_em_s: voltou });
  });

  await etapa("emergência e repor", ["8.emergencia", "8.repor"], ["6.liga"], async () => {
    const situacaoDosGatilhos = async () => (await m.linhas<{ s: string }>("sistema", `select ${HUB}.situacao_das_protecoes() as s`))[0]!.s;
    await m.configurar({ gancho: false, exposto: true });
    const saiu = await m.descadastrarHub();
    let papelTirou = true;
    let erro = "";
    try {
      await m.fazer("sistema", blocoDoLeia("drop trigger"));
    } catch (e) {
      [papelTirou, erro] = [false, texto(e)];
      await m.fazerComoDono(blocoDoLeia("drop trigger")); // o ensaio segue, e o item sai "falhou"
    }
    const caida = await situacaoDosGatilhos();
    const dias = await osDias();
    conferir("8.emergencia", { "o Hub foi descadastrado": saiu >= 200 && saiu < 300, "o papel do painel tirou os gatilhos": papelTirou, "o banco percebe que caíram": caida === "caida", "quem não foi aberta vive o dia comum": JSON.stringify(dias) === JSON.stringify(antes.dias) }, { descadastro: saiu, erro });

    await m.fazer("sistema", blocoDoLeia("create trigger"));
    const volta = await situacaoDosGatilhos();
    await m.configurar({ gancho: true, exposto: true });
    const c = await m.cadastrarHub();
    if (!c.ok) throw new Error(`o Hub não pôde ser cadastrado de novo (${c.status}): ${c.mensagem}`);
    await conferirAgora("liga");
    const cedo = await pelaIdaAoHub(navs.liga);
    const sempre = await deSempre(vizinhas.clube);
    await m.fazer("sistema", `update ${HUB}.hub_protecao set valendo_desde = now() - interval '7 minutes'`);
    const depois = await peloBotao("liga");
    conferir("8.repor", { "a volta fica anotada": volta === "voltou_ha_pouco", "antes de 6 minutos, a entrada pelo Hub é recusada, e diz por quê": cedo.recusa?.includes(MSG_S2_SEM_PROTECAO) === true, "o login de sempre não espera": sempre.tokens !== null, "passados os 6 minutos, entra pelo Hub e lê": depois.e.tokens !== null && (await ler(depois.e.tokens.access_token)).length === 1 }, { volta, cedo: cedo.recusa, depois: depois.fim, observacao: "os 6 minutos foram adiantados no banco; a espera de verdade já foi vista na prova hospedada" });
  });

  await etapa("desinstalar", ["9.desinstala", "9.volta"], ["2.instala"], async () => {
    const abertasAgora = (await m.linhas<{ user_id: string }>("sistema", `select user_id from ${HUB}.pessoas_no_grupo()`)).map((l) => l.user_id);
    const saidas: string[] = [];
    for (const u of abertasAgora) saidas.push((await m.linhas<{ r: string }>("sistema", `select ${HUB}.tirar_do_grupo(${lit(u)}, 'ativa') as r`))[0]!.r);
    await m.descadastrarHub();
    await m.fazer("sistema", `update ${HUB}.hub_convivencia set mudou_em = now() - interval '2 hours', saiu_em = saiu_em - interval '2 hours'; update ${HUB}.hub_bloqueio set desde = now() - interval '2 hours'`);
    const semDizer = await m.arquivo("padrao/3-desinstalar.sql").then(() => "desinstalou", texto);
    await m.configurar({ gancho: false, exposto: false });
    const SIM = "set hub.gancho_desligado = 'sim'";
    let erro = "";
    try {
      await m.arquivo("padrao/3-desinstalar.sql", SIM);
      await m.arquivo("padrao/4-apagar-o-que-sobrou.sql", SIM);
    } catch (e) {
      erro = texto(e);
    }
    const agora = await estrutura();
    const [sumiu, sobrou] = [diferenca(antes.estrutura, agora), diferenca(agora, antes.estrutura)];
    // As contas que nasceram no meio do ensaio têm a linha delas: compara-se o que havia antes.
    const donas = [...Object.values(abertas), ...Object.values(vizinhas), contaDaOutra].map((c) => lit(c.id)).join(",");
    const linhas = (await m.linhas<{ n: number }>("sistema", `select count(*)::int as n from public.treinos where dono in (${donas})`))[0]!.n;
    conferir("9.desinstala", { "todas saíram do grupo com login": saidas.every((s) => s === "login_de_sempre"), "sem dizer que o gancho está desligado, ele para": semDizer.includes("DESINSTALAÇÃO PARADA"), "o papel do painel desinstalou": erro === "", "nada do que era do sistema sumiu ou mudou": sumiu.length === 0, "não sobrou nada nosso": sobrou.length === 0, "os dados continuam lá": linhas === 7 }, { erro, saidas, sumiu: sumiu.slice(0, 5), sobrou: sobrou.slice(0, 5) });
    if (erro) throw new Error(`a desinstalação parou: ${erro}`);
    const provas: Record<string, boolean> = {};
    for (const j of JEITOS) {
      const virou = abertasAgora.includes(abertas[j].id) && viradas().includes(j) && abertas[j].senha !== null;
      const e = virou ? await comSenha(abertas[j].email, pessoas[j].senha) : await deSempre(abertas[j]);
      provas[`${j}: quem esteve aberta entra e lê`] = e.tokens !== null && (await ler(e.tokens.access_token)).length === 1;
    }
    const dias = await osDias();
    provas["quem nunca foi aberta vive o dia comum"] = JSON.stringify(dias) === JSON.stringify(antes.dias);
    conferir("9.volta", provas);
  });

  servidor.servidor.close();
  for (const id of Object.keys(ITENS)) if (!feitos.has(id)) registrar(id, "nao_rodou", "o item não rodou");
  return Object.keys(ITENS).map((id) => feitos.get(id)!);
}

const NOME: Record<Estado, string> = { passou: "passou", falhou: "**FALHOU**", parcial: "parcial", nao_rodou: "**não rodou**" };
/** O resumo para ler, e se a execução fica verde: só com tudo em "passou" ou "parcial". */
export function relatorio(r: Resultado[]): { texto: string; saida: number } {
  const conta = (e: Estado) => r.filter((x) => x.estado === e).length;
  const linhas = [
    "# Ensaio do pacote de `padrao/`",
    "",
    `${r.length} itens: ${conta("passou")} passaram, ${conta("parcial")} parciais, ${conta("falhou")} falharam, ${conta("nao_rodou")} não rodaram.`,
    "",
    "Supabase local, com o Auth de verdade. Um sistema inventado só, com contas dos três jeitos de entrar no mesmo banco. **Não mede:** o painel e o SQL Editor de um projeto hospedado, a trava em arquivos (Storage), o tempo real, a entrada social própria do sistema, nem muitas contas.",
    "",
    "| Item | Resultado | Observação |",
    "|---|---|---|",
    ...r.map((x) => `| ${x.id} · ${x.titulo} | ${NOME[x.estado]} | ${(x.motivo ?? "").replace(/\|/g, "/").replace(/\s+/g, " ")} |`),
  ];
  return { texto: `${linhas.join("\n")}\n`, saida: r.length > 0 && r.every((x) => x.estado === "passou" || x.estado === "parcial") ? 0 : 1 };
}
