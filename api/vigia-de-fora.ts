// O vigia de fora na Vercel. Quem chama é o agendador dela, a cada minuto (vercel.json), com CRON_SECRET no cabeçalho.
// Segredos do ambiente: CRON_SECRET, VIGIADOS (lista de {nome, api, anon, chave}), AVISO_TIPO e AVISO_URL.
// NÃO foi publicado nem rodado na Vercel. O passo a passo está em agendar/LEIA.md.
import { destinoDoAmbiente } from "../src/vigia/aviso.ts";
import { novaLembranca, olharDeFora, vigiadosDoAmbiente } from "../src/vigia/fora.ts";
import { atender } from "../src/vigia/pedido.ts";

// Quase sempre termina em 1 segundo. Só espera, por até 90, quando algum vigia está perto de contar como parado.
export const config = { maxDuration: 300 };

const ler = (nome: string) => process.env[nome];
const lembranca = novaLembranca();

export async function GET(request: Request): Promise<Response> {
  const r = await atender(request.headers.get("authorization"), ler("CRON_SECRET"), () => olharDeFora(vigiadosDoAmbiente(ler), destinoDoAmbiente(ler), lembranca));
  return new Response(JSON.stringify(r.corpo), { status: r.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
