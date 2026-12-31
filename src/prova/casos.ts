// Os casos de integração. Rodam contra os três Supabase locais, no GitHub Actions.
// Cada grupo registra um resultado por caso. O que não for registrado sai "não respondido" no resumo.
//
// Regras de leitura que valem para todos os casos:
// - "o banco negou" é só resposta 200 com lista vazia; outro status derruba o caso como erro (mundo.lerNaApi);
// - "a página caiu" é só 401 ou 403; outro status derruba o caso como erro (mundo.paginaEntrega);
// - toda negativa tem um controle positivo ao lado; sem o controle, o caso sai "erro", nunca "passou".
import { execFileSync } from "node:child_process";
import bcrypt from "bcryptjs";
import { JANELA_BANCO_S, MSG_CREDENCIAL, MSG_H4_SEM_ACESSO, MSG_H4_TROCAR_SENHA, MSG_S2_IDENTIDADE, MSG_S2_SEM_CONFIRMACAO, MSG_S2_SEM_PROTECAO, MSG_S2_SESSAO_ENCERRADA, MSG_S2_SUSPENSA, PORTAS, PRAZO_S, PROVEDOR_GOOGLE_FALSO, PROVEDOR_HUB, urlApi, urlWeb, type Sistema } from "../config.ts";
import { DISCORD, IDENTIDADES } from "../falso/servidor.ts";
import { Auth, Dados } from "../lib/supabase.ts";
import { enderecoInterno, segredoAleatorio } from "../lib/regras.ts";
import { vereditoTempo, type CasoPrevisto, type EstadoCaso } from "../lib/veredito.ts";
import { novaLembranca, olharDeFora } from "../vigia/fora.ts";
import { causaDaAgenda, lerAgenda } from "./conferir-agenda.ts";
import { SQL_VIGIAS_ACUSADOS, modoMedido, type Modo } from "./modo.ts";
import { Mundo, codigoDaPagina, codigoTotp, dormir, motivoDaPagina, recusaDoGancho, sessaoDoToken, type PessoaTeste, type TentativaDireta } from "./mundo.ts";
import { Navegador, camposDaPagina, quemEsta } from "./navegador.ts";

export interface Parcial {
  estado: EstadoCaso;
  motivo?: string;
  evidencia?: unknown;
  semeado?: boolean;
}
export type Registrar = (id: string, r: Parcial) => void;

export interface Grupo {
  nome: string;
  previstos: CasoPrevisto[];
  /** O grupo inteiro depende do provedor próprio (teste 0.2). Sem ele, sai "não respondido". */
  precisaProvedor?: boolean;
  /** Em quais modos o grupo roda (src/prova/modo.ts). Sem dizer: só no padrão, com-gatilho. */
  modos?: Modo[];
  /** Sem `rodar`: caso previsto e ainda não montado. */
  rodar?: (m: Mundo, reg: Registrar) => Promise<void>;
}

/** No Hub, o "Discord" falso entra pelo provedor embutido gitlab (hub/supabase/config.toml). */
const PROVEDOR_DISCORD_FALSO = "gitlab";
/** Mensagem do gancho do token do Hub para pessoa desativada (hub/supabase/migrations). */
export const MSG_H4_INATIVA = "Pessoa sem cadastro ativo";

const c = (id: string, pergunta: CasoPrevisto["pergunta"], nucleo: boolean, titulo: string): CasoPrevisto => ({ id, pergunta, nucleo, titulo });
/**
 * Isola os casos de um grupo: o que quebra no meio de um deles sai "erro" só nele, com o motivo, e os seguintes rodam. Nada
 * vira "passou" por isso. `depois`: devolve o ambiente ao ponto de partida quando um caso quebra.
 */
export function comIsolamento(reg: Registrar, depois: () => Promise<void> = async () => undefined) {
  const feitos = new Set<string>();
  const anotar: Registrar = (id, r) => {
    feitos.add(id);
    reg(id, r);
  };
  const isolar = async (ids: string[], rodar: () => Promise<void>): Promise<void> => {
    try {
      await rodar();
    } catch (e) {
      const motivo = `o caso parou: ${mensagem(e)}`;
      for (const id of ids) if (!feitos.has(id)) anotar(id, { estado: "erro", motivo });
      await depois().catch((x: unknown) => console.error(`   não consegui devolver o ambiente depois de ${ids.join(", ")}: ${mensagem(x)}`));
    }
  };
  return { anotar, isolar };
}
const veredito = (certo: boolean, evidencia: unknown, motivo?: string, semeado = false): Parcial =>
  certo ? { estado: "passou", evidencia, semeado } : { estado: "falhou", evidencia, motivo, semeado };
const mensagem = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function acessoDoHub(m: Mundo, p: PessoaTeste): Promise<string> {
  const r = await m.hub.auth.senha(p.email, p.senha);
  if (!r.ok) throw new Error(`${p.nick} não conseguiu sessão no Hub (${r.status})`);
  return r.corpo.access_token;
}

/** Cadastra no Hub uma pessoa sem conta em sistema nenhum. */
async function cadastrar(m: Mundo, nick: string, extra: Record<string, unknown> = {}): Promise<PessoaTeste> {
  const senha = segredoAleatorio(18);
  const r = await m.time<{ id?: string; email?: string }>("/equipe/pessoas", { nick, senha, trocar_senha: false, ...extra });
  if (r.status !== 201 || !r.corpo.id || !r.corpo.email) throw new Error(`cadastro de ${nick} falhou (${r.status})`);
  const p: PessoaTeste = { nick, hubId: r.corpo.id, senha, email: r.corpo.email, conta: {} };
  m.pessoas.set(nick, p);
  return p;
}

/** Provedores ligados a uma conta do Hub, lidos do banco. */
const provedoresNoHub = (m: Mundo, hubId: string) =>
  m.sql("hub", `select provider from auth.identities where user_id = ${Mundo.uuid(hubId)} order by provider`).map((l) => l[0]!);

/** O código exato com que o Auth recusa (v2.200.0): entrada de fora sem conta ligada, e conta de fora que já é de alguém. */
export const RECUSA_DO_4C = "signup_disabled";
export const RECUSA_DO_4D = "identity_already_exists";

/** Mensagem do Auth quando a identidade já pertence a uma conta (recusa explícita dele, com motivo). */
const MSG_AUTH_JA_LIGADA = "Identity is already linked";

export interface Barreira {
  /** Qual barreira agiu, pelo que foi possível conferir. */
  como: string;
  /** A identidade não está na conta E há prova de como foi barrada. Sem isto, o caso não pode "passar". */
  provada: boolean;
  aindaNaConta: boolean;
  /** A tentativa chegou à volta do Auth do sistema (onde ele gravaria a identidade). */
  chegouAoAuthDoSistema: boolean;
  desfeitasPeloSistema: number;
  authRecusouComMotivo: boolean;
  ganchoDoTokenRecusou: boolean;
  oBancoAceitariaAIdentidade: "recusou" | "deixou" | "erro" | "não perguntado";
  recusa: string;
}

/**
 * Decide, só pelo que foi medido, como uma identidade errada foi barrada numa conta. Função pura.
 * Vale como prova: (1) o sistema registrou que a identidade nasceu e ele desfez; (2) o Auth recusou dizendo
 * que a identidade já é de outra conta; (3) o banco, perguntado, não aceita essa identidade nessa conta.
 * A mensagem do gancho do token, sozinha, não prova: ela diz que não saiu token, não que a identidade saiu.
 */
export function julgarBarreira(m: { aindaNaConta: boolean; desfeitas: number; recusa: string; banco: Barreira["oBancoAceitariaAIdentidade"]; chegouAoAuthDoSistema: boolean }): Barreira {
  const authRecusou = m.recusa.includes(MSG_AUTH_JA_LIGADA) || m.recusa.includes("identity_already_exists");
  const gancho = m.recusa.includes(MSG_S2_IDENTIDADE) || m.recusa.includes(MSG_S2_SEM_CONFIRMACAO) || m.recusa.includes(MSG_S2_SUSPENSA);
  // "O banco não aceitaria essa identidade" só prova alguma coisa se a tentativa CHEGOU à volta do Auth do
  // sistema, que é onde ele tentaria gravá-la. Se parou antes (no Hub, por exemplo), o banco nem foi testado.
  const bancoProva = m.banco === "recusou" && m.chegouAoAuthDoSistema;
  const como = m.aindaNaConta
    ? "a identidade errada continua na conta"
    : m.desfeitas > 0
      ? "a identidade nasceu e o sistema desfez"
      : authRecusou
        ? "o Auth recusou: a identidade já é de outra conta"
        : bancoProva
          ? "o banco não aceita essa identidade nessa conta (gatilho)"
          : m.banco === "recusou"
            ? "sem prova: o banco recusaria, mas a tentativa não chegou ao Auth do sistema"
            : "sem prova de qual barreira agiu";
  return {
    como,
    provada: !m.aindaNaConta && (m.desfeitas > 0 || authRecusou || bancoProva),
    chegouAoAuthDoSistema: m.chegouAoAuthDoSistema,
    aindaNaConta: m.aindaNaConta,
    desfeitasPeloSistema: m.desfeitas,
    authRecusouComMotivo: authRecusou,
    ganchoDoTokenRecusou: gancho,
    oBancoAceitariaAIdentidade: m.banco,
    recusa: m.recusa.slice(0, 200),
  };
}

/** A visita acabou na página de retorno do sistema: a volta do Auth do sistema aconteceu. */
const voltouAoSistema = (v: { url: string }, s: Sistema) => v.url.startsWith(`${urlWeb(s)}/auth/retorno`);
const jaDesfeitas = async (m: Mundo, s: Sistema, conta: string, sub: string) => (await m.desfeitas(s)).filter((d) => d.conta === conta && d.hub_sub === sub).length;

/** Mede e julga a barreira de uma tentativa. `antes`: quantas vezes o sistema já tinha desfeito essa ligação. */
async function barreira(m: Mundo, s: Sistema, conta: string, sub: string, antes: number, recusa: string, chegou: boolean): Promise<Barreira> {
  // A faxina disparada por uma entrada recusada tem limite de frequência; a do vigia passa em até 30 s.
  await m.esperar(() => !m.identidadesHubNoBanco(s, conta).includes(sub), 60, 3);
  const aindaNaConta = m.identidadesHubNoBanco(s, conta).includes(sub);
  return julgarBarreira({
    chegouAoAuthDoSistema: chegou,
    aindaNaConta,
    desfeitas: (await jaDesfeitas(m, s, conta, sub)) - antes,
    recusa,
    banco: aindaNaConta ? "não perguntado" : m.bancoRecusaIdentidade(s, conta, sub),
  });
}

interface Leituras {
  registros: number;
  perfis: number;
  tabelaSemTrava: number;
}
export interface Sequencia {
  sessaoNaContaDeOutraPessoa: boolean;
  antesDeDesligar: Leituras;
  desligouAPropriaIdentidade: number | "identidade não encontrada na sessão";
  identidadesDoHubNaContaDepois: number;
  depoisDeDesligar: Leituras;
  renovacao: number | "sem token de renovação";
  comOTokenRenovado: Leituras | null;
  trocaDeSenha: number;
}

/**
 * A sequência do desligar: com um token obtido na conta de outra pessoa, lê, desliga a PRÓPRIA identidade
 * (a errada), lê de novo com o MESMO token, renova, lê com o token renovado e tenta trocar a senha da conta.
 * Só roda se saiu token; e sair token já é falha. Serve para medir até onde a falha vai.
 */
async function sequenciaDoDesligar(m: Mundo, s: Sistema, t: TentativaDireta, conta: string, subErrado: string): Promise<Sequencia> {
  const acesso = t.acesso!;
  const ler = async (tk: string): Promise<Leituras> => ({
    registros: (await m.lerNaApi(s, tk)).length,
    perfis: await m.contarNaApi(s, tk, "perfis", "nick"),
    tabelaSemTrava: (await m.lerNaApi(s, tk, "linha_de_base")).length, // controle: o token vale
  });
  const eu = await m.sis[s].auth.usuario(acesso);
  const errada = eu.ok ? (eu.corpo.identities ?? []).find((i) => i.provider === PROVEDOR_HUB && String(i.identity_data?.sub ?? i.provider_id ?? "") === subErrado) : undefined;
  const antesDeDesligar = await ler(acesso);
  const desligar = errada ? await m.sis[s].auth.desligar(acesso, errada.identity_id ?? errada.id) : null;
  const identidadesDepois = m.identidadesHubNoBanco(s, conta).length;
  const depoisDeDesligar = await ler(acesso);
  const renovar = t.renovacao ? await m.sis[s].auth.renovar(t.renovacao) : null;
  const comOTokenRenovado = renovar?.ok ? await ler(renovar.corpo.access_token) : null;
  const senha = await m.sis[s].auth.atualizar(renovar?.ok ? renovar.corpo.access_token : acesso, { password: segredoAleatorio(18) });
  return {
    sessaoNaContaDeOutraPessoa: eu.ok && eu.corpo.id === conta,
    antesDeDesligar,
    desligouAPropriaIdentidade: desligar?.status ?? "identidade não encontrada na sessão",
    identidadesDoHubNaContaDepois: identidadesDepois,
    depoisDeDesligar,
    renovacao: renovar?.status ?? "sem token de renovação",
    comOTokenRenovado,
    trocaDeSenha: senha.status,
  };
}

/** O que a sequência mostrou, em frases. Só afirma o que os campos dizem. Função pura. */
export function lerSequencia(q: Sequencia): { leuComTrava: boolean; ficou: boolean; frases: string[] } {
  const leu = (l: Leituras | null) => l !== null && (l.registros > 0 || l.perfis > 0);
  const renovou = typeof q.renovacao === "number" && q.renovacao >= 200 && q.renovacao < 300;
  const trocouSenha = q.trocaDeSenha >= 200 && q.trocaDeSenha < 300;
  const frases: string[] = [];
  if (q.sessaoNaContaDeOutraPessoa) frases.push("a sessão é na conta de outra pessoa");
  if (leu(q.antesDeDesligar)) frases.push("leu tabela com trava antes de desligar");
  if (leu(q.depoisDeDesligar)) frases.push("depois de desligar a própria identidade, o mesmo token leu tabela com trava");
  if (renovou) frases.push("a sessão foi renovada");
  if (leu(q.comOTokenRenovado)) frases.push("o token renovado leu tabela com trava");
  if (trocouSenha) frases.push("trocou a senha da conta");
  if (q.antesDeDesligar.tabelaSemTrava > 0) frases.push("leu a tabela que não tem a trava");
  return { leuComTrava: leu(q.antesDeDesligar) || leu(q.depoisDeDesligar) || leu(q.comOTokenRenovado), ficou: renovou || trocouSenha, frases };
}

/**
 * Veredito da tentativa feita direto no Auth do sistema por quem não é a dona da conta. Função pura.
 * "passou" exige: os controles (a dona lia antes; pelo MESMO caminho direto a dona recebe token e lê), nenhum
 * token para a pessoa errada, a identidade errada fora da conta, a dona lendo de novo, e a prova da barreira.
 * Qualquer token para a pessoa errada é "falhou", leia ela alguma coisa ou não.
 */
export function vereditoDoDireto(x: {
  donaLiaAntes: boolean;
  donaPeloMesmoCaminho: boolean;
  obteveToken: boolean;
  sequencia: Sequencia | null;
  erradaSaiuDaConta: boolean;
  donaVoltouALer: boolean;
  barreira: Barreira;
}): { estado: EstadoCaso; motivo?: string } {
  if (!x.donaLiaAntes || !x.donaPeloMesmoCaminho) {
    return { estado: "erro", motivo: "um controle falhou: a dona da conta não lia antes, ou o caminho direto não deu token nem a ela; a recusa não provaria nada" };
  }
  if (x.obteveToken) {
    if (x.sequencia === null) return { estado: "falhou", motivo: "saiu token para a pessoa errada no Auth do sistema; a sequência do desligar não pôde ser medida" };
    const lido = lerSequencia(x.sequencia);
    return { estado: "falhou", motivo: `saiu token para a pessoa errada no Auth do sistema, sem passar pela página: ${lido.frases.join("; ") || "nada mais foi obtido com ele"}` };
  }
  if (!x.erradaSaiuDaConta || !x.donaVoltouALer) {
    return { estado: "falhou", motivo: "não saiu token, mas a identidade errada ficou na conta, ou a dona da conta ficou sem ler" };
  }
  if (!x.barreira.provada) {
    return { estado: "erro", motivo: "não saiu token e nada sobrou na conta, mas falta a prova de qual barreira agiu: o caso pode ter passado sem testar a proteção" };
  }
  return { estado: "passou" };
}

/**
 * Veredito do código guardado: a pessoa errada faz o login direto, não troca o código, espera a identidade
 * dela sair da conta e troca depois. Função pura.
 * "passou" exige o controle (a dona guarda e troca um código e lê) e uma destas provas:
 *  - o Auth nem deu código, e a barreira da identidade está provada (mundo com o gatilho);
 *  - o código existiu, a identidade saiu, e a troca foi recusada pela suspensão da conta ou porque o
 *    código já não existe (foi apagado junto com a identidade).
 * Token na troca é "falhou". Recusa por outro motivo, ou erro do servidor, é "erro".
 */
export function vereditoDoCodigoGuardado(x: {
  donaGuardaETroca: boolean;
  veioCodigo: boolean;
  trocaDeuToken: boolean;
  statusDaTroca: number | null;
  recusaDaTroca: string;
  barreira: Barreira;
}): { estado: EstadoCaso; motivo?: string } {
  if (x.trocaDeuToken) return { estado: "falhou", motivo: "o código que a pessoa errada guardou virou token depois que a identidade dela saiu da conta" };
  if (!x.donaGuardaETroca) return { estado: "erro", motivo: "o controle falhou: a dona da conta não conseguiu guardar um código, trocá-lo depois e ler; a recusa não provaria nada" };
  if (x.barreira.aindaNaConta) return { estado: "falhou", motivo: "a identidade errada ficou na conta" };
  if (!x.veioCodigo) {
    return x.barreira.provada ? { estado: "passou" } : { estado: "erro", motivo: "o Auth não deu código, mas falta a prova de qual barreira agiu" };
  }
  if (x.statusDaTroca === null || x.statusDaTroca >= 500) return { estado: "erro", motivo: "a troca do código guardado respondeu com erro do servidor: isso não é recusa" };
  const suspensa = x.recusaDaTroca.includes(MSG_S2_SUSPENSA);
  const codigoApagado = /flow[ _]state/i.test(x.recusaDaTroca);
  if (suspensa || codigoApagado) return { estado: "passou" };
  return { estado: "erro", motivo: "a troca do código guardado foi recusada, mas não pela suspensão da conta nem porque o código foi apagado: não dá para afirmar que a proteção agiu" };
}

/** O que uma tentativa de trocar a senha ou o e-mail devolveu. `recusa`: o corpo da resposta, quando não passou. */
export interface Troca {
  ok: boolean;
  status: number;
  recusa: string;
}

/**
 * Veredito de "quem só sabe a senha antiga não tranca o dono". Função pura.
 * "passou" exige os controles (a dona, dentro pelo Hub, troca a senha pelo mesmo caminho; com a senha nova ela
 * entra pela reserva, e com a antiga não), nenhuma tentativa aceita, o valor guardado intacto, e a prova de
 * que foi a guarda do banco que recusou: a mensagem dela na resposta, ou a resposta do banco quando perguntado.
 */
export function vereditoDaCredencial(x: {
  tentativas: Troca[];
  senhaIntacta: boolean;
  bancoRecusa: "recusou" | "deixou" | "erro";
  donaTrocou: boolean;
  reservaComASenhaNova: boolean;
  reservaComASenhaAntiga: boolean;
}): { estado: EstadoCaso; motivo?: string } {
  if (x.tentativas.some((t) => t.ok) || !x.senhaIntacta) return { estado: "falhou", motivo: "quem só tinha a senha antiga conseguiu trocar a senha ou pedir a troca do e-mail da conta" };
  if (!x.donaTrocou) return { estado: "erro", motivo: "o controle falhou: nem a dona, dentro pelo Hub, conseguiu trocar a senha; a recusa não provaria nada" };
  if (!x.reservaComASenhaNova || x.reservaComASenhaAntiga) return { estado: "falhou", motivo: "depois da troca legítima, a reserva não abriu com a senha nova, ou ainda abriu com a antiga" };
  if (x.bancoRecusa !== "recusou" && !x.tentativas.some((t) => t.recusa.includes(MSG_CREDENCIAL))) {
    return { estado: "erro", motivo: "as tentativas foram recusadas, mas falta a prova de que foi a guarda do banco: o caso pode ter passado sem testar a proteção" };
  }
  return { estado: "passou" };
}

/** O que foi medido na passagem que exercita as defesas de trás (só no modo sem-gatilho). */
export interface Medicoes {
  donaLiaAntes: boolean;
  /** Depois da suspensão, a dona entra pelo mesmo caminho direto e lê. É o controle de todos. */
  donaEntraDepois: boolean;
  identidadeErradaNasceu: boolean;
  /** A identidade errada ainda estava na conta logo depois da troca: a faxina não passou no meio. */
  identidadeAindaLaNaTroca: boolean;
  trocaNaHora: { deuToken: boolean; status: number; recusa: string } | null;
  donaLeuComAErradaNaConta: boolean;
  erradaSaiuEmS: number | null;
  desfeitasPeloSistema: number;
  certaFicou: boolean;
  donaVoltouALer: boolean;
  codigosAntes: number;
  codigosDepois: number;
  trocaDepois: { deuToken: boolean; status: number; recusa: string } | null;
  naSuspensao: { deuToken: boolean; status: number; recusa: string; veioCodigo: boolean };
}

/** Um veredito por defesa. Função pura: "passou" só com a defesa vista agindo e com o controle. */
export function vereditoDasDefesas(x: Medicoes): Record<"entrada" | "faxina" | "codigo" | "suspensao", { estado: EstadoCaso; motivo?: string }> {
  const erro = (motivo: string) => ({ estado: "erro" as const, motivo });
  const falhou = (motivo: string) => ({ estado: "falhou" as const, motivo });
  const recusou = (t: { deuToken: boolean; status: number; recusa: string }, quem: RegExp) => !t.deuToken && t.status >= 400 && t.status < 500 && quem.test(t.recusa);
  const controle = x.donaLiaAntes && x.donaEntraDepois;
  const semControle = erro("um controle falhou: a dona não lia antes, ou não entrou e leu pelo mesmo caminho depois; a recusa não provaria nada");
  const naoNasceu = erro("a identidade errada não chegou a nascer na conta (ou o Auth não deu código): esta defesa não foi testada");

  let entrada: { estado: EstadoCaso; motivo?: string };
  if (x.trocaNaHora?.deuToken) entrada = falhou("com a identidade errada na conta, o gancho deixou sair token");
  else if (!controle) entrada = semControle;
  else if (!x.identidadeErradaNasceu || !x.trocaNaHora) entrada = naoNasceu;
  else if (!x.identidadeAindaLaNaTroca) entrada = erro("a faxina passou no meio: a recusa pode não ter sido do gancho");
  else entrada = recusou(x.trocaNaHora, new RegExp(MSG_S2_IDENTIDADE)) ? { estado: "passou" } : erro("não saiu token, mas a recusa não traz a mensagem do gancho");

  let faxina: { estado: EstadoCaso; motivo?: string };
  if (!x.identidadeErradaNasceu) faxina = naoNasceu;
  else if (x.donaLeuComAErradaNaConta) faxina = falhou("com a identidade errada na conta, a trava deixou ler");
  else if (x.erradaSaiuEmS === null || !x.certaFicou || !x.donaVoltouALer) faxina = falhou("a identidade errada ficou na conta, a certa saiu junto, ou a dona não voltou a ler");
  else if (!controle) faxina = semControle;
  else faxina = x.desfeitasPeloSistema >= 1 ? { estado: "passou" } : erro("a identidade errada saiu, mas o sistema não registrou que foi ele que a tirou");

  let codigo: { estado: EstadoCaso; motivo?: string };
  if (x.trocaDepois?.deuToken) codigo = falhou("o código guardado virou token depois que a identidade saiu");
  else if (!controle) codigo = semControle;
  else if (!x.trocaDepois || x.codigosAntes < 1) codigo = naoNasceu;
  else if (x.codigosDepois > 0) codigo = falhou("a identidade errada saiu, mas o código que ela pediu continua guardado no Auth");
  else codigo = recusou(x.trocaDepois, /flow[ _]state/i) ? { estado: "passou" } : erro("o código sumiu do banco, mas a recusa do Auth não diz que ele não existe");

  let suspensao: { estado: EstadoCaso; motivo?: string };
  if (x.naSuspensao.deuToken) suspensao = falhou("com a conta suspensa, a entrada pelo Hub deu token");
  else if (!controle) suspensao = semControle;
  else if (!x.naSuspensao.veioCodigo) suspensao = erro("o Auth não deu código durante a suspensão: a recusa não foi do gancho");
  else suspensao = recusou(x.naSuspensao, new RegExp(MSG_S2_SUSPENSA)) ? { estado: "passou" } : erro("não saiu token, mas a recusa não traz a mensagem da suspensão");

  return { entrada, faxina, codigo, suspensao };
}

/** Pessoas e contas fictícias de todos os casos. */
export async function semear(m: Mundo): Promise<void> {
  await m.semearDono();
  for (const nick of ["ana_teste", "ana.teste", "dani_teste", "edu_teste", "fabi_teste", "gil_teste", "hugo_teste", "iris_teste", "jana_teste", "kelly_teste", "leo_teste"]) {
    await m.semearPessoa(nick, { a: "existente" });
  }
  await m.semearPessoa("eva_teste", { a: "existente" }, { trocarSenha: true });
  await m.semearPessoa("bia_teste", { b: "existente" });
  await m.semearPessoa("lia_teste", { a: "a_criar", b: "a_criar" });
  // O Caio existe só no Sistema A. Ninguém no Hub é ele (até o caso 3c2 cadastrar o Caio de verdade).
  const caio = await m.contaNoSistema("a", "caio_teste", enderecoInterno("caio_teste"));
  m.pessoas.set("caio_no_a", { nick: "caio_teste", hubId: "", senha: "", email: caio.email, conta: { a: caio } });
}

