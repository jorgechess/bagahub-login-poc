// Servidor de um sistema (A ou B): entrada pelo Hub, conferência da conta (passo 9), consulta, aviso,
// login antigo (reserva e primeira ligação) e retirada local. O que o sistema faz sozinho mora em src/vigia/sistema.ts.
//
// O que este servidor confere é a SEGUNDA conferência. Quem decide se sai token e se o banco entrega dado
// é o banco do sistema (gancho do token e trava), porque qualquer pessoa pode falar direto com o Auth e
// com a API de dados sem passar por aqui.
//
// Regra de gravação: o servidor NÃO lê o estado para decidir e depois grava por cima. Quem decide é o banco,
// numa transação só (gravar_estado_do_hub, retirar_local, liberar_retirada_local). Erro de leitura ou de
// gravação interrompe e é devolvido; nunca vira "pode gravar".
import { Auth, Dados, type Identidade, type Tokens } from "../lib/supabase.ts";
import { JANELA_CONSULTA_S, PROVEDOR_HUB, RESERVA_HORAS, type Sistema } from "../config.ts";
import type { Destino } from "../vigia/aviso.ts";
import { atender } from "../vigia/pedido.ts";
import { criarVigiaDoSistema, naoVirou, type EstadoNoHub } from "../vigia/sistema.ts";
import { donoDoToken, ehEmbaralhado, ehUuid, embaralhar, enderecoQueNaoExiste, escaparIlike, nickValido, novoPkce, numeroDaSessao, problemaDaSenha, segredoAleatorio, temperoDe } from "../lib/regras.ts";
import { consultarUsuario } from "../lib/supabase.ts";
import { paraRegistro } from "../lib/limpeza.ts";
import { ESPERE, NINGUEM, NaoRespondeu, TENTE_JA, firme, passageira, semLancar } from "./firme.ts";
import { MUITAS, abriuAPagina, criarFreio, type Visitante } from "./freio.ts";
import { Guarda, armarioNoBanco } from "./guarda.ts";
import { exigirMarca, marca, recursos } from "./marca.ts";
import { criarApp, json, redirecionar, type App, type Ctx } from "./mini.ts";
import { EQUIPE, ajuda, botao, campoDeSenha, campoDoCodigo, campoDoNick, curto, depois, formulario, guia, h, link, motivo, naipes, paginaDeErro, recado, responder, semEspacos, type Html } from "./pagina.ts";
import { recusaNaResposta, recusaNoEndereco } from "./recusas.ts";

export interface ConfigSistema {
  sistema: Sistema;
  /** Como a pessoa conhece este sistema. Sem ele, "Sistema A" ou "Sistema B". */
  nome?: string;
  api: string;
  web: string;
  anon: string;
  servico: string;
  hubApi: string;
  hubAnon: string;
  /** Chave com que este sistema se apresenta ao Hub. */
  chaveSistema: string;
  /** Segredo que o Hub apresenta a este sistema. */
  segredoDoHub: string;
  modoTeste: boolean;
  /** Com ela, a sessão mora no banco deste sistema e vale em todas as cópias. Sem ela, na memória: só para teste. */
  chaveDaSessao?: Buffer;
  /** Roda na Vercel: sem relógio, e o trabalho de depois da resposta termina antes dela. */
  semProcesso?: boolean;
  /** Como saber o endereço de quem visita, onde alguém o garante (Vercel). Sem isto, não há freio por endereço. */
  visitante?: Visitante;
  /** Intervalo do vigia, em segundos. */
  vigiaS?: number;
  /** Para onde vão os avisos ao time. */
  aviso?: Destino;
  /** O segredo com que a tarefa agendada acorda o vigia por aqui (POST /vigia). Sem ele, a rota recusa tudo. */
  segredoDoVigia?: string;
}

interface LinhaEstado {
  user_id: string;
  hub_sub: string | null;
  ativo: boolean;
  origem: string;
  conferido_em: string;
}

/** Por que uma conta não pode ser liberada, para o time ler. */
const MOTIVO_DA_RECUSA: Record<string, string> = {
  entrada_social: "a conta tem outra entrada social ligada (Google, por exemplo); tire essa ligação antes de liberar, em /local/social/tirar",
  do_time: "a conta é do time deste sistema, que entra pelo login de sempre para poder agir com o Hub fora do ar",
  bloqueada: "a conta está bloqueada neste sistema; libere a retirada antes",
  ja_virou: "a pessoa já entra pelo Hub",
  sem_conta: "a conta não existe neste sistema",
};
/** O que o time lê depois de definir a senha de uma conta. */
const FIM_DA_SENHA: Record<string, { status: number; aviso: string }> = {
  definida: { status: 200, aviso: "a senha vale, e a conta entra pelo login de sempre" },
  continua_bloqueada: { status: 409, aviso: "a senha foi trocada, mas a conta CONTINUA BLOQUEADA: ela foi retirada, aqui ou no Hub, e não esperava só pela senha. Confira se deve voltar; se sim, libere a retirada e defina a senha de novo" },
  troque_no_hub: { status: 409, aviso: "esta pessoa entra pelo Hub, e a senha dela é a de lá: mande trocar no Hub. Nada mudou" },
  sem_conta: { status: 404, aviso: "a conta não existe neste sistema" },
};
/** E depois de tirar a entrada social. */
const FIM_DA_SOCIAL: Record<string, { status: number; aviso: string }> = {
  tirada: { status: 200, aviso: "a ligação saiu e as sessões abertas da conta acabaram; confira com a pessoa se ela sabe a senha deste sistema" },
  ficaria_sem_entrada: { status: 409, aviso: "a conta não tem outra forma de entrar: mande também uma senha para ela. Nada mudou" },
  nao_tem: { status: 404, aviso: "a conta não tem outra entrada social ligada" },
  troque_no_hub: { status: 409, aviso: "esta pessoa entra pelo Hub: tire a ligação sem mandar senha. Nada mudou" },
  sem_conta: { status: 404, aviso: "a conta não existe neste sistema" },
};

/** E depois de autorizar o aparelho de um colega. */
const FIM_DO_APARELHO: Record<string, { status: number; aviso: string }> = {
  autorizado: { status: 200, aviso: "o aparelho vale; a pessoa confirma o código e volta a agir" },
  nao_e_do_time: { status: 404, aviso: "esta conta não está na lista do time; quem põe alguém nela é o painel do banco" },
  a_propria: { status: 409, aviso: "o seu, quem autoriza é um colega ou o painel do banco" },
  confira: { status: 409, aviso: "nada mudou: veja em /local/time o aparelho de agora e a hora em que foi ligado, confirme com a pessoa, e mande o fator_id dele. Se ela não aparece com aparelho, falta ligar um, e um só" },
};

