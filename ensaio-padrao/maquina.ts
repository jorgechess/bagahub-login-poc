// O que o ensaio precisa do mundo: dois Supabase, um psql e a CLI. A de verdade está aqui; a dos testes, em memória, em
// testes/padrao/ensaio.test.ts. Assim o roteiro inteiro roda antes de ser enviado, e só o que é do GitHub fica por provar.
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { PORTAS, PROVEDOR_HUB, RAIZ, lerAmbiente, lerSegredos, urlApi, urlWeb, type Ambiente } from "../src/config.ts";
import { Auth, Dados } from "../src/lib/supabase.ts";
import { erroDoPsql, linksNoCorpo, type LinkDeConfirmacao } from "../src/prova/mundo.ts";
import { lerChavesDoStatus } from "../src/prova/preparar.ts";

export interface Lado {
  api: string;
  anon: string;
  servico: string;
}
export type Banco = "hub" | "sistema";
export interface Maquina {
  hub: Lado & { web: string };
  sistema: Lado;
  chaveSistema: string;
  segredoDoHub: string;
  segredoDoVigia: string;
  /** Onde o servidor do sistema ouve (as rotas que o Hub chama). */
  portaDoSistema: number;
  /** Uma consulta, como o papel do painel. Cada linha vem como objeto. */
  linhas<T>(banco: Banco, consulta: string): Promise<T[]>;
  /** Comandos soltos, como o papel do painel. Lança com a mensagem do Postgres. */
  fazer(banco: Banco, comandos: string): Promise<void>;
  /** Um arquivo inteiro no banco do sistema, como quem o cola no painel. `antes`: o que se diz na mesma execução. Devolve a tabela que ele mostra. */
  arquivo(caminho: string, antes?: string): Promise<string[][]>;
  /** O mesmo que `fazer` no sistema, como dono do banco. Só para seguir medindo quando o papel do painel não conseguiu. */
  fazerComoDono(comandos: string): Promise<void>;
  /** Liga ou desliga o gancho, e expõe ou não hub_login na API, como no painel. Reinicia o Supabase do sistema, com os dados. */
  configurar(o: { gancho: boolean; exposto: boolean }): Promise<void>;
  cadastrarHub(): Promise<{ ok: boolean; status: number; mensagem: string }>;
  descadastrarHub(): Promise<number>;
  /** Os links que chegaram para um endereço, do sistema. */
  links(endereco: string): Promise<LinkDeConfirmacao[]>;
  /** Segura as contas do Auth por alguns segundos, noutra conexão. Nulo = esta máquina só tem uma. */
  segurarContas: ((segundos: number) => Promise<void>) | null;
  dormir(s: number): Promise<void>;
}

const PASTA = join(RAIZ, "ensaio-padrao");
const CONFIG = join(PASTA, "supabase", "config.toml");

/** Troca as duas linhas do config.toml que o ensaio muda. Falha se não achar cada uma delas uma vez. */
export function comOpcoes(toml: string, o: { gancho: boolean; exposto: boolean }): string {
  const trocar = (texto: string, re: RegExp, por: string) => {
    if ((texto.match(new RegExp(re.source, `${re.flags}g`)) ?? []).length !== 1) throw new Error(`config.toml: esperava achar uma vez ${re.source}`);
    return texto.replace(re, por);
  };
  const a = trocar(toml, /^schemas = \[.*\]$/m, `schemas = ["public", "graphql_public"${o.exposto ? ', "hub_login"' : ""}]`);
  return trocar(a, /(\[auth\.hook\.custom_access_token\]\r?\nenabled = )(?:true|false)/, `$1${o.gancho}`);
}

const rodar = promisify(execFile);
const [CAMPO, LINHA] = ["\x1f", "\x1e"];

export class MaquinaLocal implements Maquina {
  private readonly amb: Ambiente = lerAmbiente();
  private readonly seg = lerSegredos();
  readonly hub = { api: urlApi("hub"), web: urlWeb("hub"), anon: this.amb.chaves.hub.anon, servico: this.amb.chaves.hub.servico };
  readonly sistema = { api: urlApi("a"), anon: this.amb.chaves.a.anon, servico: this.amb.chaves.a.servico };
  readonly chaveSistema = this.seg.chaveSistema.a;
  readonly segredoDoHub = this.seg.hubParaSistema.a;
  readonly segredoDoVigia = this.seg.vigia;
  readonly portaDoSistema = PORTAS.a.web;
  dormir = (s: number) => new Promise<void>((ok) => setTimeout(ok, s * 1000));

