// De onde cada vigia tira a configuração. A função publicada lê do ambiente; o ensaio no hospedado
// (prova-hospedada/vigilancia) lê os mesmos nomes do banco dele, para nenhum segredo passar por mão de gente.
import { destinoDoAmbiente, type Ler } from "./aviso.ts";
import type { ConfigDoVigiaDoHub } from "./hub.ts";
import { chaveDeServico, exigir } from "./pedido.ts";
import type { ConfigDoVigiaDoSistema } from "./sistema.ts";

/** HUB_SISTEMAS: {"a":{"web":"https://...","segredo":"..."}} */
export function configurarHub(ler: Ler): ConfigDoVigiaDoHub {
  const sistemas = JSON.parse(exigir(ler, "HUB_SISTEMAS")) as Record<string, { web: string; segredo: string }>;
  return {
    api: exigir(ler, "SUPABASE_URL"),
    servico: chaveDeServico(ler),
    webDoSistema: Object.fromEntries(Object.entries(sistemas).map(([s, v]) => [s, v.web])),
    hubParaSistema: Object.fromEntries(Object.entries(sistemas).map(([s, v]) => [s, v.segredo])),
    aviso: destinoDoAmbiente(ler),
  };
}

export function configurarSistema(ler: Ler): ConfigDoVigiaDoSistema {
  return {
    sistema: exigir(ler, "HUB_SISTEMA") as ConfigDoVigiaDoSistema["sistema"],
    api: exigir(ler, "SUPABASE_URL"),
    servico: chaveDeServico(ler),
    hubApi: exigir(ler, "HUB_API"),
    hubAnon: exigir(ler, "HUB_ANON"),
    chaveSistema: exigir(ler, "HUB_CHAVE"),
    ...(ler("HUB_ESQUEMA") ? { esquema: ler("HUB_ESQUEMA") } : {}),
    aviso: destinoDoAmbiente(ler),
  };
}
