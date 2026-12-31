// O "mundo" dos testes de integração: clientes, pessoas fictícias e os gestos que os casos repetem.
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { comoDonoDoBanco, exigirBancoLocal, modoMedido, SQL_ADIANTA_A_VOLTA, SQL_ANULA_FALHAR_FECHADO, SQL_DESLIGA_GATILHOS, SQL_LIGA_GATILHOS, type Medida, type Modo } from "./modo.ts";
import { HOST_INTERNO, MSG_CREDENCIAL, MSG_GATILHO_IDENTIDADE, PORTAS, PROJETO_DO_HUB, PROVEDOR_HUB, RAIZ, lerAmbiente, lerSegredos, retornoDoSistema, urlApi, urlWeb, type Ambiente, type Papel, type Segredos, type Sistema } from "../config.ts";
import { Auth, Dados, type Tokens } from "../lib/supabase.ts";
import { enderecoInterno, novoPkce, segredoAleatorio } from "../lib/regras.ts";
import { Navegador, quemEsta, type Visita } from "./navegador.ts";

export interface PessoaTeste {
  nick: string;
  hubId: string;
  senha: string;
  email: string;
  /** Conta que a pessoa já tinha em cada sistema, com a senha de lá. */
  conta: Partial<Record<Sistema, { id: string; email: string; senha: string }>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const dormir = (s: number) => new Promise<void>((ok) => setTimeout(ok, s * 1000));

export class Mundo {
  readonly seg: Segredos = lerSegredos();
  readonly amb: Ambiente = lerAmbiente();
  readonly provedorOk = this.amb.provedor.a.ok && this.amb.provedor.b.ok;
  readonly hub = {
    auth: new Auth(urlApi("hub"), this.amb.chaves.hub.anon),
    admin: new Auth(urlApi("hub"), this.amb.chaves.hub.servico),
    banco: new Dados(urlApi("hub"), this.amb.chaves.hub.servico),
  };
  readonly sis: Record<Sistema, { auth: Auth; admin: Auth; banco: Dados }> = {
    a: this.sistema("a"),
    b: this.sistema("b"),
  };
  readonly equipe = new Navegador();
  readonly pessoas = new Map<string, PessoaTeste>();
  dono!: PessoaTeste;

  private sistema(s: Sistema) {
    return {
      auth: new Auth(urlApi(s), this.amb.chaves[s].anon),
      admin: new Auth(urlApi(s), this.amb.chaves[s].servico),
      banco: new Dados(urlApi(s), this.amb.chaves[s].servico),
    };
  }

  pessoa(nick: string): PessoaTeste {
    const p = this.pessoas.get(nick);
    if (!p) throw new Error(`pessoa de teste "${nick}" não foi semeada`);
    return p;
  }

  // -------------------------------------------------------------------------------------------- banco direto

