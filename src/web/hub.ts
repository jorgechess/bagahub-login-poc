// Páginas e servidor do Hub: login, troca de senha, consentimento, ligar Google, equipe e entrega de avisos.
import { Auth, Dados, buscarUsuario } from "../lib/supabase.ts";
import { PROVEDOR_GOOGLE_FALSO, retornoDoSistema, type Sistema } from "../config.ts";
import { destinoSeguro, enderecoInterno, enderecoQueNaoExiste, escaparIlike, nickValido, novoPkce } from "../lib/regras.ts";
import { criarApp, html, json, redirecionar, texto, type App, type Ctx } from "./mini.ts";

export interface ConfigHub {
  api: string;
  web: string;
  anon: string;
  servico: string;
  /** Segredo que o Hub apresenta a cada sistema (checagem de colisão e avisos). */
  hubParaSistema: Record<Sistema, string>;
  webDoSistema: Record<Sistema, string>;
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

/** Quantas vezes insistir quando o sistema diz que a conta está com outra pessoa (409). */
const TENTATIVAS_NO_CONFLITO = 5;

/**
 * O que gravar no aviso depois de uma tentativa. Função pura. Falha faz esperar cada vez mais: 4, 8, 16...
 * segundos, até 1 minuto se o sistema não respondeu (a volta dele tem de ser percebida logo) e até 10 se
 * respondeu com erro. Conflito (409) não se resolve sozinho: depois de algumas vezes, desiste e fica à vista
 * do time. Os outros erros não desistem, mas a uma tentativa a cada 10 minutos não atrapalham ninguém.
 */
export function depoisDaTentativa(status: number, erro: string | null, tentativas: number, agora: Date): Record<string, unknown> {
  if (erro === null) return { entregue_em: agora.toISOString(), tentativas, ultimo_erro: null };
  if (status === 409 && tentativas >= TENTATIVAS_NO_CONFLITO) return { tentativas, ultimo_erro: erro, desistiu_em: agora.toISOString() };
  const esperaS = Math.min(status === 0 ? 60 : 600, 2 * 2 ** Math.min(tentativas, 20));
  return { tentativas, ultimo_erro: erro, proxima_em: new Date(agora.getTime() + esperaS * 1000).toISOString() };
}

export function criarHub(cfg: ConfigHub): App & { parar: () => void } {
  const app = criarApp("sid_hub");
  const auth = new Auth(cfg.api, cfg.anon);
  const admin = new Auth(cfg.api, cfg.servico);
  const banco = new Dados(cfg.api, cfg.servico);
  const caminhoCortado: Record<Sistema, boolean> = { a: false, b: false };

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

  async function exigirEquipe(c: Ctx): Promise<Pessoa | null> {
    const p = await pessoaDaSessao(c);
    if (!p || !p.ativo || !["equipe", "dono"].includes(p.papel_hub)) {
      json(c.res, 403, { erro: "só o time" });
      return null;
    }
    return p;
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
    html(c.res, 200, "Hub (prova)", p ? `<p id="quem">logado: ${texto(p.nick)}</p>` : `<p id="quem">sem sessão</p><a href="/login">Entrar</a>`);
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
    c.sessao.tokens = r.corpo;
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
    c.sessao.tokens = r.corpo;
    redirecionar(c.res, c.sessao.fluxo === "ligar" ? "/conta" : (c.sessao.depois ?? "/"));
  });

  app.get("/trocar-senha", async (c) => {
    if (!(await pessoaDaSessao(c))) return redirecionar(c.res, "/login");
    const next = destinoSeguro(c.url.searchParams.get("next"));
    html(c.res, 200, "Trocar a senha", `<form method="post" action="/trocar-senha"><input type="hidden" name="next" value="${texto(next)}">
      <input name="senha" type="password" placeholder="nova senha"><button>Trocar</button></form>`);
  });

  app.post("/trocar-senha", async (c) => {
    const p = await pessoaDaSessao(c);
    if (!p) return redirecionar(c.res, "/login");
    const f = await c.corpo();
    const r = await auth.atualizar(c.sessao.tokens!.access_token, { password: f.senha ?? "" });
    if (!r.ok) return html(c.res, 400, "Senha não trocada", `<p id="erro">${texto(JSON.stringify(r.corpo))}</p>`);
    await banco.mudar("pessoas", `id=eq.${p.id}`, { trocar_senha: false });
    redirecionar(c.res, destinoSeguro(f.next));
  });

