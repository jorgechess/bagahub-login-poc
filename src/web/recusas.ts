// O que a tela diz quando o Auth recusa uma entrada. O texto dele chega pelo endereço, que qualquer um monta, ou no corpo de
// uma resposta: nunca vai para a tela. Ela mostra só frases daqui e, no máximo, um código desta lista. O original vai para o
// registro, limpo (paraRegistro).
import { marca } from "./marca.ts";
import { EQUIPE } from "./pagina.ts";
import { MSG_S2_IDENTIDADE, MSG_S2_NAO_LIBERADA, MSG_S2_SEM_CONFIRMACAO, MSG_S2_SEM_PROTECAO, MSG_S2_SENHA_VENCIDA, MSG_S2_SESSAO_ENCERRADA, MSG_S2_SUSPENSA } from "../config.ts";

const DE_NOVO = "A entrada demorou demais ou já foi usada. Comece de novo.";
const FALHOU = `Algo falhou no caminho. Espere um minuto e tente de novo. Se continuar, fale com ${EQUIPE}.`;
const SEM_MOTIVO = "Não deu para entrar agora. Comece de novo.";

/** Códigos do Auth que uma entrada ou ligação pode receber (internal/api/apierrors, v2.200.0), e o que eles querem dizer. */
const POR_CODIGO: Record<string, string> = {
  signup_disabled: "Essa conta do Google ou do Discord não está ligada a nenhuma conta daqui.",
  identity_already_exists: "Essa conta do Google ou do Discord já está ligada a uma conta daqui.",
  user_banned: "Esta conta está bloqueada.",
  flow_state_not_found: DE_NOVO,
  flow_state_expired: DE_NOVO,
  flow_state_already_used: DE_NOVO,
  bad_code_verifier: DE_NOVO,
  bad_oauth_state: DE_NOVO,
  bad_oauth_callback: DE_NOVO,
  session_not_found: "Sua entrada acabou. Entre de novo.",
  session_expired: "Sua entrada acabou. Entre de novo.",
  manual_linking_disabled: "Ligar contas está desativado agora.",
  provider_disabled: "Essa forma de entrar está desativada agora.",
  oauth_provider_not_supported: "Essa forma de entrar está desativada agora.",
  over_request_rate_limit: "Muitas tentativas seguidas. Espere um minuto e tente de novo.",
  request_timeout: FALHOU,
  hook_timeout: FALHOU,
  hook_timeout_after_retry: FALHOU,
  unexpected_failure: FALHOU,
};

/** As recusas do nosso próprio banco (o gancho do token do sistema), reconhecidas pelo trecho fixo de cada uma. */
const DO_GANCHO: [trecho: string, frase: string][] = [
  [MSG_S2_IDENTIDADE, `A conta do ${marca.nome} com que você entrou ${MSG_S2_IDENTIDADE} para este sistema. Fale com ${EQUIPE}.`],
  [MSG_S2_SEM_CONFIRMACAO, `Conta ${MSG_S2_SEM_CONFIRMACAO} para este sistema.`],
  [MSG_S2_SUSPENSA, `${MSG_S2_SUSPENSA} nesta conta. Tente de novo em instantes.`],
  [MSG_S2_SEM_PROTECAO, `A entrada pelo ${marca.nome} parou por segurança: ${MSG_S2_SEM_PROTECAO}. Espere alguns minutos e tente de novo. Se continuar, fale com ${EQUIPE}.`],
  [MSG_S2_NAO_LIBERADA, `Este sistema ${MSG_S2_NAO_LIBERADA} para esta conta. Use o login de sempre.`],
  [MSG_S2_SENHA_VENCIDA, `${MSG_S2_SENHA_VENCIDA}, e a nova ainda não chegou a este sistema. Fale com ${EQUIPE}.`],
  [MSG_S2_SESSAO_ENCERRADA, `${MSG_S2_SESSAO_ENCERRADA}: entre de novo.`],
  ["outra entrada social ligada", `Esta conta tem outra entrada social ligada, e por isso a entrada pelo Hub está parada nela. Fale com ${EQUIPE}.`],
  ["Entrada parada nesta conta", `Entrada parada nesta conta. Fale com ${EQUIPE}.`],
  ["Acesso retirado neste sistema", `Acesso retirado neste sistema. Fale com ${EQUIPE}.`],
];

const comCodigo = (codigo: unknown) => (typeof codigo === "string" && Object.hasOwn(POR_CODIGO, codigo) ? `${POR_CODIGO[codigo]} [${codigo}]` : null);

/** A recusa veio no endereço: só o código conta, e só se for da lista. */
export const recusaNoEndereco = (q: URLSearchParams) => comCodigo(q.get("error_code")) ?? SEM_MOTIVO;
/** A recusa veio na resposta do Auth ao nosso pedido. */
export function recusaNaResposta(corpo: unknown): string {
  const { error_code, code, msg, message } = (corpo && typeof corpo === "object" ? corpo : {}) as Record<string, unknown>;
  const texto = String(msg ?? message ?? "");
  return DO_GANCHO.find(([trecho]) => texto.includes(trecho))?.[1] ?? comCodigo(error_code) ?? comCodigo(code) ?? SEM_MOTIVO;
}
