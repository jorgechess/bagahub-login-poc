// O que um sistema faz sozinho: trazer do Hub o estado de cada pessoa, conferir as proteções do próprio banco, ligar e
// desligar a reserva. O servidor das páginas usa as mesmas funções quando chega um aviso ou alguém navega.
// Sem nada do Node nem pacote: a função agendada do Supabase (Deno) carrega este arquivo.
//
// Regra de gravação: o servidor NÃO lê o estado para decidir e depois grava por cima. Quem decide é o banco,
// numa transação só (gravar_estado_do_hub, retirar_local, liberar_retirada_local, queda_falhou, queda_acabou). Erro de
// leitura ou de gravação interrompe e é devolvido; nunca vira "pode gravar".
import type { Sistema } from "../config.ts";
import { exigirHttps } from "../lib/formatos.ts";
import { Auth, Dados } from "../lib/supabase.ts";
import { Medidas, SEM_SINAL_S, minutos, relatar, type Destino } from "./aviso.ts";

export interface ConfigDoVigiaDoSistema {
  sistema: Sistema;
  api: string;
  servico: string;
  hubApi: string;
  hubAnon: string;
  /** Chave com que este sistema se apresenta ao Hub. */
  chaveSistema: string;
  /** Onde moram as peças do Hub neste banco. Vazio = public, como na prova. No pacote de padrao/, "hub_login". */
  esquema?: string;
  aviso?: Destino;
  /** Só no teste: o caminho até o Hub está cortado? */
  cortado?: () => boolean;
  /** Uma identidade errada saiu de uma conta. */
  aoDesfazer?: (d: { conta: string; hub_sub: string }) => void;
}

export interface EstadoNoHub {
  existe: boolean;
  ativo: boolean;
  papel?: string | null;
  nivel?: string | null;
  conta_ref?: string | null;
  estado_da_ligacao?: string | null;
  /** Número da ligação no Hub; cresce a cada mudança lá. */
  versao?: number | null;
  /** Número da senha que vale no Hub agora. Nulo: a pessoa ainda não escolheu a dela lá. */
  senha_versao?: number | null;
  nick?: string | null;
  email_interno?: string | null;
  /** A pool e o nick que o Hub manda. Nulo, ou ausente num Hub antigo: ele não manda em nada aqui. */
  cadastro?: Cadastro | null;
}
/** Só o que o servidor precisa olhar. O resto vai inteiro para o banco, que confere o formato e decide (aplicar_cadastro). */
export interface Cadastro {
  versao?: number;
  /** O que este sistema já respondeu sobre este mesmo número. */
  dita?: string | null;
}

/** O que a sincronização devolve. `erro` = algo não foi gravado: quem chamou não pode tratar como sucesso. */
export interface Sincronia {
  hubRespondeu: boolean;
  resultado?: string;
  erro?: string;
  /** O erro não se resolve tentando de novo igual: a conta está com outra pessoa e o Hub não provou a troca. */
  conflito?: boolean;
  /** O que o banco fez com a pool e o nick que vieram do Hub (aplicar_cadastro). Ausente: o Hub não manda neles. */
  cadastro?: string;
  /** Foi gravado, mas o time precisa fazer algo: o Hub mostra esta frase para ele. */
  atencao?: string;
}

/** O que o Hub mostra ao time quando retira quem ainda usa só o login de sempre: a retirada lá não vale aqui. */
export const ATENCAO_NAO_VIROU = "ainda não virou; retire também no próprio sistema";
/** E quando a conta já estava bloqueada lá (saiu do grupo, ou o time a tinha retirado): definir uma senha não a devolve. */
export const ATENCAO_BLOQUEADA = "já estava bloqueada no próprio sistema; para voltar a entrar, o time precisa liberar de novo lá";

/** E quando o Hub manda criar uma conta num sistema que usa o pacote de padrao/. */
export const ATENCAO_CRIE_A_CONTA = "crie a conta no próprio sistema e ligue as duas; ele não cria sozinho";

/** Quem não virou usa o login de sempre e não depende do Hub para nada. */
export const naoVirou = (situacao: string) => situacao === "nao_liberado" || situacao === "liberado";

/** O que veio da pergunta "o Hub está no ar?". `erro`: o status que voltou no lugar da resposta (0 = nada voltou). */
type RespostaDoHub = { tipo: "fora"; erro: number } | { tipo: "recusou"; causa: string } | { tipo: "respondeu"; idadeDoVigiaDoHub: number | null; minhaIdade: number | null };

