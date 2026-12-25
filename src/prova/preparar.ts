// Depois de "supabase start" nos três: lê as chaves locais, cria os clientes OAuth no Hub, cadastra os
// sistemas e tenta cadastrar o provedor próprio em A e B (teste 0.2, degrau "a"). Grava .segredos/ambiente.json.
// Se o provedor for recusado, a prova continua: os casos que dependem dele saem "não respondido".
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EMISSOR_HUB, PASTA_SEGREDOS, PROVEDOR_HUB, RAIZ, lerSegredos, retornoDoSistema, urlApi, urlWeb, type Ambiente, type Papel, type Sistema } from "../config.ts";
import { Auth, Dados } from "../lib/supabase.ts";
import { hashDaChave } from "../lib/regras.ts";

const PASTAS: Record<Papel, string> = { hub: "hub", a: "sistema-a", b: "sistema-b" };

export function lerChavesDoStatus(saida: string): { anon: string; servico: string; db: string } {
  const mapa = new Map<string, string>();
  for (const linha of saida.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*"?([^"]*)"?\s*$/.exec(linha);
    if (m) mapa.set(m[1]!, m[2]!);
  }
  const anon = mapa.get("ANON_KEY") ?? mapa.get("PUBLISHABLE_KEY");
  const servico = mapa.get("SERVICE_ROLE_KEY") ?? mapa.get("SECRET_KEY");
  const db = mapa.get("DB_URL") ?? mapa.get("DATABASE_URL");
  if (!anon || !servico || !db) throw new Error("não achei as chaves na saída de 'supabase status -o env'");
  return { anon, servico, db };
}

const mascarar = (v: string) => {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${v}`);
};

async function principal(): Promise<void> {
  const segredos = lerSegredos();
  const chaves = {} as Ambiente["chaves"];
  const versoesAuth = {} as Ambiente["versoesAuth"];

  for (const papel of ["hub", "a", "b"] as const) {
    const saida = execFileSync("supabase", ["status", "-o", "env", "--workdir", join(RAIZ, PASTAS[papel])], { encoding: "utf8" });
    chaves[papel] = lerChavesDoStatus(saida);
    mascarar(chaves[papel].servico);
    const saude = await new Auth(urlApi(papel), chaves[papel].anon).saude();
    if (!saude.ok) throw new Error(`o Auth de "${papel}" não respondeu (${saude.status})`);
    versoesAuth[papel] = String(saude.corpo?.version ?? "desconhecida");
    console.log(`[${papel}] Auth no ar, versão ${versoesAuth[papel]}`);
  }

  const hubAdmin = new Auth(urlApi("hub"), chaves.hub.servico);
  const hubBanco = new Dados(urlApi("hub"), chaves.hub.servico);
  const clientes = {} as Ambiente["clientes"];
  const provedor = {} as Ambiente["provedor"];

  for (const s of ["a", "b"] as const satisfies readonly Sistema[]) {
    const c = await hubAdmin.criarClienteOAuth({
      client_name: `Sistema ${s.toUpperCase()} (prova)`,
      redirect_uris: [retornoDoSistema(s)],
      client_type: "confidential",
      token_endpoint_auth_method: "client_secret_basic",
      grant_types: ["authorization_code", "refresh_token"],
    });
    if (!c.ok || !c.corpo.client_id || !c.corpo.client_secret) {
      throw new Error(`cliente OAuth do sistema ${s} não foi criado (${c.status}): ${JSON.stringify(c.corpo)}`);
    }
    mascarar(c.corpo.client_secret);
    clientes[s] = { id: c.corpo.client_id, segredo: c.corpo.client_secret };

    const linha = await hubBanco.gravar(
      "sistemas",
      { id: s, nome: `Sistema ${s.toUpperCase()}`, client_id: c.corpo.client_id, url_aviso: `${urlWeb(s)}/api/hub/aviso`, chave_hash: hashDaChave(segredos.chaveSistema[s]) },
      "id",
    );
    if (!linha.ok) throw new Error(`sistema ${s} não foi gravado no Hub: ${JSON.stringify(linha.corpo)}`);

    // Teste 0.2, degrau "a": o provedor próprio com o emissor local do Hub. O esperado é a recusa (HTTPS).
    const p = await new Auth(urlApi(s), chaves[s].servico).criarProvedor({
      provider_type: "oidc",
      identifier: PROVEDOR_HUB,
      name: "Hub",
      client_id: c.corpo.client_id,
      client_secret: c.corpo.client_secret,
      issuer: EMISSOR_HUB,
      scopes: ["openid", "email", "profile"],
    });
    const mensagem = typeof p.corpo === "string" ? p.corpo : String(p.corpo?.message ?? p.corpo?.msg ?? JSON.stringify(p.corpo));
    provedor[s] = { ok: p.ok, status: p.status, mensagem: mensagem.slice(0, 300) };
    console.log(`[${s}] provedor próprio: ${p.ok ? "aceito" : `recusado (${p.status}) ${provedor[s].mensagem}`}`);
  }

  const ambiente: Ambiente = { chaves, clientes, provedor, versoesAuth };
  writeFileSync(join(PASTA_SEGREDOS, "ambiente.json"), JSON.stringify(ambiente, null, 2), { mode: 0o600 });
  console.log("Ambiente gravado em .segredos/ambiente.json (fora do git).");
}

if (process.argv[1]?.endsWith("preparar.ts")) {
  principal().catch((e: unknown) => {
    console.error("PREPARO FALHOU:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
