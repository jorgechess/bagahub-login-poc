// O vigia de um sistema como função do Supabase (o mesmo arquivo vale para o Sistema A e o B). Quem chama é a tarefa
// agendada do próprio banco (agendar/vigia.sql). Publicar com --no-verify-jwt: quem confere o pedido é o segredo abaixo.
// NÃO foi publicada nem rodada no Supabase.
// Segredos: VIGIA_SEGREDO, HUB_API, HUB_ANON, HUB_SISTEMA (a ou b), HUB_CHAVE, AVISO_TIPO, AVISO_URL.
import { destinoDoAmbiente, type Ler } from "../../../../src/vigia/aviso.ts";
import { atenderPedido, chaveDeServico, exigir } from "../../../../src/vigia/pedido.ts";
import { criarVigiaDoSistema, type ConfigDoVigiaDoSistema } from "../../../../src/vigia/sistema.ts";

export function configurar(ler: Ler): ConfigDoVigiaDoSistema {
  return {
    sistema: exigir(ler, "HUB_SISTEMA") as ConfigDoVigiaDoSistema["sistema"],
    api: exigir(ler, "SUPABASE_URL"),
    servico: chaveDeServico(ler),
    hubApi: exigir(ler, "HUB_API"),
    hubAnon: exigir(ler, "HUB_ANON"),
    chaveSistema: exigir(ler, "HUB_CHAVE"),
    aviso: destinoDoAmbiente(ler),
  };
}

const deno = (globalThis as { Deno?: { env: { get: Ler }; serve(h: (r: Request) => Promise<Response>): void } }).Deno;
if (deno) {
  const ler: Ler = (n) => deno.env.get(n);
  deno.serve((req) => atenderPedido(req, ler("VIGIA_SEGREDO"), () => criarVigiaDoSistema(configurar(ler)).vigiar()));
}