  /** Consulta o Postgres local com psql. É a evidência "no banco" dos casos que mexem com conta. */
  sql(papel: Papel, consulta: string): string[][] {
    let saida: string;
    try {
      saida = execFileSync("psql", [this.amb.chaves[papel].db, "-X", "-At", "-F", "\t", "-v", "ON_ERROR_STOP=1", "-c", consulta], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      // A mensagem original traz o comando inteiro, com o endereço do banco e o que ia na consulta: ela iria para o registro.
      const stderr = String((e as { stderr?: unknown }).stderr ?? "");
      throw Object.assign(new Error(`o banco (${papel}) recusou: ${erroDoPsql(stderr, [this.seg.vigia])}`), { stderr });
    }
    return saida.split(/\r?\n/).filter((l) => l !== "").map((l) => l.split("\t"));
  }
  static uuid(v: string): string {
    if (!UUID.test(v)) throw new Error("identificador fora do formato");
    return `'${v}'`;
  }
  static lit(v: string): string {
    return `'${v.replace(/'/g, "''")}'`;
  }
  contarContas = (papel: Papel) => Number(this.sql(papel, "select count(*) from auth.users")[0]![0]);
  emailNoBanco = (papel: Papel, id: string) => this.sql(papel, `select email from auth.users where id = ${Mundo.uuid(id)}`)[0]?.[0] ?? null;
  identidadesHubNoBanco = (s: Sistema, userId: string) =>
    this.sql(s, `select provider_id from auth.identities where user_id = ${Mundo.uuid(userId)} and provider = ${Mundo.lit(PROVEDOR_HUB)}`).map((l) => l[0]!);
  estadoNoSistema(s: Sistema, userId: string): { ativo: boolean; origem: string } | null {
    const l = this.sql(s, `select ativo, origem from public.hub_estado where user_id = ${Mundo.uuid(userId)}`)[0];
    return l ? { ativo: l[0] === "t", origem: l[1]! } : null;
  }
  reservaLigada = (s: Sistema) => this.sql(s, "select public.reserva_ligada()")[0]![0] === "t";

  async esperar(condicao: () => boolean | Promise<boolean>, limiteS: number, passoS = 2): Promise<number | null> {
    const inicio = Date.now();
    while ((Date.now() - inicio) / 1000 <= limiteS) {
      if (await condicao()) return Math.round((Date.now() - inicio) / 100) / 10;
      await dormir(passoS);
    }
    return null;
  }

  // ------------------------------------------------------------------------------------------------ semear

  /**
   * Cria uma conta "que já existia" num sistema, com um registro próprio.
   *
   * `virou` (padrão): a conta já nasce virada, por SQL. Os casos escritos antes da convivência medem as regras de
   * quem depende do Hub, e continuam medindo exatamente isso. Os casos da convivência passam `false` e fazem a
   * virada pelo caminho de verdade.
   */
  async contaNoSistema(s: Sistema, nick: string, email: string, virou = true): Promise<{ id: string; email: string; senha: string }> {
    const senha = segredoAleatorio(18);
    const u = await this.sis[s].admin.criarUsuario({ email, password: senha, email_confirm: true });
    if (!u.ok || !u.corpo.id) throw new Error(`conta ${nick} não criada no sistema ${s}: ${JSON.stringify(u.corpo)}`);
    const id = u.corpo.id;
    const tudo = await Promise.all([
      this.sis[s].banco.inserir("perfis", { id, nick }),
      this.sis[s].banco.inserir("registros", { dono: id, texto: `registro de ${nick}` }),
      this.sis[s].banco.inserir("linha_de_base", { dono: id, texto: `base de ${nick}` }),
    ]);
    if (tudo.some((r) => !r.ok)) throw new Error(`dados de ${nick} não gravados no sistema ${s}`);
    if (virou) this.sql(s, `insert into public.hub_convivencia (user_id, estado) values (${Mundo.uuid(id)}, 'virou'); select public.marcar_no_auth(${Mundo.uuid(id)}, true)`);
    return { id, email, senha };
  }

  // ------------------------------------------------------------------------------------ a convivência dos logins

  situacaoDaConta = (s: Sistema, conta: string) => this.sql(s, `select public.situacao_da_conta(${Mundo.uuid(conta)})`)[0]?.[0] ?? "";
  bloqueadaNoAuth = (s: Sistema, conta: string) => this.sql(s, `select coalesce(banned_until > now(), false) from auth.users where id = ${Mundo.uuid(conta)}`)[0]?.[0] === "t";
  /**
   * Liga uma entrada social à conta, por SQL: os sistemas da prova não têm provedor social próprio. Passa pelos
   * gatilhos de verdade. O que isto NÃO mostra é a entrada em si por esse provedor.
   */
  ligarSocial(s: Sistema, conta: string): "ligou" | "recusou" | "erro" {
    try {
      this.sql(s, `insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at) values (${Mundo.uuid(conta)}, ${Mundo.uuid(conta)}, 'google', '{"sub":"prova"}'::jsonb, now(), now())`);
      return "ligou";
    } catch (e) {
      return `${(e as { stderr?: unknown }).stderr ?? ""}`.includes("outra entrada social") ? "recusou" : "erro";
    }
  }
  tirarSocial = (s: Sistema, conta: string) => this.sql(s, `delete from auth.identities where user_id = ${Mundo.uuid(conta)} and provider = 'google'`);
  /**
   * A pessoa troca a própria senha pela página do Hub, no navegador em que está logada nele. O Hub a manda aos sistemas.
   * Falso = a página não trocou. Daqui em diante, a senha dela é a nova.
   */
  async trocarSenhaNoHub(nav: Navegador, p: PessoaTeste, nova: string): Promise<boolean> {
    const v = await nav.ir(`${urlWeb("hub")}/trocar-senha`, { metodo: "POST", formulario: { atual: p.senha, senha: nova, repetir: nova, next: "/" } });
    if (v.status !== 200 || !v.texto.includes('id="feito"')) return false;
    p.senha = nova;
    return true;
  }
  /** O que o Hub anotou da última resposta de um sistema sobre a senha da pessoa. */
  situacaoDaSenha = (p: PessoaTeste, s: Sistema) => this.sql("hub", `select situacao from public.senhas_nos_sistemas where pessoa_id = ${Mundo.uuid(p.hubId)} and sistema_id = ${Mundo.lit(s)}`)[0]?.[0] ?? "";
  /** O mesmo valor guardado no Hub e no sistema? Compara resumos, sem escrever nenhum dos dois. */
  mesmaSenhaNosDois = (p: PessoaTeste, s: Sistema) =>
    this.sql("hub", `select md5(encrypted_password) from auth.users where id = ${Mundo.uuid(p.hubId)}`)[0]?.[0] === this.senhaNoBanco(s, p.conta[s]!.id);

  /** A chave do "celular" do dono, para o caso que entra de novo com ela. Só na memória desta execução. */
  chaveDoDono = "";
  /**
   * Liga a segunda etapa pelas páginas, com o código calculado aqui, como o aplicativo do celular faria. Devolve a
   * chave, ou null se o Hub não a deu.
   */
  async ligarSegundaEtapa(nav: Navegador, papel: Papel = "hub"): Promise<{ chave: string | null; status: number }> {
    const v = await nav.ir(`${urlWeb(papel)}/conta/duas-etapas/ligar`, { metodo: "POST", formulario: {} });
    const chave = /id="chave"[^>]*>([^<]+)</.exec(v.texto)?.[1]?.replace(/\s/g, "") ?? null; // a página a mostra em grupos
    return chave ? { chave, status: (await this.confirmarSegundaEtapa(nav, chave, papel)).status } : { chave: null, status: v.status };
  }
  confirmarSegundaEtapa = (nav: Navegador, chave: string, papel: Papel = "hub") => nav.ir(`${urlWeb(papel)}/conta/duas-etapas/confirmar`, { metodo: "POST", formulario: { codigo: codigoTotp(chave) } });

  /** O primeiro dono: nasce pelo servidor, liga a segunda etapa, e quem lhe dá o papel é o banco, como no painel. */
  async semearDono(): Promise<void> {
    const nick = "dono_teste";
    const email = enderecoInterno(nick);
    await this.hub.banco.gravar("enderecos_autorizados", { email }, "email");
    const u = await this.hub.admin.criarUsuario({ email, password: this.seg.senhaDono, email_confirm: true });
    if (!u.ok || !u.corpo.id) throw new Error(`dono não criado: ${JSON.stringify(u.corpo)}`);
    const p = await this.hub.banco.inserir("pessoas", { id: u.corpo.id, nick });
    if (!p.ok) throw new Error(`dono não gravado: ${JSON.stringify(p.corpo)}`);
    this.dono = { nick, hubId: u.corpo.id, senha: this.seg.senhaDono, email, conta: {} };
    this.pessoas.set(nick, this.dono);
    const v = await this.entrarNoHub(this.equipe, nick, this.seg.senhaDono);
    if (quemEsta(v.texto) !== nick) throw new Error("o dono não conseguiu entrar no Hub");
    const etapa = await this.ligarSegundaEtapa(this.equipe);
    if (!etapa.chave || etapa.status !== 200) throw new Error(`o dono não conseguiu ligar a segunda etapa (${etapa.status})`);
    this.chaveDoDono = etapa.chave;
    this.sql("hub", `select public.nomear_dono_pelo_painel(${Mundo.uuid(u.corpo.id)})`);
    const abriu = await this.equipe.ir(`${urlWeb("hub")}/equipe/senhas`);
    if (abriu.status !== 200) throw new Error(`o dono, com a segunda etapa, não abriu as rotas do time (${abriu.status})`);
    for (const s of ["a", "b"] as const) await this.semearTimeDoSistema(s);
  }

  private readonly timeDoSistema: Record<Sistema, Navegador> = { a: new Navegador(), b: new Navegador() };
  /** A conta e o "celular" de quem é do time de cada sistema, para os casos que entram de novo como ele. */
  readonly doTimeDoSistema = {} as Record<Sistema, { id: string; email: string; senha: string; chave: string }>;
  /** Alguém do time de um sistema: conta que nunca vira, na lista do time, com o login de sempre e o celular dela. */
  private async semearTimeDoSistema(s: Sistema): Promise<void> {
    const conta = await this.contaNoSistema(s, "time_teste", "time_teste@exemplo.test", false);
    await this.entrarComoTimeDoSistema(this.timeDoSistema[s], s, conta);
    const etapa = await this.ligarSegundaEtapa(this.timeDoSistema[s], s);
    if (!etapa.chave || etapa.status !== 200) throw new Error(`o time do sistema ${s} não conseguiu ligar a segunda etapa (${etapa.status})`);
    this.doTimeDoSistema[s] = { ...conta, chave: etapa.chave };
    // As duas chamadas do painel: a primeira mostra o aparelho e a hora, a segunda autoriza.
    this.sql(s, `select public.autorizar_time_pelo_painel(${Mundo.uuid(conta.id)}, (public.autorizar_time_pelo_painel(${Mundo.uuid(conta.id)}) ->> 'fator_id')::uuid)`);
    const v = await this.timeDoSistema[s].ir(`${urlWeb(s)}/local/grupo`);
    if (v.status !== 200) throw new Error(`o time do sistema ${s} não conseguiu entrar (${v.status})`);
  }
  entrarComoTimeDoSistema = (nav: Navegador, s: Sistema, conta: { email: string; senha: string } = this.doTimeDoSistema[s]) =>
    nav.ir(`${urlWeb(s)}/entrar-antigo`, { metodo: "POST", formulario: { identificador: conta.email, senha: conta.senha } });
  /** As páginas da prova não renovam o token, que dura 1 hora. Antes do último grupo, que é o mais demorado, o time entra de novo. */
  async renovarSessoesDoTime(): Promise<void> {
    await this.entrarNoHub(this.equipe, this.dono.nick, this.dono.senha);
    const hub = await this.confirmarSegundaEtapa(this.equipe, this.chaveDoDono);
    if (hub.status !== 200) throw new Error(`o dono não conseguiu entrar de novo (${hub.status})`);
    for (const s of ["a", "b"] as const) {
      await this.entrarComoTimeDoSistema(this.timeDoSistema[s], s);
      const v = await this.confirmarSegundaEtapa(this.timeDoSistema[s], this.doTimeDoSistema[s].chave, s);
      if (v.status !== 200) throw new Error(`o time do sistema ${s} não conseguiu entrar de novo (${v.status})`);
    }
  }

  async time<T = Record<string, unknown>>(caminho: string, corpo: unknown): Promise<{ status: number; corpo: T }> {
    const v = await this.equipe.ir(`${urlWeb("hub")}${caminho}`, { metodo: "POST", json: corpo });
    return { status: v.status, corpo: JSON.parse(v.texto || "{}") as T };
  }

  /**
   * Cadastra uma pessoa pelo caminho do time. `sistemas`: "existente" cria antes a conta no sistema (mesmo
   * endereço interno no A; endereço "de verdade" fictício no B) e confirma a ligação; "a_criar" deixa o
   * sistema criar; "nenhum" não liga nem concede.
   */
  async semearPessoa(
    nick: string,
    sistemas: Partial<Record<Sistema, "existente" | "a_criar">>,
    opcoes: { trocarSenha?: boolean; semAcesso?: Sistema[]; naoVirou?: boolean } = {},
  ): Promise<PessoaTeste> {
    const senha = segredoAleatorio(18);
    const r = await this.time<{ id?: string; email?: string }>("/equipe/pessoas", { nick, senha, trocar_senha: opcoes.trocarSenha === true });
    if (r.status !== 201 || !r.corpo.id) throw new Error(`cadastro de ${nick} falhou (${r.status}): ${JSON.stringify(r.corpo)}`);
    const p: PessoaTeste = { nick, hubId: r.corpo.id, senha, email: r.corpo.email!, conta: {} };
    this.pessoas.set(nick, p);
    for (const s of ["a", "b"] as const) {
      const modo = sistemas[s];
      if (!modo) continue;
      if (modo === "existente") {
        p.conta[s] = await this.contaNoSistema(s, nick, s === "a" ? p.email : `${nick}@exemplo.test`, !opcoes.naoVirou);
        const l = await this.time("/equipe/ligacoes", { pessoa_id: p.hubId, sistema: s, conta_ref: p.conta[s]!.id });
        if (l.status !== 201) throw new Error(`ligação de ${nick} em ${s} falhou: ${JSON.stringify(l.corpo)}`);
      } else {
        const l = await this.time("/equipe/ligacoes", { pessoa_id: p.hubId, sistema: s, a_criar: true });
        if (l.status !== 201) throw new Error(`ligação a_criar de ${nick} em ${s} falhou: ${JSON.stringify(l.corpo)}`);
      }
      if (!opcoes.semAcesso?.includes(s)) await this.conceder(p, s);
      // O sistema só deixa entrar pelo Hub depois de saber, pelo aviso, qual pessoa o time confirmou para a
      // conta. Sem esperar isso aqui, um caso que entra logo em seguida mediria a corrida, não a regra.
      if (modo === "existente") {
        const conta = p.conta[s]!.id;
        // E são DOIS avisos: o da ligação chega antes do acesso, e nessa hora o Hub ainda diz "sem acesso". Uma conta que
        // já virou fica bloqueada no Auth até o segundo. Esperar só o primeiro era sorte.
        const comAcesso = !opcoes.semAcesso?.includes(s);
        const pronta = () => prontaNoSistema(this.sql(s, `select e.hub_sub, e.ativo, coalesce(u.banned_until > now(), false) from public.hub_estado e join auth.users u on u.id = e.user_id where e.user_id = ${Mundo.uuid(conta)}`)[0], p.hubId, comAcesso);
        if ((await this.esperar(pronta, 60, 1)) === null) throw new Error(`o sistema ${s} não ficou sabendo da ligação${comAcesso ? " e do acesso" : ""} de ${nick} em 60 s`);
      }
    }
    return p;
  }

  async conceder(p: PessoaTeste, s: Sistema): Promise<void> {
    const r = await this.time("/equipe/acessos", { pessoa_id: p.hubId, sistema: s, papel: "jogador" });
    if (r.status !== 201) throw new Error(`concessão de ${p.nick} em ${s} falhou: ${JSON.stringify(r.corpo)}`);
  }
  async retirar(p: PessoaTeste, s: Sistema): Promise<void> {
    const r = await this.time<{ retirados?: number }>("/equipe/acessos/retirar", { pessoa_id: p.hubId, sistema: s });
    if (r.status !== 200 || r.corpo.retirados !== 1) throw new Error(`retirada de ${p.nick} em ${s} falhou: ${JSON.stringify(r.corpo)}`);
  }
  /** Corta ou religa a entrega de avisos do Hub a um sistema. Confere a resposta: sem isso o teste mediria outra coisa. */
  async cortarAvisos(s: Sistema, cortado: boolean): Promise<void> {
    const r = await this.time<Record<string, boolean>>("/__teste/caminho", { sistema: s, cortado });
    if (r.status !== 200 || r.corpo[s] !== cortado) throw new Error(`não consegui ${cortado ? "cortar" : "religar"} os avisos para ${s} (${r.status})`);
  }
  /**
   * O mesmo, insistindo por alguns segundos. Para logo depois de o Hub voltar: o Auth dele responde antes
   * da API de dados, e a rota do time depende das duas. Se não der no prazo, o erro é o da última tentativa.
   */
  async cortarAvisosInsistindo(s: Sistema, cortado: boolean, limiteS = 60): Promise<number> {
    let ultimo: unknown = null;
    const em = await this.esperar(async () => {
      try {
        await this.cortarAvisos(s, cortado);
        return true;
      } catch (e) {
        ultimo = e;
        return false;
      }
    }, limiteS, 3);
    if (em === null) throw ultimo instanceof Error ? ultimo : new Error(`não consegui mudar os avisos para ${s} em ${limiteS} s`);
    return em;
  }
  /** Corta ou religa o caminho do sistema até o Hub (teste 6f). */
  async cortarCaminhoDoSistema(s: Sistema, cortado: boolean): Promise<void> {
    const v = await this.local(s, "/__teste/caminho", { cortado });
    if (v.status !== 200 || (JSON.parse(v.texto) as { cortado: boolean }).cortado !== cortado) throw new Error(`não consegui mudar o caminho do sistema ${s} (${v.status})`);
  }

  /** Um pedido do time do sistema, com a sessão dele. Os atalhos do teste (/__teste) usam a chave no cabeçalho. */
  local(s: Sistema, caminho: string, corpo: unknown) {
    if (!caminho.startsWith("/__teste/")) return this.timeDoSistema[s].ir(`${urlWeb(s)}${caminho}`, { metodo: "POST", json: corpo });
    return new Navegador().ir(`${urlWeb(s)}${caminho}`, { metodo: "POST", json: corpo, cabecalhos: { "x-chave-local": this.seg.chaveSistema[s] } });
  }

  // ------------------------------------------------------------------------------------------- gestos no Hub

  entrarNoHub(nav: Navegador, nick: string, senha: string, next = "/"): Promise<Visita> {
    return nav.ir(`${urlWeb("hub")}/login`, { metodo: "POST", formulario: { nick, senha, next } });
  }

  /** Uma página do Hub, no navegador de alguém. Com `formulario`, um envio. */
  noHub(nav: Navegador, caminho: string, formulario?: Record<string, string>): Promise<Visita> {
    return nav.ir(`${urlWeb("hub")}${caminho}`, formulario ? { metodo: "POST", formulario } : {});
  }

  escolherNoFalso = (nav: Navegador, quem: string) => nav.ir(`http://${HOST_INTERNO}:${PORTAS.falso}/escolher?quem=${quem}`);

  /** O teste faz o papel do sistema: pede um código ao Hub pela página de consentimento. */
  async codigoPelaPagina(nav: Navegador, s: Sistema): Promise<{ codigo: string | null; verificador: string; visita: Visita }> {
    const pkce = novoPkce();
    const visita = await nav.ir(this.urlAutorizar(s, pkce.desafio), { pararEm: (d) => d.startsWith(retornoDoSistema(s)) });
    const codigo = visita.destino ? new URL(visita.destino).searchParams.get("code") : null;
    return { codigo, verificador: pkce.verificador, visita };
  }

  /** O caminho de quem pula a página: aprova direto na API do Auth, com a própria sessão do Hub. */
  async codigoDiretoPelaApi(acessoDoHub: string, s: Sistema): Promise<{ codigo: string | null; verificador: string; nota: string }> {
    const pkce = novoPkce();
    const v = await new Navegador().ir(this.urlAutorizar(s, pkce.desafio), { pararEm: (d) => d.includes("/oauth/consent") });
    const id = v.destino ? new URL(v.destino).searchParams.get("authorization_id") : null;
    if (!id) return { codigo: null, verificador: pkce.verificador, nota: "o Hub não abriu a autorização" };
    const d = await this.hub.auth.detalhesDaAutorizacao(acessoDoHub, id);
    let destino = d.corpo?.redirect_url;
    let nota = "consentimento antigo: o Auth aprovou sozinho";
    if (!destino) {
      const c = await this.hub.auth.consentir(acessoDoHub, id, "approve");
      destino = c.corpo?.redirect_url;
      nota = `aprovação direta respondeu ${c.status}`;
    }
    return { codigo: destino ? new URL(destino).searchParams.get("code") : null, verificador: pkce.verificador, nota };
  }

  private urlAutorizar(s: Sistema, desafio: string): string {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: this.amb.clientes[s].id,
      redirect_uri: retornoDoSistema(s),
      scope: "openid email profile",
      state: segredoAleatorio(8),
      code_challenge: desafio,
      code_challenge_method: "S256",
    });
    return `${urlApi("hub")}/auth/v1/oauth/authorize?${q}`;
  }

