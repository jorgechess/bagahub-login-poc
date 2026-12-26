// O vigia do Hub como função do Supabase. Quem chama é a tarefa agendada do próprio banco (agendar/vigia.sql).
// Publicar com --no-verify-jwt: quem confere o pedido é o segredo abaixo. NÃO foi publicada nem rodada no Supabase.
// Segredos: VIGIA_SEGREDO, HUB_SISTEMAS ({"a":{"web":"https://...","segredo":"..."}}), AVISO_TIPO, AVISO_URL.
import type { Ler } from "../../../../src/vigia/aviso.ts";
import { configurarHub } from "../../../../src/vigia/configurar.ts";
import { criarVigiaDoHub } from "../../../../src/vigia/hub.ts";
import { atenderPedido } from "../../../../src/vigia/pedido.ts";

export const configurar = configurarHub;

const deno = (globalThis as { Deno?: { env: { get: Ler }; serve(h: (r: Request) => Promise<Response>): void } }).Deno;
if (deno) {
  const ler: Ler = (n) => deno.env.get(n);
  deno.serve((req) => atenderPedido(req, ler("VIGIA_SEGREDO"), () => criarVigiaDoHub(configurar(ler)).vigiar()));
}
