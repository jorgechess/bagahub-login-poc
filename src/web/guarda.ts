// Onde a sessão das páginas fica guardada. No ar, no banco do próprio lado, que todas as cópias do servidor enxergam: o
// número do cookie vai só como resumo, e o conteúdo, cifrado com uma chave que o banco não tem. Sem chave (testes contra um
// Supabase de mentira), na memória, com as mesmas regras.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Passageiro } from "../lib/passageiro.ts";
import type { Dados } from "../lib/supabase.ts";
import type { Sessao } from "./mini.ts";

/** Quem executa as funções da migração 20261229000001_sessoes_das_paginas.sql. */
export type Armario = <T>(funcao: string, args: Record<string, unknown>) => Promise<T>;

/** A sessão não pôde ser lida nem gravada. Não quer dizer que ela acabou: ninguém é desconectado por isto. */
export class SessaoForaDoAr extends Error {}

export const armarioNoBanco =
  (banco: Dados): Armario =>
  async <T>(funcao: string, args: Record<string, unknown>) => {
    const r = await banco.rpc<T>(funcao, args).catch((e: unknown) => {
      throw new SessaoForaDoAr(`${funcao}: ${e instanceof Error ? e.message : String(e)}`);
    });
    if (!r.ok) throw new SessaoForaDoAr(`${funcao}: o banco respondeu ${r.status}`);
    return r.corpo;
  };

type Situacao = "livre" | "fazendo" | "feito";
/** As mesmas funções, na memória deste processo. */
export function armarioNaMemoria(): Armario {
  const sessoes = new Map<string, { dados: string; versao: number; erros: number; devolvidas: number; vence: number; guardados?: Passageiro<{ dados: string; situacao: Situacao }> }>();
  const daqui = (s: unknown) => Date.now() + Number(s) * 1000;
  const viva = (id: unknown) => {
    const s = sessoes.get(String(id));
    return s && s.vence > Date.now() ? s : undefined;
  };
  const guardado = (a: Record<string, unknown>) => viva(a.p_sessao)?.guardados?.ver(String(a.p_id));
  const FUNCOES: Record<string, (a: Record<string, unknown>) => unknown> = {
    sessao_ler: (a) => { const s = viva(a.p_id); return s ? { dados: s.dados, versao: s.versao } : null; },
    sessao_criar: (a) => {
      for (const [id, s] of sessoes) if (s.vence <= Date.now()) sessoes.delete(id);
      if (a.p_no_lugar_de) sessoes.delete(String(a.p_no_lugar_de));
      sessoes.set(String(a.p_id), { dados: String(a.p_dados), versao: 1, erros: 0, devolvidas: 0, vence: daqui(a.p_validade_s) });
      return true;
    },
    sessao_gravar: (a) => { const s = viva(a.p_id); if (s?.versao !== a.p_versao) return false; s!.dados = String(a.p_dados); s!.versao++; return true; },
    sessao_apagar: (a) => sessoes.delete(String(a.p_id)),
    sessao_tentar: (a) => { const s = viva(a.p_id); return s ? ++s.erros : null; },
    sessao_acertou: (a) => { const s = viva(a.p_id); if (s) s.erros = a.p_todas ? 0 : Math.max(s.erros - 1, 0); return null; },
    sessao_devolver: (a) => { const s = viva(a.p_id); if (!s || s.devolvidas >= 20) return false; s.devolvidas++; s.erros = Math.max(s.erros - 1, 0); return true; },
    guardado_por: (a) => {
      const s = viva(a.p_sessao);
      (s && (s.guardados ??= new Passageiro(Number(a.p_validade_s) * 1000, Number(a.p_maximo))))?.guardar(String(a.p_id), { dados: String(a.p_dados), situacao: "livre" });
      return s !== undefined;
    },
    guardado_ver: (a) => { const g = guardado(a); return g ? { dados: g.dados, situacao: g.situacao } : null; },
    guardado_tirar: (a) => { return viva(a.p_sessao)?.guardados?.tirar(String(a.p_id))?.dados ?? null; },
    guardado_comecar: (a) => { const g = guardado(a); if (g?.situacao !== "livre") return null; g.situacao = "fazendo"; return g.dados; },
    guardado_terminar: (a) => { const g = guardado(a); if (g?.situacao !== "fazendo") return false; g.situacao = a.p_dados ? "feito" : "livre"; g.dados = String(a.p_dados ?? g.dados); return true; },
  };
  return async <T>(funcao: string, args: Record<string, unknown>) => FUNCOES[funcao]!(args) as T;
}

/** Quem entrou fica no máximo isto. O token do Auth vence antes; aqui é só para a linha não ficar para sempre. */
const VALIDADE_DE_QUEM_ENTROU_S = 12 * 3600;
/** Uma entrada pela metade (foi ao Hub e não voltou). */
const VALIDADE_DA_ENTRADA_S = 3600;
const MAXIMO_DE_GUARDADOS = 40;

/** 32 bytes em base64url, ou erro que diz só o nome. */
export function chaveDaSessao(texto: string, nome = "SESSAO_CHAVE"): Buffer {
  const chave = Buffer.from(texto, "base64url");
  if (chave.length !== 32 || chave.toString("base64url") !== texto) throw new Error(`${nome} precisa ter 32 bytes em base64url, sem "=" no fim`);
  return chave;
}

