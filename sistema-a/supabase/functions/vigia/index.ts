// O vigia de um sistema como função do Supabase (o mesmo arquivo vale para o Sistema A e o B). Quem chama é a tarefa
// agendada do próprio banco (agendar/vigia.sql). Publicar com --no-verify-jwt: quem confere o pedido é o segredo abaixo.
// NÃO foi publicada nem rodada no Supabase.
// Segredos: VIGIA_SEGREDO, HUB_API, HUB_ANON, HUB_SISTEMA (a ou b), HUB_CHAVE, AVISO_TIPO, AVISO_URL.
// HUB_ESQUEMA: só num sistema que instalou o pacote de padrao/ (hub_login).
import type { Ler } from "../../../../src/vigia/aviso.ts";
import { configurarSistema } from "../../../../src/vigia/configurar.ts";
import { atenderPedido } from "../../../../src/vigia/pedido.ts";
import { criarVigiaDoSistema } from "../../../../src/vigia/sistema.ts";

export const configurar = configurarSistema;

const deno = (globalThis as { Deno?: { env: { get: Ler }; serve(h: (r: Request) => Promise<Response>): void } }).Deno;
if (deno) {
  const ler: Ler = (n) => deno.env.get(n);
  deno.serve((req) => atenderPedido(req, ler("VIGIA_SEGREDO"), () => criarVigiaDoSistema(configurar(ler)).vigiar()));
}
