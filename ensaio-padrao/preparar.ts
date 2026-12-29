// Depois de "supabase start" no Hub e no sistema do ensaio: lê as chaves locais, confere o endereço público do Hub, cria o cliente OAuth e
// confere, já, que o Auth do sistema aceita o Hub como provedor. O cadastro de teste sai em seguida: no ensaio, ele só entra depois do
// pacote. Qualquer falha para a execução aqui, com a mensagem inteira. resultados/checagem.json é público: sem chave nem segredo.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_RESULTADOS, PASTA_SEGREDOS, RAIZ, lerEmissor, lerSegredos, retornoDoSistema, urlApi, urlWeb, type Ambiente } from "../src/config.ts";
import { hashDaChave } from "../src/lib/regras.ts";
import { Auth, Dados } from "../src/lib/supabase.ts";
import { buscar, lerChavesDoStatus, problemasDaDescoberta, type Descoberta } from "../src/prova/preparar.ts";
import { MaquinaLocal } from "./maquina.ts";

const checagem: Record<string, unknown> = {};
const gravar = () => {
  mkdirSync(PASTA_RESULTADOS, { recursive: true });
  writeFileSync(join(PASTA_RESULTADOS, "checagem.json"), JSON.stringify(checagem, null, 2));
};
const parar = (mensagem: string): never => {
  checagem.parou = mensagem;
  gravar();
  console.error("PREPARO PAROU:", mensagem);
  process.exit(1);
};
const mascarar = (v: string) => {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${v}`);
};

const segredos = lerSegredos();
const chavesDe = (pasta: string) => {
  const c = lerChavesDoStatus(execFileSync("supabase", ["status", "-o", "env", "--workdir", join(RAIZ, pasta)], { encoding: "utf8" }));
  mascarar(c.servico);
  mascarar(c.anon);
  return c;
};
const [hub, a] = [chavesDe("hub"), chavesDe("ensaio-padrao")];
const chaves: Ambiente["chaves"] = { hub, a, b: { anon: "", servico: "", db: "" } }; // aqui não há Sistema B
mkdirSync(PASTA_SEGREDOS, { recursive: true });
writeFileSync(join(PASTA_SEGREDOS, "chaves.json"), JSON.stringify(chaves, null, 2), { mode: 0o600 }); // o porteiro lê a pública do Hub
const versoesAuth = { hub: "", a: "", b: "" };
for (const p of ["hub", "a"] as const) {
  const s = await new Auth(urlApi(p), chaves[p].anon).saude();
  if (!s.ok) parar(`o Auth de "${p}" não respondeu (${s.status})`);
  versoesAuth[p] = String(s.corpo?.version ?? "desconhecida");
}
checagem.versoesAuth = versoesAuth;

const publico = lerEmissor() ?? parar("não há endereço público para o Hub: o túnel não abriu");
const d = await buscar(`${publico.emissor}/.well-known/openid-configuration`);
let doc: Descoberta = {};
try {
  doc = JSON.parse(d.texto) as Descoberta;
} catch {
  /* tratado abaixo */
}
const problemas = d.status === 200 ? problemasDaDescoberta(doc, publico.emissor) : [`a descoberta respondeu HTTP ${d.status}: ${d.texto.slice(0, 300)}`];
checagem.descoberta = { status: d.status, problemas };
if (problemas.length > 0) parar(`descoberta do Hub com problema: ${problemas.join("; ")}`);

const c = await new Auth(urlApi("hub"), hub.servico).criarClienteOAuth({ client_name: "Sistema do ensaio", redirect_uris: [retornoDoSistema("a")], client_type: "confidential", token_endpoint_auth_method: "client_secret_basic", grant_types: ["authorization_code", "refresh_token"] });
if (!c.ok || !c.corpo.client_id || !c.corpo.client_secret) parar(`o cliente OAuth não foi criado (HTTP ${c.status})`);
mascarar(c.corpo.client_secret!);
const cliente = { id: c.corpo.client_id!, segredo: c.corpo.client_secret! };
const linha = await new Dados(urlApi("hub"), hub.servico).gravar("sistemas", { id: "a", nome: "Sistema do ensaio", client_id: cliente.id, url_aviso: `${urlWeb("a")}/api/hub/aviso`, chave_hash: hashDaChave(segredos.chaveSistema.a) }, "id");
if (!linha.ok) parar(`o sistema não foi gravado no Hub (HTTP ${linha.status}): ${JSON.stringify(linha.corpo)}`);

const vazio = { ok: true, status: 0, mensagem: "não há Sistema B neste ensaio" };
const ambiente: Ambiente = { chaves, clientes: { a: cliente, b: { id: "", segredo: "" } }, provedor: { a: vazio, b: vazio }, versoesAuth, emissor: publico.emissor };
const guardar = () => writeFileSync(join(PASTA_SEGREDOS, "ambiente.json"), JSON.stringify(ambiente, null, 2), { mode: 0o600 });
guardar();
const m = new MaquinaLocal();
const p = await m.cadastrarHub();
checagem.provedor = p;
if (!p.ok) parar(`o Auth do sistema recusou o Hub como provedor (HTTP ${p.status}): ${p.mensagem}`);
const saiu = await m.descadastrarHub();
const sobrou = (await m.linhas<{ n: number }>("sistema", "select count(*)::int as n from auth.custom_oauth_providers where identifier = 'custom:hub'"))[0]!.n;
checagem.descadastro = { status: saiu, sobrou };
if (sobrou !== 0) parar(`o provedor de teste não saiu (HTTP ${saiu}): o ensaio precisa começar sem ele`);
ambiente.provedor.a = p;
guardar();
gravar();
console.log(`Preparo certo: Auth ${versoesAuth.a}, o provedor foi aceito e retirado.`);
