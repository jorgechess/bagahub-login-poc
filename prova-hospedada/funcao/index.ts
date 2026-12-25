// Prova num Supabase hospedado, com UM projeto descartável e só dado inventado. Uma Edge Function só, dois papéis:
//
//   /falso/token, /falso/userinfo   um provedor de login de mentira, no lugar do Hub. Afirma quem o teste mandar
//   /rodar                          o roteiro: cria as contas, entra, tenta entrar errado e anota o que viu
//
// Por que aqui dentro: a função já recebe do Supabase as chaves do projeto. Ninguém precisa copiá-las para lugar
// nenhum. As senhas das contas são sorteadas aqui e ficam numa tabela do próprio projeto, que é apagado no fim.
//
// Só o banco do projeto dispara o roteiro (public.prova_rodar), com uma chave sorteada no banco. O provedor de
// mentira fica aberto na internet enquanto o projeto existir: quem o achasse só conseguiria entrar nas contas
// inventadas deste projeto. NUNCA publicar esta função num projeto de verdade.

export interface Ambiente {
  url: string;
  publica: string;
  secreta: string;
  /** Só para o ensaio: o relógio, em milissegundos. */
  agora?: () => number;
}
type Buscar = (url: string, init?: RequestInit) => Promise<Response>;
export type Estado = "passou" | "falhou" | "erro";
export type Etapa = "preparar" | "entrada" | "queda" | "volta" | "fim";
interface Resp {
  ok: boolean;
  status: number;
  // deno-lint-ignore no-explicit-any
  corpo: any;
  texto: string;
}

const PROVEDOR = "custom:hub";
/** Pessoas do Hub, inventadas: a dona da conta, a pessoa errada e a dona da conta ainda por ligar. */
export const PESSOAS = {
  dona: "11111111-1111-4111-8111-111111111111",
  errada: "22222222-2222-4222-8222-222222222222",
  nova: "33333333-3333-4333-8333-333333333333",
};
export const EMAIL_DONA = "dona_prova@contas.interno.test";
export const EMAIL_NOVA = "nova_prova@exemplo.test";
const CLIENTE = { id: "sistema-de-prova", segredo: "nao-e-segredo-provedor-de-mentira" };
export const MSG = {
  semProtecao: "a proteção das contas está desligada ou voltou há pouco",
  credencial: "não podem ser trocados agora",
  peloHub: "Entre pelo Hub",
  /** Do próprio Auth, quando o banco recusa a identidade. */
  identidade: "Error creating identity",
};

const json = (status: number, corpo: unknown) => new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });
const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sortear = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));
const erroDe = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function tratar(req: Request, amb: Ambiente, buscar: Buscar = fetch): Promise<Response> {
  const caminho = new URL(req.url).pathname;

  // ------------------------------------------------------------------------------- o provedor de mentira
  // O "código" e o "token" dizem quem é a pessoa: <identificador>|<e-mail>, em base64url. Não há o que proteger.
  if (caminho.endsWith("/falso/token")) {
    const f = new URLSearchParams(await req.text());
    return json(200, { access_token: f.get("code") ?? "", token_type: "bearer", expires_in: 300 });
  }
  if (caminho.endsWith("/falso/userinfo")) {
    const [sub, email] = atob((req.headers.get("authorization") ?? "").replace(/^Bearer /i, "").replace(/-/g, "+").replace(/_/g, "/")).split("|");
    if (!sub || !email) return json(401, { error: "invalid_token" });
    return json(200, { sub, email, email_verified: true });
  }
  if (!caminho.endsWith("/rodar") || req.method !== "POST") return json(404, { erro: "não existe" });

  // ------------------------------------------------------------------------------------------ o roteiro
  const p = new Roteiro(amb, buscar);
  const controle = await p.ler("prova_controle", "select=chave");
  if (!controle.ok || controle.corpo?.length !== 1 || req.headers.get("x-prova") !== controle.corpo[0].chave) return json(401, { erro: "só o banco do projeto dispara a prova" });
  const etapa = ((await req.json()) as { etapa?: Etapa }).etapa as Etapa;
  try {
    if (etapa === "preparar") await p.preparar();
    else if (etapa === "entrada") await p.entrada();
    else if (etapa === "queda") await p.queda();
    else if (etapa === "volta") await p.volta();
    else if (etapa === "fim") await p.fim();
    else return json(400, { erro: "etapa desconhecida" });
    await p.anotar(etapa, `etapa.${etapa}`, "passou", { foiAteOFim: true });
    return json(200, { etapa, terminou: true });
  } catch (e) {
    await p.anotar(etapa, `etapa.${etapa}`, "erro", { motivo: erroDe(e) });
    return json(200, { etapa, terminou: false });
  }
}