/**
 * Por que o Hub recusou, para o time ler; null = não dá para dizer que foi ELE quem respondeu, e conta como queda.
 * Só vale a recusa reconhecida pelo CORPO: as mensagens do banco do Hub, a função que a API de dados dele não acha, e a
 * chave pública que ela, ou a porta do Supabase, não aceita. O status sozinho não prova nada: projeto restrito por cota ou
 * conta atrasada devolve 402, uma proteção no caminho devolve 403, um endereço morto devolve 404, e nos três o Hub não atende.
 * Na dúvida é queda: errar para lá liga a reserva; errar para cá deixa todo mundo de fora.
 */
export function causaDaRecusa(status: number, corpo: unknown): string | null {
  if (status < 400 || status >= 500 || corpo === null || typeof corpo !== "object") return null;
  const { code, message } = corpo as { code?: unknown; message?: unknown };
  if (code === "28000" && message === "sistema desativado no Hub") return "este sistema está desativado no Hub";
  if (code === "28000" && message === "chave do sistema invalida") return "a chave deste sistema no Hub não confere: ela foi trocada em um dos dois lados";
  if (status === 404 && code === "PGRST202") return "a função que o vigia chama não existe no Hub: falta uma migração lá, ou o endereço é de outro projeto";
  if (status === 401 && (["PGRST301", "PGRST302", "PGRST303"].includes(String(code)) || message === "Invalid API key")) return "a chave pública do Hub guardada neste sistema não vale mais";
  return null;
}