export interface Lida {
  dados: Sessao;
  versao: number;
}

export class Guarda {
  constructor(
    private readonly armario: Armario,
    private readonly chave: Buffer = randomBytes(32),
  ) {}

  private resumo = (texto: string) => createHash("sha256").update(texto).digest("hex");
  /** `lugar`: a linha a que isto pertence. Copiado para outra linha, não abre. */
  private cifrar(valor: unknown, lugar: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.chave, iv).setAAD(Buffer.from(lugar));
    const miolo = Buffer.concat([c.update(JSON.stringify(valor), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), miolo]).toString("base64url");
  }
  /** Null: cifrado com outra chave (ela foi trocada), mexido, ou de outra linha. Vale como se não existisse. */
  private abrir<T>(texto: string | null | undefined, lugar: string): T | null {
    if (!texto) return null;
    try {
      const b = Buffer.from(texto, "base64url");
      const d = createDecipheriv("aes-256-gcm", this.chave, b.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(lugar)).setAuthTag(b.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8")) as T;
    } catch {
      return null;
    }
  }

  novoNumero = () => randomBytes(24).toString("base64url");

  async ler(numero: string): Promise<Lida | null> {
    const id = this.resumo(numero);
    const l = await this.armario<{ dados: string; versao: number } | null>("sessao_ler", { p_id: id });
    const dados = this.abrir<Sessao>(l?.dados, id);
    return dados ? { dados, versao: l!.versao } : null;
  }
  async criar(numero: string, s: Sessao, noLugarDe: string | null): Promise<void> {
    const id = this.resumo(numero);
    await this.armario("sessao_criar", { p_id: id, p_dados: this.cifrar(s, id), p_validade_s: s.tokens ? VALIDADE_DE_QUEM_ENTROU_S : VALIDADE_DA_ENTRADA_S, p_no_lugar_de: noLugarDe ? this.resumo(noLugarDe) : null });
  }
  /** Grava só o que ESTE pedido mudou, por cima do que outro possa ter gravado no meio. Falso: a sessão acabou. */
  async gravar(numero: string, lida: Lida, mudou: Partial<Sessao>): Promise<boolean> {
    const id = this.resumo(numero);
    let agora: Lida | null = lida;
    for (let i = 0; agora && i < 10; i++) {
      if (await this.armario<boolean>("sessao_gravar", { p_id: id, p_dados: this.cifrar({ ...agora.dados, ...mudou }, id), p_versao: agora.versao })) return true;
      agora = await this.ler(numero);
    }
    if (agora) throw new SessaoForaDoAr("a sessão mudava sem parar");
    return false;
  }
  apagar = (numero: string) => this.armario<boolean>("sessao_apagar", { p_id: this.resumo(numero) });
  tentar = (numero: string) => this.armario<number | null>("sessao_tentar", { p_id: this.resumo(numero) });
  acertou = (numero: string, todas: boolean) => this.armario<null>("sessao_acertou", { p_id: this.resumo(numero), p_todas: todas });
  devolver = (numero: string) => this.armario<boolean>("sessao_devolver", { p_id: this.resumo(numero) });

  /** O que vale uma vez só, na sessão deste número. */
  guardados(numero: string | null): Guardados {
    const sessao = numero === null ? "" : this.resumo(numero);
    const de = (id: string) => ({ p_sessao: sessao, p_id: this.resumo(id) });
    const lugar = (id: string) => `${sessao}:${this.resumo(id)}`;
    return {
      por: async (id, valor, validadeS) => {
        const ok = numero !== null && (await this.armario<boolean>("guardado_por", { ...de(id), p_dados: this.cifrar(valor, lugar(id)), p_validade_s: validadeS, p_maximo: MAXIMO_DE_GUARDADOS }));
        if (!ok) throw new Error("a sessão acabou antes de guardar");
      },
      ver: async <T>(id: string) => {
        const g = numero === null ? null : await this.armario<{ dados: string; situacao: Situacao } | null>("guardado_ver", de(id));
        const valor = this.abrir<T>(g?.dados, lugar(id));
        return valor === null ? null : { valor, situacao: g!.situacao };
      },
      tirar: async <T>(id: string) => (numero === null ? null : this.abrir<T>(await this.armario<string | null>("guardado_tirar", de(id)), lugar(id))),
      comecar: async <T>(id: string) => (numero === null ? null : this.abrir<T>(await this.armario<string | null>("guardado_comecar", de(id)), lugar(id))),
      terminar: async (id, valor) => void (await this.armario<boolean>("guardado_terminar", { ...de(id), p_dados: valor === null ? null : this.cifrar(valor, lugar(id)) })),
    };
  }
}

export interface Guardados {
  por(id: string, valor: unknown, validadeS: number): Promise<void>;
  ver<T>(id: string): Promise<{ valor: T; situacao: Situacao } | null>;
  /** Lê e apaga: só um pedido recebe. */
  tirar<T>(id: string): Promise<T | null>;
  /** Toma o ato para si. Null: outro pedido já o tomou. */
  comecar<T>(id: string): Promise<T | null>;
  /** Com valor, está feito, e ele toma o lugar do que havia. Null: não aconteceu, e volta a valer. */
  terminar(id: string, valor: unknown): Promise<void>;
}
