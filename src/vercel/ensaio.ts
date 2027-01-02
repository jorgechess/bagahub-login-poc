// "npm run preparar-ensaio": quem é dono dos projetos roda no próprio computador (Windows) e não monta nenhum segredo à mão. Ele
// copia as duas chaves secretas do painel do Supabase; o programa sorteia o resto, cadastra um lado no outro e deixa pronto o
// texto para colar na Vercel. Nenhum segredo aparece na tela, vai para arquivo ou passa por outra pessoa: só pela área de
// transferência, limpa logo depois de cada leitura e em toda saída. A única senha mostrada é a provisória da primeira pessoa
// inventada. SÓ PARA ENSAIO: recusa os projetos da lista local de proibidos e para se achar gente em qualquer dos dois bancos.
// Repetir o comando funciona de qualquer ponto em que ele tenha parado: o que a tentativa anterior deixou é refeito.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { PROVEDOR_HUB, RAIZ } from "../config.ts";
import { enderecoInterno, hashDaChave, segredoAleatorio } from "../lib/regras.ts";
import { sortearSenha } from "../lib/sorteio.ts";
import { Auth, Dados, type Resposta } from "../lib/supabase.ts";
import { lerTermos } from "../prova/busca-segredos.ts";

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
/** A área de transferência. */
export interface Area {
  ler: () => string;
  escrever: (texto: string) => void;
}
export interface Mesa {
  dizer: (texto: string) => void;
  /** Mostra o pedido, espera a tecla Enter e devolve o que foi escrito. */
  esperar: (pedido: string) => Promise<string>;
  /** O que está copiado. Se houver chave secreta ali, ela já não está mais lá quando isto volta. */
  colado: () => string;
  copiar: (texto: string) => void;
  limpar: () => void;
  /** Segredos desta execução, para reconhecê-los se forem copiados, mesmo em parte. */
  guardar: (...segredos: string[]) => void;
}

/** O que um comando deste tipo pede e faz. O resto (leitor do teclado, área de transferência, limpeza, paradas) é igual para todos. */
export interface Trabalho {
  nomes: readonly string[];
  fazer: (valores: Record<string, string>, mesa: Mesa, proibidos: string[] | null) => Promise<void>;
}

/** Projetos de verdade, em que este comando nunca pode mexer: um código por linha. Fora do git, porque o repositório é público. */
export const ARQUIVO_DE_PROIBIDOS = join(RAIZ, ".projetos-proibidos.txt");

/** A primeira pessoa do Hub, inventada. Entra como jogador; quem a faz dono é a equipe, depois de ela ligar o celular. */
export const PRIMEIRA_PESSOA = "dono.ensaio";
/** Número fixo: ao repetir, só a conta que este comando criou pode ser refeita. */
export const NUMERO_DA_PRIMEIRA = "0e5a1000-0000-4000-8000-000000000001";

/** Parada prevista. O texto vai para a tela, e dela para a equipe: nunca leva segredo nem o que estava copiado. */
export class Parada extends Error {
  constructor(texto: string) {
    super(`PAREI: ${texto}`);
  }
}
export const DE_NOVO = "Pode colar o mesmo comando de novo. Se parar no mesmo ponto, mande esta linha para a equipe: ela não tem segredo.";
export const NADA_MUDOU = "Nada foi mudado.";

/** Texto no formato de um .env, que a Vercel aceita colar de uma vez. Aspas simples: um dos valores é JSON. */
export const paraColar = (v: Record<string, string>) => Object.entries(v).map(([nome, valor]) => `${nome}='${valor}'`).join("\n");

export const BANCO = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/;
const PAGINA = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?\.vercel\.app\/?$/;

export const proibido = (codigo: string, proibidos: string[] | null) => proibidos?.some((p) => p.toLowerCase().includes(codigo)) === true;

