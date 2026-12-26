// Servidor de um sistema (A ou B): entrada pelo Hub, conferência da conta (passo 9), consulta, aviso,
// login antigo (reserva e primeira ligação), retirada local e vigia da reserva.
//
// O que este servidor confere é a SEGUNDA conferência. Quem decide se sai token e se o banco entrega dado
// é o banco do sistema (gancho do token e trava), porque qualquer pessoa pode falar direto com o Auth e
// com a API de dados sem passar por aqui.
//
// Regra de gravação: o servidor NÃO lê o estado para decidir e depois grava por cima. Quem decide é o banco,
// numa transação só (gravar_estado_do_hub, retirar_local, liberar_retirada_local). Erro de leitura ou de
// gravação interrompe e é devolvido; nunca vira "pode gravar".
import { Auth, Dados, type Identidade, type Tokens } from "../lib/supabase.ts";
import { JANELA_CONSULTA_S, PROVEDOR_HUB, RESERVA_FALHAS, RESERVA_HORAS, RESERVA_INTERVALO_S, type Sistema } from "../config.ts";
import { ehEmbaralhado, ehUuid, embaralhar, enderecoQueNaoExiste, escaparIlike, nickValido, novoPkce, numeroDaSessao, problemaDaSenha } from "../lib/regras.ts";
import { buscarUsuario } from "../lib/supabase.ts";
import { criarApp, html, json, redirecionar, texto, type App, type Ctx } from "./mini.ts";

export interface ConfigSistema {
  sistema: Sistema;
  api: string;
  web: string;
  anon: string;
  servico: string;
  hubApi: string;
  hubAnon: string;
  /** Chave com que este sistema se apresenta ao Hub. */
  chaveSistema: string;
  /** Segredo que o Hub apresenta a este sistema. */
  segredoDoHub: string;
  modoTeste: boolean;
  /** Intervalo do vigia da reserva, em segundos. */
  vigiaS?: number;
}

interface EstadoNoHub {
  existe: boolean;
  ativo: boolean;
  papel?: string | null;
  nivel?: string | null;
  conta_ref?: string | null;
  estado_da_ligacao?: string | null;
  /** Número da ligação no Hub; cresce a cada mudança lá. */
  versao?: number | null;
  /** Número da senha que vale no Hub agora. Sem ele, a pessoa ainda não escolheu a dela lá. */
  senha_versao?: number | null;
  nick?: string | null;
  email_interno?: string | null;
}

interface LinhaEstado {
  user_id: string;
  hub_sub: string | null;
  ativo: boolean;
  origem: string;
  conferido_em: string;
}

/** O que a sincronização devolve. `erro` = algo não foi gravado: quem chamou não pode tratar como sucesso. */
interface Sincronia {
  hubRespondeu: boolean;
  resultado?: string;
  erro?: string;
  /** O erro não se resolve tentando de novo igual: a conta está com outra pessoa e o Hub não provou a troca. */
  conflito?: boolean;
  /** Foi gravado, mas o time precisa fazer algo: o Hub mostra esta frase para ele. */
  atencao?: string;
}

/** O que o Hub mostra ao time quando retira quem ainda usa só o login de sempre: a retirada lá não vale aqui. */
export const ATENCAO_NAO_VIROU = "ainda não virou; retire também no próprio sistema";
/** E quando a conta já estava bloqueada lá (saiu do grupo, ou o time a tinha retirado): definir uma senha não a devolve. */
export const ATENCAO_BLOQUEADA = "já estava bloqueada no próprio sistema; para voltar a entrar, o time precisa liberar de novo lá";
/** Por que uma conta não pode ser liberada, para o time ler. */
const MOTIVO_DA_RECUSA: Record<string, string> = {
  entrada_social: "a conta tem outra entrada social ligada (Google, por exemplo); tire essa ligação antes de liberar, em /local/social/tirar",
  do_time: "a conta é do time deste sistema, que entra pelo login de sempre para poder agir com o Hub fora do ar",
  bloqueada: "a conta está bloqueada neste sistema; libere a retirada antes",
  ja_virou: "a pessoa já entra pelo Hub",
  sem_conta: "a conta não existe neste sistema",
};
/** O que o time lê depois de definir a senha de uma conta. */
const FIM_DA_SENHA: Record<string, { status: number; aviso: string }> = {
  definida: { status: 200, aviso: "a senha vale, e a conta entra pelo login de sempre" },
  continua_bloqueada: { status: 409, aviso: "a senha foi trocada, mas a conta CONTINUA BLOQUEADA: ela foi retirada, aqui ou no Hub, e não esperava só pela senha. Confira se deve voltar; se sim, libere a retirada e defina a senha de novo" },
  troque_no_hub: { status: 409, aviso: "esta pessoa entra pelo Hub, e a senha dela é a de lá: mande trocar no Hub. Nada mudou" },
  sem_conta: { status: 404, aviso: "a conta não existe neste sistema" },
};
/** E depois de tirar a entrada social. */
const FIM_DA_SOCIAL: Record<string, { status: number; aviso: string }> = {
  tirada: { status: 200, aviso: "a ligação saiu e as sessões abertas da conta acabaram; confira com a pessoa se ela sabe a senha deste sistema" },
  ficaria_sem_entrada: { status: 409, aviso: "a conta não tem outra forma de entrar: mande também uma senha para ela. Nada mudou" },
  nao_tem: { status: 404, aviso: "a conta não tem outra entrada social ligada" },
  troque_no_hub: { status: 409, aviso: "esta pessoa entra pelo Hub: tire a ligação sem mandar senha. Nada mudou" },
  sem_conta: { status: 404, aviso: "a conta não existe neste sistema" },
};