  app.post("/sair", async (c) => {
    if (c.sessao.tokens) await auth.sair(c.sessao.tokens.access_token);
    c.sessao.tokens = undefined;
    redirecionar(c.res, "/");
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
    html(c.res, 200, "Minha conta", `<p id="quem">${texto(p.nick)}</p><ul>${provedores.map((x) => `<li class="identidade">${texto(x)}</li>`).join("")}</ul>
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
      return json(c.res, 400, { erro: "conta não criada", detalhe: u.corpo });
    }
    const p = await banco.inserir<Pessoa>("pessoas", {
      id: u.corpo.id,
      nick,
      papel_hub: f.papel_hub ?? "nenhum",
      trocar_senha: f.trocar_senha === true,
      email_contato: f.email_contato ?? null,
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
    const sistema = f.sistema as Sistema;
    const pessoaId = String(f.pessoa_id ?? "");
    const aCriar = f.a_criar === true;
    if (!["a", "b"].includes(sistema)) return json(c.res, 400, { erro: "sistema desconhecido" });
    if (!aCriar && typeof f.conta_ref !== "string") return json(c.res, 400, { erro: "informe conta_ref ou a_criar" });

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
    const r = await banco.gravar(
      "acessos",
      { pessoa_id: f.pessoa_id, sistema_id: f.sistema, papel: f.papel ?? "jogador", nivel: f.nivel ?? null, concedido_por: quem.id },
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
    const r = await banco.apagar("acessos", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}`);
    if (!r.ok) return json(c.res, 400, { erro: "acesso não retirado", detalhe: r.corpo });
    await banco.inserir("auditoria", { quem: quem.id, o_que: "retirada", alvo: { pessoa: f.pessoa_id, sistema: f.sistema } });
    void entregarAvisos();
    json(c.res, 200, { retirados: r.corpo.length });
  });

  // Avisos não entregues, com a ordem para o time. `idade` em segundos (padrão 60).
  app.get("/equipe/avisos", async (c) => {
    if (!(await exigirEquipe(c))) return;
    const idade = Number(c.url.searchParams.get("idade") ?? "60");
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
            : `Aviso não chegou ao sistema ${a.sistema_id}.`,
      })),
    });
  });

  // ------------------------------------------------------------------------------------- entrega de avisos

  // Cada sistema tem a sua fila, de 50 em 50, na ordem de "quando tentar". Um sistema fora do ar não segura os
  // avisos do outro, e um aviso que falha sempre vai para trás em vez de ocupar um dos 50 lugares.
  // Aviso é só um toque ("olhe esta pessoa"): o sistema lê o Hub na hora, então a ordem de entrega não importa
  // e toda mudança nova no Hub gera um aviso novo. É isso que torna seguro desistir de um que não dá certo.
  async function entregarDoSistema(s: Sistema): Promise<void> {
    const fila = await banco.ler<{ id: number; pessoa_id: string; tipo: string; tentativas: number }>(
      "fila_avisos",
      `select=id,pessoa_id,tipo,tentativas&sistema_id=eq.${s}&entregue_em=is.null&desistiu_em=is.null&proxima_em=lte.${encodeURIComponent(new Date().toISOString())}&order=proxima_em,id&limit=50`,
    );
    if (!fila.ok) return;
    for (const aviso of fila.corpo) {
      let erro: string | null = null;
      let atencao: string | null = null;
      let status = 0; // 0 = o sistema não respondeu
      try {
        if (caminhoCortado[s]) throw new Error("caminho cortado (teste)");
        const r = await fetch(`${cfg.webDoSistema[s]}/api/hub/aviso`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` },
          body: JSON.stringify({ hub_sub: aviso.pessoa_id, tipo: aviso.tipo }),
          signal: AbortSignal.timeout(5000),
        });
        status = r.status;
        if (!r.ok) erro = `o sistema respondeu ${r.status}`;
        else atencao = ((await r.json().catch(() => null)) as { atencao?: string } | null)?.atencao ?? null;
      } catch (e) {
        erro = e instanceof Error ? e.message : String(e);
      }
      // Entregue, mas o sistema pediu a atenção do time: a frase fica no aviso, e a página a mostra.
      const mudanca = depoisDaTentativa(status, erro, aviso.tentativas + 1, new Date());
      await banco.mudar("fila_avisos", `id=eq.${aviso.id}`, erro === null && atencao ? { ...mudanca, ultimo_erro: atencao.slice(0, 200) } : mudanca);
      if (status === 0) return; // sem resposta: os outros avisos dele esperam a próxima volta
    }
  }

  let entregando = false;
  async function entregarAvisos(): Promise<void> {
    if (entregando) return;
    entregando = true;
    try {
      // O Hub pode estar parado durante o teste da reserva: a falha de um não derruba o outro nem a volta.
      await Promise.allSettled([entregarDoSistema("a"), entregarDoSistema("b")]);
    } finally {
      entregando = false;
    }
  }
  const relogio = setInterval(() => void entregarAvisos(), 2000);

  // ------------------------------------------------------------------------------------------------ teste

  if (cfg.modoTeste) {
    // Corta ou religa a entrega de avisos a um sistema (teste 5 "só consulta" e teste 6f).
    app.post("/__teste/caminho", async (c) => {
      if (!(await exigirEquipe(c))) return;
      const f = await c.json();
      caminhoCortado[f.sistema as Sistema] = f.cortado === true;
      json(c.res, 200, { ...caminhoCortado });
    });
    // Reentrega um aviso já entregue (teste 6g: aviso antigo não reativa retirada local).
    app.post("/__teste/reentregar", async (c) => {
      if (!(await exigirEquipe(c))) return;
      const f = await c.json();
      const r = await banco.mudar("fila_avisos", `pessoa_id=eq.${f.pessoa_id}&sistema_id=eq.${f.sistema}&tipo=eq.concessao`, { entregue_em: null, desistiu_em: null, proxima_em: new Date().toISOString() });
      void entregarAvisos();
      json(c.res, 200, { reabertos: r.corpo.length });
    });
  }

  return { ...app, parar: () => clearInterval(relogio) };
}