/** Confere os quatro endereços antes de existir qualquer chave. A mensagem diz qual está errado, sem repeti-lo. */
function conferirEnderecos(e: Enderecos, proibidos: string[] | null): void {
  for (const nome of ["hub", "sistema"] as const) {
    const codigo = BANCO.exec(e[nome])?.[1];
    if (!codigo) throw new Parada(`--${nome} não é o endereço de um projeto do Supabase. Copie de novo o comando que a equipe mandou. ${NADA_MUDOU}`);
    if (proibido(codigo, proibidos)) throw new Parada(`--${nome} é um projeto de verdade, da lista de proibidos. Avise a equipe. ${NADA_MUDOU}`);
  }
  for (const nome of ["hub-pagina", "sistema-pagina"] as const)
    if (!PAGINA.test(e[nome])) throw new Parada(`--${nome} não é um endereço terminado em .vercel.app. Copie de novo o comando que a equipe mandou. ${NADA_MUDOU}`);
  const origem = (n: keyof Enderecos) => new URL(e[n]).origin;
  if (origem("hub") === origem("sistema") || origem("hub-pagina") === origem("sistema-pagina")) throw new Parada(`o Hub e o sistema estão com o mesmo endereço. Avise a equipe. ${NADA_MUDOU}`);
}

/** Sem resposta (internet, demora) vira uma frase; o erro original pode citar o pedido, e não é mostrado. */
export async function rede<T>(nomeDoProjeto: string, pedido: Promise<T>): Promise<T> {
  try {
    return await pedido;
  } catch {
    throw new Parada(`não consegui falar com o projeto ${nomeDoProjeto}: a internet caiu ou ele demorou a responder. Confira a internet. ${DE_NOVO}`);
  }
}
/** Pede a chave secreta de um projeto até vir a certa. `conferir` usa a chave e diz, em `recusa`, por que o projeto não serve. */
export async function chaveDe(mesa: Mesa, nomeDoProjeto: string, conferir: (chave: string) => Promise<Resposta & { recusa: string | null }>): Promise<string> {
  let pedido = `Abra o projeto ${nomeDoProjeto} no Supabase, em Settings > API Keys, copie a chave secreta (começa por sb_secret_)`;
  for (;;) {
    await mesa.esperar(`${pedido} e aperte Enter aqui.`);
    const chave = mesa.colado().trim();
    if (/^sb_secret_\S{10,}$/.test(chave)) {
      mesa.guardar(chave);
      const r = await rede(nomeDoProjeto, conferir(chave));
      if (r.recusa) throw new Parada(`${r.recusa} ${NADA_MUDOU}`);
      if (r.ok) return chave;
      pedido = `Essa chave não abriu o projeto ${nomeDoProjeto} (resposta ${r.status}). Confira se é a dele, copie de novo`;
    } else if (FORMATO_ANTIGO.test(chave)) {
      mesa.dizer("Essa é a chave do formato antigo. Já a apaguei daqui. Copie a que começa por sb_secret_.");
      pedido = `Copie a chave secreta do projeto ${nomeDoProjeto}`;
    } else pedido = `O que está copiado não é uma chave secreta. Copie a do projeto ${nomeDoProjeto}`;
  }
}
const falhou = (oQue: string, status: number) => new Parada(`${oQue} (resposta ${status}). ${DE_NOVO}`);
/**
 * A primeira pessoa do Hub, com a senha provisória que volta. A senha de uma conta que já existe não se troca por aqui (a guarda
 * do Hub recusa): a conta de uma tentativa anterior sai, e com ela a linha em pessoas. `feito`: o que já está pronto, se parar.
 */
export async function criarPrimeira(hub: string, secreta: string, pessoa: { id: string; nick: string }, feito: string): Promise<string> {
  const [auth, dados] = [new Auth(hub, secreta), new Dados(hub, secreta)];
  const senha = sortearSenha(pessoa.nick);
  const antiga = await rede("do Hub", auth.apagarUsuario(pessoa.id));
  if (!antiga.ok && antiga.status !== 404) throw falhou(`${feito}, mas a primeira pessoa de uma tentativa anterior não saiu`, antiga.status);
  const u = await rede("do Hub", auth.criarUsuario({ id: pessoa.id, email: enderecoInterno(pessoa.nick), email_confirm: true, password: senha }));
  if (!u.ok) throw falhou(`${feito}, mas a primeira pessoa não foi criada`, u.status);
  const g = await rede("do Hub", dados.inserir("pessoas", { ...pessoa, papel_hub: "nenhum", trocar_senha: true }));
  if (!g.ok) throw falhou(`${feito}, mas a primeira pessoa não foi gravada`, g.status);
  return senha;
}