class Roteiro {
  constructor(
    private readonly amb: Ambiente,
    private readonly buscar: Buscar,
  ) {}

  // As chaves novas (sb_...) vão só no cabeçalho apikey; as antigas (JWT) vão nos dois.
  private cab(chave: string, pessoa?: string): Record<string, string> {
    const bearer = pessoa ?? (chave.startsWith("sb_") ? undefined : chave);
    return { apikey: chave, "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) };
  }
  private async pedir(caminho: string, init: RequestInit): Promise<Resp> {
    const r = await this.buscar(`${this.amb.url}${caminho}`, { redirect: "manual", ...init });
    const texto = await r.text();
    let corpo: unknown = null;
    try {
      corpo = JSON.parse(texto);
    } catch { /* não é JSON */ }
    return { ok: r.ok, status: r.status, corpo, texto: texto.slice(0, 300) };
  }
  ler = (tabela: string, consulta: string, pessoa?: string) =>
    this.pedir(`/rest/v1/${tabela}?${consulta}`, { headers: pessoa ? this.cab(this.amb.publica, pessoa) : this.cab(this.amb.secreta) });
  private gravar = async (tabela: string, linhas: unknown, conflito?: string) => {
    const r = await this.pedir(`/rest/v1/${tabela}${conflito ? `?on_conflict=${conflito}` : ""}`, {
      method: "POST",
      headers: { ...this.cab(this.amb.secreta), prefer: conflito ? "resolution=merge-duplicates" : "return=minimal" },
      body: JSON.stringify(linhas),
    });
    if (!r.ok) throw new Error(`não gravei em ${tabela} (${r.status}): ${r.texto}`);
  };
  private rpc = (nome: string, args: Record<string, unknown>) =>
    this.pedir(`/rest/v1/rpc/${nome}`, { method: "POST", headers: this.cab(this.amb.secreta), body: JSON.stringify(args) });
  private auth = (caminho: string, corpo: unknown, o: { metodo?: string; admin?: boolean; pessoa?: string } = {}) =>
    this.pedir(`/auth/v1${caminho}`, { method: o.metodo ?? "POST", headers: this.cab(o.admin ? this.amb.secreta : this.amb.publica, o.pessoa), body: JSON.stringify(corpo) });

  anotar = (etapa: string, item: string, estado: Estado, visto: Record<string, unknown>) => this.gravar("prova_resultado", { etapa, item, estado, visto });
  private lembrar = (nome: string, valor: unknown) => this.gravar("prova_memoria", { nome, valor }, "nome");
  // deno-lint-ignore no-explicit-any
  private async memoria(nome: string): Promise<any> {
    const r = await this.ler("prova_memoria", `select=valor&nome=eq.${nome}`);
    if (!r.ok || r.corpo?.length !== 1) throw new Error(`falta a etapa anterior (${nome})`);
    return r.corpo[0].valor;
  }

  /** Login pelo provedor de mentira, direto no Auth. Devolve o código, sem trocar. */
  private async codigo(sub: string, email: string): Promise<{ codigo: string | null; verificador: string; recusa: string }> {
    const verificador = sortear(48);
    const desafio = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verificador))));
    const ida = await this.buscar(`${this.amb.url}/auth/v1/authorize?${new URLSearchParams({ provider: PROVEDOR, code_challenge: desafio, code_challenge_method: "s256" })}`, { redirect: "manual", headers: this.cab(this.amb.publica) });
    const corpoDaIda = await ida.text();
    const para = ida.headers.get("location");
    const state = para ? new URL(para).searchParams.get("state") : null;
    if (!para || !state) throw new Error(`o Auth não começou o login (${ida.status}): ${corpoDaIda.slice(0, 200)}`);
    // Aqui uma pessoa escolheria quem é, na tela do provedor. O teste escolhe por ela.
    const volta = await this.buscar(`${this.amb.url}/auth/v1/callback?${new URLSearchParams({ state, code: b64url(new TextEncoder().encode(`${sub}|${email}`)) })}`, { redirect: "manual", headers: this.cab(this.amb.publica) });
    const corpoDaVolta = await volta.text();
    const fim = volta.headers.get("location");
    if (!fim) throw new Error(`o Auth não terminou o login (${volta.status}): ${corpoDaVolta.slice(0, 200)}`);
    const q = new URL(fim).searchParams;
    return { codigo: q.get("code"), verificador, recusa: q.get("code") ? "" : `${q.get("error_code") ?? q.get("error") ?? ""}: ${q.get("error_description") ?? ""}` };
  }
  private trocar = (c: { codigo: string | null; verificador: string }) => this.auth("/token?grant_type=pkce", { auth_code: c.codigo, code_verifier: c.verificador });
  private entrarPelaSenha = (email: string, senha: string) => this.auth("/token?grant_type=password", { email, password: senha });
  private marca(token: string): string | null {
    const dados = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
    return dados.hub_sub ?? null;
  }
  /** Quantas linhas o token lê. Só 200 com lista é resposta; outro status para a etapa como erro. */
  private async linhas(tabela: string, token: string): Promise<number> {
    const r = await this.ler(tabela, "select=texto", token);
    if (r.status !== 200 || !Array.isArray(r.corpo)) throw new Error(`a leitura de ${tabela} respondeu ${r.status}: ${r.texto}`);
    return r.corpo.length;
  }
  private async estado(conta: string, sub: string, origem: "aviso" | "entrada" | "consulta"): Promise<void> {
    const r = await this.rpc("gravar_estado_do_hub", { p_user: conta, p_sub: sub, p_ativo: true, p_papel: null, p_nivel: null, p_origem: origem, p_confirmada: true, p_versao: null });
    if (r.corpo !== "gravado") throw new Error(`o banco não gravou o estado (${r.status}): ${r.texto}`);
  }
  /** Uma recusa só "passou" se é 4xx e traz a mensagem esperada. Token é "falhou"; outra recusa é "erro". */
  private recusa(r: Resp, mensagem: string): Estado {
    if (r.ok) return "falhou";
    return r.status >= 400 && r.status < 500 && r.texto.includes(mensagem) ? "passou" : "erro";
  }
  /** Token nunca é escrito no resultado. */
  private visto = (r: Resp) => ({ status: r.status, resposta: r.ok ? "(saiu token)" : r.texto });

  // ------------------------------------------------------------------------------------------ as etapas

  async preparar(): Promise<void> {
    // Repetível: tira o que uma tentativa anterior tenha deixado (404 no provedor = não havia).
    const limpou = await this.rpc("prova_recomecar", {});
    if (!limpou.ok) throw new Error(`não consegui recomeçar (${limpou.status}): ${limpou.texto}`);
    await this.auth(`/admin/custom-providers/${PROVEDOR}`, {}, { metodo: "DELETE", admin: true });
    const contas: Record<string, { id: string; email: string; senha: string }> = {};
    for (const [nome, email] of [["dona", EMAIL_DONA], ["nova", EMAIL_NOVA]] as const) {
      const senha = sortear(18);
      const r = await this.auth("/admin/users", { email, password: senha, email_confirm: true }, { admin: true });
      if (!r.corpo?.id) throw new Error(`a conta ${nome} não foi criada (${r.status}): ${r.texto}`);
      contas[nome] = { id: r.corpo.id, email, senha };
      await this.gravar("perfis", { id: r.corpo.id, nick: `${nome}_prova` });
      for (const t of ["registros", "linha_de_base"]) await this.gravar(t, { dono: r.corpo.id, texto: `${t} de ${nome}` });
    }
    await this.lembrar("contas", contas);
    await this.anotar("preparar", "p1.contas", "passou", { contas: 2 });
    const base = `${this.amb.url}/functions/v1/prova/falso`;
    const prov = await this.auth("/admin/custom-providers", {
      provider_type: "oauth2", identifier: PROVEDOR, name: "Hub de mentira", client_id: CLIENTE.id, client_secret: CLIENTE.segredo,
      authorization_url: `${base}/authorize`, token_url: `${base}/token`, userinfo_url: `${base}/userinfo`, scopes: ["profile", "email"],
    }, { admin: true });
    await this.anotar("preparar", "p2.provedor", prov.ok ? "passou" : "erro", { status: prov.status, resposta: prov.ok ? "aceito" : prov.texto });
    await this.estado(contas.dona!.id, PESSOAS.dona, "aviso");
    await this.estado(contas.nova!.id, PESSOAS.nova, "aviso");
  }

  async entrada(): Promise<void> {
    const contas = await this.memoria("contas");
    // e1: a pessoa certa entra pelo provedor, no Auth hospedado: o gancho põe a marca e a trava lê
    const c = await this.codigo(PESSOAS.dona, EMAIL_DONA);
    const t = c.codigo ? await this.trocar(c) : null;
    if (!t?.ok) {
      await this.anotar("entrada", "e1.pessoa_certa", "erro", { recusa: c.recusa, ...(t ? this.visto(t) : {}) });
      throw new Error("sem a entrada da pessoa certa, nenhuma recusa provaria nada");
    }
    const marca = this.marca(t.corpo.access_token);
    if (marca === null) {
      await this.anotar("entrada", "e1.pessoa_certa", "erro", { motivo: "saiu token sem a marca: o gancho do token não está ligado no painel" });
      throw new Error("o gancho do token não está ligado");
    }
    await this.estado(contas.dona.id, PESSOAS.dona, "entrada");
    const leu = await this.linhas("registros", t.corpo.access_token);
    await this.anotar("entrada", "e1.pessoa_certa", marca === PESSOAS.dona && leu === 1 ? "passou" : "falhou", { marcaCerta: marca === PESSOAS.dona, registrosLidos: leu });
    await this.lembrar("sessao", { acesso: t.corpo.access_token, renovacao: t.corpo.refresh_token });

    // e2: outra pessoa, com o mesmo e-mail: o Auth tenta ligá-la à conta da dona, e o gatilho não deixa
    const x = await this.codigo(PESSOAS.errada, EMAIL_DONA);
    const tx = x.codigo ? await this.trocar(x) : null;
    const ids = await this.rpc("identidades_hub", { p_user: contas.dona.id });
    if (!Array.isArray(ids.corpo)) throw new Error(`não consegui ler as identidades (${ids.status}): ${ids.texto}`);
    const soACerta = ids.corpo.length === 1 && ids.corpo[0] === PESSOAS.dona;
    // "Não saiu código" pode ter muitos motivos. Só passa se o Auth diz que foi ao gravar a identidade E o
    // banco, perguntado, mostra que quem não a aceita nessa conta é o gatilho.
    const banco = await this.rpc("prova_gatilho_recusa", { p_conta: contas.dona.id, p_sub: PESSOAS.errada });
    const provado = x.recusa.includes(MSG.identidade) && banco.corpo === "recusou";
    await this.anotar("entrada", "e2.pessoa_errada", tx?.ok || !soACerta ? "falhou" : !x.codigo && provado ? "passou" : "erro", {
      oAuthDeuCodigo: x.codigo !== null, recusaDoAuth: x.recusa, oGatilhoRecusa: banco.corpo ?? banco.texto, soAIdentidadeCertaNaConta: soACerta,
    });

    // e3 e e4: a sessão da primeira ligação não lê, e não troca a senha
    const n = await this.entrarPelaSenha(contas.nova.email, contas.nova.senha);
    if (!n.ok) await this.anotar("entrada", "e3.primeira_ligacao", "erro", this.visto(n));
    else {
      const comTrava = await this.linhas("registros", n.corpo.access_token);
      const semTrava = await this.linhas("linha_de_base", n.corpo.access_token); // controle: o token vale
      await this.anotar("entrada", "e3.primeira_ligacao", comTrava > 0 ? "falhou" : semTrava === 1 ? "passou" : "erro", { registrosLidos: comTrava, tabelaSemTrava: semTrava });
      const s = await this.auth("/user", { password: sortear(18) }, { metodo: "PUT", pessoa: n.corpo.access_token });
      await this.anotar("entrada", "e4.senha_antiga_nao_troca", this.recusa(s, MSG.credencial), { status: s.status, resposta: s.ok ? "(trocou)" : s.texto });
    }
    // e5: com a reserva desligada, o login antigo de conta já ligada é recusado
    const antigo = await this.entrarPelaSenha(contas.dona.email, contas.dona.senha);
    await this.anotar("entrada", "e5.login_antigo", this.recusa(antigo, MSG.peloHub), this.visto(antigo));
  }

  /** Depois de o gatilho ser apagado. */
  async queda(): Promise<void> {
    const contas = await this.memoria("contas");
    // Numa repetição, a identidade errada da vez anterior poderia ter ficado, e a dona não leria por culpa dela.
    await this.rpc("prova_tirar", { p_conta: contas.dona.id, p_sub: PESSOAS.errada, p_como: "sistema" });
    const c = await this.codigo(PESSOAS.dona, EMAIL_DONA);
    const t = c.codigo ? await this.trocar(c) : null;
    await this.anotar("queda", "q1.entrada_para", t ? this.recusa(t, MSG.semProtecao) : "erro", t ? this.visto(t) : { recusa: c.recusa });
    const n = await this.entrarPelaSenha(contas.nova.email, contas.nova.senha);
    await this.anotar("queda", "q2.primeira_ligacao_para", this.recusa(n, MSG.semProtecao), this.visto(n));
    // quem já estava dentro continua
    const s = await this.memoria("sessao");
    await this.estado(contas.dona.id, PESSOAS.dona, "consulta"); // a leitura exige conferência recente
    const r = await this.auth("/token?grant_type=refresh_token", { refresh_token: s.renovacao });
    if (r.ok) await this.lembrar("sessao", { acesso: r.corpo.access_token, renovacao: r.corpo.refresh_token });
    const leu = r.ok ? await this.linhas("registros", r.corpo.access_token) : 0;
    await this.anotar("queda", "q3.quem_esta_dentro_continua", r.ok && leu === 1 ? "passou" : "falhou", { renovacao: r.status, registrosLidos: leu });

    // q4 e q5: sem o gatilho que a barra, a identidade errada nasce de verdade, gravada pelo Auth, com um
    // código. Aí ela sai de dois jeitos, e se mede se o banco consegue mexer nas tabelas do Auth hospedado.
    for (const [item, como] of [["q4.saida_vista_pelo_gatilho", "direto"], ["q5.sistema_tira_identidade", "sistema"]] as const) {
      const x = await this.codigo(PESSOAS.errada, EMAIL_DONA);
      const m = await this.rpc("prova_tirar", { p_conta: contas.dona.id, p_sub: PESSOAS.errada, p_como: como });
      const v = m.corpo ?? {};
      const mediu = x.codigo !== null && v.codigosAntes >= 1; // sem identidade e sem código não há o que apagar
      const apagou = v.saiu === true && v.codigosDepois === 0 && v.suspensaoS !== null && v.suspensaoS <= 90;
      await this.anotar("queda", item, !m.ok || !mediu ? "erro" : apagou ? "passou" : "falhou", { oAuthDeuCodigo: x.codigo !== null, recusa: x.recusa, ...v, ...(m.ok ? {} : { resposta: m.texto }) });
    }
  }

  /** Depois de o gatilho ser recriado. */
  async volta(): Promise<void> {
    const antes = await this.codigo(PESSOAS.dona, EMAIL_DONA);
    const t1 = antes.codigo ? await this.trocar(antes) : null;
    await this.anotar("volta", "v1.nao_reabre_na_hora", t1 ? this.recusa(t1, MSG.semProtecao) : "erro", t1 ? this.visto(t1) : { recusa: antes.recusa });
    // o que o servidor do sistema faria a cada 30 segundos
    const f = await this.rpc("limpar_identidades_estranhas", {});
    await this.anotar("volta", "v2.a_volta_e_registrada", !f.ok ? "erro" : f.corpo?.ok === true && f.corpo?.protecoes === "voltou_ha_pouco" ? "passou" : "falhou", { status: f.status, resposta: f.corpo ?? f.texto });
    const c = await this.codigo(PESSOAS.dona, EMAIL_DONA);
    const t2 = c.codigo ? await this.trocar(c) : null;
    await this.anotar("volta", "v3.espera_seis_minutos", t2 ? this.recusa(t2, MSG.semProtecao) : "erro", t2 ? this.visto(t2) : { recusa: c.recusa });
    await this.lembrar("guardado", { ...c, em: this.agora() }); // a recusa não gasta o código: ele fica guardado para o fim
  }
  private agora = () => (this.amb.agora ?? Date.now)();

  /** Pelo menos 6 minutos depois da volta, no relógio de verdade. */
  async fim(): Promise<void> {
    // Cedo demais não mede nada: a entrada ainda estaria parada, ou o código guardado ainda valeria.
    const guardado = await this.memoria("guardado");
    const situacao = await this.rpc("situacao_das_protecoes", {});
    if (!situacao.ok) throw new Error(`não consegui ler a situação das proteções (${situacao.status}): ${situacao.texto}`);
    const idadeS = Math.round((this.agora() - guardado.em) / 1000);
    if (idadeS < 360 || situacao.corpo === "voltou_ha_pouco") throw new Error(`cedo demais: a volta foi há ${idadeS} s; esperar 7 minutos e repetir`);
    // Tarde demais também não: o que o código guardado tem de mostrar é que vence ANTES de a entrada reabrir, e
    // depois de muito tempo qualquer código está vencido.
    if (idadeS > 480) throw new Error(`tarde demais: a volta foi há ${idadeS} s, e o limite é 480; repetir a etapa volta e rodar esta entre 6 e 8 minutos depois`);
    // f1: o código guardado na volta tem de estar vencido quando a entrada reabre. Se virar token, a espera é curta.
    const g = await this.trocar(guardado);
    await this.anotar("fim", "f1.codigo_guardado_venceu", g.ok ? "falhou" : /flow[ _]state/i.test(g.texto) ? "passou" : "erro", this.visto(g));
    const contas = await this.memoria("contas");
    const c = await this.codigo(PESSOAS.dona, EMAIL_DONA);
    const t = c.codigo ? await this.trocar(c) : null;
    await this.estado(contas.dona.id, PESSOAS.dona, "consulta");
    const leu = t?.ok ? await this.linhas("registros", t.corpo.access_token) : 0;
    await this.anotar("fim", "f2.reabre_sozinha", t?.ok ? (leu === 1 ? "passou" : "falhou") : t?.texto.includes(MSG.semProtecao) ? "falhou" : "erro", { ...(t ? this.visto(t) : { recusa: c.recusa }), registrosLidos: leu });
    const l = await this.rpc("limpar_sessoes_antigas", {});
    await this.anotar("fim", "f3.limpeza_enxerga_as_sessoes", !l.ok || typeof l.corpo !== "number" ? "erro" : l.corpo >= 0 ? "passou" : "falhou", { status: l.status, resposta: l.corpo ?? l.texto });
    // f4: a função do sistema apaga as sessões na tabela do Auth (há pelo menos a que acabou de nascer)
    const s = await this.rpc("prova_encerrar", { p_conta: contas.dona.id });
    const v = s.corpo ?? {};
    await this.anotar("fim", "f4.sistema_encerra_sessoes", !s.ok || !(v.sessoesAntes >= 1) ? "erro" : v.conseguiu === true && v.sessoesDepois === 0 ? "passou" : "falhou", s.ok ? v : { status: s.status, resposta: s.texto });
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