const motivoDe = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function criarVigiaDoSistema(cfg: ConfigDoVigiaDoSistema) {
  // Por eles passam a chave de serviço deste sistema e a chave dele no Hub.
  exigirHttps("o endereço deste sistema", cfg.api);
  exigirHttps("o endereço do Hub", cfg.hubApi);
  const admin = new Auth(cfg.api, cfg.servico);
  const banco = new Dados(cfg.api, cfg.servico, undefined, cfg.esquema);
  const hub = new Dados(cfg.hubApi, cfg.hubAnon);
  const chave = { p_sistema: cfg.sistema, p_chave: cfg.chaveSistema };
  const cortado = cfg.cortado ?? (() => false);
  const S = cfg.sistema.toUpperCase();

  // ------------------------------------------------------------------------------------------ fala com o Hub

  /** null = o Hub não respondeu (fora do ar, caminho cortado ou resposta inválida). */
  async function estadoNoHub(sub: string): Promise<EstadoNoHub | null> {
    if (cortado()) return null;
    try {
      const r = await hub.rpc<EstadoNoHub>("estado_da_pessoa", { ...chave, p_sub: sub }, 4000);
      return r.ok && r.corpo && typeof r.corpo.ativo === "boolean" ? r.corpo : null;
    } catch {
      return null;
    }
  }

  /** Diz ao Hub qual senha vale na conta desta pessoa (null = nenhuma, ou uma vencida). Se não é a de agora, ele a manda. */
  async function dizerSenha(sub: string, versao: number | null): Promise<void> {
    if (cortado()) return;
    try {
      await hub.rpc<boolean>("dizer_senha", { ...chave, p_sub: sub, p_versao: versao }, 4000);
    } catch {
      /* o Hub sumiu: o vigia pergunta de novo, e o próprio Hub tem o envio na fila */
    }
  }
  /**
   * O Hub contou o número da senha que vale lá. Se a da conta ficou para trás, o banco para de aceitá-la na reserva e
   * encerra as sessões (menos `sessao`, a que acabou de nascer), e o sistema pede a nova. Se quem ficou para trás foi o
   * Hub, o banco anota, e o vigia avisa o time.
   */
  async function conferirSenha(userId: string, sub: string, e: EstadoNoHub, sessao: string | null = null): Promise<void> {
    if (e.senha_versao === undefined) return;
    const r = await banco.rpc<boolean>("senha_anunciada", { p_user: userId, p_sub: sub, p_versao: e.senha_versao, p_sessao: sessao });
    if (!r.ok) console.error(`[sistema ${cfg.sistema}] não consegui conferir a senha da conta ${userId} (${r.status})`);
    else if (r.corpo === false) await dizerSenha(sub, null);
  }

  /**
   * Conta ao Hub que uma pessoa saiu do grupo daqui. Até ele saber, o banco não aceita a pool nem o nick que ele guardava dela.
   * "nada": não havia o que dizer. "mudo": o Hub não respondeu, e o vigia tenta de novo.
   */
  async function dizerSaida(sub: string): Promise<"nada" | "dita" | "mudo"> {
    const r = await banco.rpc<string[]>("saidas_por_dizer", { p_sub: sub }).catch(() => null);
    return r?.ok && Array.isArray(r.corpo) && r.corpo.length > 0 ? contarSaida(sub) : "nada";
  }
  async function contarSaida(sub: string): Promise<"dita" | "mudo"> {
    if (cortado()) return "mudo";
    try {
      const r = await hub.rpc<number | null>("cadastro_saiu", { ...chave, p_sub: sub }, 4000);
      if (!r.ok) return "mudo";
      // Nulo: o Hub não conhece mais a pessoa. Não há o que esperar dele.
      return (await banco.rpc("saida_dita", { p_sub: sub, p_versao: typeof r.corpo === "number" ? r.corpo : null })).ok ? "dita" : "mudo";
    } catch {
      return "mudo";
    }
  }
  /**
   * Põe na conta a pool e o nick que o Hub respondeu, se ele manda neles, e conta a ele o que aconteceu. Quem decide é o banco,
   * numa transação só. `hubMudo`: não deu para contar, e o aviso precisa voltar.
   */
  async function aplicarCadastro(userId: string, sub: string, e: EstadoNoHub): Promise<{ cadastro?: string; erro?: string; hubMudo?: boolean }> {
    let c = e.cadastro;
    if (!e.ativo || !c || typeof c !== "object") return {};
    const aplicar = () => banco.rpc<string>("aplicar_cadastro", { p_user: userId, p_sub: sub, p_cadastro: c });
    let r = await aplicar();
    if (r.ok && r.corpo === "falta_dizer_saida") {
      // Ela saiu e voltou. Diz a saída e pergunta de novo: o que veio antes já não vale.
      const agora = (await contarSaida(sub)) === "dita" ? await estadoNoHub(sub) : null;
      if (!agora) return { hubMudo: true };
      if (!agora.ativo || !agora.cadastro) return {};
      c = agora.cadastro;
      r = await aplicar();
    }
    // Um sistema sem essa função no banco não usa a pool nem o nick do Hub.
    const situacao = r.status === 404 ? "nao_usa" : r.ok ? r.corpo : null;
    if (typeof situacao !== "string") return { erro: `a pool e o nick não foram gravados (${r.status})` };
    if (situacao === "nao_manda") return {};
    if (c.dita !== situacao && typeof c.versao === "number") {
      const d = cortado() ? null : await hub.rpc<boolean>("dizer_cadastro", { ...chave, p_sub: sub, p_versao: c.versao, p_situacao: situacao }, 4000).catch(() => null);
      if (!d?.ok) return { cadastro: situacao, hubMudo: true };
    }
    return { cadastro: situacao };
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

  /**
   * Faxina: manda o banco tirar toda identidade do Hub que não é a que o time confirmou para a conta.
   * É o que devolve a conta ao dono quando uma identidade errada nasceu por fora da página. Cada identidade
   * que sai leva junto, no banco, os códigos de entrada pendentes da conta e uma suspensão da entrada pelo
   * Hub nela (um código guardado não pode valer depois). Falha não derruba nada; fica registrada e a
   * próxima volta tenta de novo.
   * A mesma chamada confere os gatilhos de proteção e registra a volta deles. `protecoes` nulo = não deu para ver.
   */
  async function faxina(): Promise<{ rodou: boolean; protecoes: string | null }> {
    try {
      const r = await banco.rpc<{ ok: boolean; removidas?: { conta: string; hub_sub: string }[]; erro?: string; protecoes?: string }>("limpar_identidades_estranhas", {});
      const protecoes = (r.ok && r.corpo?.protecoes) || null;
      if (!r.ok || !r.corpo || r.corpo.ok !== true) {
        console.error(`[sistema ${cfg.sistema}] faxina das identidades não rodou (${r.status}${r.corpo?.erro ? `: ${r.corpo.erro}` : ""})`);
        return { rodou: false, protecoes };
      }
      for (const d of r.corpo.removidas ?? []) {
        cfg.aoDesfazer?.(d);
        console.error(`[sistema ${cfg.sistema}] identidade do Hub fora do previsto removida da conta ${d.conta}`);
      }
      return { rodou: true, protecoes };
    } catch (e) {
      console.error(`[sistema ${cfg.sistema}] faxina das identidades falhou: ${motivoDe(e)}`);
      return { rodou: false, protecoes: null };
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

    if (!userId && e.ativo && e.estado_da_ligacao === "a_criar" && cfg.esquema) {
      // No pacote, cada sistema tem o próprio jeito de criar uma conta (o cadastro dele, as tabelas dele), e aqui não se sabe qual.
      return { hubRespondeu: true, resultado: "este sistema não cria conta a pedido do Hub", atencao: ATENCAO_CRIE_A_CONTA };
    }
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
      // tenta mais algumas vezes, com espera crescente, e desiste (src/vigia/hub.ts).
      return { hubRespondeu: true, conflito: true, erro: "a conta está com outra pessoa do Hub neste sistema; nada gravado" };
    }
    if (g.corpo === "gravado") await conferirSenha(userId, sub, e);
    const k = g.corpo === "gravado" ? await aplicarCadastro(userId, sub, e) : {};
    if (k.hubMudo) return { hubRespondeu: false };
    if (k.erro) return { hubRespondeu: true, erro: k.erro };
    return { hubRespondeu: true, resultado: g.corpo, ...(k.cadastro ? { cadastro: k.cadastro } : {}), ...(e.ativo ? {} : await atencaoDaConta(userId)) };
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

  // ------------------------------------------------------------------------------------------------- a volta

  /** Repõe o bloqueio na conta do Auth de quem está retirado, se faltar. Devolve quantas ficaram sem, ou null se não viu. */
  async function conferirBloqueios(): Promise<number | null> {
    try {
      const r = await banco.rpc<{ sem_bloqueio_no_auth?: string[] }>("conferir_bloqueios", {});
      if (!r.ok || !r.corpo) return null;
      const sem = r.corpo.sem_bloqueio_no_auth ?? [];
      if (sem.length > 0) console.error(`[sistema ${cfg.sistema}] retiradas sem o bloqueio na conta do Auth: ${sem.join(", ")}`);
      return sem.length;
    } catch {
      return null;
    }
  }

  /** O Hub responde? Conta a ele a idade do último sinal daqui e ouve a do vigia dele. */
  async function falarComOHub(): Promise<RespostaDoHub> {
    // Fora do "try" de baixo: um tropeço do banco DAQUI não é queda do Hub.
    const minha = await banco.rpc<number | null>("vigia_idade_s", {}).catch(() => null);
    const minhaIdade = minha?.ok && typeof minha.corpo === "number" ? minha.corpo : null;
    if (cortado()) return { tipo: "fora", erro: 0 };
    try {
      const r = await hub.rpc<{ vigia_do_hub_idade_s?: number | null } | null>("sinal_do_vigia", { ...chave, p_idade_s: minhaIdade }, 4000);
      if (r.ok && r.corpo && typeof r.corpo === "object" && "vigia_do_hub_idade_s" in r.corpo) return { tipo: "respondeu", idadeDoVigiaDoHub: r.corpo.vigia_do_hub_idade_s ?? null, minhaIdade };
      const causa = causaDaRecusa(r.status, r.corpo);
      return causa ? { tipo: "recusou", causa } : { tipo: "fora", erro: r.status };
    } catch {
      return { tipo: "fora", erro: 0 };
    }
  }

  /**
   * O Hub voltou de uma queda. Primeiro acerta o estado de todos com ele; só depois desliga a reserva automática.
   * A retirada local não corre risco aqui: quem grava é o banco, que a respeita. Falso = não terminou (o Hub sumiu de novo,
   * o tempo acabou ou a leitura falhou): a reserva continua, e a próxima volta segue de onde esta parou.
   */
  async function encerrarQueda(vez: string, fim: number): Promise<boolean> {
    for (;;) {
      const lote = await banco.rpc<{ user_id: string; hub_sub: string }[]>("queda_proximas", {});
      if (!lote.ok || !Array.isArray(lote.corpo)) return false;
      if (lote.corpo.length === 0) break;
      for (const l of lote.corpo) {
        if (Date.now() > fim) return false;
        const s = await sincronizar(l.hub_sub, "consulta");
        if (!s.hubRespondeu) return false;
        if (s.erro) console.error(`[sistema ${cfg.sistema}] ao voltar do Hub: ${s.erro}`);
        const a = await banco.rpc<boolean>("queda_acertou", { p_vez: vez, p_user: l.user_id });
        if (!a.ok || a.corpo !== true) return false;
      }
    }
    const f = await banco.rpc<boolean>("queda_acabou", { p_vez: vez });
    return f.ok && f.corpo === true;
  }

  /**
   * Pergunta ao Hub por quem não chega à página para que a página pergunte: quem ele retirou (e pode ter devolvido
   * num aviso que se perdeu) e quem o time liberou com um aviso guardado. Quem diz a lista é o banco.
   */
  async function conferirQuemEstaFora(fim: number): Promise<void> {
    const r = await banco.rpc<string[]>("pessoas_a_conferir", {});
    if (!r.ok || !Array.isArray(r.corpo)) return;
    for (const sub of r.corpo) {
      if (Date.now() > fim) return;
      const s = await sincronizar(sub, "consulta");
      if (!s.hubRespondeu) return;
      // Resposta que não renova a conferência e daria sempre o mesmo (mais velha que a daqui, ou a conta está com outra
      // pessoa): dá a vez aos outros. Erro passageiro, não: a próxima volta pergunta de novo.
      if (s.resultado === "antigo" || s.conflito) await banco.rpc("marcar_perguntada", { p_sub: sub });
    }
  }

  /**
   * Uma volta do vigia do sistema. Lança se nem conseguiu falar com o próprio banco. `trabalhou: false` = outra volta
   * estava em curso, e esta não fez nada. Um passo que falha não impede os outros; ele vira um aviso ao time.
   */
  async function vigiar(duracaoMs = 20_000): Promise<{ trabalhou: boolean; terminou?: boolean; hub?: boolean; mandados?: number; faltam?: number }> {
    const vez = crypto.randomUUID();
    const c = await banco.rpc<boolean>("vigia_comecar", { p_vez: vez });
    if (!c.ok) throw new Error(`o banco do sistema ${S} não respondeu ao vigia (${c.status})`);
    if (c.corpo !== true) return { trabalhou: false };
    const fim = Date.now() + duracaoMs;
    const m = new Medidas();
    const falhou: string[] = [];

    // 1. O que não depende do Hub estar no ar.
    const f = await faxina();
    if (!f.rodou) falhou.push("a limpeza das identidades");
    if (f.protecoes === null) falhou.push("as proteções");
    else {
      m.mediu("protecoes");
      if (f.protecoes === "caida") m.ha("protecoes", `Uma proteção do banco do sistema ${S} caiu. A entrada pelo Hub está fechada nele; quem já está dentro continua. Confira quem mexeu no banco.`);
      else if (f.protecoes !== "de_pe") m.ha("protecoes", `As proteções do banco do sistema ${S} foram mexidas e voltaram. A entrada pelo Hub reabre sozinha em uns 6 minutos. Se ninguém do time mexeu, investigue.`);
    }
    const sem = await conferirBloqueios();
    if (sem === null) falhou.push("os bloqueios de quem foi retirado");
    else {
      m.mediu("sem_bloqueio");
      if (sem > 0) m.ha("sem_bloqueio", `No sistema ${S}, ${sem} ${sem === 1 ? "pessoa retirada está" : "pessoas retiradas estão"} sem o bloqueio na conta do Auth. O acesso segue barrado pelo gancho, mas não sobreviveria se ele fosse desligado.`);
    }
    const l = await banco.rpc<number | null>("vigia_limpeza", {}).catch(() => null);
    if (!l?.ok || l.corpo === -1) console.error(`[sistema ${cfg.sistema}] limpeza das sessões antigas não rodou (${l?.status ?? "sem resposta"})`);

    await banco.rpc("paginas_limpar", {}).catch(() => null); // sessões vencidas das páginas, se essa migração existe aqui

    // 2. O Hub.
    const h = await falarComOHub();
    /** Há quantos segundos o Hub responde sem falhar. */
    let respondeHaS = 0;
    try {
      if (h.tipo !== "fora") {
        const no = await banco.rpc<number | null>("hub_respondeu", { p_vez: vez });
        if (!no.ok) falhou.push("a contagem de falhas do Hub");
        if (no.ok && typeof no.corpo === "number") respondeHaS = no.corpo;
        m.mediu("hub_recusa");
        if (h.tipo === "recusou") {
          // Não é queda: a reserva não liga sozinha, e a que uma queda ligou não desliga enquanto ele não atender.
          const r = await banco.rpc<boolean>("reserva_ligada", {}).catch(() => null);
          const ligada = r?.ok === true && r.corpo === true;
          m.ha("hub_recusa", `O Hub está no ar, mas recusa o sistema ${S}: ${h.causa}. Isto não é queda, e a reserva não liga sozinha. ${ligada ? "Ela está ligada, e fica até vencer ou alguém a desligar." : "Quem entra pelo Hub pode parar de ler em até 4 minutos: acerte a causa, ou ligue a reserva à mão enquanto isso."}`);
        }
      }
      if (h.tipo === "respondeu") {
        // Quem saiu do grupo e o Hub ainda não sabe. Num banco sem essa migração a função não existe, e não há o que dizer.
        const saidas = await banco.rpc<string[]>("saidas_por_dizer", {}).catch(() => null);
        for (const sub of saidas?.ok && Array.isArray(saidas.corpo) ? saidas.corpo : []) if (Date.now() > fim || (await contarSaida(sub)) === "mudo") break;
        const idade = h.idadeDoVigiaDoHub;
        // Quem acaba de acordar de uma parada não julga o outro: ele pode estar acordando também. Na próxima volta, sim.
        const euParei = h.minhaIdade === null || h.minhaIdade > SEM_SINAL_S;
        // O mesmo vale para o Hub que acabou de voltar: o último sinal do vigia dele é de antes da queda.
        const euJulgo = !euParei && respondeHaS > SEM_SINAL_S;
        if (euJulgo) m.mediu("vigia_hub");
        if (euJulgo && (idade === null || idade > SEM_SINAL_S)) m.ha("vigia_hub", `O vigia do Hub ${idade === null ? "nunca deu sinal" : `está há ${minutos(idade)} sem dar sinal`} ao sistema ${S}. Acesso novo e senha nova que não chegaram de primeira ficam parados até ele voltar.`);
        const q = await banco.rpc<boolean>("queda_aberta", {});
        if (q.ok && (q.corpo !== true || (await encerrarQueda(vez, fim)))) {
          m.mediu("hub_fora", "sem_reserva");
          await conferirQuemEstaFora(fim);
        }
      } else if (h.tipo === "fora") {
        const q = await banco.rpc<{ fora: boolean; reserva_ligada: boolean } | null>("queda_falhou", { p_vez: vez });
        if (!q.ok) falhou.push("a contagem de falhas do Hub");
        if (q.ok && q.corpo?.fora) {
          m.ha("hub_fora", `O Hub não responde ao sistema ${S}${h.erro >= 400 ? ` (no lugar da resposta veio um erro ${h.erro})` : ""}. ${q.corpo.reserva_ligada ? "A reserva está ligada: quem já entra pelo Hub usa a senha dele direto no sistema." : "A reserva NÃO está ligada."} Retirada de acesso, agora, só no próprio sistema.`);
          m.mediu("sem_reserva");
          if (!q.corpo.reserva_ligada) m.ha("sem_reserva", `O Hub continua fora e a reserva do sistema ${S} não está ligada (venceu, ou alguém a desligou): quem entra pelo Hub está sem acesso. Só o time liga de novo.`);
        }
      }
    } catch (e) {
      falhou.push("a conversa com o Hub");
      console.error(`[sistema ${cfg.sistema}] a parte do Hub parou: ${motivoDe(e)}`);
    }

    // 3. O que só se vê neste banco.
    const md = await banco.rpc<{ grupo: string; quantos: number }[]>("vigia_medir", {}).catch(() => null);
    if (!md?.ok || !Array.isArray(md.corpo)) falhou.push("as senhas");
    else {
      m.mediu("hub_atras");
      for (const x of md.corpo) if (x.grupo === "hub_atras") m.ha("hub_atras", `O sistema ${S} tem, de ${x.quantos} ${x.quantos === 1 ? "pessoa" : "pessoas"}, uma senha mais nova que a do Hub. O Hub foi restaurado de uma cópia? ${x.quantos === 1 ? "Peça a ela" : "Peça a elas"} para trocar a senha no Hub.`);
    }

    m.mediu("conferencia");
    if (falhou.length > 0) m.ha("conferencia", `O vigia do sistema ${S} roda, mas não conseguiu conferir: ${falhou.join(", ")}. Veja o registro dele.`);

    const minha = await banco.rpc<boolean>("vigia_continua", { p_vez: vez });
    if (minha.corpo !== true) return { trabalhou: true, terminou: false, hub: h.tipo === "respondeu" };
    const aviso = await relatar(banco, cfg.aviso ?? null, `vigia do sistema ${S}`, m);
    const t = await banco.rpc<boolean>("vigia_terminar", { p_vez: vez });
    return { trabalhou: true, terminou: t.ok && t.corpo === true, hub: h.tipo === "respondeu", ...aviso };
  }

  return { estadoNoHub, dizerSenha, conferirSenha, dizerSaida, aplicarCadastro, situacaoDe, faxina, sincronizar, vigiar };
}