async function preparar(e: Enderecos, mesa: Mesa, proibidos: string[] | null): Promise<void> {
  conferirEnderecos(e, proibidos);
  const origem = (n: "hub" | "hub-pagina" | "sistema" | "sistema-pagina") => new URL(e[n]).origin;
  if (!proibidos) mesa.dizer("AVISO: não achei a lista dos seus projetos de verdade (.projetos-proibidos.txt). Não consigo recusá-los sozinho: confira os endereços com atenção.");
  mesa.dizer(`Vou mexer só nestes quatro endereços:\n  banco do Hub:       ${origem("hub")}\n  página do Hub:      ${origem("hub-pagina")}\n  banco do sistema:   ${origem("sistema")}\n  página do sistema:  ${origem("sistema-pagina")}`);
  for (;;) {
    const resposta = (await mesa.esperar("São os do ensaio, iguais aos que a equipe mandou? Escreva sim e aperte Enter:")).trim().toLowerCase();
    if (resposta === "sim") break;
    if (resposta !== "") throw new Parada(`você não confirmou os endereços. ${NADA_MUDOU}`);
  }

  const noHub = <T>(pedido: Promise<T>) => rede("do Hub", pedido);
  const noSistema = <T>(pedido: Promise<T>) => rede("do sistema", pedido);

  const temGente = (nome: string) => `o projeto ${nome} já tem gente cadastrada. Este comando é só para projeto de ensaio, vazio.`;
  const secretaDoHub = await chaveDe(mesa, "do Hub", async (chave) => {
    const r = await new Dados(origem("hub"), chave).ler<{ id: string; trocar_senha: boolean }>("pessoas", "select=id,trocar_senha&limit=2");
    // A pessoa que este mesmo comando criou, e que ainda não entrou, não impede de repetir.
    return { ...r, recusa: r.ok && !r.corpo.every((p) => p.id === NUMERO_DA_PRIMEIRA && p.trocar_senha) ? temGente("do Hub") : null };
  });
  const secretaDoSistema = await chaveDe(mesa, "do sistema", async (chave) => {
    const r = await new Dados(origem("sistema"), chave).ler("perfis", "select=id&limit=1");
    return { ...r, recusa: r.ok && r.corpo.length > 0 ? temGente("do sistema") : null };
  });

  const [chaveDoSistema, segredoDoHub, sessaoDoHub, sessaoDoSistema] = [segredoAleatorio(), segredoAleatorio(), segredoAleatorio(32), segredoAleatorio(32)];
  mesa.guardar(chaveDoSistema, segredoDoHub, sessaoDoHub, sessaoDoSistema);
  const [authDoHub, dadosDoHub] = [new Auth(origem("hub"), secretaDoHub), new Dados(origem("hub"), secretaDoHub)];
  const volta = `${origem("sistema")}/auth/v1/callback`;
  const c = await noHub(authDoHub.criarClienteOAuth({ client_name: "Sistema A (ensaio)", redirect_uris: [volta], client_type: "confidential", token_endpoint_auth_method: "client_secret_basic", grant_types: ["authorization_code", "refresh_token"] }));
  if (!c.ok || !c.corpo.client_id || !c.corpo.client_secret) throw falhou("o Hub não criou o cliente do sistema; o servidor OAuth está ligado?", c.status);
  const s = await noHub(dadosDoHub.gravar("sistemas", { id: "a", nome: "Sistema A", client_id: c.corpo.client_id, url_aviso: `${origem("sistema-pagina")}/api/hub/aviso`, chave_hash: hashDaChave(chaveDoSistema) }, "id"));
  if (!s.ok) throw falhou("o Hub não gravou o sistema", s.status);
  // O Auth recusa um segundo cadastro com o mesmo nome: o de uma tentativa anterior sai antes. 404 = não havia.
  const antigo = await noSistema(fetch(`${origem("sistema")}/auth/v1/admin/custom-providers/${PROVEDOR_HUB}`, { method: "DELETE", headers: { apikey: secretaDoSistema }, redirect: "manual", signal: AbortSignal.timeout(8000) }));
  if (!antigo.ok && antigo.status !== 404) throw falhou("o sistema não tirou o cadastro do Hub de uma tentativa anterior", antigo.status);
  const p = await noSistema(new Auth(origem("sistema"), secretaDoSistema).criarProvedor({ provider_type: "oidc", identifier: PROVEDOR_HUB, name: "Hub", client_id: c.corpo.client_id, client_secret: c.corpo.client_secret, issuer: `${origem("hub")}/auth/v1`, scopes: ["openid", "email", "profile"] }));
  if (!p.ok) throw falhou("o sistema não aceitou o Hub como forma de entrar", p.status);
  mesa.dizer("Os dois projetos já se conhecem. Falta colar o texto de cada um na Vercel.");

  const textos: [string, Record<string, string>][] = [
    ["do Hub (teste-hub-paginas)", { PAPEL: "hub", ENDERECO: origem("hub-pagina"), SUPABASE_URL: origem("hub"), SUPABASE_PUBLICA: e["hub-publica"], SUPABASE_SECRETA: secretaDoHub, SESSAO_CHAVE: sessaoDoHub, MARCA: "exemplo", HUB_SISTEMAS: JSON.stringify({ a: { web: origem("sistema-pagina"), segredo: segredoDoHub, api: origem("sistema") } }) }],
    ["do sistema (teste-sistema-paginas)", { PAPEL: "a", ENDERECO: origem("sistema-pagina"), SUPABASE_URL: origem("sistema"), SUPABASE_PUBLICA: e["sistema-publica"], SUPABASE_SECRETA: secretaDoSistema, SESSAO_CHAVE: sessaoDoSistema, MARCA: "exemplo", SISTEMA_NOME: "Sistema A", HUB_API: origem("hub"), HUB_ANON: e["hub-publica"], HUB_CHAVE: chaveDoSistema, HUB_SEGREDO: segredoDoHub }],
  ];
  for (const [onde, valores] of textos) {
    mesa.copiar(paraColar(valores));
    await mesa.esperar(`O texto ${onde} está copiado. Na Vercel, abra esse projeto, Environment Variables. Se houver variáveis de uma tentativa anterior, apague-as. Cole no campo do nome, marque só Production e salve. Depois aperte Enter aqui.`);
    mesa.limpar();
  }
  // Por último: depois que a pessoa entrar e criar a própria senha, este comando não roda de novo.
  const senha = await criarPrimeira(origem("hub"), secretaDoHub, { id: NUMERO_DA_PRIMEIRA, nick: PRIMEIRA_PESSOA }, "os textos estão colados");
  mesa.dizer(`A primeira pessoa do ensaio, inventada: nick ${PRIMEIRA_PESSOA}, senha provisória ${senha}. Anote: você entra com ela no celular, e a página pede uma senha nova.`);
  mesa.dizer("Pronto. Nos dois projetos da Vercel: Deployments, os três pontos do mais novo, Redeploy.");
}

