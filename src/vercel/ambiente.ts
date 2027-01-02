// O servidor das páginas montado só com o que está no ambiente. Nada de .segredos/, nada de endereço local.
// Falta um valor, ou um deles está errado: para na partida, com o NOME de cada um, e nunca o valor.
import type { Sistema } from "../config.ts";
import { exigirHttps } from "../lib/formatos.ts";
import { destinoDoAmbiente, type Ler } from "../vigia/aviso.ts";
import { visitanteDaVercel } from "../web/freio.ts";
import { chaveDaSessao } from "../web/guarda.ts";
import { criarHub } from "../web/hub.ts";
import { exigirMarca } from "../web/marca.ts";
import type { App } from "../web/mini.ts";
import { criarSistema } from "../web/sistema.ts";

export function montarDoAmbiente(ler: Ler): App {
  const problemas: string[] = [];
  const conferir = <T>(nome: string, usar: (valor: string) => T): T => {
    const valor = ler(nome);
    if (!valor) problemas.push(`falta ${nome}`);
    else {
      try {
        return usar(valor);
      } catch (e) {
        problemas.push(e instanceof Error ? e.message : `${nome} não serve`);
      }
    }
    return undefined as T; // ninguém usa: com um problema na lista, nada é montado
  };
  const texto = (nome: string) => conferir(nome, (v) => v);
  const endereco = (nome: string) =>
    conferir(nome, (v) => {
      exigirHttps(nome, v);
      return new URL(v).origin;
    });
  const segredo = (nome: string) =>
    conferir(nome, (v) => {
      if (v.length < 16) throw new Error(`${nome} é curto demais: 16 caracteres ou mais`);
      return v;
    });

  const papel = conferir("PAPEL", (v) => {
    if (v !== "hub" && v !== "a" && v !== "b") throw new Error("PAPEL é hub, a ou b");
    return v;
  });
  if (!ler("MARCA")) problemas.push("falta MARCA");
  const comum = {
    web: endereco("ENDERECO"),
    api: endereco("SUPABASE_URL"),
    anon: texto("SUPABASE_PUBLICA"),
    servico: segredo("SUPABASE_SECRETA"),
    chaveDaSessao: conferir("SESSAO_CHAVE", (v) => chaveDaSessao(v)),
    segredoDoVigia: ler("VIGIA_SEGREDO"),
    aviso: destinoDoAmbiente(ler),
    semProcesso: true,
    visitante: visitanteDaVercel,
    modoTeste: false,
  };
  const montar =
    papel === "hub"
      ? (() => {
          const sistemas = conferir("HUB_SISTEMAS", lerSistemas);
          return () => criarHub({ ...comum, ...sistemas });
        })()
      : (() => {
          const doSistema = {
            nome: texto("SISTEMA_NOME"),
            hubApi: endereco("HUB_API"),
            hubAnon: texto("HUB_ANON"),
            chaveSistema: segredo("HUB_CHAVE"),
            segredoDoHub: segredo("HUB_SEGREDO"),
          };
          return () => criarSistema({ ...comum, ...doSistema, sistema: papel as Sistema });
        })();
  if (problemas.length > 0) throw new Error(`O servidor não subiu. No ambiente: ${problemas.join("; ")}.`);
  exigirMarca(false);
  return montar();
}

/** {} = o Hub sozinho, sem sistema ligado: tem de ser dito, e não esquecido. {"a":{"web":"https://...","segredo":"...","api":"https://<projeto>.supabase.co"}}: o do vigia do Hub, mais "api". */
function lerSistemas(v: string) {
  let lido: Record<string, { web?: string; segredo?: string; api?: string } | null>;
  try {
    lido = JSON.parse(v) as typeof lido;
  } catch {
    throw new Error("HUB_SISTEMAS não é JSON");
  }
  if (typeof lido !== "object" || lido === null || Array.isArray(lido)) throw new Error("HUB_SISTEMAS precisa ser {} ou ter a letra de cada sistema (a, b)");
  const letras = Object.keys(lido);
  if (letras.some((s) => s !== "a" && s !== "b")) throw new Error("HUB_SISTEMAS precisa ter a letra de cada sistema (a, b)");
  const de = <T>(campo: (s: NonNullable<(typeof lido)[string]>, letra: string) => T) => Object.fromEntries(letras.map((s) => [s, campo(lido[s] ?? {}, s)])) as Partial<Record<Sistema, T>>;
  return {
    webDoSistema: de((s, l) => (exigirHttps(`HUB_SISTEMAS.${l}.web`, s.web), new URL(s.web!).origin)),
    voltaDoSistema: de((s, l) => (exigirHttps(`HUB_SISTEMAS.${l}.api`, s.api), `${new URL(s.api!).origin}/auth/v1/callback`)),
    hubParaSistema: de((s, l) => {
      if (typeof s.segredo !== "string" || s.segredo.length < 16) throw new Error(`HUB_SISTEMAS.${l}.segredo falta ou é curto demais`);
      return s.segredo;
    }),
  };
}
