// A porta do vigia: quem bate é a tarefa agendada do banco, com um segredo que só serve para isto (acordar o vigia).
// Usada pela função do Supabase (Deno) e pelo servidor da prova (Node).
import type { Ler } from "./aviso.ts";

/** Compara sem parar no primeiro caractere diferente. Segredo vazio ou curto nunca confere. */
export function confere(recebido: string | null | undefined, segredo: string | undefined): boolean {
  if (!segredo || segredo.length < 16) return false;
  const [a, b] = [new TextEncoder().encode(recebido ?? ""), new TextEncoder().encode(`Bearer ${segredo}`)];
  let dif = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) dif |= (a[i] ?? 0) ^ b[i]!;
  return dif === 0;
}

export async function atender(autorizacao: string | null | undefined, segredo: string | undefined, vigiar: () => Promise<unknown>): Promise<{ status: number; corpo: unknown }> {
  if (!confere(autorizacao, segredo)) return { status: 401, corpo: { erro: "não autorizado" } };
  try {
    return { status: 200, corpo: await vigiar() };
  } catch (e) {
    console.error("o vigia não terminou a volta:", e instanceof Error ? e.message : String(e));
    return { status: 500, corpo: { erro: "a volta não terminou" } };
  }
}

/** O mesmo, com o pedido e a resposta do padrão da web. */
export async function atenderPedido(req: Request, segredo: string | undefined, vigiar: () => Promise<unknown>): Promise<Response> {
  const r = req.method === "POST" ? await atender(req.headers.get("authorization"), segredo, vigiar) : { status: 405, corpo: { erro: "só POST" } };
  return new Response(JSON.stringify(r.corpo), { status: r.status, headers: { "content-type": "application/json" } });
}

/** Um segredo que tem de existir. O erro diz o nome, nunca o valor. */
export function exigir(ler: Ler, nome: string): string {
  const v = ler(nome);
  if (!v) throw new Error(`falta configurar ${nome}`);
  return v;
}

/** A chave de serviço que o Supabase entrega à função: a nova (um dicionário) ou a antiga. */
export function chaveDeServico(ler: Ler): string {
  try {
    const nova = Object.values(JSON.parse(ler("SUPABASE_SECRET_KEYS") ?? "{}") as Record<string, unknown>).find((v) => typeof v === "string" && v);
    if (typeof nova === "string") return nova;
  } catch {
    /* não é um dicionário: vale a antiga */
  }
  return exigir(ler, "SUPABASE_SERVICE_ROLE_KEY");
}