export function criarSistema(cfg: ConfigSistema): App & { parar: () => void } {
  const app = criarApp(`sid_${cfg.sistema}`, cfg.web.startsWith("https://"));
  const auth = new Auth(cfg.api, cfg.anon);
  const admin = new Auth(cfg.api, cfg.servico);
  const banco = new Dados(cfg.api, cfg.servico);
  const hub = new Dados(cfg.hubApi, cfg.hubAnon);
  const chave = { p_sistema: cfg.sistema, p_chave: cfg.chaveSistema };
  let hubCortado = false;
  /** Ligações desfeitas pelo passo 9 (só para os testes conferirem que a ligação errada existiu). */
  const desfeitas: { conta: string; hub_sub: string; quando: string }[] = [];

  // ------------------------------------------------------------------------------------------ fala com o Hub

  /** null = o Hub não respondeu (fora do ar, caminho cortado ou resposta inválida). */
  async function estadoNoHub(sub: string): Promise<EstadoNoHub | null> {
    if (hubCortado) return null;
    try {
      const r = await hub.rpc<EstadoNoHub>("estado_da_pessoa", { ...chave, p_sub: sub }, 4000);
      return r.ok && r.corpo && typeof r.corpo.ativo === "boolean" ? r.corpo : null;
    } catch {
      return null;
    }
  }

  /** Diz ao Hub qual senha vale na conta desta pessoa (null = nenhuma, ou uma vencida). Se não é a de agora, ele a manda. */
  async function dizerSenha(sub: string, versao: number | null): Promise<void> {
    if (hubCortado) return;
    try {
      await hub.rpc<boolean>("dizer_senha", { ...chave, p_sub: sub, p_versao: versao }, 4000);
    } catch {
      /* o Hub sumiu: o vigia pergunta de novo, e o próprio Hub tem o envio na fila */
    }
  }
  /**
   * O Hub contou o número da senha que vale lá. Se a da conta ficou para trás, o banco para de aceitá-la na reserva e
   * encerra as sessões (menos `sessao`, a que acabou de nascer), e o sistema pede a nova.
   */
  async function conferirSenha(userId: string, sub: string, e: EstadoNoHub, sessao: string | null = null): Promise<void> {
    if (typeof e.senha_versao !== "number") return;
    const r = await banco.rpc<boolean>("senha_anunciada", { p_user: userId, p_sub: sub, p_versao: e.senha_versao, p_sessao: sessao });
    if (!r.ok) console.error(`[sistema ${cfg.sistema}] não consegui conferir a senha da conta ${userId} (${r.status})`);
    else if (r.corpo === false) await dizerSenha(sub, null);
  }

  /** Lê a linha de estado. Erro de leitura é erro: nunca vira "não tem linha". */
  async function linhaDe(userId: string): Promise<LinhaEstado | null> {
    const r = await banco.ler<LinhaEstado>("hub_estado", `select=user_id,hub_sub,ativo,origem,conferido_em&user_id=eq.${userId}`);
    if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`não consegui ler hub_estado (${r.status})`);
    return r.corpo[0] ?? null;
  }

  /**
   * Em que ponto da convivência a conta está. "sem_resposta" = o banco não soube dizer (a função falhou ou não
   * existe): a página não barra ninguém por isso e deixa a leitura com o banco, que decide pela trava.
   */
  async function situacaoDe(userId: string): Promise<string> {
    try {
      const r = await banco.rpc<string>("situacao_da_conta", { p_user: userId });
      return r.ok ? String(r.corpo) : "sem_resposta";
    } catch {
      return "sem_resposta";
    }
  }
  /** Quem não virou usa o login de sempre e não depende do Hub para nada. */
  const naoVirou = (situacao: string) => situacao === "nao_liberado" || situacao === "liberado";

  async function identidadesHub(userId: string): Promise<string[]> {
    const r = await banco.rpc<string[]>("identidades_hub", { p_user: userId });
    if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`não consegui ler as identidades (${r.status})`);
    return r.corpo;
  }

  /**
   * Faxina: manda o banco tirar toda identidade do Hub que não é a que o time confirmou para a conta.
   * É o que devolve a conta ao dono quando uma identidade errada nasceu por fora da página. Cada identidade
   * que sai leva junto, no banco, os códigos de entrada pendentes da conta e uma suspensão da entrada pelo
   * Hub nela (um código guardado não pode valer depois). Falha não derruba nada; fica registrada e a
   * próxima volta tenta de novo.
   */
  let ultimaFaxinaPedidaDeFora = 0;
  let protecoes = "de_pe";
  /** `deFora`: disparada por um pedido de qualquer navegador (entrada recusada). No máximo uma a cada 10 s. */
  async function faxina(deFora = false): Promise<void> {
    if (deFora) {
      if (Date.now() - ultimaFaxinaPedidaDeFora < 10_000) return;
      ultimaFaxinaPedidaDeFora = Date.now();
    }
    try {
      const r = await banco.rpc<{ ok: boolean; removidas?: { conta: string; hub_sub: string }[]; erro?: string; protecoes?: string }>("limpar_identidades_estranhas", {});
      // A mesma chamada confere os gatilhos de proteção e registra a volta deles. Com eles caídos o banco nega
      // toda entrada pelo Hub: o time precisa ficar sabendo. Uma linha por mudança, não por volta.
      const agora = r.corpo?.protecoes;
      if (agora && agora !== protecoes) {
        console.error(`[sistema ${cfg.sistema}] proteções no banco: ${agora}${agora === "de_pe" ? "" : ". A entrada pelo Hub está parada"}`);
        protecoes = agora;
      }
      if (!r.ok || !r.corpo || r.corpo.ok !== true) {
        console.error(`[sistema ${cfg.sistema}] faxina das identidades não rodou (${r.status}${r.corpo?.erro ? `: ${r.corpo.erro}` : ""})`);
        return;
      }
      for (const d of r.corpo.removidas ?? []) {
        desfeitas.push({ conta: d.conta, hub_sub: d.hub_sub, quando: new Date().toISOString() });
        console.error(`[sistema ${cfg.sistema}] identidade do Hub fora do previsto removida da conta ${d.conta}`);
      }
    } catch (e) {
      console.error(`[sistema ${cfg.sistema}] faxina das identidades falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Traz do Hub o estado de uma pessoa e manda o banco gravar. É o que o aviso e a consulta fazem.
   * Cria a conta quando o time marcou "a_criar". A retirada local é respeitada pelo banco.
   */
  async function sincronizar(sub: string, origem: "aviso" | "consulta"): Promise<Sincronia> {
    const e = await estadoNoHub(sub);
    if (!e) return { hubRespondeu: false };
    let userId = e.conta_ref ?? null;

    if (!userId && e.ativo && e.estado_da_ligacao === "a_criar" && e.email_interno && e.nick) {
      // hub_criou: a prova, para o banco, de que foi este servidor que acabou de criar a conta. O Auth sorteia uma
      // senha para ela, então "sem senha" não serviria.
      const novo = await admin.criarUsuario({ email: e.email_interno, email_confirm: true, app_metadata: { hub_criou: true } });
      // Só uma recusa do Auth quer dizer "já existe". Falha dele não é resposta: o aviso volta para a fila do Hub.
      if (novo.status >= 500 || novo.status === 429) return { hubRespondeu: true, erro: `a conta nova não foi criada (${novo.status})` };
      if (!novo.ok || !novo.corpo.id) return { hubRespondeu: true, resultado: "conta não criada (o endereço já existe neste sistema)" };
      const perfil = await banco.inserir("perfis", { id: novo.corpo.id, nick: e.nick });
      // Conta sem login de sempre: nasce virada, com todas as proteções.
      const registrou = perfil.ok ? await banco.rpc<boolean>("registrar_conta_do_hub", { p_user: novo.corpo.id }) : null;
      const avisou = registrou?.ok && registrou.corpo === true ? await hub.rpc<boolean>("avisar_ligacao", { ...chave, p_sub: sub, p_conta_ref: novo.corpo.id, p_entrou: false }) : null;
      if (!avisou?.ok || avisou.corpo !== true) {
        await admin.apagarUsuario(novo.corpo.id);
        return { hubRespondeu: true, erro: "a conta nova não foi confirmada no Hub; desfeita" };
      }
      userId = novo.corpo.id;
    }

    if (!userId) {
      // Sem conta prevista aqui (ligação apagada, ou acesso dado antes da ligação): limpa o que o hub_sub tinha.
      const l = await banco.rpc<number>("limpar_hub_sub", { p_sub: sub });
      if (!l.ok) return { hubRespondeu: true, erro: `limpeza não gravada (${l.status})` };
      return { hubRespondeu: true, resultado: "sem conta prevista neste sistema", ...(await atencaoDaPessoa(sub)) };
    }

    const g = await banco.rpc<string>("gravar_estado_do_hub", {
      p_user: userId,
      p_sub: sub,
      p_ativo: e.ativo,
      p_papel: e.papel ?? null,
      p_nivel: e.nivel ?? null,
      p_origem: origem,
      p_confirmada: e.estado_da_ligacao === "confirmada",
      p_versao: e.versao ?? null,
    });
    if (!g.ok || typeof g.corpo !== "string") return { hubRespondeu: true, erro: `estado não gravado (${g.status})` };
    if (g.corpo === "outra_pessoa") {
      // O time deu a conta a esta pessoa e recusou antes de o aviso chegar: o próprio Hub diz que a ligação
      // não vale. Não há troca a fazer, e tentar de novo daria sempre o mesmo. Tira o que ela tivesse neste
      // sistema e o aviso conta como entregue.
      if (e.estado_da_ligacao !== "confirmada") {
        const l = await banco.rpc<number>("limpar_hub_sub", { p_sub: sub });
        if (!l.ok) return { hubRespondeu: true, erro: `limpeza não gravada (${l.status})` };
        return { hubRespondeu: true, resultado: "a ligação não está confirmada no Hub e a conta é de outra pessoa: nada a gravar nela", ...(await atencaoDaPessoa(sub)) };
      }
      // Confirmada, mas não mais nova que a que o sistema tem. Não é "entregue": aparece para o time. O Hub
      // tenta mais algumas vezes, com espera crescente, e desiste (hub.ts).
      return { hubRespondeu: true, conflito: true, erro: "a conta está com outra pessoa do Hub neste sistema; nada gravado" };
    }
    if (g.corpo === "gravado") await conferirSenha(userId, sub, e);
    return { hubRespondeu: true, resultado: g.corpo, ...(e.ativo ? {} : await atencaoDaConta(userId)) };
  }

  /** O Hub retirou a pessoa: sobra algo que só o time pode fazer neste sistema? */
  async function atencaoDaConta(userId: string): Promise<{ atencao?: string }> {
    const situacao = await situacaoDe(userId);
    return naoVirou(situacao) ? { atencao: ATENCAO_NAO_VIROU } : situacao === "bloqueada" ? { atencao: ATENCAO_BLOQUEADA } : {};
  }
  /** O mesmo, quando o Hub já não diz qual é a conta (a ligação foi apagada lá). */
  async function atencaoDaPessoa(sub: string): Promise<{ atencao?: string }> {
    const r = await banco.rpc<string | null>("conta_da_pessoa", { p_sub: sub });
    return r.ok && typeof r.corpo === "string" ? atencaoDaConta(r.corpo) : {};
  }

  /**
   * Passo 9: a cada entrada (e a cada ligação), compara a conta que entrou com a conta que o time confirmou.
   * Identidade do Hub que não confere é desfeita e a sessão é encerrada.
   */
  async function conferirEntrada(tokens: Tokens): Promise<{ ok: boolean; motivo?: string }> {
    const u = await auth.usuario(tokens.access_token);
    if (!u.ok) return { ok: false, motivo: "sessão inválida" };
    const userId = u.corpo.id;
    const doHub: Identidade[] = (u.corpo.identities ?? []).filter((i) => i.provider === PROVEDOR_HUB);
    if (doHub.length === 0) return { ok: false, motivo: "a conta não tem identidade do Hub" };

    const subDe = (i: Identidade) => String(i.identity_data?.sub ?? i.provider_id ?? i.id);
    const erradas: Identidade[] = [];
    const estados = new Map<string, EstadoNoHub>();
    for (const i of doHub) {
      const e = await estadoNoHub(subDe(i));
      if (!e) return { ok: false, motivo: "o Hub não respondeu; tente de novo" };
      estados.set(subDe(i), e);
      if (!(e.estado_da_ligacao === "confirmada" && e.conta_ref === userId)) erradas.push(i);
    }

    if (erradas.length > 0) {
      for (const i of erradas) {
        // Sempre pelo banco, nunca pelo "desligar" do Auth: a saída de uma identidade precisa apagar os
        // códigos de entrada pendentes da conta e suspender a entrada por um tempo, na mesma transação.
        const r = await banco.rpc<boolean>("remover_identidade_hub", { p_user: userId, p_sub: subDe(i) });
        if (r.ok && r.corpo === true) desfeitas.push({ conta: userId, hub_sub: subDe(i), quando: new Date().toISOString() });
        else console.error(`[sistema ${cfg.sistema}] não consegui tirar a identidade que não confere da conta ${userId} (${r.status})`);
      }
      // Só a sessão desta entrada: em conta que não virou, as do login de sempre continuam. Quem encerra as
      // outras, quando é o caso, é o banco.
      await auth.sairDaqui(tokens.access_token);
      await banco.rpc("encerrar_sessoes", { p_user: userId });
      console.error(`[sistema ${cfg.sistema}] ligação desfeita: conta ${userId}, ${erradas.length} identidade(s)`);
      return { ok: false, motivo: "esta conta não é a que o time confirmou para você; fale com o time" };
    }

    const sub = subDe(doHub[0]!);
    const e = estados.get(sub)!;
    const g = await banco.rpc<string>("gravar_estado_do_hub", {
      p_user: userId,
      p_sub: sub,
      p_ativo: e.ativo,
      p_papel: e.papel ?? null,
      p_nivel: e.nivel ?? null,
      p_origem: "entrada",
      p_confirmada: true,
      p_versao: e.versao ?? null,
    });
    if (!g.ok || g.corpo !== "gravado") {
      await auth.sairDaqui(tokens.access_token);
      if (g.ok && g.corpo === "retirada_local") return { ok: false, motivo: "acesso retirado neste sistema; fale com o time" };
      if (g.ok && g.corpo === "outra_pessoa") return { ok: false, motivo: "esta conta já pertence a outra pessoa do Hub; fale com o time" };
      return { ok: false, motivo: "não consegui gravar o estado; tente de novo" };
    }
    if (e.ativo) {
      const virada = await virarSePreciso(userId, sub, tokens.access_token, e);
      if (!virada.ok) {
        await auth.sairDaqui(tokens.access_token);
        return virada;
      }
    }
    await hub.rpc("avisar_ligacao", { ...chave, p_sub: sub, p_conta_ref: userId, p_entrou: true });
    if (!e.ativo) {
      await auth.sairDaqui(tokens.access_token);
      return { ok: false, motivo: "sem acesso a este sistema" };
    }
    return { ok: true };
  }

  /**
   * A primeira entrada pelo Hub de quem ainda usa o login de sempre é a virada. O banco a conclui inteira ou
   * não muda nada. Sem a senha nova confirmada, ela não acontece: esta sessão é encerrada, as outras da pessoa
   * continuam e o login de sempre segue valendo.
   */
  async function virarSePreciso(userId: string, sub: string, acesso: string, e: EstadoNoHub): Promise<{ ok: boolean; motivo?: string }> {
    const situacao = await situacaoDe(userId);
    if (situacao === "sem_resposta" || situacao === "nao_liberado") return { ok: false, motivo: "este sistema ainda não abriu a entrada pelo Hub para você; use o login de sempre" };
    // Duas entradas ao mesmo tempo: a que conclui a virada encerra as outras sessões, inclusive a desta.
    const continuaAberta = async () => ((await auth.usuario(acesso)).ok ? { ok: true } : { ok: false, motivo: "esta entrada foi encerrada por outra que você fez ao mesmo tempo; entre de novo" });
    if (situacao === "virou") {
      await conferirSenha(userId, sub, e, numeroDaSessao(acesso));
      return continuaAberta();
    }
    if (situacao !== "liberado") return { ok: true };
    const versao = typeof e.senha_versao === "number" ? e.senha_versao : null;
    const v = await banco.rpc<string>("concluir_virada", { p_user: userId, p_sub: sub, p_sessao: numeroDaSessao(acesso), ...(versao === null ? {} : { p_versao: versao }) });
    if (v.ok && v.corpo === "virou") {
      if (versao !== null) await dizerSenha(sub, versao);
      return { ok: true };
    }
    if (v.ok && v.corpo === "espera_senha" && versao !== null) {
      // Ela já criou a senha no Hub, e aqui não está (ou venceu, ou é a anterior): pede de novo.
      await dizerSenha(sub, null);
      return { ok: false, motivo: "sua senha nova ainda não chegou a este sistema; tente de novo em instantes. Até lá, o login de sempre continua valendo" };
    }
    if (v.ok && v.corpo === "ja_virou") return continuaAberta();
    if (v.ok && v.corpo === "entrada_social") return { ok: false, motivo: "sua conta tem outra entrada social ligada; use o login de sempre e fale com o time" };
    if (v.ok && v.corpo === "espera_senha") return { ok: false, motivo: "falta criar a senha nova no Hub; até lá, use o login de sempre" };
    console.error(`[sistema ${cfg.sistema}] a virada da conta ${userId} não aconteceu: ${v.ok ? v.corpo : `erro ${v.status}`}`);
    return { ok: false, motivo: "não consegui concluir a mudança para o Hub; use o login de sempre e tente de novo" };
  }

  // ----------------------------------------------------------------------------------------- sessão e consulta

  /** F3: confere a sessão e, se a última resposta do Hub tem mais de 60 s, pergunta de novo. */
  async function sessaoConferida(c: Ctx): Promise<{ userId: string; acesso: string; linha: LinhaEstado | null; situacao: string; soOBanco: boolean } | null> {
    const acesso = c.sessao.tokens?.access_token;
    if (!acesso) return null;
    const u = await auth.usuario(acesso);
    if (!u.ok) {
      c.sessao.tokens = undefined;
      return null;
    }
    // Quem não virou não passa por conferência nenhuma do Hub: nem consulta, nem o estado que ele mandou.
    const situacao = await situacaoDe(u.corpo.id);
    if (naoVirou(situacao) || situacao === "sem_resposta") return { userId: u.corpo.id, acesso, linha: null, situacao, soOBanco: true };
    let linha = await linhaDe(u.corpo.id);
    if (linha?.hub_sub && Date.now() - Date.parse(linha.conferido_em) > JANELA_CONSULTA_S * 1000) {
      await sincronizar(linha.hub_sub, "consulta");
      linha = await linhaDe(u.corpo.id);
    }
    return { userId: u.corpo.id, acesso, linha, situacao, soOBanco: false };
  }

  const lerRegistros = (acesso: string) => new Dados(cfg.api, cfg.anon, acesso).ler<{ texto: string }>("registros", "select=texto&order=id");

  app.get("/", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return html(c.res, 200, `Sistema ${cfg.sistema.toUpperCase()} (prova)`, `<p id="quem">sem sessão</p><a href="/entrar">Entrar com Hub</a>`);
    if (s.linha && !s.linha.ativo) {
      c.sessao.tokens = undefined;
      return html(c.res, 403, "Sem acesso", `<p id="erro">Seu acesso a este sistema foi retirado.</p>`);
    }
    const r = await lerRegistros(s.acesso);
    if (!r.ok) return html(c.res, 502, "Erro", `<p id="erro">O banco não respondeu.</p>`);
    const itens = r.corpo.map((l) => `<li class="registro">${texto(l.texto)}</li>`).join("");
    // O convite para ligar ao Hub só aparece para quem o time liberou (ou virou e ainda não ligou).
    const temIdentidade = s.soOBanco && s.situacao !== "liberado" ? true : (await identidadesHub(s.userId)).length > 0;
    html(c.res, 200, `Sistema ${cfg.sistema.toUpperCase()} (prova)`, `<p id="quem">logado: ${texto(s.userId)}</p><ul>${itens}</ul>${temIdentidade ? "" : `<a href="/ligar">Ligar ao Hub</a>`}`);
  });

  // A "página" que os testes de tempo consultam: passa pela consulta (F3) e lê com o token da pessoa.
  // 401 = sem sessão. 403 = acesso negado (pelo estado ou pelo banco). 502 = erro do banco, que NÃO é negativa.
  app.get("/api/dados", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return json(c.res, 401, { erro: "sem sessão" });
    if (!s.soOBanco && !s.linha?.ativo) {
      if (s.linha) c.sessao.tokens = undefined;
      return json(c.res, 403, { erro: "sem acesso confirmado pelo Hub" });
    }
    const r = await lerRegistros(s.acesso);
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 502, { erro: "o banco não respondeu", status: r.status });
    if (r.corpo.length === 0) return json(c.res, 403, { erro: "o banco negou a leitura" });
    json(c.res, 200, { user_id: s.userId, registros: r.corpo.map((l) => l.texto) });
  });

  // Para cliente que só usa a API: bater aqui ao menos a cada 4 minutos mantém a conferência em dia.
  app.get("/api/hub/conferir", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return json(c.res, 401, { erro: "sem sessão" });
    json(c.res, 200, { ativo: naoVirou(s.situacao) || (s.linha?.ativo ?? false) });
  });

  app.get("/entrar", (c) => {
    const pkce = novoPkce();
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "entrar";
    redirecionar(c.res, auth.urlProvedor(PROVEDOR_HUB, `${cfg.web}/auth/retorno`, pkce.desafio));
  });

  app.get("/ligar", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return html(c.res, 401, "Entre primeiro", `<p id="erro">Entre no sistema para ligar ao Hub.</p>`);
    if (s.soOBanco && s.situacao !== "liberado") return html(c.res, 403, "Ainda não", `<p id="erro">Este sistema ainda não abriu a entrada pelo Hub para você. Use o login de sempre.</p>`);
    const pkce = novoPkce();
    const r = await auth.urlLigar(s.acesso, PROVEDOR_HUB, `${cfg.web}/auth/retorno`, pkce.desafio);
    if (!r.ok || !r.corpo.url) return html(c.res, 400, "Não ligou", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>`);
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "ligar";
    redirecionar(c.res, r.corpo.url);
  });

  // A recusa do Auth não diz de quem é a conta; a saída para quem ainda não foi liberado vai em toda recusa.
  const AJUDA = `<p id="ajuda">Se este sistema ainda não abriu o Hub para você, use o login de sempre.</p>`;

  app.get("/auth/retorno", async (c) => {
    const codigo = c.url.searchParams.get("code");
    const erro = c.url.searchParams.get("error_description") ?? c.url.searchParams.get("error");
    const codigoDoErro = c.url.searchParams.get("error_code");
    if (!codigo || !c.sessao.verificador) {
      // O Auth recusou antes de dar o código (por exemplo, o banco não aceitou a identidade). Mostra o
      // motivo que ele deu, com o código do erro. Não dispara a faxina: sem código não nasceu nada.
      return html(c.res, 403, "Não entrou", `<p id="erro">${texto(erro ?? "retorno sem código")}${codigoDoErro ? ` [${texto(codigoDoErro)}]` : ""}</p>${AJUDA}`);
    }
    const r = await auth.trocarCodigo(codigo, c.sessao.verificador);
    c.sessao.verificador = undefined;
    if (!r.ok) {
      // O gancho do token recusou (ou o código não valia). Se a recusa foi por identidade errada na conta,
      // ela sai agora, sem esperar a volta do vigia. Com limite de frequência: esta rota é aberta.
      await faxina(true);
      return html(c.res, 403, "Não entrou", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>${AJUDA}`);
    }
    // O token do Hub que veio junto permite ler a conta da pessoa no Hub (GET /user), com as identidades
    // que ela ligou: não é guardado.
    const tokens: Tokens = { access_token: r.corpo.access_token, refresh_token: r.corpo.refresh_token };
    const conf = await conferirEntrada(tokens);
    if (!conf.ok) {
      c.sessao.tokens = undefined;
      return html(c.res, 403, "Não entrou", `<p id="erro">${texto(conf.motivo ?? "não conferiu")}</p>`);
    }
    c.trocarSessao({ tokens });
    redirecionar(c.res, "/");
  });

  // Login antigo: nick e senha (Sistema A) ou e-mail e senha (Sistema B). Quem decide se o token sai é o
  // gancho do token do sistema, no banco: só na reserva, ou na exceção da primeira ligação.
  app.post("/entrar-antigo", async (c) => {
    const f = await c.corpo();
    const ident = (f.identificador ?? "").trim();
    let email = enderecoQueNaoExiste();
    if (ident.includes("@")) email = ident.toLowerCase();
    else if (nickValido(ident)) {
      const p = await banco.ler<{ id: string; nick: string }>("perfis", `select=id,nick&nick=ilike.${encodeURIComponent(escaparIlike(ident))}`);
      const achado = p.ok ? p.corpo.find((l) => l.nick.toLowerCase() === ident.toLowerCase()) : undefined;
      if (achado) email = (await buscarUsuario(cfg.api, cfg.servico, achado.id))?.email ?? email;
    }
    const r = await auth.senha(email, f.senha ?? "");
    if (!r.ok) return html(c.res, 401, "Não entrou", `<p id="erro">Não foi possível entrar. Use "Entrar com Hub".</p>`);
    c.trocarSessao({ tokens: { access_token: r.corpo.access_token, refresh_token: r.corpo.refresh_token } });
    redirecionar(c.res, "/");
  });

  app.post("/sair", async (c) => {
    if (c.sessao.tokens) await auth.sair(c.sessao.tokens.access_token);
    c.trocarSessao();
    redirecionar(c.res, "/");
  });

  // ------------------------------------------------------------------------------------------- vindo do Hub

  const doHub = (c: Ctx) => c.req.headers.authorization === `Bearer ${cfg.segredoDoHub}`;

  // O aviso é só um toque: diz "olhe esta pessoa". O conteúdo vem da consulta ao Hub, com a chave do sistema.
  // 200 só quando o que havia para gravar foi gravado. 503 (Hub mudo) e 500 (gravação falhou) fazem a fila
  // do Hub tentar de novo; 409 (conta com outra pessoa) faz tentar poucas vezes e desistir. Nos três, o aviso
  // aparece ao time como não entregue.
  app.post("/api/hub/aviso", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const f = await c.json();
    if (!ehUuid(f.hub_sub)) return json(c.res, 400, { erro: "pessoa inválida" });
    const r = await sincronizar(f.hub_sub, "aviso");
    json(c.res, !r.hubRespondeu ? 503 : r.conflito ? 409 : r.erro ? 500 : 200, r);
  });

  // A senha da pessoa, embaralhada, com o número dela. Quem decide o que fazer é o banco: guardar (antes da virada),
  // pôr na conta (depois dela) ou recusar. 200 com a situação é resposta; outro status faz o Hub tentar de novo.
  // Nem a resposta nem o registro repetem o que chegou.
  app.post("/api/hub/senha", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const f = await c.json();
    if (!ehUuid(f.hub_sub) || !ehEmbaralhado(f.senha) || !Number.isSafeInteger(f.versao) || (f.versao as number) <= 0) return json(c.res, 400, { erro: "pedido inválido" });
    const receber = () => banco.rpc<string>("receber_senha_do_hub", { p_sub: f.hub_sub, p_hash: f.senha, p_versao: f.versao });
    let r = await receber();
    if (r.ok && (r.corpo === "sem_conta" || r.corpo === "outra_pessoa")) {
      // O aviso da ligação pode ainda não ter chegado: busca no Hub de quem é a conta e tenta mais uma vez.
      const s = await sincronizar(f.hub_sub, "aviso");
      if (!s.hubRespondeu) return json(c.res, 503, { erro: "o Hub não respondeu" });
      r = await receber();
    }
    if (!r.ok || typeof r.corpo !== "string") return json(c.res, 500, { erro: `senha não gravada (${r.status})` });
    json(c.res, 200, { situacao: r.corpo });
  });

  app.post("/api/hub/existe", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    const f = await c.json();
    // `exceto`: a conta que o time quer confirmar para a pessoa. A pergunta passa a ser "OUTRA conta tem
    // esse endereço?", que é a conta em que o Auth ligaria a pessoa em vez da confirmada.
    const exceto = f.exceto === undefined || f.exceto === null || f.exceto === "" ? null : f.exceto;
    if (exceto !== null && !ehUuid(exceto)) return json(c.res, 400, { erro: "conta inválida" });
    const r = await banco.rpc<boolean>("existe_conta", { p_nick: String(f.nick ?? ""), p_email: String(f.email ?? ""), p_exceto: exceto });
    if (!r.ok || typeof r.corpo !== "boolean") return json(c.res, 500, { erro: "não consegui checar" });
    json(c.res, 200, { existe: r.corpo });
  });

  // -------------------------------------------------------------------------- o time, no próprio sistema
  // Cada pessoa do time entra com o login de sempre dela, neste sistema. Quem diz que ela é do time é o banco, pelo token
  // da sessão. Não depende do Hub: é com ele fora do ar que estas rotas mais importam.

  async function doTime(c: Ctx): Promise<boolean> {
    const acesso = c.sessao.tokens?.access_token;
    if (acesso) {
      const r = await new Dados(cfg.api, cfg.anon, acesso).rpc<boolean>("eh_do_time", {});
      if (r.ok && r.corpo === true) return true;
    }
    json(c.res, 401, { erro: "só o time deste sistema, com o login de sempre" });
    return false;
  }
  /** A conta de que o pedido fala. Responde 400 e devolve null se não for um identificador. */
  function contaDoPedido(c: Ctx, f: Record<string, unknown>): string | null {
    if (ehUuid(f.user_id)) return f.user_id;
    json(c.res, 400, { erro: "conta inválida" });
    return null;
  }

  // Retira no próprio sistema. Vale também para conta que ainda não tinha estado (bloqueia antes de entrar).
  app.post("/local/retirar", async (c) => {
    if (!(await doTime(c))) return;
    const conta = contaDoPedido(c, await c.json());
    if (!conta) return;
    const r = await banco.rpc<boolean>("retirar_local", { p_user: conta });
    if (!r.ok || r.corpo !== true) return json(c.res, 500, { retirado: false, erro: `retirada não gravada (${r.status})` });
    json(c.res, 200, { retirado: true });
  });

  // Libera uma retirada local: a linha volta a seguir o Hub (e só fica ativa se o Hub disser que está).
  app.post("/local/liberar", async (c) => {
    if (!(await doTime(c))) return;
    const conta = contaDoPedido(c, await c.json());
    if (!conta) return;
    const r = await banco.rpc<{ liberado: boolean; hub_sub?: string | null; falta?: string }>("liberar_retirada_local", { p_user: conta });
    if (!r.ok) return json(c.res, 500, { liberado: false, erro: `liberação não gravada (${r.status})` });
    if (r.corpo.falta === "senha") return json(c.res, 409, { liberado: false, erro: "a senha desta conta não é de quem a usa (ela nasceu pelo Hub ou mudou de pessoa): defina uma senha para ela voltar, em /local/senha" });
    if (!r.corpo.liberado) return json(c.res, 404, { liberado: false });
    const s = r.corpo.hub_sub ? await sincronizar(r.corpo.hub_sub, "consulta") : { hubRespondeu: true, resultado: "sem estado anterior" };
    json(c.res, 200, { liberado: true, ...s });
  });

  /** A senha que o time digitou, embaralhada. Undefined = não veio; null = não serve, e a resposta já saiu. */
  async function senhaDoPedido(c: Ctx, f: Record<string, unknown>): Promise<string | null | undefined> {
    if (f.senha === undefined) return undefined;
    const problema = typeof f.senha === "string" ? problemaDaSenha(f.senha) : "A senha não serve.";
    if (!problema) return embaralhar(f.senha as string);
    json(c.res, 400, { erro: problema });
    return null;
  }

  // Define a senha do login de sempre de uma conta. É o que devolve a que saiu do grupo sem ter uma. Diz se ela voltou.
  app.post("/local/senha", async (c) => {
    if (!(await doTime(c))) return;
    const f = await c.json();
    const conta = contaDoPedido(c, f);
    if (!conta) return;
    const hash = await senhaDoPedido(c, f);
    if (hash === null) return;
    if (hash === undefined) return json(c.res, 400, { erro: "informe a senha" });
    const r = await banco.rpc<string>("definir_senha", { p_user: conta, p_hash: hash });
    const fim = r.ok ? FIM_DA_SENHA[r.corpo] : undefined;
    json(c.res, fim?.status ?? 500, fim ? { resultado: r.corpo, aviso: fim.aviso } : { erro: `não gravado (${r.status})` });
  });

  // Tira a entrada social própria do sistema, que impede a conta de ser liberada. `senha`: uma nova, para a conta que
  // ficaria sem outra forma de entrar.
  app.post("/local/social/tirar", async (c) => {
    if (!(await doTime(c))) return;
    const f = await c.json();
    const conta = contaDoPedido(c, f);
    if (!conta) return;
    const hash = await senhaDoPedido(c, f);
    if (hash === null) return;
    const r = await banco.rpc<{ resultado: string; tiradas?: string[] }>("tirar_entrada_social", { p_user: conta, p_hash: hash ?? null });
    const fim = r.ok ? FIM_DA_SOCIAL[r.corpo.resultado] : undefined;
    json(c.res, fim?.status ?? 500, fim ? { ...r.corpo, aviso: fim.aviso } : { erro: `não gravado (${r.status})` });
  });

  // Abre o Hub para uma conta. O login de sempre dela não muda; a virada é a própria pessoa que faz, ao entrar.
  app.post("/local/grupo/liberar", async (c) => {
    if (!(await doTime(c))) return;
    const conta = contaDoPedido(c, await c.json());
    if (!conta) return;
    const r = await banco.rpc<string>("liberar_para_o_hub", { p_user: conta });
    if (!r.ok) return json(c.res, 500, { erro: `não gravado (${r.status})` });
    json(c.res, r.corpo === "liberado" ? 200 : 409, { resultado: r.corpo, ...(MOTIVO_DA_RECUSA[r.corpo] ? { motivo: MOTIVO_DA_RECUSA[r.corpo] } : {}) });
  });

  // Quem está no grupo e o que impede alguém de virar. "entrada_social": ligada depois da liberação.
  app.get("/local/grupo", async (c) => {
    if (!(await doTime(c))) return;
    const pessoas = await noGrupo();
    json(c.res, pessoas ? 200 : 500, pessoas ? { pessoas } : { erro: "não consegui ler quem está no grupo" });
  });

  /**
   * Tira uma pessoa do grupo. Pergunta ao Hub AGORA: é o que pega a retirada cujo aviso ainda não chegou. Hub mudo,
   * ou pessoa que ele não liga mais a esta conta, nunca vira "pode voltar": a conta fica bloqueada até o time conferir.
   */
  async function tirarDoGrupo(userId: string, sub: string | null): Promise<{ user_id: string; resultado?: string; erro?: string }> {
    const e = sub ? await estadoNoHub(sub) : null;
    const respondeu = !e ? "sem_resposta" : !e.ativo ? "retirada" : e.conta_ref === userId ? "ativa" : "sem_resposta";
    // Uma troca de senha que ainda não chegou aqui: a de agora está vencida, e não pode virar o login de sempre dela.
    if (e && respondeu === "ativa" && typeof e.senha_versao === "number") {
      const s = await banco.rpc<boolean>("senha_anunciada", { p_user: userId, p_sub: sub, p_versao: e.senha_versao });
      if (!s.ok) return { user_id: userId, erro: `não consegui conferir a senha (${s.status})` };
    }
    const r = await banco.rpc<string>("tirar_do_grupo", { p_user: userId, p_hub: respondeu });
    return r.ok && typeof r.corpo === "string" ? { user_id: userId, resultado: r.corpo } : { user_id: userId, erro: `não gravado (${r.status})` };
  }
  async function noGrupo(): Promise<{ user_id: string; hub_sub: string | null }[] | null> {
    const r = await banco.rpc<{ user_id: string; hub_sub: string | null }[]>("pessoas_no_grupo", {});
    return r.ok && Array.isArray(r.corpo) ? r.corpo : null;
  }

  app.post("/local/grupo/tirar", async (c) => {
    if (!(await doTime(c))) return;
    const conta = contaDoPedido(c, await c.json());
    if (!conta) return;
    const grupo = await noGrupo();
    if (!grupo) return json(c.res, 500, { erro: "não consegui ler quem está no grupo; nada mudou" });
    const p = grupo.find((l) => l.user_id === conta.toLowerCase());
    if (!p) return json(c.res, 404, { resultado: "nao_estava" });
    const r = await tirarDoGrupo(p.user_id, p.hub_sub);
    json(c.res, r.erro ? 500 : 200, r);
  });

  // Passo 3 do desligamento (desinstalar/sistema.sql). Quem falhar fica no grupo e aparece no resultado: repetir.
  app.post("/local/grupo/tirar-todos", async (c) => {
    if (!(await doTime(c))) return;
    const grupo = await noGrupo();
    if (!grupo) return json(c.res, 500, { erro: "não consegui ler quem está no grupo; nada mudou" });
    const pessoas = [];
    for (const p of grupo) pessoas.push(await tirarDoGrupo(p.user_id, p.hub_sub));
    const falta = await banco.rpc<string[]>("conferir_desligamento", {});
    json(c.res, pessoas.some((p) => p.erro) || !falta.ok ? 500 : 200, { pessoas, falta: falta.ok ? falta.corpo : null });
  });

  app.post("/local/reserva", async (c) => {
    if (!(await doTime(c))) return;
    const f = await c.json();
    if (f.horas !== undefined && !(typeof f.horas === "number" && f.horas > 0 && f.horas <= RESERVA_HORAS)) return json(c.res, 400, { erro: `de 0 a ${RESERVA_HORAS} horas` });
    const ok = await definirReserva(f.ligado === true, "manual", (f.horas as number | undefined) ?? RESERVA_HORAS);
    json(c.res, ok ? 200 : 500, { ligado: ok && f.ligado === true });
  });

  // --------------------------------------------------------------------------------------- vigia da reserva

  async function definirReserva(ligado: boolean, motivo: string, horas = RESERVA_HORAS): Promise<boolean> {
    const agora = new Date();
    const r = await banco.mudar("hub_reserva", "id=eq.true", {
      ligado,
      motivo,
      desde: ligado ? agora.toISOString() : null,
      expira_em: ligado ? new Date(agora.getTime() + horas * 3600_000).toISOString() : null,
    });
    return r.ok && Array.isArray(r.corpo) && r.corpo.length === 1;
  }

  let falhas = 0;
  let primeiraFalha = 0;
  /** A reserva automática arma uma vez por queda. Depois de vencer, só o time renova. */
  let armouNestaQueda = false;

  /** Tira do registro as sessões que o Auth já não tem. Uma vez por hora; quem decide quais é o banco. */
  let ultimaLimpeza = 0;
  async function limparSessoesAntigas(): Promise<void> {
    if (Date.now() - ultimaLimpeza < 3600_000) return;
    ultimaLimpeza = Date.now();
    try {
      const r = await banco.rpc<number>("limpar_sessoes_antigas", {});
      if (!r.ok || r.corpo === -1) console.error(`[sistema ${cfg.sistema}] limpeza das sessões antigas não rodou (${r.status})`);
    } catch (e) {
      console.error(`[sistema ${cfg.sistema}] limpeza das sessões antigas falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Repõe o bloqueio na conta do Auth de quem está retirado, se faltar, e avisa se o banco não conseguir. */
  let semBloqueio = "";
  async function conferirBloqueios(): Promise<void> {
    try {
      const r = await banco.rpc<{ sem_bloqueio_no_auth?: string[] }>("conferir_bloqueios", {});
      const agora = r.ok ? (r.corpo?.sem_bloqueio_no_auth ?? []).join(", ") : `não conferi (${r.status})`;
      if (agora !== semBloqueio && agora !== "") console.error(`[sistema ${cfg.sistema}] retiradas sem o bloqueio na conta do Auth: ${agora}`);
      semBloqueio = agora;
    } catch (e) {
      console.error(`[sistema ${cfg.sistema}] conferência dos bloqueios falhou: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Pergunta ao Hub por quem não chega à página para que a página pergunte: quem ele retirou (e pode ter devolvido
   * num aviso que se perdeu) e quem o time liberou com um aviso guardado. Quem diz a lista é o banco.
   */
  async function conferirQuemEstaFora(): Promise<void> {
    const r = await banco.rpc<string[]>("pessoas_a_conferir", {});
    if (!r.ok || !Array.isArray(r.corpo)) return;
    for (const sub of r.corpo) if (!(await sincronizar(sub, "consulta")).hubRespondeu) return;
  }

  async function vigiar(): Promise<void> {
    await faxina(); // não depende do Hub estar no ar
    await conferirBloqueios();
    await limparSessoesAntigas();
    let respondeu = false;
    if (!hubCortado) {
      try {
        const r = await hub.rpc<boolean>("ping_sistema", chave, 4000);
        respondeu = r.ok && r.corpo === true;
      } catch {
        respondeu = false;
      }
    }
    try {
      if (respondeu) {
        const voltou = falhas > 0 || armouNestaQueda;
        if (voltou) {
          // Primeiro acerta o estado de todos com o Hub; só depois desliga a reserva automática.
          // A retirada local não corre risco aqui: quem grava é o banco, que a respeita.
          const todos = await banco.ler<LinhaEstado>("hub_estado", "select=user_id,hub_sub,ativo,origem,conferido_em&hub_sub=not.is.null");
          if (!todos.ok || !Array.isArray(todos.corpo)) return; // não conseguiu ler: tenta na próxima volta, sem desligar a reserva
          for (const l of todos.corpo) {
            const s = await sincronizar(l.hub_sub!, "consulta");
            if (!s.hubRespondeu) return; // o Hub sumiu de novo: a reserva continua
            if (s.erro) console.error(`[sistema ${cfg.sistema}] ao voltar do Hub: ${s.erro}`);
          }
          const res = await banco.ler<{ ligado: boolean; motivo: string | null }>("hub_reserva", "select=ligado,motivo");
          if (!res.ok) return;
          if (res.corpo[0]?.ligado && res.corpo[0].motivo === "automatica" && !(await definirReserva(false, "hub voltou"))) return;
        }
        falhas = 0;
        armouNestaQueda = false;
        await conferirQuemEstaFora();
        return;
      }
      if (falhas === 0) primeiraFalha = Date.now();
      falhas += 1;
      if (!armouNestaQueda && falhas >= RESERVA_FALHAS && Date.now() - primeiraFalha >= RESERVA_INTERVALO_S * 1000) {
        const res = await banco.ler<{ ligado: boolean }>("hub_reserva", "select=ligado");
        if (!res.ok) return;
        if (!res.corpo[0]?.ligado && !(await definirReserva(true, "automatica"))) return;
        armouNestaQueda = true;
      }
    } catch {
      /* o próprio sistema pode estar subindo; tenta na próxima volta */
    }
  }
  const relogio = setInterval(() => void vigiar(), (cfg.vigiaS ?? 30) * 1000);

  // ------------------------------------------------------------------------------------------------ teste

  if (cfg.modoTeste) {
    // Só os atalhos do teste, que não existem fora dele, ainda usam a chave no cabeçalho.
    const doTeste = (c: Ctx) => c.req.headers["x-chave-local"] === cfg.chaveSistema;
    // Corta o caminho entre este sistema e o Hub, nos dois sentidos (teste 6f).
    app.post("/__teste/caminho", async (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      hubCortado = (await c.json()).cortado === true;
      json(c.res, 200, { cortado: hubCortado });
    });
    // Entrega ao teste o token da sessão aberta neste navegador, para as leituras diretas na API (teste 5).
    app.get("/__teste/token", (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      json(c.res, c.sessao.tokens ? 200 : 404, { access_token: c.sessao.tokens?.access_token ?? null, refresh_token: c.sessao.tokens?.refresh_token ?? null });
    });
    // Ligações que o passo 9 desfez: prova de que a ligação errada chegou a existir e foi removida.
    app.get("/__teste/desfeitas", (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      json(c.res, 200, { desfeitas });
    });
    // Dispara uma volta do vigia sem esperar o relógio (teste das páginas).
    app.post("/__teste/vigiar", async (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      await vigiar();
      json(c.res, 200, { falhas, armouNestaQueda });
    });
  }

  return { ...app, parar: () => clearInterval(relogio) };
}
