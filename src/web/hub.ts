// Páginas e servidor do Hub: login, troca de senha, consentimento, ligar Google, equipe e entrega de avisos.
import { Auth, Dados, buscarUsuario } from "../lib/supabase.ts";
import { PROVEDOR_GOOGLE_FALSO, retornoDoSistema, type Sistema } from "../config.ts";
import { randomBytes } from "node:crypto";
import { destinoSeguro, ehEmbaralhado, ehUuid, embaralhar, enderecoInterno, enderecoQueNaoExiste, embaralharCom, escaparIlike, nickValido, novoPkce, numeroDaSessao, problemaDaSenha, senhaConfere } from "../lib/regras.ts";
import type { Destino } from "../vigia/aviso.ts";
import { criarVigiaDoHub } from "../vigia/hub.ts";
import { atender } from "../vigia/pedido.ts";
import { criarApp, html, json, redirecionar, texto, type App, type Ctx } from "./mini.ts";

export { depoisDaTentativa } from "../vigia/hub.ts";

export interface ConfigHub {
  api: string;
  web: string;
  anon: string;
  servico: string;
  /** Segredo que o Hub apresenta a cada sistema (checagem de colisão e avisos). */
  hubParaSistema: Record<Sistema, string>;
  webDoSistema: Record<Sistema, string>;
  /** Para onde vão os avisos ao time. */
  aviso?: Destino;
  /** O segredo com que a tarefa agendada acorda o vigia por aqui (POST /vigia). Sem ele, a rota recusa tudo. */
  segredoDoVigia?: string;
  /** Liga os atalhos de teste (/__teste/...). Nunca em produção. */
  modoTeste: boolean;
}

interface Pessoa {
  id: string;
  nick: string;
  papel_hub: string;
  ativo: boolean;
  trocar_senha: boolean;
}

const SISTEMAS = ["a", "b"] as const satisfies readonly Sistema[];
const ehSistema = (v: unknown): v is Sistema => (SISTEMAS as readonly unknown[]).includes(v);
const PAPEIS_NO_SISTEMA = ["jogador", "coach", "admin"];
/** Quantas vezes errar a senha atual, ou o código do celular, antes de a sessão acabar. */
const ERROS_ATE_SAIR = 5;

/** O que dizer a quem está entrando quando o sistema não aceitou a senha dele. Nestes casos nada mudou no sistema. */
const PORQUE_NAO_ENTRA: Record<string, string> = {
  nao_liberado: "Este sistema ainda não abriu a entrada pelo Hub para você. Use o login de sempre dele.",
  bloqueada: "Seu acesso está retirado neste sistema. Fale com o time.",
  entrada_social: "Sua conta neste sistema tem outra entrada social ligada (Google, por exemplo). Use o login de sempre dele e fale com o time.",
  sem_conta: "Sua conta neste sistema ainda não foi confirmada. Tente de novo em instantes ou fale com o time.",
  outra_pessoa: "Sua conta neste sistema ainda não foi confirmada. Tente de novo em instantes ou fale com o time.",
  sem_resposta: "O sistema não respondeu, e a mudança não aconteceu nele: lá, o seu login de sempre e a sua senha de sempre continuam valendo. No Hub já vale a senha nova. Tente de novo em instantes.",
};
/** O que o time lê sobre uma senha que não é a mesma nos dois lugares. */
const O_QUE_FALTA_NA_SENHA: Record<string, string> = {
  por_enviar: "a senha nova ainda não chegou ao sistema; o Hub continua tentando. Se a antiga vazou, retire o acesso no próprio sistema até ela chegar",
  confirmada: "o sistema guardou a senha nova e espera a pessoa entrar pelo Hub; até lá, vale nele o login de sempre",
  nao_liberado: "o sistema não abriu o Hub para esta pessoa: ela usa o login e a senha de lá",
  bloqueada: "a pessoa está retirada no próprio sistema",
  entrada_social: "a conta tem outra entrada social ligada no sistema; tire essa ligação lá",
  antiga: "o sistema tem uma senha mais nova que a do Hub (o Hub foi restaurado de uma cópia?); peça à pessoa para trocar a senha",
  sem_conta: "o sistema não tem conta desta pessoa; confira a ligação",
  outra_pessoa: "no sistema, a conta está com outra pessoa; confira a ligação",
  falta_a_pessoa_trocar: "o time mandou trocar, e a pessoa ainda não escolheu a nova; no sistema a de antes não abre mais a reserva",
  trocada_por_fora: "a senha do Hub foi mudada fora da página. Mande a pessoa trocar",
};

/** A auditoria em português, para o time. O que não está aqui aparece com o nome que tem no banco. */
const O_QUE_FOI_FEITO: Record<string, (alvo: Record<string, unknown>) => string> = {
  cadastro: () => "cadastrou",
  ligacao: (a) => `${a.aCriar ? "mandou criar a conta de" : "confirmou a conta de"}`,
  ligacao_recusada: () => "recusou a ligação de",
  ligacao_apagada: () => "apagou a ligação de",
  concessao: () => "deu acesso a",
  retirada: () => "retirou o acesso de",
  senha_trocada: () => "trocou a própria senha:",
  troca_exigida: (a) => (a.provisoria ? "PÔS UMA SENHA PROVISÓRIA na conta de" : "mandou trocar a senha:"),
  papel: (a) => (a.papel === "nenhum" ? "tirou do time" : `deu o papel "${String(a.papel)}" a`),
  segunda_etapa_tirada: () => "tirou a segunda etapa (e o papel) de",
  dono_pelo_painel: () => "nomeou dono, pelo painel do banco,",
};
const quando = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });

