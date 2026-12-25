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
/** Emissor do Hub como os contêineres dos sistemas o enxergam (degrau "a" do teste 0.2). */
export const EMISSOR_HUB = `http://${HOST_INTERNO}:${PORTAS.hub.api}/auth/v1`;
export const URL_FALSO = `http://${HOST_INTERNO}:${PORTAS.falso}`;
export const retornoDoSistema = (s: Sistema) => `${urlApi(s)}/auth/v1/callback`;

/** Mensagens do gancho do token do Hub. Os testes exigem vê-las para afirmar que foi o gancho que recusou. */
export const MSG_H4_SEM_ACESSO = "Sem acesso a este sistema";
export const MSG_H4_TROCAR_SENHA = "Troque a senha no Hub";

export const JANELA_CONSULTA_S = 60;
export const JANELA_BANCO_S = 240;
export const PRAZO_S = 300;
export const RESERVA_HORAS = 12;
export const RESERVA_FALHAS = 3;
export const RESERVA_INTERVALO_S = 90;

export interface Segredos {
  chaveSistema: Record<Sistema, string>;
  hubParaSistema: Record<Sistema, string>;
  segredoGoogleFalso: string;
  senhaDono: string;
}

export interface Ambiente {
  /** `db` é o endereço do Postgres local, lido de "supabase status" (usado só para conferir o banco nos testes). */
  chaves: Record<Papel, { anon: string; servico: string; db: string }>;
  clientes: Record<Sistema, { id: string; segredo: string }>;
  provedor: Record<Sistema, { ok: boolean; status: number; mensagem: string }>;
  versoesAuth: Record<Papel, string>;
}

function ler<T>(nome: string): T {
  const caminho = join(PASTA_SEGREDOS, nome);
  if (!existsSync(caminho)) throw new Error(`Falta ${caminho}. Rode "npm run segredos" e "npm run preparar".`);
  return JSON.parse(readFileSync(caminho, "utf8")) as T;
}

export const lerSegredos = () => ler<Segredos>("segredos.json");
export const lerAmbiente = () => ler<Ambiente>("ambiente.json");