const ENSAIO: Trabalho = { nomes: NOMES, fazer: (valores, mesa, proibidos) => preparar(valores as unknown as Enderecos, mesa, proibidos) };

/** A chave antiga do Supabase (anon ou service_role): um JWT, em três partes. */
const FORMATO_ANTIGO = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
/** Quem seleciona à mão pode copiar só um pedaço: este tanto seguido de um segredo já conta. */
const PEDACO = 12;
/** Chave do Supabase, nova ou antiga, ou qualquer pedaço de um segredo desta execução. O que não é isso é da pessoa, e fica. */
function temSegredo(texto: string, conhecidos: Set<string>): boolean {
  if (texto.includes("sb_secret_") || FORMATO_ANTIGO.test(texto)) return true;
  for (const s of conhecidos) for (let i = 0; i + PEDACO <= s.length; i++) if (texto.includes(s.slice(i, i + PEDACO))) return true;
  return false;
}
/** Tira da área o que for segredo e confere que saiu. Se não der nem para ler, limpa assim mesmo. */
function limparArea(area: Area, conhecidos: Set<string>): boolean {
  for (let vez = 0; vez < 4; vez++) {
    try {
      if (!temSegredo(area.ler(), conhecidos)) return true;
    } catch {
      /* não deu para ler: limpa e tenta de novo */
    }
    try {
      area.escrever(" ");
    } catch {
      /* outro programa pode estar usando a área: tenta de novo */
    }
  }
  return false;
}

