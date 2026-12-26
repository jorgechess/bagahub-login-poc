// "npm run preparar-ensaio": quem é dono dos projetos roda no próprio computador (Windows) e não monta nenhum segredo à mão. Ele
// copia as duas chaves secretas do painel do Supabase; o programa sorteia o resto, cadastra um lado no outro e deixa pronto o
// texto para colar na Vercel. Nenhum segredo aparece na tela, vai para arquivo ou passa por outra pessoa: só pela área de
// transferência, que ele limpa no fim. A única senha mostrada é a provisória da primeira pessoa inventada. SÓ PARA ENSAIO: para se achar uma pessoa em qualquer dos dois bancos.
import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { PROVEDOR_HUB } from "../config.ts";
import { exigirHttps } from "../lib/formatos.ts";
import { enderecoInterno, hashDaChave, segredoAleatorio } from "../lib/regras.ts";
import { sortearSenha } from "../lib/sorteio.ts";
import { Auth, Dados } from "../lib/supabase.ts";

/** O que não é segredo, e a equipe manda já escrito no comando. */
export interface Enderecos {
  hub: string;
  "hub-publica": string;
  "hub-pagina": string;
  sistema: string;
  "sistema-publica": string;
  "sistema-pagina": string;
}
export const NOMES = ["hub", "hub-publica", "hub-pagina", "sistema", "sistema-publica", "sistema-pagina"] as const satisfies readonly (keyof Enderecos)[];
export interface Mesa {
  dizer: (texto: string) => void;
  /** Mostra o pedido e espera a tecla Enter. */
  esperar: (pedido: string) => Promise<void>;
  colado: () => string;
  copiar: (texto: string) => void;
}

/** A primeira pessoa do Hub, inventada. Entra como jogador; quem a faz dono é a equipe, depois de ela ligar o celular. */
export const PRIMEIRA_PESSOA = "dono.ensaio";

/** Texto no formato de um .env, que a Vercel aceita colar de uma vez. Aspas simples: um dos valores é JSON. */
const paraColar = (v: Record<string, string>) => Object.entries(v).map(([nome, valor]) => `${nome}='${valor}'`).join("\n");