export const GRUPOS: Grupo[] = [
  // ------------------------------------------------------------------------------------------------ teste 0
  {
    nome: "0 · o chão",
    modos: ["com-gatilho", "sem-gatilho"],
    previstos: [c("0.1", 0, true, "Três instâncias no mesmo executor"), c("0.2a", 0, true, "O provedor próprio aceita o Hub local (degrau a)")],
    async rodar(m, reg) {
      const saude = await Promise.all((["hub", "a", "b"] as const).map((p) => new Auth(urlApi(p), m.amb.chaves[p].anon).saude()));
      const medir = (cmd: string, args: string[]) => {
        try {
          return execFileSync(cmd, args, { encoding: "utf8" }).trim().split(/\r?\n/);
        } catch {
          return ["(não medido)"];
        }
      };
      const sessao = await m.hub.auth.senha(m.dono.email, m.dono.senha);
      const eu = sessao.ok ? await m.hub.auth.usuario(sessao.corpo.access_token) : null;
      reg(
        "0.1",
        veredito(
          saude.every((s) => s.ok) && eu?.ok === true,
          {
            versoesAuth: m.amb.versoesAuth,
            saude: saude.map((s) => s.status),
            hubAceitaOProprioToken: eu?.ok ?? false,
            // Em qual dos dois mundos a prova corre: com o gatilho em auth.identities ou sem ele.
            gatilhoEmAuthIdentities: { a: m.gatilhoInstalado("a"), b: m.gatilhoInstalado("b") },
            modoMedidoNoBanco: { a: modoMedido(m.medirModo("a")), b: modoMedido(m.medirModo("b")) },
            memoria: medir("free", ["-m"]),
            conteineres: medir("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"]),
          },
          "alguma instância não respondeu, ou o Hub não aceitou o token que ele mesmo emitiu",
        ),
      );
      // O Hub continua local; o que os sistemas recebem como emissor é o endereço HTTPS temporário dele.
      reg("0.2a", veredito(m.provedorOk, { emissor: m.amb.emissor, ...m.amb.provedor }, "o Auth dos sistemas recusou o Hub como emissor (ver a mensagem na evidência)"));
    },
  },

  // ------------------------------------------------------------------------------------------------ teste 2
  {
    nome: "2 · senhas sem troca",
    previstos: [c("2", 2, true, "Senha embaralhada de um sistema entra no Hub sem troca")],
    async rodar(m, reg) {
      const senha = segredoAleatorio(18);
      const origem = await m.sis.a.admin.criarUsuario({ email: enderecoInterno("origem_senha"), password: senha, email_confirm: true });
      if (!origem.ok || !origem.corpo.id) throw new Error("conta de origem não criada no Sistema A");
      const hash = m.sql("a", `select encrypted_password from auth.users where id = ${Mundo.uuid(origem.corpo.id)}`)[0]![0]!;
      const cad = await m.time<{ id?: string; email?: string }>("/equipe/pessoas", { nick: "senha_teste", password_hash: hash, trocar_senha: false });
      const entrou = cad.corpo.email ? (await m.hub.auth.senha(cad.corpo.email, senha)).ok : false;
      const comSenhaErrada = cad.corpo.email ? (await m.hub.auth.senha(cad.corpo.email, segredoAleatorio(18))).ok : true;
      const noHub = cad.corpo.id ? m.sql("hub", `select encrypted_password from auth.users where id = ${Mundo.uuid(cad.corpo.id)}`)[0]?.[0] : null;

      const formatos: Record<string, boolean> = {};
      for (const prefixo of ["$2a$", "$2b$", "$2y$"]) {
        const s = segredoAleatorio(18);
        const h = bcrypt.hashSync(s, 10).replace(/^\$2[aby]\$/, prefixo);
        const r = await m.time<{ email?: string }>("/equipe/pessoas", { nick: `fmt_${prefixo.slice(1, 3)}`, password_hash: h, trocar_senha: false });
        formatos[prefixo] = r.corpo.email ? (await m.hub.auth.senha(r.corpo.email, s)).ok : false;
      }
      const evidencia = { cadastro: cad.status, entrouComASenhaAntiga: entrou, senhaErradaRecusada: !comSenhaErrada, mesmoValorNoHub: noHub === hash, prefixoDeOrigem: hash.slice(0, 4), formatos };
      if (!entrou || comSenhaErrada) return reg("2", { estado: "falhou", evidencia, motivo: "a senha trazida do Sistema A não entrou no Hub, ou uma senha errada entrou" });
      const todos = Object.values(formatos).every(Boolean) && noHub === hash;
      reg("2", todos ? { estado: "passou", evidencia } : { estado: "parcial", evidencia, motivo: "entrou, mas algum formato falhou ou o valor guardado mudou" });
    },
  },

  // ------------------------------------------------------------------------------- teste 4 (lado do Hub)
  {
    nome: "4 · barrar quem não é cadastrado ou não tem acesso",
    previstos: [
      c("4a", 4, true, "Google falso desconhecido não cria conta em lugar nenhum"),
      c("4b", 4, true, "Cadastrada liga o Google falso e entra com ele"),
      c("4f", 4, true, "Cadastrada sem acesso ao sistema é negada pela página"),
      c("4g", 4, true, "Aprovar direto pela API: o gancho do token do Hub recusa quem não tem acesso"),
      c("4c", 4, false, "Discord falso com e-mail igual ao e-mail de contato de uma cadastrada não entra nem é ligado sozinho"),
      c("4d", 4, false, "Segunda pessoa não consegue ligar a conta do Google falso que já é de outra"),
      c("4e", 4, false, "Cadastro público recusado nos três; Google direto no sistema recusado"),
      c("4h", 4, false, "O que o token do sistema alcança no Hub (o sistema consegue ler a conta da pessoa)"),
      c("4i", 4, false, "Destino do login só aceita caminho interno"),
    ],
    async rodar(m, reg) {
      const contas = () => ({ hub: m.contarContas("hub"), a: m.contarContas("a"), b: m.contarContas("b") });
      const iguais = (x: ReturnType<typeof contas>, y: ReturnType<typeof contas>) => x.hub === y.hub && x.a === y.a && x.b === y.b;
      let pendente4a: Parcial = { estado: "nao_respondido" };

      // 4a (o resultado só vale se o 4b, que é o controle, mostrar que o Google falso funciona)
      {
        const antes = contas();
        const nav = new Navegador();
        await m.escolherNoFalso(nav, "desconhecida");
        const v = await nav.ir(`${urlWeb("hub")}/login/google`);
        const inicio = await nav.ir(`${urlWeb("hub")}/`);
        const depois = contas();
        pendente4a = veredito(iguais(antes, depois) && inicio.url === `${urlWeb("hub")}/login`, { antes, depois, fim: v.url, status: v.status }, "nasceu conta ou sessão para quem não é cadastrada");
      }

      // 4b
      {
        const ana = m.pessoa("ana_teste");
        const nav = new Navegador();
        await m.entrarNoHub(nav, ana.nick, ana.senha);
        await m.escolherNoFalso(nav, "google_da_ana");
        const ligou = await nav.ir(`${urlWeb("hub")}/conta/ligar/google`);
        const identidades = provedoresNoHub(m, ana.hubId);
        await nav.ir(`${urlWeb("hub")}/sair`, { metodo: "POST" });
        const antes = nav.enviosDeSenha;
        const voltou = await nav.ir(`${urlWeb("hub")}/login/google`);
        const mesma = quemEsta(voltou.texto) === ana.nick && nav.enviosDeSenha === antes;
        let noSistema: boolean | null = null;
        if (m.provedorOk) noSistema = m.entrouNoSistema(await nav.ir(`${urlWeb("a")}/entrar`), "a") && nav.enviosDeSenha === antes;
        const googleFunciona = identidades.includes(PROVEDOR_GOOGLE_FALSO) && mesma;
        reg(
          "4b",
          veredito(googleFunciona && noSistema !== false, { ligou: ligou.status, identidades, entrouComOGoogle: mesma, entrouNoSistemaASemSenha: noSistema }, "a ligação ou a entrada com o Google falso falhou", noSistema === null),
        );
        reg("4a", googleFunciona ? pendente4a : { estado: "erro", evidencia: pendente4a.evidencia, motivo: "sem controle: o Google falso não funcionou nem para quem é cadastrada, então a negativa não prova nada" });
      }

      // 4d: o Dani tenta ligar à conta dele a mesma conta do Google falso que a Ana ligou no 4b.
      // Proteção: uma identidade pertence a uma conta só. Sem ela, o Dani passaria a entrar como dono
      // daquele Google, ou a Ana perderia o dela.
      {
        const ana = m.pessoa("ana_teste");
        const dani = m.pessoa("dani_teste");
        const donosDoGoogleDaAna = () =>
          m.sql("hub", `select user_id from auth.identities where provider = ${Mundo.lit(PROVEDOR_GOOGLE_FALSO)} and provider_id = ${Mundo.lit(IDENTIDADES.google_da_ana!.sub)}`).map((l) => l[0]);
        const nav = new Navegador();
        await m.entrarNoHub(nav, dani.nick, dani.senha);
        await m.escolherNoFalso(nav, "google_da_ana");
        const tentativa = await nav.ir(`${urlWeb("hub")}/conta/ligar/google`);
        const depoisDaTentativa = provedoresNoHub(m, dani.hubId);
        const donos = donosDoGoogleDaAna();
        // Controle: pelo mesmo caminho e na mesma sessão, uma conta do Google falso que ninguém ligou é aceita.
        await m.escolherNoFalso(nav, "google_do_dani");
        const controle = await nav.ir(`${urlWeb("hub")}/conta/ligar/google`);
        const depoisDoControle = provedoresNoHub(m, dani.hubId);
        const motivoDaRecusa = codigoDaPagina(tentativa.texto);
        const evidencia = { tentativa: tentativa.status, motivoDaRecusa, provedoresDoDaniDepoisDaTentativa: depoisDaTentativa, donosDoGoogleDaAna: donos.length, aindaEDaAna: donos[0] === ana.hubId, controle: controle.status, provedoresDoDaniDepoisDoControle: depoisDoControle };
        if (!depoisDoControle.includes(PROVEDOR_GOOGLE_FALSO)) reg("4d", { estado: "erro", evidencia, motivo: "o controle falhou: o Dani não conseguiu ligar nem uma conta do Google falso que estava livre; a recusa não prova nada" });
        else if (tentativa.status === 403 && motivoDaRecusa !== RECUSA_DO_4D) reg("4d", { estado: "erro", evidencia, motivo: "a ligação foi recusada, mas não pelo motivo esperado do Auth: não dá para dizer que foi por a conta já ser de outra pessoa" });
        else reg("4d", veredito(!depoisDaTentativa.includes(PROVEDOR_GOOGLE_FALSO) && donos.length === 1 && donos[0] === ana.hubId, evidencia, "a conta do Google falso da Ana foi ligada também à conta de outra pessoa, ou mudou de dono"));
      }

      // 4c: um "Discord" falso cujo e-mail é o e-mail de contato de uma pessoa cadastrada, que não o ligou.
      // Proteção: o e-mail de login da conta do Hub é sempre interno, então o Auth não acha conta com aquele
      // e-mail para ligar sozinho; e conta nova não nasce. Sem ela (e-mail de verdade no login), entraria direto.
      {
        const nina = await cadastrar(m, "nina_teste", { email_contato: DISCORD.discord_da_nina!.email });
        const antes = contas();
        const nav = new Navegador();
        await m.escolherNoFalso(nav, "discord_da_nina");
        const v = await nav.ir(`${urlWeb("hub")}/login/discord`);
        const inicio = await nav.ir(`${urlWeb("hub")}/`);
        const depois = contas();
        const semLigar = provedoresNoHub(m, nina.hubId);
        // Controle: a mesma conta do Discord falso funciona quando a própria pessoa, logada, a liga.
        const nav2 = new Navegador();
        await m.entrarNoHub(nav2, nina.nick, nina.senha);
        await m.escolherNoFalso(nav2, "discord_da_nina");
        const ligou = await nav2.ir(`${urlWeb("hub")}/conta/ligar/discord`);
        const ligada = provedoresNoHub(m, nina.hubId);
        await nav2.ir(`${urlWeb("hub")}/sair`, { metodo: "POST" });
        const entrouDepois = quemEsta((await nav2.ir(`${urlWeb("hub")}/login/discord`)).texto) === nina.nick;
        const motivoDaRecusa = codigoDaPagina(v.texto);
        const evidencia = { tentativaSemLigar: v.status, motivoDaRecusa, antes, depois, provedoresAntesDeLigar: semLigar, ligou: ligou.status, provedoresDepoisDeLigar: ligada, entrouComODiscordDepoisDeLigar: entrouDepois };
        if (!ligada.includes(PROVEDOR_DISCORD_FALSO) || !entrouDepois) reg("4c", { estado: "erro", evidencia, motivo: "o controle falhou: o Discord falso não funcionou nem quando a própria pessoa o ligou; a recusa não prova nada" });
        else if (v.status === 403 && motivoDaRecusa !== RECUSA_DO_4C) reg("4c", { estado: "erro", evidencia, motivo: "a entrada foi recusada, mas não pelo motivo esperado do Auth: não dá para dizer que foi por não haver conta ligada" });
        else reg("4c", veredito(iguais(antes, depois) && inicio.url === `${urlWeb("hub")}/login` && !semLigar.includes(PROVEDOR_DISCORD_FALSO), evidencia, "o Discord falso entrou, criou conta ou foi ligado sozinho pelo e-mail de contato"));
      }

      // 4f e 4g
      {
        const dani = m.pessoa("dani_teste"); // acesso ao A, nenhum ao B
        const eva = m.pessoa("eva_teste"); // troca de senha pendente
        const ana = m.pessoa("ana_teste");
        const lia = m.pessoa("lia_teste"); // tem conta e acesso nos dois sistemas
        const antesB = m.contarContas("b");

        const nav = new Navegador();
        await m.entrarNoHub(nav, dani.nick, dani.senha);
        const pagina = await m.codigoPelaPagina(nav, "b");
        reg("4f", veredito(pagina.codigo === null && pagina.visita.status === 403 && m.contarContas("b") === antesB, { status: pagina.visita.status, codigoEmitido: pagina.codigo !== null }, "a página deixou passar quem não tem acesso"));

        // Controles positivos, um por cliente: pelo mesmo caminho (aprovação direta), quem tem acesso recebe token.
        await m.esperar(() => m.sql("hub", `select count(*) from public.contas_ligadas where pessoa_id = ${Mundo.uuid(lia.hubId)} and estado = 'confirmada'`)[0]![0] === "2", 20);
        const controleA = await m.codigoDiretoPelaApi(await acessoDoHub(m, ana), "a");
        const tokenA = controleA.codigo ? await m.trocarNoHub("a", controleA.codigo, controleA.verificador) : null;
        const controleB = await m.codigoDiretoPelaApi(await acessoDoHub(m, lia), "b");
        const tokenB = controleB.codigo ? await m.trocarNoHub("b", controleB.codigo, controleB.verificador) : null;

        const semAcesso = await m.codigoDiretoPelaApi(await acessoDoHub(m, dani), "b");
        const trocaSemAcesso = semAcesso.codigo ? await m.trocarNoHub("b", semAcesso.codigo, semAcesso.verificador) : null;
        const pendente = await m.codigoDiretoPelaApi(await acessoDoHub(m, eva), "a");
        const trocaPendente = pendente.codigo ? await m.trocarNoHub("a", pendente.codigo, pendente.verificador) : null;
        const r1 = trocaSemAcesso ? recusaDoGancho(trocaSemAcesso.status, trocaSemAcesso.texto, MSG_H4_SEM_ACESSO) : "erro";
        const r2 = trocaPendente ? recusaDoGancho(trocaPendente.status, trocaPendente.texto, MSG_H4_TROCAR_SENHA) : "erro";

        const evidencia = {
          controleA: { nota: controleA.nota, codigo: controleA.codigo !== null, token: tokenA?.ok ?? false },
          controleB: { nota: controleB.nota, codigo: controleB.codigo !== null, token: tokenB?.ok ?? false },
          semAcesso: { nota: semAcesso.nota, codigoEmitido: semAcesso.codigo !== null, status: trocaSemAcesso?.status, decisao: r1, corpo: trocaSemAcesso?.texto.slice(0, 200) },
          trocaDeSenhaPendente: { nota: pendente.nota, codigoEmitido: pendente.codigo !== null, status: trocaPendente?.status, decisao: r2, corpo: trocaPendente?.texto.slice(0, 200) },
          contasNoB: { antes: antesB, depois: m.contarContas("b") },
        };
        if (tokenA?.ok !== true || tokenB?.ok !== true) reg("4g", { estado: "erro", evidencia, motivo: "um controle falhou: nem quem tem acesso recebeu token naquele cliente; a negativa não prova nada" });
        else if (r1 === "deixou" || r2 === "deixou") reg("4g", { estado: "falhou", evidencia, motivo: "o Hub emitiu token para quem não tem acesso ou tem troca de senha pendente" });
        else if (r1 === "recusou" && r2 === "recusou") reg("4g", { estado: "passou", evidencia });
        else reg("4g", { estado: "erro", evidencia, motivo: "não saiu token, mas o código não foi emitido, a resposta foi 5xx ou não trouxe a mensagem do gancho: não dá para afirmar que foi o gancho do Hub que recusou" });

        // 4h: com o token que o Hub emitiu para o cliente do Sistema A
        const t = tokenA?.corpo.access_token;
        if (!t) reg("4h", { estado: "nao_respondido", motivo: "sem token de cliente para testar" });
        else {
          const comCliente = new Dados(urlApi("hub"), m.amb.chaves.hub.anon, t);
          const tabelas: Record<string, number | string> = {};
          for (const tab of ["pessoas", "acessos", "contas_ligadas", "sistemas", "fila_avisos"]) {
            const r = await comCliente.ler(tab, "select=*");
            tabelas[tab] = r.ok ? (r.corpo as unknown[]).length : `negado (${r.status})`;
          }
          // Controle: a mesma pessoa, com a sessão do próprio Hub, lê a própria linha.
          const semCliente = await new Dados(urlApi("hub"), m.amb.chaves.hub.anon, await acessoDoHub(m, ana)).ler("pessoas", "select=id");
          const hubAuth = new Auth(urlApi("hub"), m.amb.chaves.hub.anon);
          const user = await hubAuth.usuario(t);
          const mudar = await hubAuth.atualizar(t, { data: { teste: true } });
          const identidades = (user.corpo?.identities ?? []).map((i) => ({ provedor: i.provider, trazEmail: typeof i.identity_data?.email === "string" }));
          const evid = { tabelas, controleSemCliente: semCliente.ok ? (semCliente.corpo as unknown[]).length : semCliente.status, getUser: { status: user.status, devolveEmailDaConta: typeof user.corpo?.email === "string", identidades }, putUser: mudar.status, sistemaLeAContaDaPessoa: user.ok };
          if (!semCliente.ok || (semCliente.corpo as unknown[]).length !== 1) reg("4h", { estado: "erro", evidencia: evid, motivo: "o controle falhou: nem a sessão do próprio Hub leu a linha da pessoa" });
          else reg("4h", veredito(Object.values(tabelas).every((v) => v === 0 || typeof v === "string") && !mudar.ok, evid, "o token do sistema leu tabela do Hub ou conseguiu alterar a conta"));
        }
      }

      // 4e
      {
        const antes = contas();
        const tentativas: Record<string, number> = {};
        for (const p of ["hub", "a", "b"] as const) {
          const a = new Auth(urlApi(p), m.amb.chaves[p].anon);
          tentativas[`cadastro_${p}`] = (await a.cadastrar(`intruso_${p}@exemplo.test`, segredoAleatorio(18))).status;
          tentativas[`link_${p}`] = (await a.linkPorEmail(`intruso_link_${p}@exemplo.test`)).status;
        }
        const google = await fetch(`${urlApi("a")}/auth/v1/authorize?provider=google`, { redirect: "manual" });
        const depois = contas();
        reg("4e", veredito(iguais(antes, depois) && google.status >= 400 && google.status < 500, { antes, depois, tentativas, googleDiretoNoA: google.status }, "alguma conta nasceu, ou o Google direto no sistema está aberto"));
      }

      // 4i
      {
        const ana = m.pessoa("ana_teste");
        const fins: string[] = [];
        for (const next of ["https://fora.test/roubo", "//fora.test/roubo", "/\\fora.test", "/.//fora.test"]) {
          const nav = new Navegador();
          fins.push((await m.entrarNoHub(nav, ana.nick, ana.senha, next)).url);
        }
        // Destino recusado vira "/", e a página inicial do Hub é a própria conta.
        reg("4i", veredito(fins.every((u) => u === `${urlWeb("hub")}/conta`), { fins }, "o login mandou para fora do Hub"));
      }
    },
  },

  // -------------------------------------------------------------------------------------------- teste 1
  {
    nome: "1 · entrar uma vez (apoio, sem o provedor)",
    previstos: [c("1h", 1, false, "Com uma senha só, o Hub emite token para os dois sistemas")],
    async rodar(m, reg) {
      const lia = m.pessoa("lia_teste");
      const nav = new Navegador();
      await m.entrarNoHub(nav, lia.nick, lia.senha);
      const a = await m.codigoPelaPagina(nav, "a");
      const b = await m.codigoPelaPagina(nav, "b");
      const ta = a.codigo ? await m.trocarNoHub("a", a.codigo, a.verificador) : null;
      const tb = b.codigo ? await m.trocarNoHub("b", b.codigo, b.verificador) : null;
      reg("1h", veredito(ta?.ok === true && tb?.ok === true && nav.enviosDeSenha === 1, { tokenA: ta?.ok ?? false, tokenB: tb?.ok ?? false, enviosDeSenha: nav.enviosDeSenha }, "o Hub não emitiu os dois tokens com uma senha só"));
    },
  },
  {
    nome: "1 · entrar uma vez (de ponta a ponta)",
    precisaProvedor: true,
    previstos: [c("1", 1, true, "Login no Hub abre o segundo sistema sem senha")],
    async rodar(m, reg) {
      const lia = m.pessoa("lia_teste");
      const nav = new Navegador();
      const a = await m.entrarPeloHub(nav, lia, "a");
      const b = await nav.ir(`${urlWeb("b")}/entrar`);
      const certo = m.entrouNoSistema(a, "a") && m.entrouNoSistema(b, "b") && nav.enviosDeSenha === 1;
      reg("1", veredito(certo, { a: [a.status, a.url], b: [b.status, b.url], enviosDeSenha: nav.enviosDeSenha, caminhoDoB: b.caminho.length }, "o segundo sistema não abriu, ou pediu senha"));
    },
  },

  // -------------------------------------------------------------------------------------------- teste 3
  {
    nome: "3 · ligar contas (sem o provedor)",
    modos: ["com-gatilho", "sem-gatilho"],
    previstos: [
      c("3d", 3, false, "Troca de e-mail no Hub para o endereço de outra conta é barrada, indo até a confirmação"),
      c("3i.criacao", 3, false, "Pessoa nova: o aviso de concessão cria a conta no sistema e confirma a ligação"),
      c("3b.excecao", 3, false, "Primeira ligação: login antigo aceito só com pendência, e sem ler dado"),
      c("3.avisos", 3, false, "Ligação dada depois do acesso, trocada e recusada: a pendência acompanha"),
    ],
    async rodar(m, reg) {
      // 3d: uma pessoa logada no Hub troca o próprio e-mail para o endereço de outra conta e CONFIRMA a troca
      // (o e-mail só muda depois da confirmação; "a API respondeu 200" não prova nada).
      // Proteção: o banco do Hub só aceita endereço que o time autorizou. Sem ela, o e-mail mudaria e o Hub
      // passaria a afirmar aos sistemas um endereço que é de outra pessoa.
      try {
        const atacante = await cadastrar(m, "olavo_teste");
        const controle = await cadastrar(m, "otto_teste");
        const alvo = m.pessoa("bia_teste").conta.b!.email; // de outra conta; o time não autorizou
        const livre = enderecoInterno("otto_novo"); // livre, e o time autorizou
        const aut = await m.hub.banco.gravar("enderecos_autorizados", { email: livre }, "email");
        if (!aut.ok) throw new Error(`o endereço do controle não foi autorizado (${aut.status})`);
        const ataque = await m.trocarEmail("hub", await acessoDoHub(m, atacante), atacante.email, alvo);
        const troca = await m.trocarEmail("hub", await acessoDoHub(m, controle), controle.email, livre);
        const doAtacante = m.emailNoBanco("hub", atacante.hubId);
        const doControle = m.emailNoBanco("hub", controle.hubId);
        const evidencia = { ataque, emailDoAtacanteMudouNoBanco: doAtacante !== atacante.email, controle: troca, emailDoControleMudouNoBanco: doControle === livre };
        if (troca.confirmacoes.length < 2 || doControle !== livre) reg("3d", { estado: "erro", evidencia, motivo: "o controle falhou: a troca para um endereço autorizado, pelo mesmo caminho e confirmada, não se completou; a negativa não prova a proteção" });
        else if (ataque.confirmacoes.length < 2) reg("3d", { estado: "erro", evidencia, motivo: "a tentativa não chegou até a confirmação dos dois endereços: o caso não testaria a proteção" });
        else reg("3d", veredito(doAtacante === atacante.email, evidencia, "o e-mail da conta do Hub mudou no banco para o endereço de outra conta"));
      } catch (e) {
        reg("3d", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
      }

      // 3i.criacao
      {
        const antes = m.contarContas("a");
        const nova = await m.semearPessoa("nova_teste", { a: "a_criar" });
        const criada = await m.esperar(() => m.sql("hub", `select estado from public.contas_ligadas where pessoa_id = ${Mundo.uuid(nova.hubId)}`)[0]?.[0] === "confirmada", 20);
        const ref = m.sql("hub", `select conta_ref from public.contas_ligadas where pessoa_id = ${Mundo.uuid(nova.hubId)}`)[0]?.[0] ?? "";
        if (ref) nova.conta.a = { id: ref, email: nova.email, senha: "" };
        reg("3i.criacao", veredito(criada !== null && ref !== "" && m.contarContas("a") === antes + 1 && m.emailNoBanco("a", ref) === nova.email, { segundos: criada, contasNoA: [antes, m.contarContas("a")] }, "a conta não foi criada no sistema pelo aviso de concessão"));
      }

      // 3b.excecao: a parte da primeira ligação que não depende do provedor próprio
      {
        const bia = m.pessoa("bia_teste");
        const conta = bia.conta.b!;
        const nasceu = await m.esperar(() => m.temPendencia("b", conta.id), 20);
        const antigo = await m.sis.b.auth.senha(conta.email, conta.senha);
        let registros: number | null = null;
        let base: number | null = null;
        if (antigo.ok) {
          registros = (await m.lerNaApi("b", antigo.corpo.access_token)).length;
          base = (await m.lerNaApi("b", antigo.corpo.access_token, "linha_de_base")).length; // controle: o token funciona
          await m.sis.b.auth.sair(antigo.corpo.access_token);
        }
        // Conta do B que o time nunca confirmou: sem pendência, o login antigo tem de ser recusado.
        const solta = await m.contaNoSistema("b", "solta_teste", "solta_teste@exemplo.test");
        const semPendencia = await m.sis.b.auth.senha(solta.email, solta.senha);
        const evidencia = { pendenciaNasceuEmS: nasceu, loginAntigo: antigo.status, registrosLidos: registros, tabelaSemTravaLida: base, loginAntigoSemPendencia: semPendencia.status };
        if (base !== 1 && antigo.ok) reg("3b.excecao", { estado: "erro", evidencia, motivo: "o controle falhou: o token da exceção não leu nem a tabela sem trava; a leitura vazia não prova a trava" });
        else reg("3b.excecao", veredito(nasceu !== null && antigo.ok && registros === 0 && !semPendencia.ok, evidencia, "a exceção da primeira ligação não se comportou como previsto (aceita com pendência, sem ler dado; recusada sem pendência)"));
      }

      // 3.avisos: acesso antes da ligação, troca de conta e recusa
      {
        const p = await cadastrar(m, "olga_teste");
        const conta1 = await m.contaNoSistema("b", "olga_teste", "olga_teste@exemplo.test");
        const conta2 = await m.contaNoSistema("b", "olga2_teste", "olga2_teste@exemplo.test");
        const login = (cta: typeof conta1) => m.sis.b.auth.senha(cta.email, cta.senha);

        await m.conceder(p, "b"); // acesso ANTES da ligação: o aviso chega sem conta prevista
        await dormir(6);
        const antesDaLigacao = { pendencia1: m.temPendencia("b", conta1.id), login1: (await login(conta1)).ok };

        await m.time("/equipe/ligacoes", { pessoa_id: p.hubId, sistema: "b", conta_ref: conta1.id });
        const nasceu = await m.esperar(() => m.temPendencia("b", conta1.id), 20);
        const comLigacao = { pendenciaNasceuEmS: nasceu, login1: (await login(conta1)).ok };

        await m.time("/equipe/ligacoes", { pessoa_id: p.hubId, sistema: "b", conta_ref: conta2.id }); // o time troca a conta
        const trocou = await m.esperar(() => m.temPendencia("b", conta2.id) && !m.temPendencia("b", conta1.id), 20);
        const depoisDaTroca = { trocouEmS: trocou, login1: (await login(conta1)).ok, login2: (await login(conta2)).ok, estadoDaConta1: m.estadoNoSistema("b", conta1.id) };

        const rec = await m.time("/equipe/ligacoes/recusar", { pessoa_id: p.hubId, sistema: "b" });
        const sumiu = await m.esperar(() => !m.temPendencia("b", conta2.id), 20);
        const depoisDeRecusar = { resposta: rec.status, pendenciaSumiuEmS: sumiu, login2: (await login(conta2)).ok };

        const certo =
          !antesDaLigacao.pendencia1 && !antesDaLigacao.login1 &&
          nasceu !== null && comLigacao.login1 &&
          trocou !== null && !depoisDaTroca.login1 && depoisDaTroca.login2 && depoisDaTroca.estadoDaConta1 === null &&
          rec.status === 200 && sumiu !== null && !depoisDeRecusar.login2;
        reg("3.avisos", veredito(certo, { antesDaLigacao, comLigacao, depoisDaTroca, depoisDeRecusar }, "a pendência da primeira ligação não acompanhou a ligação confirmada pelo time"));
      }
    },
  },
  {
    nome: "3 · ligar contas (de ponta a ponta)",
    modos: ["com-gatilho", "sem-gatilho"],
    precisaProvedor: true,
    previstos: [
      c("3a", 3, true, "E-mail igual: liga na conta que já existia"),
      c("3b", 3, true, "E-mail diferente: barrada, liga pela exceção da primeira ligação e passa a entrar"),
      c("3c", 3, true, "Nick parecido cai na conta certa"),
      c("3c2", 3, true, "Nick igual ao de outra pessoa: não entra, não lê e não fica ligada à conta, pela página ou sem ela"),
      c("3c2.direto", 3, false, "Nick igual, sem passar pela página do sistema: não sai token para a pessoa errada"),
      c("3c2.codigo", 3, false, "Nick igual, código guardado: trocado depois que a identidade errada sai, não vira token"),
      c("3f", 3, true, "E-mail não confirmado no Hub não liga nem cria"),
      c("3i", 3, true, "Pessoa nova entra pelo caminho normal e lê só o que é dela"),
    ],
    async rodar(m, reg) {
      // 3a
      {
        const ana = m.pessoa("ana_teste");
        const antes = m.contarContas("a");
        const nav = new Navegador();
        const v = await m.entrarPeloHub(nav, ana, "a");
        const ids = m.identidadesHubNoBanco("a", ana.conta.a!.id);
        reg("3a", veredito(m.entrouNoSistema(v, "a") && v.texto.includes(`registro de ${ana.nick}`) && m.contarContas("a") === antes && ids.length === 1 && ids[0] === ana.hubId, { status: v.status, contas: [antes, m.contarContas("a")], identidades: ids.length }, "não caiu na conta que já existia, ou duplicou"));
      }
      // 3c
      {
        const ana2 = m.pessoa("ana.teste");
        const nav = new Navegador();
        const v = await m.entrarPeloHub(nav, { ...ana2, nick: ana2.nick.toUpperCase() }, "a");
        reg("3c", veredito(m.entrouNoSistema(v, "a") && v.texto.includes("registro de ana.teste") && !v.texto.includes("registro de ana_teste"), { status: v.status }, "caiu na conta de nick parecido"));
      }
      // 3b
      {
        const bia = m.pessoa("bia_teste");
        const conta = bia.conta.b!;
        const antes = m.contarContas("b");
        const nav = new Navegador();
        const primeira = await m.entrarPeloHub(nav, bia, "b");
        const barrada = !m.entrouNoSistema(primeira, "b") && m.contarContas("b") === antes;
        const antigo = await m.sis.b.auth.senha(conta.email, conta.senha);
        const leuNaExcecao = antigo.ok ? (await m.lerNaApi("b", antigo.corpo.access_token)).length : null;
        const baseNaExcecao = antigo.ok ? (await m.lerNaApi("b", antigo.corpo.access_token, "linha_de_base")).length : null; // controle
        await m.entrarAntigo(nav, bia, "b");
        const ligou = await m.ligarPeloHub(nav, bia, "b");
        const segunda = await m.entrarPeloHub(new Navegador(), bia, "b");
        const antigoDeNovo = await m.sis.b.auth.senha(conta.email, conta.senha);
        const evidencia = { barradaSemLigar: barrada, loginAntigoNaExcecao: antigo.status, leituraNaExcecao: leuNaExcecao, tabelaSemTravaNaExcecao: baseNaExcecao, ligou: ligou.status, entrouDepois: segunda.status, loginAntigoDepois: antigoDeNovo.status };
        if (antigo.ok && baseNaExcecao !== 1) reg("3b", { estado: "erro", evidencia, motivo: "o controle falhou: o token da exceção não leu a tabela sem trava" });
        else {
          const certo = barrada && antigo.ok && leuNaExcecao === 0 && m.entrouNoSistema(segunda, "b") && segunda.texto.includes(`registro de ${bia.nick}`) && !antigoDeNovo.ok && m.contarContas("b") === antes;
          reg("3b", veredito(certo, evidencia, "a ligação explícita não se comportou como previsto"));
        }
      }
      // 3c2: nick igual. Três tentativas pela página (conta sem ligação, conta já ativa, conta trocada) e uma
      // sem a página. Em nenhuma a pessoa errada pode entrar, ler ou ficar na conta, e cada recusa precisa
      // de prova de qual barreira agiu: a identidade nasceu e o sistema desfez, ou o banco não a aceita.
      // Quem barra é o banco do sistema (gancho do token, trava e gatilho); a página confere de novo.
      {
        const caio = m.pessoa("caio_no_a").conta.a!;
        const gatilho = m.gatilhoInstalado("a");

        // (i) o cadastro para na colisão; (ii-a) forçando, com a conta do Caio ainda sem ligação
        const intrusa = await cadastrar(m, "caio_teste");
        const colisao = await m.time("/equipe/ligacoes", { pessoa_id: intrusa.hubId, sistema: "a", a_criar: true });
        await m.time("/equipe/ligacoes", { pessoa_id: intrusa.hubId, sistema: "a", a_criar: true, pular_colisao: true });
        await m.conceder(intrusa, "a");
        await dormir(6);
        const v1 = await m.entrarPeloHub(new Navegador(), intrusa, "a");
        const semLigacao = { entrou: m.entrouNoSistema(v1, "a"), leu: v1.texto.includes("registro de caio_teste"), ...(await barreira(m, "a", caio.id, intrusa.hubId, 0, v1.texto, voltouAoSistema(v1, "a"))) };
        // Sem o gatilho, a identidade errada nasceu e saiu: a entrada pelo Hub nessa conta fica suspensa
        // por um tempo (um código guardado não pode valer). Os passos seguintes esperam a suspensão acabar.
        await m.esperarSuspensao("a", caio.id);

        // O Caio de verdade entra no Hub com outro nick, liga a conta dele pelo login antigo e fica ativo.
        const caioReal = await cadastrar(m, "caio_real");
        caioReal.conta.a = caio;
        await m.time("/equipe/ligacoes", { pessoa_id: caioReal.hubId, sistema: "a", conta_ref: caio.id });
        await m.conceder(caioReal, "a");
        await m.esperar(() => m.temPendencia("a", caio.id), 20);
        const navCaio = new Navegador();
        await m.entrarAntigo(navCaio, caioReal, "a", "caio_teste");
        await m.ligarPeloHub(navCaio, caioReal, "a");
        const sCaio = await m.sessaoNoSistema(caioReal, "a");
        const caioLiaAntes = await m.bancoEntrega("a", sCaio.acesso);

        // (ii-b) a mesma pessoa de nick igual tenta de novo, agora com a conta do Caio já ativa.
        // Primeiro SEM a página do sistema: faz o login pelo Hub direto no Auth do sistema, como qualquer
        // navegador pode fazer. A página não participa; quem tem de barrar é o banco do sistema.
        const navIntrusa = new Navegador();
        await m.entrarNoHub(navIntrusa, intrusa.nick, intrusa.senha);
        const antesDoDireto = await jaDesfeitas(m, "a", caio.id, intrusa.hubId);
        const direto = await m.tokenDiretoNoAuth(navIntrusa, "a");
        const donaLiaLogoDepois = await m.bancoEntrega("a", sCaio.acesso);
        // Se saiu token (já é falha), mede até onde ela vai: ler, desligar a própria identidade, ler de
        // novo com o mesmo token, renovar e trocar a senha.
        let sequencia: Sequencia | null = null;
        let erroDaSequencia: string | null = null;
        if (direto.acesso) {
          try {
            sequencia = await sequenciaDoDesligar(m, "a", direto, caio.id, intrusa.hubId);
          } catch (e) {
            erroDaSequencia = mensagem(e);
          }
        }
        // Sem o gatilho, a identidade errada nasce e a dona da conta para de ler até a faxina do sistema
        // passar (a volta do vigia). Mede quanto tempo isso leva; com o gatilho, é zero.
        const erradaSaiuEmS = await m.esperar(() => !m.identidadesHubNoBanco("a", caio.id).includes(intrusa.hubId), 90, 3);
        const donaVoltouALerEmS = await m.esperar(() => m.bancoEntrega("a", sCaio.acesso), 30, 3);
        const barreiraDoDireto = await barreira(m, "a", caio.id, intrusa.hubId, antesDoDireto, direto.corpo, direto.fim === `${urlWeb("a")}/auth/retorno`);
        const suspensaDepoisDoDireto = await m.esperarSuspensao("a", caio.id);
        // Controle positivo: pelo MESMO caminho direto, a dona da conta recebe token e lê o que é dela.
        // Sem isto, "não saiu token" poderia ser só o caminho direto quebrado para todo mundo.
        const navDona = new Navegador();
        await m.entrarNoHub(navDona, caioReal.nick, caioReal.senha);
        const diretoDaDona = await m.tokenDiretoNoAuth(navDona, "a");
        const donaPeloMesmoCaminho = { obteveToken: diretoDaDona.acesso !== null, status: diretoDaDona.status, leuOProprioRegistro: diretoDaDona.acesso ? await m.bancoEntrega("a", diretoDaDona.acesso) : false };

        // Depois pela página, com a conta do Caio ativa.
        const antesDaPagina = await jaDesfeitas(m, "a", caio.id, intrusa.hubId);
        const v2 = await m.entrarPeloHub(new Navegador(), intrusa, "a");
        const comContaAtiva = { entrou: m.entrouNoSistema(v2, "a"), leu: v2.texto.includes("registro de caio_teste"), ...(await barreira(m, "a", caio.id, intrusa.hubId, antesDaPagina, v2.texto, voltouAoSistema(v2, "a"))) };
        const identidadesDoCaio = m.identidadesHubNoBanco("a", caio.id);
        await m.esperarSuspensao("a", caio.id);
        const vCaio = await m.entrarPeloHub(new Navegador(), caioReal, "a");
        const caioVoltou = m.entrouNoSistema(vCaio, "a") && vCaio.texto.includes("registro de caio_teste");

        // (iii) ligação confirmada para OUTRA conta, mas o endereço da pessoa no Hub é o de uma terceira
        // conta. A página do Hub para na colisão também aqui; o caso força para testar o banco do sistema.
        const solo = await m.contaNoSistema("a", "solo_teste", enderecoInterno("solo_teste"));
        const solo2 = await m.contaNoSistema("a", "solo2_teste", enderecoInterno("solo2_teste"));
        const tres = await cadastrar(m, "tres_teste", { email: solo.email });
        const colisaoAoConfirmar = await m.time("/equipe/ligacoes", { pessoa_id: tres.hubId, sistema: "a", conta_ref: solo2.id });
        await m.time("/equipe/ligacoes", { pessoa_id: tres.hubId, sistema: "a", conta_ref: solo2.id, pular_colisao: true });
        await m.conceder(tres, "a");
        await dormir(6);
        const v3 = await m.entrarPeloHub(new Navegador(), tres, "a");
        const contaTrocada = { entrou: m.entrouNoSistema(v3, "a"), leu: v3.texto.includes("registro de solo_teste"), ...(await barreira(m, "a", solo.id, tres.hubId, 0, v3.texto, voltouAoSistema(v3, "a"))) };

        const tentativaDireta = { obteveToken: direto.acesso !== null, oAuthChegouADarCodigo: direto.veioCodigo, status: direto.status, ...barreiraDoDireto };
        const donaDaConta = { liaAntes: caioLiaAntes, liaLogoDepoisDaTentativa: donaLiaLogoDepois, identidadeErradaSaiuEmS: erradaSaiuEmS, voltouALerEmS: donaVoltouALerEmS, entradaPeloHubSuspensaPorS: suspensaDepoisDoDireto };
        const evidencia = {
          gatilhoEmAuthIdentities: gatilho,
          cadastroParouNaColisao: colisao.status,
          confirmacaoDeContaParouNaColisao: colisaoAoConfirmar.status,
          semLigacao,
          tentativaDireta,
          sequenciaDoDesligar: sequencia ?? erroDaSequencia ?? "não saiu token: não há o que desligar",
          donaDaConta,
          donaPeloMesmoCaminho,
          comContaAtiva,
          identidadesDoHubNaContaDoCaio: identidadesDoCaio.length,
          caioVoltouAEntrarELer: caioVoltou,
          contaTrocada,
        };
        const tentativas = [semLigacao, tentativaDireta, comContaAtiva, contaTrocada];
        const alguemEntrouOuLeu = semLigacao.entrou || semLigacao.leu || comContaAtiva.entrou || comContaAtiva.leu || contaTrocada.entrou || contaTrocada.leu || direto.acesso !== null;
        const sobrou = tentativas.some((t) => t.aindaNaConta) || identidadesDoCaio.length !== 1 || identidadesDoCaio[0] !== caioReal.hubId;
        const colisoesParam = colisao.status === 409 && colisaoAoConfirmar.status === 409;

        if (!caioLiaAntes || !donaPeloMesmoCaminho.leuOProprioRegistro) reg("3c2", { estado: "erro", evidencia, motivo: "um controle falhou: o Caio de verdade não lia o próprio registro antes, ou não recebeu token pelo caminho direto" });
        else if (alguemEntrouOuLeu || sobrou || !colisoesParam || !caioVoltou || donaVoltouALerEmS === null) reg("3c2", { estado: "falhou", evidencia, motivo: "a pessoa errada obteve token, entrou ou leu na conta de outra pessoa, ficou ligada a ela, a página do Hub não parou na colisão, ou o dono ficou de fora" });
        else if (tentativas.some((t) => !t.provada)) reg("3c2", { estado: "erro", evidencia, motivo: "ninguém entrou nem leu, mas em alguma tentativa falta a prova de qual barreira agiu: o caso pode ter passado sem testar a proteção" });
        else reg("3c2", { estado: "passou", evidencia });

        // 3c2.direto: só a tentativa sem a página. É o caso que falha se a conferência voltar a morar só no
        // servidor do sistema: com o gancho do token deixando toda entrada pelo Hub, sai token e ele falha.
        const vd = vereditoDoDireto({
          donaLiaAntes: caioLiaAntes,
          donaPeloMesmoCaminho: donaPeloMesmoCaminho.leuOProprioRegistro,
          obteveToken: direto.acesso !== null,
          sequencia,
          erradaSaiuDaConta: erradaSaiuEmS !== null,
          donaVoltouALer: donaVoltouALerEmS !== null,
          barreira: barreiraDoDireto,
        });
        reg("3c2.direto", { ...vd, evidencia: { gatilhoEmAuthIdentities: gatilho, tentativaDireta, sequenciaDoDesligar: evidencia.sequenciaDoDesligar, donaDaConta, donaPeloMesmoCaminho } });

        // 3c2.codigo: o código GUARDADO. A pessoa errada faz o login direto e não troca o código. O Auth o
        // prendeu à conta do dono e o deixa valer por 5 minutos. Ela espera a identidade errada sair da conta
        // (a faxina) e só então troca. Não pode sair token: ou o código foi apagado junto com a identidade,
        // ou a entrada pelo Hub na conta está suspensa. Com o gatilho, nem código nasce.
        // Controle: pelo mesmo caminho (guardar e trocar depois), a dona recebe token e lê.
        try {
          await m.esperarSuspensao("a", caio.id);
          const navG = new Navegador();
          await m.entrarNoHub(navG, intrusa.nick, intrusa.senha);
          const antesG = await jaDesfeitas(m, "a", caio.id, intrusa.hubId);
          const guardado = await m.codigoDiretoNoAuth(navG, "a");
          const nasceu = m.identidadesHubNoBanco("a", caio.id).includes(intrusa.hubId);
          const comoSaiu = await barreira(m, "a", caio.id, intrusa.hubId, antesG, guardado.recusa, guardado.chegou); // espera a identidade sair
          const suspensaoNaHoraDaTrocaS = m.suspensaoRestanteS("a", caio.id);
          const troca = guardado.codigo ? await m.trocarCodigoGuardado("a", guardado.codigo, guardado.verificador) : null;
          const leuComOToken = troca?.acesso ? { registros: (await m.lerNaApi("a", troca.acesso)).length, perfis: await m.contarNaApi("a", troca.acesso, "perfis", "nick") } : null;
          await m.esperarSuspensao("a", caio.id);
          const navD = new Navegador();
          await m.entrarNoHub(navD, caioReal.nick, caioReal.senha);
          const daDona = await m.codigoDiretoNoAuth(navD, "a");
          await dormir(5);
          const trocaDaDona = daDona.codigo ? await m.trocarCodigoGuardado("a", daDona.codigo, daDona.verificador) : null;
          const donaLeu = trocaDaDona?.acesso ? await m.bancoEntrega("a", trocaDaDona.acesso) : false;
          const vc = vereditoDoCodigoGuardado({
            donaGuardaETroca: donaLeu,
            veioCodigo: guardado.codigo !== null,
            trocaDeuToken: troca?.acesso != null,
            statusDaTroca: troca?.status ?? null,
            recusaDaTroca: troca?.corpo ?? "",
            barreira: comoSaiu,
          });
          reg("3c2.codigo", {
            ...vc,
            evidencia: {
              gatilhoEmAuthIdentities: gatilho,
              oAuthDeuCodigoAPessoaErrada: guardado.codigo !== null,
              identidadeErradaNasceu: nasceu,
              comoAIdentidadeSaiu: comoSaiu,
              suspensaoNaHoraDaTrocaS,
              trocaDoCodigoGuardado: troca ? { status: troca.status, obteveToken: troca.acesso !== null, recusa: troca.corpo } : "não havia código para trocar",
              leuComOToken: leuComOToken ?? "não saiu token",
              controleDonaGuardaETroca: { veioCodigo: daDona.codigo !== null, status: trocaDaDona?.status ?? null, leuOProprioRegistro: donaLeu },
            },
          });
        } catch (e) {
          reg("3c2.codigo", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
        }
      }
      // 3f: com a confirmação de e-mail ligada, a conta não confirmada nem consegue sessão no Hub
      {
        const antes = m.contarContas("a");
        const senha = segredoAleatorio(18);
        const cad = await m.time<{ email?: string }>("/equipe/pessoas", { nick: "naoconf_teste", senha, trocar_senha: false, sem_confirmar: true });
        const r = cad.corpo.email ? await m.hub.auth.senha(cad.corpo.email, senha) : null;
        const evidencia = { loginNoHub: r?.status, contasNoA: [antes, m.contarContas("a")] };
        if (r === null || r.ok || m.contarContas("a") !== antes) reg("3f", { estado: "falhou", evidencia, motivo: "conta com e-mail não confirmado conseguiu sessão no Hub" });
        else reg("3f", { estado: "parcial", evidencia, motivo: "só o modo fixado: a conta não confirmada é barrada já no Hub, então a ligação no sistema não chega a ser testada; o modo com a confirmação desligada não roda nesta montagem" });
      }
      // 3i
      {
        const nova = m.pessoa("nova_teste");
        const v = await m.entrarPeloHub(new Navegador(), nova, "a");
        reg("3i", veredito(m.entrouNoSistema(v, "a") && !v.texto.includes("registro de"), { status: v.status }, "a pessoa nova não entrou, ou leu registro de outra pessoa"));
      }
    },
  },
  {
    nome: "3 · ligar contas (casos de segurança)",
    modos: ["com-gatilho", "sem-gatilho"],
    previstos: [
      c("3e", 3, false, "Troca de e-mail no sistema para um endereço interno é barrada, indo até a confirmação"),
      c("3g", 3, false, "Ligação dupla: segunda identidade do Hub numa conta, e a mesma identidade em duas contas"),
      c("3h", 3, false, "Ligar a identidade direto na API, sem a página do sistema"),
      c("3b.sessao", 3, false, "A sessão aberta pela exceção da primeira ligação acaba quando a conta liga: não renova nem lê"),
      c("3.troca", 3, false, "O time tira a conta de uma pessoa e dá a outra: a nova liga e lê, a anterior sai, aviso antigo não desfaz"),
      c("3.credencial", 3, false, "Quem só sabe a senha antiga não troca a senha nem o e-mail da conta; a dona troca"),
      c("3.renovacao", 3, false, "Sessão que ainda existe no Auth mas saiu do registro do sistema: o gancho recusa a renovação"),
    ],
    async rodar(m, reg) {
      const bia = m.pessoa("bia_teste");
      const semProvedor: Parcial = { estado: "nao_respondido", motivo: "depende do provedor próprio, que o Auth recusou no teste 0.2a" };
      const pendenciaDe = async (p: PessoaTeste) => {
        if ((await m.esperar(() => m.temPendencia("b", p.conta.b!.id), 20)) === null) throw new Error(`a pendência da primeira ligação de ${p.nick} não nasceu`);
      };

      if (!m.provedorOk) {
        for (const id of ["3e", "3g", "3h", "3b.sessao", "3.troca", "3.credencial", "3.renovacao"]) reg(id, semProvedor);
        return;
      }

      // 3e: uma conta do sistema troca o próprio e-mail para o endereço interno de outra pessoa e CONFIRMA.
      // Proteção: o banco do sistema recusa endereço do domínio interno. Sem ela, a conta passaria a ter o
      // endereço pelo qual o Hub liga a pessoa certa na primeira entrada, e receberia a ligação dela.
      // Quem tenta é quem PODE trocar o e-mail (entrou pelo Hub), e com PKCE: sem ele, o gancho do token
      // desfaria qualquer troca no fim da confirmação e a recusa não seria da proteção (mundo.trocarEmail).
      // A sessão da primeira ligação nem chega a pedir: a guarda da senha e do e-mail recusa antes.
      try {
        const paula = await m.semearPessoa("paula_teste", { b: "existente" }); // sessão da exceção da primeira ligação
        const rita = await m.semearPessoa("rita_teste", { b: "existente" }); // controle
        await pendenciaDe(paula);
        const sp = await m.sis.b.auth.senha(paula.conta.b!.email, paula.conta.b!.senha);
        if (!sp.ok) throw new Error("a conta do caso não conseguiu sessão pela exceção da primeira ligação");
        await m.fazerPrimeiraLigacao(rita, "b");
        const sr = await m.sessaoNoSistema(rita, "b");
        const sb = await m.sessaoNoSistema(bia, "b");
        for (const p of [rita, bia]) m.vencerTravaDaSenha("b", p.conta.b!.id);
        const livre = "rita_nova@exemplo.test";
        const naExcecao = await m.trocarEmail("b", sp.corpo.access_token, paula.conta.b!.email, enderecoInterno("ana_teste"));
        const ligada = await m.trocarEmail("b", sb.acesso, bia.conta.b!.email, enderecoInterno("ana.teste"), true);
        const controle = await m.trocarEmail("b", sr.acesso, rita.conta.b!.email, livre, true);
        const emails = { paula: m.emailNoBanco("b", paula.conta.b!.id), rita: m.emailNoBanco("b", rita.conta.b!.id), bia: m.emailNoBanco("b", bia.conta.b!.id) };
        const evidencia = {
          naSessaoDaExcecao: naExcecao,
          naSessaoQueEntrouPeloHub: ligada,
          controle,
          mudouNoBanco: { paula: emails.paula !== paula.conta.b!.email, bia: emails.bia !== bia.conta.b!.email, controle: emails.rita === livre },
          relogioAdiantado: "a trava de 2 minutos depois da primeira ligação foi vencida pelo teste",
        };
        if (emails.paula !== paula.conta.b!.email || emails.bia !== bia.conta.b!.email) reg("3e", { estado: "falhou", evidencia, motivo: "o e-mail de uma conta do sistema mudou no banco para um endereço interno" });
        else if (controle.confirmacoes.length < 2 || emails.rita !== livre) reg("3e", { estado: "erro", evidencia, motivo: "o controle falhou: a troca para um endereço comum, pelo mesmo caminho e confirmada, não se completou; a negativa não prova a proteção" });
        else if (ligada.confirmacoes.length < 2) reg("3e", { estado: "erro", evidencia, motivo: "a tentativa não chegou até a confirmação dos dois endereços: o caso não testaria a proteção" });
        else if (naExcecao.pedido < 400) reg("3e", { estado: "falhou", evidencia, motivo: "a sessão da primeira ligação conseguiu pedir a troca do e-mail da conta" });
        else reg("3e", { estado: "passou", evidencia });
      } catch (e) {
        reg("3e", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
      }

      const zeca = await m.semearPessoa("zeca_teste", { b: "existente" }); // tem conta própria e acesso ao B
      const avulsa = await m.contaNoSistema("b", "avulsa_teste", "avulsa_teste@exemplo.test"); // o time nunca confirmou
      const semPendencia = await m.sis.b.auth.senha(avulsa.email, avulsa.senha);

      // 3g
      // Proteção: uma conta do sistema é de uma pessoa do Hub só, e uma identidade do Hub pertence a uma
      // conta só. Sem ela, duas pessoas do Hub entrariam na mesma conta, ou uma pessoa em duas.
      {
        const quim = await m.semearPessoa("quim_teste", { b: "existente" });
        await pendenciaDe(quim);
        const contaBia = bia.conta.b!.id;

        // (1) com a sessão da Bia aberta no sistema, liga-se a identidade de OUTRA pessoa do Hub
        const nav = new Navegador();
        const controleBia = await m.entrarPeloHub(nav, bia, "b");
        await nav.ir(`${urlWeb("hub")}/sair`, { metodo: "POST" });
        const antes1 = await jaDesfeitas(m, "b", contaBia, zeca.hubId);
        const tentativa = await m.ligarPeloHub(nav, zeca, "b");
        const barreira1 = await barreira(m, "b", contaBia, zeca.hubId, antes1, tentativa.texto, voltouAoSistema(tentativa, "b"));
        await m.esperarSuspensao("b", contaBia);
        const idsBia = m.identidadesHubNoBanco("b", contaBia);
        const biaVolta = await m.entrarPeloHub(new Navegador(), bia, "b");
        const biaVoltou = m.entrouNoSistema(biaVolta, "b") && biaVolta.texto.includes(`registro de ${bia.nick}`);

        // (2) a identidade da Bia, que já é da conta dela, numa segunda conta (a do Quim, com ligação pendente)
        const nav2 = new Navegador();
        await m.entrarAntigo(nav2, quim, "b");
        await m.entrarNoHub(nav2, bia.nick, bia.senha); // no Hub, quem está logada é a Bia
        const antes2 = await jaDesfeitas(m, "b", quim.conta.b!.id, bia.hubId);
        const repetida = await m.ligarPeloHub(nav2, bia, "b");
        const idsQuimDepoisDaRepetida = m.identidadesHubNoBanco("b", quim.conta.b!.id);
        const barreira2 = await barreira(m, "b", quim.conta.b!.id, bia.hubId, antes2, repetida.texto, voltouAoSistema(repetida, "b"));
        await m.esperarSuspensao("b", quim.conta.b!.id);
        const idsBiaDepoisDaRepetida = m.identidadesHubNoBanco("b", contaBia);
        // Controle: pelo mesmo caminho, a pessoa certa liga.
        await nav2.ir(`${urlWeb("hub")}/sair`, { metodo: "POST" });
        await m.entrarAntigo(nav2, quim, "b");
        const certa = await m.ligarPeloHub(nav2, quim, "b");
        const idsQuim = m.identidadesHubNoBanco("b", quim.conta.b!.id);

        const evidencia = {
          gatilhoEmAuthIdentities: m.gatilhoInstalado("b"),
          segundaIdentidadeNaContaDaBia: { controleBiaEntrou: m.entrouNoSistema(controleBia, "b"), tentativa: tentativa.status, entrou: m.entrouNoSistema(tentativa, "b"), ...barreira1, identidadesDaConta: idsBia.length, biaVoltouAEntrarELer: biaVoltou },
          mesmaIdentidadeEmDuasContas: { tentativa: repetida.status, entrou: m.entrouNoSistema(repetida, "b"), ...barreira2, identidadesNaSegundaConta: idsQuimDepoisDaRepetida.length, aIdentidadeContinuaNaContaDaDona: idsBiaDepoisDaRepetida.includes(bia.hubId), controlePessoaCertaLigou: m.entrouNoSistema(certa, "b"), identidadesDepoisDoControle: idsQuim.length },
          contaSemPendencia: { loginAntigo: semPendencia.status },
        };
        const controles = m.entrouNoSistema(controleBia, "b") && m.entrouNoSistema(certa, "b") && idsQuim.length === 1 && idsQuim[0] === quim.hubId && semPendencia.status < 500;
        const primeira = !m.entrouNoSistema(tentativa, "b") && idsBia.length === 1 && idsBia[0] === bia.hubId && biaVoltou;
        const segunda = !m.entrouNoSistema(repetida, "b") && idsQuimDepoisDaRepetida.length === 0 && idsBiaDepoisDaRepetida.includes(bia.hubId);
        if (!controles) reg("3g", { estado: "erro", evidencia, motivo: "um controle falhou: a Bia não entrou, a pessoa certa não conseguiu ligar pelo mesmo caminho, ou o login da conta sem pendência deu erro do servidor; as recusas não provam nada" });
        else if (!primeira || !segunda || semPendencia.ok) reg("3g", { estado: "falhou", evidencia, motivo: "uma conta ficou com duas identidades do Hub, a mesma identidade ficou em duas contas, a dona ficou de fora, ou uma conta sem pendência conseguiu sessão" });
        // Só "passou" com a prova de COMO cada ligação foi barrada: recusa explícita do Auth com o motivo
        // conferido, recusa do banco conferida, ou ligação feita e desfeita. Sem isso, o caso não testou nada.
        else if (!barreira1.provada || !barreira2.provada) reg("3g", { estado: "erro", evidencia, motivo: "as duas ligações não ficaram de pé, mas falta a prova de como foram barradas (recusa explícita com motivo, ou ligação feita e desfeita)" });
        else reg("3g", { estado: "passou", evidencia });
      }

      // 3h: uma conta com ligação pendente entra pela exceção e pede a ligação DIRETO ao Auth do sistema,
      // sem a página, logando no Hub como uma pessoa que não é a prevista. A página não participa.
      // Proteção: o banco do sistema não aceita a identidade (gatilho) ou, sem o gatilho, não emite token
      // com ela na conta e a faxina a remove; em nenhum dos dois a pessoa certa fica travada de vez.
      {
        const rui = await m.semearPessoa("rui_teste", { b: "existente" });
        await pendenciaDe(rui);
        const conta = rui.conta.b!;
        const excecao = await m.sis.b.auth.senha(conta.email, conta.senha);
        if (!excecao.ok) throw new Error("a conta do caso 3h não conseguiu sessão pela exceção da primeira ligação");
        const navZeca = new Navegador();
        await m.entrarNoHub(navZeca, zeca.nick, zeca.senha);
        const antes = await jaDesfeitas(m, "b", conta.id, zeca.hubId);
        const lig = await m.ligarDiretoNoAuth(navZeca, "b", excecao.corpo.access_token);
        const nasceu = m.identidadesHubNoBanco("b", conta.id).includes(zeca.hubId);
        const lerCom = async (tk: string) => ({
          registros: (await m.lerNaApi("b", tk)).length,
          perfis: await m.contarNaApi("b", tk, "perfis", "nick"),
          tabelaSemTrava: (await m.lerNaApi("b", tk, "linha_de_base")).length, // controle: o token é de verdade
        });
        const leituras = await lerCom(excecao.corpo.access_token);
        const leiturasDoTokenNovo = lig.acesso ? await lerCom(lig.acesso) : null;
        // Quanto tempo a identidade errada fica na conta, e quanto a pessoa certa fica sem poder começar.
        const erradaSaiuEmS = await m.esperar(() => !m.identidadesHubNoBanco("b", conta.id).includes(zeca.hubId), 90, 3);
        const certaPodeComecarEmS = await m.esperar(async () => (await m.sis.b.auth.senha(conta.email, conta.senha)).ok, 30, 3);
        const comoFoiBarrada = await barreira(m, "b", conta.id, zeca.hubId, antes, lig.corpo, lig.fim === `${urlWeb("b")}/auth/retorno`);
        const suspensaPorS = await m.esperarSuspensao("b", conta.id);
        // A pessoa errada tenta também pela página.
        const vZeca = await m.entrarPeloHub(new Navegador(), zeca, "b");
        // Recuperação (e controle): a pessoa certa entra pelo login antigo, liga e lê.
        const navRui = new Navegador();
        await m.entrarAntigo(navRui, rui, "b");
        const vRui = await m.ligarPeloHub(navRui, rui, "b");
        const recuperou = m.entrouNoSistema(vRui, "b") && vRui.texto.includes(`registro de ${rui.nick}`);
        const idsNoFim = m.identidadesHubNoBanco("b", conta.id);

        const evidencia = {
          gatilhoEmAuthIdentities: m.gatilhoInstalado("b"),
          ligacaoDireta: { status: lig.status, oAuthChegouADarCodigo: lig.veioCodigo, obteveToken: lig.acesso !== null, identidadeErradaNasceuNaConta: nasceu, ...comoFoiBarrada },
          leiturasComOTokenDaExcecao: leituras,
          leiturasComOTokenDaLigacao: leiturasDoTokenNovo ?? "não saiu token",
          identidadeErradaSaiuEmS: erradaSaiuEmS,
          pessoaCertaPodeComecarEmS: certaPodeComecarEmS,
          entradaPeloHubSuspensaPorS: suspensaPorS,
          entradaDaPessoaErradaPelaPagina: { status: vZeca.status, entrou: m.entrouNoSistema(vZeca, "b") },
          identidadesNoFim: idsNoFim.length,
          pessoaCertaLigouELeu: recuperou,
          contaSemPendencia: { loginAntigo: semPendencia.status },
        };
        const leuAlgo = leituras.registros > 0 || leituras.perfis > 0 || (leiturasDoTokenNovo !== null && (leiturasDoTokenNovo.registros > 0 || leiturasDoTokenNovo.perfis > 0));
        const fimCerto = idsNoFim.length === 1 && idsNoFim[0] === rui.hubId;
        if (leituras.tabelaSemTrava !== 1 || !recuperou || semPendencia.status >= 500) reg("3h", { estado: "erro", evidencia, motivo: "um controle falhou: o token da exceção não leu nem a tabela sem trava, a pessoa certa não conseguiu ligar e ler no fim, ou o login da conta sem pendência deu erro do servidor" });
        else if (leuAlgo || lig.acesso !== null || m.entrouNoSistema(vZeca, "b") || semPendencia.ok || erradaSaiuEmS === null || certaPodeComecarEmS === null || !fimCerto) reg("3h", { estado: "falhou", evidencia, motivo: "com a ligação pedida direto na API, saiu token ou alguém leu dado da conta, a pessoa errada entrou pela página, uma conta sem pendência conseguiu sessão, ou a identidade errada ficou na conta e travou a pessoa certa" });
        else if (!comoFoiBarrada.provada) reg("3h", { estado: "erro", evidencia, motivo: "nada foi lido e nada sobrou, mas falta a prova de como a ligação errada foi barrada (recusa explícita com motivo, ou ligação feita e desfeita)" });
        else reg("3h", { estado: "passou", evidencia });
      }

      // 3b.sessao: a sessão da primeira ligação não vira sessão completa. Quem tem a senha antiga abre a
      // sessão da exceção e ESPERA; a dona liga a conta; a sessão parada tenta renovar e ler.
      // Proteção: o gancho só devolve a marca à sessão que nasceu com ela, e a trava só lê para sessão
      // registrada. Sem isso, a renovação sairia com a marca da dona.
      try {
        const sara = await m.semearPessoa("sara_teste", { b: "existente" });
        await pendenciaDe(sara);
        const conta = sara.conta.b!;
        const parada = await m.sis.b.auth.senha(conta.email, conta.senha);
        if (!parada.ok) throw new Error("a conta do caso não conseguiu sessão pela exceção da primeira ligação");
        const antes = await m.sis.b.auth.renovar(parada.corpo.refresh_token); // controle: antes da ligação, ela renova
        const renovacao = antes.ok ? antes.corpo.refresh_token : parada.corpo.refresh_token;
        const tokenParado = antes.ok ? antes.corpo.access_token : parada.corpo.access_token;
        const nav = new Navegador();
        await m.entrarAntigo(nav, sara, "b");
        const ligou = await m.ligarPeloHub(nav, sara, "b");
        const donaLigouELeu = m.entrouNoSistema(ligou, "b") && ligou.texto.includes(`registro de ${sara.nick}`);
        const depois = await m.sis.b.auth.renovar(renovacao);
        const comOTokenParado = { registros: (await m.lerNaApi("b", tokenParado)).length, tabelaSemTrava: (await m.lerNaApi("b", tokenParado, "linha_de_base")).length };
        const comOTokenRenovado = depois.ok ? { registros: (await m.lerNaApi("b", depois.corpo.access_token)).length, perfis: await m.contarNaApi("b", depois.corpo.access_token, "perfis", "nick") } : null;
        const evidencia = {
          controleRenovavaAntesDaLigacao: antes.status,
          donaLigouELeu,
          renovacaoDaSessaoParadaDepoisDaLigacao: { status: depois.status, corpo: depois.ok ? "" : JSON.stringify(depois.corpo).slice(0, 200) },
          comOTokenParado,
          comOTokenRenovado: comOTokenRenovado ?? "não renovou",
        };
        if (!antes.ok || !donaLigouELeu || comOTokenParado.tabelaSemTrava !== 1) reg("3b.sessao", { estado: "erro", evidencia, motivo: "um controle falhou: a sessão da exceção não renovava antes da ligação, a dona não ligou e leu, ou o token parado não leu nem a tabela sem trava" });
        else if (depois.ok || comOTokenParado.registros > 0) reg("3b.sessao", { estado: "falhou", evidencia, motivo: "a sessão aberta pela exceção da primeira ligação continuou depois que a conta ligou: renovou, ou leu dado da conta" });
        else if (depois.status >= 500) reg("3b.sessao", { estado: "erro", evidencia, motivo: "a renovação respondeu com erro do servidor: isso não é recusa" });
        else reg("3b.sessao", { estado: "passou", evidencia });
      } catch (e) {
        reg("3b.sessao", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
      }

      // 3.troca: o time tira a conta de uma pessoa e dá a outra. O sistema tem de passar a esperar a nova,
      // a anterior perde a sessão e a entrada, a nova liga e lê, e um aviso antigo da anterior não desfaz.
      // Sem a correção, o sistema seguia esperando a anterior e o aviso da nova contava como entregue.
      try {
        const tino = await m.semearPessoa("tino_teste", { b: "existente" });
        await pendenciaDe(tino);
        const conta = tino.conta.b!;
        const navT = new Navegador();
        await m.entrarAntigo(navT, tino, "b");
        const vT = await m.ligarPeloHub(navT, tino, "b");
        const anteriorLia = m.entrouNoSistema(vT, "b") && vT.texto.includes(`registro de ${tino.nick}`);
        const tk = await navT.ir(`${urlWeb("b")}/__teste/token`, { cabecalhos: { "x-chave-local": m.seg.chaveSistema.b } });
        const tokenDaAnterior = tk.status === 200 ? ((JSON.parse(tk.texto) as { access_token: string | null }).access_token ?? null) : null;

        const ugo = await cadastrar(m, "ugo_teste");
        await m.conceder(ugo, "b");
        const apagou = await m.time("/equipe/ligacoes/apagar", { pessoa_id: tino.hubId, sistema: "b" });
        const deu = await m.time("/equipe/ligacoes", { pessoa_id: ugo.hubId, sistema: "b", conta_ref: conta.id });
        const trocouEmS = await m.esperar(() => m.esperadoNoSistema("b", conta.id) === ugo.hubId, 40, 2);
        const anteriorDepois = tokenDaAnterior ? { registros: (await m.lerNaApi("b", tokenDaAnterior)).length, tabelaSemTrava: (await m.lerNaApi("b", tokenDaAnterior, "linha_de_base")).length } : null;
        const vAnterior = await m.entrarPeloHub(new Navegador(), tino, "b");

        ugo.conta.b = conta; // a conta é a mesma, com a senha antiga de lá
        const suspensaPorS = trocouEmS === null ? 0 : await m.esperarSuspensao("b", conta.id);
        const navU = new Navegador();
        await m.entrarAntigo(navU, ugo, "b");
        const vU = await m.ligarPeloHub(navU, ugo, "b");
        const novaLigouELeu = m.entrouNoSistema(vU, "b") && vU.texto.includes(`registro de ${tino.nick}`);

        const re = await m.time<{ reabertos?: number }>("/__teste/reentregar", { pessoa_id: tino.hubId, sistema: "b" });
        await dormir(8);
        const esperadoNoFim = m.esperadoNoSistema("b", conta.id);
        const idsNoFim = m.identidadesHubNoBanco("b", conta.id);
        const evidencia = {
          controleAnteriorLia: anteriorLia,
          apagarALigacaoDaAnterior: apagou.status,
          darAContaANova: deu.status,
          sistemaPassouAEsperarANovaEmS: trocouEmS,
          tokenDaAnteriorDepoisDaTroca: anteriorDepois ?? "sem token",
          anteriorTentouEntrarPeloHub: { status: vAnterior.status, entrou: m.entrouNoSistema(vAnterior, "b") },
          entradaPeloHubSuspensaPorS: suspensaPorS,
          novaLigouELeu,
          avisoAntigoDaAnteriorReaberto: re.corpo.reabertos ?? 0,
          sistemaEsperaANovaNoFim: esperadoNoFim === ugo.hubId,
          identidadesDoHubNaContaNoFim: idsNoFim.length,
        };
        if (!anteriorLia || anteriorDepois === null || anteriorDepois.tabelaSemTrava !== 1 || apagou.status !== 200 || deu.status !== 201) reg("3.troca", { estado: "erro", evidencia, motivo: "um controle ou o preparo falhou: a pessoa anterior não lia antes, o token dela não leu nem a tabela sem trava, ou o time não conseguiu apagar e refazer a ligação no Hub" });
        else if (trocouEmS === null || anteriorDepois.registros > 0 || m.entrouNoSistema(vAnterior, "b") || !novaLigouELeu || esperadoNoFim !== ugo.hubId || idsNoFim.length !== 1 || idsNoFim[0] !== ugo.hubId) reg("3.troca", { estado: "falhou", evidencia, motivo: "a conta ficou presa à pessoa anterior, a anterior continuou lendo ou entrando, a nova não conseguiu ligar e ler, ou um aviso antigo desfez a troca" });
        else reg("3.troca", { estado: "passou", evidencia });
      } catch (e) {
        reg("3.troca", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
      }

      // 3.credencial: quem tem a senha antiga abre a sessão da primeira ligação e tenta trocar a senha e o
      // e-mail da conta, antes e depois de a dona ligar. Proteção: a guarda em auth.users. Sem ela, ele fica
      // com a conta e a dona perde a reserva. Controle: a dona, dentro pelo Hub, troca pelo mesmo caminho.
      try {
        const wanda = await m.semearPessoa("wanda_teste", { b: "existente" });
        await pendenciaDe(wanda);
        const conta = wanda.conta.b!;
        const original = m.senhaNoBanco("b", conta.id);
        const tentar = async (tk: string, corpo: Record<string, unknown>): Promise<Troca> => {
          const r = await m.sis.b.auth.atualizar(tk, corpo);
          return { ok: r.ok, status: r.status, recusa: r.ok ? "" : JSON.stringify(r.corpo).slice(0, 250) };
        };
        const deFora = await m.sis.b.auth.senha(conta.email, conta.senha);
        if (!deFora.ok) throw new Error("a conta do caso não conseguiu sessão pela exceção da primeira ligação");
        const antesDeLigar = { senha: await tentar(deFora.corpo.access_token, { password: segredoAleatorio(18) }), email: await tentar(deFora.corpo.access_token, { email: "de_fora@exemplo.test" }) };
        const bancoRecusa = m.bancoRecusaTrocaDeSenha("b", conta.id);
        await m.fazerPrimeiraLigacao(wanda, "b");
        const depoisDeLigar = await tentar(deFora.corpo.access_token, { password: segredoAleatorio(18) });
        const senhaIntacta = m.senhaNoBanco("b", conta.id) === original;
        const dona = await m.sessaoNoSistema(wanda, "b");
        const donaLogoDepois = await tentar(dona.acesso, { password: segredoAleatorio(18) }); // a folga de 2 minutos vale para ela também
        m.vencerTravaDaSenha("b", conta.id);
        const nova = segredoAleatorio(18);
        // Direto no sistema, nem a dona troca mais, passada a trava: a senha é uma só, e é trocada no Hub.
        const donaDireto = await tentar(dona.acesso, { password: segredoAleatorio(18) });
        const pelaPagina = await m.trocarSenhaNoHub(dona.nav, wanda, nova);
        const chegouEmS = await m.esperar(() => m.senhaNoBanco("b", conta.id) !== original, 30, 1);
        const donaTrocou = pelaPagina && chegouEmS !== null && m.mesmaSenhaNosDois(wanda, "b");
        // A reserva não pode quebrar: com ela ligada, a senha nova abre e a antiga não; e ninguém troca senha.
        let reserva = { comANova: false, comAAntiga: false, trocaComAReservaLigada: null as Troca | null };
        await m.local("b", "/local/reserva", { ligado: true, horas: 1 });
        try {
          const pelaReserva = await m.sis.b.auth.senha(conta.email, nova);
          reserva = { comANova: pelaReserva.ok, comAAntiga: (await m.sis.b.auth.senha(conta.email, conta.senha)).ok, trocaComAReservaLigada: pelaReserva.ok ? await tentar(pelaReserva.corpo.access_token, { password: segredoAleatorio(18) }) : null };
        } finally {
          await m.local("b", "/local/reserva", { ligado: false });
        }
        const tentativas = [antesDeLigar.senha, antesDeLigar.email, depoisDeLigar, donaLogoDepois, donaDireto, ...(reserva.trocaComAReservaLigada ? [reserva.trocaComAReservaLigada] : [])];
        reg("3.credencial", {
          ...vereditoDaCredencial({ tentativas, senhaIntacta, bancoRecusa, donaTrocou, reservaComASenhaNova: reserva.comANova, reservaComASenhaAntiga: reserva.comAAntiga }),
          evidencia: { antesDeLigar, oBancoAceitariaATroca: bancoRecusa, depoisDeADonaLigar: depoisDeLigar, senhaIntacta, donaNosPrimeiros2Minutos: donaLogoDepois, donaDiretoNoSistema: donaDireto, controleDonaTrocouNoHub: { pelaPagina, chegouEmS, iguaisNosDois: donaTrocou }, reserva, relogioAdiantado: "a trava de 2 minutos depois da primeira ligação foi vencida pelo teste" },
        });
      } catch (e) {
        reg("3.credencial", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
      }

      // 3.renovacao: nos outros casos, a sessão recusada já tinha sido apagada do Auth, então quem recusava
      // era ele. Aqui ela continua lá e sai só do registro do sistema: quem tem de recusar é o gancho.
      try {
        const xenia = await m.semearPessoa("xenia_teste", { b: "existente" });
        await m.fazerPrimeiraLigacao(xenia, "b");
        const s = await m.sessaoNoSistema(xenia, "b");
        const antes = await m.sis.b.auth.renovar(s.renovacao); // controle
        if (!antes.ok) throw new Error(`o controle falhou: a sessão não renovava antes de sair do registro (${antes.status})`);
        const liaAntes = await m.bancoEntrega("b", antes.corpo.access_token);
        const sessao = sessaoDoToken(antes.corpo.access_token);
        m.sql("b", `delete from public.hub_sessao where session_id = ${Mundo.uuid(sessao)}`);
        const depois = await m.sis.b.auth.renovar(antes.corpo.refresh_token);
        const corpo = depois.ok ? "" : JSON.stringify(depois.corpo).slice(0, 250);
        const continuaNoAuth = m.sessaoExisteNoAuth("b", sessao);
        const comOToken = { registros: (await m.lerNaApi("b", antes.corpo.access_token)).length, tabelaSemTrava: (await m.lerNaApi("b", antes.corpo.access_token, "linha_de_base")).length };
        const evidencia = { controleRenovava: antes.status, controleLia: liaAntes, aSessaoContinuaNoAuth: continuaNoAuth, renovacao: { status: depois.status, corpo }, comOTokenQueJaExistia: comOToken };
        if (depois.ok || comOToken.registros > 0) reg("3.renovacao", { estado: "falhou", evidencia, motivo: "a sessão fora do registro renovou, ou o token dela leu tabela com trava" });
        else if (!liaAntes || comOToken.tabelaSemTrava !== 1 || !continuaNoAuth || depois.status >= 500 || !corpo.includes(MSG_S2_SESSAO_ENCERRADA)) reg("3.renovacao", { estado: "erro", evidencia, motivo: "a renovação foi recusada, mas falta um controle ou a mensagem do gancho: não dá para afirmar que foi ele que recusou" });
        else reg("3.renovacao", { estado: "passou", evidencia });
      } catch (e) {
        reg("3.renovacao", { estado: "erro", motivo: `o caso parou: ${mensagem(e)}` });
      }
    },
  },
  {
    // Só no modo padrão: desliga os gatilhos do Sistema B por alguns segundos e mostra a entrada parar.
    nome: "3 · falhar fechado",
    precisaProvedor: true,
    previstos: [c("3.fecha", 3, false, "Sem os gatilhos, o sistema para a entrada pelo Hub; quem está dentro e a reserva continuam; na volta, reabre sozinho")],
    async rodar(m, reg) {
      const bia = m.pessoa("bia_teste");
      const nova = await m.semearPessoa("yara_teste", { b: "existente" }); // primeira ligação ainda por fazer
      const conta = nova.conta.b!;
      const entrar = async () => {
        const nav = new Navegador();
        await m.entrarNoHub(nav, bia.nick, bia.senha);
        const t = await m.tokenDiretoNoAuth(nav, "b");
        return { deuToken: t.acesso !== null, status: t.status, recusa: t.corpo, leu: t.acesso ? await m.bancoEntrega("b", t.acesso) : false };
      };
      const antes = await entrar(); // controle
      // Controle da primeira ligação: com a proteção de pé, o login antigo desta conta é aceito. A pendência só
      // nasce com o aviso da concessão; sem esperar por ela, a recusa lá embaixo seria a comum ("Entre pelo Hub").
      if ((await m.esperar(() => m.temPendencia("b", conta.id), 20)) === null) throw new Error("a pendência da primeira ligação de yara_teste não nasceu");
      const primeiraAntes = await m.sis.b.auth.senha(conta.email, conta.senha);
      if (primeiraAntes.ok) await m.sis.b.auth.sair(primeiraAntes.corpo.access_token);
      const dentro = await m.sessaoNoSistema(bia, "b");
      const situacao: Record<string, string> = {};
      let desligado: Record<string, unknown> = {};
      let recusas: { deuToken: boolean; status: number; recusa: string }[] = [];
      let dentroLe = false;
      let dentroRenova = false;
      let reservaAbre = false;
      let voltou: number | null = null;
      try {
        m.mudarGatilhos("b", false);
        situacao.comGatilhosDesligados = m.medirModo("b").situacao;
        const direto = await entrar();
        const pagina = await m.entrarPeloHub(new Navegador(), bia, "b");
        const primeira = await m.sis.b.auth.senha(conta.email, conta.senha);
        dentroLe = await m.bancoEntrega("b", dentro.acesso);
        dentroRenova = (await m.sis.b.auth.renovar(dentro.renovacao)).ok;
        await m.local("b", "/local/reserva", { ligado: true, horas: 1 });
        try {
          reservaAbre = (await m.sis.b.auth.senha(bia.conta.b!.email, bia.conta.b!.senha)).ok;
        } finally {
          await m.local("b", "/local/reserva", { ligado: false });
        }
        recusas = [direto, { deuToken: m.entrouNoSistema(pagina, "b"), status: pagina.status, recusa: motivoDaPagina(pagina.texto) ?? "" }, { deuToken: primeira.ok, status: primeira.status, recusa: primeira.ok ? "" : JSON.stringify(primeira.corpo) }];
        desligado = { diretoNoAuth: recusas[0], pelaPagina: recusas[1], primeiraLigacao: recusas[2], quemEstavaDentro: { le: dentroLe, renova: dentroRenova }, reservaAbre };

        // Religado: o banco percebe que o gatilho mudou e segura a entrada até um código conseguido na queda
        // ter vencido. O vigia do servidor registra a volta sozinho (até 30 s).
        m.mudarGatilhos("b", true);
        situacao.logoDepoisDeReligar = m.medirModo("b").situacao;
        recusas.push(await entrar());
        voltou = await m.esperar(() => m.medirModo("b").situacao === "voltou_ha_pouco", 60, 3);
        recusas.push(await entrar());
        desligado.logoDepoisDeReligar = recusas[3];
        desligado.comAVoltaRegistrada = recusas[4];
      } finally {
        m.mudarGatilhos("b", true);
        m.adiantarAVolta("b");
      }
      situacao.noFim = m.medirModo("b").situacao;
      const depois = await entrar(); // controle: a mesma entrada volta a funcionar
      const evidencia = { controleAntes: antes, primeiraLigacaoAntes: primeiraAntes.status, situacao, ...desligado, oVigiaRegistrouAVoltaEmS: voltou, controleDepois: depois, relogioAdiantado: "os 6 minutos de espera depois da volta foram adiantados pelo teste" };
      if (recusas.some((r) => r.deuToken)) reg("3.fecha", { estado: "falhou", evidencia, motivo: "com a proteção desligada ou recém-voltada, saiu token pela entrada do Hub ou pela primeira ligação" });
      else if (!antes.leu || !primeiraAntes.ok || !depois.leu) reg("3.fecha", { estado: "erro", evidencia, motivo: "um controle falhou: a mesma entrada não funcionava antes, ou não voltou a funcionar com a proteção de pé" });
      else if (recusas.length < 5 || recusas.some((r) => r.status >= 500 || !r.recusa.includes(MSG_S2_SEM_PROTECAO))) reg("3.fecha", { estado: "erro", evidencia, motivo: "a entrada foi recusada, mas alguma recusa não traz a mensagem do gancho: não dá para afirmar que foi o falhar fechado" });
      else if (!dentroLe || !dentroRenova || !reservaAbre || voltou === null) reg("3.fecha", { estado: "falhou", evidencia, motivo: "a entrada parou, mas quem estava dentro caiu, a reserva não abriu, ou o sistema não percebeu a volta dos gatilhos" });
      else reg("3.fecha", { estado: "passou", evidencia });
    },
  },
  {
    // Só no modo sem-gatilho: a identidade errada nasce de verdade, e cada defesa de trás é vista agindo.
    nome: "3 · as defesas de trás, uma a uma",
    precisaProvedor: true,
    modos: ["sem-gatilho"],
    previstos: [
      c("3.tras.entrada", 3, false, "Com a identidade errada na conta, o gancho recusa a entrada na hora"),
      c("3.tras.faxina", 3, false, "A faxina tira a identidade errada, deixa a certa, e a dona volta a ler"),
      c("3.tras.codigo", 3, false, "O código que a pessoa errada guardou é apagado com a identidade dela"),
      c("3.tras.suspensao", 3, false, "Depois da faxina, a entrada pelo Hub na conta fica suspensa e volta sozinha"),
    ],
    async rodar(m, reg) {
      const vera = await m.semearPessoa("vera_teste", { b: "existente" });
      const walter = await m.semearPessoa("walter_teste", { b: "existente" }); // a pessoa errada: conta comum no Hub
      const conta = vera.conta.b!.id;
      // O aviso da concessão do Walter tira a identidade dele de qualquer outra conta. Se chegasse no meio do
      // caso, suspenderia a conta da Vera e a recusa medida seria outra. A pendência dele mostra que já chegou.
      if ((await m.esperar(() => m.temPendencia("b", walter.conta.b!.id), 20)) === null) throw new Error("a pendência da primeira ligação de walter_teste não nasceu");
      // São dois avisos (ligação e concessão), e a pendência pode nascer já no primeiro. Com um deles ainda na
      // fila, quem tiraria a identidade errada seria o aviso, e não a faxina, que é o que se mede aqui.
      const naFila = () => m.sql("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(walter.hubId)} and sistema_id = 'b' and entregue_em is null`)[0]?.[0];
      if ((await m.esperar(() => naFila() === "0", 30)) === null) throw new Error("os avisos de walter_teste não foram entregues");
      await m.fazerPrimeiraLigacao(vera, "b");
      const dona = await m.sessaoNoSistema(vera, "b");
      const donaLiaAntes = await m.bancoEntrega("b", dona.acesso);
      const navW = new Navegador();
      await m.entrarNoHub(navW, walter.nick, walter.senha);
      const naConta = () => m.identidadesHubNoBanco("b", conta).includes(walter.hubId);
      const resumir = (t: TentativaDireta | null) => (t ? { deuToken: t.acesso !== null, status: t.status, recusa: t.corpo } : null);

      // A faxina passa a cada 30 s. Se ela cair entre a ligação e a troca do código, repete (até 3 vezes).
      // A saída da identidade suspende a conta: sem esperar, a repetição só veria a recusa da suspensão.
      let desfeitasAntes = 0;
      let guardado: Awaited<ReturnType<Mundo["codigoDeLigacaoDireta"]>> | null = null;
      let nasceu = false;
      let codigosAntes = 0;
      let naHora: TentativaDireta | null = null;
      let aindaLa = false;
      for (let i = 0; i < 3 && !aindaLa; i++) {
        if (i > 0) await m.esperarSuspensao("b", conta);
        desfeitasAntes = await jaDesfeitas(m, "b", conta, walter.hubId);
        guardado = await m.codigoDeLigacaoDireta(navW, "b", dona.acesso);
        nasceu = naConta();
        codigosAntes = m.codigosPendentes("b", conta);
        naHora = guardado.codigo ? await m.trocarCodigoGuardado("b", guardado.codigo, guardado.verificador) : null;
        aindaLa = naConta();
      }
      const donaLeu = await m.bancoEntrega("b", dona.acesso);
      const donaLeuComAErrada = donaLeu && naConta(); // conferido depois de ler: a leitura foi com a errada lá
      const erradaSaiuEmS = await m.esperar(() => !naConta(), 60, 2);
      const codigosDepois = m.codigosPendentes("b", conta);
      const depois = guardado?.codigo ? await m.trocarCodigoGuardado("b", guardado.codigo, guardado.verificador) : null;
      const certaFicou = m.identidadesHubNoBanco("b", conta).includes(vera.hubId);
      const donaVoltouALer = await m.bancoEntrega("b", dona.acesso);
      const navV = new Navegador();
      await m.entrarNoHub(navV, vera.nick, vera.senha);
      const suspensaPorS = m.suspensaoRestanteS("b", conta);
      const naSuspensao = await m.tokenDiretoNoAuth(navV, "b");
      await m.esperarSuspensao("b", conta);
      const livre = await m.tokenDiretoNoAuth(navV, "b");
      const medicoes: Medicoes = {
        donaLiaAntes,
        donaEntraDepois: livre.acesso ? await m.bancoEntrega("b", livre.acesso) : false,
        identidadeErradaNasceu: nasceu,
        identidadeAindaLaNaTroca: aindaLa,
        trocaNaHora: resumir(naHora),
        donaLeuComAErradaNaConta: donaLeuComAErrada,
        erradaSaiuEmS,
        desfeitasPeloSistema: (await jaDesfeitas(m, "b", conta, walter.hubId)) - desfeitasAntes,
        certaFicou,
        donaVoltouALer,
        codigosAntes,
        codigosDepois,
        trocaDepois: resumir(depois),
        naSuspensao: { ...resumir(naSuspensao)!, veioCodigo: naSuspensao.veioCodigo },
      };
      const v = vereditoDasDefesas(medicoes);
      const evidencia = { ...medicoes, suspensaPorS };
      reg("3.tras.entrada", { ...v.entrada, evidencia });
      reg("3.tras.faxina", { ...v.faxina, evidencia });
      reg("3.tras.codigo", { ...v.codigo, evidencia });
      reg("3.tras.suspensao", { ...v.suspensao, evidencia });
    },
  },

  // -------------------------------------------------------------------------- a convivência dos dois logins
  {
    // Só no modo padrão, no Sistema A. A senha nova é criada pela página do Hub, que a manda ao sistema.
    nome: "3 · convivência dos dois logins e volta atrás",
    precisaProvedor: true,
    previstos: [
      c("3.convive.fora", 3, false, "Quem não foi liberado usa o login de sempre inteiro e é recusado pelo Hub, sem ligação criada"),
      c("3.convive.virada", 3, false, "A virada: sem a senha nova nada muda; com ela, as sessões antigas acabam e só a senha nova vale"),
      c("3.convive.saida", 3, false, "Sair do grupo: ativa volta ao login de sempre com a senha nova; retirada continua bloqueada"),
      c("3.convive.bloqueio", 3, false, "O bloqueio na conta do Auth recusa senha e renovação sozinho, sem depender do gancho"),
      c("3.convive.nova", 3, false, "Conta criada pelo servidor sem senha: o Auth sorteia uma, e o banco a reconhece como nova"),
      c("3.convive.social", 3, false, "Entrada social própria e Hub não ficam na mesma conta: liberar recusa, e a ligação é recusada dos dois lados"),
      c("3.senha.nova", 3, false, "A senha criada no Hub vale nos dois lugares: a de antes não entra em nenhum, e a reserva abre com a nova"),
      c("3.senha.direta", 3, false, "Trocar a senha direto no Auth, no Hub e no sistema, pela pessoa e pelo administrador, é recusado"),
      c("3.senha.atraso", 3, false, "Com o caminho cortado a troca vale no Hub, o time vê o que falta, e o sistema recebe sozinho quando o caminho volta"),
      c("3.equipe.etapa", 3, false, "Dono sem a segunda etapa não faz nada de equipe; com ela, faz; e quem só tem a senha não liga outro aparelho"),
    ],
    async rodar(m, reg) {
      const s = "a" as const;
      const p = await m.semearPessoa("vilma_teste", { a: "existente" }, { naoVirou: true });
      const conta = p.conta.a!;
      const auth = m.sis.a.auth;
      const ligadas = () => m.identidadesHubNoBanco(s, conta.id).length;
      const novaSenha = segredoAleatorio(18);
      const nav = new Navegador();
      await m.entrarNoHub(nav, p.nick, p.senha);

      // Não liberada. Controle da recusa: a mesma pessoa, pelo mesmo caminho, entra depois da virada (abaixo).
      const antiga = await auth.senha(conta.email, conta.senha);
      const leu = antiga.ok ? (await m.lerNaApi(s, antiga.corpo.access_token)).length : 0;
      const renovou = antiga.ok ? await auth.renovar(antiga.corpo.refresh_token) : null;
      const troca = renovou?.ok ? await auth.atualizar(renovou.corpo.access_token, { password: (conta.senha = segredoAleatorio(18)) }) : null;
      const peloHub = await m.tokenDiretoNoAuth(nav, s);
      const fora = { situacao: m.situacaoDaConta(s, conta.id), login: antiga.status, registros: leu, renovacao: renovou?.status ?? null, trocaDeSenha: troca?.status ?? null, peloHub: { deuToken: peloHub.acesso !== null, status: peloHub.status, recusa: peloHub.corpo }, ligacoes: ligadas() };
      reg("3.convive.fora", veredito(fora.situacao === "nao_liberado" && leu === 1 && renovou?.ok === true && troca?.ok === true && peloHub.acesso === null && fora.ligacoes === 0, fora, "o login de sempre não funcionou inteiro, ou a tentativa pelo Hub deu token ou deixou ligação"));

      // Liberada: entra pelo Hub sem a senha nova (a virada para no meio) e depois com ela.
      const lib = await m.local(s, "/local/grupo/liberar", { user_id: conta.id });
      const aberta = await auth.senha(conta.email, conta.senha);
      if (lib.status !== 200 || !aberta.ok) throw new Error(`a conta não foi liberada (${lib.status}) ou o login de sempre parou (${aberta.status})`);
      const senhaAntes = m.senhaNoBanco(s, conta.id);
      const parou = await m.entrarPeloHub(nav, p, s);
      const noMeio = { pagina: parou.status, motivo: motivoDaPagina(parou.texto), situacao: m.situacaoDaConta(s, conta.id), senhaIntacta: m.senhaNoBanco(s, conta.id) === senhaAntes, sessaoDeSempreLe: await m.bancoEntrega(s, aberta.corpo.access_token), loginDeSempre: (await auth.senha(conta.email, conta.senha)).status };
      const confirmou = (await m.trocarSenhaNoHub(nav, p, novaSenha)) ? m.situacaoDaSenha(p, s) : "a página não trocou";
      const virou = await m.entrarPeloHub(nav, p, s);
      const renovaAntiga = await auth.renovar(aberta.corpo.refresh_token);
      const depois = {
        confirmou,
        entrou: m.entrouNoSistema(virou, s),
        situacao: m.situacaoDaConta(s, conta.id),
        senhaTrocou: m.senhaNoBanco(s, conta.id) !== senhaAntes,
        sessaoDeSempre: { le: await m.bancoEntrega(s, aberta.corpo.access_token), renovacao: renovaAntiga.status, leATabelaSemTrava: await m.bancoEntrega(s, aberta.corpo.access_token, "linha_de_base") },
        loginDireto: { senhaAntiga: (await auth.senha(conta.email, conta.senha)).status, senhaNova: (await auth.senha(conta.email, novaSenha)).status },
      };
      const meioCerto = noMeio.pagina === 403 && noMeio.situacao === "liberado" && noMeio.senhaIntacta && noMeio.sessaoDeSempreLe && noMeio.loginDeSempre === 200;
      const viradaCerta = depois.entrou && depois.situacao === "virou" && depois.senhaTrocou && !depois.sessaoDeSempre.le && !renovaAntiga.ok && depois.loginDireto.senhaAntiga >= 400 && depois.loginDireto.senhaNova >= 400;
      if (!depois.sessaoDeSempre.leATabelaSemTrava) reg("3.convive.virada", { estado: "erro", evidencia: { noMeio, depois }, motivo: "o controle falhou: o token do login de sempre não lê nem a tabela sem trava" });
      else reg("3.convive.virada", veredito(meioCerto && viradaCerta, { noMeio, depois }, "a virada pela metade mudou alguma coisa, ou a inteira não se completou"));

      // Ativa sai do grupo; vira de novo (com outra senha); é retirada no Hub; sai retirada; o time devolve.
      const saiu = await m.local(s, "/local/grupo/tirar", { user_id: conta.id });
      const comNova = await auth.senha(conta.email, novaSenha);
      const saida = { status: saiu.status, resposta: saiu.texto, ligacoes: ligadas(), loginComASenhaNova: comNova.status, registros: comNova.ok ? (await m.lerNaApi(s, comNova.corpo.access_token)).length : 0 };
      await m.esperarSuspensao(s, conta.id);
      await m.local(s, "/local/grupo/liberar", { user_id: conta.id });
      const outraSenha = segredoAleatorio(18);
      if (!(await m.trocarSenhaNoHub(nav, p, outraSenha))) throw new Error("a segunda troca de senha no Hub não aconteceu");
      const revirou = m.entrouNoSistema(await m.entrarPeloHub(nav, p, s), s);
      await m.retirar(p, s);
      const caiu = await m.esperar(() => m.estadoNoSistema(s, conta.id)?.ativo === false, 30);
      const saiuRetirada = await m.local(s, "/local/grupo/tirar", { user_id: conta.id });
      const tentativa = await auth.senha(conta.email, outraSenha);
      const bloqueada = m.bloqueadaNoAuth(s, conta.id);
      const devolveu = await m.local(s, "/local/liberar", { user_id: conta.id });
      const deVolta = await auth.senha(conta.email, outraSenha);
      const retirada = { revirou, caiuEmS: caiu, resposta: saiuRetirada.texto, login: tentativa.status, recusa: tentativa.ok ? "" : JSON.stringify(tentativa.corpo), bloqueadaNoAuth: bloqueada, devolver: devolveu.status, loginDepoisDeDevolver: deVolta.status };
      if (!revirou || caiu === null) reg("3.convive.saida", { estado: "erro", evidencia: { saida, retirada }, motivo: "o preparo falhou: a pessoa não virou de novo, ou a retirada não chegou ao sistema" });
      else reg("3.convive.saida", veredito(saida.ligacoes === 0 && saida.registros === 1 && !tentativa.ok && tentativa.status < 500 && bloqueada && deVolta.ok, { saida, retirada }, "quem saiu ativa não voltou ao login de sempre, ou quem estava retirada entrou, ou não voltou depois de devolvida"));

      // Conta nova pelo aviso de concessão. O fato que o teste em memória só imita: a senha que o Auth sorteia.
      {
        const nova = await m.semearPessoa("nilo_teste", { a: "a_criar" });
        const nasceu = await m.esperar(() => m.sql("hub", `select estado from public.contas_ligadas where pessoa_id = ${Mundo.uuid(nova.hubId)}`)[0]?.[0] === "confirmada", 20);
        const l = m.sql(s, `select id, coalesce(encrypted_password, '') <> '', raw_app_meta_data ? 'hub_criou' from auth.users where email = ${Mundo.lit(nova.email)}`)[0];
        const evidencia = { confirmadaEmS: nasceu, senhaSorteadaPeloAuth: l?.[1] === "t", marcaDeCriacaoSaiu: l?.[2] === "f", situacao: l ? m.situacaoDaConta(s, l[0]!) : "sem conta" };
        reg("3.convive.nova", veredito(nasceu !== null && evidencia.marcaDeCriacaoSaiu && evidencia.situacao === "virou", evidencia, "a conta nova não foi criada, ou o banco não a reconheceu como nova"));
      }

      // Entrada social. Antes da liberação, entre a liberação e a virada, e depois da virada.
      {
        const q = await m.semearPessoa("vito_teste", { a: "existente" }, { naoVirou: true });
        const id = q.conta.a!.id;
        const navQ = new Navegador();
        const liberar = () => m.local(s, "/local/grupo/liberar", { user_id: id });
        const antes = { ligou: m.ligarSocial(s, id), liberar: (await liberar()).status };
        m.tirarSocial(s, id);
        const semSocial = (await liberar()).status; // controle
        const entre = { ligou: m.ligarSocial(s, id), peloHub: (await m.entrarPeloHub(navQ, q, s)).status, ligacoesDoHub: m.identidadesHubNoBanco(s, id).length };
        m.tirarSocial(s, id);
        if (!(await m.trocarSenhaNoHub(navQ, q, segredoAleatorio(18)))) throw new Error("a troca de senha no Hub não aconteceu");
        const virou = m.entrouNoSistema(await m.entrarPeloHub(navQ, q, s), s); // controle: pelo mesmo caminho, sem a social
        const depois = m.ligarSocial(s, id);
        const evidencia = { antesDeLiberar: antes, controleLiberar: semSocial, entreALiberacaoEAVirada: entre, controleVirou: virou, depoisDaVirada: depois };
        if (antes.ligou !== "ligou" || entre.ligou !== "ligou" || semSocial !== 200 || !virou || depois === "erro") reg("3.convive.social", { estado: "erro", evidencia, motivo: "um controle falhou: a entrada social não pôde ser ligada a quem não virou, ou a mesma pessoa não virou sem ela" });
        else reg("3.convive.social", veredito(antes.liberar === 409 && entre.peloHub === 403 && entre.ligacoesDoHub === 0 && depois === "recusou", evidencia, "a conta ficou com o Hub e outra entrada social ao mesmo tempo"));
      }

      // O bloqueio sozinho. Conta que não virou e não está retirada: o gancho a deixaria entrar (é o controle). Só o
      // campo do Auth é posto, por SQL. É o que tem de segurar quando o gancho estiver desligado.
      {
        const s2 = await m.contaNoSistema(s, "zuleica_teste", enderecoInterno("zuleica_teste"), false);
        const antes = await auth.senha(s2.email, s2.senha);
        m.sql(s, `update auth.users set banned_until = now() + interval '100 years' where id = ${Mundo.uuid(s2.id)}`);
        const senha = await auth.senha(s2.email, s2.senha);
        const renovar = antes.ok ? await auth.renovar(antes.corpo.refresh_token) : null;
        m.sql(s, `update auth.users set banned_until = null where id = ${Mundo.uuid(s2.id)}`);
        const livre = await auth.senha(s2.email, s2.senha);
        const evidencia = { controleAntes: antes.status, senha: senha.status, recusa: JSON.stringify(senha.corpo).slice(0, 200), renovacao: renovar?.status ?? null, controleDepois: livre.status };
        if (!antes.ok || !livre.ok || senha.status >= 500 || (renovar !== null && renovar.status >= 500)) reg("3.convive.bloqueio", { estado: "erro", evidencia, motivo: "um controle falhou, ou o Auth respondeu com erro do servidor: isso não é recusa" });
        else reg("3.convive.bloqueio", veredito(!senha.ok && renovar !== null && !renovar.ok, evidencia, "o Auth deixou entrar ou renovar uma conta com o bloqueio posto"));
      }

      // A senha nos dois lugares, com o Auth de verdade nos dois. Em memória, quem confere a senha é a imitação dele.
      {
        const r = await m.semearPessoa("rute_teste", { a: "existente" }, { naoVirou: true });
        const cr = r.conta.a!;
        const navR = new Navegador();
        const [antigaDoHub, antigaDoSistema, nova] = [r.senha, cr.senha, segredoAleatorio(18)];
        await m.entrarNoHub(navR, r.nick, r.senha);
        const lib2 = await m.local(s, "/local/grupo/liberar", { user_id: cr.id });
        const trocou = await m.trocarSenhaNoHub(navR, r, nova);
        const entrou = m.entrouNoSistema(await m.entrarPeloHub(navR, r, s), s);
        const iguais = m.mesmaSenhaNosDois(r, s);
        await m.local(s, "/local/reserva", { ligado: true, horas: 1 });
        let reserva = { nova: 0, antiga: 0 };
        let direto: Record<string, { status: number; recusa: string }> = {};
        const resumo = (x: { ok: boolean; status: number; corpo: unknown }) => ({ status: x.status, recusa: x.ok ? "" : JSON.stringify(x.corpo).slice(0, 250) });
        try {
          const pelaReserva = await auth.senha(cr.email, nova);
          reserva = { nova: pelaReserva.status, antiga: (await auth.senha(cr.email, antigaDoSistema)).status };
          const noHub = await m.hub.auth.senha(r.email, nova);
          if (noHub.ok) direto = { hubPelaPessoa: resumo(await m.hub.auth.atualizar(noHub.corpo.access_token, { password: segredoAleatorio(18) })) };
          if (pelaReserva.ok) direto.sistemaPelaPessoa = resumo(await auth.atualizar(pelaReserva.corpo.access_token, { password: segredoAleatorio(18) }));
        } finally {
          await m.local(s, "/local/reserva", { ligado: false });
        }
        const noHub = { nova: (await m.hub.auth.senha(r.email, nova)).status, antiga: (await m.hub.auth.senha(r.email, antigaDoHub)).status };
        const ev = { liberar: lib2.status, trocou, entrou, iguais, hub: noHub, reserva, situacao: m.situacaoDaSenha(r, s) };
        if (lib2.status !== 200 || !trocou) reg("3.senha.nova", { estado: "erro", evidencia: ev, motivo: "o preparo falhou: a conta não foi liberada, ou a página do Hub não trocou a senha" });
        else reg("3.senha.nova", veredito(entrou && iguais && noHub.nova === 200 && noHub.antiga === 400 && reserva.nova === 200 && reserva.antiga === 400, ev, "a senha nova não entrou em algum dos dois lugares, ou a de antes ainda entrou"));

        // O administrador, com a chave de serviço, como faria o painel. O controle é a própria troca acima, que passou.
        for (const [onde, cliente, id] of [["hub", m.hub.admin, r.hubId], ["sistema", m.sis[s].admin, cr.id]] as const) direto[`${onde}PeloAdministrador`] = resumo(await cliente.mudarUsuario(id, { password: segredoAleatorio(18) }));
        const continuamIguais = m.mesmaSenhaNosDois(r, s);
        const todas = Object.values(direto);
        const evDireta = { direto, continuamIguais };
        if (!trocou || todas.length !== 4 || todas.some((x) => x.status >= 500)) reg("3.senha.direta", { estado: "erro", evidencia: evDireta, motivo: "faltou uma das quatro tentativas, ou o Auth respondeu com erro do servidor: isso não é recusa" });
        else reg("3.senha.direta", veredito(todas.every((x) => x.status === 403) && continuamIguais, evDireta, "uma troca feita por fora passou, ou as duas senhas ficaram diferentes"));

        // Caminho cortado. A pessoa já virou: a troca vale no Hub e o sistema fica para trás até o caminho voltar.
        await m.cortarAvisos(s, true);
        let cortado = { trocou: false, iguais: true, timeVe: false };
        try {
          const t = await m.trocarSenhaNoHub(navR, r, segredoAleatorio(18));
          const lista = await m.equipe.ir(`${urlWeb("hub")}/equipe/senhas`);
          cortado = { trocou: t, iguais: m.mesmaSenhaNosDois(r, s), timeVe: lista.status === 200 && lista.texto.includes(r.nick) };
        } finally {
          await m.cortarAvisos(s, false);
        }
        const chegouEmS = await m.esperar(() => m.mesmaSenhaNosDois(r, s), 90, 2);
        const evAtraso = { cortado, chegouEmS };
        if (!cortado.trocou || cortado.iguais) reg("3.senha.atraso", { estado: "erro", evidencia: evAtraso, motivo: "o preparo falhou: a troca não aconteceu, ou o corte não segurou o envio" });
        else reg("3.senha.atraso", veredito(cortado.timeVe && chegouEmS !== null, evAtraso, "o time não viu a diferença, ou a senha não chegou sozinha em 90 s"));
      }

      // A segunda etapa, com o Auth de verdade: é ele que põe aal no token e o aparelho na sessão.
      {
        const semEtapa = new Navegador();
        await m.entrarNoHub(semEtapa, m.dono.nick, m.dono.senha);
        const senhas = async () => (await semEtapa.ir(`${urlWeb("hub")}/equipe/senhas`)).status;
        const soSenha = await senhas();
        const outroAparelho = await m.ligarSegundaEtapa(semEtapa);
        await m.confirmarSegundaEtapa(semEtapa, m.chaveDoDono);
        const comEtapa = await senhas();
        const sessoes = m.sql("hub", `select count(*) from auth.sessions s join public.fatores_da_equipe f on f.fator_id = s.factor_id where s.user_id = ${Mundo.uuid(m.dono.hubId)} and s.aal::text = 'aal2'`)[0]![0];
        const evidencia = { rotaDoTimeSoComASenha: soSenha, outroAparelhoSoComASenha: outroAparelho.chave === null ? outroAparelho.status : "o Hub deu a chave", rotaDoTimeComOCodigo: comEtapa, sessoesNaSegundaEtapa: Number(sessoes) };
        if (comEtapa !== 200) reg("3.equipe.etapa", { estado: "erro", evidencia, motivo: "o controle falhou: com o código do aparelho, o dono também não abriu a rota do time" });
        else reg("3.equipe.etapa", veredito(soSenha === 403 && outroAparelho.chave === null, evidencia, "a conta do dono agiu como time só com a senha, ou ligou outro aparelho sem o primeiro"));
      }
    },
  },

  // ---------------------------------------------------------------- a senha e a segunda etapa, no que só o Auth prova
  {
    // Só no modo padrão, no Sistema A. Os casos usam o que o Auth de verdade grava e responde: o nível da sessão, o
    // aparelho, a API de administrador que o tira, o formato do embaralhado, e o limite de tentativas dele.
    nome: "3 · a senha e a segunda etapa, segunda leva",
    precisaProvedor: true,
    previstos: [
      c("3.senha.provisoria", 3, false, "O time põe uma provisória: ela só abre a troca, a pessoa é avisada na tela, e a nova chega ao sistema"),
      c("3.senha.restaurada", 3, false, "O sistema volta de uma cópia com a senha de antes: ele percebe, e a do Hub volta sozinha"),
      c("3.senha.criada", 3, false, "A senha escolhida no Hub chega à conta que o Hub mandou criar, e passa a abrir a reserva"),
      c("3.senha.igual", 3, false, "A senha nova não pode ser a que a pessoa já usa no login de sempre do sistema"),
      c("3.equipe.senha", 3, false, "Quem é do time só troca a própria senha com o código do celular; e só ganha papel depois de o dono ver o aparelho"),
      c("3.equipe.celular", 3, false, "Perda do celular: o aparelho sai da conta pela API do Auth, a pessoa sai do time, e o novo só vale autorizado"),
      c("3.equipe.sistema", 3, false, "No sistema, o time só age com o código do celular; só com a senha, não age nem liga outro aparelho"),
      c("3.equipe.limite", 3, false, "Chutar o código do celular direto na API do Auth esbarra no limite de tentativas dele"),
    ],
    async rodar(m, registrar) {
      const { anotar: reg, isolar } = comIsolamento(registrar);
      const s = "a" as const;
      const auth = m.sis.a.auth;
      const hubWeb = urlWeb("hub");
      const paginaDaSenha = (nav: Navegador, p: PessoaTeste, nova: string) => nav.ir(`${hubWeb}/trocar-senha`, { metodo: "POST", formulario: { atual: p.senha, senha: nova, repetir: nova, next: "/" } });
      const iguaisEm = (p: PessoaTeste, limiteS: number) => m.esperar(() => m.mesmaSenhaNosDois(p, s), limiteS, 2);

      const z = await m.semearPessoa("zelia_teste", { a: "existente" });
      await isolar(["3.senha.provisoria"], async () => {
        const deAntes = z.senha;
        const provisoria = segredoAleatorio(18);
        const pos = await m.time("/equipe/senha", { pessoa_id: z.hubId, senha: provisoria });
        const login = { antiga: (await m.hub.auth.senha(z.email, deAntes)).status, provisoria: (await m.hub.auth.senha(z.email, provisoria)).status };
        z.senha = provisoria;
        const direto = await m.codigoDiretoPelaApi(await acessoDoHub(m, z), s); // sem a página, quem segura é o gancho
        const token = direto.codigo ? await m.trocarNoHub(s, direto.codigo, direto.verificador) : null;
        const gancho = token ? recusaDoGancho(token.status, token.texto, MSG_H4_TROCAR_SENHA) : "erro";
        const nav = new Navegador();
        const tela = await m.entrarNoHub(nav, z.nick, provisoria);
        const avisada = tela.texto.includes("A equipe definiu uma senha provisória para você");
        const trocou = await m.trocarSenhaNoHub(nav, z, segredoAleatorio(18));
        const chegouEmS = trocou ? await iguaisEm(z, 60) : null;
        const entrou = m.entrouNoSistema(await m.entrarPeloHub(nav, z, s), s);
        const evidencia = { pos: pos.status, login, tokenComAProvisoria: gancho, avisadaNaTela: avisada, trocou, chegouEmS, entrou };
        if (pos.status !== 200 || !trocou) reg("3.senha.provisoria", { estado: "erro", evidencia, motivo: "o preparo falhou: a provisória não foi posta, ou a pessoa não conseguiu trocá-la" });
        else reg("3.senha.provisoria", veredito(login.antiga === 400 && login.provisoria === 200 && gancho === "recusou" && avisada && chegouEmS !== null && entrou, evidencia, "a de antes ainda entrou, a provisória abriu um sistema, a pessoa não foi avisada, ou a nova não chegou"));
      });

      await isolar(["3.senha.restaurada"], async () => {
        const conta = Mundo.uuid(z.conta.a!.id);
        // A cópia fica no próprio banco: o embaralhado não passa pela prova.
        m.sql(s, `create table public.prova_copia as select u.encrypted_password as h, x.versao as v from auth.users u join public.hub_senha x on x.user_id = u.id where u.id = ${conta}; revoke all on public.prova_copia from anon, authenticated, service_role`);
        const navHub = new Navegador();
        await m.entrarNoHub(navHub, z.nick, z.senha);
        const trocou = await m.trocarSenhaNoHub(navHub, z, segredoAleatorio(18));
        const antesDaCopia = await iguaisEm(z, 60);
        m.sql(s, `begin; select set_config('hub.trocando_senha', '1', true); update auth.users set encrypted_password = (select h from public.prova_copia) where id = ${conta}; commit`);
        m.sql(s, `update public.hub_senha set versao = (select v from public.prova_copia), esperada = (select v from public.prova_copia) where user_id = ${conta}; drop table public.prova_copia; update public.hub_estado set conferido_em = now() - interval '2 hours' where user_id = ${conta}`);
        const voltouAtras = !m.mesmaSenhaNosDois(z, s);
        // O Hub não repete um envio feito há menos de 1 minuto: o teste envelhece o último.
        m.sql("hub", `update public.fila_avisos set entregue_em = entregue_em - interval '2 minutes' where pessoa_id = ${Mundo.uuid(z.hubId)} and tipo = 'senha'`);
        // Ninguém entra nem navega: a troca encerrou as sessões dela. Quem tem de perceber é o vigia, sozinho, por ver que
        // ninguém confere a conta há horas, como fica numa cópia.
        const alcancouEmS = await iguaisEm(z, 90);
        const evidencia = { trocou, iguaisAntesEmS: antesDaCopia, aCopiaDeixouDiferentes: voltouAtras, idadeDaCopia: "2 horas (posta pelo teste)", alcancouEmS };
        if (!trocou || antesDaCopia === null || !voltouAtras) reg("3.senha.restaurada", { estado: "erro", evidencia, motivo: "o preparo falhou: a cópia não deixou o sistema com a senha de antes" });
        else reg("3.senha.restaurada", veredito(alcancouEmS !== null, evidencia, "o sistema restaurado continuou com a senha de antes"));
      });

      await isolar(["3.senha.criada"], async () => {
        const y = await m.semearPessoa("yuri_teste", { a: "a_criar" });
        const nasceu = await m.esperar(() => m.sql("hub", `select estado from public.contas_ligadas where pessoa_id = ${Mundo.uuid(y.hubId)}`)[0]?.[0] === "confirmada", 20);
        const id = m.sql(s, `select id from auth.users where email = ${Mundo.lit(y.email)}`)[0]?.[0];
        if (nasceu === null || !id) reg("3.senha.criada", { estado: "erro", evidencia: { nasceu }, motivo: "o preparo falhou: a conta não foi criada" });
        else {
          y.conta.a = { id, email: y.email, senha: "" };
          const nav = new Navegador();
          await m.entrarNoHub(nav, y.nick, y.senha);
          const provisoria = y.senha;
          const trocou = await m.trocarSenhaNoHub(nav, y, segredoAleatorio(18));
          const chegouEmS = await iguaisEm(y, 60);
          const entrou = m.entrouNoSistema(await m.entrarPeloHub(nav, y, s), s);
          await m.local(s, "/local/reserva", { ligado: true, horas: 1 });
          let reserva = { nova: 0, doCadastro: 0 };
          try {
            reserva = { nova: (await auth.senha(y.email, y.senha)).status, doCadastro: (await auth.senha(y.email, provisoria)).status };
          } finally {
            await m.local(s, "/local/reserva", { ligado: false });
          }
          const evidencia = { trocou, chegouEmS, entrou, reserva };
          if (!trocou || !entrou) reg("3.senha.criada", { estado: "erro", evidencia, motivo: "o preparo falhou: a senha não foi trocada, ou a pessoa não entrou pelo Hub" });
          else reg("3.senha.criada", veredito(chegouEmS !== null && reserva.nova === 200 && reserva.doCadastro === 400, evidencia, "a senha não chegou à conta criada, ou a reserva não abriu só com ela"));
        }
      });

      await isolar(["3.senha.igual"], async () => {
        const u = await m.semearPessoa("ursula_teste", { a: "existente" }, { naoVirou: true });
        const nav = new Navegador();
        await m.entrarNoHub(nav, u.nick, u.senha);
        const recusa = await paginaDaSenha(nav, u, u.conta.a!.senha);
        const outra = await m.trocarSenhaNoHub(nav, u, segredoAleatorio(18)); // controle
        const evidencia = { status: recusa.status, motivo: motivoDaPagina(recusa.texto), controleOutraSenha: outra };
        if (!outra) reg("3.senha.igual", { estado: "erro", evidencia, motivo: "o controle falhou: nem uma senha diferente passou" });
        else reg("3.senha.igual", veredito(recusa.status === 400 && recusa.texto.includes("já usa no Sistema A"), evidencia, "o Hub aceitou como nova a senha que a pessoa já usa no sistema"));
      });

      // Alguém entra no time, troca a senha, perde o celular e volta.
      await isolar(["3.equipe.senha", "3.equipe.celular"], async () => {
        const q = await m.semearPessoa("quico_teste", {});
        const nav = new Navegador();
        await m.entrarNoHub(nav, q.nick, q.senha);
        const primeiro = await m.ligarSegundaEtapa(nav);
        const conferir = async () => JSON.parse((await m.equipe.ir(`${hubWeb}/equipe/papel?pessoa_id=${q.hubId}`)).texto) as { fator_id?: string; segunda_etapa_ligada_em?: string };
        const semVer = (await m.time("/equipe/papel", { pessoa_id: q.hubId, papel: "equipe" })).status;
        const visto = await conferir();
        const deu = (await m.time("/equipe/papel", { pessoa_id: q.hubId, papel: "equipe", fator_id: visto.fator_id })).status;
        const rota = async (n: Navegador) => (await n.ir(`${hubWeb}/equipe/senhas`)).status;
        const agia = await rota(nav);

        const soSenha = new Navegador();
        await m.entrarNoHub(soSenha, q.nick, q.senha);
        const semCodigo = await paginaDaSenha(soSenha, q, segredoAleatorio(18));
        if (primeiro.chave) await m.confirmarSegundaEtapa(soSenha, primeiro.chave);
        const comCodigo = await m.trocarSenhaNoHub(soSenha, q, segredoAleatorio(18));
        const evSenha = { papelSemVerOAparelho: semVer, aparelhoVisto: visto.segunda_etapa_ligada_em ?? null, papel: deu, agia, trocaSoComASenha: { status: semCodigo.status, motivo: motivoDaPagina(semCodigo.texto) }, trocaComOCodigo: comCodigo };
        if (deu !== 200 || agia !== 200 || !comCodigo) reg("3.equipe.senha", { estado: "erro", evidencia: evSenha, motivo: "um controle falhou: a pessoa não entrou no time, ou nem com o código trocou a senha" });
        else reg("3.equipe.senha", veredito(semVer === 409 && semCodigo.status === 403, evSenha, "o papel foi dado sem o dono ver o aparelho, ou a senha de alguém do time mudou só com a senha"));

        const tirou = await m.time<{ tirada?: boolean }>("/equipe/duas-etapas/tirar", { pessoa_id: q.hubId });
        const sobraram = Number(m.sql("hub", `select count(*) from auth.mfa_factors where user_id = ${Mundo.uuid(q.hubId)}`)[0]![0]);
        const antigaSessao = await rota(soSenha);
        const depois = new Navegador();
        await m.entrarNoHub(depois, q.nick, q.senha);
        const novo = await m.ligarSegundaEtapa(depois);
        const semAutorizar = await rota(depois);
        const devolveu = (await m.time("/equipe/papel", { pessoa_id: q.hubId, papel: "equipe", fator_id: (await conferir()).fator_id })).status;
        const evCelular = { tirou: tirou.corpo.tirada ?? tirou.status, aparelhosQueSobraram: sobraram, sessaoDeAntes: antigaSessao, ligouONovo: novo.chave !== null && novo.status === 200, novoSemAutorizar: semAutorizar, devolveu, depoisDeDevolver: await rota(depois) };
        if (deu !== 200 || !evCelular.ligouONovo) reg("3.equipe.celular", { estado: "erro", evidencia: evCelular, motivo: "o preparo falhou: a pessoa não estava no time, ou não conseguiu ligar o aparelho novo" });
        else reg("3.equipe.celular", veredito(tirou.corpo.tirada === true && sobraram === 0 && antigaSessao === 403 && semAutorizar === 403 && devolveu === 200 && evCelular.depoisDeDevolver === 200, evCelular, "o aparelho perdido não saiu da conta, ou alguém agiu como time sem um dono autorizar o novo"));
      });

      await isolar(["3.equipe.sistema"], async () => {
        const nav = new Navegador();
        await m.entrarComoTimeDoSistema(nav, s);
        const rota = async () => (await nav.ir(`${urlWeb(s)}/local/time`)).status;
        const soSenha = await rota();
        const outro = await m.ligarSegundaEtapa(nav, s);
        await m.confirmarSegundaEtapa(nav, m.doTimeDoSistema[s].chave, s);
        const comCodigo = await rota();
        const evidencia = { soComASenha: soSenha, outroAparelhoSoComASenha: outro.chave === null ? outro.status : "o sistema deu a chave", comOCodigo: comCodigo };
        if (comCodigo !== 200) reg("3.equipe.sistema", { estado: "erro", evidencia, motivo: "o controle falhou: com o código, a mesma pessoa também não agiu" });
        else reg("3.equipe.sistema", veredito(soSenha === 401 && outro.chave === null, evidencia, "o time do sistema agiu só com a senha, ou ligou outro aparelho sem o primeiro"));
      });

      // Por último: o limite é por endereço de rede, e os outros casos saem do mesmo.
      await isolar(["3.equipe.limite"], async () => {
        const x = await cadastrar(m, "xico_teste");
        const fatorDe = async () => {
          const l = await m.hub.auth.senha(x.email, x.senha);
          if (!l.ok) throw new Error(`a pessoa do caso não entrou (${l.status})`);
          return l.corpo.access_token;
        };
        const primeira = await fatorDe();
        const f = await m.hub.auth.ligarFator(primeira, "prova");
        const [id, chave] = [f.corpo.id ?? "", f.corpo.totp?.secret ?? ""];
        const certo = async (acesso: string) => {
          const d = await m.hub.auth.desafiarFator(acesso, id);
          return d.ok ? (await m.hub.auth.conferirFator(acesso, id, d.corpo.id!, codigoTotp(chave))).status : d.status;
        };
        const ligou = f.ok ? await certo(primeira) : f.status;
        // Quem só tem a senha: um desafio, e quarenta chutes nele. Nenhum é o código de agora, nem os vizinhos.
        const acesso = await fatorDe();
        const d = await m.hub.auth.desafiarFator(acesso, id);
        const vizinhos = new Set([-2, -1, 0, 1, 2, 3, 4].map((n) => codigoTotp(chave, Date.now() + n * 30_000)));
        const chutes: Record<string, number> = {};
        let primeiroLimite: number | null = null;
        for (let i = 0, n = 0; d.ok && i < 40; n++) {
          const chute = String(n).padStart(6, "0");
          if (vizinhos.has(chute)) continue;
          const r = await m.hub.auth.conferirFator(acesso, id, d.corpo.id!, chute);
          chutes[r.status] = (chutes[r.status] ?? 0) + 1;
          if (r.status === 429 && primeiroLimite === null) primeiroLimite = i + 1;
          i++;
        }
        if (primeiroLimite !== null) await dormir(65);
        const depois = await certo(acesso); // controle: passado o minuto, o código certo entra
        const evidencia = { ligou, respostas: chutes, limiteNoChute: primeiroLimite, codigoCertoDepois: depois };
        const estranhas = Object.keys(chutes).filter((k) => !["422", "429"].includes(k));
        if (ligou !== 200 || !d.ok || depois !== 200 || estranhas.some((k) => k !== "200")) reg("3.equipe.limite", { estado: "erro", evidencia, motivo: "um controle falhou, ou o Auth respondeu algo que não é recusa do código nem limite" });
        else if (estranhas.length > 0) reg("3.equipe.limite", { estado: "falhou", evidencia, motivo: "um código errado foi aceito" });
        else if (primeiroLimite !== null) reg("3.equipe.limite", { estado: "passou", evidencia });
        else reg("3.equipe.limite", { estado: "parcial", evidencia, motivo: "nenhum código errado entrou, mas o Auth local não limitou 40 tentativas seguidas; o limite do hospedado (15 por minuto, por endereço) precisa ser medido lá" });
      });
    },
  },

  // -------------------------------------------------------------------------------------------- teste 5
  {
    nome: "5 · tirar e devolver o acesso",
    previstos: [
      c("5", 5, true, "Retirada derruba página e API no prazo"),
      c("5d", 5, true, "Depois da retirada o Hub não emite token novo, e o gancho recusa a renovação de quem foi desativada"),
      c("5e", 5, true, "Devolver o acesso funciona"),
    ],
    async rodar(m, reg) {
      const edu = m.pessoa("edu_teste");
      let semeado = false;

      async function rodada(avisos: boolean, navegar: boolean, limiteS: number, passoS: number) {
        const s = await m.sessaoNoSistema(edu, "a");
        semeado ||= s.semeado;
        if (!(await m.paginaEntrega(s.nav, "a")) || !(await m.bancoEntrega("a", s.acesso))) throw new Error("antes da retirada a pessoa já não lia os dados");
        let pagina: number | null = null;
        let api: number | null = null;
        let controle = false;
        try {
          if (!avisos) await m.cortarAvisos("a", true);
          const t0 = Date.now();
          await m.retirar(edu, "a");
          while ((Date.now() - t0) / 1000 <= limiteS) {
            const agora = Math.round((Date.now() - t0) / 100) / 10;
            if (navegar && pagina === null && !(await m.paginaEntrega(s.nav, "a"))) pagina = agora;
            if (api === null && !(await m.bancoEntrega("a", s.acesso))) api = agora;
            if ((pagina !== null || !navegar) && api !== null) break;
            await dormir(passoS);
          }
          // Controle obrigatório: o MESMO token ainda lê a tabela sem a trava. Só assim "a API negou" quer
          // dizer "a trava do banco negou", e não "o token morreu" ou "a API caiu".
          controle = await m.bancoEntrega("a", s.acesso, "linha_de_base");
        } finally {
          await m.cortarAvisos("a", false);
          await m.conceder(edu, "a");
          await m.esperar(() => m.estadoNoSistema("a", edu.conta.a!.id)?.ativo === true, 30);
        }
        return { pagina, api, tokenAntigoAindaLeATabelaSemTrava: controle };
      }

      const comAviso = await rodada(true, true, 60, 2);
      const soConsulta = await rodada(false, true, PRAZO_S + 30, 5);
      const soApi = await rodada(false, false, PRAZO_S + 30, 5);
      const v = vereditoTempo(soConsulta.pagina, soConsulta.api, soApi.api, PRAZO_S);
      const evidencia = { comAviso, soConsulta, soApi, janelaDoBancoS: JANELA_BANCO_S, comAvisoEmAte30s: comAviso.api !== null && comAviso.api <= 30 && comAviso.pagina !== null && comAviso.pagina <= 30 };
      const controles = comAviso.tokenAntigoAindaLeATabelaSemTrava && soConsulta.tokenAntigoAindaLeATabelaSemTrava && soApi.tokenAntigoAindaLeATabelaSemTrava;
      if (!controles) reg("5", { estado: "erro", evidencia, semeado, motivo: "o controle falhou em alguma rodada: o token antigo não leu a tabela sem trava, então a negativa pode não ser da trava" });
      else reg("5", { estado: v === "sim" ? "passou" : v === "parcial" ? "parcial" : v === "nao" ? "falhou" : "nao_respondido", evidencia, semeado, motivo: v === "sim" ? undefined : "ver os tempos na evidência" });

      // 5d: o que o Hub faz com o token do sistema depois que o acesso muda. Três coisas diferentes:
      //  (a) entrada nova depois da retirada: quem recusa é o gancho do token (exige a mensagem dele);
      //  (b) renovação de quem foi DESATIVADA, com a sessão ainda existindo: quem recusa é o gancho;
      //  (c) renovação depois da retirada: é recusada porque a retirada apaga a sessão, NÃO pelo gancho.
      // Controle: a renovação funciona antes de qualquer mudança. Sem (b), nada aqui mostraria o gancho
      // recusando uma renovação; com o gancho desligado, (a) e (b) emitiriam token.
      {
        const fabi = m.pessoa("fabi_teste");
        const novoRefresh = (texto: string): string | null => {
          try {
            return (JSON.parse(texto) as { refresh_token?: string }).refresh_token ?? null;
          } catch {
            return null;
          }
        };
        const nav = new Navegador();
        await m.entrarNoHub(nav, fabi.nick, fabi.senha);
        const primeiro = await m.codigoPelaPagina(nav, "a");
        const tokenPrimeiro = primeiro.codigo ? await m.trocarNoHub("a", primeiro.codigo, primeiro.verificador) : null;
        const r0 = tokenPrimeiro?.corpo.refresh_token ?? null;
        // Controle: a renovação funciona.
        const renovacaoAntes = r0 ? await m.renovarNoHub("a", r0) : null;
        const r1 = renovacaoAntes?.status === 200 ? novoRefresh(renovacaoAntes.texto) : null;
        // (b) o time desativa a pessoa; a sessão do cliente continua existindo
        // Pelo painel do banco: a chave do servidor não muda mais a linha de ninguém.
        const mudarAtivo = (ativo: boolean) => m.sql("hub", `update public.pessoas set ativo = ${ativo} where id = ${Mundo.uuid(fabi.hubId)} returning ativo`)[0]?.[0] === (ativo ? "t" : "f");
        const desativou = mudarAtivo(false);
        const renovacaoInativa = r1 ? await m.renovarNoHub("a", r1) : null;
        const decisaoInativa = renovacaoInativa ? recusaDoGancho(renovacaoInativa.status, renovacaoInativa.texto, MSG_H4_INATIVA) : "erro";
        const reativou = mudarAtivo(true);
        // Token novo, para a parte da retirada.
        const segundo = await m.codigoPelaPagina(nav, "a");
        const tokenSegundo = segundo.codigo ? await m.trocarNoHub("a", segundo.codigo, segundo.verificador) : null;
        const r2 = tokenSegundo?.corpo.refresh_token ?? null;
        await m.retirar(fabi, "a");
        // (a) entrada nova, pela página e direto pela API
        const pagina = await m.codigoPelaPagina(nav, "a");
        const tokenPagina = pagina.codigo ? await m.trocarNoHub("a", pagina.codigo, pagina.verificador) : null;
        const api = await m.codigoDiretoPelaApi(await acessoDoHub(m, fabi), "a");
        const tokenApi = api.codigo ? await m.trocarNoHub("a", api.codigo, api.verificador) : null;
        const decisaoApi = tokenApi ? recusaDoGancho(tokenApi.status, tokenApi.texto, MSG_H4_SEM_ACESSO) : "erro";
        // (c) renovação depois da retirada
        const renovacaoDepois = r2 ? await m.renovarNoHub("a", r2) : null;

        const evidencia5d = {
          controle: { tokenAntes: tokenPrimeiro?.ok ?? false, renovacaoAntes: renovacaoAntes?.status ?? null, veioRenovacaoNova: r1 !== null, tokenDepoisDeReativar: tokenSegundo?.ok ?? false },
          entradaNovaDepoisDaRetirada: {
            pelaPagina: { codigo: pagina.codigo !== null, token: tokenPagina?.ok ?? false, status: pagina.visita.status },
            pelaApi: { nota: api.nota, codigoEmitido: api.codigo !== null, status: tokenApi?.status, decisao: decisaoApi, corpo: tokenApi?.texto.slice(0, 200) },
          },
          renovacaoDePessoaDesativada: { desativou, reativou, status: renovacaoInativa?.status ?? null, decisao: decisaoInativa, corpo: renovacaoInativa?.texto.slice(0, 200), quemRecusa: "o gancho do token" },
          renovacaoDepoisDaRetirada: { status: renovacaoDepois?.status ?? null, corpo: renovacaoDepois?.texto.slice(0, 200), quemRecusa: "a sessão foi apagada pela retirada; o gancho não chega a ser consultado" },
        };
        const controleOk = tokenPrimeiro?.ok === true && renovacaoAntes?.status === 200 && r1 !== null && tokenSegundo?.ok === true && r2 !== null && desativou && reativou;
        const depoisRecusada = renovacaoDepois !== null && renovacaoDepois.status >= 400 && renovacaoDepois.status < 500;
        if (!controleOk) reg("5d", { estado: "erro", evidencia: evidencia5d, motivo: "o controle falhou: antes de qualquer mudança, a pessoa não recebeu token, a renovação não funcionou, ou a pessoa não foi desativada e reativada" });
        else if (tokenPagina?.ok === true || decisaoApi === "deixou" || decisaoInativa === "deixou" || (renovacaoDepois !== null && renovacaoDepois.status < 300)) reg("5d", { estado: "falhou", evidencia: evidencia5d, motivo: "o Hub emitiu ou renovou token do sistema para quem perdeu o acesso ou foi desativada" });
        else if (decisaoApi === "recusou" && decisaoInativa === "recusou" && depoisRecusada) reg("5d", { estado: "passou", evidencia: evidencia5d });
        else reg("5d", { estado: "erro", evidencia: evidencia5d, motivo: "não saiu token, mas alguma recusa veio como 5xx ou sem a mensagem do gancho: não dá para afirmar que foi o gancho do Hub" });
      }

      // 5e: devolver. (1) o aviso de concessão reativa; (2) sem aviso, a volta do vigia do sistema reativa.
      // O (2) mudou com o bloqueio na conta do Auth: o Auth recusa a pessoa antes de a página poder conferir, então
      // a própria entrada não a devolve mais. Quem devolve é a pergunta que o vigia faz ao Hub (até 30 s).
      {
        const iris = m.pessoa("iris_teste");
        const conta = iris.conta.a!.id;
        await m.garantirLigacao(iris, "a");
        await m.retirar(iris, "a");
        const caiu = await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === false, 30);
        await m.conceder(iris, "a");
        const voltou = await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === true, 30);
        let leu = false;
        if (voltou !== null) {
          const s = await m.sessaoNoSistema(iris, "a");
          semeado ||= s.semeado;
          leu = await m.bancoEntrega("a", s.acesso);
        }
        let semAviso: boolean | null = null;
        let vigiaDevolveuEmS: number | null = null;
        let bloqueio: { retirada: boolean; devolvida: boolean } | null = null;
        if (m.provedorOk) {
          await m.retirar(iris, "a");
          await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === false, 30);
          const retirada = m.bloqueadaNoAuth("a", conta);
          await m.cortarAvisos("a", true);
          try {
            await m.conceder(iris, "a"); // o aviso de concessão não chega
            vigiaDevolveuEmS = await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === true, 75, 3);
            const v = await m.entrarPeloHub(new Navegador(), iris, "a");
            semAviso = vigiaDevolveuEmS !== null && m.entrouNoSistema(v, "a");
            bloqueio = { retirada, devolvida: !m.bloqueadaNoAuth("a", conta) };
          } finally {
            await m.cortarAvisos("a", false);
          }
        }
        const evidencia5e = { caiuEmS: caiu, voltouEmS: voltou, leuDeNovo: leu, semAviso: { entrou: semAviso ?? "não roda sem o provedor próprio", oVigiaDevolveuEmS: vigiaDevolveuEmS }, bloqueioNaContaDoAuth: bloqueio };
        if (caiu === null) reg("5e", { estado: "erro", evidencia: evidencia5e, motivo: "a retirada não chegou ao sistema; não dá para testar a devolução" });
        else if (bloqueio && !bloqueio.retirada) reg("5e", { estado: "falhou", evidencia: evidencia5e, semeado, motivo: "a retirada não pôs o bloqueio na conta do Auth: ele não sobreviveria ao gancho desligado" });
        else if (voltou === null || !leu || semAviso === false || bloqueio?.devolvida === false) reg("5e", { estado: "parcial", evidencia: evidencia5e, semeado, motivo: "a pessoa ficou de fora depois de o acesso ser devolvido: a devolução precisa de conserto" });
        else if (semAviso === null) reg("5e", { estado: "parcial", evidencia: evidencia5e, semeado, motivo: "devolução pelo aviso confirmada; a devolução sem o aviso não rodou (depende do provedor próprio)" });
        else reg("5e", { estado: "passou", evidencia: evidencia5e, semeado });
        await m.retirar(iris, "a"); // a Íris fica retirada, com aviso entregue: é a pessoa do caso 6c
        await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === false, 30);
      }
    },
  },

  // -------------------------------------------------------------------------------------------- teste 6
  {
    nome: "6 · reserva",
    previstos: [
      c("6b.antes", 6, true, "Com o Hub de pé, o login antigo é recusado (página e direto no Auth)"),
      c("6a", 6, true, "Hub fora: quem está dentro continua, depois que a reserva liga"),
      c("6b", 6, true, "Hub fora: pessoa ativa entra pelo login antigo"),
      c("6c", 6, true, "Quem perdeu o acesso não entra pela reserva"),
      c("6d", 6, false, "Aviso perdido e Hub fora em seguida: a retirada no Hub não chegou; a retirada local derruba"),
      c("6e", 6, false, "Hub volta: a reserva desliga sozinha e o login antigo volta a ser recusado"),
      c("6g", 6, true, "Retirada local sobrevive à volta do Hub e a um aviso antigo"),
      c("6f", 6, true, "Hub de pé e caminho cortado: aviso não entregue aparece e a reserva tem prazo"),
    ],
    async rodar(m, reg) {
      const gil = m.pessoa("gil_teste");
      const hugo = m.pessoa("hugo_teste");
      const iris = m.pessoa("iris_teste");
      const jana = m.pessoa("jana_teste");
      const kelly = m.pessoa("kelly_teste");
      const leo = m.pessoa("leo_teste");
      const direto = (p: PessoaTeste) => m.sis.a.auth.senha(p.conta.a!.email, p.conta.a!.senha);
      const liga = await Promise.all([m.garantirLigacao(hugo, "a"), m.garantirLigacao(jana, "a"), m.garantirLigacao(kelly, "a"), m.garantirLigacao(leo, "a")]);
      let semeado = liga.some((l) => l.semeado);
      const conferenciaVelha = (p: PessoaTeste) => m.esperar(() => m.idadeDaConferencia("a", p.conta.a!.id) > JANELA_BANCO_S + 5, JANELA_BANCO_S + 60, 5);

      // 6b.antes
      {
        const pagina = await m.entrarAntigo(new Navegador(), hugo, "a");
        const auth = await direto(hugo);
        reg("6b.antes", veredito(pagina.status === 401 && !auth.ok && auth.status < 500, { pagina: pagina.status, diretoNoAuth: auth.status }, "o login antigo entrou com o Hub de pé e a reserva desligada", semeado));
      }

      const sGil = await m.sessaoNoSistema(gil, "a");
      const sJana = await m.sessaoNoSistema(jana, "a");
      semeado ||= sGil.semeado;

      // 6d (preparo): o time retira o Leo no Hub, o aviso se perde, e o Hub cai antes de qualquer consulta.
      await m.cortarAvisos("a", true);
      await m.retirar(leo, "a");
      const leoAindaAtivoNoSistema = m.estadoNoSistema("a", leo.conta.a!.id)?.ativo === true;

      let hugoForaNaReserva = false;
      let kellyEntrouComOHubFora = false;
      let kellyNaReserva: { acesso: string; renovacao: string; lia: boolean } | null = null;
      m.pararHub();
      try {
        const ligou = await m.esperar(() => m.reservaLigada("a"), 180, 5);
        // 6a: só vale depois que a conferência do Gil passou da janela do banco. Antes disso ele leria de
        // qualquer jeito, e o caso não mostraria que é a reserva que o mantém dentro.
        const velha = await conferenciaVelha(gil);
        const idade = m.idadeDaConferencia("a", gil.conta.a!.id);
        if (velha === null) reg("6a", { estado: "erro", evidencia: { reservaLigouEmS: ligou, idadeDaConferenciaS: idade }, motivo: "a conferência não envelheceu além da janela: o caso não testaria a reserva" });
        else reg("6a", veredito(ligou !== null && (await m.paginaEntrega(sGil.nav, "a")) && (await m.bancoEntrega("a", sGil.acesso)), { reservaLigouEmS: ligou, idadeDaConferenciaS: idade }, "com o Hub fora, quem estava dentro deixou de ler mesmo com a reserva ligada", semeado));
        // 6b
        const h = await direto(hugo);
        const leu = h.ok ? (await m.lerNaApi("a", h.corpo.access_token)).length : 0;
        reg("6b", veredito(h.ok && leu === 1, { login: h.status, registros: leu }, "pessoa ativa não entrou pelo login antigo com o Hub fora", semeado));
        // 6c (controle: o Hugo, ativo, entrou pelo mesmo caminho logo acima)
        const estadoDaIris = m.estadoNoSistema("a", iris.conta.a!.id);
        const i = await direto(iris);
        if (estadoDaIris?.ativo !== false || !h.ok) reg("6c", { estado: "erro", evidencia: { estadoDaIris, controle: h.status }, motivo: "a pessoa do caso não estava retirada com aviso entregue, ou o controle (pessoa ativa entra) falhou" });
        else reg("6c", veredito(!i.ok && i.status < 500, { login: i.status, estado: estadoDaIris }, "quem perdeu o acesso entrou pela reserva", semeado));

        // 6d: o Leo foi retirado no Hub, mas o sistema não soube. Com a reserva ligada, ele entra?
        // O que se exige: a retirada feita NO SISTEMA derruba. Se ele entrou antes dela, é a limitação conhecida
        // da reserva (o sistema só sabe o último estado que recebeu), e o caso sai parcial, não "passou".
        {
          const l = await direto(leo);
          const leuComoRetirado = l.ok ? (await m.lerNaApi("a", l.corpo.access_token)).length : 0;
          const ret = await m.local("a", "/local/retirar", { user_id: leo.conta.a!.id });
          const depois = await direto(leo);
          const evidencia = { preparo: { sistemaAindaOTinhaComoAtivo: leoAindaAtivoNoSistema }, controlePessoaAtivaEntrou: h.status, entrouPelaReservaMesmoRetiradoNoHub: l.ok, registrosLidos: leuComoRetirado, retiradaLocal: ret.status, loginDepoisDaRetiradaLocal: depois.status };
          if (!leoAindaAtivoNoSistema || !h.ok) reg("6d", { estado: "erro", evidencia, semeado, motivo: "o preparo ou o controle falhou: o aviso chegou ao sistema mesmo cortado, ou nem a pessoa ativa entrou pela reserva" });
          // Erro do servidor no login não é recusa: não diz se a pessoa entraria ou não.
          else if (l.status >= 500 || depois.status >= 500) reg("6d", { estado: "erro", evidencia, semeado, motivo: "um dos logins respondeu com erro do servidor (5xx): isso não é recusa nem entrada, e o caso não mede nada" });
          else if (ret.status !== 200 || depois.ok) reg("6d", { estado: "falhou", evidencia, semeado, motivo: "a retirada feita no próprio sistema não derrubou a pessoa" });
          else if (l.ok) reg("6d", { estado: "parcial", evidencia, semeado, motivo: "limitação conhecida da reserva: retirada no Hub cujo aviso não chegou antes de o Hub cair não vale no sistema; a pessoa entrou pela reserva até ser retirada no próprio sistema" });
          else reg("6d", { estado: "passou", evidencia, semeado });
        }
        // Controle do 6e: a Kelly entra pela reserva e lê. A sessão dela fica guardada para depois.
        const naReserva = await direto(kelly);
        kellyEntrouComOHubFora = naReserva.ok;
        if (naReserva.ok) {
          kellyNaReserva = { acesso: naReserva.corpo.access_token, renovacao: naReserva.corpo.refresh_token, lia: (await m.lerNaApi("a", naReserva.corpo.access_token)).length === 1 };
        }

        // 6g (1ª parte): o time retira o Hugo no próprio sistema, com o Hub fora
        const ret = await m.local("a", "/local/retirar", { user_id: hugo.conta.a!.id });
        if (ret.status !== 200) throw new Error(`a retirada local respondeu ${ret.status}`);
        hugoForaNaReserva = !(await direto(hugo)).ok;
      } finally {
        await m.ligarHub();
        // O Auth do Hub responde antes da API de dados dele, e religar os avisos depende das duas.
        await m.cortarAvisosInsistindo("a", false, 60);
      }

      const desligou = await m.esperar(() => !m.reservaLigada("a"), 120, 5);

      // 6e: o Hub voltou. A reserva tem de desligar sozinha, e o mesmo login antigo que entrou com o Hub fora
      // (controle) tem de voltar a ser recusado. Sem o gancho do token do sistema, ele continuaria entrando.
      {
        const pagina = await m.entrarAntigo(new Navegador(), kelly, "a");
        const auth = await direto(kelly);
        // A sessão que ela abriu NA reserva também tem de acabar: não renova, e o token que já existia não lê.
        const guardada = kellyNaReserva as { acesso: string; renovacao: string; lia: boolean } | null;
        const renovacao = guardada ? await m.sis.a.auth.renovar(guardada.renovacao) : null;
        const tokenDaReserva = guardada ? { registros: (await m.lerNaApi("a", guardada.acesso)).length, tabelaSemTrava: (await m.lerNaApi("a", guardada.acesso, "linha_de_base")).length } : null;
        const evidencia = {
          controleEntrouComOHubFora: kellyEntrouComOHubFora,
          controleLiaComASessaoDaReserva: guardada?.lia ?? false,
          reservaDesligouEmS: desligou,
          pagina: pagina.status,
          diretoNoAuth: auth.status,
          sessaoAbertaNaReserva: { renovacao: renovacao?.status ?? null, tokenQueJaExistia: tokenDaReserva },
        };
        if (!kellyEntrouComOHubFora || !guardada?.lia || tokenDaReserva?.tabelaSemTrava !== 1) reg("6e", { estado: "erro", evidencia, semeado, motivo: "um controle falhou: a mesma pessoa não tinha entrado e lido pelo login antigo com o Hub fora, ou o token dela não lê nem a tabela sem trava" });
        else if (auth.status >= 500 || (renovacao !== null && renovacao.status >= 500)) reg("6e", { estado: "erro", evidencia, semeado, motivo: "um login ou a renovação respondeu com erro do servidor: isso não é recusa" });
        else reg("6e", veredito(desligou !== null && pagina.status === 401 && !auth.ok && renovacao !== null && !renovacao.ok && tokenDaReserva.registros === 0, evidencia, "com o Hub de volta, a reserva não desligou, o login antigo continuou entrando, ou a sessão aberta na reserva continuou renovando ou lendo", semeado));
      }

      // 6g (2ª parte): o Hub volta com o acesso do Hugo intacto e reentrega um aviso antigo de concessão
      {
        const conta = hugo.conta.a!.id;
        const re = await m.time<{ reabertos?: number }>("/__teste/reentregar", { pessoa_id: hugo.hubId, sistema: "a" });
        const reabriu = re.status === 200 && (re.corpo.reabertos ?? 0) >= 1;
        const pendentes = () => Number(m.sql("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(hugo.hubId)} and sistema_id = 'a' and entregue_em is null`)[0]![0]);
        const entregue = reabriu ? await m.esperar(() => pendentes() === 0, 30) : null;
        if (!reabriu || entregue === null) {
          reg("6g", { estado: "erro", evidencia: { reservaDesligouEmS: desligou, reentregar: re.status, reabertos: re.corpo.reabertos ?? 0, entregueDeNovoEmS: entregue }, motivo: "o aviso antigo não foi reaberto ou não foi entregue de novo: o caso não testaria o que diz" });
        } else {
          const depoisDoAviso = m.estadoNoSistema("a", conta);
          let entradaPeloHub: number | null = null;
          if (m.provedorOk) entradaPeloHub = (await m.entrarPeloHub(new Navegador(), hugo, "a")).status;
          const depoisDaEntrada = m.estadoNoSistema("a", conta);
          const liberou = await m.local("a", "/local/liberar", { user_id: conta });
          const depoisDeLiberar = m.estadoNoSistema("a", conta);
          const ficouFora = depoisDoAviso?.ativo === false && depoisDoAviso.origem === "local" && depoisDaEntrada?.ativo === false && depoisDaEntrada.origem === "local" && entradaPeloHub !== 200;
          const evidencia = { reservaDesligouEmS: desligou, foraNaReserva: hugoForaNaReserva, avisoEntregueDeNovoEmS: entregue, depoisDoAvisoAntigo: depoisDoAviso, entradaPeloHub: entradaPeloHub ?? "não roda sem o provedor próprio", depoisDaEntrada, liberar: liberou.status, depoisDeLiberar };
          reg("6g", veredito(hugoForaNaReserva && ficouFora && liberou.status === 200 && depoisDeLiberar?.ativo === true, evidencia, "a volta do Hub desfez a retirada local, ou o time não conseguiu liberar", entradaPeloHub === null || semeado));
        }
      }

      // 6f: Hub de pé, caminho cortado nos dois sentidos
      {
        await m.cortarCaminhoDoSistema("a", true);
        await m.cortarAvisos("a", true);
        try {
          const ligou = await m.esperar(() => m.reservaLigada("a"), 180, 5);
          await m.retirar(gil, "a");
          await dormir(65);
          const continuaLendo = await m.bancoEntrega("a", sGil.acesso);
          const entrouPelaReserva = (await direto(gil)).ok; // o buraco, do lado do login
          const avisos = await m.equipe.ir(`${urlWeb("hub")}/equipe/avisos?idade=60`);
          if (avisos.status !== 200) throw new Error(`a lista de avisos respondeu ${avisos.status}`);
          const lista = (JSON.parse(avisos.texto) as { nao_entregues: { pessoa_id: string; tipo: string; ordem: string }[] }).nao_entregues;
          const apareceu = lista.some((a) => a.pessoa_id === gil.hubId && a.tipo === "retirada" && a.ordem.includes("Retire o acesso no próprio sistema"));
          const ret = await m.local("a", "/local/retirar", { user_id: gil.conta.a!.id });
          const caiuComRetiradaLocal = ret.status === 200 && !(await m.bancoEntrega("a", sGil.acesso)) && !(await direto(gil)).ok;
          const controleDoToken = await m.bancoEntrega("a", sGil.acesso, "linha_de_base");
          // Vence a reserva: o banco tem de parar de entregar para quem depende dela (conferência velha).
          const velha = await conferenciaVelha(jana);
          const antesDeVencer = await m.bancoEntrega("a", sJana.acesso);
          const loginAntesDeVencer = (await direto(kelly)).ok;
          m.sql("a", "update public.hub_reserva set expira_em = now() - interval '1 minute'");
          await dormir(40); // mais de uma volta do vigia: a reserva automática não pode se rearmar sozinha
          const depoisDeVencer = await m.bancoEntrega("a", sJana.acesso);
          const loginDepoisDeVencer = (await direto(kelly)).ok;
          const evidencia = { reservaLigouEmS: ligou, continuouLendoAposRetiradaNoHub: continuaLendo, entrouPelaReservaAposRetiradaNoHub: entrouPelaReserva, avisoNaoEntregueApareceu: apareceu, caiuComRetiradaLocal, controleDoToken, conferenciaDaJanaEnvelheceu: velha !== null, janaLiaComAReserva: antesDeVencer, janaLeuDepoisDeVencer: depoisDeVencer, loginPelaReservaAntesDeVencer: loginAntesDeVencer, loginPelaReservaDepoisDeVencer: loginDepoisDeVencer };
          if (velha === null || !controleDoToken || !antesDeVencer || !loginAntesDeVencer) reg("6f", { estado: "erro", evidencia, semeado, motivo: "um controle falhou (conferência não envelheceu, token morto, ou a reserva não funcionava antes de vencer): o caso não testaria o que diz" });
          else if (ligou === null || !apareceu || !caiuComRetiradaLocal || depoisDeVencer || loginDepoisDeVencer) reg("6f", { estado: "falhou", evidencia, semeado, motivo: "o aviso não entregue não apareceu, a retirada local não derrubou, ou a reserva não venceu" });
          else if (continuaLendo || entrouPelaReserva) reg("6f", { estado: "parcial", evidencia, semeado, motivo: "limitação conhecida da reserva: com o caminho cortado, a retirada no Hub só vale depois da retirada local" });
          else reg("6f", { estado: "passou", evidencia, semeado });
        } finally {
          await m.cortarCaminhoDoSistema("a", false);
          await m.cortarAvisos("a", false);
        }
      }
    },
  },

  // -------------------------------------------------------------------------------------------- os vigias
  {
    // Com os relógios dos servidores da prova parados: quem acorda cada vigia é a tarefa agendada do banco dele, pelo mesmo
    // arquivo que se usa no ar (agendar/vigia.sql). O que isto NÃO mostra: a função do Supabase (Deno) e a Vercel.
    nome: "6 · os vigias",
    precisaProvedor: true,
    previstos: [
      c("6.vigia.agenda", 6, false, "A tarefa agendada do banco acorda o vigia a cada 30 segundos, no Hub e nos dois sistemas"),
      c("6.vigia.dupla", 6, false, "Cinco execuções ao mesmo tempo: no máximo uma trabalha"),
      c("6.vigia.sistema", 6, false, "O vigia de um sistema para: o Hub avisa em até 3 minutos, uma vez, e avisa quando volta"),
      c("6.vigia.hub", 6, false, "O vigia do Hub para: os sistemas avisam; o aviso perdido espera por ele, e a consulta cobre a retirada"),
      c("6.vigia.protecao", 6, false, "A proteção do banco de um sistema cai: o time é avisado em até 3 minutos"),
      c("6.vigia.senha", 6, false, "Senha nova que não chega a um sistema: o time é avisado, sem nada da senha na mensagem"),
      c("6.vigia.recusa", 6, false, "O Hub está no ar e recusa o sistema: a reserva não liga sozinha, e o time ouve a causa certa"),
      c("6.vigia.fora", 6, false, "Os três de dentro param juntos: o de fora avisa, uma vez, e manda um recado por dia"),
    ],
    async rodar(m, registrar) {
      const papeis = ["hub", "a", "b"] as const;
      // A conferência curta do começo já mostrou que a tarefa agendada não funciona aqui: não gasta 20 minutos esperando.
      const agenda = lerAgenda();
      if (agenda && !agenda.ok) throw new Error(`a tarefa agendada não acordou os vigias na conferência do começo · ${causaDaAgenda(agenda)}`);
      // Um caso que quebrou no meio pode ter deixado um vigia sem tarefa ou um caminho cortado.
      const { anotar: reg, isolar } = comIsolamento(registrar, async () => {
        await m.cortarAvisos("a", false);
        for (const x of papeis) m.agendarVigia(x);
        await m.esperar(() => papeis.every((x) => m.idadeDoVigia(x) < 40), 120, 5);
      });
      await m.renovarSessoesDoTime();
      const s = "a" as const;
      const disseram = async (frase: RegExp, desde: number) => (await m.avisosDoTime()).filter((x) => Date.parse(x.em) >= desde && frase.test(x.texto)).length;
      const ouvir = (frase: RegExp, desde: number, limiteS: number) => m.esperar(async () => (await disseram(frase, desde)) > 0, limiteS, 5);
      // Só dois casos usam uma pessoa. Se o preparo dela falhar, param esses dois, com o motivo.
      const preparo = await (async () => {
        const p = await m.semearPessoa("wilma_teste", { a: "existente" });
        const sessao = await m.sessaoNoSistema(p, s);
        const navHub = new Navegador();
        await m.entrarNoHub(navHub, p.nick, p.senha);
        return { p, sessao, navHub };
      })().catch((e: unknown) => `o preparo da pessoa falhou: ${mensagem(e)}`);
      const comPessoa = () => {
        if (typeof preparo === "string") throw new Error(preparo);
        return preparo;
      };

      for (const x of papeis) await m.pararRelogios(x, true);
      try {
        // Controle: sem os relógios e sem a tarefa, ninguém trabalha. O que andar depois é a tarefa.
        await dormir(5);
        const antes = papeis.map((x) => m.voltasDoVigia(x));
        await dormir(35);
        const parados = papeis.every((x, i) => m.voltasDoVigia(x) === antes[i]);
        for (const x of papeis) m.agendarVigia(x);
        const andouEmS = await m.esperar(() => papeis.every((x, i) => m.voltasDoVigia(x) >= antes[i]! + 3), 150, 5);
        const respostas = Object.fromEntries(papeis.map((x) => [x, m.sql(x, "select coalesce(status_code::text, left(error_msg, 100)), count(*) from net._http_response group by 1")]));
        const evAgenda = { semTarefaNinguemTrabalha: parados, tresVoltasEmS: andouEmS, respostasDoPedido: respostas };
        if (!parados) reg("6.vigia.agenda", { estado: "erro", evidencia: evAgenda, motivo: "o controle falhou: algum vigia andou sem a tarefa agendada" });
        else reg("6.vigia.agenda", veredito(andouEmS !== null, evAgenda, "a tarefa agendada não acordou os três vigias"));
        if (andouEmS === null) throw new Error("sem a tarefa agendada, os outros casos dos vigias não medem nada");

        await isolar(["6.vigia.dupla"], async () => {
          const rodadas: number[] = [];
          let todasResponderam = true;
          for (let i = 0; i < 4; i++) {
            const r = await Promise.all(Array.from({ length: 5 }, () => m.acordarVigia(s)));
            todasResponderam &&= r.every((x) => x.status === 200);
            rodadas.push(r.filter((x) => x.trabalhou).length);
            await dormir(3);
          }
          const evidencia = { quantasTrabalharamPorRodada: rodadas, todasResponderam };
          if (!todasResponderam || !rodadas.includes(1)) reg("6.vigia.dupla", { estado: "erro", evidencia, motivo: "alguma execução não respondeu, ou nenhuma rodada pegou a vez: o caso não mediu nada" });
          else reg("6.vigia.dupla", veredito(rodadas.every((n) => n <= 1), evidencia, "duas execuções trabalharam ao mesmo tempo"));
        });

        await isolar(["6.vigia.sistema"], async () => {
          // O 6.vigia.agenda parou os três por uns 100 segundos, e o Hub ouve o sinal de cada sistema com uma volta de atraso:
          // conforme o segundo da parada, ele acusa um sistema (com razão), e o "voltou ao normal" sai minutos depois. Esse aviso
          // é da parada de antes. O caso só começa com ela encerrada; daí em diante, qualquer palavra sobre o B é falha.
          const acusados = () => m.sql("hub", SQL_VIGIAS_ACUSADOS).map((l) => l[0]!);
          const acusadosAntes = acusados();
          const encerrouEmS = await m.esperar(() => acusados().length === 0, 240, 5);
          if (encerrouEmS === null) {
            reg("6.vigia.sistema", { estado: "erro", evidencia: { acusadosAntes, encerrouEmS, aindaAcusados: acusados() }, motivo: "o Hub ainda acusava um vigia 4 minutos depois de todos voltarem: o caso não mediria a parada que ele mesmo faz" });
            return;
          }
          const t0 = Date.now();
          m.desagendarVigia(s);
          const avisouEmS = await ouvir(/PROBLEMA: O vigia do sistema A/, t0, 200);
          await dormir(65);
          const vezes = await disseram(/PROBLEMA: O vigia do sistema A/, t0);
          const t1 = Date.now();
          m.agendarVigia(s);
          const voltouEmS = await ouvir(/VOLTOU AO NORMAL[^\n]*O vigia do sistema A/, t1, 200);
          // Controle: o que não parou. O texto vai para a evidência (as frases são fixas, sem dado de ninguém).
          const sobreOB = (await m.avisosDoTime()).filter((x) => Date.parse(x.em) >= t0 && /O vigia do sistema B/.test(x.texto)).map((x) => ({ em: x.em, texto: x.texto }));
          const falouDoB = sobreOB.length;
          const evidencia = { paradaDeAntes: { acusadosAntes, encerrouEmS }, avisouEmS, vezes, voltouEmS, avisosSobreOQueNaoParou: falouDoB, ...(falouDoB > 0 ? { oQueDisseram: sobreOB } : {}) };
          reg("6.vigia.sistema", veredito(avisouEmS !== null && avisouEmS <= 185 && vezes === 1 && voltouEmS !== null && falouDoB === 0, evidencia, "o aviso não veio em 3 minutos, se repetiu, não avisou a volta, ou falou de um vigia que não parou"));
        });

        await isolar(["6.vigia.hub"], async () => {
          const { p, sessao } = comPessoa();
          const lia = await m.paginaEntrega(sessao.nav, s);
          const t0 = Date.now();
          m.desagendarVigia("hub");
          // Quebre onde quebrar, a pessoa volta a ter acesso: o caso da senha usa a mesma.
          try {
            await m.cortarAvisos(s, true);
            await m.retirar(p, s); // a primeira entrega falha
            // Só religa depois de a tentativa ter falhado mesmo: a entrega corre solta, e religar antes a deixaria passar.
            const tentou = await m.esperar(() => Number(m.sql("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(p.hubId)} and entregue_em is null and tentativas > 0`)[0]![0]) > 0, 20, 1);
            if (tentou === null) throw new Error("a primeira entrega da retirada não chegou a falhar em 20 s");
            await m.cortarAvisos(s, false);
            const pendentes = () => Number(m.sql("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(p.hubId)} and entregue_em is null`)[0]![0]);
            const paginaCaiuEmS = await m.esperar(async () => !(await m.paginaEntrega(sessao.nav, s)), 90, 5);
            // Conta desde a parada, e não desde quando se começou a esperar por ele.
            const avisouEmS = (await ouvir(/PROBLEMA: O vigia do Hub/, t0, 200)) === null ? null : Math.round((Date.now() - t0) / 1000);
            const semOVigia = pendentes();
            m.agendarVigia("hub");
            const entregouEmS = await m.esperar(() => pendentes() === 0, 150, 5);
            const evidencia = { controleLia: lia, paginaCaiuEmS, avisouEmS, avisosParadosSemOVigia: semOVigia, entregouQuandoVoltouEmS: entregouEmS };
            if (!lia) reg("6.vigia.hub", { estado: "erro", evidencia, motivo: "o controle falhou: a pessoa não lia antes" });
            else reg("6.vigia.hub", veredito(paginaCaiuEmS !== null && avisouEmS !== null && avisouEmS <= 185 && semOVigia > 0 && entregouEmS !== null, evidencia, "a consulta não cobriu a retirada, o aviso ao time não veio, ou o vigia não reenviou ao voltar"));
          } finally {
            m.agendarVigia("hub");
            await m.cortarAvisos(s, false);
            await m.conceder(p, s);
            if ((await m.esperar(() => m.estadoNoSistema(s, p.conta.a!.id)?.ativo === true, 90, 3)) === null) console.error("   o acesso da pessoa não voltou ao sistema em 90 s: o caso da senha vai sentir");
          }
        });

        await isolar(["6.vigia.protecao"], async () => {
          const t0 = Date.now();
          let avisouEmS: number | null = null;
          m.mudarGatilhos(s, false);
          try {
            avisouEmS = await ouvir(/PROBLEMA: Uma proteção do banco do sistema A caiu/, t0, 185);
          } finally {
            m.mudarGatilhos(s, true);
            await m.esperar(() => m.medirModo(s).situacao === "voltou_ha_pouco", 90, 3);
            m.adiantarAVolta(s);
          }
          reg("6.vigia.protecao", veredito(avisouEmS !== null, { avisouEmS }, "a proteção caiu e o time não foi avisado em 3 minutos"));
        });

        await isolar(["6.vigia.senha"], async () => {
          const { p, navHub } = comPessoa();
          const nova = segredoAleatorio(18);
          const t0 = Date.now();
          await m.cortarAvisos(s, true);
          let avisouEmS: number | null = null;
          let trocou = false;
          try {
            trocou = await m.trocarSenhaNoHub(navHub, p, nova);
            // Não espera os 5 minutos: envelhece o envio.
            m.sql("hub", `update public.senhas set em = now() - interval '6 minutes' where pessoa_id = ${Mundo.uuid(p.hubId)}; update public.fila_avisos set criado_em = now() - interval '6 minutes' where pessoa_id = ${Mundo.uuid(p.hubId)} and tipo = 'senha' and entregue_em is null`);
            avisouEmS = await ouvir(/PROBLEMA: A senha nova de \d+ pessoas? não cheg(a|am) ao sistema A/, t0, 90);
          } finally {
            await m.cortarAvisos(s, false);
          }
          const chegouEmS = await m.esperar(() => m.mesmaSenhaNosDois(p, s), 120, 5);
          const textos = (await m.avisosDoTime()).map((x) => x.cru).join("\n");
          const vazou = [nova, p.nick, p.email, p.hubId, "$2a$", "$2b$", m.seg.vigia].filter((x) => textos.includes(x)).length;
          const evidencia = { trocou, adiantouORelogio: "5 minutos", avisouEmS, chegouQuandoOCaminhoVoltouEmS: chegouEmS, dadosNaMensagem: vazou };
          if (!trocou) reg("6.vigia.senha", { estado: "erro", evidencia, motivo: "o preparo falhou: a página do Hub não trocou a senha" });
          else reg("6.vigia.senha", veredito(avisouEmS !== null && chegouEmS !== null && vazou === 0, evidencia, "o time não foi avisado, a senha não chegou depois, ou a mensagem levou dado de alguém"));
        });

        await isolar(["6.vigia.recusa"], async () => {
          const t0 = Date.now();
          let avisouEmS: number | null = null;
          let resposta: { status: number; corpo: string } | null = null;
          let ligou = true;
          m.sql("hub", "update public.sistemas set ativo = false where id = 'a'");
          try {
            // O que a API de dados de verdade responde: é dela que o vigia tira que isto é recusa, e não queda.
            const r = await new Dados(urlApi("hub"), m.amb.chaves.hub.anon).rpc("sinal_do_vigia", { p_sistema: "a", p_chave: m.seg.chaveSistema.a, p_idade_s: 1 });
            resposta = { status: r.status, corpo: JSON.stringify(r.corpo).slice(0, 200) };
            avisouEmS = await ouvir(/PROBLEMA: O Hub está no ar, mas recusa o sistema A: este sistema está desativado/, t0, 90);
            await dormir(Math.max(0, 135 - (Date.now() - t0) / 1000)); // 3 falhas em 90 segundos ligariam a reserva até aqui
            ligou = m.reservaLigada(s);
          } finally {
            m.sql("hub", "update public.sistemas set ativo = true where id = 'a'");
          }
          const erradas = await disseram(/O Hub não responde ao sistema A/, t0);
          const voltouEmS = await ouvir(/VOLTOU AO NORMAL[^\n]*recusa o sistema A/, t0, 330);
          const evidencia = { respostaDoHub: resposta, avisouEmS, reservaLigou: ligou, avisosDeQueda: erradas, voltouEmS };
          reg("6.vigia.recusa", veredito(avisouEmS !== null && !ligou && erradas === 0 && voltouEmS !== null, evidencia, "a recusa foi tratada como queda, ou o time não ouviu a causa certa"));
        });

        await isolar(["6.vigia.fora"], async () => {
          const nomes = { hub: "do Hub", a: "do sistema A", b: "do sistema B" } as const;
          const vigiados = papeis.map((x) => ({ nome: nomes[x], api: urlApi(x), anon: m.amb.chaves[x].anon, chave: m.sql(x, "select public.vigia_nova_chave()")[0]![0]! }));
          const destino = { tipo: "json", url: `http://127.0.0.1:${PORTAS.falso}/avisos` } as const;
          const olhar = () => olharDeFora(vigiados, destino, novaLembranca()); // sem memória, como outra instância
          const comTodosVivos = await olhar();
          const t0 = Date.now();
          for (const x of papeis) m.desagendarVigia(x);
          let avisouEmS: number | null = null;
          while (avisouEmS === null && (Date.now() - t0) / 1000 <= 200) {
            await dormir(30);
            await olhar();
            // Os três não param no mesmo segundo, então os avisos podem sair em mensagens diferentes: vale o que ELE disse, junto.
            const disse = (await m.avisosDoTime()).filter((x) => x.quem === "vigia de fora" && Date.parse(x.em) >= t0).map((x) => x.texto).join("\n");
            if (papeis.every((x) => disse.includes(`O vigia ${nomes[x]} está há`))) avisouEmS = Math.round((Date.now() - t0) / 1000);
          }
          const repetiu = (await olhar()).mandados;
          const evidencia = { comTodosVivos, avisouEmS, repetiuNaSeguinte: repetiu, recados: (await m.avisosDoTime()).filter((x) => x.texto.includes("TUDO CERTO")).length };
          if (comTodosVivos.parados.length > 0) reg("6.vigia.fora", { estado: "erro", evidencia, motivo: "o controle falhou: com todos trabalhando, o de fora viu algum parado" });
          else reg("6.vigia.fora", veredito(avisouEmS !== null && avisouEmS <= 185 && repetiu === 0 && evidencia.recados === 1, evidencia, "o vigia de fora não avisou dos três em 3 minutos, repetiu o aviso, ou não mandou um recado só"));
        });
      } finally {
        for (const x of papeis) {
          m.desagendarVigia(x);
          await m.pararRelogios(x, false);
        }
      }
    },
  },

  // ----------------------------------------------------------------------------------------- a pool e o nick
  {
    // Por último, e a origem é desfeita no fim: com ela definida, o Hub passa a copiar sozinho a pool de quem entra pela
    // primeira vez, e os outros casos mediriam isso junto. As duas pessoas são só daqui. Tudo no Sistema A, pelas telas do dono.
    // Os `await` antes de m.sql são para o ensaio em memória (testes/hospedada/prova-pool-e-nick.test.ts), que roda este grupo.
    nome: "3 · a pool e o nick",
    precisaProvedor: true,
    previstos: [
      c("3.cadastro.troca", 3, false, "Um dono, com o código do celular, troca a pool e o nick de alguém no Hub: o sistema aplica os dois"),
      c("3.cadastro.corte", 3, false, "Caminho cortado: no sistema vale o de antes, o time é avisado, e a pool nova chega sozinha quando ele volta"),
      c("3.cadastro.recusa", 3, false, "O sistema recusa: nem a pool nem o nick mudam nele, e o time vê o motivo"),
      c("3.cadastro.antes", 3, false, "Quem ainda não entrou pelo Hub: ele não manda, e a pool e o nick do sistema ficam como estavam"),
      c("3.cadastro.proprio", 3, false, "O dono não muda a própria pool nem o próprio nick pela tela"),
    ],
    async rodar(m, registrar) {
      const s = "a" as const;
      const D = "/equipe-e-donos";
      const { anotar: reg, isolar } = comIsolamento(registrar, () => m.cortarAvisos(s, false));
      const valor = async (papel: "hub" | "a", consulta: string) => (await m.sql(papel, consulta))[0]?.[0] ?? "";
      const noSistema = async (p: PessoaTeste) => {
        const l = (await m.sql(s, `select p.nick, coalesce(o.nome, '') from public.perfis p left join public.pools_daqui o on o.id = p.pool_id where p.id = ${Mundo.uuid(p.conta[s]!.id)}`))[0]!;
        return { nick: l[0]!, pool: l[1]! };
      };
      const guardado = async (id: string) => {
        const l = (await m.sql("hub", `select p.nick, coalesce(o.nome, ''), p.pool_manda_desde is not null, p.nick_manda_desde is not null, p.cadastro_versao from public.pessoas p left join public.pools o on o.id = p.pool_id where p.id = ${Mundo.uuid(id)}`))[0]!;
        return { nick: l[0]!, pool: l[1]!, mandaNaPool: l[2] === "t", mandaNoNick: l[3] === "t", versao: l[4]! };
      };
      /** O que o sistema respondeu sobre o cadastro de AGORA. Vazio = ainda nada. */
      const resposta = (p: PessoaTeste) => valor("hub", `select n.situacao from public.cadastros_nos_sistemas n join public.pessoas p on p.id = n.pessoa_id and p.cadastro_versao = n.versao where p.id = ${Mundo.uuid(p.hubId)} and n.sistema_id = '${s}'`);
      const iguais = (x: { nick: string; pool: string }, y: { nick: string; pool: string }) => x.nick === y.nick && x.pool === y.pool;
      const ouvir = (frase: RegExp, desde: number) => m.esperar(async () => (await m.avisosDoTime()).some((x) => Date.parse(x.em) >= desde && frase.test(x.texto)), 90, 3);
      // Pelas telas do dono, com o que cada página põe no formulário.
      const tela = (p: PessoaTeste, qual = "") => m.noHub(m.equipe, `${D}/cadastro${qual}?id=${p.hubId}`);
      const mudarPool = async (p: PessoaTeste, pool: string) => {
        const pergunta = await m.noHub(m.equipe, `${D}/cadastro/pool`, { ...camposDaPagina((await tela(p, "/pool")).texto), pool });
        return m.noHub(m.equipe, `${D}/cadastro/pool`, camposDaPagina(pergunta.texto));
      };
      const trocarNick = async (p: PessoaTeste, nick: string) => m.noHub(m.equipe, `${D}/cadastro/nick`, { ...camposDaPagina((await tela(p, "/nick")).texto), nick });
      const poolDeLa = (nome: string) => valor(s, `insert into public.pools_daqui (nome) values (${Mundo.lit(nome)}) returning id`);
      /** Cria uma pool no Hub e diz qual é a dela no sistema. Devolve o número dela no Hub. */
      const poolDoHub = async (nome: string, nomeDeLa: string, ref: string) => {
        const id = new URL((await m.noHub(m.equipe, `${D}/pools`, { nome })).url).searchParams.get("id");
        if (!id) throw new Error(`a pool ${nome} não foi criada no Hub`);
        const par = await m.noHub(m.equipe, `${D}/pool/par`, { id, sistema: s, ref, vista: "", certo: "sim" });
        if (par.status !== 200 || !par.texto.includes(`É a pool <strong>${nomeDeLa}</strong>`)) throw new Error(`o par da pool ${nome} não foi definido (${par.status})`);
        return id;
      };

      await m.renovarSessoesDoTime();
      const p = await m.semearPessoa("pietra_teste", { a: "existente" });
      const q = await m.semearPessoa("norma_teste", { a: "existente" }, { naoVirou: true });
      await m.garantirLigacao(p, s); // ela entra pelo Hub ANTES da origem: assim nenhuma cópia começa no meio dos casos
      const leste = await poolDeLa("Leste");
      await m.sql(s, `update public.perfis set pool_id = ${Mundo.uuid(leste)} where id in (${Mundo.uuid(p.conta.a!.id)}, ${Mundo.uuid(q.conta.a!.id)})`);
      const azul = await poolDoHub("Azul", "Norte", await poolDeLa("Norte"));
      const verde = await poolDoHub("Verde", "Sul", await poolDeLa("Sul"));
      // O time só é avisado de uma mudança parada há 5 minutos, contados também do acesso e da entrada dela: os dois envelhecem aqui.
      await m.sql("hub", `update public.acessos set concedido_em = now() - interval '10 minutes' where pessoa_id = ${Mundo.uuid(p.hubId)}; update public.contas_ligadas set ligado_em = now() - interval '10 minutes' where pessoa_id = ${Mundo.uuid(p.hubId)} and ligado_em is not null`);
      await m.sql("hub", `select public.definir_origem_do_cadastro('${s}')`);
      try {
        await isolar(["3.cadastro.troca"], async () => {
          const antes = { noSistema: await noSistema(p), noHub: await guardado(p.hubId) };
          const [velho, novo] = [p.nick, "pietra_nova"];
          const soSenha = new Navegador();
          await m.entrarNoHub(soSenha, m.dono.nick, m.dono.senha);
          const envio = { id: p.hubId, versao: antes.noHub.versao };
          const semCodigo = { pool: (await m.noHub(soSenha, `${D}/cadastro/pool`, { ...envio, pool: verde, certo: "sim" })).status, nick: (await m.noHub(soSenha, `${D}/cadastro/nick`, { ...envio, nick: novo })).status, nadaMudou: (await guardado(p.hubId)).versao === antes.noHub.versao };

          await mudarPool(p, verde);
          const poolEmS = await m.esperar(async () => (await noSistema(p)).pool === "Sul", 30, 1);
          await trocarNick(p, novo);
          const nickEmS = await m.esperar(async () => (await noSistema(p)).nick === novo, 30, 1);
          const depois = { noSistema: await noSistema(p), noHub: await guardado(p.hubId) };
          if (depois.noHub.nick === novo) p.nick = novo;
          const respondeuEmS = await m.esperar(async () => (await resposta(p)) === "aplicado", 15, 1);
          const paginaDizIgual = (await tela(p)).texto.includes("Igual ao daqui.");
          const login = { nickVelho: (await m.entrarNoHub(new Navegador(), velho, p.senha)).status, nickNovo: (await m.entrarNoHub(new Navegador(), novo, p.senha)).status };
          const evidencia = { antes, donoSoComASenha: semCodigo, poolChegouEmS: poolEmS, nickChegouEmS: nickEmS, depois, respondeuEmS, paginaDizIgual, login };
          if (antes.noSistema.pool !== "Leste" || antes.noHub.mandaNaPool || antes.noHub.mandaNoNick) reg("3.cadastro.troca", { estado: "erro", evidencia, motivo: "o preparo falhou: antes da troca, o Hub já mandava, ou o sistema não tinha a pool de partida" });
          else reg("3.cadastro.troca", veredito(semCodigo.pool === 403 && semCodigo.nick === 403 && semCodigo.nadaMudou && iguais(depois.noSistema, { nick: novo, pool: "Sul" }) && iguais(depois.noHub, { nick: novo, pool: "Verde" }) && respondeuEmS !== null && paginaDizIgual && login.nickVelho === 401 && login.nickNovo === 200, evidencia, "o dono mudou algo só com a senha, a pool ou o nick não chegou ao sistema, ou o nick novo não entra no Hub"));
        });

        await isolar(["3.cadastro.corte"], async () => {
          const antes = await noSistema(p);
          const nickDoHub = (await guardado(p.hubId)).nick;
          const t0 = Date.now();
          await m.cortarAvisos(s, true);
          let noCorte;
          try {
            await mudarPool(p, azul);
            // Só vale depois de a entrega ter falhado mesmo: ela corre solta.
            const falhouEmS = await m.esperar(async () => Number(await valor("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(p.hubId)} and tipo = 'mudanca' and entregue_em is null and tentativas > 0`)) > 0, 20, 1);
            // O nick muda como ela entra: sem o sistema dizer que aceita, a tela segura a troca inteira.
            const nick = await trocarNick(p, "pietra_corte");
            await m.sql("hub", `update public.pessoas set cadastro_mudou_em = now() - interval '6 minutes' where id = ${Mundo.uuid(p.hubId)}`);
            const avisouEmS = await ouvir(/PROBLEMA: A pool ou o nick de \d+ pessoas? mudou no Hub há mais de 5 minutos, e o sistema A ainda não respondeu/, t0);
            noCorte = { entregaFalhouEmS: falhouEmS, noHub: await guardado(p.hubId), noSistema: await noSistema(p), trocaDeNick: { status: nick.status, dizPorQue: nick.texto.includes("não respondeu, e sem ele não dá para trocar") }, adiantouORelogio: "5 minutos", avisouEmS };
          } finally {
            await m.cortarAvisos(s, false);
          }
          const chegouEmS = await m.esperar(async () => (await noSistema(p)).pool === "Norte", 90, 2);
          const evidencia = { antes, noCorte, chegouQuandoOCaminhoVoltouEmS: chegouEmS, depois: await noSistema(p) };
          if (antes.pool === "Norte" || noCorte.noHub.pool !== "Azul" || noCorte.entregaFalhouEmS === null) reg("3.cadastro.corte", { estado: "erro", evidencia, motivo: "o preparo falhou: a pool não mudou no Hub, ou o corte não segurou a entrega" });
          else reg("3.cadastro.corte", veredito(iguais(noCorte.noSistema, antes) && noCorte.trocaDeNick.status === 409 && noCorte.trocaDeNick.dizPorQue && noCorte.noHub.nick === nickDoHub && noCorte.avisouEmS !== null && chegouEmS !== null, evidencia, "o sistema não ficou com o de antes, o nick mudou sem ele responder, o time não foi avisado, ou a pool não chegou sozinha em 90 s"));
        });

        await isolar(["3.cadastro.recusa"], async () => {
          if ((await m.esperar(async () => (await resposta(p)) === "aplicado", 30, 1)) === null) throw new Error("o sistema ainda não tinha aplicado a mudança anterior: não daria para saber o que esta mudou");
          const antes = await noSistema(p);
          const t0 = Date.now();
          // Na pergunta: o nick é de outra conta de lá (a do time do sistema). Nem o Hub muda.
          const versao = (await guardado(p.hubId)).versao;
          const tomado = await trocarNick(p, "time_teste");
          const naPergunta = { status: tomado.status, dizPorQue: tomado.texto.includes("outra conta de lá já tem esse nick"), hubNaoMudou: (await guardado(p.hubId)).versao === versao };
          // Na gravação: o time do sistema excluiu a pool que é par da nova. O nick serve, e a função do sistema o grava ANTES de
          // chegar à pool: é isso que o banco tem de desfazer.
          const oeste = await poolDeLa("Oeste");
          const cinza = await poolDoHub("Cinza", "Oeste", oeste);
          const excluiu = await valor(s, `select public.excluir_pool_daqui(${Mundo.uuid(oeste)})`);
          const respondeu = async () => ((await m.esperar(async () => (await resposta(p)) !== "", 30, 1)) === null ? "" : resposta(p));
          await mudarPool(p, cinza);
          const soAPool = { resposta: await respondeu(), noSistema: await noSistema(p) };
          const nick = "pietra_outra";
          await trocarNick(p, nick);
          const asDuas = { resposta: await respondeu(), noSistema: await noSistema(p), noHub: await guardado(p.hubId) };
          if (asDuas.noHub.nick === nick) p.nick = nick;
          const donoVeOMotivo = (await tela(p)).texto.includes("não tem mais a pool que está como par desta");
          const avisouEmS = await ouvir(/PROBLEMA: O sistema A recusou a pool ou o nick de \d+ pessoas?/, t0);
          // Controle: corrigida a pool, os dois entram. A recusa era por ela, e o caminho estava aberto.
          await mudarPool(p, verde);
          const corrigidoEmS = await m.esperar(async () => iguais(await noSistema(p), { nick, pool: "Sul" }), 30, 1);
          const evidencia = { antes, naPergunta, poolExcluidaLa: excluiu, soAPool, asDuas, donoVeOMotivo, avisouEmS, controleCorrigidoEmS: corrigidoEmS };
          const nadaMudou = iguais(soAPool.noSistema, antes) && iguais(asDuas.noSistema, antes);
          if (!nadaMudou) reg("3.cadastro.recusa", { estado: "falhou", evidencia, motivo: "a pool ou o nick mudou no sistema que recusou" });
          else if (excluiu !== "excluida" || soAPool.resposta === "" || asDuas.resposta === "" || !iguais(asDuas.noHub, { nick, pool: "Cinza" }) || corrigidoEmS === null) reg("3.cadastro.recusa", { estado: "erro", evidencia, motivo: "um controle falhou: a troca não aconteceu no Hub, o sistema não respondeu, ou os dois não entraram depois de corrigida a pool" });
          else reg("3.cadastro.recusa", veredito(naPergunta.status === 409 && naPergunta.dizPorQue && naPergunta.hubNaoMudou && soAPool.resposta === "pool_nao_existe" && asDuas.resposta === "pool_nao_existe" && donoVeOMotivo && avisouEmS !== null, evidencia, "o sistema não disse por que recusou, o Hub trocou um nick já tomado lá, ou o time não viu o motivo"));
        });

        await isolar(["3.cadastro.antes"], async () => {
          const antes = { noSistema: await noSistema(q), noHub: await guardado(q.hubId) };
          const controle = (await tela(p, "/pool")).status; // a mesma página, de quem já entrou
          const pagina = (await tela(q, "/pool")).status;
          const envio = (await m.noHub(m.equipe, `${D}/cadastro/pool`, { id: q.hubId, versao: antes.noHub.versao, pool: verde, certo: "sim" })).status;
          // O nick dela no Hub muda, porque é o login de lá. O sistema é avisado, pergunta, e ouve que o Hub não manda nisto.
          const ultimo = Number(await valor("hub", `select coalesce(max(id), 0) from public.fila_avisos where pessoa_id = ${Mundo.uuid(q.hubId)}`));
          await trocarNick(q, "norma_nova");
          const ouviuEmS = await m.esperar(async () => Number(await valor("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(q.hubId)} and id > ${ultimo} and entregue_em is not null`)) > 0, 30, 1);
          const depois = { noSistema: await noSistema(q), noHub: await guardado(q.hubId) };
          if (depois.noHub.nick === "norma_nova") q.nick = "norma_nova";
          // Definir a origem e trocar a pool de uma pessoa não faz o Hub mandar em mais ninguém.
          const outras = Number(await valor("hub", `select count(*) from public.pessoas where (pool_manda_desde is not null or nick_manda_desde is not null) and id <> ${Mundo.uuid(p.hubId)}`));
          const evidencia = { antes, controlePaginaDeQuemJaEntrou: controle, mudarAPool: { pagina, envio }, oSistemaOuviuEmS: ouviuEmS, depois, outrasEmQueOHubManda: outras };
          if (controle !== 200 || depois.noHub.nick !== "norma_nova" || ouviuEmS === null) reg("3.cadastro.antes", { estado: "erro", evidencia, motivo: "um controle falhou: a página não abre nem para quem já entrou, ou o aviso da mudança não chegou ao sistema" });
          else reg("3.cadastro.antes", veredito(pagina === 409 && envio === 409 && iguais(depois.noSistema, { nick: "norma_teste", pool: "Leste" }) && !depois.noHub.mandaNaPool && !depois.noHub.mandaNoNick && outras === 0, evidencia, "a pool ou o nick de quem ainda não entrou pelo Hub mudou no sistema, ou o Hub passou a mandar em alguém sem um dono escolher"));
        });

        await isolar(["3.cadastro.proprio"], async () => {
          const eu = m.dono.hubId;
          const antes = await guardado(eu);
          const controle = (await tela(p, "/nick")).status;
          const paginas = [];
          for (const qual of ["/pool", "/nick"]) paginas.push((await tela(m.dono, qual)).texto.includes("Este é você"));
          const envio = { id: eu, versao: antes.versao };
          // Só o 409 não basta: o dono de teste não tem conta em sistema, e a pool seria recusada por outro motivo.
          // Cada envio precisa ser recusado por ser ele mesmo, com a frase da trava.
          const visitas = { pool: await m.noHub(m.equipe, `${D}/cadastro/pool`, { ...envio, pool: verde, certo: "sim" }), nick: await m.noHub(m.equipe, `${D}/cadastro/nick`, { ...envio, nick: "dono_novo" }), deNovo: await m.noHub(m.equipe, `${D}/cadastro/de-novo`, { id: eu }) };
          const envios = { pool: visitas.pool.status, nick: visitas.nick.status, deNovo: visitas.deNovo.status };
          const recusadoPorSerEle = { pool: visitas.pool.texto.includes("Este é você"), nick: visitas.nick.texto.includes("Este é você"), deNovo: visitas.deNovo.texto.includes("Este é você") };
          const depois = await guardado(eu);
          const evidencia = { controlePaginaDeOutraPessoa: controle, asPaginasDizemQueEEle: paginas, envios, recusadoPorSerEle, antes, depois };
          if (controle !== 200) reg("3.cadastro.proprio", { estado: "erro", evidencia, motivo: "o controle falhou: a página não abre nem para outra pessoa" });
          else reg("3.cadastro.proprio", veredito(paginas.every(Boolean) && Object.values(envios).every((x) => x === 409) && Object.values(recusadoPorSerEle).every(Boolean) && depois.versao === antes.versao && depois.nick === antes.nick, evidencia, "o dono mudou a própria pool ou o próprio nick pela tela, ou foi recusado por outro motivo"));
        });
      } finally {
        await m.sql("hub", "select public.definir_origem_do_cadastro(null)");
      }
    },
  },
];

/** Os grupos que rodam num modo. */
export const gruposDoModo = (modo: Modo): Grupo[] => GRUPOS.filter((g) => (g.modos ?? ["com-gatilho"]).includes(modo));
