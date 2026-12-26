// O vigia do Hub como função do Supabase. Quem chama é a tarefa agendada do próprio banco (agendar/vigia.sql).
// Publicar com --no-verify-jwt: quem confere o pedido é o segredo abaixo. NÃO foi publicada nem rodada no Supabase.
// Segredos: VIGIA_SEGREDO, HUB_SISTEMAS ({"a":{"web":"https://...","segredo":"..."}}), AVISO_TIPO, AVISO_URL.
import { destinoDoAmbiente, type Ler } from "../../../../src/vigia/aviso.ts";
import { criarVigiaDoHub, type ConfigDoVigiaDoHub } from "../../../../src/vigia/hub.ts";
import { atenderPedido, chaveDeServico, exigir } from "../../../../src/vigia/pedido.ts";

export function configurar(ler: Ler): ConfigDoVigiaDoHub {
  const sistemas = JSON.parse(exigir(ler, "HUB_SISTEMAS")) as Record<string, { web: string; segredo: string }>;
  return {
    api: exigir(ler, "SUPABASE_URL"),
    servico: chaveDeServico(ler),
    webDoSistema: Object.fromEntries(Object.entries(sistemas).map(([s, v]) => [s, v.web])),
    hubParaSistema: Object.fromEntries(Object.entries(sistemas).map(([s, v]) => [s, v.segredo])),
    aviso: destinoDoAmbiente(ler),
  };
}

const deno = (globalThis as { Deno?: { env: { get: Ler }; serve(h: (r: Request) => Promise<Response>): void } }).Deno;
if (deno) {
  const ler: Ler = (n) => deno.env.get(n);
  deno.serve((req) => atenderPedido(req, ler("VIGIA_SEGREDO"), () => criarVigiaDoHub(configurar(ler)).vigiar()));
}
