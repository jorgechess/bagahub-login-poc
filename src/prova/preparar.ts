// Depois de "supabase start" nos três. Em ordem:
//   1. lê as chaves locais e grava .segredos/chaves.json (o porteiro precisa da chave pública do Hub);
//   2. CHECAGEM CURTA do endereço público do Hub: descoberta, chaves e rotas fechadas;
//   3. cria os clientes OAuth no Hub e cadastra os sistemas;
//   4. cadastra o provedor próprio em A e B, com o endereço público como emissor (teste 0.2a).
// Qualquer falha em 2 ou 4 para a execução AQUI, com a mensagem inteira no registro, antes da prova longa.
// O que é gravado em resultados/checagem.json é público: não leva chave nem segredo.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS, PASTA_SEGREDOS, PROVEDOR_HUB, RAIZ, lerEmissor, lerSegredos, retornoDoSistema, urlApi, urlWeb, type Ambiente, type Chaves, type Papel, type Sistema } from "../config.ts";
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

export interface Descoberta {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  jwks_uri?: string;
  userinfo_endpoint?: string;
  id_token_signing_alg_values_supported?: string[];
}

/**
 * O que o Auth dos sistemas vai conferir, conferido antes por nós: o emissor do documento é igual, letra por
 * letra, ao que será cadastrado; todo endereço é HTTPS e começa pelo emissor; o Hub assina com ES256.
 * Devolve a lista de problemas (vazia = certo).
 */
export function problemasDaDescoberta(doc: Descoberta, emissor: string): string[] {
  const p: string[] = [];
  if (doc.issuer !== emissor) p.push(`emissor do documento é "${doc.issuer}", esperado "${emissor}"`);
  for (const campo of ["authorization_endpoint", "token_endpoint", "jwks_uri", "userinfo_endpoint"] as const) {
    const v = doc[campo];
    if (typeof v !== "string" || !v.startsWith(`${emissor}/`)) p.push(`${campo} não começa pelo emissor: "${v}"`);
    else if (!v.startsWith("https://")) p.push(`${campo} não é HTTPS`);
  }
  if (!doc.id_token_signing_alg_values_supported?.includes("ES256")) p.push("o documento não lista ES256");
  return p;
}

/** Busca com novas tentativas: o nome do endereço temporário pode levar alguns segundos para existir. */
export async function buscar(url: string, tentativas = 30): Promise<{ status: number; texto: string }> {
  let ultimo = "sem resposta";
  for (let i = 0; i < tentativas; i++) {
    try {
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(8000) });
      const texto = await r.text();
      if (r.status < 500) return { status: r.status, texto };
      ultimo = `HTTP ${r.status}: ${texto.slice(0, 300)}`;
    } catch (e) {
      ultimo = e instanceof Error ? `${e.message}${e.cause instanceof Error ? ` (${e.cause.message})` : ""}` : String(e);
    }
    await new Promise((ok) => setTimeout(ok, 3000));
  }
  throw new Error(`${url} não respondeu depois de ${tentativas} tentativas. Última: ${ultimo}`);
}

