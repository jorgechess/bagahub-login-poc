// Páginas e servidor do Hub: login, troca de senha, consentimento, ligar Google, equipe e entrega de avisos.
import { Auth, Dados, consultarUsuario, type Tokens } from "../lib/supabase.ts";
import { PROVEDOR_GOOGLE_FALSO, retornoDoSistema, type Sistema } from "../config.ts";
import { randomBytes } from "node:crypto";
import { destinoSeguro, ehEmbaralhado, ehUuid, embaralhar, enderecoInterno, enderecoQueNaoExiste, embaralharCom, escaparIlike, nickValido, novoPkce, nivelDaSessao, numeroDaSessao, problemaDaSenha, senhaConfere } from "../lib/regras.ts";
import type { Destino } from "../vigia/aviso.ts";
import { criarVigiaDoHub } from "../vigia/hub.ts";
import { atender } from "../vigia/pedido.ts";
import { paraRegistro } from "../lib/limpeza.ts";
import { ESPERE, NINGUEM, NaoRespondeu, TENTE_JA, firme, passageira, semLancar } from "./firme.ts";
import { MUITAS, abriuAPagina, criarFreio, type Visitante } from "./freio.ts";
import { Guarda, armarioNoBanco } from "./guarda.ts";
import { exigirMarca, marca, recursos } from "./marca.ts";
import { criarApp, json, redirecionar, type App, type Ctx } from "./mini.ts";
import { EQUIPE, ajuda, alerta, botao, campoDaSenhaNova, campoDeSenha, campoDoCodigo, campoDoNick, copiar, curto, depois, escondido, espera, formulario, guia, h, link, lista, motivo, paginaDeErro, placa, quandoFoi, recado, responder, secao, segredo, semEspacos, solto, type Html } from "./pagina.ts";
import { rotasDosDonos } from "./donos.ts";
import { rotasDaEquipe } from "./equipe.ts";
import { recusaNaResposta, recusaNoEndereco } from "./recusas.ts";

export { depoisDaTentativa } from "../vigia/hub.ts";

export interface ConfigHub {
  api: string;
  web: string;
  anon: string;
  servico: string;
  /** Segredo que o Hub apresenta a cada sistema (checagem de colisão e avisos). Só os sistemas que existem. */
  hubParaSistema: Partial<Record<Sistema, string>>;
  webDoSistema: Partial<Record<Sistema, string>>;
  /** Para onde o Auth de cada sistema volta depois da entrada. Sem isto, os endereços fixos da prova local. */
  voltaDoSistema?: Partial<Record<Sistema, string>>;
  /** Com ela, a sessão mora no banco e vale em todas as cópias. Sem ela, na memória deste processo: só para teste. */
  chaveDaSessao?: Buffer;
  /** Roda na Vercel: sem relógios, e o trabalho de depois da resposta termina antes dela. */
  semProcesso?: boolean;
  /** Como saber o endereço de quem visita, onde alguém o garante (Vercel). Sem isto, não há freio por endereço. */
  visitante?: Visitante;
  /** Para onde vão os avisos ao time. */
  aviso?: Destino;
  /** O segredo com que a tarefa agendada acorda o vigia por aqui (POST /vigia). Sem ele, a rota recusa tudo. */
  segredoDoVigia?: string;
  /** Liga os atalhos de teste (/__teste/...). Nunca em produção. */
  modoTeste: boolean;
}

export interface Pessoa {
  id: string;
  nick: string;
  papel_hub: string;
  ativo: boolean;
  trocar_senha: boolean;
}

const SISTEMAS = ["a", "b"] as const satisfies readonly Sistema[];
const ehSistema = (v: unknown): v is Sistema => (SISTEMAS as readonly unknown[]).includes(v);
/** Quanto uma entrega de avisos pedida por uma página pode durar. O que não couber fica na fila, para o vigia. */
const TEMPO_DA_ENTREGA_MS = 4_000;
/** O que um ato da equipe responde: a rota JSON o devolve como está, e a página o põe em palavras. */
export interface Saida {
  status: number;
  corpo: Record<string, unknown>;
  /** Falha sem resposta certa (5xx): o ato pode ter sido feito. A página não pode dizer que nada mudou. Não vai no JSON. */
  incerto?: boolean;
}
const PAPEIS_NO_SISTEMA = ["jogador", "coach", "admin"];
/** Quantas vezes errar a senha atual, ou o código do celular, antes de a sessão acabar. */
const ERROS_ATE_SAIR = 5;

export interface SistemaDoCadastro {
  id: Sistema;
  nome: string;
  client_id?: string;
}
/** O que a conta conta sobre as mudanças da senha dela. */
interface MudancaDaSenha {
  em: string;
  o_que: string;
}
/** Por que a pessoa não segue para o sistema quando ele não aceitou a senha dela. Nestes casos nada mudou no sistema. */
const MOTIVOS = ["nao_liberado", "bloqueada", "entrada_social", "sem_conta", "outra_pessoa", "sem_resposta"] as const;
type Motivo = (typeof MOTIVOS)[number];
/** O que o time lê sobre uma senha que não é a mesma nos dois lugares. */
const O_QUE_FALTA_NA_SENHA: Record<string, string> = {
  por_enviar: "a senha nova ainda não chegou ao sistema; o Hub continua tentando. Se a antiga vazou, retire o acesso no próprio sistema até ela chegar",
  confirmada: "o sistema guardou a senha nova e espera a pessoa entrar pelo Hub; até lá, vale nele o login de sempre",
  nao_liberado: "o sistema não abriu o Hub para esta pessoa: ela usa o login e a senha de lá",
  bloqueada: "a pessoa está retirada no próprio sistema",
  entrada_social: "a conta tem outra entrada social ligada no sistema; tire essa ligação lá",
  antiga: "o sistema tem uma senha mais nova que a do Hub (o Hub foi restaurado de uma cópia?); peça à pessoa para trocar a senha",
  sem_conta: "o sistema não tem conta desta pessoa; confira a ligação",
  outra_pessoa: "no sistema, a conta está com outra pessoa; confira a ligação",
  falta_a_pessoa_trocar: "o time mandou trocar, e a pessoa ainda não escolheu a nova; no sistema a de antes não abre mais a reserva",
  trocada_por_fora: "a senha do Hub foi mudada fora da página. Mande a pessoa trocar",
};

/** A auditoria em português, para o time. O que não está aqui aparece com o nome que tem no banco. */
const O_QUE_FOI_FEITO: Record<string, (alvo: Record<string, unknown>) => string> = {
  cadastro: () => "cadastrou",
  ligacao: (a) => `${a.aCriar ? "mandou criar a conta de" : "confirmou a conta de"}`,
  ligacao_recusada: () => "recusou a ligação de",
  ligacao_apagada: () => "apagou a ligação de",
  concessao: () => "deu acesso a",
  retirada: () => "retirou o acesso de",
  senha_trocada: () => "trocou a própria senha:",
  troca_exigida: (a) => (a.provisoria ? "PÔS UMA SENHA PROVISÓRIA na conta de" : "mandou trocar a senha:"),
  papel: (a) => (a.papel === "nenhum" ? "tirou do time" : `deu o papel "${String(a.papel)}" a`),
  segunda_etapa_tirada: () => "tirou a segunda etapa (e o papel) de",
  dono_pelo_painel: () => "nomeou dono, pelo painel do banco,",
  pool: (a) => `mudou a pool (${a.mandava ? `de "${String(a.de ?? "sem pool")}" ` : ""}para "${String(a.para ?? "sem pool")}") de`,
  nick: (a) => `trocou o nick "${String(a.de)}" por "${String(a.para)}":`,
  cadastro_de_novo: () => "mandou de novo aos sistemas a pool e o nick de",
  cadastro_copiado: (a) => `trouxe do sistema ${[a.pool ? `a pool "${String(a.pool)}"` : "", a.nick ? "o nick" : ""].filter(Boolean).join(" e ")} de`,
  cadastro_solto: () => "deixou de mandar na pool e no nick de",
  pool_criada: (a) => `criou a pool "${String(a.pool)}"`,
  pool_mudou: (a) => `mudou a pool "${String(a.antes)}" para "${String(a.pool)}"${a.ativa ? "" : ", fechada"}`,
  pool_ligada: (a) => `${a.para === null ? "desfez" : "definiu"} o par da pool "${String(a.pool)}"`,
};
const quando = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });

export function criarHub(cfg: ConfigHub): App & { parar: () => void } {
  exigirMarca(cfg.modoTeste);
  const auth = new Auth(cfg.api, cfg.anon);
  const admin = new Auth(cfg.api, cfg.servico);
  const banco = new Dados(cfg.api, cfg.servico);
  const app = criarApp("sid_hub", cfg.web.startsWith("https://"), { origem: () => cfg.web, recursos, paginaDeErro: paginaDeErro(), terminarAntes: cfg.semProcesso, guarda: cfg.chaveDaSessao && new Guarda(armarioNoBanco(banco), cfg.chaveDaSessao) });
  const freio = criarFreio(banco, cfg.chaveDaSessao, cfg.visitante);
  /** Antes de criar uma linha para quem ainda não entrou. Falso: a pessoa já tem a resposta. */
  async function podeVisitar(c: Ctx): Promise<boolean> {
    if (!abriuAPagina(c.req)) return json(c.res, 403, { erro: "abra esta página direto" }), false;
    if (await freio(c.req, "visita")) return true;
    return aviso(c, 429, "Espere um minuto", MUITAS, link("Voltar", "/login"), null), false;
  }
  /** Os sistemas ligados a este Hub, dos que ele conhece. */
  const ligados = SISTEMAS.filter((s) => cfg.hubParaSistema[s] !== undefined);
  const caminhoCortado: Record<Sistema, boolean> = { a: false, b: false };
  /** A entrega de avisos e senhas mora em src/vigia/hub.ts: a tarefa agendada usa a mesma, sem este servidor. */
  const { entregarSenha, entregarAvisos, vigiar } = criarVigiaDoHub({ api: cfg.api, servico: cfg.servico, hubParaSistema: cfg.hubParaSistema, webDoSistema: cfg.webDoSistema, aviso: cfg.aviso, cortado: (s) => caminhoCortado[s] });

  async function pessoaDaSessao(c: Ctx): Promise<Pessoa | null> {
    const acesso = c.sessao.tokens?.access_token;
    if (!acesso) return null;
    const u = await firme(auth.usuario(acesso));
    if (!u.ok) {
      c.sessao.tokens = undefined; // o Auth disse que este token não vale mais
      return null;
    }
    const p = await firme(banco.ler<Pessoa>("pessoas", `select=id,nick,papel_hub,ativo,trocar_senha&id=eq.${u.corpo.id}`));
    return p.ok ? (p.corpo[0] ?? null) : null;
  }

  /** A API de dados com o token da própria pessoa: quem decide o que ela pode é o banco, pelo token conferido. */
  const comoAPessoa = (c: Ctx) => new Dados(cfg.api, cfg.anon, c.sessao.tokens!.access_token);

  /** O papel que vale nesta sessão. Sem a segunda etapa, "nenhum", qualquer que seja o papel da pessoa. */
  async function papelEmVigor(c: Ctx): Promise<string> {
    if (!c.sessao.tokens) return "nenhum";
    const r = await firme(comoAPessoa(c).rpc<string>("papel_em_vigor", {}));
    return r.ok && (r.corpo === "equipe" || r.corpo === "dono") ? r.corpo : "nenhum";
  }

  async function exigirEquipe(c: Ctx): Promise<Pessoa | null> {
    const p = await pessoaDaSessao(c);
    if (!p || !p.ativo || (await papelEmVigor(c)) === "nenhum") {
      json(c.res, 403, { erro: "só o time, com a segunda etapa" });
      return null;
    }
    return p;
  }
  /** O que aconteceu com a senha da própria pessoa nos últimos 30 dias, pelo token dela. Null: a leitura falhou. */
  async function historicoDaSenha(c: Ctx): Promise<MudancaDaSenha[] | null> {
    const r = await comoAPessoa(c).rpc<MudancaDaSenha[]>("historico_da_minha_senha", {});
    return r.ok && Array.isArray(r.corpo) ? r.corpo : null;
  }
  /**
   * O alerta da senha provisória. Aparece ao criar a senha e na conta, e não há como dispensar: quem usasse uma provisória
   * no lugar da pessoa apagaria o rastro. Falhou a leitura, a tela diz.
   */
  function alertaDaSenha(mudancas: MudancaDaSenha[] | null): Html | null {
    if (!mudancas) return alerta(h`<p>Não consegui ver as últimas mudanças da sua senha.</p>`);
    const provisorias = mudancas.filter((m) => m.o_que === "provisoria");
    if (provisorias.length === 0) return null;
    return alerta(h`<p><strong>A equipe definiu uma senha provisória para você</strong>${provisorias.map((m) => h`<br><time datetime="${m.em}">Em ${quandoFoi(m.em)}.</time>`)}</p><p>Se você não pediu, avise um dono do ${marca.nome}: quem criou essa senha pode ter entrado na sua conta.</p>`);
  }

  /** Os sistemas do cadastro, na ordem do id. É daqui, e só daqui, que sai o nome que as telas mostram. */
  async function cadastro(): Promise<SistemaDoCadastro[]> {
    const r = await banco.ler<SistemaDoCadastro>("sistemas", "select=id,nome,client_id&ativo=eq.true&order=id");
    if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`não consegui ler os sistemas (${r.status})`);
    return r.corpo;
  }
  const nomeDe = (s: Sistema, sistemas: SistemaDoCadastro[]) => sistemas.find((x) => x.id === s)?.nome || `Sistema ${s.toUpperCase()}`;
  /** Para os textos: os nomes curtos dos sistemas em que a pessoa entra. Se não der para ler, a frase sai sem eles. */
  async function sistemasDaPessoa(p: Pessoa): Promise<string[]> {
    try {
      const [sistemas, a] = await Promise.all([cadastro(), banco.ler<{ sistema_id: string }>("acessos", `select=sistema_id&pessoa_id=eq.${p.id}`)]);
      return a.ok ? sistemas.filter((s) => a.corpo.some((x) => x.sistema_id === s.id)).map((s) => curto(s.nome)) : [];
    } catch {
      return [];
    }
  }
  /** O sistema para onde a pessoa vai, antes de ela entrar: o banco acha o pedido de autorização e lê o cadastro. */
  async function sistemaDoPedido(autorizacao: string | null): Promise<SistemaDoCadastro | null> {
    if (!autorizacao) return null;
    const r = await banco.rpc<SistemaDoCadastro | null>("sistema_do_pedido", { p_autorizacao: autorizacao }).catch(() => null);
    return r?.ok && r.corpo && ehSistema(r.corpo.id) && typeof r.corpo.nome === "string" ? r.corpo : null;
  }
  /** O número do pedido de autorização que está dentro do destino, também quando ele passa pela troca de senha. */
  function pedidoNoDestino(destino: string): string | null {
    const u = new URL(destinoSeguro(destino), "http://interno.invalid");
    if (u.pathname === "/trocar-senha" || u.pathname === "/conta/duas-etapas") return pedidoNoDestino(u.searchParams.get("next") ?? "/");
    return u.pathname === "/oauth/consent" ? u.searchParams.get("authorization_id") : null;
  }
  /** Criar a senha e depois seguir para o destino. Se o destino já é essa página, ele basta: não se troca duas vezes. */
  const trocarAntesDe = (destino: string) => (new URL(destino, "http://interno.invalid").pathname === "/trocar-senha" ? destino : `/trocar-senha?next=${encodeURIComponent(destino)}`);
  /** Começa a entrada de novo, pelo sistema: um pedido de autorização vale uma vez, e por poucos minutos. */
  const entradaDo = (s: Sistema) => `${cfg.webDoSistema[s]}/entrar`;

  // ------------------------------------------------------------------------------------------------- telas

  const MINHA_CONTA = { texto: "Minha conta", para: "/conta" };
  const VOLTAR = { texto: "Voltar", para: "/conta" };

  /** Entrar. A mensagem de erro é sempre a mesma, exista o nick ou não, e marca os dois campos. */
  async function telaDeEntrar(c: Ctx, status: number, op: { next: string; nick?: string; erro?: string; dica?: string }): Promise<void> {
    const s = await sistemaDoPedido(pedidoNoDestino(op.next));
    const noErro = op.erro !== undefined;
    responder(c.res, status, {
      titulo: "Entrar",
      corpo: placa(
        "Entrar",
        s && guia(`Você vai entrar no ${s.nome}.`),
        formulario("/login", [
          op.erro && recado(op.erro, op.dica),
          escondido("next", op.next),
          campoDoNick({ valor: op.nick?.slice(0, 60), noErro, foco: noErro && !op.nick }),
          campoDeSenha({ auto: "current-password", ultimo: true, noErro, foco: noErro && !!op.nick }),
          botao("Entrar"),
          depois("Esqueceu a senha?", `Fale com ${EQUIPE}. Ela cria uma senha provisória para você entrar.`),
        ]),
        true,
      ),
    });
  }

  type CampoDaTroca = "atual" | "nova" | "repetir";
  /** Criar a senha (obrigatória) ou trocar (porque quis). O erro volta aqui, no campo dele, e nenhuma senha volta escrita. */
  async function telaDaSenha(c: Ctx, p: Pessoa, status: number, next: string, erro?: { campo: CampoDaTroca | null; texto: string }): Promise<void> {
    const obrigatoria = p.trocar_senha;
    const [mudancas, nomes] = await Promise.all([historicoDaSenha(c), obrigatoria ? [] : sistemasDaPessoa(p)]);
    const no = (campo: CampoDaTroca) => (erro?.campo === campo ? erro.texto : undefined);
    const nosSistemas = nomes.length > 0 ? ` N${lista("no", nomes).slice(1)} também, se já entra ${nomes.length > 1 ? "neles" : "nele"} pelo ${marca.nome}.` : "";
    const titulo = obrigatoria ? "Crie a sua senha" : "Trocar a senha";
    responder(c.res, status, {
      titulo,
      topo: obrigatoria ? null : VOLTAR,
      corpo: h`${alertaDaSenha(mudancas)}${placa(
        titulo,
        guia(obrigatoria ? `Outra pessoa pode conhecer a senha que você usou agora. Crie uma só sua: ela vale no ${marca.nome} e nos sistemas ligados a ele.` : `Você vai entrar de novo nos outros aparelhos.${nosSistemas}`),
        formulario("/trocar-senha", [
          erro?.campo === null && recado(erro.texto),
          escondido("next", next),
          // Para o gerenciador de senhas guardar a nova na conta certa. O servidor não o lê: quem é a pessoa diz a sessão.
          h`<input class="oculto" type="text" name="nick" value="${p.nick}" autocomplete="username" readonly tabindex="-1" aria-hidden="true">`,
          precisaDaAtual(c, p) && campoDeSenha({ nome: "atual", rotulo: "Senha atual", auto: "current-password", erro: no("atual") }),
          campoDaSenhaNova({ erro: no("nova") }),
          campoDeSenha({ nome: "repetir", rotulo: "Repita a senha nova", auto: "new-password", ultimo: true, erro: no("repetir") }),
          botao(obrigatoria ? "Criar a senha" : "Trocar a senha"),
        ]),
      )}`,
    });
  }

  /** O caminho para confirmar o código. `next`: para onde ir depois. Só caminho do próprio Hub, conferido ao chegar e ao sair. */
  const etapaPara = (next: string) => (next === "/" ? "/conta/duas-etapas" : `/conta/duas-etapas?next=${encodeURIComponent(next)}`);
  /** Um aviso, no preto: o que houve e o que fazer. */
  const aviso = (c: Ctx, status: number, titulo: string, texto: string | Html | (string | Html)[], acao: Html, topo: { texto: string; para: string } | null = MINHA_CONTA) => {
    const [primeiro, ...resto] = [texto].flat();
    responder(c.res, status, { titulo, topo, corpo: solto(titulo, [motivo(primeiro!), resto.map((t) => guia(t))], acao) });
  };
  const VOLTAR_AO_HUB = link(`Voltar ao ${marca.nome}`, "/");

  /** O login de sempre desta pessoa existe naquele sistema? Só quando o time ligou uma conta que já havia. Sem certeza, não. */
  async function temLoginDeSempre(pessoaId: string, s: Sistema): Promise<boolean> {
    const r = await banco.ler<{ alvo: { aCriar?: unknown } }>("auditoria", `select=alvo&o_que=eq.ligacao&alvo->>pessoa=eq.${pessoaId}&alvo->>sistema=eq.${s}&order=id.desc&limit=1`).catch(() => null);
    return r?.ok === true && Array.isArray(r.corpo) && r.corpo[0]?.alvo?.aCriar === false;
  }
  async function telaDoMotivo(c: Ctx, m: Motivo, s: Sistema, nome: string, p: Pessoa): Promise<void> {
    const c1 = curto(nome);
    const loginDeLa = link(`Ir para o login do ${c1}`, `${cfg.webDoSistema[s]}/`);
    const denovo = link("Tentar de novo", entradaDo(s));
    const espereOuFale = `Espere um minuto e tente de novo. Se continuar, fale com ${EQUIPE}.`;
    if (m === "nao_liberado") return aviso(c, 403, "Ainda não é por aqui", [`O ${nome} ainda não abriu a entrada pelo ${marca.nome} para você.`, `Entre com o login de sempre do ${c1}. Ele continua valendo.`], loginDeLa);
    if (m === "bloqueada") return aviso(c, 403, `Acesso retirado no ${c1}`, `O seu acesso ao ${nome} está retirado. Fale com ${EQUIPE}.`, VOLTAR_AO_HUB);
    if (m === "entrada_social") return aviso(c, 403, "Ainda não é por aqui", `A sua conta do ${c1} está ligada a outra entrada, como o Google. Entre por ela e avise ${EQUIPE}.`, loginDeLa);
    if (m === "sem_conta" || m === "outra_pessoa") return aviso(c, 403, "A sua conta ainda não foi confirmada", espereOuFale, denovo);
    // Sem resposta. Quem nasceu pelo Hub não tem login de sempre lá: não adianta mandá-la para ele.
    const antiga = await temLoginDeSempre(p.id, s);
    aviso(c, 403, `O ${nome} não respondeu`, [
      `A sua senha ${antiga ? "nova " : ""}já vale no ${marca.nome}, mas ainda não chegou ao ${c1}.`,
      antiga ? `Espere um minuto e tente de novo. Até lá, o login de sempre do ${c1} funciona com a senha de sempre.` : espereOuFale,
    ], denovo);
  }
  /**
   * O pedido de autorização não andou. Recusado pelo Auth (4xx): venceu, já foi usado ou não existe. Falha dele (5xx), limite
   * de pedidos (429) ou resposta sem endereço: o pedido pode estar bom, e a tela não diz que venceu.
   */
  async function telaDoPedidoInvalido(c: Ctx, autorizacao: string, r: { status: number; corpo: unknown }): Promise<void> {
    console.error(`[hub] pedido de autorização não andou (${r.status}): ${paraRegistro(r.corpo)}`);
    const s = await sistemaDoPedido(autorizacao);
    if (r.status < 400 || r.status >= 500 || r.status === 429) return aviso(c, 503, "Não consegui abrir a entrada agora", "Espere um minuto e tente de novo.", s ? link("Tentar de novo", entradaDo(s.id)) : VOLTAR_AO_HUB);
    aviso(c, 400, "O pedido de entrada venceu", s ? "Ele vale por poucos minutos. É só começar de novo." : "Ele vale por poucos minutos. Volte ao sistema em que você ia entrar e comece de novo.", s ? link(`Entrar no ${s.nome}`, entradaDo(s.id)) : VOLTAR_AO_HUB);
  }

  /** Identificadores de fora: pessoa é UUID, sistema é da lista. Null se não forem. */
  const idsDe = (f: Record<string, unknown>) => (ehUuid(f.pessoa_id) && ehSistema(f.sistema) ? { pessoaId: f.pessoa_id, sistema: f.sistema } : null);
  const IDS_RUINS: Saida = { status: 400, corpo: { erro: "pessoa ou sistema inválido" } };
  /** O mesmo, já respondendo 400. */
  function pessoaESistema(c: Ctx, f: Record<string, unknown>): { pessoaId: string; sistema: Sistema } | null {
    const ids = idsDe(f);
    if (!ids) json(c.res, IDS_RUINS.status, IDS_RUINS.corpo);
    return ids;
  }
  /** A resposta de uma função que o banco executou com o token da pessoa: a recusa dele já vem com a frase e, onde a página precisa, com o nome do caso. */
  function doBanco(r: { ok: boolean; status: number; corpo: unknown }, certo: Record<string, unknown>): Saida {
    if (r.ok) return { status: 200, corpo: certo };
    const { message, hint } = (r.corpo ?? {}) as { message?: unknown; hint?: unknown };
    const dito = r.status > 0 && r.status < 500;
    return { status: [400, 403, 404, 409].includes(r.status) ? r.status : 500, corpo: { erro: dito && typeof message === "string" ? message : "não gravado", ...(dito && typeof hint === "string" && hint ? { motivo: hint } : {}) }, incerto: !dito };
  }
  /**
   * Um ato que o banco não gravou. Recusa escrita por nós (PT4xx): o motivo e o status dela. O resto: o erro da rota, com o
   * detalhe, que só as rotas JSON mostram.
   */
  function naoGravou(r: { ok: boolean; status: number; corpo: unknown }, erro: string): Saida {
    const codigo = (r.corpo as { code?: unknown } | null)?.code;
    return typeof codigo === "string" && codigo.startsWith("PT4") ? doBanco(r, {}) : { status: 400, corpo: { erro, detalhe: r.corpo }, incerto: r.status >= 500 };
  }
  const responderDoBanco = (c: Ctx, r: { ok: boolean; status: number; corpo: unknown }, certo: Record<string, unknown>) => {
    const s = doBanco(r, certo);
    json(c.res, s.status, s.corpo);
  };
  /**
   * Confere uma senha ou um código, contando a tentativa ANTES: muitos pedidos ao mesmo tempo, em cópias diferentes, não passam
   * do limite. A quinta recusa acaba a sessão, aqui e no Auth. Falso: não conferiu, e a pessoa já tem a resposta.
   * `confere` lança NaoRespondeu quando ninguém conferiu: a tentativa é devolvida, e a sessão fica.
   */
  async function conferiu(c: Ctx, next: string, confere: () => Promise<boolean>, mostrar: (status: number, erro?: string) => Promise<void> | void): Promise<boolean> {
    const vez = await c.tentar();
    // Outro toque no botão já entrou, ou já saiu. Não encerra nada nem mexe no cookie: ele pode ser o da entrada nova.
    const mudou = () => telaDeEntrar(c, 401, { next, erro: "Sua entrada mudou. Entre de novo." });
    if (vez === null) return await mudou(), false;
    // Além do limite nada é conferido. Quem encerra é a quinta recusa: esta pode ser o segundo toque de quem está acertando.
    if (vez > ERROS_ATE_SAIR) return await telaDeEntrar(c, 401, { next, erro: "Erros demais. Entre de novo." }), false;
    try {
      if (await confere()) {
        await c.acertou();
        return true;
      }
    } catch (e) {
      if (!(e instanceof NaoRespondeu)) throw e;
      await c.devolver();
      await mostrar(503, `${TENTE_JA} ${ESPERE}`);
      return false;
    }
    if (!(await c.continua())) return await mudou(), false;
    if (vez < ERROS_ATE_SAIR) return await mostrar(400), false;
    const acesso = c.sessao.tokens?.access_token;
    c.trocarSessao();
    if (acesso) await semLancar(auth.sairDaqui(acesso));
    await telaDeEntrar(c, 401, { next, erro: "Erros demais. Entre de novo." });
    return false;
  }
  /** Leva aos sistemas o que acabou de mudar, sem segurar a pessoa por isso. */
  const avisarSistemas = (c: Ctx) => c.depois(() => entregarAvisos(Date.now() + TEMPO_DA_ENTREGA_MS));

  /**
   * Nick -> e-mail interno da conta. Nick inválido, inexistente ou inativo vira endereço que não existe. Não conseguiu ver:
   * lança, e o nick que não existe faz as mesmas perguntas do que existe. Assim a falha não conta quem está cadastrado.
   */
  async function enderecoDoLogin(identificador: string): Promise<string> {
    const valor = identificador.trim();
    if (!nickValido(valor)) return enderecoQueNaoExiste();
    const r = await firme(banco.ler<{ id: string; nick: string; ativo: boolean }>("pessoas", `select=id,nick,ativo&nick=ilike.${encodeURIComponent(escaparIlike(valor))}`));
    const p = r.ok ? r.corpo.find((l) => l.nick.toLowerCase() === valor.toLowerCase() && l.ativo) : undefined;
    const u = await firme(consultarUsuario(cfg.api, cfg.servico, p?.id ?? NINGUEM));
    return (p && u.ok && u.corpo.email) || enderecoQueNaoExiste();
  }

  // ---------------------------------------------------------------------------------------------- páginas

  app.get("/", async (c) => redirecionar(c.res, (await pessoaDaSessao(c)) ? "/conta" : "/login"));

  app.get("/login", (c) => telaDeEntrar(c, 200, { next: destinoSeguro(c.url.searchParams.get("next")) }));

  app.post("/login", async (c) => {
    const f = await c.corpo();
    const next = destinoSeguro(f.next);
    if (!(await freio(c.req, "entrar"))) return telaDeEntrar(c, 429, { next, nick: f.nick, erro: MUITAS });
    let r: Awaited<ReturnType<Auth["senha"]>>;
    try {
      r = await firme(auth.senha(await enderecoDoLogin(f.nick ?? ""), f.senha ?? ""));
    } catch (e) {
      if (!(e instanceof NaoRespondeu)) throw e;
      return telaDeEntrar(c, 503, { next, nick: f.nick, erro: TENTE_JA, dica: ESPERE });
    }
    if (!r.ok) return telaDeEntrar(c, 401, { next, nick: f.nick, erro: "Nick ou senha incorretos.", dica: "Confira os dois e tente de novo." });
    c.trocarSessao({ tokens: r.corpo, provouSenha: true });
    // A pessoa já entrou. Se não deu para ver isto agora, a página seguinte vê: todas conferem de novo.
    const p = await pessoaDaSessao(c).catch(() => null);
    if (p?.trocar_senha) return redirecionar(c.res, trocarAntesDe(next));
    redirecionar(c.res, next);
  });

  app.get("/login/google", async (c) => {
    if (!(await podeVisitar(c))) return;
    const pkce = novoPkce();
    c.sessao.verificador = pkce.verificador;
    c.sessao.depois = destinoSeguro(c.url.searchParams.get("next"));
    c.sessao.fluxo = "entrar";
    redirecionar(c.res, auth.urlProvedor(PROVEDOR_GOOGLE_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio));
  });

  app.get("/auth/retorno", async (c) => {
    const codigo = c.url.searchParams.get("code");
    if (!codigo || !c.sessao.verificador) {
      console.error(`[hub] retorno sem código: ${paraRegistro(c.url.search)}`);
      return aviso(c, 403, "Não entrou", recusaNoEndereco(c.url.searchParams), VOLTAR_AO_HUB, null);
    }
    if (!(await freio(c.req, "entrar"))) return aviso(c, 429, "Espere um minuto", MUITAS, link("Tentar de novo", `${c.url.pathname}${c.url.search}`), null);
    const r = await firme(auth.trocarCodigo(codigo, c.sessao.verificador)); // sem resposta, o código ainda pode valer: recarregar tenta de novo
    c.sessao.verificador = undefined;
    if (!r.ok) {
      console.error(`[hub] o Auth não trocou o código (${r.status}): ${paraRegistro(r.corpo)}`);
      return aviso(c, 403, "Não entrou", recusaNaResposta(r.corpo), VOLTAR_AO_HUB, null);
    }
    const para = c.sessao.fluxo === "ligar" ? "/conta" : (c.sessao.depois ?? "/");
    c.trocarSessao({ tokens: r.corpo });
    redirecionar(c.res, para);
  });

  // A senha vale no Hub e em todos os sistemas. Quem a grava é o banco do Hub, numa transação só; daqui ela segue, já
  // embaralhada, para cada sistema (entregarSenha). Direto no Auth o banco recusa a troca.
  // A pessoa prova a senha atual: ou acabou de entrar com ela (troca obrigatória), ou digita de novo.
  const precisaDaAtual = (c: Ctx, p: Pessoa) => !(p.trocar_senha && c.sessao.provouSenha === true);

  app.get("/trocar-senha", async (c) => {
    const p = await pessoaDaSessao(c);
    const next = destinoSeguro(c.url.searchParams.get("next"));
    if (!p) return redirecionar(c.res, `/login?next=${encodeURIComponent(`/trocar-senha?next=${encodeURIComponent(next)}`)}`);
    await telaDaSenha(c, p, 200, next);
  });

  app.post("/trocar-senha", async (c) => {
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, "/login");
    const f = await c.corpo();
    const next = destinoSeguro(f.next);
    const nao = (campo: CampoDaTroca | null, texto: string, status = 400) => telaDaSenha(c, p, status, next, { campo, texto });
    const senha = f.senha ?? "";
    const sessao = numeroDaSessao(c.sessao.tokens!.access_token);
    const g = await banco.rpc<{ atual: string | null; proibida: string | null; falta_etapa?: boolean } | null>("senha_para_conferir", { p_pessoa: p.id, p_sessao: sessao });
    if (!g.ok || !g.corpo) return nao(null, "Não consegui conferir a sua senha. Nada mudou; tente de novo.", 503);
    // Quem é do time só muda a senha com o código do celular. Quem confere de novo, na hora de gravar, é o banco.
    if (g.corpo.falta_etapa) return semEtapa(c, next);
    const atual = g.corpo.atual;
    if (precisaDaAtual(c, p) && !(await conferiu(c, next, () => senhaConfere(f.atual ?? "", atual), (status, erro) => nao("atual", erro ?? "A senha atual não confere.", status)))) return;
    const problema = problemaDaSenha(senha, p.nick);
    if (problema) return nao("nova", problema);
    if (f.repetir !== undefined && f.repetir !== senha) return nao("repetir", "As duas senhas novas não são iguais. Digite as duas de novo.");
    if ((await senhaConfere(senha, g.corpo.atual)) || (await senhaConfere(senha, g.corpo.proibida))) return nao("nova", "A senha nova precisa ser diferente da anterior.");
    // Cinco comparações por dia que não dão igual. Daí em diante a troca segue sem comparar, e a resposta não conta nada a
    // quem estiver chutando a senha do sistema.
    const comparar = await banco.rpc<boolean>("pode_comparar_senha", { p_pessoa: p.id });
    const igualEm = comparar.ok && comparar.corpo === true ? (await Promise.all(ligados.map(async (s) => ((await jaEraADoSistema(s, p.id, senha)) ? s : null)))).filter((s) => s !== null) : [];
    if (igualEm.length > 0) await banco.rpc("pode_comparar_senha", { p_pessoa: p.id, p_devolve: true });
    if (igualEm.length > 0) {
      const sistemas = await cadastro().catch(() => []);
      return nao("nova", `Essa é a senha que você já usa ${lista("no", igualEm.map((s) => nomeDe(s, sistemas)))}. Escolha uma que você não use em nenhum sistema do time.`);
    }

    const r = await banco.rpc<string>("trocar_senha", { p_pessoa: p.id, p_vista: g.corpo.atual, p_hash: await embaralhar(senha), p_sessao: sessao });
    if (r.ok && r.corpo === "falta_etapa") return semEtapa(c, next);
    if (r.ok && (r.corpo === "mudou" || r.corpo === "sem_sessao")) return aviso(c, 409, "Senha não trocada", "Sua senha mudou agora há pouco, em outro lugar. Entre de novo.", link("Entrar de novo", `/login?next=${encodeURIComponent(next)}`), null);
    if (!r.ok || r.corpo !== "trocada") return aviso(c, 500, "Não consegui trocar", "Tente entrar com a senha nova. Se não der, a de antes continua valendo.", link("Entrar de novo", `/login?next=${encodeURIComponent(next)}`), null);
    await c.acertou(true);
    // Já vale no Hub. Tenta entregar a todos agora; quem não responder recebe pela fila.
    const entregas = await Promise.all(ligados.map(async (s) => ({ s, e: await entregarSenha(s, p.id) })));
    if (next !== "/") return redirecionar(c.res, next);
    const faltam = entregas.filter(({ e }) => !e.nada && !e.situacao).map(({ s }) => s);
    const sistemas = faltam.length > 0 ? await cadastro().catch(() => []) : [];
    const titulo = p.trocar_senha ? "Senha criada" : "Senha trocada";
    responder(c.res, 200, {
      titulo,
      topo: MINHA_CONTA,
      corpo: solto(titulo, [h`<p class="guia" id="feito">A senha nova já vale no ${marca.nome}.</p>`, faltam.length > 0 && h`<p class="guia" id="falta">Ainda não chegou ${lista("ao", faltam.map((s) => nomeDe(s, sistemas)))}: chega sozinha assim que ${faltam.length > 1 ? "eles responderem" : "ele responder"}.</p>`], link(`Ir para o ${marca.nome}`, "/")),
    });
  });

  /** Confirmado o código, ela volta para cá com o destino que tinha. */
  const semEtapa = (c: Ctx, next: string) => aviso(c, 403, "Falta o código do celular", ["Você é da equipe: para mudar a senha, confirme antes o código do celular.", "Perdeu o celular? Peça a um dono para tirar o código antigo."], link("Confirmar o código", etapaPara(trocarAntesDe(next))));

  /**
   * A senha que a pessoa está criando é a que ela já usa no login de sempre de um sistema? O sistema manda só o tempero
   * (o começo) do embaralhado dele; o Hub embaralha a nova com esse tempero e pergunta "é igual?". Nem a senha vai, nem o
   * embaralhado de lá vem. Sistema mudo, ou conta que já virou: segue, porque não dá para saber (ou não há o que saber).
   */
  async function jaEraADoSistema(s: Sistema, pessoaId: string, senha: string): Promise<boolean> {
    const perguntar = async (corpo: Record<string, unknown>) => {
      const r = await fetch(`${cfg.webDoSistema[s]}/api/hub/senha/antes`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` }, body: JSON.stringify({ hub_sub: pessoaId, ...corpo }), redirect: "error", signal: AbortSignal.timeout(3000) });
      return r.ok ? ((await r.json()) as { tempero?: unknown; igual?: unknown }) : {};
    };
    try {
      if (caminhoCortado[s]) return false;
      const prova = await embaralharCom(senha, (await perguntar({})).tempero);
      return prova !== null && (await perguntar({ prova })).igual === true;
    } catch {
      return false;
    }
  }

  app.post("/sair", async (c) => {
    const acesso = c.sessao.tokens?.access_token;
    c.trocarSessao(); // daqui ela sai sempre, com o Auth no ar ou não
    if (acesso && passageira((await semLancar(auth.sair(acesso))).status)) return aviso(c, 503, "Você saiu só daqui", `Não consegui encerrar a sua entrada nos outros aparelhos. ${ESPERE.replace("tente de novo", "entre e saia de novo")}`, link("Entrar de novo", "/login"), null);
    redirecionar(c.res, "/");
  });

  // ------------------------------------------------------------------------------------ a segunda etapa do time
  // Qualquer pessoa pode ligar. Ela só dá poder a quem tem papel, e só o aparelho que um dono conferiu.

  const TITULO_DO_CODIGO = "Código do celular";
  const telaDoCodigo = (c: Ctx, status: number, next: string, erro?: string) =>
    responder(c.res, status, {
      titulo: TITULO_DO_CODIGO,
      topo: VOLTAR,
      corpo: placa(TITULO_DO_CODIGO, guia(`Abra o aplicativo de códigos e digite os 6 números do ${marca.nome}.`), formulario("/conta/duas-etapas/confirmar", [
        escondido("next", next),
        campoDoCodigo("Código", erro),
        botao("Confirmar"),
        // Fora da equipe, a conta deixa de mostrar a porta: por isso o endereço tem de vir de novo.
        depois("Perdeu o celular?", "Peça a um dono para tirar o código antigo e mandar de novo o endereço desta página. Você fica fora da equipe até ligar o novo e um dono liberar."),
      ])),
    });
  /** A chave que o aplicativo do celular recebe, em grupos de 4 para dar para digitar. */
  const emGrupos = (chave: string) => (chave.match(/.{1,4}/g) ?? []).join(" ");

  // A página diz o que falta a esta sessão: ligar o código, confirmá-lo, ou um dono liberar. Quem já pode, segue.
  app.get("/conta/duas-etapas", async (c) => {
    const p = await pessoaDaSessao(c);
    const next = destinoSeguro(c.url.searchParams.get("next"));
    if (!p) return redirecionar(c.res, `/login?next=${encodeURIComponent(etapaPara(next))}`);
    if ((await papelEmVigor(c)) !== "nenhum") return redirecionar(c.res, next === "/" ? "/jogadores" : next);
    const acesso = c.sessao.tokens!.access_token;
    const fator = (await firme(auth.usuario(acesso))).corpo.factors?.find((x) => x.status === "verified");
    if (!fator) {
      return responder(c.res, 200, {
        titulo: "Ligar o código do celular",
        topo: VOLTAR,
        corpo: placa("Ligar o código do celular", guia("Quem é da equipe entra com a senha e um código que muda no celular."), formulario("/conta/duas-etapas/ligar", [escondido("next", next), ajuda("Tenha à mão um aplicativo de códigos, como o Google Authenticator. A chave aparece só uma vez."), botao("Ligar no meu celular")])),
      });
    }
    // O nível da sessão só escolhe a tela: quem decide o que ela pode é o banco (papel_em_vigor).
    if (nivelDaSessao(acesso) !== "aal2") return telaDoCodigo(c, 200, next);
    if (p.trocar_senha) return redirecionar(c.res, trocarAntesDe(next));
    responder(c.res, 200, {
      titulo: "Falta um dono liberar",
      topo: MINHA_CONTA,
      corpo: solto("Falta um dono liberar", [guia(fator.created_at ? `O código está ligado desde ${quandoFoi(fator.created_at)}.` : "O código está ligado."), guia("Avise um dono. Ele confirma com você esse horário e abre a área da equipe.")], link("Ver se já liberou", etapaPara(next))),
    });
  });

  app.post("/conta/duas-etapas/ligar", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta/duas-etapas");
    const next = destinoSeguro((await c.corpo()).next);
    const r = await firme(auth.ligarFator(c.sessao.tokens!.access_token, `aparelho-${randomBytes(4).toString("hex")}`));
    if (!r.ok || !ehUuid(r.corpo?.id) || !r.corpo.totp?.secret) return aviso(c, 400, "Não ligou", "Não consegui ligar o código do celular. Se você já tem um e perdeu o celular, fale com um dono.", link("Voltar", etapaPara(next)));
    c.sessao.fatorNovo = r.corpo.id;
    responder(c.res, 200, {
      titulo: "Ligar o código do celular",
      topo: VOLTAR,
      corpo: placa("Ligar o código do celular", guia("Quem é da equipe entra com a senha e um código que muda no celular."), formulario("/conta/duas-etapas/confirmar", [
        escondido("next", next),
        segredo({ rotulo: "1. Copie esta chave", ajuda: "Cole em um aplicativo de códigos, como o Google Authenticator. Não mostre a ninguém.", id: "chave", valor: emGrupos(r.corpo.totp.secret), depois: copiar("Copiar a chave", "chave", "linha") }),
        campoDoCodigo("2. Digite o código que apareceu"),
        botao("Ligar"),
      ])),
    });
  });

  app.post("/conta/duas-etapas/confirmar", async (c) => {
    const f = await c.corpo();
    const next = destinoSeguro(f.next);
    // Sem entrada, quem decide é a página: o segundo toque de quem acabou de acertar chega aqui com o cookie de antes, e lá
    // já com o novo. Quem não entrou mesmo, ela manda entrar.
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, etapaPara(next));
    const acesso = c.sessao.tokens!.access_token;
    const fator = c.sessao.fatorNovo ?? (await firme(auth.usuario(acesso))).corpo.factors?.find((x) => x.status === "verified")?.id;
    if (!fator) return aviso(c, 400, "Não confirmou", "Ligue o código do celular primeiro.", link("Voltar", etapaPara(next)));
    const codigo = semEspacos(f.codigo);
    const inteiro = /^\d{6}$/.test(codigo);
    if (inteiro && !(await freio(c.req, "codigo"))) return telaDoCodigo(c, 429, next, MUITAS); // não conta como erro dela
    let tokens: Tokens | null = null;
    const confere = async () => {
      if (!inteiro) return false;
      const d = await firme(auth.desafiarFator(acesso, fator));
      const r = d.ok && d.corpo.id ? await firme(auth.conferirFator(acesso, fator, d.corpo.id, codigo)) : null;
      if (r?.ok && r.corpo.access_token) tokens = r.corpo;
      return tokens !== null;
    };
    const erro = inteiro ? "O código não confere. Espere o próximo aparecer no aplicativo e digite de novo." : "O código tem 6 números.";
    if (!(await conferiu(c, etapaPara(next), confere, (status, semResposta) => telaDoCodigo(c, status, next, semResposta ?? `${erro} Com ${ERROS_ATE_SAIR} erros, você precisa entrar outra vez.`)))) return;
    // O Auth sobe esta sessão de nível e encerra as outras. O número do cookie também troca.
    c.trocarSessao({ tokens: tokens!, provouSenha: c.sessao.provouSenha });
    redirecionar(c.res, etapaPara(next));
  });

  // Consentimento. Cortesia, não trava: quem chamar a API direto pula esta página. A trava é o gancho do token.
  app.get("/oauth/consent", async (c) => {
    const id = c.url.searchParams.get("authorization_id") ?? "";
    const aqui = `/oauth/consent?authorization_id=${encodeURIComponent(id)}`;
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, `/login?next=${encodeURIComponent(aqui)}`);
    if (p.trocar_senha) return redirecionar(c.res, `/trocar-senha?next=${encodeURIComponent(aqui)}`);

    const acesso = c.sessao.tokens!.access_token;
    const d = await semLancar(auth.detalhesDaAutorizacao(acesso, id));
    if (!d.ok) return telaDoPedidoInvalido(c, id, d);

    const sistemas = await cadastro();
    let sistema: Sistema | undefined;
    if (d.corpo.client?.id) sistema = sistemas.find((s) => s.client_id === d.corpo.client!.id)?.id;
    else if (d.corpo.redirect_url) sistema = ligados.find((s) => d.corpo.redirect_url!.startsWith(`${cfg.voltaDoSistema?.[s] ?? retornoDoSistema(s)}?`));

    // Sem resposta não é "sem acesso": dizer isso recusaria a entrada no Auth por ela.
    const temAcesso =
      p.ativo &&
      sistema !== undefined &&
      (await firme(banco.ler("acessos", `select=sistema_id&pessoa_id=eq.${p.id}&sistema_id=eq.${sistema}`))).corpo.length === 1;

    const nome = sistema ? nomeDe(sistema, sistemas) : null;
    const semAcesso = () => aviso(c, 403, `Sem acesso a${nome ? `o ${nome}` : " este sistema"}`, [`A sua conta do ${marca.nome} está certa, mas este sistema não está liberado para você.`, `Acha que deveria estar? Fale com ${EQUIPE}.`], VOLTAR_AO_HUB);
    /**
     * A página que fica na tela enquanto o sistema recebe a pessoa. Não é enfeite: quem acabou de enviar a senha não pode ser
     * redirecionado direto para fora do Hub, porque a política da página (form-action) barra. Daqui, a ida é outra navegação.
     * O link é para o navegador que não segue sozinho.
     */
    const seguir = (para: string) => {
      if (!/^https?:\/\//i.test(para)) throw new Error("o Auth devolveu um endereço que não é de página");
      responder(c.res, 200, { titulo: `Entrando no ${nome}`, seguirPara: para, corpo: h`<section class="solto" role="status"><h1 class="titulo titulo--medio">Entrando no ${nome}</h1>${espera}${guia("Leva alguns segundos.")}<p><a class="topo-link" href="${para}">Continuar</a></p></section>` });
    };

    // A senha nova vai na frente da pessoa. Se o sistema não a aceita, ela não segue: nada muda nele.
    const barra = temAcesso ? await senhaAntesDeEntrar(sistema!, p.id) : null;
    if (barra) return telaDoMotivo(c, barra, sistema!, nome!, p);

    if (!d.corpo.authorization_id && d.corpo.redirect_url) {
      // Consentimento antigo: o Auth já aprovou e devolveu só o endereço. Sem acesso, não segue.
      return temAcesso ? seguir(d.corpo.redirect_url) : semAcesso();
    }
    const r = await semLancar(auth.consentir(acesso, id, temAcesso ? "approve" : "deny"));
    if (!r.ok || !r.corpo.redirect_url) return telaDoPedidoInvalido(c, id, r);
    return temAcesso ? seguir(r.corpo.redirect_url) : semAcesso();
  });

  app.get("/conta", async (c) => {
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, "/login?next=/conta");
    const [mudancas, nomes] = await Promise.all([historicoDaSenha(c), sistemasDaPessoa(p)]);
    const frase: Record<string, string> = { exigida: "a equipe mandou trocar a sua senha", trocada: "a senha foi trocada nesta conta" };
    // A provisória não entra nesta lista: ela está no alerta, no alto.
    const outras = (mudancas ?? []).filter((m) => m.o_que !== "provisoria").map((m) => h`<p>Em ${quandoFoi(m.em)}, ${frase[m.o_que] ?? m.o_que}.</p>`);
    responder(c.res, 200, {
      titulo: "Minha conta",
      topo: marca.portal ? { texto: "Voltar", para: marca.portal } : null,
      corpo: h`${alertaDaSenha(mudancas)}<div class="duas"><div><section class="solto"><h1 class="nick-titulo" id="quem">${p.nick}</h1>${ajuda(`O seu nick no ${marca.nome}.`)}</section>
        ${p.papel_hub !== "nenhum" && secao("Área da equipe", ajuda("Para cadastrar, liberar e retirar jogadores, com o código do celular."), link("Abrir a área da equipe", "/jogadores"))}
        ${secao("Senha", outras, link("Trocar a senha", "/trocar-senha", "creme"))}</div>
        <div>${secao("Sair", [ajuda(`Você sai do ${marca.nome} em todos os aparelhos.${nomes.length > 0 ? ` D${lista("do", nomes).slice(1)}, saia por lá.` : ""}`), formulario("/sair", botao("Sair", "linha"), "acoes")])}</div></div>`,
    });
  });

  const naoLigou = (c: Ctx, r: { status: number; corpo: unknown }) => {
    console.error(`[hub] o Auth não começou a ligação (${r.status}): ${paraRegistro(r.corpo)}`);
    aviso(c, 400, "Não ligou", recusaNaResposta(r.corpo), VOLTAR_AO_HUB);
  };
  app.get("/conta/ligar/google", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta");
    const pkce = novoPkce();
    const r = await firme(auth.urlLigar(c.sessao.tokens!.access_token, PROVEDOR_GOOGLE_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio));
    if (!r.ok || !r.corpo.url) return naoLigou(c, r);
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "ligar";
    redirecionar(c.res, r.corpo.url);
  });

  // "Discord" falso: um segundo provedor (o gitlab embutido do Supabase, que aceita endereço próprio).
  // Mesmas duas portas do Google: entrar com ele e ligá-lo à conta que está logada.
  const PROVEDOR_DISCORD_FALSO = "gitlab";

  app.get("/login/discord", async (c) => {
    if (!(await podeVisitar(c))) return;
    const pkce = novoPkce();
    c.sessao.verificador = pkce.verificador;
    c.sessao.depois = destinoSeguro(c.url.searchParams.get("next"));
    c.sessao.fluxo = "entrar";
    redirecionar(c.res, auth.urlProvedor(PROVEDOR_DISCORD_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio));
  });

  app.get("/conta/ligar/discord", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta");
    const pkce = novoPkce();
    const r = await firme(auth.urlLigar(c.sessao.tokens!.access_token, PROVEDOR_DISCORD_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio));
    if (!r.ok || !r.corpo.url) return naoLigou(c, r);
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "ligar";
    redirecionar(c.res, r.corpo.url);
  });

  // ----------------------------------------------------------------------------------------------- equipe

  /** `exceto`: a conta prevista para a pessoa; com ela, a pergunta é se OUTRA conta tem o endereço dela. */
  async function existeNoSistema(sistema: Sistema, nick: string, email: string, exceto?: string): Promise<boolean | null> {
    try {
      const r = await fetch(`${cfg.webDoSistema[sistema]}/api/hub/existe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[sistema]}` },
        body: JSON.stringify(exceto ? { nick, email, exceto } : { nick, email }),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return null;
      return ((await r.json()) as { existe: boolean }).existe;
    } catch {
      return null;
    }
  }

  /**
   * Acesso e ligações são gravados por funções do banco, com o token de quem pede: é ele que confere o papel, segura quem mexe
   * em alguém da equipe ou em si, e anota. Cada ato é uma função só. A rota JSON confere quem pede e devolve a saída; a página (equipe.ts) confere do mesmo jeito.
   */
  type Ato = (quem: Pessoa, f: Record<string, unknown>, c: Ctx) => Promise<Saida>;
  const rotaDaEquipe = (caminho: string, ato: Ato) =>
    app.post(caminho, async (c) => {
      const quem = await exigirEquipe(c);
      if (!quem) return;
      const s = await ato(quem, await c.json(), c);
      json(c.res, s.status, s.corpo);
    });

  // Cadastro: endereço autorizado -> conta no Auth -> linha em pessoas. Se algo falha, desfaz e dá baixa.
  const cadastrarPessoa: Ato = async (quem, f) => {
    const nick = String(f.nick ?? "");
    if (!nickValido(nick)) return { status: 400, corpo: { erro: "nick fora do formato" } };
    // Ninguém nasce com papel: a pessoa liga a segunda etapa, e só então um dono o dá (/equipe/papel).
    if (f.papel_hub !== undefined && f.papel_hub !== "nenhum") return { status: 400, corpo: { erro: "cadastre como jogador; o papel é dado depois, por um dono, com a segunda etapa ligada" } };
    if (f.password_hash !== undefined && !ehEmbaralhado(f.password_hash)) return { status: 400, corpo: { erro: "a senha trazida precisa estar embaralhada em bcrypt" } };
    if (f.password_hash === undefined) {
      const problema = problemaDaSenha(String(f.senha ?? ""), nick);
      if (problema) return { status: 400, corpo: { erro: problema } };
    }
    const email = typeof f.email === "string" ? f.email.toLowerCase() : enderecoInterno(nick);

    const jaExiste = await banco.ler("pessoas", `select=id&nick=ilike.${encodeURIComponent(escaparIlike(nick))}`);
    if (jaExiste.corpo.length > 0) return { status: 409, corpo: { erro: "nick já cadastrado no Hub" } };
    // Quem barra é o banco (guardar_nick); perguntar antes evita criar a conta no Auth para desfazê-la.
    const usado = await banco.rpc<boolean>("nick_ja_usado", { p_nick: nick });
    if (usado.ok && usado.corpo === true) return { status: 409, corpo: { erro: "esse nick já foi de outra pessoa no Hub" } };

    await banco.gravar("enderecos_autorizados", { email, criado_por: quem.id }, "email");
    const corpo: Record<string, unknown> = { email, email_confirm: cfg.modoTeste && f.sem_confirmar === true ? false : true };
    if (typeof f.password_hash === "string") corpo.password_hash = f.password_hash;
    else corpo.password = String(f.senha ?? "");
    const u = await admin.criarUsuario(corpo);
    if (!u.ok || !u.corpo.id) {
      await banco.apagar("enderecos_autorizados", `email=eq.${encodeURIComponent(email)}`);
      return { status: 400, corpo: { erro: `conta não criada (${u.status})` }, incerto: u.ok || u.status >= 500 };
    }
    const p = await banco.inserir<Pessoa>("pessoas", {
      id: u.corpo.id,
      nick,
      papel_hub: "nenhum",
      // A senha do cadastro alguém mais conhece, ou é a do sistema antigo: a pessoa sempre cria a dela. Só a prova dispensa.
      trocar_senha: !(cfg.modoTeste && f.trocar_senha === false),
      email_contato: typeof f.email_contato === "string" ? f.email_contato : null,
    });
    if (!p.ok) {
      const desfez = await admin.apagarUsuario(u.corpo.id);
      await banco.apagar("enderecos_autorizados", `email=eq.${encodeURIComponent(email)}`);
      return { status: 400, corpo: { erro: "pessoa não gravada; conta desfeita", detalhe: p.corpo }, incerto: !desfez.ok || p.status >= 500 };
    }
    await banco.mudar("enderecos_autorizados", `email=eq.${encodeURIComponent(email)}`, { usado_em: new Date().toISOString() });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "cadastro", alvo: { pessoa: u.corpo.id, nick } });
    return { status: 201, corpo: { id: u.corpo.id, nick, email } };
  };
  rotaDaEquipe("/equipe/pessoas", cadastrarPessoa);

  // Ligação "pessoa do Hub = conta no sistema". Checa colisão no sistema nos dois casos: com a_criar, de
  // nick e de endereço, contra qualquer conta; com conta_ref, de endereço, contra qualquer OUTRA conta (é
  // nela que o Auth do sistema ligaria a pessoa pelo endereço, em vez da conta que o time confirmou).
  // É um aviso cedo para o time. Quem barra de fato a ligação errada é o banco do sistema.
  const ligarConta: Ato = async (_quem, f, c) => {
    const ids = idsDe(f);
    if (!ids) return IDS_RUINS;
    const { pessoaId, sistema } = ids;
    const aCriar = f.a_criar === true;
    if (!aCriar && !ehUuid(f.conta_ref)) return { status: 400, corpo: { erro: "informe conta_ref (o número da conta no sistema) ou a_criar" } };

    if (!(cfg.modoTeste && f.pular_colisao === true)) {
      const p = await firme(banco.ler<Pessoa>("pessoas", `select=id,nick&id=eq.${pessoaId}`));
      const u = (await firme(consultarUsuario(cfg.api, cfg.servico, pessoaId))).corpo;
      if (!p.corpo[0] || !u?.email) return { status: 404, corpo: { erro: "pessoa não encontrada" } };
      const existe = await existeNoSistema(sistema, p.corpo[0].nick, u.email, aCriar ? undefined : String(f.conta_ref));
      if (existe === null) return { status: 503, corpo: { erro: "não consegui checar a colisão no sistema; nada gravado" } };
      if (existe) {
        return { status: 409, corpo: {
          erro: aCriar
            ? "colisão: já existe conta com esse nick ou endereço no sistema"
            : "colisão: outra conta do sistema tem o endereço desta pessoa; nada gravado",
        } };
      }
    }
    const r = await comoAPessoa(c).rpc<boolean>("ligar_conta", { p_pessoa: pessoaId, p_sistema: sistema, p_conta: aCriar ? null : f.conta_ref });
    if (!r.ok) return naoGravou(r, "ligação não gravada");
    avisarSistemas(c); // a mudança na ligação gera aviso no banco (gatilho em contas_ligadas)
    return { status: 201, corpo: { ok: true } };
  };
  rotaDaEquipe("/equipe/ligacoes", ligarConta);

  // Recusa uma ligação (o time descobriu que a conta não é da pessoa). O sistema é avisado pelo gatilho.
  rotaDaEquipe("/equipe/ligacoes/recusar", async (_quem, f, c) => {
    if (!idsDe(f)) return IDS_RUINS;
    const r = await comoAPessoa(c).rpc<boolean>("recusar_ligacao", { p_pessoa: f.pessoa_id, p_sistema: f.sistema });
    if (!r.ok || r.corpo !== true) return naoGravou(r, "ligação não recusada");
    avisarSistemas(c);
    return { status: 200, corpo: { ok: true } };
  });

  // Apaga uma ligação: a conta do sistema deixa de ser daquela pessoa. É o primeiro passo para o time dar
  // a mesma conta a outra pessoa (uma conta só cabe a uma pessoa por vez). O sistema é avisado pelo gatilho.
  // `conta_ref`: a conta que a pessoa da equipe viu. Com ela, o banco só apaga se ainda for essa.
  const apagarLigacao: Ato = async (_quem, f, c) => {
    if (!idsDe(f)) return IDS_RUINS;
    const alvo = { p_pessoa: f.pessoa_id, p_sistema: f.sistema };
    const r = await (f.conta_ref === undefined ? comoAPessoa(c).rpc<boolean>("apagar_ligacao", alvo) : comoAPessoa(c).rpc<boolean>("desfazer_ligacao", { ...alvo, p_conta: String(f.conta_ref) }));
    if (!r.ok || r.corpo !== true) return naoGravou(r, "ligação não apagada");
    avisarSistemas(c);
    return { status: 200, corpo: { ok: true } };
  };
  rotaDaEquipe("/equipe/ligacoes/apagar", apagarLigacao);

  /** `so_se_faltar`: quem já tem acesso fica com o papel que tem. */
  const darAcesso: Ato = async (_quem, f, c) => {
    if (!idsDe(f)) return IDS_RUINS;
    const papel = f.papel ?? "jogador";
    if (!PAPEIS_NO_SISTEMA.includes(papel as string) || !["undefined", "string"].includes(typeof (f.nivel ?? undefined))) return { status: 400, corpo: { erro: "papel ou nível inválido" } };
    const r = await comoAPessoa(c).rpc<boolean>("dar_acesso", { p_pessoa: f.pessoa_id, p_sistema: f.sistema, p_papel: papel, p_nivel: f.nivel ?? null, p_so_se_faltar: f.so_se_faltar === true });
    if (!r.ok) return naoGravou(r, "acesso não gravado");
    avisarSistemas(c);
    return { status: 201, corpo: { ok: true } };
  };
  rotaDaEquipe("/equipe/acessos", darAcesso);

  // Retirada: apagar a linha dispara, no banco, o aviso, a revogação do consentimento e das sessões do cliente.
  const retirarAcesso: Ato = async (_quem, f, c) => {
    if (!idsDe(f)) return IDS_RUINS;
    const r = await comoAPessoa(c).rpc<number>("retirar_acesso", { p_pessoa: f.pessoa_id, p_sistema: f.sistema });
    if (!r.ok) return naoGravou(r, "acesso não retirado");
    avisarSistemas(c);
    return { status: 200, corpo: { retirados: r.corpo } };
  };
  rotaDaEquipe("/equipe/acessos/retirar", retirarAcesso);

  // As três rotas abaixo rodam no banco com o token de quem pede: é ele que confere a segunda etapa e o papel.

  // ANTES de dar o papel: quando a pessoa ligou a segunda etapa, para o dono conferir com ela. Não muda nada.
  app.get("/equipe/papel", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const id = c.url.searchParams.get("pessoa_id");
    if (!ehUuid(id)) return json(c.res, 400, { erro: "pessoa inválida" });
    const r = await comoAPessoa(c).rpc<Record<string, unknown>>("conferir_aparelho", { p_pessoa: id });
    responderDoBanco(c, r, { ...r.corpo, confira: "Confirme com a pessoa, por outro meio, que foi ela quem ligou a segunda etapa nessa hora. Só então dê o papel, mandando este fator_id." });
  });

  // Um dono dá ou tira o papel de alguém. Para dar, manda o fator_id que a rota acima mostrou: sem ele, nada muda.
  const mudarPapel: Ato = async (_quem, f, c) => {
    if (!ehUuid(f.pessoa_id) || !["nenhum", "equipe", "dono"].includes(f.papel as string)) return { status: 400, corpo: { erro: "pessoa ou papel inválido" } };
    const r = await semLancar(comoAPessoa(c).rpc<{ papel: string; segunda_etapa_ligada_em?: string | null }>("mudar_papel", { p_pessoa: f.pessoa_id, p_papel: f.papel, p_fator: ehUuid(f.fator_id) ? f.fator_id : null }));
    // O papel é o que o banco devolve, e não o que foi pedido.
    return doBanco(r, r.ok ? { papel: r.corpo.papel, segunda_etapa_ligada_em: r.corpo.segunda_etapa_ligada_em ?? null } : {});
  };
  rotaDaEquipe("/equipe/papel", mudarPapel);

  // Alguém do time perdeu o celular: a segunda etapa sai, e a pessoa sai do time até um dono devolver o papel.
  const tirarCodigo: Ato = async (_quem, f, c) => {
    if (!ehUuid(f.pessoa_id)) return { status: 400, corpo: { erro: "pessoa inválida" } };
    const r = await semLancar(comoAPessoa(c).rpc<string[]>("tirar_segunda_etapa", { p_pessoa: f.pessoa_id }));
    let sobraram = 0;
    if (r.ok && Array.isArray(r.corpo)) {
      for (const id of r.corpo) {
        const apagou = ehUuid(id) ? await semLancar(admin.apagarFator(f.pessoa_id, id)) : { ok: true, status: 200 };
        if (!apagou.ok && apagou.status !== 404) sobraram++; // 404: outro pedido já o tirou
      }
    }
    return doBanco(r, sobraram > 0 ? { tirada: false, erro: "a pessoa já saiu do time, mas o aparelho antigo não saiu da conta; repita" } : { tirada: true, proximo: "ela entra com a senha, liga o celular novo, e um dono devolve o papel" });
  };
  rotaDaEquipe("/equipe/duas-etapas/tirar", tirarCodigo);

  // Manda alguém trocar a senha. `senha`: uma provisória, para quem esqueceu a dela; quem digita é o time, e a resposta
  // não a repete. Sem ela, a pessoa entra com a de agora e só consegue criar outra.
  const exigirTroca: Ato = async (_quem, f, c) => {
    if (!ehUuid(f.pessoa_id)) return { status: 400, corpo: { erro: "pessoa inválida" } };
    if (f.senha !== undefined) {
      const dela = await banco.ler<{ nick: string }>("pessoas", `select=nick&id=eq.${f.pessoa_id}`);
      const problema = typeof f.senha === "string" ? problemaDaSenha(f.senha, dela.ok ? dela.corpo[0]?.nick : "") : "senha inválida";
      if (problema) return { status: 400, corpo: { erro: problema } };
    }
    const r = await comoAPessoa(c).rpc<string>("exigir_troca_de_senha", { p_pessoa: f.pessoa_id, p_hash: f.senha === undefined ? null : await embaralhar(f.senha as string) });
    if (r.ok) avisarSistemas(c);
    return doBanco(r, { exigida: true });
  };
  rotaDaEquipe("/equipe/senha", exigirTroca);

  // Quem fez o quê. É aqui que um dono vê se alguém da equipe anda pondo senha provisória sem ninguém pedir.
  app.get("/equipe/auditoria", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const r = await comoAPessoa(c).rpc<{ em: string; quem: string; o_que: string; com_quem: string | null; alvo: Record<string, unknown> }[]>("ler_auditoria", {});
    const linhas = r.ok && Array.isArray(r.corpo) ? r.corpo : [];
    responderDoBanco(c, r, { linhas: linhas.map((l) => ({ em: l.em, o_que: l.o_que, frase: `${quando(l.em)} · ${l.quem} ${O_QUE_FOI_FEITO[l.o_que]?.(l.alvo) ?? l.o_que} ${l.com_quem ?? ""}${l.alvo.sistema ? ` (sistema ${String(l.alvo.sistema)})` : ""}`.trim() })) });
  });

  // De quem a senha não é a mesma no Hub e num sistema, por quê, e o que fazer. Vazio = todas iguais.
  app.get("/equipe/senhas", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const r = await banco.rpc<{ pessoa_id: string; nick: string; sistema_id: string | null; situacao: string; desde: string }[]>("senhas_diferentes", {});
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 500, { erro: "não consegui conferir as senhas" });
    json(c.res, 200, { diferentes: r.corpo.map((l) => ({ ...l, ordem: `${l.sistema_id ? `Sistema ${l.sistema_id}, ` : ""}${l.nick}: ${O_QUE_FALTA_NA_SENHA[l.situacao] ?? l.situacao}.` })) });
  });

  // Avisos não entregues, com a ordem para o time. `idade` em segundos (padrão 60).
  app.get("/equipe/avisos", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const pedida = Number(c.url.searchParams.get("idade") ?? "60");
    const idade = Number.isFinite(pedida) ? Math.min(Math.max(pedida, 0), 30 * 86400) : 60;
    const limite = new Date(Date.now() - idade * 1000).toISOString();
    const r = await banco.ler<{ id: number; sistema_id: string; pessoa_id: string; tipo: string; tentativas: number; ultimo_erro: string | null; desistiu_em: string | null }>(
      "fila_avisos",
      `select=id,sistema_id,pessoa_id,tipo,tentativas,ultimo_erro,desistiu_em&entregue_em=is.null&criado_em=lt.${encodeURIComponent(limite)}&order=id`,
    );
    // Entregues nos últimos 30 dias que o sistema devolveu com um pedido ao time (quem foi retirado aqui e ainda
    // usa o login de sempre de lá).
    const desde = new Date(Date.now() - 30 * 86400_000).toISOString();
    const at = await banco.ler<{ id: number; sistema_id: string; pessoa_id: string; ultimo_erro: string }>(
      "fila_avisos",
      `select=id,sistema_id,pessoa_id,ultimo_erro&entregue_em=gt.${encodeURIComponent(desde)}&ultimo_erro=not.is.null&order=id.desc&limit=50`,
    );
    json(c.res, 200, {
      atencao: (at.ok && Array.isArray(at.corpo) ? at.corpo : []).map((a) => ({ sistema_id: a.sistema_id, pessoa_id: a.pessoa_id, ordem: `No sistema ${a.sistema_id}, a pessoa ${a.ultimo_erro}.` })),
      nao_entregues: r.corpo.map((a) => ({
        ...a,
        ordem: a.desistiu_em
          ? `O sistema ${a.sistema_id} tem essa conta com outra pessoa, e o Hub parou de tentar. Confira de quem é a conta e refaça a ligação.`
          : a.tipo === "retirada"
            ? `Aviso não chegou ao sistema ${a.sistema_id}. Retire o acesso no próprio sistema.`
            : a.tipo === "senha"
            ? `A senha nova não chegou ao sistema ${a.sistema_id}: se a reserva dele ligar, a antiga pode abrir. Se ela vazou, retire o acesso no próprio sistema até a nova chegar.`
            : `Aviso não chegou ao sistema ${a.sistema_id}.`,
      })),
    });
  });

  /** Pergunta a um sistema, com o segredo dele, algo que só ele sabe. Null: não respondeu, ou não do jeito esperado. */
  async function perguntar(s: Sistema, caminho: string, corpo: unknown): Promise<Record<string, unknown> | null> {
    if (caminhoCortado[s]) return null;
    try {
      const r = await fetch(`${cfg.webDoSistema[s]}/api/hub/${caminho}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` }, body: JSON.stringify(corpo), redirect: "error", signal: AbortSignal.timeout(4000) });
      const v: unknown = r.ok ? await r.json() : null;
      return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  const pecas = { app, banco, comoAPessoa, web: () => cfg.web, pessoaDaSessao, papelEmVigor, cadastro, etapaPara, trocarAntesDe, aviso, perguntar, cadastrarPessoa, ligarConta, apagarLigacao, darAcesso, retirarAcesso, exigirTroca, mudarPapel, tirarCodigo, avisarSistemas, doBanco };
  rotasDosDonos(pecas, rotasDaEquipe(pecas));

  // ------------------------------------------------------------------------------------- entrega de avisos

  /** Antes de a pessoa seguir para o sistema: a senha dela precisa estar lá. Devolve o motivo de não seguir, ou null. */
  async function senhaAntesDeEntrar(s: Sistema, pessoaId: string): Promise<Motivo | null> {
    const e = await entregarSenha(s, pessoaId);
    if (e.nada || e.situacao === "valendo" || e.situacao === "confirmada") return null;
    if (e.situacao) return MOTIVOS.find((m) => m === e.situacao) ?? null;
    // Sem resposta. Quem já virou segue: a entrada dela não depende da senha, e o sistema já não aceita a de antes se
    // souber da troca. Quem não virou para aqui, sem nada mudado lá.
    const antes = (await banco.ler<{ situacao: string }>("senhas_nos_sistemas", `select=situacao&pessoa_id=eq.${pessoaId}&sistema_id=eq.${s}`)).corpo;
    return Array.isArray(antes) && antes[0]?.situacao === "valendo" ? null : "sem_resposta";
  }

  // Este servidor só existe na prova. No ar não há servidor sempre ligado: quem acorda o vigia é a tarefa agendada do
  // banco, na função do Supabase (hub/supabase/functions/vigia) ou nesta rota. Os relógios daqui fazem o papel dela.
  app.post("/vigia", async (c) => {
    const r = await atender(c.req.headers.authorization, cfg.segredoDoVigia, () => vigiar());
    json(c.res, r.status, r.corpo);
  });
  let relogiosParados = false;
  const relogios = cfg.semProcesso ? [] : [
    setInterval(() => void (relogiosParados || entregarAvisos()), 2000),
    setInterval(() => void (relogiosParados || vigiar().catch((e: unknown) => console.error("[hub] o vigia não terminou a volta:", e instanceof Error ? e.message : e))), 30_000),
  ];

  // ------------------------------------------------------------------------------------------------ teste

  if (cfg.modoTeste) {
    // Para ou religa os relógios deste servidor: sobra só a tarefa agendada do banco, se houver.
    app.post("/__teste/relogios", async (c) => {
      if (!(await exigirEquipe(c))) return;
      relogiosParados = (await c.json()).parados === true;
      json(c.res, 200, { parados: relogiosParados });
    });
    // Corta ou religa a entrega de avisos a um sistema (teste 5 "só consulta" e teste 6f).
    app.post("/__teste/caminho", async (c) => {
      if (!(await exigirEquipe(c))) return;
      const f = await c.json();
      if (!ehSistema(f.sistema)) return json(c.res, 400, { erro: "sistema desconhecido" });
      caminhoCortado[f.sistema] = f.cortado === true;
      json(c.res, 200, { ...caminhoCortado });
    });
    // Reentrega um aviso já entregue (teste 6g: aviso antigo não reativa retirada local).
    app.post("/__teste/reentregar", async (c) => {
      if (!(await exigirEquipe(c))) return;
      const f = await c.json();
      if (!pessoaESistema(c, f)) return;
      const r = await banco.mudar("fila_avisos", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}&tipo=eq.concessao`, { entregue_em: null, desistiu_em: null, proxima_em: new Date().toISOString() });
      avisarSistemas(c);
      json(c.res, 200, { reabertos: r.corpo.length });
    });
  }

  return { ...app, parar: () => relogios.forEach((r) => clearInterval(r)) };
}
