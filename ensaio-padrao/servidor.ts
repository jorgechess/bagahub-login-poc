// O mínimo que um sistema põe do lado dele para trabalhar com o pacote: as rotas que o Hub chama e a conferência da entrada. Fala com
// as peças em hub_login, pela API de dados. É só do ensaio: as páginas da prova (src/web/sistema.ts) continuam em public.
import { createServer, type Server } from "node:http";
import { PROVEDOR_HUB } from "../src/config.ts";
import { ehEmbaralhado, ehUuid } from "../src/lib/formatos.ts";
import { numeroDaSessao, temperoDe } from "../src/lib/regras.ts";
import { Auth, Dados } from "../src/lib/supabase.ts";
import { criarVigiaDoSistema } from "../src/vigia/sistema.ts";

export interface ConfigDoServidor {
  api: string;
  anon: string;
  servico: string;
  hubApi: string;
  hubAnon: string;
  chaveSistema: string;
  segredoDoHub: string;
}

export function criarServidor(cfg: ConfigDoServidor) {
  const banco = new Dados(cfg.api, cfg.servico, undefined, "hub_login");
  const hub = new Dados(cfg.hubApi, cfg.hubAnon);
  const auth = new Auth(cfg.api, cfg.anon);
  const { estadoNoHub, dizerSenha, conferirSenha, sincronizar } = criarVigiaDoSistema({ sistema: "a", api: cfg.api, servico: cfg.servico, hubApi: cfg.hubApi, hubAnon: cfg.hubAnon, chaveSistema: cfg.chaveSistema, esquema: "hub_login" });

  /** O fim de uma entrada pelo Hub, na ordem do passo a passo: perguntar, gravar, virar, avisar. Devolve o que aconteceu. */
  async function conferirEntrada(acesso: string): Promise<string> {
    const u = await auth.usuario(acesso);
    if (!u.ok) return `sem sessão (${u.status})`;
    const ids = (u.corpo.identities ?? []).filter((i) => i.provider === PROVEDOR_HUB).map((i) => String(i.identity_data?.sub ?? i.provider_id));
    if (ids.length !== 1) return `${ids.length} identidades do Hub na conta`;
    const sub = ids[0]!;
    const e = await estadoNoHub(sub);
    if (!e) return "o Hub não respondeu";
    if (!e.ativo || e.estado_da_ligacao !== "confirmada" || e.conta_ref !== u.corpo.id) return "o Hub não confirma esta conta";
    const g = await banco.rpc<string>("gravar_estado_do_hub", { p_user: u.corpo.id, p_sub: sub, p_ativo: e.ativo, p_papel: e.papel ?? null, p_nivel: e.nivel ?? null, p_origem: "entrada", p_confirmada: true, p_versao: e.versao ?? null });
    if (!g.ok || g.corpo !== "gravado") return `estado: ${g.ok ? g.corpo : g.status}`;
    const v = await banco.rpc<string>("concluir_virada", { p_user: u.corpo.id, p_sub: sub, p_sessao: numeroDaSessao(acesso), p_versao: e.senha_versao ?? null });
    if (!v.ok) return `virada: erro ${v.status}`;
    if (v.corpo === "virou" && e.senha_versao) await dizerSenha(sub, e.senha_versao);
    if (v.corpo === "ja_virou") await conferirSenha(u.corpo.id, sub, e, numeroDaSessao(acesso));
    await hub.rpc("avisar_ligacao", { p_sistema: "a", p_chave: cfg.chaveSistema, p_sub: sub, p_conta_ref: u.corpo.id, p_entrou: true });
    return v.corpo;
  }

  type Saida = [number, unknown];
  const rotas: Record<string, (f: Record<string, unknown>) => Promise<Saida>> = {
    "/api/hub/aviso": async (f) => {
      if (!ehUuid(f.hub_sub)) return [400, { erro: "pessoa inválida" }];
      const r = await sincronizar(f.hub_sub, "aviso");
      return [!r.hubRespondeu ? 503 : r.conflito ? 409 : r.erro ? 500 : 200, r];
    },
    "/api/hub/senha": async (f) => {
      if (!ehUuid(f.hub_sub) || !ehEmbaralhado(f.senha) || !Number.isSafeInteger(f.versao)) return [400, { erro: "pedido inválido" }];
      const r = await banco.rpc<string>("receber_senha_do_hub", { p_sub: f.hub_sub, p_hash: f.senha, p_versao: f.versao });
      return r.ok ? [200, { situacao: r.corpo }] : [500, { erro: `senha não gravada (${r.status})` }];
    },
    "/api/hub/senha/antes": async (f) => {
      if (!ehUuid(f.hub_sub)) return [400, { erro: "pessoa inválida" }];
      const r = await banco.rpc<string | null>("senha_de_sempre", { p_sub: f.hub_sub });
      if (!r.ok) return [500, { erro: "não consegui conferir" }];
      if (!ehEmbaralhado(r.corpo)) return [200, {}];
      return [200, f.prova === undefined ? { tempero: temperoDe(r.corpo) } : { igual: f.prova === r.corpo }];
    },
  };
  const servidor: Server = createServer(async (req, res) => {
    const responder = ([status, corpo]: Saida) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(corpo));
    };
    try {
      const rota = rotas[(req.url ?? "").split("?")[0]!];
      if (!rota || req.method !== "POST") return responder([404, {}]);
      if (req.headers.authorization !== `Bearer ${cfg.segredoDoHub}`) return responder([401, { erro: "não autorizado" }]);
      const partes: Buffer[] = [];
      for await (const p of req) partes.push(p as Buffer);
      responder(await rota(JSON.parse(Buffer.concat(partes).toString("utf8") || "{}") as Record<string, unknown>));
    } catch (e) {
      console.error(`[ensaio] rota do Hub falhou: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) responder([500, { erro: "falha interna" }]);
    }
  });
  return { servidor, banco, sincronizar, conferirEntrada };
}