const mascarar = (v: string) => {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${v}`);
};

async function principal(): Promise<void> {
  const segredos = lerSegredos();
  const chaves = {} as Chaves;
  const versoesAuth = {} as Ambiente["versoesAuth"];
  const checagem: Record<string, unknown> = {};
  const gravarChecagem = () => {
    mkdirSync(PASTA_RESULTADOS, { recursive: true });
    writeFileSync(join(PASTA_RESULTADOS, "checagem.json"), JSON.stringify(checagem, null, 2));
  };
  const parar = (mensagem: string): never => {
    checagem.parou = mensagem;
    gravarChecagem();
    throw new Error(mensagem);
  };

  // 1. chaves
  for (const papel of ["hub", "a", "b"] as const) {
    const saida = execFileSync("supabase", ["status", "-o", "env", "--workdir", join(RAIZ, PASTAS[papel])], { encoding: "utf8" });
    chaves[papel] = lerChavesDoStatus(saida);
    mascarar(chaves[papel].servico);
    mascarar(chaves[papel].anon);
  }
  mkdirSync(PASTA_SEGREDOS, { recursive: true });
  writeFileSync(join(PASTA_SEGREDOS, "chaves.json"), JSON.stringify(chaves, null, 2), { mode: 0o600 });
  for (const papel of ["hub", "a", "b"] as const) {
    const saude = await new Auth(urlApi(papel), chaves[papel].anon).saude();
    if (!saude.ok) parar(`o Auth de "${papel}" não respondeu (${saude.status})`);
    versoesAuth[papel] = String(saude.corpo?.version ?? "desconhecida");
    console.log(`[${papel}] Auth no ar, versão ${versoesAuth[papel]}`);
  }
  checagem.versoesAuth = versoesAuth;

  // 2. checagem curta do endereço público
  const publico = lerEmissor();
  if (!publico) return parar("não há endereço público para o Hub (.segredos/emissor.json): o túnel não abriu. Sem ele o provedor próprio é recusado (exige HTTPS público).");
  const { emissor, tunel } = publico;
  checagem.emissor = emissor;
  console.log(`Checagem do endereço público do Hub: ${emissor}`);

  const d = await buscar(`${emissor}/.well-known/openid-configuration`);
  let doc: Descoberta = {};
  try {
    doc = JSON.parse(d.texto) as Descoberta;
  } catch {
    /* tratado abaixo */
  }
  const problemas = d.status === 200 ? problemasDaDescoberta(doc, emissor) : [`a descoberta respondeu HTTP ${d.status}: ${d.texto.slice(0, 500)}`];
  checagem.descoberta = { status: d.status, documento: doc, problemas };
  if (problemas.length > 0) parar(`descoberta do Hub com problema:\n  - ${problemas.join("\n  - ")}`);

  const j = await buscar(doc.jwks_uri!);
  let chavesPublicas: { kty?: string; alg?: string; kid?: string }[] = [];
  try {
    chavesPublicas = (JSON.parse(j.texto) as { keys?: typeof chavesPublicas }).keys ?? [];
  } catch {
    /* tratado abaixo */
  }
  checagem.jwks = { status: j.status, chaves: chavesPublicas.map((k) => ({ kty: k.kty, alg: k.alg, kid: k.kid })) };
  if (j.status !== 200 || !chavesPublicas.some((k) => k.kty === "EC")) parar(`as chaves públicas do Hub não vieram como esperado (HTTP ${j.status}): ${j.texto.slice(0, 500)}`);

  // O porteiro tem de fechar o resto: API de dados, administração do Auth, login por senha e cadastro.
  const fechadas: Record<string, number> = {};
  for (const caminho of ["/rest/v1/pessoas", "/auth/v1/admin/users", "/auth/v1/token?grant_type=password", "/auth/v1/signup", "/auth/v1/user", "/"]) {
    fechadas[caminho] = (await buscar(`${tunel}${caminho}`, 3)).status;
  }
  checagem.rotasFechadas = fechadas;
  const abertas = Object.entries(fechadas).filter(([, s]) => s !== 404);
  if (abertas.length > 0) parar(`o endereço público deixou passar rota que devia estar fechada: ${JSON.stringify(abertas)}`);
  console.log("Descoberta, chaves e rotas fechadas: certo.");

  // 3 e 4. clientes, sistemas e provedor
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
    if (!c.ok || !c.corpo.client_id || !c.corpo.client_secret) parar(`cliente OAuth do sistema ${s} não foi criado (HTTP ${c.status})`);
    mascarar(c.corpo.client_secret!);
    clientes[s] = { id: c.corpo.client_id!, segredo: c.corpo.client_secret! };

    const linha = await hubBanco.gravar(
      "sistemas",
      { id: s, nome: `Sistema ${s.toUpperCase()}`, client_id: c.corpo.client_id, url_aviso: `${urlWeb(s)}/api/hub/aviso`, chave_hash: hashDaChave(segredos.chaveSistema[s]) },
      "id",
    );
    if (!linha.ok) parar(`sistema ${s} não foi gravado no Hub (HTTP ${linha.status}): ${JSON.stringify(linha.corpo)}`);

    // Teste 0.2a: o provedor próprio com o endereço público do Hub como emissor.
    const p = await new Auth(urlApi(s), chaves[s].servico).criarProvedor({
      provider_type: "oidc",
      identifier: PROVEDOR_HUB,
      name: "Hub",
      client_id: c.corpo.client_id,
      client_secret: c.corpo.client_secret,
      issuer: emissor,
      scopes: ["openid", "email", "profile"],
    });
    // A resposta de erro do cadastro não traz segredo (o Auth não devolve o que recebeu): vai inteira para o registro.
    const inteira = typeof p.corpo === "string" ? p.corpo : JSON.stringify(p.corpo);
    const mensagem = typeof p.corpo === "string" ? p.corpo : String(p.corpo?.message ?? p.corpo?.msg ?? inteira);
    provedor[s] = { ok: p.ok, status: p.status, mensagem: mensagem.slice(0, 500) };
    console.log(`[${s}] provedor próprio: ${p.ok ? "aceito" : `RECUSADO (HTTP ${p.status}) ${inteira}`}`);
  }
  checagem.provedor = provedor;

  const ambiente: Ambiente = { chaves, clientes, provedor, versoesAuth, emissor };
  writeFileSync(join(PASTA_SEGREDOS, "ambiente.json"), JSON.stringify(ambiente, null, 2), { mode: 0o600 });
  const recusados = (["a", "b"] as const).filter((s) => !provedor[s].ok);
  if (recusados.length > 0) parar(`o provedor próprio foi recusado em: ${recusados.join(", ")}. A prova longa não roda: repetiria o que já se sabe.`);
  gravarChecagem();
  console.log("Preparo certo: o provedor próprio foi aceito nos dois sistemas.");
}

// Só quando ESTE arquivo é o programa: o ensaio do pacote tem um preparar.ts próprio, que importa daqui.
if (/[\\/]prova[\\/]preparar\.ts$/.test(process.argv[1] ?? "")) {
  principal().catch((e: unknown) => {
    console.error("PREPARO PAROU:", e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
