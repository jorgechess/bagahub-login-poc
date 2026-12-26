// Gera, a cada execução, todos os segredos da prova. Nada disso entra no repositório (.segredos/ e
// signing_keys.json estão no .gitignore). Rode ANTES de "supabase start".
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { PASTA_SEGREDOS, RAIZ, type Segredos } from "../config.ts";
import { segredoAleatorio } from "../lib/regras.ts";

mkdirSync(PASTA_SEGREDOS, { recursive: true });

const segredos: Segredos = {
  chaveSistema: { a: segredoAleatorio(), b: segredoAleatorio() },
  hubParaSistema: { a: segredoAleatorio(), b: segredoAleatorio() },
  vigia: segredoAleatorio(),
  sessao: { hub: segredoAleatorio(), a: segredoAleatorio(), b: segredoAleatorio() },
  segredoGoogleFalso: segredoAleatorio(),
  senhaDono: segredoAleatorio(18),
};
writeFileSync(join(PASTA_SEGREDOS, "segredos.json"), JSON.stringify(segredos, null, 2), { mode: 0o600 });

// Chave de assinatura assimétrica do Hub (ES256). ID token exige chave assimétrica.
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = privateKey.export({ format: "jwk" });
const chave = { ...jwk, kid: randomUUID(), alg: "ES256", use: "sig", key_ops: ["sign", "verify"], ext: true };
writeFileSync(join(RAIZ, "hub", "supabase", "signing_keys.json"), JSON.stringify([chave], null, 2), { mode: 0o600 });

// O config.toml do Hub lê o segredo do provedor falso por env(...). A CLI carrega supabase/.env.
writeFileSync(join(RAIZ, "hub", "supabase", ".env"), `POC_SEGREDO_GOOGLE_FALSO=${segredos.segredoGoogleFalso}\n`, { mode: 0o600 });

// No GitHub Actions: esconde cada valor dos registros e exporta o que o "supabase start" precisa.
if (process.env.GITHUB_ACTIONS === "true") {
  const todos = [...Object.values(segredos.chaveSistema), ...Object.values(segredos.hubParaSistema), segredos.vigia, ...Object.values(segredos.sessao), segredos.segredoGoogleFalso, segredos.senhaDono, String(jwk.d)];
  for (const v of todos) console.log(`::add-mask::${v}`);
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `POC_SEGREDO_GOOGLE_FALSO=${segredos.segredoGoogleFalso}\n`);
}
console.log("Segredos gerados em .segredos/ e hub/supabase/ (fora do git). Nenhum valor foi impresso.");