export async function preparar(e: Enderecos, mesa: Mesa): Promise<void> {
  for (const nome of ["hub", "hub-pagina", "sistema", "sistema-pagina"] as const) exigirHttps(`--${nome}`, e[nome]);
  const origem = (n: "hub" | "hub-pagina" | "sistema" | "sistema-pagina") => new URL(e[n]).origin;

  async function chaveDe(lado: "hub" | "sistema", nomeDoProjeto: string, tabela: string): Promise<string> {
    let pedido = `Abra o projeto ${nomeDoProjeto} no Supabase, em Settings > API Keys, copie a chave secreta (começa por sb_secret_)`;
    for (;;) {
      await mesa.esperar(`${pedido} e aperte Enter aqui.`);
      const chave = mesa.colado().trim();
      if (/^sb_secret_\S{10,}$/.test(chave)) {
        const r = await new Dados(origem(lado), chave).ler<{ id: string }>(tabela, "select=id&limit=1");
        if (r.ok && r.corpo.length > 0) throw new Error(`PAREI: o projeto ${nomeDoProjeto} já tem gente cadastrada. Este comando é só para projeto de ensaio, vazio. Nada foi mudado.`);
        if (r.ok) return chave;
        pedido = `Essa chave não abriu o projeto ${nomeDoProjeto} (resposta ${r.status}). Confira se é a dele, copie de novo`;
      } else pedido = `O que está copiado não é uma chave secreta. Copie a do projeto ${nomeDoProjeto}`;
    }
  }
  const secretaDoHub = await chaveDe("hub", "do Hub", "pessoas");
  const secretaDoSistema = await chaveDe("sistema", "do sistema", "perfis");

  const [chaveDoSistema, segredoDoHub] = [segredoAleatorio(), segredoAleatorio()];
  const volta = `${origem("sistema")}/auth/v1/callback`;
  const falhou = (oQue: string, status: number) => new Error(`PAREI: ${oQue} (resposta ${status}). Mande esta linha para a equipe: ela não tem segredo.`);
  const c = await new Auth(origem("hub"), secretaDoHub).criarClienteOAuth({ client_name: "Sistema A (ensaio)", redirect_uris: [volta], client_type: "confidential", token_endpoint_auth_method: "client_secret_basic", grant_types: ["authorization_code", "refresh_token"] });
  if (!c.ok || !c.corpo.client_id || !c.corpo.client_secret) throw falhou("o Hub não criou o cliente do sistema; o servidor OAuth está ligado?", c.status);
  const s = await new Dados(origem("hub"), secretaDoHub).gravar("sistemas", { id: "a", nome: "Sistema A", client_id: c.corpo.client_id, url_aviso: `${origem("sistema-pagina")}/api/hub/aviso`, chave_hash: hashDaChave(chaveDoSistema) }, "id");
  if (!s.ok) throw falhou("o Hub não gravou o sistema", s.status);
  const p = await new Auth(origem("sistema"), secretaDoSistema).criarProvedor({ provider_type: "oidc", identifier: PROVEDOR_HUB, name: "Hub", client_id: c.corpo.client_id, client_secret: c.corpo.client_secret, issuer: `${origem("hub")}/auth/v1`, scopes: ["openid", "email", "profile"] });
  if (!p.ok) throw falhou("o sistema não aceitou o Hub como forma de entrar", p.status);
  mesa.dizer("Os dois projetos já se conhecem. Falta colar o texto de cada um na Vercel.");

  const textos: [string, Record<string, string>][] = [
    ["do Hub (teste-hub-paginas)", { PAPEL: "hub", ENDERECO: origem("hub-pagina"), SUPABASE_URL: origem("hub"), SUPABASE_PUBLICA: e["hub-publica"], SUPABASE_SECRETA: secretaDoHub, SESSAO_CHAVE: segredoAleatorio(32), MARCA: "exemplo", HUB_SISTEMAS: JSON.stringify({ a: { web: origem("sistema-pagina"), segredo: segredoDoHub, api: origem("sistema") } }) }],
    ["do sistema (teste-sistema-paginas)", { PAPEL: "a", ENDERECO: origem("sistema-pagina"), SUPABASE_URL: origem("sistema"), SUPABASE_PUBLICA: e["sistema-publica"], SUPABASE_SECRETA: secretaDoSistema, SESSAO_CHAVE: segredoAleatorio(32), MARCA: "exemplo", SISTEMA_NOME: "Sistema A", HUB_API: origem("hub"), HUB_ANON: e["hub-publica"], HUB_CHAVE: chaveDoSistema, HUB_SEGREDO: segredoDoHub }],
  ];
  try {
    for (const [onde, valores] of textos) {
      mesa.copiar(paraColar(valores));
      await mesa.esperar(`O texto ${onde} está copiado. Na Vercel, abra esse projeto, Environment Variables, e cole no campo do nome. Marque só Production e salve. Depois aperte Enter aqui.`);
    }
  } finally {
    mesa.copiar(" ");
  }
  // Por último: com gente no Hub, este comando não roda de novo.
  const senha = sortearSenha(PRIMEIRA_PESSOA);
  const u = await new Auth(origem("hub"), secretaDoHub).criarUsuario({ email: enderecoInterno(PRIMEIRA_PESSOA), email_confirm: true, password: senha });
  if (!u.ok || !u.corpo.id) throw falhou("os textos estão colados, mas a primeira pessoa não foi criada", u.status);
  const g = await new Dados(origem("hub"), secretaDoHub).inserir("pessoas", { id: u.corpo.id, nick: PRIMEIRA_PESSOA, papel_hub: "nenhum", trocar_senha: true });
  if (!g.ok) throw falhou("os textos estão colados, mas a primeira pessoa não foi gravada", g.status);
  mesa.dizer(`A primeira pessoa do ensaio, inventada: nick ${PRIMEIRA_PESSOA}, senha provisória ${senha}. Anote: você entra com ela no celular, e a página pede uma senha nova.`);
  mesa.dizer("Pronto, e a área de transferência foi limpa. Nos dois projetos da Vercel: Deployments, os três pontos do mais novo, Redeploy.");
}

const powershell = (comando: string, entrada = "") => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", comando], { input: entrada, encoding: "utf8", windowsHide: true });

if (process.argv[1]?.endsWith("ensaio.ts")) {
  const { values } = parseArgs({ options: Object.fromEntries(NOMES.map((n) => [n, { type: "string" as const }])) });
  const faltam = NOMES.filter((n) => !values[n]);
  const linha = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (faltam.length > 0) throw new Error(`Falta no comando: ${faltam.map((n) => `--${n}`).join(", ")}. Copie de novo o comando que a equipe mandou.`);
    await preparar(values as unknown as Enderecos, {
      dizer: (t) => console.log(`\n${t}`),
      esperar: async (t) => void (await linha.question(`\n${t} `)),
      colado: () => powershell("Get-Clipboard -Raw"),
      // Pela entrada, e não no comando: a lista de programas abertos mostraria o que está nele.
      copiar: (t) => void powershell("Set-Clipboard -Value ([Console]::In.ReadToEnd())", t),
    });
  } catch (e) {
    console.error(`\n${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  } finally {
    linha.close();
  }
}