  private async psql(banco: Banco, args: string[]): Promise<string> {
    const db = this.amb.chaves[banco === "hub" ? "hub" : "a"].db;
    try {
      return (await rodar("psql", [db, "-X", "-q", "-At", "-F", CAMPO, "-R", LINHA, "-v", "ON_ERROR_STOP=1", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout;
    } catch (e) {
      // A mensagem original traz o comando e o endereço do banco: só passa o que o Postgres disse.
      throw new Error(erroDoPsql(String((e as { stderr?: unknown }).stderr ?? ""), [this.seg.vigia]));
    }
  }
  linhas = async <T>(banco: Banco, consulta: string) => JSON.parse((await this.psql(banco, ["-c", `select coalesce(json_agg(t), '[]') from (${consulta}) t`])).split(LINHA)[0]!) as T[];
  fazer = async (banco: Banco, comandos: string) => void (await this.psql(banco, ["-c", comandos]));
  arquivo = async (caminho: string, antes?: string) =>
    (await this.psql("sistema", [...(antes ? ["-c", antes] : []), "-f", join(RAIZ, caminho)])).replace(/\n$/, "").split(LINHA).filter((l) => l !== "").map((l) => l.split(CAMPO));
  async fazerComoDono(comandos: string): Promise<void> {
    await rodar("docker", ["exec", "supabase_db_padrao", "psql", "-U", "supabase_admin", "-d", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", comandos], { encoding: "utf8" });
  }
  async segurarContas(segundos: number): Promise<void> {
    await this.psql("sistema", ["-c", `begin; lock table auth.users in row exclusive mode; select pg_sleep(${segundos}); commit;`]);
  }

  async configurar(o: { gancho: boolean; exposto: boolean }): Promise<void> {
    writeFileSync(CONFIG, comOpcoes(readFileSync(CONFIG, "utf8"), o));
    // Sem "--no-backup": o banco fica guardado e volta igual. A saída do "start" traz as chaves: vai para o lixo.
    execFileSync("supabase", ["stop", "--workdir", PASTA], { stdio: ["ignore", "ignore", "inherit"], timeout: 180_000 });
    execFileSync("supabase", ["start", "--workdir", PASTA], { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 });
    const chaves = lerChavesDoStatus(execFileSync("supabase", ["status", "-o", "env", "--workdir", PASTA], { encoding: "utf8" }));
    if (chaves.anon !== this.sistema.anon || chaves.servico !== this.sistema.servico) throw new Error("as chaves do sistema mudaram ao reiniciar: o ensaio não sabe seguir");
    for (let i = 0; i < 60; i++) {
      const auth = await new Auth(this.sistema.api, this.sistema.anon).saude().catch(() => null);
      const dados = await new Dados(this.sistema.api, this.sistema.servico).ler("socios", "select=id&limit=1").catch(() => null);
      if (auth?.ok && dados?.ok) return;
      await this.dormir(2);
    }
    throw new Error("o Supabase do sistema não voltou em 2 minutos depois de reiniciar");
  }

  async cadastrarHub(): Promise<{ ok: boolean; status: number; mensagem: string }> {
    const r = await new Auth(this.sistema.api, this.sistema.servico).criarProvedor({ provider_type: "oidc", identifier: PROVEDOR_HUB, name: "Hub", client_id: this.amb.clientes.a.id, client_secret: this.amb.clientes.a.segredo, issuer: this.amb.emissor, scopes: ["openid", "email", "profile"] });
    return { ok: r.ok, status: r.status, mensagem: r.ok ? "" : JSON.stringify(r.corpo).slice(0, 300) };
  }
  async descadastrarHub(): Promise<number> {
    const chave = this.sistema.servico;
    const r = await fetch(`${this.sistema.api}/auth/v1/admin/custom-providers/${PROVEDOR_HUB}`, { method: "DELETE", headers: { apikey: chave, ...(chave.startsWith("sb_") ? {} : { authorization: `Bearer ${chave}` }) }, signal: AbortSignal.timeout(10_000) });
    return r.status;
  }

  async links(endereco: string): Promise<LinkDeConfirmacao[]> {
    const caixa = `http://127.0.0.1:${PORTAS.a.api + 3}`;
    const pedir = async <T>(rota: string) => {
      const r = await fetch(`${caixa}${rota}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`a caixa de teste respondeu ${r.status}`);
      return (await r.json()) as T;
    };
    const { messages } = await pedir<{ messages?: { ID: string; To?: { Address?: string }[] }[] }>("/api/v1/messages?limit=300");
    const achados: LinkDeConfirmacao[] = [];
    for (const x of (messages ?? []).filter((y) => (y.To ?? []).some((t) => (t.Address ?? "").toLowerCase() === endereco.toLowerCase()))) {
      const c = await pedir<{ Text?: string; HTML?: string }>(`/api/v1/message/${x.ID}`);
      achados.push(...linksNoCorpo(`${c.Text ?? ""}\n${c.HTML ?? ""}`));
    }
    return achados;
  }
}