  /** Troca o código por tokens no Hub, como o sistema faria. É aqui que o gancho do token do Hub decide. */
  async trocarNoHub(s: Sistema, codigo: string, verificador: string): Promise<{ ok: boolean; status: number; texto: string; corpo: Tokens & { error?: string; error_description?: string } }> {
    const c = this.amb.clientes[s];
    const r = await fetch(`${urlApi("hub")}/auth/v1/oauth/token`, {
      method: "POST",
      headers: {
        apikey: this.amb.chaves.hub.anon,
        authorization: `Basic ${Buffer.from(`${c.id}:${c.segredo}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code: codigo, redirect_uri: retornoDoSistema(s), code_verifier: verificador }),
      signal: AbortSignal.timeout(10000),
    });
    const texto = await r.text();
    let corpo = {} as Tokens & { error?: string; error_description?: string };
    try {
      corpo = JSON.parse(texto) as typeof corpo;
    } catch {
      /* corpo não é JSON */
    }
    return { ok: r.ok && typeof corpo.access_token === "string", status: r.status, texto, corpo };
  }

  // ----------------------------------------------------------------------------------- gestos nos sistemas

  /** Entra num sistema pelo Hub, pela página. Se o Hub pedir login, entra com nick e senha e segue. */
  async entrarPeloHub(nav: Navegador, p: PessoaTeste, s: Sistema): Promise<Visita> {
    let v = await nav.ir(`${urlWeb(s)}/entrar`);
    if (v.url.startsWith(`${urlWeb("hub")}/login`)) {
      const next = new URL(v.url).searchParams.get("next") ?? "/";
      v = await this.entrarNoHub(nav, p.nick, p.senha, next);
    }
    return v;
  }

  entrouNoSistema = (v: Visita, s: Sistema) => v.status === 200 && v.url === `${urlWeb(s)}/` && v.texto.includes("logado:");

  /**
   * Garante que a conta da pessoa no sistema tem a identidade do Hub. Com o provedor próprio, pela primeira
   * entrada de verdade. Sem ele, semeia a identidade no banco ("ligação semeada"): o resultado do caso que
   * usar isto sai marcado como provisório.
   */
  async garantirLigacao(p: PessoaTeste, s: Sistema): Promise<{ semeado: boolean }> {
    const conta = p.conta[s];
    if (!conta) throw new Error(`${p.nick} não tem conta no sistema ${s}`);
    if (this.identidadesHubNoBanco(s, conta.id).includes(p.hubId)) return { semeado: !this.provedorOk };
    if (this.provedorOk) {
      const v = await this.entrarPeloHub(new Navegador(), p, s);
      if (!this.entrouNoSistema(v, s)) throw new Error(`primeira entrada de ${p.nick} em ${s} falhou (${v.status} em ${v.url})`);
      return { semeado: false };
    }
    const dados = JSON.stringify({ sub: p.hubId, email: p.email, email_verified: true });
    this.sql(
      s,
      `insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
       values (${Mundo.lit(p.hubId)}, ${Mundo.uuid(conta.id)}, ${Mundo.lit(PROVEDOR_HUB)}, ${Mundo.lit(dados)}::jsonb, now(), now())`,
    );
    this.sql(s, `delete from public.hub_ligacao_pendente where user_id = ${Mundo.uuid(conta.id)}`);
    return { semeado: true };
  }

  /**
   * Abre uma sessão da pessoa no sistema e devolve o navegador e o token. Com o provedor, pela entrada do Hub.
   * Sem ele, pelo login antigo, com a reserva ligada só durante o login.
   */
  async sessaoNoSistema(p: PessoaTeste, s: Sistema): Promise<{ nav: Navegador; acesso: string; renovacao: string; semeado: boolean }> {
    const { semeado } = await this.garantirLigacao(p, s);
    const nav = new Navegador();
    if (this.provedorOk) {
      const v = await this.entrarPeloHub(nav, p, s);
      if (!this.entrouNoSistema(v, s)) throw new Error(`entrada de ${p.nick} em ${s} falhou (${v.status} em ${v.url})`);
    } else {
      const ligou = await this.local(s, "/local/reserva", { ligado: true, horas: 1 });
      if (ligou.status !== 200) throw new Error(`não consegui ligar a reserva para semear a sessão (${ligou.status})`);
      try {
        const v = await this.entrarAntigo(nav, p, s);
        if (!this.entrouNoSistema(v, s)) throw new Error(`login antigo de ${p.nick} em ${s} falhou mesmo com a reserva ligada (${v.status})`);
      } finally {
        const desligou = await this.local(s, "/local/reserva", { ligado: false });
        if (desligou.status !== 200 || this.reservaLigada(s)) throw new Error("a reserva ligada para semear a sessão não desligou: os casos seguintes mediriam outra coisa");
      }
    }
    const t = await nav.ir(`${urlWeb(s)}/__teste/token`, { cabecalhos: { "x-chave-local": this.seg.chaveSistema[s] } });
    const { access_token: acesso, refresh_token: renovacao } = JSON.parse(t.texto) as { access_token: string | null; refresh_token: string | null };
    if (!acesso) throw new Error("não consegui o token da sessão");
    return { nav, acesso, renovacao: renovacao ?? "", semeado };
  }

  /** Primeira ligação pela página, de quem tem conta com outro e-mail: login antigo, "ligar" e entrada. */
  async fazerPrimeiraLigacao(p: PessoaTeste, s: Sistema): Promise<void> {
    const conta = p.conta[s]!.id;
    if ((await this.esperar(() => this.temPendencia(s, conta), 20)) === null) throw new Error(`a pendência da primeira ligação de ${p.nick} não nasceu`);
    const nav = new Navegador();
    await this.entrarAntigo(nav, p, s);
    const v = await this.ligarPeloHub(nav, p, s);
    if (!this.entrouNoSistema(v, s)) throw new Error(`${p.nick} não conseguiu ligar a conta no sistema ${s} (${v.status} em ${v.url})`);
  }

  /** Login antigo do sistema. `nickNoSistema`: quando o nick da conta no sistema não é o nick da pessoa no Hub. */
  entrarAntigo(nav: Navegador, p: PessoaTeste, s: Sistema, nickNoSistema?: string): Promise<Visita> {
    const conta = p.conta[s]!;
    return nav.ir(`${urlWeb(s)}/entrar-antigo`, { metodo: "POST", formulario: { identificador: s === "a" ? (nickNoSistema ?? p.nick) : conta.email, senha: conta.senha } });
  }

  temPendencia = (s: Sistema, userId: string) => this.sql(s, `select count(*) from public.hub_ligacao_pendente where user_id = ${Mundo.uuid(userId)}`)[0]![0] === "1";
  idadeDaConferencia = (s: Sistema, userId: string) => Number(this.sql(s, `select extract(epoch from now() - conferido_em) from public.hub_estado where user_id = ${Mundo.uuid(userId)}`)[0]?.[0] ?? "NaN");

  /**
   * Leitura direta na API de dados do sistema, com o token da pessoa.
   * "O banco negou" é SÓ resposta 200 com lista vazia (a trava da RLS). Qualquer outro status (rede, 401,
   * 5xx) é erro do caso, nunca negativa: senão um ambiente quebrado passaria por "acesso derrubado".
   */
  async lerNaApi(s: Sistema, acesso: string, tabela = "registros"): Promise<string[]> {
    const r = await new Dados(urlApi(s), this.amb.chaves[s].anon, acesso).ler<{ texto: string }>(tabela, "select=texto");
    return leituraDaApi(r.status, r.corpo, `${tabela} do sistema ${s}`);
  }
  bancoEntrega = async (s: Sistema, acesso: string, tabela = "registros") => (await this.lerNaApi(s, acesso, tabela)).length > 0;

  /** A página entrega (200 com registros) ou caiu de verdade (401 ou 403). Outro status é erro do caso. */
  async paginaEntrega(nav: Navegador, s: Sistema): Promise<boolean> {
    const v = await nav.ir(`${urlWeb(s)}/api/dados`);
    return estadoDaPagina(v.status, v.texto, `página do sistema ${s}`);
  }

  /** Com a sessão do login antigo aberta, liga a conta ao Hub. Se o Hub pedir login, entra e segue. */
  async ligarPeloHub(nav: Navegador, p: PessoaTeste, s: Sistema): Promise<Visita> {
    let v = await nav.ir(`${urlWeb(s)}/ligar`);
    if (v.url.startsWith(`${urlWeb("hub")}/login`)) {
      v = await this.entrarNoHub(nav, p.nick, p.senha, new URL(v.url).searchParams.get("next") ?? "/");
    }
    return v;
  }

  /** Ligações que o passo 9 do sistema desfez (prova de que a ligação errada existiu e foi removida). */
  async desfeitas(s: Sistema): Promise<{ conta: string; hub_sub: string }[]> {
    const v = await new Navegador().ir(`${urlWeb(s)}/__teste/desfeitas`, { cabecalhos: { "x-chave-local": this.seg.chaveSistema[s] } });
    if (v.status !== 200) throw new Error(`não consegui ler as ligações desfeitas (${v.status})`);
    return (JSON.parse(v.texto) as { desfeitas: { conta: string; hub_sub: string }[] }).desfeitas;
  }

  /** Renova no Hub um token de sistema. Devolve status e corpo cru. */
  async renovarNoHub(s: Sistema, refresh: string): Promise<{ status: number; texto: string }> {
    const cli = this.amb.clientes[s];
    const r = await fetch(`${urlApi("hub")}/auth/v1/oauth/token`, {
      method: "POST",
      headers: { apikey: this.amb.chaves.hub.anon, authorization: `Basic ${Buffer.from(`${cli.id}:${cli.segredo}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh }),
      signal: AbortSignal.timeout(10000),
    });
    return { status: r.status, texto: await r.text() };
  }

  // ------------------------------------------------------------------------- sem passar pelo servidor do sistema

  /**
   * O login pelo Hub feito direto no Auth do sistema, como qualquer navegador pode fazer: o teste fica com o
   * código e o troca por token. O servidor do sistema, onde mora a conferência da conta, não participa.
   * `nav` precisa já ter sessão no Hub.
   */
  async tokenDiretoNoAuth(nav: Navegador, s: Sistema): Promise<TentativaDireta> {
    const pkce = novoPkce();
    const volta = `${urlWeb(s)}/auth/retorno`;
    const v = await nav.ir(this.sis[s].auth.urlProvedor(PROVEDOR_HUB, volta, pkce.desafio), { pararEm: (d) => d.startsWith(volta) });
    return this.fecharTentativa(s, v, volta, pkce.verificador);
  }

  /**
   * O mesmo login direto, mas SEM trocar o código: quem faz fica com ele guardado. O Auth do sistema já
   * prendeu o código a uma conta, e ele vale por alguns minutos. `chegou`: a volta do Auth do sistema aconteceu.
   */
  async codigoDiretoNoAuth(nav: Navegador, s: Sistema): Promise<{ codigo: string | null; verificador: string; chegou: boolean; recusa: string }> {
    const pkce = novoPkce();
    const volta = `${urlWeb(s)}/auth/retorno`;
    const v = await nav.ir(this.sis[s].auth.urlProvedor(PROVEDOR_HUB, volta, pkce.desafio), { pararEm: (d) => d.startsWith(volta) });
    const destino = v.destino ? new URL(v.destino) : null;
    const codigo = destino?.searchParams.get("code") ?? null;
    const recusa = destino && !codigo ? `${destino.searchParams.get("error_code") ?? destino.searchParams.get("error") ?? ""}: ${destino.searchParams.get("error_description") ?? ""}` : "";
    return { codigo, verificador: pkce.verificador, chegou: destino !== null, recusa };
  }

  /** Troca, mais tarde, um código que ficou guardado. É aqui que o gancho do token do sistema decide. */
  async trocarCodigoGuardado(s: Sistema, codigo: string, verificador: string): Promise<TentativaDireta> {
    const t = await this.sis[s].auth.trocarCodigo(codigo, verificador);
    return {
      acesso: t.ok ? t.corpo.access_token : null,
      renovacao: t.ok ? (t.corpo.refresh_token ?? null) : null,
      veioCodigo: true,
      status: t.status,
      corpo: t.ok ? "" : JSON.stringify(t.corpo).slice(0, 300),
      fim: `${urlWeb(s)}/auth/retorno`,
    };
  }

  /** Segundos que faltam da suspensão de entrada pelo Hub numa conta (0 = não há). */
  suspensaoRestanteS(s: Sistema, conta: string): number {
    const l = this.sql(s, `select ceil(extract(epoch from ate - now())) from public.hub_quarentena where user_id = ${Mundo.uuid(conta)} and ate > now()`)[0];
    return l ? Number(l[0]) : 0;
  }
  /**
   * Espera a suspensão de uma conta acabar. Se ela for longa (o banco não conseguiu apagar os códigos
   * pendentes e suspendeu por 15 minutos), não espera: é um fato a relatar, e o caso para com erro.
   */
  async esperarSuspensao(s: Sistema, conta: string, tetoS = 150): Promise<number> {
    const falta = this.suspensaoRestanteS(s, conta);
    if (falta > tetoS) throw new Error(`a entrada pelo Hub na conta está suspensa por ${falta} s: o banco do sistema ${s} não conseguiu apagar os códigos pendentes`);
    if (falta > 0) await dormir(falta + 2);
    return falta;
  }
  /** A pessoa do Hub que o sistema espera para a conta (o que ele ficou sabendo pelo aviso). */
  esperadoNoSistema = (s: Sistema, conta: string) => this.sql(s, `select coalesce(public.hub_sub_esperado(${Mundo.uuid(conta)})::text, '')`)[0]?.[0] ?? "";

  /** Liga uma identidade direto no Auth, mas SEM trocar o código que ele devolve: quem faz fica com ele guardado. */
  async codigoDeLigacaoDireta(nav: Navegador, s: Sistema, acessoDoSistema: string): Promise<{ codigo: string | null; verificador: string; chegou: boolean; recusa: string }> {
    const pkce = novoPkce();
    const volta = `${urlWeb(s)}/auth/retorno`;
    const pedido = await this.sis[s].auth.urlLigar(acessoDoSistema, PROVEDOR_HUB, volta, pkce.desafio);
    if (!pedido.ok || !pedido.corpo.url) throw new Error(`o Auth não devolveu o endereço da ligação (${pedido.status})`);
    const v = await nav.ir(pedido.corpo.url, { pararEm: (d) => d.startsWith(volta) });
    const destino = v.destino ? new URL(v.destino) : null;
    const codigo = destino?.searchParams.get("code") ?? null;
    return { codigo, verificador: pkce.verificador, chegou: destino !== null, recusa: codigo ? "" : (destino?.searchParams.get("error_description") ?? "") };
  }

  /** O mesmo para ligar uma identidade: com um token do sistema em mãos, pede a ligação direto ao Auth. */
  async ligarDiretoNoAuth(nav: Navegador, s: Sistema, acessoDoSistema: string): Promise<TentativaDireta> {
    const pkce = novoPkce();
    const volta = `${urlWeb(s)}/auth/retorno`;
    const pedido = await this.sis[s].auth.urlLigar(acessoDoSistema, PROVEDOR_HUB, volta, pkce.desafio);
    if (!pedido.ok || !pedido.corpo.url) return { acesso: null, renovacao: null, veioCodigo: false, status: pedido.status, corpo: JSON.stringify(pedido.corpo).slice(0, 300), fim: "o Auth não devolveu o endereço da ligação" };
    const v = await nav.ir(pedido.corpo.url, { pararEm: (d) => d.startsWith(volta) });
    return this.fecharTentativa(s, v, volta, pkce.verificador);
  }

  /** Fim comum das duas tentativas diretas: se veio código, troca por token; guarda o que o Auth respondeu. */
  private async fecharTentativa(s: Sistema, v: Visita, volta: string, verificador: string): Promise<TentativaDireta> {
    const destino = v.destino ? new URL(v.destino) : null;
    const codigo = destino?.searchParams.get("code") ?? null;
    if (!codigo) {
      const recusa = destino ? `${destino.searchParams.get("error_code") ?? destino.searchParams.get("error") ?? ""}: ${destino.searchParams.get("error_description") ?? ""}` : v.texto.slice(0, 300);
      return { acesso: null, renovacao: null, veioCodigo: false, status: v.status, corpo: recusa, fim: (v.destino ?? v.url).split("?")[0]! };
    }
    const t = await this.sis[s].auth.trocarCodigo(codigo, verificador);
    return {
      acesso: t.ok ? t.corpo.access_token : null,
      renovacao: t.ok ? (t.corpo.refresh_token ?? null) : null,
      veioCodigo: true,
      status: t.status,
      corpo: t.ok ? "" : JSON.stringify(t.corpo).slice(0, 300),
      fim: volta,
    };
  }

  // ------------------------------------------------------------------------ as proteções e o modo da prova

  /**
   * O que há de fato no banco do sistema, lido direto do catálogo (não da função que decide, que no modo
   * sem-gatilho está anulada).
   */
  medirModo(s: Sistema): Medida {
    const l = this.sql(
      s,
      `select (select count(*) from pg_trigger where tgrelid = 'auth.identities'::regclass and tgname in ('hub_vigiar_identidades','hub_identidade_mudou') and tgenabled in ('O','A')),
              (select prosrc like '%assinatura_das_protecoes%' from pg_proc where oid = 'public.situacao_das_protecoes()'::regprocedure),
              public.situacao_das_protecoes()`,
    )[0]!;
    return { gatilhos: l[0] === "2", falharFechado: l[1] === "t", situacao: l[2]! };
  }
  gatilhoInstalado(s: Sistema): { instalado: boolean; falharFechado: boolean } {
    const m = this.medirModo(s);
    return { instalado: m.gatilhos, falharFechado: m.falharFechado };
  }
  /** Põe os dois sistemas no mundo pedido e confere no banco que ficou assim. Antes de qualquer caso. */
  prepararModo(modo: Modo): void {
    for (const s of ["a", "b"] as const) {
      if (modo === "sem-gatilho") {
        exigirBancoLocal(this.amb.chaves[s].db);
        comoDonoDoBanco(s, SQL_DESLIGA_GATILHOS + SQL_ANULA_FALHAR_FECHADO);
      }
      const medido = modoMedido(this.medirModo(s));
      if (medido !== modo) throw new Error(`o sistema ${s} devia estar no modo ${modo}, mas o banco diz: ${medido}`);
    }
  }
  /** Desliga e religa os gatilhos de um sistema (caso 3.fecha). */
  mudarGatilhos(s: Sistema, ligados: boolean): void {
    exigirBancoLocal(this.amb.chaves[s].db);
    comoDonoDoBanco(s, ligados ? SQL_LIGA_GATILHOS : SQL_DESLIGA_GATILHOS);
    if (this.medirModo(s).gatilhos !== ligados) throw new Error(`os gatilhos do sistema ${s} não ficaram ${ligados ? "ligados" : "desligados"}`);
  }
  /** Não espera os 6 minutos depois da volta dos gatilhos. O caso diz na evidência que adiantou o relógio. */
  adiantarAVolta(s: Sistema): void {
    this.sql(s, SQL_ADIANTA_A_VOLTA);
    const agora = this.medirModo(s).situacao;
    if (agora !== "de_pe") throw new Error(`as proteções do sistema ${s} não voltaram: ${agora}`);
  }

  // --------------------------------------------------------------------------------- a senha e as sessões

  /** Não espera os 2 minutos da trava da senha depois que a conta liga. O caso diz isso na evidência. */
  vencerTravaDaSenha(s: Sistema, conta: string): void {
    this.sql(s, `update public.hub_credencial set ate = now() - interval '1 second' where user_id = ${Mundo.uuid(conta)}`);
  }
  /** Pergunta ao banco, sem deixar rastro: você aceitaria trocar a senha desta conta agora? */
  bancoRecusaTrocaDeSenha(s: Sistema, conta: string): "recusou" | "deixou" | "erro" {
    try {
      this.sql(s, `begin; update auth.users set encrypted_password = 'pergunta' where id = ${Mundo.uuid(conta)}; rollback;`);
      return "deixou";
    } catch (e) {
      const saida = `${(e as { stderr?: unknown }).stderr ?? ""} ${e instanceof Error ? e.message : String(e)}`;
      return saida.includes(MSG_CREDENCIAL) ? "recusou" : "erro";
    }
  }
  /** Resumo do valor guardado da senha: serve para ver se mudou, sem escrever o valor em lugar nenhum. */
  senhaNoBanco = (s: Sistema, conta: string) => this.sql(s, `select md5(coalesce(encrypted_password, '')) from auth.users where id = ${Mundo.uuid(conta)}`)[0]?.[0] ?? "";
  sessaoExisteNoAuth = (s: Sistema, sessao: string) => this.sql(s, `select count(*) from auth.sessions where id = ${Mundo.uuid(sessao)}`)[0]![0] === "1";
  /** Códigos de entrada que o Auth guarda para uma conta, ainda não trocados. */
  codigosPendentes = (s: Sistema, conta: string) => Number(this.sql(s, `select count(*) from auth.flow_state where user_id = ${Mundo.uuid(conta)}`)[0]![0]);

  /**
   * Pergunta ao banco do sistema, sem deixar rastro (a transação é desfeita): você aceitaria esta identidade
   * do Hub nesta conta? "recusou" exige a mensagem do gatilho. Erro de outro tipo é "erro", nunca recusa.
   */
  bancoRecusaIdentidade(s: Sistema, conta: string, sub: string): "recusou" | "deixou" | "erro" {
    const dados = JSON.stringify({ sub, email_verified: true });
    try {
      this.sql(
        s,
        `begin;
         insert into auth.identities (provider_id, user_id, provider, identity_data, created_at, updated_at)
           values (${Mundo.uuid(sub)}, ${Mundo.uuid(conta)}, ${Mundo.lit(PROVEDOR_HUB)}, ${Mundo.lit(dados)}::jsonb, now(), now());
         rollback;`,
      );
      return "deixou";
    } catch (e) {
      const saida = `${(e as { stderr?: unknown }).stderr ?? ""} ${e instanceof Error ? e.message : String(e)}`;
      return saida.includes(MSG_GATILHO_IDENTIDADE) ? "recusou" : "erro";
    }
  }

  /** Quantas linhas um token lê de uma tabela qualquer do sistema. Só 200 é resposta; outro status é erro. */
  async contarNaApi(s: Sistema, acesso: string, tabela: string, coluna: string): Promise<number> {
    const r = await new Dados(urlApi(s), this.amb.chaves[s].anon, acesso).ler(tabela, `select=${coluna}`);
    if (r.status !== 200 || !Array.isArray(r.corpo)) throw new Error(`leitura de ${tabela} do sistema ${s} respondeu ${r.status}: isso é erro, não negativa`);
    return r.corpo.length;
  }

  // ------------------------------------------------------------------------------ troca de e-mail até o fim

  /** A caixa de teste local do Supabase (guarda todo e-mail que o Auth manda). Porta: a da API + 3. */
  private caixa = (p: Papel) => `http://127.0.0.1:${PORTAS[p].api + 3}`;

  /** Links de confirmação que chegaram para um endereço. Espera um pouco, porque o envio não é imediato. */
  async linksDeConfirmacao(p: Papel, endereco: string, esperaS = 15): Promise<LinkDeConfirmacao[]> {
    const alvo = endereco.toLowerCase();
    const inicio = Date.now();
    for (;;) {
      const lista = await fetch(`${this.caixa(p)}/api/v1/messages?limit=200`, { signal: AbortSignal.timeout(8000) });
      if (!lista.ok) throw new Error(`a caixa de teste de "${p}" respondeu ${lista.status}`);
      const mensagens = ((await lista.json()) as { messages?: { ID: string; To?: { Address?: string }[] }[] }).messages ?? [];
      const achados: LinkDeConfirmacao[] = [];
      for (const msg of mensagens.filter((x) => (x.To ?? []).some((t) => (t.Address ?? "").toLowerCase() === alvo))) {
        const r = await fetch(`${this.caixa(p)}/api/v1/message/${msg.ID}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`a caixa de teste de "${p}" respondeu ${r.status} ao abrir a mensagem`);
        const corpo = (await r.json()) as { Text?: string; HTML?: string };
        achados.push(...linksNoCorpo(`${corpo.Text ?? ""}\n${corpo.HTML ?? ""}`));
      }
      const unicos = achados.filter((l, i) => achados.findIndex((o) => o.token === l.token) === i);
      if (unicos.length > 0 || (Date.now() - inicio) / 1000 > esperaS) return unicos;
      await dormir(1);
    }
  }

  /** Abre um link de confirmação no Auth local, qualquer que seja o endereço escrito no e-mail. */
  async confirmar(p: Papel, link: LinkDeConfirmacao): Promise<{ status: number; comErro: boolean }> {
    const q = new URLSearchParams({ token: link.token, type: link.tipo, redirect_to: urlWeb(p) });
    const r = await fetch(`${urlApi(p)}/auth/v1/verify?${q}`, { headers: { apikey: this.amb.chaves[p].anon }, redirect: "manual", signal: AbortSignal.timeout(10000) });
    const destino = r.headers.get("location") ?? "";
    await r.arrayBuffer();
    return { status: r.status, comErro: r.status >= 400 || /[?#&]error(_code|_description)?=/.test(destino) };
  }

  /**
   * Pede a troca do próprio e-mail e vai até o fim: abre os links que chegaram ao endereço antigo e ao novo.
   * Sem isso, "a API respondeu 200" não diz nada: o e-mail só muda depois da confirmação.
   *
   * `comPkce`: a confirmação termina num código, e não numa sessão aberta na hora. Num sistema ligado ao Hub
   * isso faz diferença: sem PKCE, o Auth abre uma sessão no fim da confirmação, o gancho do token a nega e a
   * troca INTEIRA é desfeita, seja o endereço qual for. A recusa não diria nada sobre a proteção do e-mail.
   */
  async trocarEmail(p: Papel, acesso: string, antigo: string, novo: string, comPkce = false): Promise<{ pedido: number; recusa?: string; linksRecebidos: number; confirmacoes: { status: number; comErro: boolean }[] }> {
    const auth = p === "hub" ? this.hub.auth : this.sis[p].auth;
    const pedido = await auth.atualizar(acesso, { email: novo, ...(comPkce ? { code_challenge: novoPkce().desafio, code_challenge_method: "s256" } : {}) });
    if (!pedido.ok) return { pedido: pedido.status, recusa: JSON.stringify(pedido.corpo).slice(0, 300), linksRecebidos: 0, confirmacoes: [] };
    const links = [...(await this.linksDeConfirmacao(p, antigo)), ...(await this.linksDeConfirmacao(p, novo))].filter((l) => l.tipo === "email_change");
    const confirmacoes: { status: number; comErro: boolean }[] = [];
    for (const l of links) confirmacoes.push(await this.confirmar(p, l));
    return { pedido: pedido.status, linksRecebidos: links.length, confirmacoes };
  }

  // --------------------------------------------------------------------------------------------- os vigias

  /** O que o canal de avisos de mentira recebeu. */
  async avisosDoTime(): Promise<{ quem: string; texto: string; cru: string; em: string }[]> {
    const r = await fetch(`http://127.0.0.1:${PORTAS.falso}/avisos`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(`o canal de avisos respondeu ${r.status}`);
    return ((await r.json()) as { avisos: { quem: string; texto: string; cru: string; em: string }[] }).avisos;
  }
  /** Para ou religa os relógios de um servidor da prova. Parados, o vigia só anda se a tarefa agendada do banco o acordar. */
  async pararRelogios(papel: Papel, parados: boolean): Promise<void> {
    const status = papel === "hub" ? (await this.time("/__teste/relogios", { parados })).status : (await this.local(papel, "/__teste/relogios", { parados })).status;
    if (status !== 200) throw new Error(`não consegui mudar os relógios de ${papel} (${status})`);
  }
  private readonly cofrePronto = new Set<Papel>();
  /** Há quantos segundos cada vigia deu sinal; nulo = nunca. */
  idadeDoVigia = (papel: Papel) => Number(this.sql(papel, "select coalesce(public.vigia_idade_s(), 1e9)")[0]![0]);
  /** Agenda o vigia com o MESMO arquivo que se usa no ar. O endereço é o servidor da prova, visto de dentro do contêiner. */
  agendarVigia(papel: Papel): void {
    if (!this.cofrePronto.has(papel)) {
      this.sql(papel, `create extension if not exists supabase_vault; select vault.create_secret(${Mundo.lit(`http://${HOST_INTERNO}:${PORTAS[papel].web}/vigia`)}, 'vigia_url') where not exists (select 1 from vault.secrets where name = 'vigia_url'); select vault.create_secret(${Mundo.lit(this.seg.vigia)}, 'vigia_segredo') where not exists (select 1 from vault.secrets where name = 'vigia_segredo')`);
      this.cofrePronto.add(papel);
    }
    this.sql(papel, readFileSync(join(RAIZ, "agendar", "vigia.sql"), "utf8"));
  }
  desagendarVigia = (papel: Papel) => this.sql(papel, "do $$ begin if to_regclass('cron.job') is not null then perform cron.unschedule(jobid) from cron.job where jobname like 'hub-vigia%'; end if; end $$");
  voltasDoVigia = (papel: Papel) => Number(this.sql(papel, "select voltas from public.hub_vigia")[0]![0]);
  /** Bate na porta do vigia, como a tarefa agendada faz. */
  async acordarVigia(papel: Papel): Promise<{ status: number; trabalhou: boolean }> {
    const r = await fetch(`${urlWeb(papel)}/vigia`, { method: "POST", headers: { authorization: `Bearer ${this.seg.vigia}` }, body: "{}", signal: AbortSignal.timeout(60_000) });
    return { status: r.status, trabalhou: ((await r.json()) as { trabalhou?: boolean }).trabalhou === true };
  }

  // --------------------------------------------------------------------------------------------- Hub fora

  private conteineresDoHub(): string[] {
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", `name=${PROJETO_DO_HUB}`], { encoding: "utf8" }).split(/\s+/).filter(Boolean);
    if (ids.length === 0) throw new Error("não achei os contêineres do Hub");
    return ids;
  }
  pararHub(): void {
    execFileSync("docker", ["stop", ...this.conteineresDoHub()], { encoding: "utf8" });
  }
  async ligarHub(): Promise<void> {
    execFileSync("docker", ["start", ...this.conteineresDoHub()], { encoding: "utf8" });
    const voltou = await this.esperar(async () => (await this.hub.auth.saude().catch(() => ({ ok: false }))).ok, 120, 3);
    if (voltou === null) throw new Error("o Hub não voltou em 120 s");
  }
}

/** Só o que o Postgres disse que está errado. A linha "LINE 1:" repete um pedaço da consulta, e fica de fora. */
export function erroDoPsql(stderr: string, segredos: string[] = []): string {
  const linhas = stderr.split(/\r?\n/).filter((l) => /\b(ERROR|FATAL|PANIC):|could not|connection/i.test(l) && !/^LINE \d+:/.test(l));
  let saida = linhas.join(" ").replace(/postgres(ql)?:\/\/\S+/g, "[removido]").slice(0, 400);
  for (const s of segredos) saida = saida.split(s).join("[removido]");
  return saida || "sem mensagem";
}

/**
 * O sistema já sabe tudo o que o time disse sobre a conta? `linha`: hub_sub, ativo e bloqueio no Auth, como o psql devolve.
 * Sem acesso dado, basta saber de quem é a conta.
 */
export const prontaNoSistema = (linha: string[] | undefined, hubId: string, comAcesso: boolean) => linha?.[0] === hubId && (!comAcesso || (linha[1] === "t" && linha[2] === "f"));

/** O que uma tentativa feita direto no Auth do sistema devolveu. `corpo`: a recusa, quando não saiu token. */
export interface TentativaDireta {
  acesso: string | null;
  renovacao: string | null;
  /** O Auth chegou a devolver um código (a recusa, se houve, foi na troca do código, onde roda o gancho). */
  veioCodigo: boolean;
  status: number;
  corpo: string;
  fim: string;
}

/** O código de 6 números que o aplicativo do celular mostra agora para uma chave (RFC 6238: SHA-1, 30 segundos). */
export function codigoTotp(chave: string, agora = Date.now()): string {
  const letras = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...chave.toUpperCase().replace(/=+$/, "")].map((l) => letras.indexOf(l).toString(2).padStart(5, "0")).join("");
  const segredo = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const passo = Buffer.alloc(8);
  passo.writeBigUInt64BE(BigInt(Math.floor(agora / 30_000)));
  const h = createHmac("sha1", segredo).update(passo).digest();
  return String((h.readUInt32BE(h[19]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

export interface LinkDeConfirmacao {
  token: string;
  tipo: string;
}

/** Acha os links de confirmação do Auth no corpo de um e-mail (texto ou HTML, com "&" ou "&amp;"). */
export function linksNoCorpo(corpo: string): LinkDeConfirmacao[] {
  const achados: LinkDeConfirmacao[] = [];
  for (const m of corpo.matchAll(/\/verify\?token=([A-Za-z0-9_-]+)(?:&amp;|&)type=([a-z_]+)/g)) {
    if (!achados.some((l) => l.token === m[1])) achados.push({ token: m[1]!, tipo: m[2]! });
  }
  return achados;
}

/** O motivo que uma página da prova mostrou numa recusa, como o Auth o deu. Null se a página não traz motivo. */
export function motivoDaPagina(html: string): string | null {
  const achado = /<p [^>]*id="erro"[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1]?.trim();
  return achado ? achado.replace(/&#(\d+);/g, (_t, n: string) => String.fromCharCode(Number(n))).slice(0, 300) : null;
}

/** O código do Auth que a página mostrou na recusa ("... [signup_disabled]"), ou null. */
export const codigoDaPagina = (html: string): string | null => /\[([a-z_]+)\]$/.exec(motivoDaPagina(html) ?? "")?.[1] ?? null;

/** O número da sessão escrito num token de acesso. Só lê; não confere assinatura. */
export function sessaoDoToken(token: string): string {
  const dados = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { session_id?: string };
  if (!dados.session_id) throw new Error("o token não traz o número da sessão");
  return dados.session_id;
}

/** Só 200 com lista é resposta do banco. Lista vazia = o banco negou. Outro status = erro, não negativa. */
export function leituraDaApi(status: number, corpo: unknown, onde: string): string[] {
  if (status !== 200 || !Array.isArray(corpo)) throw new Error(`leitura de ${onde} respondeu ${status}: isso é erro, não negativa`);
  return (corpo as { texto: string }[]).map((l) => l.texto);
}

/** true = entrega; false = caiu (401 ou 403). Qualquer outro status é erro do caso. */
export function estadoDaPagina(status: number, texto: string, onde: string): boolean {
  if (status === 401 || status === 403) return false;
  if (status !== 200) throw new Error(`${onde} respondeu ${status}: isso é erro, não queda`);
  const registros = (JSON.parse(texto) as { registros?: unknown }).registros;
  if (!Array.isArray(registros) || registros.length === 0) throw new Error(`${onde} respondeu 200 sem registros`);
  return true;
}

/** O gancho do Hub recusou? Exige resposta 4xx (não 5xx) e a mensagem do gancho no corpo. */
export function recusaDoGancho(status: number, texto: string, mensagem: string): "recusou" | "sem_mensagem" | "erro" | "deixou" {
  if (status >= 200 && status < 300) return "deixou";
  if (status >= 500) return "erro";
  return texto.includes(mensagem) ? "recusou" : "sem_mensagem";
}

export const resumoCurto = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 12);
