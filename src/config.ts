// Endereços, portas e nomes fixos da prova. Nenhum segredo aqui.
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export type Papel = "hub" | "a" | "b";
export type Sistema = "a" | "b";

export const RAIZ = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PASTA_SEGREDOS = join(RAIZ, ".segredos");
export const PASTA_RESULTADOS = join(RAIZ, "resultados");

/** Nome pelo qual os contêineres alcançam a máquina. No executor, /etc/hosts aponta o mesmo nome para 127.0.0.1. */
export const HOST_INTERNO = process.env.POC_HOST_INTERNO ?? "host.docker.internal";

export const PORTAS = {
  hub: { api: 54321, web: 3100 },
  a: { api: 55321, web: 3101 },
  b: { api: 56321, web: 3102 },
  falso: 3200,
  /** Porteiro: a única porta que o endereço público temporário alcança (src/prova/porteiro.ts). */
  porteiro: 3300,
} as const;

/** Domínio dos endereços internos. Não recebe correio. */
export const DOMINIO_INTERNO = "contas.interno.test";
export const PROVEDOR_HUB = "custom:hub";
/** Identificador do Hub como cliente do provedor falso. */
export const CLIENTE_NO_FALSO = "hub-teste";
/** Nome do projeto local do Hub na CLI (hub/supabase/config.toml); os contêineres levam esse nome. */
export const PROJETO_DO_HUB = "poc-hub";
/** O "Google" falso entra no Hub pelo provedor embutido keycloak, que aceita endereço próprio. */
export const PROVEDOR_GOOGLE_FALSO = "keycloak";

export const urlApi = (p: Papel) => `http://127.0.0.1:${PORTAS[p].api}`;
export const urlWeb = (p: Papel) => `http://127.0.0.1:${PORTAS[p].web}`;
/**
 * Emissor do Hub sem endereço público. O provedor OIDC próprio do Supabase recusa este valor (exige HTTPS
 * público); ele fica como valor inicial do config.toml e é trocado pelo endereço temporário antes de o Hub subir.
 */
export const EMISSOR_LOCAL = `http://${HOST_INTERNO}:${PORTAS.hub.api}/auth/v1`;
export const URL_FALSO = `http://${HOST_INTERNO}:${PORTAS.falso}`;
export const retornoDoSistema = (s: Sistema) => `${urlApi(s)}/auth/v1/callback`;

/** Mensagens do gancho do token do Hub. Os testes exigem vê-las para afirmar que foi o gancho que recusou. */
export const MSG_H4_SEM_ACESSO = "Sem acesso a este sistema";
export const MSG_H4_TROCAR_SENHA = "Troque a senha no Hub";
/** Mensagens do gancho do token dos sistemas e do gatilho das identidades (migração do sistema). */
export const MSG_S2_IDENTIDADE = "não é a que o time confirmou";
export const MSG_S2_SEM_CONFIRMACAO = "ainda não confirmada pelo time";
export const MSG_S2_SUSPENSA = "Entrada suspensa por alguns minutos";
export const MSG_S2_SESSAO_ENCERRADA = "Sessão encerrada";
export const MSG_GATILHO_IDENTIDADE = "não prevista para esta conta";
export const MSG_GATILHO_DESLIGAR = "Só o time desliga a identidade do Hub";
export const MSG_S2_SEM_PROTECAO = "a proteção das contas está desligada ou voltou há pouco";
export const MSG_CREDENCIAL = "não podem ser trocados agora";
/** Gancho do token, na conta que o time ainda não abriu para o Hub (migração da convivência). */
export const MSG_S2_NAO_LIBERADA = "ainda não abriu a entrada pelo Hub";

/** A guarda da senha: no sistema, em conta que já virou; no Hub, em qualquer conta. */
export const MSG_SENHA_NO_HUB = "A senha desta conta é trocada no Hub";
export const MSG_SENHA_SO_PELA_PAGINA = "A senha do Hub só é trocada pela página do Hub";
/** Gancho do token do sistema: a reserva não abre com senha que o Hub já trocou. */
export const MSG_S2_SENHA_VENCIDA = "A senha desta conta mudou no Hub";

export const JANELA_CONSULTA_S = 60;
export const JANELA_BANCO_S = 240;
export const PRAZO_S = 300;
/** O máximo de uma reserva. Quando a automática liga (3 falhas em 90 s) quem decide é o banco: queda_falhou. */
export const RESERVA_HORAS = 12;

export interface Segredos {
  chaveSistema: Record<Sistema, string>;
  hubParaSistema: Record<Sistema, string>;
  /** Com ele a tarefa agendada acorda o vigia. */
  vigia: string;
  /** Com ela cada servidor de páginas cifra as sessões que guarda no banco. Uma por servidor. */
  sessao: Record<Papel, string>;
  segredoGoogleFalso: string;
  senhaDono: string;
}

export type Chaves = Record<Papel, { anon: string; servico: string; db: string }>;

export interface Ambiente {
  /** `db` é o endereço do Postgres local, lido de "supabase status" (usado só para conferir o banco nos testes). */
  chaves: Chaves;
  clientes: Record<Sistema, { id: string; segredo: string }>;
  provedor: Record<Sistema, { ok: boolean; status: number; mensagem: string }>;
  versoesAuth: Record<Papel, string>;
  /** Emissor com que o Hub subiu e que foi cadastrado nos sistemas. */
  emissor: string;
}

/** Endereço público temporário do Hub, gravado por "npm run tunel" antes de o Hub subir. */
export interface Emissor {
  /** Ex.: https://nome-sorteado.trycloudflare.com */
  tunel: string;
  /** O emissor do Hub: `<tunel>/auth/v1`, sem barra no fim. */
  emissor: string;
}

function ler<T>(nome: string): T {
  const caminho = join(PASTA_SEGREDOS, nome);
  if (!existsSync(caminho)) throw new Error(`Falta ${caminho}. Rode "npm run segredos" e "npm run preparar".`);
  return JSON.parse(readFileSync(caminho, "utf8")) as T;
}

export const lerSegredos = () => ler<Segredos>("segredos.json");
export const lerAmbiente = () => ler<Ambiente>("ambiente.json");
export const lerChaves = () => ler<Chaves>("chaves.json");

/** O endereço público do Hub, se o túnel foi aberto; senão null (e o provedor próprio será recusado). */
export function lerEmissor(): Emissor | null {
  const caminho = join(PASTA_SEGREDOS, "emissor.json");
  return existsSync(caminho) ? (JSON.parse(readFileSync(caminho, "utf8")) as Emissor) : null;
}