export function criarHub(cfg: ConfigHub): App & { parar: () => void } {
  const app = criarApp("sid_hub", cfg.web.startsWith("https://"));
  const auth = new Auth(cfg.api, cfg.anon);
  const admin = new Auth(cfg.api, cfg.servico);
  const banco = new Dados(cfg.api, cfg.servico);
  const caminhoCortado: Record<Sistema, boolean> = { a: false, b: false };
  /** A entrega de avisos e senhas mora em src/vigia/hub.ts: a tarefa agendada usa a mesma, sem este servidor. */
  const { entregarSenha, entregarAvisos, vigiar } = criarVigiaDoHub({ api: cfg.api, servico: cfg.servico, hubParaSistema: cfg.hubParaSistema, webDoSistema: cfg.webDoSistema, aviso: cfg.aviso, cortado: (s) => caminhoCortado[s] });

  async function pessoaDaSessao(c: Ctx): Promise<Pessoa | null> {
    const acesso = c.sessao.tokens?.access_token;
    if (!acesso) return null;
    const u = await auth.usuario(acesso);
    if (!u.ok) {
      c.sessao.tokens = undefined;
      return null;
    }
    const p = await banco.ler<Pessoa>("pessoas", `select=id,nick,papel_hub,ativo,trocar_senha&id=eq.${u.corpo.id}`);
    return p.ok ? (p.corpo[0] ?? null) : null;
  }

  /** A API de dados com o token da própria pessoa: quem decide o que ela pode é o banco, pelo token conferido. */
  const comoAPessoa = (c: Ctx) => new Dados(cfg.api, cfg.anon, c.sessao.tokens!.access_token);

  /** O papel que vale nesta sessão. Sem a segunda etapa, "nenhum", qualquer que seja o papel da pessoa. */
  async function papelEmVigor(c: Ctx): Promise<string> {
    if (!c.sessao.tokens) return "nenhum";
    const r = await comoAPessoa(c).rpc<string>("papel_em_vigor", {});
    return r.ok && (r.corpo === "equipe" || r.corpo === "dono") ? r.corpo : "nenhum";
  }

  async function exigirEquipe(c: Ctx): Promise<Pessoa | null> {
    const p = await pessoaDaSessao(c);
    if (!p || !p.ativo || (await papelEmVigor(c)) === "nenhum") {
      json(c.res, 403, { erro: "só o time, com a segunda etapa" });
      return null;
    }
    return p;
  }
  /**
   * O que aconteceu com a senha da própria pessoa nos últimos 30 dias, pelo token dela. Aparece ao entrar e na conta, e não
   * há como dispensar: quem usasse uma provisória no lugar dela apagaria o rastro. Falhou a leitura, a tela diz.
   */
  async function avisoDaSenha(c: Ctx, tudo = false): Promise<string> {
    const r = await comoAPessoa(c).rpc<{ em: string; o_que: string }[]>("historico_da_minha_senha", {});
    if (!r.ok || !Array.isArray(r.corpo)) return `<p id="aviso-senha">Não consegui ver as últimas mudanças da sua senha.</p>`;
    const frase: Record<string, string> = { provisoria: "alguém da equipe pôs uma senha provisória na sua conta", exigida: "a equipe mandou trocar a sua senha", trocada: "a senha foi trocada nesta conta" };
    const linhas = r.corpo.filter((l) => tudo || l.o_que === "provisoria").map((l) => `<li>${texto(quando(l.em))}: ${frase[l.o_que] ?? texto(l.o_que)}</li>`);
    return linhas.length === 0 ? "" : `<div id="aviso-senha"><p>${tudo ? "A sua senha, nos últimos 30 dias:" : "Atenção:"}</p><ul>${linhas.join("")}</ul><p>Se você não pediu uma senha provisória, avise um dono do Hub: quem a pôs pode ter entrado como você.</p></div>`;
  }
  /** Identificadores de fora: pessoa é UUID, sistema é da lista. Responde 400 e devolve null se não forem. */
  function pessoaESistema(c: Ctx, f: Record<string, unknown>): { pessoaId: string; sistema: Sistema } | null {
    if (ehUuid(f.pessoa_id) && ehSistema(f.sistema)) return { pessoaId: f.pessoa_id, sistema: f.sistema };
    json(c.res, 400, { erro: "pessoa ou sistema inválido" });
    return null;
  }
  /** Repassa a resposta de uma função que o banco executou com o token da pessoa: a recusa dele já vem com o motivo. */
  function responderDoBanco(c: Ctx, r: { ok: boolean; status: number; corpo: unknown }, certo: unknown): void {
    if (r.ok) return json(c.res, 200, certo);
    const motivo = (r.corpo as { message?: unknown } | null)?.message;
    json(c.res, [400, 403, 404, 409].includes(r.status) ? r.status : 500, { erro: r.status < 500 && typeof motivo === "string" ? motivo : "não gravado" });
  }
  /** Conta um erro de senha ou de código nesta sessão. Passou do limite, a sessão acaba, aqui e no Auth. */
  async function errou(c: Ctx, mensagem: string, titulo: string): Promise<void> {
    c.sessao.errosDeSenha = (c.sessao.errosDeSenha ?? 0) + 1;
    if (c.sessao.errosDeSenha < ERROS_ATE_SAIR) return html(c.res, 400, titulo, `<p id="erro">${texto(mensagem)}</p>`);
    if (c.sessao.tokens) await auth.sairDaqui(c.sessao.tokens.access_token);
    c.trocarSessao();
    html(c.res, 401, titulo, `<p id="erro">Erros demais. Entre de novo.</p>`);
  }

  /** Nick -> e-mail interno da conta. Nick inválido, inexistente ou inativo vira endereço que não existe. */
  async function enderecoDoLogin(identificador: string): Promise<string> {
    const valor = identificador.trim();
    if (!nickValido(valor)) return enderecoQueNaoExiste();
    try {
      const r = await banco.ler<{ id: string; nick: string; ativo: boolean }>(
        "pessoas",
        `select=id,nick,ativo&nick=ilike.${encodeURIComponent(escaparIlike(valor))}`,
      );
      const p = r.ok ? r.corpo.find((l) => l.nick.toLowerCase() === valor.toLowerCase()) : undefined;
      if (!p || !p.ativo) return enderecoQueNaoExiste();
      const u = await buscarUsuario(cfg.api, cfg.servico, p.id);
      return u?.email ?? enderecoQueNaoExiste();
    } catch {
      return enderecoQueNaoExiste();
    }
  }

  // ---------------------------------------------------------------------------------------------- páginas

  app.get("/", async (c) => {
    const p = await pessoaDaSessao(c);
    const time = p && p.papel_hub !== "nenhum" ? `<a href="/conta/duas-etapas">Entrar como time</a>` : "";
    html(c.res, 200, "Hub (prova)", p ? `<p id="quem">logado: ${texto(p.nick)}</p>${await avisoDaSenha(c)}<a href="/trocar-senha">Trocar a senha</a>${time}` : `<p id="quem">sem sessão</p><a href="/login">Entrar</a>`);
  });

  app.get("/login", (c) => {
    const next = destinoSeguro(c.url.searchParams.get("next"));
    html(
      c.res,
      200,
      "Entrar no Hub",
      `<form method="post" action="/login"><input type="hidden" name="next" value="${texto(next)}">
       <input name="nick" placeholder="nick"><input name="senha" type="password" placeholder="senha"><button>Entrar</button></form>
       <a href="/login/google?next=${encodeURIComponent(next)}">Entrar com Google</a>`,
    );
  });

  app.post("/login", async (c) => {
    const f = await c.corpo();
    const next = destinoSeguro(f.next);
    const r = await auth.senha(await enderecoDoLogin(f.nick ?? ""), f.senha ?? "");
    if (!r.ok) return html(c.res, 401, "Não entrou", `<p id="erro">Nick ou senha incorretos.</p>`);
    c.trocarSessao({ tokens: r.corpo, provouSenha: true });
    const p = await pessoaDaSessao(c);
    if (p?.trocar_senha) return redirecionar(c.res, `/trocar-senha?next=${encodeURIComponent(next)}`);
    redirecionar(c.res, next);
  });

  app.get("/login/google", (c) => {
    const pkce = novoPkce();
    c.sessao.verificador = pkce.verificador;
    c.sessao.depois = destinoSeguro(c.url.searchParams.get("next"));
    c.sessao.fluxo = "entrar";
    redirecionar(c.res, auth.urlProvedor(PROVEDOR_GOOGLE_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio));
  });

  app.get("/auth/retorno", async (c) => {
    const codigo = c.url.searchParams.get("code");
    const erro = c.url.searchParams.get("error_description") ?? c.url.searchParams.get("error");
    const codigoDoErro = c.url.searchParams.get("error_code");
    if (!codigo || !c.sessao.verificador) {
      return html(c.res, 403, "Não entrou", `<p id="erro">${texto(erro ?? "retorno sem código")}${codigoDoErro ? ` [${texto(codigoDoErro)}]` : ""}</p>`);
    }
    const r = await auth.trocarCodigo(codigo, c.sessao.verificador);
    c.sessao.verificador = undefined;
    if (!r.ok) return html(c.res, 403, "Não entrou", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>`);
    const para = c.sessao.fluxo === "ligar" ? "/conta" : (c.sessao.depois ?? "/");
    c.trocarSessao({ tokens: r.corpo });
    redirecionar(c.res, para);
  });

  // A senha vale no Hub e em todos os sistemas. Quem a grava é o banco do Hub, numa transação só; daqui ela segue, já
  // embaralhada, para cada sistema (entregarSenha). Direto no Auth o banco recusa a troca.
  // A pessoa prova a senha atual: ou acabou de entrar com ela (troca obrigatória), ou digita de novo.
  const precisaDaAtual = (c: Ctx, p: Pessoa) => !(p.trocar_senha && c.sessao.provouSenha === true);

  app.get("/trocar-senha", async (c) => {
    const p = await pessoaDaSessao(c);
    const next = destinoSeguro(c.url.searchParams.get("next"));
    if (!p) return redirecionar(c.res, `/login?next=${encodeURIComponent(`/trocar-senha?next=${encodeURIComponent(next)}`)}`);
    html(c.res, 200, "Criar a senha nova", `<p>Ela passa a valer no Hub e nos sistemas ligados a ele. Não pode ser a de agora.</p>${await avisoDaSenha(c)}
      <form method="post" action="/trocar-senha"><input type="hidden" name="next" value="${texto(next)}">
      ${precisaDaAtual(c, p) ? `<input name="atual" type="password" placeholder="senha atual">` : ""}
      <input name="senha" type="password" placeholder="senha nova"><input name="repetir" type="password" placeholder="senha nova, de novo"><button>Trocar</button></form>`);
  });

  app.post("/trocar-senha", async (c) => {
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, "/login");
    const f = await c.corpo();
    const nao = (motivo: string, status = 400) => html(c.res, status, "Senha não trocada", `<p id="erro">${texto(motivo)}</p>`);
    const senha = f.senha ?? "";
    const sessao = numeroDaSessao(c.sessao.tokens!.access_token);
    const g = await banco.rpc<{ atual: string | null; proibida: string | null; falta_etapa?: boolean } | null>("senha_para_conferir", { p_pessoa: p.id, p_sessao: sessao });
    if (!g.ok || !g.corpo) return nao("Não consegui conferir a senha atual. Nada mudou; tente de novo.", 503);
    // Quem é do time só muda a senha com o código do celular. Quem confere de novo, na hora de gravar, é o banco.
    if (g.corpo.falta_etapa) return semEtapa(c);
    if (precisaDaAtual(c, p) && !(await senhaConfere(f.atual ?? "", g.corpo.atual))) return errou(c, "A senha atual não confere.", "Senha não trocada");
    const problema = problemaDaSenha(senha, p.nick);
    if (problema) return nao(problema);
    if (f.repetir !== undefined && f.repetir !== senha) return nao("As duas senhas novas não são iguais.");
    if ((await senhaConfere(senha, g.corpo.atual)) || (await senhaConfere(senha, g.corpo.proibida))) return nao("A senha nova precisa ser diferente da anterior.");
    // Cinco comparações por dia que não dão igual. Daí em diante a troca segue sem comparar, e a resposta não conta nada a
    // quem estiver chutando a senha do sistema.
    const comparar = await banco.rpc<boolean>("pode_comparar_senha", { p_pessoa: p.id });
    const igualEm = comparar.ok && comparar.corpo === true ? (await Promise.all(SISTEMAS.map(async (s) => ((await jaEraADoSistema(s, p.id, senha)) ? s : null)))).filter((s) => s !== null) : [];
    if (igualEm.length > 0) await banco.rpc("pode_comparar_senha", { p_pessoa: p.id, p_devolve: true });
    if (igualEm.length > 0) return nao(`Essa é a senha que você já usa no sistema ${igualEm.join(" e ").toUpperCase()}. Escolha uma que você não use em nenhum deles.`);

    const r = await banco.rpc<string>("trocar_senha", { p_pessoa: p.id, p_vista: g.corpo.atual, p_hash: await embaralhar(senha), p_sessao: sessao });
    if (r.ok && r.corpo === "falta_etapa") return semEtapa(c);
    if (r.ok && (r.corpo === "mudou" || r.corpo === "sem_sessao")) return nao("Sua senha mudou agora há pouco, em outro lugar. Entre de novo.", 409);
    if (!r.ok || r.corpo !== "trocada") return nao("Não consegui trocar. Tente entrar com a senha nova; se não der, a de antes continua valendo.", 500);
    c.sessao.errosDeSenha = 0;
    // Já vale no Hub. Tenta entregar a todos agora; quem não responder recebe pela fila.
    const entregas = await Promise.all(SISTEMAS.map(async (s) => ({ s, e: await entregarSenha(s, p.id) })));
    const next = destinoSeguro(f.next);
    if (next !== "/") return redirecionar(c.res, next);
    const faltam = entregas.filter(({ e }) => !e.nada && !e.situacao).map(({ s }) => s.toUpperCase());
    html(c.res, 200, "Senha trocada", `<p id="feito">A senha nova já vale no Hub.</p>${faltam.length > 0 ? `<p id="falta">Ainda não chegou ao sistema ${faltam.join(" e ")}: chega sozinha assim que ele responder.</p>` : ""}<a href="/">Voltar</a>`);
  });

  const semEtapa = (c: Ctx) => html(c.res, 403, "Falta o código do celular", `<p id="erro">Você é do time: para mudar a senha, confirme antes o código do celular. Perdeu o celular? Um dono tira a segunda etapa.</p><a href="/conta/duas-etapas">Confirmar o código</a>`);

  /**
   * A senha que a pessoa está criando é a que ela já usa no login de sempre de um sistema? O sistema manda só o tempero
   * (o começo) do embaralhado dele; o Hub embaralha a nova com esse tempero e pergunta "é igual?". Nem a senha vai, nem o
   * embaralhado de lá vem. Sistema mudo, ou conta que já virou: segue, porque não dá para saber (ou não há o que saber).
   */
  async function jaEraADoSistema(s: Sistema, pessoaId: string, senha: string): Promise<boolean> {
    const perguntar = async (corpo: Record<string, unknown>) => {
      const r = await fetch(`${cfg.webDoSistema[s]}/api/hub/senha/antes`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` }, body: JSON.stringify({ hub_sub: pessoaId, ...corpo }), redirect: "error", signal: AbortSignal.timeout(3000) });
      return r.ok ? ((await r.json()) as { tempero?: unknown; igual?: unknown }) : {};
    };
    try {
      if (caminhoCortado[s]) return false;
      const prova = await embaralharCom(senha, (await perguntar({})).tempero);
      return prova !== null && (await perguntar({ prova })).igual === true;
    } catch {
      return false;
    }
  }

  app.post("/sair", async (c) => {
    if (c.sessao.tokens) await auth.sair(c.sessao.tokens.access_token);
    c.trocarSessao();
    redirecionar(c.res, "/");
  });

  // ------------------------------------------------------------------------------------ a segunda etapa do time
  // Qualquer pessoa pode ligar. Ela só dá poder a quem tem papel, e só o aparelho que um dono conferiu.

  app.get("/conta/duas-etapas", async (c) => {
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, "/login?next=/conta/duas-etapas");
    const u = await auth.usuario(c.sessao.tokens!.access_token);
    const ligada = (u.corpo.factors ?? []).some((x) => x.status === "verified");
    const papel = await papelEmVigor(c);
    html(c.res, 200, "Segunda etapa", `<p id="papel">nesta sessão: ${papel === "nenhum" ? "jogador" : texto(papel)}</p>${
      ligada
        ? `<form method="post" action="/conta/duas-etapas/confirmar"><input name="codigo" inputmode="numeric" placeholder="código do celular"><button>Confirmar</button></form>`
        : `<form method="post" action="/conta/duas-etapas/ligar"><button>Ligar no meu celular</button></form>`
    }<a href="/trocar-senha">Trocar a senha</a>`);
  });

  app.post("/conta/duas-etapas/ligar", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta/duas-etapas");
    const r = await auth.ligarFator(c.sessao.tokens!.access_token, `aparelho-${randomBytes(4).toString("hex")}`);
    if (!r.ok || !ehUuid(r.corpo?.id) || !r.corpo.totp?.secret) return html(c.res, 400, "Não ligou", `<p id="erro">Não consegui ligar a segunda etapa. Se você já tem uma e perdeu o celular, fale com um dono.</p>`);
    c.sessao.fatorNovo = r.corpo.id;
    html(c.res, 200, "Ligar a segunda etapa", `<p>Ponha esta chave no aplicativo de códigos do celular:</p><p id="chave">${texto(r.corpo.totp.secret)}</p>
      <form method="post" action="/conta/duas-etapas/confirmar"><input name="codigo" inputmode="numeric" placeholder="código que apareceu"><button>Confirmar</button></form>`);
  });

  app.post("/conta/duas-etapas/confirmar", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta/duas-etapas");
    const f = await c.corpo();
    const acesso = c.sessao.tokens!.access_token;
    const fator = c.sessao.fatorNovo ?? (await auth.usuario(acesso)).corpo.factors?.find((x) => x.status === "verified")?.id;
    if (!fator) return html(c.res, 400, "Não confirmou", `<p id="erro">Ligue a segunda etapa primeiro.</p>`);
    const codigo = (f.codigo ?? "").trim();
    if (!/^\d{6}$/.test(codigo)) return errou(c, "O código tem 6 números.", "Não confirmou");
    const d = await auth.desafiarFator(acesso, fator);
    const r = d.ok && d.corpo.id ? await auth.conferirFator(acesso, fator, d.corpo.id, codigo) : null;
    if (!r?.ok || !r.corpo.access_token) return errou(c, "O código não confere.", "Não confirmou");
    // O Auth sobe esta sessão de nível e encerra as outras. O número do cookie também troca.
    c.trocarSessao({ tokens: r.corpo, provouSenha: c.sessao.provouSenha });
    redirecionar(c.res, "/conta/duas-etapas");
  });

  // Consentimento. Cortesia, não trava: quem chamar a API direto pula esta página. A trava é o gancho do token.
  app.get("/oauth/consent", async (c) => {
    const id = c.url.searchParams.get("authorization_id") ?? "";
    const aqui = `/oauth/consent?authorization_id=${encodeURIComponent(id)}`;
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, `/login?next=${encodeURIComponent(aqui)}`);
    if (p.trocar_senha) return redirecionar(c.res, `/trocar-senha?next=${encodeURIComponent(aqui)}`);

    const acesso = c.sessao.tokens!.access_token;
    const d = await auth.detalhesDaAutorizacao(acesso, id);
    if (!d.ok) return html(c.res, 400, "Pedido inválido", `<p id="erro">${texto(JSON.stringify(d.corpo))}</p>`);

    const sistemas = await banco.ler<{ id: Sistema; client_id: string }>("sistemas", "select=id,client_id&ativo=eq.true");
    let sistema: Sistema | undefined;
    if (d.corpo.client?.id) sistema = sistemas.corpo.find((s) => s.client_id === d.corpo.client!.id)?.id;
    else if (d.corpo.redirect_url) sistema = (["a", "b"] as const).find((s) => d.corpo.redirect_url!.startsWith(retornoDoSistema(s)));

    const temAcesso =
      p.ativo &&
      sistema !== undefined &&
      (await banco.ler("acessos", `select=sistema_id&pessoa_id=eq.${p.id}&sistema_id=eq.${sistema}`)).corpo.length === 1;

    // A senha nova vai na frente da pessoa. Se o sistema não a aceita, ela não segue: nada muda nele.
    const barra = temAcesso ? await senhaAntesDeEntrar(sistema!, p.id) : null;
    if (barra) return html(c.res, 403, "Ainda não", `<p id="erro">${texto(barra)}</p>`);

    if (!d.corpo.authorization_id && d.corpo.redirect_url) {
      // Consentimento antigo: o Auth já aprovou e devolveu só o endereço. Sem acesso, não segue.
      if (!temAcesso) return html(c.res, 403, "Sem acesso", `<p id="erro">Sem acesso a este sistema.</p>`);
      return redirecionar(c.res, d.corpo.redirect_url);
    }
    const r = await auth.consentir(acesso, id, temAcesso ? "approve" : "deny");
    if (!r.ok || !r.corpo.redirect_url) return html(c.res, 400, "Pedido inválido", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>`);
    if (!temAcesso) return html(c.res, 403, "Sem acesso", `<p id="erro">Sem acesso a este sistema.</p>`);
    redirecionar(c.res, r.corpo.redirect_url);
  });

  app.get("/conta", async (c) => {
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, "/login?next=/conta");
    const u = await auth.usuario(c.sessao.tokens!.access_token);
    const provedores = (u.corpo.identities ?? []).map((i) => i.provider);
    html(c.res, 200, "Minha conta", `<p id="quem">${texto(p.nick)}</p>${await avisoDaSenha(c, true)}<ul>${provedores.map((x) => `<li class="identidade">${texto(x)}</li>`).join("")}</ul>
      <a href="/conta/ligar/google">Ligar Google</a>`);
  });

  app.get("/conta/ligar/google", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta");
    const pkce = novoPkce();
    const r = await auth.urlLigar(c.sessao.tokens!.access_token, PROVEDOR_GOOGLE_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio);
    if (!r.ok || !r.corpo.url) return html(c.res, 400, "Não ligou", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>`);
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "ligar";
    redirecionar(c.res, r.corpo.url);
  });

  // "Discord" falso: um segundo provedor (o gitlab embutido do Supabase, que aceita endereço próprio).
  // Mesmas duas portas do Google: entrar com ele e ligá-lo à conta que está logada.
  const PROVEDOR_DISCORD_FALSO = "gitlab";

  app.get("/login/discord", (c) => {
    const pkce = novoPkce();
    c.sessao.verificador = pkce.verificador;
    c.sessao.depois = destinoSeguro(c.url.searchParams.get("next"));
    c.sessao.fluxo = "entrar";
    redirecionar(c.res, auth.urlProvedor(PROVEDOR_DISCORD_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio));
  });

  app.get("/conta/ligar/discord", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login?next=/conta");
    const pkce = novoPkce();
    const r = await auth.urlLigar(c.sessao.tokens!.access_token, PROVEDOR_DISCORD_FALSO, `${cfg.web}/auth/retorno`, pkce.desafio);
    if (!r.ok || !r.corpo.url) return html(c.res, 400, "Não ligou", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>`);
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "ligar";
    redirecionar(c.res, r.corpo.url);
  });

  // ----------------------------------------------------------------------------------------------- equipe

  /** `exceto`: a conta prevista para a pessoa; com ela, a pergunta é se OUTRA conta tem o endereço dela. */
  async function existeNoSistema(sistema: Sistema, nick: string, email: string, exceto?: string): Promise<boolean | null> {
    try {
      const r = await fetch(`${cfg.webDoSistema[sistema]}/api/hub/existe`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[sistema]}` },
        body: JSON.stringify(exceto ? { nick, email, exceto } : { nick, email }),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return null;
      return ((await r.json()) as { existe: boolean }).existe;
    } catch {
      return null;
    }
  }

  // Cadastro: endereço autorizado -> conta no Auth -> linha em pessoas. Se algo falha, desfaz e dá baixa.
  app.post("/equipe/pessoas", async (c) => {
    const quem = await exigirEquipe(c);
    if (!quem) return;
    const f = await c.json();
    const nick = String(f.nick ?? "");
    if (!nickValido(nick)) return json(c.res, 400, { erro: "nick fora do formato" });
    // Ninguém nasce com papel: a pessoa liga a segunda etapa, e só então um dono o dá (/equipe/papel).
    if (f.papel_hub !== undefined && f.papel_hub !== "nenhum") return json(c.res, 400, { erro: "cadastre como jogador; o papel é dado depois, por um dono, com a segunda etapa ligada" });
    if (f.password_hash !== undefined && !ehEmbaralhado(f.password_hash)) return json(c.res, 400, { erro: "a senha trazida precisa estar embaralhada em bcrypt" });
    if (f.password_hash === undefined) {
      const problema = problemaDaSenha(String(f.senha ?? ""), nick);
      if (problema) return json(c.res, 400, { erro: problema });
    }
    const email = typeof f.email === "string" ? f.email.toLowerCase() : enderecoInterno(nick);

    const jaExiste = await banco.ler("pessoas", `select=id&nick=ilike.${encodeURIComponent(escaparIlike(nick))}`);
    if (jaExiste.corpo.length > 0) return json(c.res, 409, { erro: "nick já cadastrado no Hub" });

    await banco.gravar("enderecos_autorizados", { email, criado_por: quem.id }, "email");
    const corpo: Record<string, unknown> = { email, email_confirm: cfg.modoTeste && f.sem_confirmar === true ? false : true };
    if (typeof f.password_hash === "string") corpo.password_hash = f.password_hash;
    else corpo.password = String(f.senha ?? "");
    const u = await admin.criarUsuario(corpo);
    if (!u.ok || !u.corpo.id) {
      await banco.apagar("enderecos_autorizados", `email=eq.${encodeURIComponent(email)}`);
      return json(c.res, 400, { erro: `conta não criada (${u.status})` });
    }
    const p = await banco.inserir<Pessoa>("pessoas", {
      id: u.corpo.id,
      nick,
      papel_hub: "nenhum",
      // A senha do cadastro alguém mais conhece, ou é a do sistema antigo: a pessoa sempre cria a dela. Só a prova dispensa.
      trocar_senha: !(cfg.modoTeste && f.trocar_senha === false),
      email_contato: typeof f.email_contato === "string" ? f.email_contato : null,
    });
    if (!p.ok) {
      await admin.apagarUsuario(u.corpo.id);
      await banco.apagar("enderecos_autorizados", `email=eq.${encodeURIComponent(email)}`);
      return json(c.res, 400, { erro: "pessoa não gravada; conta desfeita", detalhe: p.corpo });
    }
    await banco.mudar("enderecos_autorizados", `email=eq.${encodeURIComponent(email)}`, { usado_em: new Date().toISOString() });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "cadastro", alvo: { pessoa: u.corpo.id, nick } });
    json(c.res, 201, { id: u.corpo.id, nick, email });
  });

  // Ligação "pessoa do Hub = conta no sistema". Checa colisão no sistema nos dois casos: com a_criar, de
  // nick e de endereço, contra qualquer conta; com conta_ref, de endereço, contra qualquer OUTRA conta (é
  // nela que o Auth do sistema ligaria a pessoa pelo endereço, em vez da conta que o time confirmou).
  // É um aviso cedo para o time. Quem barra de fato a ligação errada é o banco do sistema.
  app.post("/equipe/ligacoes", async (c) => {
    const quem = await exigirEquipe(c);
    if (!quem) return;
    const f = await c.json();
    const ids = pessoaESistema(c, f);
    if (!ids) return;
    const { pessoaId, sistema } = ids;
    const aCriar = f.a_criar === true;
    if (!aCriar && !ehUuid(f.conta_ref)) return json(c.res, 400, { erro: "informe conta_ref (o número da conta no sistema) ou a_criar" });

    if (!(cfg.modoTeste && f.pular_colisao === true)) {
      const p = await banco.ler<Pessoa>("pessoas", `select=id,nick&id=eq.${pessoaId}`);
      const u = await buscarUsuario(cfg.api, cfg.servico, pessoaId);
      if (!p.corpo[0] || !u?.email) return json(c.res, 404, { erro: "pessoa não encontrada" });
      const existe = await existeNoSistema(sistema, p.corpo[0].nick, u.email, aCriar ? undefined : String(f.conta_ref));
      if (existe === null) return json(c.res, 503, { erro: "não consegui checar a colisão no sistema; nada gravado" });
      if (existe) {
        return json(c.res, 409, {
          erro: aCriar
            ? "colisão: já existe conta com esse nick ou endereço no sistema"
            : "colisão: outra conta do sistema tem o endereço desta pessoa; nada gravado",
        });
      }
    }
    const r = await banco.gravar(
      "contas_ligadas",
      { pessoa_id: pessoaId, sistema_id: sistema, conta_ref: aCriar ? null : f.conta_ref, estado: aCriar ? "a_criar" : "confirmada", confirmado_por: quem.id },
      "pessoa_id,sistema_id",
    );
    if (!r.ok) return json(c.res, 400, { erro: "ligação não gravada", detalhe: r.corpo });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "ligacao", alvo: { pessoa: pessoaId, sistema, aCriar } });
    void entregarAvisos(); // a mudança na ligação gera aviso no banco (gatilho em contas_ligadas)
    json(c.res, 201, { ok: true });
  });

  // Recusa uma ligação (o time descobriu que a conta não é da pessoa). O sistema é avisado pelo gatilho.
  app.post("/equipe/ligacoes/recusar", async (c) => {
    const quem = await exigirEquipe(c);
    if (!quem) return;
    const f = await c.json();
    if (!pessoaESistema(c, f)) return;
    const r = await banco.mudar("contas_ligadas", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}`, { estado: "recusada" });
    if (!r.ok || r.corpo.length !== 1) return json(c.res, 400, { erro: "ligação não recusada", detalhe: r.corpo });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "ligacao_recusada", alvo: { pessoa: f.pessoa_id, sistema: f.sistema } });
    void entregarAvisos();
    json(c.res, 200, { ok: true });
  });

  // Apaga uma ligação: a conta do sistema deixa de ser daquela pessoa. É o primeiro passo para o time dar
  // a mesma conta a outra pessoa (uma conta só cabe a uma pessoa por vez). O sistema é avisado pelo gatilho.
  app.post("/equipe/ligacoes/apagar", async (c) => {
    const quem = await exigirEquipe(c);
    if (!quem) return;
    const f = await c.json();
    if (!pessoaESistema(c, f)) return;
    const r = await banco.apagar("contas_ligadas", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}`);
    if (!r.ok || r.corpo.length !== 1) return json(c.res, 400, { erro: "ligação não apagada", detalhe: r.corpo });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "ligacao_apagada", alvo: { pessoa: f.pessoa_id, sistema: f.sistema } });
    void entregarAvisos();
    json(c.res, 200, { ok: true });
  });

  app.post("/equipe/acessos", async (c) => {
    const quem = await exigirEquipe(c);
    if (!quem) return;
    const f = await c.json();
    if (!pessoaESistema(c, f)) return;
    const papel = f.papel ?? "jogador";
    if (!PAPEIS_NO_SISTEMA.includes(papel as string) || !["undefined", "string"].includes(typeof (f.nivel ?? undefined))) return json(c.res, 400, { erro: "papel ou nível inválido" });
    const r = await banco.gravar(
      "acessos",
      { pessoa_id: f.pessoa_id, sistema_id: f.sistema, papel, nivel: f.nivel ?? null, concedido_por: quem.id },
      "pessoa_id,sistema_id",
    );
    if (!r.ok) return json(c.res, 400, { erro: "acesso não gravado", detalhe: r.corpo });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "concessao", alvo: { pessoa: f.pessoa_id, sistema: f.sistema } });
    void entregarAvisos();
    json(c.res, 201, { ok: true });
  });

  // Retirada: apagar a linha dispara, no banco, o aviso, a revogação do consentimento e das sessões do cliente.
  app.post("/equipe/acessos/retirar", async (c) => {
    const quem = await exigirEquipe(c);
    if (!quem) return;
    const f = await c.json();
    if (!pessoaESistema(c, f)) return;
    const r = await banco.apagar("acessos", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}`);
    if (!r.ok) return json(c.res, 400, { erro: "acesso não retirado", detalhe: r.corpo });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "retirada", alvo: { pessoa: f.pessoa_id, sistema: f.sistema } });
    void entregarAvisos();
    json(c.res, 200, { retirados: r.corpo.length });
  });

  // As três rotas abaixo rodam no banco com o token de quem pede: é ele que confere a segunda etapa e o papel.

  // ANTES de dar o papel: quando a pessoa ligou a segunda etapa, para o dono conferir com ela. Não muda nada.
  app.get("/equipe/papel", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const id = c.url.searchParams.get("pessoa_id");
    if (!ehUuid(id)) return json(c.res, 400, { erro: "pessoa inválida" });
    const r = await comoAPessoa(c).rpc<Record<string, unknown>>("conferir_aparelho", { p_pessoa: id });
    responderDoBanco(c, r, { ...r.corpo, confira: "Confirme com a pessoa, por outro meio, que foi ela quem ligou a segunda etapa nessa hora. Só então dê o papel, mandando este fator_id." });
  });

  // Um dono dá ou tira o papel de alguém. Para dar, manda o fator_id que a rota acima mostrou: sem ele, nada muda.
  app.post("/equipe/papel", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const f = await c.json();
    if (!ehUuid(f.pessoa_id) || !["nenhum", "equipe", "dono"].includes(f.papel as string)) return json(c.res, 400, { erro: "pessoa ou papel inválido" });
    const r = await comoAPessoa(c).rpc<{ segunda_etapa_ligada_em?: string | null }>("mudar_papel", { p_pessoa: f.pessoa_id, p_papel: f.papel, p_fator: ehUuid(f.fator_id) ? f.fator_id : null });
    responderDoBanco(c, r, { papel: f.papel, segunda_etapa_ligada_em: r.ok ? (r.corpo.segunda_etapa_ligada_em ?? null) : null });
  });

  // Alguém do time perdeu o celular: a segunda etapa sai, e a pessoa sai do time até um dono devolver o papel.
  app.post("/equipe/duas-etapas/tirar", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const f = await c.json();
    if (!ehUuid(f.pessoa_id)) return json(c.res, 400, { erro: "pessoa inválida" });
    const r = await comoAPessoa(c).rpc<string[]>("tirar_segunda_etapa", { p_pessoa: f.pessoa_id });
    const sobraram: number[] = [];
    if (r.ok && Array.isArray(r.corpo)) for (const id of r.corpo) if (ehUuid(id) && !(await admin.apagarFator(f.pessoa_id, id)).ok) sobraram.push(1);
    responderDoBanco(c, r, sobraram.length > 0 ? { tirada: false, erro: "a pessoa já saiu do time, mas o aparelho antigo não saiu da conta; repita" } : { tirada: true, proximo: "ela entra com a senha, liga o celular novo, e um dono devolve o papel" });
  });

  // Manda alguém trocar a senha. `senha`: uma provisória, para quem esqueceu a dela; quem digita é o time, e a resposta
  // não a repete. Sem ela, a pessoa entra com a de agora e só consegue criar outra.
  app.post("/equipe/senha", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const f = await c.json();
    if (!ehUuid(f.pessoa_id)) return json(c.res, 400, { erro: "pessoa inválida" });
    if (f.senha !== undefined) {
      const dela = await banco.ler<{ nick: string }>("pessoas", `select=nick&id=eq.${f.pessoa_id}`);
      const problema = typeof f.senha === "string" ? problemaDaSenha(f.senha, dela.ok ? dela.corpo[0]?.nick : "") : "senha inválida";
      if (problema) return json(c.res, 400, { erro: problema });
    }
    const r = await comoAPessoa(c).rpc<string>("exigir_troca_de_senha", { p_pessoa: f.pessoa_id, p_hash: f.senha === undefined ? null : await embaralhar(f.senha as string) });
    if (r.ok) void entregarAvisos();
    responderDoBanco(c, r, { exigida: true });
  });

  // Quem fez o quê. É aqui que um dono vê se alguém da equipe anda pondo senha provisória sem ninguém pedir.
  app.get("/equipe/auditoria", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const r = await comoAPessoa(c).rpc<{ em: string; quem: string; o_que: string; com_quem: string | null; alvo: Record<string, unknown> }[]>("ler_auditoria", {});
    const linhas = r.ok && Array.isArray(r.corpo) ? r.corpo : [];
    responderDoBanco(c, r, { linhas: linhas.map((l) => ({ em: l.em, o_que: l.o_que, frase: `${quando(l.em)} · ${l.quem} ${O_QUE_FOI_FEITO[l.o_que]?.(l.alvo) ?? l.o_que} ${l.com_quem ?? ""}${l.alvo.sistema ? ` (sistema ${String(l.alvo.sistema)})` : ""}`.trim() })) });
  });

  // De quem a senha não é a mesma no Hub e num sistema, por quê, e o que fazer. Vazio = todas iguais.
  app.get("/equipe/senhas", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const r = await banco.rpc<{ pessoa_id: string; nick: string; sistema_id: string | null; situacao: string; desde: string }[]>("senhas_diferentes", {});
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 500, { erro: "não consegui conferir as senhas" });
    json(c.res, 200, { diferentes: r.corpo.map((l) => ({ ...l, ordem: `${l.sistema_id ? `Sistema ${l.sistema_id}, ` : ""}${l.nick}: ${O_QUE_FALTA_NA_SENHA[l.situacao] ?? l.situacao}.` })) });
  });

  // Avisos não entregues, com a ordem para o time. `idade` em segundos (padrão 60).
  app.get("/equipe/avisos", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const pedida = Number(c.url.searchParams.get("idade") ?? "60");
    const idade = Number.isFinite(pedida) ? Math.min(Math.max(pedida, 0), 30 * 86400) : 60;
    const limite = new Date(Date.now() - idade * 1000).toISOString();
    const r = await banco.ler<{ id: number; sistema_id: string; pessoa_id: string; tipo: string; tentativas: number; ultimo_erro: string | null; desistiu_em: string | null }>(
      "fila_avisos",
      `select=id,sistema_id,pessoa_id,tipo,tentativas,ultimo_erro,desistiu_em&entregue_em=is.null&criado_em=lt.${encodeURIComponent(limite)}&order=id`,
    );
    // Entregues nos últimos 30 dias que o sistema devolveu com um pedido ao time (quem foi retirado aqui e ainda
    // usa o login de sempre de lá).
    const desde = new Date(Date.now() - 30 * 86400_000).toISOString();
    const at = await banco.ler<{ id: number; sistema_id: string; pessoa_id: string; ultimo_erro: string }>(
      "fila_avisos",
      `select=id,sistema_id,pessoa_id,ultimo_erro&entregue_em=gt.${encodeURIComponent(desde)}&ultimo_erro=not.is.null&order=id.desc&limit=50`,
    );
    json(c.res, 200, {
      atencao: (at.ok && Array.isArray(at.corpo) ? at.corpo : []).map((a) => ({ sistema_id: a.sistema_id, pessoa_id: a.pessoa_id, ordem: `No sistema ${a.sistema_id}, a pessoa ${a.ultimo_erro}.` })),
      nao_entregues: r.corpo.map((a) => ({
        ...a,
        ordem: a.desistiu_em
          ? `O sistema ${a.sistema_id} tem essa conta com outra pessoa, e o Hub parou de tentar. Confira de quem é a conta e refaça a ligação.`
          : a.tipo === "retirada"
            ? `Aviso não chegou ao sistema ${a.sistema_id}. Retire o acesso no próprio sistema.`
            : a.tipo === "senha"
            ? `A senha nova não chegou ao sistema ${a.sistema_id}: se a reserva dele ligar, a antiga pode abrir. Se ela vazou, retire o acesso no próprio sistema até a nova chegar.`
            : `Aviso não chegou ao sistema ${a.sistema_id}.`,
      })),
    });
  });

  // ------------------------------------------------------------------------------------- entrega de avisos

  /** Antes de a pessoa seguir para o sistema: a senha dela precisa estar lá. Devolve o motivo de não seguir, ou null. */
  async function senhaAntesDeEntrar(s: Sistema, pessoaId: string): Promise<string | null> {
    const e = await entregarSenha(s, pessoaId);
    if (e.nada || e.situacao === "valendo" || e.situacao === "confirmada") return null;
    if (e.situacao) return PORQUE_NAO_ENTRA[e.situacao] ?? null;
    // Sem resposta. Quem já virou segue: a entrada dela não depende da senha, e o sistema já não aceita a de antes se
    // souber da troca. Quem não virou para aqui, sem nada mudado lá.
    const antes = (await banco.ler<{ situacao: string }>("senhas_nos_sistemas", `select=situacao&pessoa_id=eq.${pessoaId}&sistema_id=eq.${s}`)).corpo;
    return Array.isArray(antes) && antes[0]?.situacao === "valendo" ? null : PORQUE_NAO_ENTRA.sem_resposta!;
  }

  // Este servidor só existe na prova. No ar não há servidor sempre ligado: quem acorda o vigia é a tarefa agendada do
  // banco, na função do Supabase (hub/supabase/functions/vigia) ou nesta rota. Os relógios daqui fazem o papel dela.
  app.post("/vigia", async (c) => {
    const r = await atender(c.req.headers.authorization, cfg.segredoDoVigia, () => vigiar());
    json(c.res, r.status, r.corpo);
  });
  let relogiosParados = false;
  const relogios = [
    setInterval(() => void (relogiosParados || entregarAvisos()), 2000),
    setInterval(() => void (relogiosParados || vigiar().catch((e: unknown) => console.error("[hub] o vigia não terminou a volta:", e instanceof Error ? e.message : e))), 30_000),
  ];

  // ------------------------------------------------------------------------------------------------ teste

  if (cfg.modoTeste) {
    // Para ou religa os relógios deste servidor: sobra só a tarefa agendada do banco, se houver.
    app.post("/__teste/relogios", async (c) => {
      if (!(await exigirEquipe(c))) return;
      relogiosParados = (await c.json()).parados === true;
      json(c.res, 200, { parados: relogiosParados });
    });
    // Corta ou religa a entrega de avisos a um sistema (teste 5 "só consulta" e teste 6f).
    app.post("/__teste/caminho", async (c) => {
      if (!(await exigirEquipe(c))) return;
      const f = await c.json();
      if (!ehSistema(f.sistema)) return json(c.res, 400, { erro: "sistema desconhecido" });
      caminhoCortado[f.sistema] = f.cortado === true;
      json(c.res, 200, { ...caminhoCortado });
    });
    // Reentrega um aviso já entregue (teste 6g: aviso antigo não reativa retirada local).
    app.post("/__teste/reentregar", async (c) => {
      if (!(await exigirEquipe(c))) return;
      const f = await c.json();
      if (!pessoaESistema(c, f)) return;
      const r = await banco.mudar("fila_avisos", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}&tipo=eq.concessao`, { entregue_em: null, desistiu_em: null, proxima_em: new Date().toISOString() });
      void entregarAvisos();
      json(c.res, 200, { reabertos: r.corpo.length });
    });
  }

  return { ...app, parar: () => relogios.forEach((r) => clearInterval(r)) };
}