/** Roda o comando inteiro e devolve o código de saída. Tudo o que o faz parar passa pela mesma limpeza, antes de falar. */
export async function rodar(
  argumentos: string[],
  area: Area,
  arquivoDeProibidos: string,
  entrada: NodeJS.ReadableStream,
  saida: NodeJS.WritableStream,
  sinais: { on: (sinal: string, f: () => void) => unknown },
  trabalho: Trabalho = ENSAIO,
): Promise<0 | 1> {
  const linha = createInterface({ input: entrada, output: saida });
  const dizer = (t: string) => void saida.write(`\n${t}\n`);
  const interrompido = () => new Parada(`o comando foi interrompido antes do fim. Para recomeçar, cole o mesmo comando.`);
  let acabou = false;
  const conhecidos = new Set<string>();
  const parada = new Promise<never>((_, recusar) => {
    const parar = () => recusar(interrompido());
    for (const quando of ["SIGINT", "close"]) linha.on(quando, parar); // Ctrl+C no teclado; entrada fechada
    for (const sinal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) sinais.on(sinal, parar); // SIGHUP: janela fechada
  });
  /** Um pedido que estava no ar quando o comando parou não pode voltar a copiar nada. */
  const emUso = () => {
    if (acabou) throw interrompido();
  };
  const naArea = <T>(fazer: () => T): T => {
    emUso();
    try {
      return fazer();
    } catch {
      throw new Parada(`não consegui usar a área de transferência do Windows. ${DE_NOVO}`);
    }
  };
  const limpar = () => {
    if (!limparArea(area, conhecidos)) throw new Parada("não consegui limpar a área de transferência.");
  };
  const mesa: Mesa = {
    dizer,
    esperar: async (t) => {
      emUso();
      return linha.question(`\n${t} `).catch(() => Promise.reject(interrompido()));
    },
    colado: () => {
      const texto = naArea(area.ler);
      if (temSegredo(texto, conhecidos)) limpar();
      return texto;
    },
    copiar: (t) => naArea(() => area.escrever(t)),
    limpar,
    guardar: (...segredos) => segredos.forEach((s) => conhecidos.add(s)),
  };
  async function tudo(): Promise<void> {
    let valores: Partial<Record<string, string>>;
    try {
      valores = parseArgs({ args: argumentos, options: Object.fromEntries(trabalho.nomes.map((n) => [n, { type: "string" as const }])) }).values as typeof valores;
    } catch {
      throw new Parada(`o comando veio com um pedaço a mais ou cortado. Copie de novo o que a equipe mandou. ${NADA_MUDOU}`);
    }
    const faltam = trabalho.nomes.filter((n) => !valores[n]);
    if (faltam.length > 0) throw new Parada(`falta no comando: ${faltam.map((n) => `--${n}`).join(", ")}. Copie de novo o que a equipe mandou. ${NADA_MUDOU}`);
    const proibidos = existsSync(arquivoDeProibidos) ? lerTermos(readFileSync(arquivoDeProibidos, "utf8")) : [];
    await trabalho.fazer(valores as Record<string, string>, mesa, proibidos.length > 0 ? proibidos : null);
  }

  let erro: unknown = null;
  try {
    await Promise.race([parada, tudo()]);
  } catch (e) {
    erro = e;
  }
  acabou = true;
  const limpa = limparArea(area, conhecidos);
  linha.close();
  if (erro) dizer(erro instanceof Parada ? erro.message : `PAREI: aconteceu um erro que este comando não esperava. ${DE_NOVO}`);
  dizer(
    limpa
      ? "Conferi o texto que está copiado agora: não há nele chave secreta do Supabase nem segredo criado por este comando. O histórico do Windows pode ter guardado os que passaram por ali: aperte Windows + V e clique em Limpar tudo."
      : "ATENÇÃO: não consegui limpar a área de transferência, e pode haver uma chave nela. Antes de colar qualquer coisa em qualquer lugar, copie uma palavra qualquer. Depois aperte Windows + V e clique em Limpar tudo.",
  );
  return erro || !limpa ? 1 : 0;
}

const powershell = (comando: string, entrada = "") => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", comando], { input: entrada, encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["pipe", "pipe", "ignore"] });
export const areaDoWindows: Area = {
  ler: () => powershell("$ErrorActionPreference = 'Stop'; Get-Clipboard -Raw"),
  // Pela entrada, e não no comando: a lista de programas abertos mostraria o que está nele.
  escrever: (t) => void powershell("$ErrorActionPreference = 'Stop'; Set-Clipboard -Value ([Console]::In.ReadToEnd())", t),
};

// Sai na hora: um pedido ainda no ar não continua depois da limpeza.
if (process.argv[1]?.endsWith("ensaio.ts")) process.exit(await rodar(process.argv.slice(2), areaDoWindows, ARQUIVO_DE_PROIBIDOS, process.stdin, process.stdout, process));