export function criarSistema(cfg: ConfigSistema): App & { parar: () => void } {
  exigirMarca(cfg.modoTeste);
  const nome = cfg.nome ?? `Sistema ${cfg.sistema.toUpperCase()}`;
  const auth = new Auth(cfg.api, cfg.anon);
  const admin = new Auth(cfg.api, cfg.servico);
  const banco = new Dados(cfg.api, cfg.servico);
  const app = criarApp(`sid_${cfg.sistema}`, cfg.web.startsWith("https://"), { origem: () => cfg.web, recursos, paginaDeErro: paginaDeErro(nome), terminarAntes: cfg.semProcesso, guarda: cfg.chaveDaSessao && new Guarda(armarioNoBanco(banco), cfg.chaveDaSessao) });
  const hub = new Dados(cfg.hubApi, cfg.hubAnon);
  /** Conta no banco daqui: com o Hub fora do ar, a entrada de emergência segue com o mesmo freio. */
  const freio = criarFreio(banco, cfg.chaveDaSessao, cfg.visitante);
  const chave = { p_sistema: cfg.sistema, p_chave: cfg.chaveSistema };
  let hubCortado = false;
  /** Ligações desfeitas pelo passo 9 (só para os testes conferirem que a ligação errada existiu). */
  const desfeitas: { conta: string; hub_sub: string; quando: string }[] = [];

  const { estadoNoHub, dizerSenha, conferirSenha, dizerSaida, aplicarCadastro, situacaoDe, faxina, sincronizar, vigiar } = criarVigiaDoSistema({
    ...cfg,
    cortado: () => hubCortado,
    aoDesfazer: (d) => void desfeitas.push({ conta: d.conta, hub_sub: d.hub_sub, quando: new Date().toISOString() }),
  });

  /** Lê a linha de estado. Erro de leitura é erro: nunca vira "não tem linha". */
  async function linhaDe(userId: string): Promise<LinhaEstado | null> {
    const r = await banco.ler<LinhaEstado>("hub_estado", `select=user_id,hub_sub,ativo,origem,conferido_em&user_id=eq.${userId}`);
    if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`não consegui ler hub_estado (${r.status})`);
    return r.corpo[0] ?? null;
  }

  async function identidadesHub(userId: string): Promise<string[]> {
    const r = await banco.rpc<string[]>("identidades_hub", { p_user: userId });
    if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`não consegui ler as identidades (${r.status})`);
    return r.corpo;
  }

  let ultimaFaxinaPedidaDeFora = 0;
  /** A faxina disparada por um pedido de qualquer navegador (entrada recusada). No máximo uma a cada 10 s, somadas as cópias. */
  async function faxinaPedidaDeFora(): Promise<void> {
    if (Date.now() - ultimaFaxinaPedidaDeFora < 10_000) return;
    ultimaFaxinaPedidaDeFora = Date.now();
    // Só o "não" do banco segura: se ele não souber dizer, vale o limite deste processo.
    const vez = cfg.chaveDaSessao ? await banco.rpc<boolean>("paginas_de_vez_em_quando", { p_o_que: "faxina", p_segundos: 10 }).catch(() => null) : null;
    if (vez?.ok && vez.corpo === false) return;
    await faxina();
  }

  /**
   * Passo 9: a cada entrada (e a cada ligação), compara a conta que entrou com a conta que o time confirmou.
   * Identidade do Hub que não confere é desfeita e a sessão é encerrada.
   */
  async function conferirEntrada(tokens: Tokens): Promise<{ ok: boolean; motivo?: string; hubMudo?: boolean; semResposta?: boolean }> {
    const u = await semLancar(auth.usuario(tokens.access_token));
    if (!u.ok && passageira(u.status)) return { ok: false, semResposta: true };
    if (!u.ok) return { ok: false, motivo: "sessão inválida" };
    const userId = u.corpo.id;
    const doHub: Identidade[] = (u.corpo.identities ?? []).filter((i) => i.provider === PROVEDOR_HUB);
    if (doHub.length === 0) return { ok: false, motivo: "a conta não tem identidade do Hub" };

    const subDe = (i: Identidade) => String(i.identity_data?.sub ?? i.provider_id ?? i.id);
    const erradas: Identidade[] = [];
    const estados = new Map<string, EstadoNoHub>();
    for (const i of doHub) {
      const e = await estadoNoHub(subDe(i));
      if (!e) return { ok: false, hubMudo: true };
      estados.set(subDe(i), e);
      if (!(e.estado_da_ligacao === "confirmada" && e.conta_ref === userId)) erradas.push(i);
    }

    if (erradas.length > 0) {
      for (const i of erradas) {
        // Sempre pelo banco, nunca pelo "desligar" do Auth: a saída de uma identidade precisa apagar os
        // códigos de entrada pendentes da conta e suspender a entrada por um tempo, na mesma transação.
        const r = await banco.rpc<boolean>("remover_identidade_hub", { p_user: userId, p_sub: subDe(i) });
        if (r.ok && r.corpo === true) desfeitas.push({ conta: userId, hub_sub: subDe(i), quando: new Date().toISOString() });
        else console.error(`[sistema ${cfg.sistema}] não consegui tirar a identidade que não confere da conta ${userId} (${r.status})`);
      }
      // Só a sessão desta entrada: em conta que não virou, as do login de sempre continuam. Quem encerra as
      // outras, quando é o caso, é o banco.
      await semLancar(auth.sairDaqui(tokens.access_token));
      await banco.rpc("encerrar_sessoes", { p_user: userId });
      console.error(`[sistema ${cfg.sistema}] ligação desfeita: conta ${userId}, ${erradas.length} identidade(s)`);
      return { ok: false, motivo: `esta conta não é a que o time confirmou para você; fale com ${EQUIPE}` };
    }

    const sub = subDe(doHub[0]!);
    const e = estados.get(sub)!;
    const g = await banco.rpc<string>("gravar_estado_do_hub", {
      p_user: userId,
      p_sub: sub,
      p_ativo: e.ativo,
      p_papel: e.papel ?? null,
      p_nivel: e.nivel ?? null,
      p_origem: "entrada",
      p_confirmada: true,
      p_versao: e.versao ?? null,
    });
    if (!g.ok || g.corpo !== "gravado") {
      await semLancar(auth.sairDaqui(tokens.access_token));
      if (g.ok && g.corpo === "retirada_local") return { ok: false, motivo: `acesso retirado neste sistema; fale com ${EQUIPE}` };
      if (g.ok && g.corpo === "outra_pessoa") return { ok: false, motivo: `esta conta já pertence a outra pessoa do Hub; fale com ${EQUIPE}` };
      return { ok: false, motivo: "não consegui gravar o estado; tente de novo" };
    }
    if (e.ativo) {
      const virada = await virarSePreciso(userId, sub, tokens.access_token, e);
      if (!virada.ok) {
        await semLancar(auth.sairDaqui(tokens.access_token));
        return virada;
      }
    }
    // Saiu do grupo e voltou: o Hub fica sabendo da saída ANTES da entrada nova, e o que ele disse até aqui já não vale.
    const saida = e.ativo ? await dizerSaida(sub) : "nada";
    await hub.rpc("avisar_ligacao", { ...chave, p_sub: sub, p_conta_ref: userId, p_entrou: true });
    // A pool e o nick que o Hub manda. Falhou: ela entra do mesmo jeito, e o aviso do Hub traz de novo.
    const agora = saida === "nada" ? e : await estadoNoHub(sub).catch(() => null);
    const k = agora ? await aplicarCadastro(userId, sub, agora).catch(() => ({ erro: "sem resposta" })) : {};
    if ("erro" in k && k.erro) console.error(`[sistema ${cfg.sistema}] conta ${userId}: ${k.erro}`);
    if (!e.ativo) {
      await semLancar(auth.sairDaqui(tokens.access_token));
      return { ok: false, motivo: "sem acesso a este sistema" };
    }
    return { ok: true };
  }

  /**
   * A primeira entrada pelo Hub de quem ainda usa o login de sempre é a virada. O banco a conclui inteira ou
   * não muda nada. Sem a senha nova confirmada, ela não acontece: esta sessão é encerrada, as outras da pessoa
   * continuam e o login de sempre segue valendo.
   */
  async function virarSePreciso(userId: string, sub: string, acesso: string, e: EstadoNoHub): Promise<{ ok: boolean; motivo?: string; semResposta?: boolean }> {
    const situacao = await situacaoDe(userId);
    if (situacao === "sem_resposta" || situacao === "nao_liberado") return { ok: false, motivo: "este sistema ainda não abriu a entrada pelo Hub para você; use o login de sempre" };
    // Duas entradas ao mesmo tempo: a que conclui a virada encerra as outras sessões, inclusive a desta.
    const continuaAberta = async () => {
      const u = await semLancar(auth.usuario(acesso));
      if (u.ok) return { ok: true };
      return passageira(u.status) ? { ok: false, semResposta: true } : { ok: false, motivo: "esta entrada foi encerrada por outra que você fez ao mesmo tempo; entre de novo" };
    };
    if (situacao === "virou") {
      await conferirSenha(userId, sub, e, numeroDaSessao(acesso));
      return continuaAberta();
    }
    if (situacao !== "liberado") return { ok: true };
    const versao = typeof e.senha_versao === "number" ? e.senha_versao : null;
    const v = await banco.rpc<string>("concluir_virada", { p_user: userId, p_sub: sub, p_sessao: numeroDaSessao(acesso), ...(versao === null ? {} : { p_versao: versao }) });
    if (v.ok && v.corpo === "virou") {
      if (versao !== null) await dizerSenha(sub, versao);
      return { ok: true };
    }
    if (v.ok && v.corpo === "espera_senha" && versao !== null) {
      // Ela já criou a senha no Hub, e aqui não está (ou venceu, ou é a anterior): pede de novo.
      await dizerSenha(sub, null);
      return { ok: false, motivo: "sua senha nova ainda não chegou a este sistema; tente de novo em instantes. Até lá, o login de sempre continua valendo" };
    }
    if (v.ok && v.corpo === "ja_virou") return continuaAberta();
    if (v.ok && v.corpo === "entrada_social") return { ok: false, motivo: `sua conta tem outra entrada social ligada; use o login de sempre e fale com ${EQUIPE}` };
    if (v.ok && v.corpo === "espera_senha") return { ok: false, motivo: "falta criar a senha nova no Hub; até lá, use o login de sempre" };
    console.error(`[sistema ${cfg.sistema}] a virada da conta ${userId} não aconteceu: ${v.ok ? v.corpo : `erro ${v.status}`}`);
    return { ok: false, motivo: "não consegui concluir a mudança para o Hub; use o login de sempre e tente de novo" };
  }

  // ----------------------------------------------------------------------------------------- sessão e consulta

  /** F3: confere a sessão e, se a última resposta do Hub tem mais de 60 s, pergunta de novo. */
  async function sessaoConferida(c: Ctx): Promise<{ userId: string; acesso: string; linha: LinhaEstado | null; situacao: string; soOBanco: boolean } | null> {
    const acesso = c.sessao.tokens?.access_token;
    if (!acesso) return null;
    const u = await firme(auth.usuario(acesso));
    if (!u.ok) {
      c.sessao.tokens = undefined; // o Auth disse que este token não vale mais
      return null;
    }
    // Quem não virou não passa por conferência nenhuma do Hub: nem consulta, nem o estado que ele mandou.
    const situacao = await situacaoDe(u.corpo.id);
    if (naoVirou(situacao) || situacao === "sem_resposta") return { userId: u.corpo.id, acesso, linha: null, situacao, soOBanco: true };
    let linha = await linhaDe(u.corpo.id);
    if (linha?.hub_sub && Date.now() - Date.parse(linha.conferido_em) > JANELA_CONSULTA_S * 1000) {
      await sincronizar(linha.hub_sub, "consulta");
      linha = await linhaDe(u.corpo.id);
    }
    return { userId: u.corpo.id, acesso, linha, situacao, soOBanco: false };
  }

  const lerRegistros = (acesso: string) => new Dados(cfg.api, cfg.anon, acesso).ler<{ texto: string }>("registros", "select=texto&order=id");

  // ------------------------------------------------------------------------------------------------- telas
  // Esboços: o visual final destas telas é o do próprio sistema. O que vale aqui são os textos e quando cada uma aparece.

  const tela = (c: Ctx, status: number, titulo: string, corpo: Html) => responder(c.res, status, { titulo, esboco: nome, corpo: h`<h1>${titulo}</h1>${corpo}` });
  const recusa = (c: Ctx, status: number, titulo: string, porque: string, mais?: Html) => tela(c, status, titulo, h`${motivo(porque)}${mais}<div class="acoes">${link("Voltar", "/")}</div>`);

  /** A reserva está ligada? Quem diz é o banco. Se ele não souber dizer, a entrada é a de todo dia. */
  async function reservaLigada(): Promise<boolean> {
    const r = await banco.rpc<boolean>("reserva_ligada", {}).catch(() => null);
    return r?.ok === true && r.corpo === true;
  }
  /** Entrar: os dois caminhos, ou, com o Hub fora do ar, só o login direto. O erro é sempre o mesmo, exista a conta ou não. */
  async function telaDeEntrar(c: Ctx, status = 200, erro?: { identificador: string; semResposta?: boolean; muitas?: boolean }): Promise<void> {
    const emergencia = await reservaLigada();
    const noErro = erro !== undefined;
    const porEmail = cfg.sistema === "b" && !emergencia;
    const identificador = erro?.identificador.slice(0, 200);
    const entrar = formulario("/entrar-antigo", [
      erro?.semResposta && recado(TENTE_JA, ESPERE),
      erro?.muitas && recado(MUITAS),
      noErro && !erro.semResposta && !erro.muitas && recado(`${porEmail ? "E-mail" : "Nick"} ou senha incorretos.`, emergencia ? "Confira os dois e tente de novo." : `Confira os dois e tente de novo. Se já foi avisado para usar o ${marca.nome}, entre por ele, aqui embaixo.`),
      campoDoNick({ nome: "identificador", rotulo: porEmail ? "E-mail" : "Nick", valor: identificador, noErro, foco: noErro && !identificador }),
      campoDeSenha({ auto: "current-password", ultimo: true, noErro, foco: noErro && !!identificador }),
      botao("Entrar"),
    ]);
    if (emergencia) {
      return tela(c, status, "Entre direto por aqui", h`${guia(`O ${marca.nome} está fora do ar. Entre com o seu nick e a sua senha do ${marca.nome}.`)}${entrar}
        ${depois(`Nunca entrou no ${curto(nome)} pelo ${marca.nome}?`, `Use a senha de sempre do ${curto(nome)}. Não tem uma? Fale com ${EQUIPE}.`)}
        ${depois("Trocou a senha há pouco e não entra?", `Fale com ${EQUIPE}.`)}`);
    }
    tela(c, status, `Entrar no ${curto(nome)}`, h`${entrar}<section class="bloco"><h2>Já foi avisado para usar o ${marca.nome}?</h2>${ajuda("Entre com o nick e a senha de lá.")}<a class="botao botao--hub" href="/entrar">${naipes("")}Entrar com ${marca.nome}</a></section>`);
  }
  const telaDeEsperar = (c: Ctx) => tela(c, 503, "Não consegui agora", h`${motivo(`Você ainda não entrou. ${ESPERE}`)}<div class="acoes">${link("Tentar de novo", "/entrar")}</div>`);
  const telaDoHubMudo = (c: Ctx) => tela(c, 403, `O ${marca.nome} não respondeu`, h`${motivo("Você ainda não entrou. Espere um minuto e tente de novo.")}<div class="acoes">${link("Tentar de novo", "/entrar")}</div>`);
  /** O Hub atende? Qualquer resposta que não seja erro de servidor conta: aqui só se escolhe o texto da tela. */
  async function hubAtende(): Promise<boolean> {
    if (hubCortado) return false;
    return fetch(`${cfg.hubApi}/auth/v1/health`, { headers: { apikey: cfg.hubAnon }, signal: AbortSignal.timeout(4000) }).then((r) => r.status < 500, () => false);
  }

  app.get("/", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return telaDeEntrar(c);
    if (s.linha && !s.linha.ativo) {
      c.sessao.tokens = undefined;
      return tela(c, 403, `Seu acesso ao ${curto(nome)} foi retirado`, motivo(`Se acha que foi engano, fale com ${EQUIPE}.`));
    }
    const r = await lerRegistros(s.acesso);
    if (!r.ok) return recusa(c, 502, "Erro", "O banco não respondeu.");
    // O convite para ligar ao Hub só aparece para quem o time liberou (ou virou e ainda não ligou).
    const temIdentidade = s.soOBanco && s.situacao !== "liberado" ? true : (await identidadesHub(s.userId)).length > 0;
    tela(c, 200, nome, h`<p id="quem">logado: ${s.userId}</p><ul>${r.corpo.map((l) => h`<li class="registro">${l.texto}</li>`)}</ul>${!temIdentidade && h`<p><a href="/ligar">Ligar ao ${marca.nome}</a></p>`}${formulario("/sair", botao("Sair"))}`);
  });

  // A "página" que os testes de tempo consultam: passa pela consulta (F3) e lê com o token da pessoa.
  // 401 = sem sessão. 403 = acesso negado (pelo estado ou pelo banco). 502 = erro do banco, que NÃO é negativa.
  app.get("/api/dados", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return json(c.res, 401, { erro: "sem sessão" });
    if (!s.soOBanco && !s.linha?.ativo) {
      if (s.linha) c.sessao.tokens = undefined;
      return json(c.res, 403, { erro: "sem acesso confirmado pelo Hub" });
    }
    const r = await lerRegistros(s.acesso);
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 502, { erro: "o banco não respondeu", status: r.status });
    if (r.corpo.length === 0) return json(c.res, 403, { erro: "o banco negou a leitura" });
    json(c.res, 200, { user_id: s.userId, registros: r.corpo.map((l) => l.texto) });
  });

  // Para cliente que só usa a API: bater aqui ao menos a cada 4 minutos mantém a conferência em dia.
  app.get("/api/hub/conferir", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return json(c.res, 401, { erro: "sem sessão" });
    json(c.res, 200, { ativo: naoVirou(s.situacao) || (s.linha?.ativo ?? false) });
  });

  const telaDeMuitas = (c: Ctx, para: string) => tela(c, 429, "Espere um minuto", h`${motivo(MUITAS)}<div class="acoes">${link("Tentar de novo", para)}</div>`);

  app.get("/entrar", async (c) => {
    // Antes de criar a linha de quem ainda não entrou.
    if (!abriuAPagina(c.req)) return json(c.res, 403, { erro: "abra esta página direto" });
    if (!(await freio(c.req, "visita"))) return telaDeMuitas(c, "/entrar");
    const pkce = novoPkce();
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "entrar";
    redirecionar(c.res, auth.urlProvedor(PROVEDOR_HUB, `${cfg.web}/auth/retorno`, pkce.desafio));
  });

  app.get("/ligar", async (c) => {
    const s = await sessaoConferida(c);
    if (!s) return recusa(c, 401, "Entre primeiro", `Entre no sistema para ligar ao ${marca.nome}.`);
    if (s.soOBanco && s.situacao !== "liberado") return recusa(c, 403, "Ainda não", `Este sistema ainda não abriu a entrada pelo ${marca.nome} para você. Use o login de sempre.`);
    const pkce = novoPkce();
    const r = await firme(auth.urlLigar(s.acesso, PROVEDOR_HUB, `${cfg.web}/auth/retorno`, pkce.desafio));
    if (!r.ok || !r.corpo.url) {
      console.error(`[sistema ${cfg.sistema}] o Auth não começou a ligação (${r.status}): ${paraRegistro(r.corpo)}`);
      return recusa(c, 400, "Não ligou", recusaNaResposta(r.corpo));
    }
    c.sessao.verificador = pkce.verificador;
    c.sessao.fluxo = "ligar";
    redirecionar(c.res, r.corpo.url);
  });

  // A recusa do Auth não diz de quem é a conta; a saída para quem ainda não foi liberado vai em toda recusa.
  const AJUDA = guia(`Se este sistema ainda não abriu o ${marca.nome} para você, use o login de sempre.`);

  app.get("/auth/retorno", async (c) => {
    const codigo = c.url.searchParams.get("code");
    const veioErro = c.url.searchParams.has("error") || c.url.searchParams.has("error_description");
    if (!codigo || !c.sessao.verificador) {
      // O Auth recusou antes de dar o código (por exemplo, o banco não aceitou a identidade). A tela diz só o que
      // conhece (recusas.ts); o texto dele vai para o registro. Não dispara a faxina: sem código não nasceu nada.
      console.error(`[sistema ${cfg.sistema}] retorno sem código: ${paraRegistro(c.url.search)}`);
      if (veioErro && !(await hubAtende())) return telaDoHubMudo(c);
      return recusa(c, 403, "Não entrou", recusaNoEndereco(c.url.searchParams), AJUDA);
    }
    if (!(await freio(c.req, "entrar"))) return telaDeMuitas(c, `${c.url.pathname}${c.url.search}`);
    const r = await firme(auth.trocarCodigo(codigo, c.sessao.verificador)); // sem resposta, o código ainda pode valer: recarregar tenta de novo
    c.sessao.verificador = undefined;
    if (!r.ok) {
      // O gancho do token recusou (ou o código não valia). Se a recusa foi por identidade errada na conta,
      // ela sai agora, sem esperar a volta do vigia. Com limite de frequência: esta rota é aberta.
      await faxinaPedidaDeFora();
      console.error(`[sistema ${cfg.sistema}] o Auth não trocou o código (${r.status}): ${paraRegistro(r.corpo)}`);
      return recusa(c, 403, "Não entrou", recusaNaResposta(r.corpo), AJUDA);
    }
    // O token do Hub que veio junto permite ler a conta da pessoa no Hub (GET /user), com as identidades
    // que ela ligou: não é guardado.
    const tokens: Tokens = { access_token: r.corpo.access_token, refresh_token: r.corpo.refresh_token };
    const conf = await conferirEntrada(tokens);
    if (!conf.ok) {
      c.sessao.tokens = undefined;
      if (conf.semResposta) return telaDeEsperar(c);
      return conf.hubMudo ? telaDoHubMudo(c) : recusa(c, 403, "Não entrou", conf.motivo ?? "não conferiu");
    }
    c.trocarSessao({ tokens });
    redirecionar(c.res, "/");
  });

  // Login antigo: nick e senha (Sistema A) ou e-mail e senha (Sistema B). Quem decide se o token sai é o
  // gancho do token do sistema, no banco: só na reserva, ou na exceção da primeira ligação.
  app.post("/entrar-antigo", async (c) => {
    const f = await c.corpo();
    const ident = (f.identificador ?? "").trim();
    if (!(await freio(c.req, "entrar"))) return telaDeEntrar(c, 429, { identificador: ident, muitas: true });
    /** O nick que não existe faz as mesmas perguntas do que existe: uma falha no meio não conta quem tem conta aqui. */
    const enderecoDe = async (): Promise<string> => {
      if (ident.includes("@")) return ident.toLowerCase();
      if (!nickValido(ident)) return enderecoQueNaoExiste();
      const p = await firme(banco.ler<{ id: string; nick: string }>("perfis", `select=id,nick&nick=ilike.${encodeURIComponent(escaparIlike(ident))}`));
      const achado = p.ok ? p.corpo.find((l) => l.nick.toLowerCase() === ident.toLowerCase()) : undefined;
      const u = await firme(consultarUsuario(cfg.api, cfg.servico, achado?.id ?? NINGUEM));
      return (achado && u.ok && u.corpo.email) || enderecoQueNaoExiste();
    };
    let r: Awaited<ReturnType<Auth["senha"]>>;
    try {
      r = await firme(auth.senha(await enderecoDe(), f.senha ?? ""));
    } catch (e) {
      if (!(e instanceof NaoRespondeu)) throw e;
      return telaDeEntrar(c, 503, { identificador: ident, semResposta: true });
    }
    if (!r.ok) return telaDeEntrar(c, 401, { identificador: ident });
    c.trocarSessao({ tokens: { access_token: r.corpo.access_token, refresh_token: r.corpo.refresh_token } });
    redirecionar(c.res, "/");
  });

  app.post("/sair", async (c) => {
    const acesso = c.sessao.tokens?.access_token;
    c.trocarSessao(); // daqui ela sai sempre, com o Auth no ar ou não
    if (acesso && passageira((await semLancar(auth.sair(acesso))).status)) return tela(c, 503, "Você saiu só daqui", h`${motivo("Não consegui encerrar a sua entrada nos outros aparelhos. Espere um minuto, entre e saia de novo.")}<div class="acoes">${link("Voltar", "/")}</div>`);
    redirecionar(c.res, "/");
  });

  // ------------------------------------------------------------------------------------------- vindo do Hub

  const doHub = (c: Ctx) => c.req.headers.authorization === `Bearer ${cfg.segredoDoHub}`;

  // O aviso é só um toque: diz "olhe esta pessoa". O conteúdo vem da consulta ao Hub, com a chave do sistema.
  // 200 só quando o que havia para gravar foi gravado. 503 (Hub mudo) e 500 (gravação falhou) fazem a fila
  // do Hub tentar de novo; 409 (conta com outra pessoa) faz tentar poucas vezes e desistir. Nos três, o aviso
  // aparece ao time como não entregue.
  app.post("/api/hub/aviso", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const f = await c.json();
    if (!ehUuid(f.hub_sub)) return json(c.res, 400, { erro: "pessoa inválida" });
    const r = await sincronizar(f.hub_sub, "aviso");
    json(c.res, !r.hubRespondeu ? 503 : r.conflito ? 409 : r.erro ? 500 : 200, r);
  });

  // A senha da pessoa, embaralhada, com o número dela. Quem decide o que fazer é o banco: guardar (antes da virada),
  // pôr na conta (depois dela) ou recusar. 200 com a situação é resposta; outro status faz o Hub tentar de novo.
  // Nem a resposta nem o registro repetem o que chegou.
  app.post("/api/hub/senha", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const f = await c.json();
    if (!ehUuid(f.hub_sub) || !ehEmbaralhado(f.senha) || !Number.isSafeInteger(f.versao) || (f.versao as number) <= 0) return json(c.res, 400, { erro: "pedido inválido" });
    const receber = () => banco.rpc<string>("receber_senha_do_hub", { p_sub: f.hub_sub, p_hash: f.senha, p_versao: f.versao });
    let r = await receber();
    if (r.ok && (r.corpo === "sem_conta" || r.corpo === "outra_pessoa")) {
      // O aviso da ligação pode ainda não ter chegado: busca no Hub de quem é a conta e tenta mais uma vez.
      const s = await sincronizar(f.hub_sub, "aviso");
      if (!s.hubRespondeu) return json(c.res, 503, { erro: "o Hub não respondeu" });
      r = await receber();
    }
    if (!r.ok || typeof r.corpo !== "string") return json(c.res, 500, { erro: `senha não gravada (${r.status})` });
    json(c.res, 200, { situacao: r.corpo });
  });

  // A pessoa está criando a senha no Hub: é a mesma que ela usa aqui no login de sempre? Em duas idas, sem nada de aberto:
  // primeiro sai só o tempero (o começo do embaralhado); depois chega a nova embaralhada com ele, e sai sim ou não. O
  // embaralhado daqui não sai deste servidor. Quem tem o segredo do Hub já pode pôr senhas aqui, então a resposta não lhe
  // dá poder novo. Depois da virada não há o que comparar.
  app.post("/api/hub/senha/antes", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const f = await c.json();
    if (!ehUuid(f.hub_sub)) return json(c.res, 400, { erro: "pessoa inválida" });
    const r = await banco.rpc<string | null>("senha_de_sempre", { p_sub: f.hub_sub });
    if (!r.ok) return json(c.res, 500, { erro: "não consegui conferir" });
    if (!ehEmbaralhado(r.corpo)) return json(c.res, 200, {});
    json(c.res, 200, f.prova === undefined ? { tempero: temperoDe(r.corpo) } : { igual: f.prova === r.corpo });
  });

  app.post("/api/hub/existe", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    const f = await c.json();
    // `exceto`: a conta que o time quer confirmar para a pessoa. A pergunta passa a ser "OUTRA conta tem
    // esse endereço?", que é a conta em que o Auth ligaria a pessoa em vez da confirmada.
    const exceto = f.exceto === undefined || f.exceto === null || f.exceto === "" ? null : f.exceto;
    if (exceto !== null && !ehUuid(exceto)) return json(c.res, 400, { erro: "conta inválida" });
    const r = await banco.rpc<boolean>("existe_conta", { p_nick: String(f.nick ?? ""), p_email: String(f.email ?? ""), p_exceto: exceto });
    if (!r.ok || typeof r.corpo !== "boolean") return json(c.res, 500, { erro: "não consegui checar" });
    json(c.res, 200, { existe: r.corpo });
  });

  // Para a equipe do Hub ver em que pé está cada jogador: a situação das contas que ele PERGUNTA, e só ela. Sem nick, sem
  // e-mail, e sem dizer que contas existem: a que não é daqui volta como a de quem ainda não foi liberado. Só leitura.
  app.post("/api/hub/situacoes", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const { contas } = await c.json();
    if (!Array.isArray(contas) || contas.length > 200 || !contas.every(ehUuid)) return json(c.res, 400, { erro: "contas inválidas" });
    const situacoes: Record<string, string> = {};
    // De dez em dez. Quem diz a situação é a mesma função do banco que decide a entrada.
    for (let i = 0; i < contas.length; i += 10) {
      await Promise.all((contas as string[]).slice(i, i + 10).map(async (conta) => void (situacoes[conta] = await situacaoDe(conta))));
    }
    json(c.res, 200, { situacoes });
  });

  // A equipe do Hub vai ligar uma pessoa a uma conta daqui e só sabe o nick. Só o nick INTEIRO acha, sem diferenciar
  // maiúsculas, como no login; parecido não acha nada. Devolve o número da conta e o nick como está escrito aqui, para uma
  // pessoa conferir. Nada é ligado por esta rota.
  app.post("/api/hub/conta", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const nick = String((await c.json()).nick ?? "");
    if (!nickValido(nick)) return json(c.res, 400, { erro: "nick inválido" });
    const r = await banco.ler<{ id: string; nick: string }>("perfis", `select=id,nick&nick=ilike.${encodeURIComponent(escaparIlike(nick))}`);
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 500, { erro: "não consegui procurar" });
    const achada = r.corpo.find((l) => l.nick.toLowerCase() === nick.toLowerCase());
    json(c.res, 200, achada ? { conta: achada.id, nick: achada.nick } : {});
  });

  // O nick de UMA conta que o Hub já tem ligada, para a equipe dele perceber uma ligação errada. Só leitura, e só o nick.
  app.post("/api/hub/nick", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const { conta } = await c.json();
    if (!ehUuid(conta)) return json(c.res, 400, { erro: "conta inválida" });
    const r = await banco.ler<{ nick: string }>("perfis", `select=nick&id=eq.${conta}`);
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 500, { erro: "não consegui procurar" });
    json(c.res, 200, r.corpo[0] ? { nick: r.corpo[0].nick } : {});
  });

  // As pools daqui, para um dono do Hub dizer qual é a equivalente de cada uma dele. Só o identificador e o nome.
  app.post("/api/hub/pools", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const r = await banco.ler<{ id: string; nome: string }>("pools_daqui", "select=id,nome&order=nome,id");
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 500, { erro: "não consegui ler as pools" });
    json(c.res, 200, { pools: r.corpo.map((p) => ({ ref: p.id, nome: p.nome })) });
  });

  // O nick e a pool das contas que o Hub PERGUNTA, e quem manda neles. Uma conta que não é daqui não aparece na resposta.
  // `nick_novo`: o Hub vai trocar o nick e quer saber antes se ele serve (`aceita`). Nada é gravado por esta rota.
  app.post("/api/hub/cadastro", async (c) => {
    if (!doHub(c)) return json(c.res, 401, { erro: "não autorizado" });
    if (hubCortado) return json(c.res, 503, { erro: "caminho cortado (teste)" });
    const { contas, nick_novo: novo } = await c.json();
    if (!Array.isArray(contas) || contas.length > 200 || !contas.every(ehUuid)) return json(c.res, 400, { erro: "contas inválidas" });
    if (novo !== undefined && (typeof novo !== "string" || !nickValido(novo))) return json(c.res, 400, { erro: "nick inválido" });
    const saida: Record<string, unknown> = {};
    const uma = async (conta: string) => {
      const [d, p, a] = await Promise.all([
        banco.rpc<Record<string, unknown>>("cadastro_da_conta", { p_user: conta }),
        banco.ler<{ nick: string; pool_id: string | null }>("perfis", `select=nick,pool_id&id=eq.${conta}`),
        novo === undefined ? null : banco.rpc<string>("nick_serve_aqui", { p_user: conta, p_nick: novo }),
      ]);
      if (!d.ok || !p.ok || a?.ok === false) throw new Error(`não consegui ler o cadastro (${d.status}, ${p.status}, ${a?.status ?? "-"})`);
      if (p.corpo[0]) saida[conta] = { ...d.corpo, nick: p.corpo[0].nick, pool: p.corpo[0].pool_id, ...(a ? { aceita: a.corpo } : {}) };
    };
    for (let i = 0; i < contas.length; i += 10) await Promise.all((contas as string[]).slice(i, i + 10).map(uma));
    json(c.res, 200, { contas: saida });
  });

  // -------------------------------------------------------------------------- o time, no próprio sistema
  // Cada pessoa do time entra com o login de sempre dela, neste sistema, e com o código do celular. As duas coisas moram no
  // Auth daqui, e quem diz que ela é do time é o banco daqui, pelo token da sessão: nada depende do Hub, e é com ele fora
  // do ar que estas rotas mais importam.

  /** Quem é, ou null com a resposta já dada. O número vem do mesmo token que o banco acabou de aceitar. */
  async function doTime(c: Ctx): Promise<string | null> {
    const acesso = c.sessao.tokens?.access_token;
    if (acesso) {
      const r = await firme(new Dados(cfg.api, cfg.anon, acesso).rpc<boolean>("eh_do_time", {}));
      if (r.ok && r.corpo === true) return donoDoToken(acesso) ?? "";
    }
    json(c.res, 401, { erro: "só o time deste sistema, com o login de sempre e o código do celular (/conta/duas-etapas)" });
    return null;
  }

  type Saida = [status: number, corpo: Record<string, unknown>];
  interface Ato {
    /** O que fica na auditoria. */
    oQue: string;
    /** O pedido fala de uma conta (user_id). O que não é identificador não chega ao banco. */
    conta?: boolean;
    /** O que mais anotar. NUNCA a senha: só se veio uma. */
    detalhe?: (f: Record<string, unknown>) => Record<string, unknown>;
    fazer: (f: Record<string, unknown>, conta: string, quem: string) => Promise<Saida>;
  }
  /**
   * Tudo o que o time muda passa por aqui. A anotação (quem, o quê, com quem, quando) é gravada ANTES do ato: sem ela, ele
   * não acontece. O resultado entra depois. A anotação mora no mesmo banco do ato, então exigi-la não cria outro jeito de
   * ficar parado: se o banco não a grava, também não gravaria o ato.
   */
  function rotaDoTime(rota: string, ato: Ato): void {
    app.post(rota, async (c) => {
      const quem = await doTime(c);
      if (quem === null) return;
      const f = await c.json();
      if (ato.conta && !ehUuid(f.user_id)) return json(c.res, 400, { erro: "conta inválida" });
      const conta = ato.conta ? (f.user_id as string) : "";
      const [status, corpo] = await anotado(quem, ato.oQue, conta || null, ato.detalhe?.(f) ?? {}, () => ato.fazer(f, conta, quem));
      json(c.res, status, corpo);
    });
  }
  async function anotado(quem: string, oQue: string, alvo: string | null, detalhe: Record<string, unknown>, fazer: () => Promise<Saida>): Promise<Saida> {
    const a = await banco.rpc<number>("anotar_do_time", { p_quem: quem, p_o_que: oQue, p_alvo: alvo, p_detalhe: detalhe });
    if (!a.ok) return [500, { erro: "não consegui registrar quem está pedindo; nada foi feito" }];
    let saida: Saida = [500, { erro: "falha interna" }];
    try {
      saida = await fazer();
    } finally {
      const { resultado, erro } = saida[1];
      await banco.rpc("concluir_anotacao", { p_id: a.corpo, p_resultado: `${saida[0]}${typeof resultado === "string" ? ` ${resultado}` : typeof erro === "string" ? ` ${erro}` : ""}` }).catch(() => null);
    }
    return saida;
  }
  const veioSenha = (f: Record<string, unknown>) => ({ veio_senha: f.senha !== undefined });

  // Retira no próprio sistema. Vale também para conta que ainda não tinha estado (bloqueia antes de entrar).
  rotaDoTime("/local/retirar", {
    oQue: "retirar",
    conta: true,
    async fazer(_f, conta) {
      const r = await banco.rpc<boolean>("retirar_local", { p_user: conta });
      return r.ok && r.corpo === true ? [200, { retirado: true }] : [500, { retirado: false, erro: `retirada não gravada (${r.status})` }];
    },
  });

  // Libera uma retirada local: a linha volta a seguir o Hub (e só fica ativa se o Hub disser que está).
  rotaDoTime("/local/liberar", {
    oQue: "devolver",
    conta: true,
    async fazer(_f, conta) {
      const r = await banco.rpc<{ liberado: boolean; hub_sub?: string | null; falta?: string }>("liberar_retirada_local", { p_user: conta });
      if (!r.ok) return [500, { liberado: false, erro: `liberação não gravada (${r.status})` }];
      if (r.corpo.falta === "senha") return [409, { liberado: false, erro: "a senha desta conta não é de quem a usa (ela nasceu pelo Hub, mudou de pessoa ou o Hub já a trocou): defina uma senha para ela voltar, em /local/senha" }];
      if (!r.corpo.liberado) return [404, { liberado: false }];
      const s = r.corpo.hub_sub ? await sincronizar(r.corpo.hub_sub, "consulta") : { hubRespondeu: true, resultado: "sem estado anterior" };
      return [200, { liberado: true, ...s }];
    },
  });

  /** A senha que o time digitou, embaralhada; ou por que ela não serve. Sem senha no pedido, os dois vêm vazios. */
  async function senhaDoPedido(f: Record<string, unknown>, conta: string): Promise<{ hash?: string; problema?: string }> {
    if (f.senha === undefined) return {};
    const dela = await banco.ler<{ nick: string }>("perfis", `select=nick&id=eq.${conta}`);
    const problema = typeof f.senha === "string" ? problemaDaSenha(f.senha, dela.ok ? dela.corpo[0]?.nick : "") : "A senha não serve.";
    return problema ? { problema } : { hash: await embaralhar(f.senha as string) };
  }

  // Define a senha do login de sempre de uma conta. É o que devolve a que saiu do grupo sem ter uma. Diz se ela voltou.
  rotaDoTime("/local/senha", {
    oQue: "senha",
    conta: true,
    detalhe: veioSenha,
    async fazer(f, conta) {
      const { hash, problema } = await senhaDoPedido(f, conta);
      if (!hash) return [400, { erro: problema ?? "informe a senha" }];
      const r = await banco.rpc<string>("definir_senha", { p_user: conta, p_hash: hash });
      const fim = r.ok ? FIM_DA_SENHA[r.corpo] : undefined;
      return fim ? [fim.status, { resultado: r.corpo, aviso: fim.aviso }] : [500, { erro: `não gravado (${r.status})` }];
    },
  });

  // Tira a entrada social própria do sistema, que impede a conta de ser liberada. `senha`: uma nova, para a conta que
  // ficaria sem outra forma de entrar.
  rotaDoTime("/local/social/tirar", {
    oQue: "tirar_entrada_social",
    conta: true,
    detalhe: veioSenha,
    async fazer(f, conta) {
      const { hash, problema } = await senhaDoPedido(f, conta);
      if (problema) return [400, { erro: problema }];
      const r = await banco.rpc<{ resultado: string; tiradas?: string[] }>("tirar_entrada_social", { p_user: conta, p_hash: hash ?? null });
      const fim = r.ok ? FIM_DA_SOCIAL[r.corpo.resultado] : undefined;
      return fim ? [fim.status, { ...r.corpo, aviso: fim.aviso }] : [500, { erro: `não gravado (${r.status})` }];
    },
  });

  // Abre o Hub para uma conta. O login de sempre dela não muda; a virada é a própria pessoa que faz, ao entrar.
  rotaDoTime("/local/grupo/liberar", {
    oQue: "liberar_para_o_hub",
    conta: true,
    async fazer(_f, conta) {
      const r = await banco.rpc<string>("liberar_para_o_hub", { p_user: conta });
      if (!r.ok) return [500, { erro: `não gravado (${r.status})` }];
      return [r.corpo === "liberado" ? 200 : 409, { resultado: r.corpo, ...(MOTIVO_DA_RECUSA[r.corpo] ? { motivo: MOTIVO_DA_RECUSA[r.corpo] } : {}) }];
    },
  });

  // Quem está no grupo e o que impede alguém de virar. "entrada_social": ligada depois da liberação.
  app.get("/local/grupo", async (c) => {
    if ((await doTime(c)) === null) return;
    const pessoas = await noGrupo();
    json(c.res, pessoas ? 200 : 500, pessoas ? { pessoas } : { erro: "não consegui ler quem está no grupo" });
  });

  /**
   * Tira uma pessoa do grupo. Pergunta ao Hub AGORA: é o que pega a retirada cujo aviso ainda não chegou. Hub mudo,
   * ou pessoa que ele não liga mais a esta conta, nunca vira "pode voltar": a conta fica bloqueada até o time conferir.
   */
  async function tirarDoGrupo(userId: string, sub: string | null): Promise<{ user_id: string; resultado?: string; erro?: string }> {
    const e = sub ? await estadoNoHub(sub) : null;
    const respondeu = !e ? "sem_resposta" : !e.ativo ? "retirada" : e.conta_ref === userId ? "ativa" : "sem_resposta";
    // Uma troca de senha que ainda não chegou aqui: a de agora está vencida, e não pode virar o login de sempre dela.
    if (e && respondeu === "ativa" && typeof e.senha_versao === "number") {
      const s = await banco.rpc<boolean>("senha_anunciada", { p_user: userId, p_sub: sub, p_versao: e.senha_versao });
      if (!s.ok) return { user_id: userId, erro: `não consegui conferir a senha (${s.status})` };
    }
    const r = await banco.rpc<string>("tirar_do_grupo", { p_user: userId, p_hub: respondeu });
    // Quem manda no nick e na pool dela volta a ser este sistema, e o Hub precisa saber. Mudo: o vigia conta depois.
    if (r.ok && sub) await dizerSaida(sub);
    return r.ok && typeof r.corpo === "string" ? { user_id: userId, resultado: r.corpo } : { user_id: userId, erro: `não gravado (${r.status})` };
  }
  async function noGrupo(): Promise<{ user_id: string; hub_sub: string | null }[] | null> {
    const r = await banco.rpc<{ user_id: string; hub_sub: string | null }[]>("pessoas_no_grupo", {});
    return r.ok && Array.isArray(r.corpo) ? r.corpo : null;
  }

  rotaDoTime("/local/grupo/tirar", {
    oQue: "tirar_do_grupo",
    conta: true,
    async fazer(_f, conta) {
      const grupo = await noGrupo();
      if (!grupo) return [500, { erro: "não consegui ler quem está no grupo; nada mudou" }];
      const p = grupo.find((l) => l.user_id === conta.toLowerCase());
      if (!p) return [404, { resultado: "nao_estava" }];
      const r = await tirarDoGrupo(p.user_id, p.hub_sub);
      return [r.erro ? 500 : 200, { ...r }];
    },
  });

  // Passo 3 do desligamento (desinstalar/sistema.sql). Quem falhar fica no grupo e aparece no resultado: repetir. A
  // auditoria ganha uma linha do pedido e uma por pessoa.
  rotaDoTime("/local/grupo/tirar-todos", {
    oQue: "tirar_todos_do_grupo",
    async fazer(_f, _conta, quem) {
      const grupo = await noGrupo();
      if (!grupo) return [500, { erro: "não consegui ler quem está no grupo; nada mudou" }];
      const pessoas: Record<string, unknown>[] = [];
      for (const p of grupo) {
        const [, r] = await anotado(quem, "tirar_do_grupo", ehUuid(p.user_id) ? p.user_id : null, { todos: true }, async () => {
          const x = await tirarDoGrupo(p.user_id, p.hub_sub);
          return [x.erro ? 500 : 200, { ...x }];
        });
        pessoas.push({ user_id: p.user_id, ...r });
      }
      const falta = await banco.rpc<string[]>("conferir_desligamento", {});
      return [pessoas.some((p) => p.erro) || !falta.ok ? 500 : 200, { pessoas, falta: falta.ok ? falta.corpo : null }];
    },
  });

  rotaDoTime("/local/reserva", {
    oQue: "reserva",
    detalhe: (f) => ({ ligado: f.ligado === true, ...(typeof f.horas === "number" ? { horas: f.horas } : {}) }),
    async fazer(f) {
      if (f.horas !== undefined && !(typeof f.horas === "number" && f.horas > 0 && f.horas <= RESERVA_HORAS)) return [400, { erro: `de 0 a ${RESERVA_HORAS} horas` }];
      const ok = await definirReserva(f.ligado === true, "manual", (f.horas as number | undefined) ?? RESERVA_HORAS);
      return [ok ? 200 : 500, { ligado: ok && f.ligado === true }];
    },
  });

  // Quem é do time, e o aparelho que cada um tem ligado agora, com a hora: é o que se confere com a pessoa ANTES de
  // autorizar. Quem ENTRA na lista é escolhido no painel do banco, e não aqui.
  app.get("/local/time", async (c) => {
    if ((await doTime(c)) === null) return;
    const r = await banco.rpc<Record<string, unknown>[]>("quem_e_do_time", {});
    const certo = r.ok && Array.isArray(r.corpo);
    json(c.res, certo ? 200 : 500, certo ? { time: r.corpo, confira: "antes de autorizar, confirme com a pessoa, por outro meio, que foi ela quem ligou o aparelho nessa hora" } : { erro: "não consegui ler o time" });
  });
  rotaDoTime("/local/time/autorizar", {
    oQue: "autorizar_aparelho",
    conta: true,
    detalhe: (f) => ({ fator_id: ehUuid(f.fator_id) ? f.fator_id : null }),
    async fazer(f, conta, quem) {
      const r = await banco.rpc<string>("autorizar_aparelho", { p_quem: quem, p_user: conta, p_fator: ehUuid(f.fator_id) ? f.fator_id : null });
      const fim = r.ok ? FIM_DO_APARELHO[r.corpo] : undefined;
      return fim ? [fim.status, { resultado: r.corpo, aviso: fim.aviso }] : [500, { erro: `não gravado (${r.status})` }];
    },
  });
  // Um colega perdeu o celular. O aparelho para de valer na hora; ele entra com a senha, liga o novo e pede para um colega
  // autorizar. Só com a senha dele, ninguém volta ao time sozinho.
  rotaDoTime("/local/time/celular", {
    oQue: "tirar_aparelho",
    conta: true,
    async fazer(_f, conta, quem) {
      const r = await banco.rpc<string[] | null>("tirar_aparelho", { p_quem: quem, p_user: conta });
      if (!r.ok) return [500, { erro: `não gravado (${r.status})` }];
      if (!Array.isArray(r.corpo)) return [409, { erro: "a conta não é do time, ou é a sua: a sua, quem tira é um colega ou o painel do banco" }];
      let sobrou = 0;
      for (const id of r.corpo) if (ehUuid(id) && !(await admin.apagarFator(conta, id)).ok) sobrou++;
      return sobrou > 0 ? [500, { tirado: false, erro: "o aparelho já não vale, mas não saiu da conta; repita" }] : [200, { tirado: true, proximo: "a pessoa entra com a senha, liga o celular novo em /conta/duas-etapas, e um colega o autoriza" }];
    },
  });

  // O que o time fez aqui: quem, o quê, com quem e quando.
  app.get("/local/auditoria", async (c) => {
    if ((await doTime(c)) === null) return;
    const r = await banco.rpc<{ em: string; quem: string; o_que: string; alvo: string | null; detalhe: Record<string, unknown>; resultado: string | null }[]>("ler_auditoria", {});
    if (!r.ok || !Array.isArray(r.corpo)) return json(c.res, 500, { erro: "não consegui ler a auditoria" });
    json(c.res, 200, { linhas: r.corpo.map((l) => ({ ...l, resultado: l.resultado ?? "não se sabe se terminou" })) });
  });

  // ------------------------------------------------------------------------- a segunda etapa do time deste sistema
  // Qualquer conta pode ligar. Ela só dá poder a quem está na lista do time, e só o aparelho que foi conferido.

  const pedirCodigo = (rotulo: string, erro?: string) => formulario("/conta/duas-etapas/confirmar", [campoDoCodigo(rotulo, erro), botao("Confirmar")]);

  app.get("/conta/duas-etapas", async (c) => {
    const acesso = c.sessao.tokens?.access_token;
    const u = acesso ? await firme(auth.usuario(acesso)) : null;
    if (!acesso || !u?.ok) return recusa(c, 401, "Entre primeiro", "Entre no sistema com o seu login de sempre.");
    const ligada = (u.corpo.factors ?? []).some((x) => x.status === "verified");
    const time = (await firme(new Dados(cfg.api, cfg.anon, acesso).rpc<boolean>("eh_do_time", {}))).corpo === true;
    tela(c, 200, "Segunda etapa do time", h`<p id="papel">nesta sessão: ${time ? "time" : "sem poder de time"}</p>${ligada ? pedirCodigo("Código do celular") : formulario("/conta/duas-etapas/ligar", botao("Ligar no meu celular"))}`);
  });

  app.post("/conta/duas-etapas/ligar", async (c) => {
    const acesso = c.sessao.tokens?.access_token;
    if (!acesso) return recusa(c, 401, "Entre primeiro", "Entre no sistema com o seu login de sempre.");
    const r = await firme(auth.ligarFator(acesso, `aparelho-${segredoAleatorio(4)}`));
    if (!r.ok || !ehUuid(r.corpo?.id) || !r.corpo.totp?.secret) return recusa(c, 400, "Não ligou", "Não consegui ligar a segunda etapa. Se você já tem uma e perdeu o celular, fale com um colega do time.");
    c.sessao.fatorNovo = r.corpo.id;
    tela(c, 200, "Ligar a segunda etapa", h`${guia("Ponha esta chave no aplicativo de códigos do celular:")}<p class="segredo" id="chave">${r.corpo.totp.secret}</p>${pedirCodigo("Código que apareceu")}`);
  });

  app.post("/conta/duas-etapas/confirmar", async (c) => {
    const acesso = c.sessao.tokens?.access_token;
    if (!acesso) return redirecionar(c.res, "/conta/duas-etapas"); // pode ser o segundo toque de quem já acertou: a página diz
    const fator = c.sessao.fatorNovo ?? (await firme(auth.usuario(acesso))).corpo.factors?.find((x) => x.status === "verified")?.id;
    if (!fator) return recusa(c, 400, "Não confirmou", "Ligue a segunda etapa primeiro.");
    const codigo = semEspacos((await c.corpo()).codigo);
    const inteiro = /^\d{6}$/.test(codigo);
    if (inteiro && !(await freio(c.req, "codigo"))) return tela(c, 429, "Não confirmou", pedirCodigo("Código do celular", MUITAS)); // não conta como erro dela
    // Cinco erros, e a sessão acaba aqui e no Auth: chutar o código exige acertar a senha de novo a cada cinco. A tentativa
    // conta antes de ser conferida, em todas as cópias.
    const vez = await c.tentar();
    // Outro toque no botão já entrou, ou já saiu. Não encerra nada nem mexe no cookie: ele pode ser o da entrada nova.
    const mudou = () => recusa(c, 401, "Não confirmou", "Sua entrada mudou. Entre de novo.");
    if (vez === null) return mudou();
    // Além do limite nada é conferido. Quem encerra é a quinta recusa: esta pode ser o segundo toque de quem está acertando.
    if (vez > 5) return recusa(c, 401, "Não confirmou", "Erros demais. Entre de novo.");
    let r: Awaited<ReturnType<Auth["conferirFator"]>> | null = null;
    try {
      const d = inteiro ? await firme(auth.desafiarFator(acesso, fator)) : null;
      r = d?.ok && d.corpo.id ? await firme(auth.conferirFator(acesso, fator, d.corpo.id, codigo)) : null;
    } catch (e) {
      if (!(e instanceof NaoRespondeu)) throw e;
      await c.devolver(); // ninguém conferiu: não conta como erro dela
      return tela(c, 503, "Não confirmou", pedirCodigo("Código do celular", `${TENTE_JA} ${ESPERE}`));
    }
    if (!r?.ok || !r.corpo.access_token) {
      if (!(await c.continua())) return mudou();
      if (vez < 5) return tela(c, 400, "Não confirmou", pedirCodigo("Código do celular", "O código não confere."));
      c.trocarSessao();
      await semLancar(auth.sairDaqui(acesso));
      return recusa(c, 401, "Não confirmou", "Erros demais. Entre de novo.");
    }
    c.trocarSessao({ tokens: { access_token: r.corpo.access_token, refresh_token: r.corpo.refresh_token } });
    redirecionar(c.res, "/conta/duas-etapas");
  });

  // ------------------------------------------------------------------------------------- a reserva e o vigia

  async function definirReserva(ligado: boolean, motivo: string, horas = RESERVA_HORAS): Promise<boolean> {
    const agora = new Date();
    const r = await banco.mudar("hub_reserva", "id=eq.true", {
      ligado,
      motivo,
      desde: ligado ? agora.toISOString() : null,
      expira_em: ligado ? new Date(agora.getTime() + horas * 3600_000).toISOString() : null,
    });
    return r.ok && Array.isArray(r.corpo) && r.corpo.length === 1;
  }

  // Este servidor só existe na prova. No ar, quem acorda o vigia é a tarefa agendada do banco, na função do Supabase
  // (supabase/functions/vigia) ou nesta rota. O relógio daqui faz o papel dela.
  app.post("/vigia", async (c) => {
    const r = await atender(c.req.headers.authorization, cfg.segredoDoVigia, () => vigiar());
    json(c.res, r.status, r.corpo);
  });
  let relogioParado = false;
  const relogio = cfg.semProcesso ? undefined : setInterval(() => void (relogioParado || vigiar().catch((e: unknown) => console.error(`[sistema ${cfg.sistema}] o vigia não terminou a volta: ${e instanceof Error ? e.message : String(e)}`))), (cfg.vigiaS ?? 30) * 1000);

  // ------------------------------------------------------------------------------------------------ teste

  if (cfg.modoTeste) {
    // Só os atalhos do teste, que não existem fora dele, ainda usam a chave no cabeçalho.
    const doTeste = (c: Ctx) => c.req.headers["x-chave-local"] === cfg.chaveSistema;
    // Corta o caminho entre este sistema e o Hub, nos dois sentidos (teste 6f).
    app.post("/__teste/caminho", async (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      hubCortado = (await c.json()).cortado === true;
      json(c.res, 200, { cortado: hubCortado });
    });
    // Entrega ao teste o token da sessão aberta neste navegador, para as leituras diretas na API (teste 5).
    app.get("/__teste/token", (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      json(c.res, c.sessao.tokens ? 200 : 404, { access_token: c.sessao.tokens?.access_token ?? null, refresh_token: c.sessao.tokens?.refresh_token ?? null });
    });
    // Ligações que o passo 9 desfez: prova de que a ligação errada chegou a existir e foi removida.
    app.get("/__teste/desfeitas", (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      json(c.res, 200, { desfeitas });
    });
    // Dispara uma volta do vigia sem esperar o relógio (teste das páginas).
    app.post("/__teste/vigiar", async (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      json(c.res, 200, await vigiar());
    });
    // Para ou religa o relógio deste servidor: sobra só a tarefa agendada do banco, se houver.
    app.post("/__teste/relogios", async (c) => {
      if (!doTeste(c)) return json(c.res, 401, { erro: "não autorizado" });
      relogioParado = (await c.json()).parados === true;
      json(c.res, 200, { parados: relogioParado });
    });
  }

  return { ...app, parar: () => clearInterval(relogio) };
}
