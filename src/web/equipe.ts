// As telas da equipe: a lista, o cadastro, a página de cada jogador, liberar, retirar e a senha provisória.
//
// A tela nunca é a trava. Cada página e cada envio conferem de novo, no banco, se ESTA sessão manda na equipe agora
// (papel_em_vigor: papel, código do celular e aparelho que um dono conferiu). Quem perdeu o papel no meio é recusado no
// pedido seguinte. Os atos são os mesmos das rotas JSON (/equipe/..., em hub.ts): aqui só se pergunta, se mostra e se
// põe em palavras o que eles responderam.
//
// Tudo é formulário comum, sem JavaScript. O que pode falhar no meio diz o que ficou feito e o que falta.
import { randomBytes } from "node:crypto";
import type { Sistema } from "../config.ts";
import { ehUuid, nickValido } from "../lib/regras.ts";
import { sortearSenha } from "../lib/sorteio.ts";
import type { Dados } from "../lib/supabase.ts";
import { paraRegistro } from "../lib/limpeza.ts";
import type { Pessoa, Saida, SistemaDoCadastro } from "./hub.ts";
import { marca } from "./marca.ts";
import { redirecionar, type App, type Ctx } from "./mini.ts";
import { ajuda, alerta, botao, campo, copiar, curto, depois, efeitos, escondido, formulario, guia, h, link, lista, opcao, placa, quandoFoi, recado, responder, secao, segredo, solto, type Html } from "./pagina.ts";

/** Quem está pedindo, com o papel que vale nesta sessão. */
export type Quem = Pessoa & { papel: string };
type Ato = (quem: Pessoa, f: Record<string, unknown>, c: Ctx) => Promise<Saida>;
export interface PecasDoHub {
  app: App;
  /** Com a chave do servidor: só depois de a sessão ter passado por soEquipe. */
  banco: Dados;
  /** Com o token da própria pessoa: quem decide é o banco. */
  comoAPessoa: (c: Ctx) => Dados;
  /** O endereço do Hub, para as telas que mandam a pessoa a ele. */
  web: () => string;
  pessoaDaSessao: (c: Ctx) => Promise<Pessoa | null>;
  papelEmVigor: (c: Ctx) => Promise<string>;
  cadastro: () => Promise<SistemaDoCadastro[]>;
  etapaPara: (next: string) => string;
  trocarAntesDe: (destino: string) => string;
  aviso: (c: Ctx, status: number, titulo: string, texto: string | Html | (string | Html)[], acao: Html, topo?: { texto: string; para: string } | null) => void;
  perguntar: (s: Sistema, caminho: string, corpo: unknown) => Promise<Record<string, unknown> | null>;
  cadastrarPessoa: Ato;
  ligarConta: Ato;
  apagarLigacao: Ato;
  darAcesso: Ato;
  retirarAcesso: Ato;
  exigirTroca: Ato;
  mudarPapel: Ato;
  tirarCodigo: Ato;
  /** Leva aos sistemas o que acabou de mudar, sem segurar a pessoa por isso. */
  avisarSistemas: (c: Ctx) => void;
  /** A recusa do banco em palavras, com o nome do caso. */
  doBanco: (r: { ok: boolean; status: number; corpo: unknown }, certo: Record<string, unknown>) => Saida;
}
/** O que as telas do dono (donos.ts) usam daqui. */
export type PecasDaEquipe = ReturnType<typeof rotasDaEquipe>;

interface Ligacao {
  pessoa_id: string;
  sistema_id: string;
  conta_ref: string | null;
  estado: string;
  confirmado_em: string;
}
/** Uma senha sorteada, para um ato só: um cadastro, ou a provisória de UMA pessoa. Depois do ato, fica só a página do resultado. */
interface Sorteio {
  para: string;
  senha: string;
  resultado?: string;
}
/** O sorteio que o formulário trouxe. `usado`: o ato já foi feito, ou outro toque no botão o está fazendo. */
interface Sorteado {
  id: string;
  senha: string;
  usado: boolean;
}
/** O que a página do resultado mostra UMA vez. */
interface Entrega {
  titulo: string;
  nick: string;
  pessoaId: string;
  senha: string;
  /** O que falta fazer, já em palavras. */
  recados: [titulo: string, texto: string][];
}
/** O que a fila de avisos conta sobre uma pessoa num sistema. Ela é escrita pelo próprio banco, a cada mudança. */
interface NaFila {
  /** O último acesso tirado, se houve. */
  retiradoEm: string | null;
  /** O aviso que ainda não chegou ao sistema, e quantas vezes já se tentou. Null: tudo o que havia a dizer foi dito. */
  porEntregar: { tentativas: number } | null;
}
/** Em que pé a pessoa está num sistema, já em palavras. */
interface NoSistema {
  sistema: SistemaDoCadastro;
  temAcesso: boolean;
  /** Conta confirmada, ou mandada criar e ainda não recusada. */
  temConta: boolean;
  /** O número da conta confirmada, e a situação dela como o sistema a disse. Nulos: não há, ou ele não respondeu. */
  conta: string | null;
  la: string | null;
  chave: "sem" | "retirado" | "falta_liberar" | "sem_conta" | "criando" | "nao_criou" | "retirado_la" | "virou" | "liberado" | "de_sempre" | "mudo";
  situacao: string;
  /** O que a equipe precisa fazer, na lista e na página dela. */
  falta: string | null;
  faltaNaPagina: string | null;
}

/** Umas tentativas falham em segundos, na subida de um sistema. Com cinco já se passou mais de um minuto. */
const TENTATIVAS_QUE_PREOCUPAM = 5;
/** Meia hora: depois disso a senha sorteada, usada ou não, já não vale nem aparece. */
const VIDA_DO_SORTEIO_S = 30 * 60;
/** Quanto o segundo toque no botão espera pelo resultado do primeiro. */
const ESPERA_PELO_OUTRO_TOQUE_MS = 25_000;
const JOGADORES = { texto: "Jogadores", para: "/jogadores" };
const FORMATO_DO_NICK = "De 3 a 30 letras, números, ponto, traço ou sublinhado.";
const maiuscula = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const paginaDe = (id: string) => `/jogador?id=${id}`;

export function rotasDaEquipe(hub: PecasDoHub) {
  const { app, banco, aviso } = hub;

  // ---------------------------------------------------------------------------------------------- quem pode

  /** Quem é da equipe, NESTA sessão e AGORA. Null: já respondeu com o que falta. */
  async function soEquipe(c: Ctx): Promise<Quem | null> {
    const p = await hub.pessoaDaSessao(c);
    const papel = p?.ativo ? await hub.papelEmVigor(c) : "nenhum";
    const vindo = c.req.method === "GET" ? c.url.pathname + c.url.search : "/jogadores"; // um envio não se repete sozinho
    if (!p) redirecionar(c.res, `/login?next=${encodeURIComponent(vindo)}`);
    else if (papel !== "nenhum") return { ...p, papel };
    else if (p.papel_hub === "nenhum" || !p.ativo) aviso(c, 403, "Esta área é da equipe", "A sua conta não está na equipe agora. Se deveria estar, fale com um dono.", link("Ir para a minha conta", "/conta"));
    else if (c.req.method === "GET") redirecionar(c.res, p.trocar_senha ? hub.trocarAntesDe(vindo) : hub.etapaPara(vindo));
    else aviso(c, 403, "Confirme o código de novo", "Nada foi feito. Esta entrada não está com o código do celular confirmado.", link("Confirmar o código", hub.etapaPara(vindo)));
    return null;
  }
  const pagina = (caminho: string, fazer: (c: Ctx, quem: Quem) => Promise<unknown>) =>
    app.get(caminho, async (c) => {
      const quem = await soEquipe(c);
      if (quem) await fazer(c, quem);
    });
  const envio = (caminho: string, fazer: (c: Ctx, quem: Quem, f: Record<string, string>) => Promise<unknown>) =>
    app.post(caminho, async (c) => {
      const quem = await soEquipe(c);
      if (quem) await fazer(c, quem, await c.corpo());
    });

  /** Por que esta pessoa não mexe no acesso nem na senha daquela, ou null. Quem barra é o banco: aqui só se poupa o caminho. */
  const naoMexe = (quem: Quem, p: Pessoa) =>
    p.id === quem.id ? `Esta é a sua conta: ninguém mexe no próprio acesso. Peça a ${quem.papel === "dono" ? "outro" : "um"} dono.`
    : p.papel_hub !== "nenhum" && quem.papel !== "dono" ? "Ele é da equipe: só um dono mexe no acesso e na senha dele."
    : null;

  // --------------------------------------------------------------------------------------- o que se sabe de cada um

  /** Todas as linhas: a API de dados corta em mil por pedido sem avisar, e faltar uma diria "sem acesso" de quem tem. */
  async function lerTudo<T>(tabela: string, consulta: string): Promise<T[]> {
    const linhas: T[] = [];
    for (;;) {
      const r = await banco.ler<T>(tabela, `${consulta}&limit=1000&offset=${linhas.length}`);
      if (!r.ok || !Array.isArray(r.corpo)) throw new Error(`não consegui ler ${tabela} (${r.status})`);
      if (r.corpo.length === 0) return linhas;
      linhas.push(...r.corpo);
    }
  }
  /** A situação das contas num sistema, perguntada a ele. Null: não respondeu, e a tela diz isso no lugar. */
  async function situacoesEm(s: Sistema, contas: string[]): Promise<Map<string, string> | null> {
    const saida = new Map<string, string>();
    for (let i = 0; i < contas.length; i += 200) {
      const r = await hub.perguntar(s, "situacoes", { contas: contas.slice(i, i + 200) });
      if (!r?.situacoes || typeof r.situacoes !== "object") return null;
      for (const [conta, situacao] of Object.entries(r.situacoes)) saida.set(conta, String(situacao));
    }
    return saida;
  }

  const DA_SENHA: Record<string, (s: string) => [lista: string, pagina: string]> = {
    por_enviar: (s) => [`${s} com senha diferente: a nova ainda não chegou lá.`, `Senha diferente: a nova ainda não chegou lá. Se a antiga vazou, retire também dentro do ${s}.`],
    antiga: () => ["Peça para ele trocar a senha.", "Peça para ele trocar a senha."],
    entrada_social: (s) => [`Tire a outra entrada ligada à conta dele no ${s}.`, `Tire a outra entrada ligada à conta dele no ${s}.`],
    sem_conta: (s) => [`Confira a conta dele no ${s}.`, `Confira a conta dele no ${s}.`],
    outra_pessoa: (s) => [`Confira a conta dele no ${s}.`, `Confira a conta dele no ${s}.`],
  };
  /** Junta o que o Hub sabe (acesso, ligação, senha) com o que o sistema respondeu. */
  function noSistema(sistema: SistemaDoCadastro, temAcesso: boolean, l: Ligacao | undefined, doSistema: string | null | undefined, senha: string | undefined, fila: NaFila): NoSistema {
    const s = curto(sistema.nome);
    // Criar a conta responde ao aviso: entregue, e ela ainda "a criar", é porque o sistema recusou.
    const naoCriou = l?.estado === "a_criar" && temAcesso && !fila.porEntregar;
    const temConta = l?.estado === "confirmada" || (l?.estado === "a_criar" && !naoCriou);
    const base = { sistema, temAcesso, temConta, conta: l?.estado === "confirmada" ? l.conta_ref : null, la: doSistema ?? null };
    const so = (chave: NoSistema["chave"], situacao: string, falta: string | null = null, faltaNaPagina = falta): NoSistema => ({ ...base, chave, situacao, falta, faltaNaPagina });
    if (!temAcesso) {
      // Retirado é quem TINHA acesso depois de a conta ser ligada. Quem só tem a conta está no meio de ser liberado, e mandar
      // retirá-lo do sistema seria o contrário do que falta.
      const foiRetirado = l !== undefined && fila.retiradoEm !== null && Date.parse(fila.retiradoEm) >= Date.parse(l.confirmado_em);
      if (!l || (l.estado === "recusada" && !foiRetirado)) return so("sem", "sem acesso");
      if (!foiRetirado) return so("falta_liberar", "conta ligada, falta liberar", `Falta liberar no ${s}.`);
      // Retirada aqui não vale para quem ainda usa o login de sempre de lá.
      if (doSistema === "nao_liberado" || doSistema === "liberado") return so("retirado", "retirado", `Retire também dentro do ${s}: ele ainda usa o login de sempre.`);
      return so("retirado", "retirado");
    }
    if (!l) return so("sem_conta", "acesso dado, falta a conta", `Falta dizer qual é a conta dele no ${s}.`);
    if (l.estado === "recusada") return so("sem_conta", "conta recusada", `Falta dizer qual é a conta dele no ${s}.`);
    if (naoCriou) return so("nao_criou", "a conta não foi criada", `O ${s} não criou a conta: já deve haver uma lá com o nick ou o endereço dele. Libere de novo e escolha "Já tem conta lá".`);
    if (l.estado === "a_criar") return so("criando", "a conta está sendo criada", (fila.porEntregar?.tentativas ?? 0) >= TENTATIVAS_QUE_PREOCUPAM ? `O ${s} ainda não conseguiu criar a conta dele. O ${marca.nome} continua tentando.` : null);
    const avisoDaSenha = senha ? DA_SENHA[senha]?.(s) : undefined;
    const falta = avisoDaSenha?.[0] ?? null;
    const naPagina = avisoDaSenha?.[1] ?? null;
    if (doSistema === "bloqueada") return so("retirado_la", "retirado", null, `Retirado dentro do ${s}. Para ele voltar, libere lá.`);
    if (doSistema === "virou") return so("virou", `já entra pelo ${marca.nome}`, falta, naPagina);
    if (doSistema === "liberado") return so("liberado", "liberado, falta entrar", falta, naPagina);
    if (doSistema === "nao_liberado") return so("de_sempre", "ainda no login de sempre", falta, naPagina ?? `Falta abrir a entrada lá: quem cuida do ${s} faz isso dentro dele.`);
    return so("mudo", "não consegui ler agora", falta, naPagina);
  }

  interface Jogador {
    pessoa: Pessoa;
    em: NoSistema[];
    faltas: string[];
    /** Os avisos de senha não puderam ser lidos: a falta deles não quer dizer que está tudo certo. */
    semSenhas: boolean;
  }
  /** Os jogadores, com a situação de cada um em cada sistema. Com `id`, só um. */
  async function jogadores(id?: string): Promise<{ lista: Jogador[]; semSenhas: boolean }> {
    const so = (coluna: string) => (id ? `&${coluna}=eq.${id}` : "");
    const [sistemas, pessoas, ligacoes, acessos, porEntregar, retiradas, senhas] = await Promise.all([
      hub.cadastro(),
      lerTudo<Pessoa>("pessoas", `select=id,nick,papel_hub,ativo,trocar_senha${so("id")}&order=id`),
      lerTudo<Ligacao>("contas_ligadas", `select=pessoa_id,sistema_id,conta_ref,estado,confirmado_em${so("pessoa_id")}&order=pessoa_id,sistema_id`),
      lerTudo<{ pessoa_id: string; sistema_id: string }>("acessos", `select=pessoa_id,sistema_id${so("pessoa_id")}&order=pessoa_id,sistema_id`),
      lerTudo<{ pessoa_id: string; sistema_id: string; tipo: string; tentativas: number; desistiu_em: string | null }>("fila_avisos", `select=pessoa_id,sistema_id,tipo,tentativas,desistiu_em&entregue_em=is.null${so("pessoa_id")}&order=id`),
      lerTudo<{ pessoa_id: string; sistema_id: string; criado_em: string }>("fila_avisos", `select=pessoa_id,sistema_id,criado_em&tipo=eq.retirada${so("pessoa_id")}&order=id`),
      banco.rpc<{ pessoa_id: string; sistema_id: string | null; situacao: string }[]>("senhas_diferentes", {}),
    ]);
    const senhasLidas = senhas.ok && Array.isArray(senhas.corpo) ? senhas.corpo : null;
    const par = (p: string, s: string | null) => `${p} ${s ?? "*"}`;
    const ligacaoDe = new Map(ligacoes.map((l) => [par(l.pessoa_id, l.sistema_id), l]));
    const comAcesso = new Set(acessos.map((a) => par(a.pessoa_id, a.sistema_id)));
    const senhaDe = new Map((senhasLidas ?? []).map((x) => [par(x.pessoa_id, x.sistema_id), x.situacao]));
    const esperando = new Map(porEntregar.filter((a) => a.tipo !== "senha" && a.desistiu_em === null).map((a) => [par(a.pessoa_id, a.sistema_id), { tentativas: a.tentativas }]));
    const retiradoEm = new Map(retiradas.map((a) => [par(a.pessoa_id, a.sistema_id), a.criado_em])); // em ordem: fica o último
    const semSenhas = senhasLidas === null;
    const situacoes = new Map(
      await Promise.all(sistemas.map(async (s) => [s.id, await situacoesEm(s.id, ligacoes.filter((l) => l.sistema_id === s.id && ehUuid(l.conta_ref)).map((l) => l.conta_ref!))] as const)),
    );
    const ordenadas = pessoas.sort((a, b) => a.nick.localeCompare(b.nick, "pt-BR", { sensitivity: "base" }));
    const lista = ordenadas.map((pessoa): Jogador => {
      const em = sistemas.map((s) => {
        const l = ligacaoDe.get(par(pessoa.id, s.id));
        return noSistema(s, comAcesso.has(par(pessoa.id, s.id)), l, l?.conta_ref ? situacoes.get(s.id)?.get(l.conta_ref) : undefined, senhaDe.get(par(pessoa.id, s.id)), { retiradoEm: retiradoEm.get(par(pessoa.id, s.id)) ?? null, porEntregar: esperando.get(par(pessoa.id, s.id)) ?? null });
      });
      const faltas = [
        ...(!pessoa.ativo ? [`Conta desativada no ${marca.nome}.`] : []),
        ...(pessoa.trocar_senha ? ["Ainda não criou a senha dele."] : []),
        ...(senhaDe.get(par(pessoa.id, null)) === "trocada_por_fora" ? ["Peça para ele trocar a senha."] : []),
        ...em.flatMap((x) => (x.falta ? [x.falta] : [])),
      ];
      return { pessoa, em, faltas: [...new Set(faltas)], semSenhas };
    });
    if (semSenhas) console.error(`[hub] a lista da equipe saiu sem os avisos de senha (${senhas.status})`);
    return { lista, semSenhas };
  }
  const SEM_SENHAS = alerta(h`<p>Não consegui conferir as senhas agora. Os avisos de senha podem estar faltando.</p>`);
  const NAO_ACHEI = (c: Ctx) => aviso(c, 404, "Não achei esse jogador", "Ele pode ter saído. Procure de novo na lista.", link("Ver a lista", "/jogadores"), JOGADORES);
  /** O jogador do pedido, ou null com a resposta já dada. O identificador que não é número de conta não chega ao banco. */
  async function oJogador(c: Ctx, id: unknown): Promise<Jogador | null> {
    const j = ehUuid(id) ? (await jogadores(id)).lista[0] : undefined;
    if (!j) NAO_ACHEI(c);
    return j ?? null;
  }
  /** O mesmo, para as páginas e os envios que mudam algo nele: quem não pode recebe o motivo. */
  async function emQuemMexo(c: Ctx, quem: Quem, id: unknown): Promise<Jogador | null> {
    const j = await oJogador(c, id);
    const motivo = j && naoMexe(quem, j.pessoa);
    const propria = j?.pessoa.id === quem.id;
    if (motivo) aviso(c, 403, propria ? "Ninguém mexe no próprio acesso" : "Só um dono faz isso", motivo, link(propria ? "Abrir a minha página" : "Abrir a página dele", paginaDe(j.pessoa.id)), JOGADORES);
    return motivo ? null : j;
  }
  async function jogadorESistema(c: Ctx, quem: Quem, f: Record<string, unknown>): Promise<{ j: Jogador; em: NoSistema } | null> {
    const j = await emQuemMexo(c, quem, f.id);
    if (!j) return null;
    const em = j.em.find((x) => x.sistema.id === f.sistema);
    if (!em) NAO_ACHEI(c);
    return em ? { j, em } : null;
  }

  // ------------------------------------------------------------------------------------------------- 11. a lista

  pagina("/jogadores", async (c, quem) => {
    const busca = (c.url.searchParams.get("busca") ?? "").trim().slice(0, 30);
    const { lista, semSenhas } = await jogadores();
    const achados = busca ? lista.filter((j) => j.pessoa.nick.toLowerCase().includes(busca.toLowerCase())) : lista;
    const linha = (j: Jogador) => h`<li><a class="linha" href="${paginaDe(j.pessoa.id)}"><span class="linha-topo"><span class="nick">${j.pessoa.nick}</span><span class="ver">Abrir</span></span>
      <dl class="situacao">${j.em.map((x) => h`<div><dt>${curto(x.sistema.nome)}</dt><dd>${x.situacao}</dd></div>`)}</dl>${j.faltas.map((f) => h`<span class="falta">${f}</span>`)}</a></li>`;
    const grupo = (titulo: string, quais: Jogador[]) => quais.length > 0 && secao(titulo, h`<ul class="lista">${quais.map(linha)}</ul>`);
    const comFalta = achados.filter((j) => j.faltas.length > 0);
    const semFalta = achados.filter((j) => j.faltas.length === 0);
    responder(c.res, 200, {
      titulo: "Jogadores",
      topo: { texto: "Minha conta", para: "/conta" },
      corpo: h`<div class="cabeca">${solto("Jogadores", null)}<div class="secao acoes">${link("Cadastrar jogador", "/jogadores/cadastrar")}${quem.papel === "dono" && link("Equipe e donos", "/equipe-e-donos", "linha")}</div></div>
        <form class="busca" method="get" action="/jogadores" role="search"><label class="rotulo" for="busca">Procurar pelo nick</label><div class="caixa"><input id="busca" name="busca" type="search" value="${busca}" maxlength="30" autocomplete="off" autocapitalize="none" spellcheck="false" enterkeyhint="search"></div></form>
        ${semSenhas && SEM_SENHAS}${achados.length === 0 && h`<section class="secao" role="status"><p>${busca ? "Nenhum nick com esse pedaço." : "Ainda não há ninguém cadastrado."}</p></section>`}
        ${grupo("Precisam de atenção", comFalta)}${grupo(comFalta.length > 0 ? "Os outros" : "Todos", semFalta)}`,
    });
  });

  // ----------------------------------------------------------------------------------------- a senha sorteada

  /** Sorteia para UM ato. A senha fica guardada, cifrada, na sessão; o formulário leva o número do sorteio, nunca ela. */
  async function sortear(c: Ctx, para: string, nick = ""): Promise<Sorteado> {
    const id = randomBytes(12).toString("base64url");
    const sorteio: Sorteio = { para, senha: sortearSenha(nick) };
    await c.guardados.por(id, sorteio, VIDA_DO_SORTEIO_S);
    return { id, senha: sorteio.senha, usado: false };
  }
  async function sorteioDe(c: Ctx, id: string | undefined, para: string): Promise<Sorteado | null> {
    const g = id ? await c.guardados.ver<Sorteio>(id) : null;
    return g?.valor.para === para ? { id: id!, senha: g.valor.senha, usado: g.situacao !== "livre" } : null;
  }
  /** Outro toque no botão chegou antes deste? Perguntado de novo no meio do caminho, porque ele pode ter chegado depois. */
  const outroChegouAntes = async (c: Ctx, s: Sorteado) => (await c.guardados.ver(s.id))?.situacao !== "livre";
  /**
   * Faz o ato que usa a senha, UMA vez por sorteio, e leva à página do resultado. Recarregar, voltar ou tocar duas vezes no
   * botão cai no mesmo resultado, sem repetir nada, em qualquer cópia do servidor: quem diz de quem é a vez é o banco.
   * Se o ato lança, o sorteio continua tomado: quem chamou o devolve (não aconteceu) ou o tira (não se sabe).
   */
  async function umaVez<T = Entrega>(c: Ctx, s: Sorteado, ato: (senha: string) => Promise<T>, paginaDoResultado = (id: string) => `/jogador/senha?entrega=${id}`): Promise<void> {
    const meu = await c.guardados.comecar<Sorteio>(s.id);
    if (!meu) return seguirFeito(c, s.id);
    const r = await ato(meu.senha);
    const id = randomBytes(12).toString("base64url");
    await c.guardados.por(id, r, VIDA_DO_SORTEIO_S);
    const resultado = paginaDoResultado(id);
    await c.guardados.terminar(s.id, { para: meu.para, senha: "", resultado } satisfies Sorteio);
    redirecionar(c.res, resultado);
  }
  /** O mesmo envio de novo, com o ato já feito ou em curso: vai ao mesmo resultado, ou diz que a página venceu. */
  async function seguirFeito(c: Ctx, id: string): Promise<void> {
    for (const fim = Date.now() + ESPERA_PELO_OUTRO_TOQUE_MS; Date.now() < fim; await new Promise((ok) => setTimeout(ok, 250))) {
      const g = await c.guardados.ver<Sorteio>(id);
      if (g?.valor.resultado) return redirecionar(c.res, g.valor.resultado);
      if (g?.situacao !== "fazendo") break;
    }
    telaUsada(c);
  }
  const campoSorteado = (rotulo: string, senha: string) =>
    segredo({ rotulo, id: "prov", valor: senha, depois: h`<div class="par">${copiar("Copiar", "prov", "linha")}<button class="botao botao--linha" type="submit" name="acao" value="sortear">Sortear outra</button></div>` });
  /** O primeiro botão do formulário é o do Enter. Sem este, Enter no campo do nick sortearia outra senha. */
  const botaoDoEnter = h`<button class="oculto" type="submit" tabindex="-1" aria-hidden="true"></button>`;

  // 12b, 12c, 13d: mostra a senha uma vez. Ler apaga: recarregar não a mostra de novo.
  pagina("/jogador/senha", async (c) => {
    const id = c.url.searchParams.get("entrega") ?? "";
    const e = await c.guardados.tirar<Entrega>(id);
    if (!e) return aviso(c, 410, "A senha já foi mostrada", "Ela aparece uma vez só. Se não deu para copiar, defina outra na página do jogador.", link("Ver a lista", "/jogadores"), JOGADORES);
    responder(c.res, 200, {
      titulo: e.titulo,
      topo: JOGADORES,
      corpo: placa(
        e.titulo,
        guia(h`Passe a senha só para <strong>${e.nick}</strong>, por um canal em que vocês já se falam.`),
        h`<div class="form">${segredo({ rotulo: "Senha provisória", id: "prov", valor: e.senha, ajudaDepois: "Copie agora: ela não aparece de novo." })}${copiar("Copiar a senha", "prov")}${e.recados.map(([t, x]) => (t ? depois(t, x) : h`<p class="depois">${x}</p>`))}${link("Abrir a página dele", paginaDe(e.pessoaId), "linha")}</div>`,
      ),
    });
  });

  // ------------------------------------------------------------------------------- qual é a conta dele no sistema

  /** O que a equipe escolheu para um sistema: ligar a uma conta que já existe (e já foi conferida) ou mandar criar. */
  interface Escolha {
    sistema: SistemaDoCadastro;
    modo: "tem" | "nova";
    nickLa: string;
    /** A conta que a pessoa da equipe viu e confirmou. */
    conta?: { ref: string; nick: string };
  }
  const nomeDoCampo = (base: string, s: SistemaDoCadastro) => `${base}_${s.id}`;
  /** As opções de conta num sistema. `e`: o que já tinha sido escolhido, quando a página volta com um erro. */
  const escolherConta = (s: SistemaDoCadastro, e: Escolha | undefined, erro?: string) => {
    const n = curto(s.nome);
    const nova = e?.modo === "nova";
    return h`<div role="radiogroup" aria-label="Conta no ${s.nome}">${opcao({ tipo: "radio", nome: nomeDoCampo("conta", s), valor: "tem", texto: "Já tem conta lá", marcada: !nova })}
      ${campo({ nome: nomeDoCampo("nick", s), rotulo: `Nick dele no ${n}`, ajuda: "Em branco, procuro pelo mesmo nick daqui.", valor: e?.nickLa, erro, opcional: true, atributos: { autocomplete: "off", autocapitalize: "none", spellcheck: "false", maxlength: "30" } })}
      ${opcao({ tipo: "radio", nome: nomeDoCampo("conta", s), valor: "nova", texto: "Criar uma conta nova lá", marcada: nova })}</div>`;
  };
  const lerEscolha = (s: SistemaDoCadastro, f: Record<string, string>): Escolha => ({ sistema: s, modo: f[nomeDoCampo("conta", s)] === "nova" ? "nova" : "tem", nickLa: (f[nomeDoCampo("nick", s)] ?? "").trim().slice(0, 30) });
  /**
   * Acha a conta pelo nick inteiro e a põe na escolha. Não liga nada. Erro: o texto para o campo. Uma conta que já é de
   * outra pessoa do Hub não serve, e a tela diz de quem é.
   */
  async function acharConta(e: Escolha, nickDaqui: string, pessoaId?: string): Promise<string | null> {
    const n = curto(e.sistema.nome);
    const nick = e.nickLa || nickDaqui;
    if (!nickValido(nick)) return FORMATO_DO_NICK;
    const r = await hub.perguntar(e.sistema.id, "conta", { nick });
    if (!r) return `O ${n} não respondeu agora. Espere um minuto e tente de novo.`;
    if (!ehUuid(r.conta) || typeof r.nick !== "string") return `Não achei conta com o nick ${nick} no ${n}. Confira como ele está escrito lá.`;
    const dona = await banco.ler<{ pessoa_id: string }>("contas_ligadas", `select=pessoa_id&sistema_id=eq.${e.sistema.id}&conta_ref=eq.${r.conta}`);
    if (!dona.ok) return "Não consegui conferir de quem é essa conta. Tente de novo.";
    if (dona.corpo[0] && dona.corpo[0].pessoa_id !== pessoaId) {
      const outra = await banco.ler<{ nick: string }>("pessoas", `select=nick&id=eq.${dona.corpo[0].pessoa_id}`);
      return `Essa conta do ${n} já está ligada a ${outra.corpo[0]?.nick ?? "outra pessoa"}.`;
    }
    e.conta = { ref: r.conta, nick: r.nick };
    return null;
  }
  /** A equipe confirmou ESTA conta? O número vem no formulário e tem de ser o que o sistema diz agora. */
  const confirmada = (e: Escolha, f: Record<string, string>) => e.modo === "nova" || (e.conta !== undefined && f[nomeDoCampo("vista", e.sistema)] === e.conta.ref);
  /** Achar pelo nick não prova nada: quem confirma é a própria pessoa. */
  const perguntarAEle = (nick: string, escolhas: Escolha[]) => guia(h`Para <strong>${nick}</strong>. Pergunte a ele qual é o nick ${lista("no", escolhas.filter((e) => e.conta).map((e) => curto(e.sistema.nome)))}. Nick igual não prova que é a mesma pessoa.`);
  /** O que achei em cada sistema, para uma pessoa olhar e dizer que é ele. */
  const mostrarAchadas = (escolhas: Escolha[]) =>
    escolhas.map((e) => e.conta && h`<div class="campo"><p class="rotulo">Conta no ${e.sistema.nome}</p><p class="segredo">${e.conta.nick}</p><p class="ajuda detalhe">Número da conta: ${e.conta.ref}</p>${escondido(nomeDoCampo("vista", e.sistema), e.conta.ref)}</div>`);
  const guardarEscolhas = (escolhas: Escolha[]) => escolhas.map((e) => [escondido(nomeDoCampo("entra", e.sistema), "sim"), escondido(nomeDoCampo("conta", e.sistema), e.modo), escondido(nomeDoCampo("nick", e.sistema), e.nickLa)]);

  /**
   * Liga a conta e dá o acesso num sistema, nesta ordem: sem conta, o acesso deixaria a pessoa parada na porta. O que já
   * está feito não se refaz. Devolve o que falta, em palavras, ou null.
   */
  async function liberarEm(c: Ctx, quem: Quem, pessoaId: string, e: Escolha | { sistema: SistemaDoCadastro; modo: "ja" }, jaTemAcesso: boolean): Promise<string | null> {
    const n = curto(e.sistema.nome);
    const alvo = { pessoa_id: pessoaId, sistema: e.sistema.id };
    if (e.modo !== "ja") {
      const r = await hub.ligarConta(quem, e.modo === "nova" ? { ...alvo, a_criar: true } : { ...alvo, conta_ref: e.conta!.ref }, c);
      if (r.status !== 201) {
        console.error(`[hub] a conta não foi ligada (${r.status}): ${paraRegistro(r.corpo)}`);
        if (r.status === 503) return `O ${n} não respondeu.`;
        if (r.status === 409) return e.modo === "nova" ? `Já existe conta com esse nick no ${n}. Escolha "Já tem conta lá".` : `Outra conta do ${n} tem o endereço desta pessoa. Confira lá.`;
        return r.incerto ? `Não sei se a conta do ${n} foi ligada. Confira na página dele.` : `Não consegui ligar a conta do ${n}.`;
      }
    }
    if (jaTemAcesso) return null; // dar de novo trocaria o papel que ele tem lá
    const r = await hub.darAcesso(quem, { ...alvo, so_se_faltar: true }, c);
    if (r.status === 201) return null;
    console.error(`[hub] o acesso não foi dado (${r.status}): ${paraRegistro(r.corpo)}`);
    return r.incerto ? `Não sei se o acesso ao ${n} foi dado. Confira na página dele.` : `A conta do ${n} está certa, mas não consegui dar o acesso.`;
  }
  /** Dado o acesso, o que ainda falta para ele entrar por aqui. Nada: null. */
  function faltaDepoisDeLiberar(x: NoSistema): [string, string] | null {
    const n = curto(x.sistema.nome);
    if (x.chave === "criando") return CONTA_NOVA(n, false);
    if (x.chave === "de_sempre") return [`Falta abrir a entrada no ${n}`, `Quem cuida do ${n} faz isso lá dentro. Até lá, ele usa o login de sempre.`];
    if (x.chave === "retirado_la") return [`Falta liberar dentro do ${n}`, "Ele também foi retirado lá, e só lá se desfaz."];
    if (x.chave === "mudo") return [`O ${n} não respondeu agora`, "O acesso está dado. Veja daqui a pouco, na página dele, se falta algo lá."];
    return null;
  }
  const CONTA_NOVA = (n: string, comSenha: boolean): [string, string] => [`A conta no ${n} é criada sozinha`, `Em instantes ele entra pelo ${marca.nome}${comSenha ? ", com esta senha, e cria a dele" : ""}.`];

  // ----------------------------------------------------------------------------------------------- 12. cadastrar

  const CADASTRAR = "Cadastrar jogador";
  interface Rascunho {
    nick: string;
    escolhas: Escolha[];
  }
  interface ErroDoCadastro {
    nick?: string;
    sistema?: { id: string; texto: string };
    geral?: string;
  }
  async function telaDeCadastro(c: Ctx, status: number, r: Rascunho | null, s: Sorteado, erro: ErroDoCadastro = {}): Promise<void> {
    const sistemas = await hub.cadastro();
    responder(c.res, status, {
      titulo: CADASTRAR,
      topo: { texto: "Voltar", para: "/jogadores" },
      corpo: placa(CADASTRAR, null, formulario("/jogadores/cadastrar", [
        botaoDoEnter,
        erro.geral && recado(erro.geral),
        escondido("sorteio", s.id),
        campo({ nome: "nick", rotulo: "Nick", ajuda: FORMATO_DO_NICK, valor: r?.nick, erro: erro.nick, atributos: { autocomplete: "off", autocapitalize: "none", spellcheck: "false", maxlength: "30" } }),
        campoSorteado("Senha provisória", s.senha),
        h`<fieldset><legend class="rotulo">Onde ele entra</legend>${sistemas.map((x, i) => {
          const e = r?.escolhas.find((y) => y.sistema.id === x.id);
          return h`${opcao({ tipo: "checkbox", nome: nomeDoCampo("entra", x), valor: "sim", texto: x.nome, marcada: r ? e !== undefined : i === 0 })}<div class="dentro">${escolherConta(x, e, erro.sistema?.id === x.id ? erro.sistema.texto : undefined)}</div>`;
        })}</fieldset>`,
        botao("Cadastrar"),
      ])),
    });
  }
  const telaUsada = (c: Ctx) => aviso(c, 409, "Esta página venceu", "Nada foi feito agora. Veja na lista se o nick já está lá e, se não estiver, comece de novo.", link("Ver a lista", "/jogadores"), JOGADORES);

  pagina("/jogadores/cadastrar", async (c) => telaDeCadastro(c, 200, null, await sortear(c, "cadastro")));
  envio("/jogadores/cadastrar", async (c, quem, f) => {
    const s = await sorteioDe(c, f.sorteio, "cadastro");
    if (!s) return telaUsada(c);
    if (s.usado) return seguirFeito(c, s.id);
    const sistemas = await hub.cadastro();
    const r: Rascunho = { nick: (f.nick ?? "").trim(), escolhas: sistemas.filter((x) => f[nomeDoCampo("entra", x)] === "sim").map((x) => lerEscolha(x, f)) };
    if (f.acao === "sortear") {
      await c.guardados.tirar(s.id);
      return telaDeCadastro(c, 200, r, await sortear(c, "cadastro", nickValido(r.nick) ? r.nick : ""));
    }
    if (!nickValido(r.nick)) return telaDeCadastro(c, 400, { ...r, nick: r.nick.slice(0, 60) }, s, { nick: FORMATO_DO_NICK });
    const ja = (await lerTudo<{ nick: string }>("pessoas", "select=nick&order=id")).find((p) => p.nick.toLowerCase() === r.nick.toLowerCase());
    if (await outroChegouAntes(c, s)) return seguirFeito(c, s.id); // o nick achado pode ser o que o outro toque cadastrou
    if (ja) return telaDeCadastro(c, 409, r, s, { nick: `O nick ${ja.nick} já está cadastrado.` });
    const usado = await banco.rpc<boolean>("nick_ja_usado", { p_nick: r.nick });
    if (usado.ok && usado.corpo === true) {
      if (await outroChegouAntes(c, s)) return seguirFeito(c, s.id);
      return telaDeCadastro(c, 409, r, s, { nick: "Esse nick já foi de outra pessoa, e não volta para ninguém. Escolha outro." });
    }
    for (const e of r.escolhas) {
      const erro = e.modo === "tem" ? await acharConta(e, r.nick) : null;
      if (erro && (await outroChegouAntes(c, s))) return seguirFeito(c, s.id);
      if (erro) return telaDeCadastro(c, 400, r, s, { sistema: { id: e.sistema.id, texto: erro } });
    }
    if (!r.escolhas.every((e) => confirmada(e, f))) {
      return responder(c.res, 200, {
        titulo: "É a conta dele?",
        topo: { texto: "Voltar", para: "/jogadores/cadastrar" },
        corpo: placa("É a conta dele?", perguntarAEle(r.nick, r.escolhas), formulario("/jogadores/cadastrar", [
          escondido("sorteio", s.id),
          escondido("nick", r.nick),
          guardarEscolhas(r.escolhas),
          mostrarAchadas(r.escolhas),
          botao("É ele, cadastrar"),
          link("Cancelar", "/jogadores/cadastrar", "linha"),
        ])),
      });
    }

    // Daqui em diante é o ato. A senha some do sorteio quando ele acaba.
    let recusa: { status: number; texto: string } | null = null;
    try {
      await umaVez(c, s, async (senha) => {
        const p = await hub.cadastrarPessoa(quem, { nick: r.nick, senha }, c);
        if (p.status !== 201 || !ehUuid(p.corpo.id)) {
          console.error(`[hub] cadastro não feito (${p.status}): ${paraRegistro(p.corpo)}`);
          if (p.incerto) throw new Error("resposta sem certeza");
          recusa = { status: p.status === 409 ? 409 : 400, texto: p.status === 409 ? "Esse nick já está cadastrado." : "Não consegui cadastrar. Nada ficou pela metade: tente de novo." };
          throw new Error("cadastro recusado");
        }
        const pessoaId = p.corpo.id;
        const recados: [string, string][] = [];
        const faltam = new Map<string, string>();
        for (const e of r.escolhas) {
          const n = curto(e.sistema.nome);
          // Um sistema que falha não desfaz o cadastro nem impede o outro.
          const falta = await liberarEm(c, quem, pessoaId, e, false).catch(() => `Não sei se o ${n} ficou liberado.`);
          if (falta) faltam.set(e.sistema.id, falta);
        }
        const agora = await jogadores(pessoaId).then((x) => x.lista[0]?.em ?? [], () => []);
        for (const e of r.escolhas) {
          const n = curto(e.sistema.nome);
          const x = agora.find((y) => y.sistema.id === e.sistema.id);
          const falta = x?.temAcesso && x.temConta ? undefined : faltam.get(e.sistema.id); // o que o banco mostra agora vale mais que a resposta perdida
          const recado = falta ? ([`Falta liberar no ${n}`, `${falta} O cadastro está feito: termine pela página dele, e não cadastre de novo.`] as [string, string]) : e.modo === "nova" ? CONTA_NOVA(n, true) : x ? faltaDepoisDeLiberar(x) : null;
          if (recado) recados.push(recado);
        }
        if (r.escolhas.length === 0) recados.push(["Ele ainda não entra em nenhum sistema", "Libere pela página dele quando quiser."]);
        return { titulo: "Cadastrado", nick: r.nick, pessoaId, senha, recados };
      });
    } catch (e) {
      // `recusa` é escrita lá dentro; o compilador não vê.
      const dito = recusa as { status: number; texto: string } | null;
      if (dito) await c.guardados.terminar(s.id, null); // não aconteceu: a mesma senha ainda serve
      if (dito) return telaDeCadastro(c, dito.status, r, s, dito.status === 409 ? { nick: dito.texto } : { geral: dito.texto });
      console.error(`[hub] o cadastro parou no meio: ${paraRegistro(e instanceof Error ? e.message : String(e))}`);
      await c.guardados.tirar(s.id);
      aviso(c, 500, "Não sei se terminou", "O cadastro parou no meio, e pode ter sido feito. Procure o nick na lista antes de tentar de novo. Se ele estiver lá, abra a página dele, confira onde ele entra e defina uma senha provisória.", link("Procurar o nick na lista", `/jogadores?busca=${encodeURIComponent(r.nick)}`), JOGADORES);
    }
  });

  // ---------------------------------------------------------------------------------------- 13. a página do jogador

  /** O histórico de UM jogador. Só nicks: o de quem fez e o dele. */
  async function historico(id: string, sistemas: SistemaDoCadastro[]): Promise<{ em: string; frase: string }[] | null> {
    const r = await banco.ler<{ em: string; quem: string | null; o_que: string; alvo: Record<string, unknown> }>("auditoria", `select=em,quem,o_que,alvo&alvo->>pessoa=eq.${id}&order=id.desc&limit=50`);
    if (!r.ok || !Array.isArray(r.corpo)) return null;
    const linhas = r.corpo.filter((l) => l.o_que !== "senha_trocada"); // é dele, e não da equipe
    const nicks = new Map<string, string>();
    for (const quem of new Set(linhas.map((l) => l.quem))) {
      if (!ehUuid(quem)) continue;
      const p = await banco.ler<{ nick: string }>("pessoas", `select=nick&id=eq.${quem}`);
      if (p.ok && p.corpo[0]) nicks.set(quem, p.corpo[0].nick);
    }
    const no = (a: Record<string, unknown>) => curto(sistemas.find((s) => s.id === a.sistema)?.nome ?? "sistema");
    const FEZ: Record<string, (a: Record<string, unknown>) => string> = {
      cadastro: () => "cadastrou o jogador",
      ligacao: (a) => (a.aCriar ? `mandou criar a conta no ${no(a)}` : `confirmou a conta no ${no(a)}`),
      ligacao_recusada: (a) => `recusou a conta no ${no(a)}`,
      ligacao_apagada: (a) => `desligou a conta do ${no(a)}`,
      concessao: (a) => `liberou o ${no(a)}`,
      retirada: (a) => `retirou do ${no(a)}`,
      troca_exigida: (a) => (a.provisoria ? "definiu uma senha provisória" : "mandou trocar a senha"),
      papel: (a) => (a.papel === "nenhum" ? "tirou da equipe" : `deu o papel de ${a.papel === "dono" ? "dono" : "equipe"}`),
      segunda_etapa_tirada: () => "tirou o código do celular e a saída da equipe",
      dono_pelo_painel: () => "nomeou dono",
      pool: (a) => (a.para ? `mudou a pool para ${String(a.para)}` : "deixou sem pool"),
      nick: (a) => `trocou o nick ${String(a.de)} por ${String(a.para)}`,
      cadastro_de_novo: () => "mandou a pool e o nick de novo aos sistemas",
      cadastro_copiado: (a) => `trouxe ${a.pool ? `a pool ${String(a.pool)}${a.nick ? " e o nick" : ""}` : "o nick"} do ${no(a)}`,
      cadastro_solto: (a) => `parou de mandar na pool e no nick, ${a.porque === "grupo" ? `porque ele saiu do ${marca.nome} no ${no(a)}` : `porque a conta do ${no(a)} mudou`}`,
    };
    /** Estes o próprio Hub faz, sem ninguém pedir. */
    const SOZINHO = ["cadastro_copiado", "cadastro_solto"];
    return linhas.map((l) => ({ em: l.em, frase: `${l.quem === null ? (SOZINHO.includes(l.o_que) ? `O ${marca.nome}` : "O painel do banco") : (nicks.get(l.quem) ?? "Alguém que já saiu")} ${FEZ[l.o_que]?.(l.alvo) ?? "fez uma mudança"}` }));
  }

  /** O nick de uma conta, dito pelo sistema. "": ele não tem essa conta. Null: não respondeu. */
  async function nickDaConta(s: Sistema, conta: string): Promise<string | null> {
    const r = await hub.perguntar(s, "nick", { conta });
    return r ? (typeof r.nick === "string" ? r.nick : "") : null;
  }
  const contaLigada = (n: string, nick: string | null) => (nick ? h`<p>Conta ligada: <strong>${nick}</strong></p>` : h`<p class="falta">${nick === null ? "Conta ligada: não consegui ler o nick agora." : `Conta ligada: o ${n} não achou essa conta.`}</p>`);

  pagina("/jogador", async (c, quem) => {
    const j = await oJogador(c, c.url.searchParams.get("id"));
    if (!j) return;
    const { pessoa, em, semSenhas } = j;
    const [feito, ...nicks] = await Promise.all([historico(pessoa.id, em.map((x) => x.sistema)), ...em.map((x) => (x.conta ? nickDaConta(x.sistema.id, x.conta) : null))]);
    const naoPode = naoMexe(quem, pessoa);
    const da = (x: NoSistema) => `id=${pessoa.id}&sistema=${x.sistema.id}`;
    const cartao = (x: NoSistema, i: number) => {
      const n = curto(x.sistema.nome);
      const liberar = !naoPode && (!x.temAcesso || !x.temConta);
      return h`<div class="sistema"><h3>${x.sistema.nome}</h3><p>${maiuscula(x.situacao)}.</p>${x.faltaNaPagina && h`<p class="falta">${x.faltaNaPagina}</p>`}${x.conta && contaLigada(n, nicks[i] ?? null)}${liberar && link(`Liberar no ${n}`, `/jogador/liberar?${da(x)}`, "linha")}${!naoPode && x.temAcesso && link(`Retirar do ${n}`, `/jogador/retirar?${da(x)}`, "linha")}${!naoPode && x.conta && link("Esta não é a conta dele", `/jogador/desfazer?${da(x)}`, "linha")}</div>`;
    };
    responder(c.res, 200, {
      titulo: pessoa.nick,
      topo: JOGADORES,
      corpo: h`${!pessoa.ativo && alerta(h`<p>Conta desativada no ${marca.nome}: ele não entra em sistema nenhum.</p>`)}${semSenhas && SEM_SENHAS}<section class="solto"><h1 class="nick-titulo">${pessoa.nick}</h1></section><div class="duas"><div>
        ${secao("Onde ele entra", h`${naoPode && ajuda(naoPode)}<div class="lado">${em.map(cartao)}</div>`)}
        ${secao("Senha", [
          pessoa.trocar_senha && h`<p class="falta">Ainda não criou a senha dele.</p>`,
          ajuda(pessoa.id === quem.id ? "Troque a sua pela página da sua conta." : naoPode ? "Só um dono define uma provisória para ele." : "Para quem esqueceu a senha ou acha que outra pessoa sabe."),
        ], pessoa.id === quem.id ? link("Ir para a minha conta", "/conta", "creme") : !naoPode && link("Definir senha provisória", `/jogador/provisoria?id=${pessoa.id}`, "creme"))}
        ${quem.papel === "dono" && secao("Pool e nick", ajuda(pessoa.id === quem.id ? "Ninguém muda os próprios. Aqui você vê como estão em cada sistema." : "Só um dono muda. Vale em todos os sistemas dele."), link(pessoa.id === quem.id ? "Ver a minha pool e o meu nick" : "Abrir a pool e o nick", `/equipe-e-donos/cadastro?id=${pessoa.id}`, "creme"))}</div>
        ${secao("O que a equipe fez", feito === null ? h`<p>Não consegui ler o histórico agora.</p>` : feito.length === 0 ? h`<p>Nada ainda.</p>` : h`<ul class="lista">${feito.map((l) => h`<li class="linha feito"><span>${l.frase}</span><time datetime="${l.em}">${quandoFoi(l.em).replace(", às", ",")}</time></li>`)}</ul>`)}</div>`,
    });
  });

  // ------------------------------------------------------------------------------------ 13e. liberar em outro sistema

  /** `certa`: veio de desfazer uma ligação errada. Só muda o que a página diz. */
  async function telaDeLiberar(c: Ctx, status: number, j: Jogador, em: NoSistema, certa: boolean, e?: Escolha, erro?: string, geral?: string): Promise<void> {
    const n = curto(em.sistema.nome);
    const titulo = certa ? "Ligar a conta certa" : `Liberar no ${n}`;
    responder(c.res, status, {
      titulo,
      topo: { texto: "Voltar", para: paginaDe(j.pessoa.id) },
      corpo: placa(titulo, guia(certa ? h`De <strong>${j.pessoa.nick}</strong>, ${lista("no", [n])}.` : h`Para <strong>${j.pessoa.nick}</strong>.`), formulario("/jogador/liberar", [
        certa && escondido("certa", "sim"),
        geral && recado(geral),
        escondido("id", j.pessoa.id),
        escondido("sistema", em.sistema.id),
        em.temConta ? ajuda(`A conta dele no ${n} já está ligada ao ${marca.nome}.`) : escolherConta(em.sistema, e, erro),
        botao(certa ? "Procurar a conta" : `Liberar no ${n}`),
      ])),
    });
  }
  pagina("/jogador/liberar", async (c, quem) => {
    const x = await jogadorESistema(c, quem, { id: c.url.searchParams.get("id"), sistema: c.url.searchParams.get("sistema") });
    if (x) await telaDeLiberar(c, 200, x.j, x.em, c.url.searchParams.get("certa") === "sim" && !x.em.temConta);
  });
  envio("/jogador/liberar", async (c, quem, f) => {
    const x = await jogadorESistema(c, quem, f);
    if (!x) return;
    const { j, em } = x;
    const s = em.sistema;
    const n = curto(s.nome);
    const certa = f.certa === "sim";
    const resultado = `/jogador/liberado?id=${j.pessoa.id}&sistema=${s.id}`;
    if (em.temAcesso && em.temConta) return redirecionar(c.res, resultado); // já está: repetir não muda nada
    let e: Escolha | { sistema: SistemaDoCadastro; modo: "ja" } = { sistema: s, modo: "ja" };
    if (!em.temConta) {
      const escolha = lerEscolha(s, f);
      e = escolha;
      const erro = escolha.modo === "tem" ? await acharConta(escolha, j.pessoa.nick, j.pessoa.id) : null;
      if (erro) return telaDeLiberar(c, 400, j, em, certa, escolha, erro);
      if (!confirmada(escolha, f)) {
        return responder(c.res, 200, {
          titulo: "É a conta dele?",
          topo: { texto: "Voltar", para: `/jogador/liberar?id=${j.pessoa.id}&sistema=${s.id}${certa ? "&certa=sim" : ""}` },
          corpo: placa("É a conta dele?", perguntarAEle(j.pessoa.nick, [escolha]), formulario("/jogador/liberar", [
            escondido("id", j.pessoa.id),
            escondido("sistema", s.id),
            certa && escondido("certa", "sim"),
            guardarEscolhas([escolha]),
            mostrarAchadas([escolha]),
            botao(certa ? "É ele, ligar esta conta" : `É ele, liberar no ${n}`),
            link("Cancelar", paginaDe(j.pessoa.id), "linha"),
          ])),
        });
      }
    }
    const falta = await liberarEm(c, quem, j.pessoa.id, e, em.temAcesso);
    if (!falta) return redirecionar(c.res, resultado);
    // O que ficou feito já aparece na página: ela é montada de novo do banco.
    const agora = await jogadorESistema(c, quem, f);
    if (agora?.em.temAcesso && agora.em.temConta) return redirecionar(c.res, resultado); // o outro toque no botão já fez
    if (agora) await telaDeLiberar(c, 409, agora.j, agora.em, certa && !agora.em.temConta, e.modo === "ja" ? undefined : e, undefined, falta);
  });
  // O resultado é lido do banco na hora: recarregar não repete nada.
  pagina("/jogador/liberado", async (c, quem) => {
    const x = await jogadorESistema(c, quem, { id: c.url.searchParams.get("id"), sistema: c.url.searchParams.get("sistema") });
    if (!x) return;
    const { j, em } = x;
    const n = curto(em.sistema.nome);
    if (!em.temAcesso || !em.temConta) return redirecionar(c.res, paginaDe(j.pessoa.id));
    const falta = faltaDepoisDeLiberar(em);
    responder(c.res, 200, {
      titulo: `Liberado no ${n}`,
      topo: JOGADORES,
      corpo: solto(`Liberado no ${n}`, [guia(h`<strong>${j.pessoa.nick}</strong> já tem acesso.`), falta && depois(em.chave === "de_sempre" ? "Falta abrir a entrada lá" : falta[0], falta[1])], link("Abrir a página dele", paginaDe(j.pessoa.id))),
    });
  });

  // ------------------------------------------------------------------------------------------------ 13b. retirar

  pagina("/jogador/retirar", async (c, quem) => {
    const x = await jogadorESistema(c, quem, { id: c.url.searchParams.get("id"), sistema: c.url.searchParams.get("sistema") });
    if (!x) return;
    const { j, em } = x;
    if (!em.temAcesso) return redirecionar(c.res, paginaDe(j.pessoa.id));
    const n = curto(em.sistema.nome);
    responder(c.res, 200, {
      titulo: `Retirar do ${n}?`,
      topo: { texto: "Voltar", para: paginaDe(j.pessoa.id) },
      corpo: placa(`Retirar do ${n}?`, guia(h`<strong>${j.pessoa.nick}</strong> perde o acesso em até 5 minutos, mesmo se estiver usando.`), formulario("/jogador/retirar", [
        h`<div class="efeitos"><p>A conta do ${marca.nome} e os dados dele no ${n} continuam. Dá para liberar de novo.</p><p><strong>Retire também dentro do ${n}</strong>Se ele ainda usa o login de sempre, ou se o ${n} está sem contato com o ${marca.nome}. Para ele voltar depois, será preciso liberar nos dois lugares.</p></div>`,
        escondido("id", j.pessoa.id),
        escondido("sistema", em.sistema.id),
        botao(`Retirar do ${n}`),
        link("Cancelar", paginaDe(j.pessoa.id), "linha"),
      ])),
    });
  });
  envio("/jogador/retirar", async (c, quem, f) => {
    const x = await jogadorESistema(c, quem, f);
    if (!x) return;
    // Já retirado (tocou duas vezes, ou outra pessoa retirou): não anota uma retirada que não aconteceu.
    const r = x.em.temAcesso ? await hub.retirarAcesso(quem, { pessoa_id: x.j.pessoa.id, sistema: x.em.sistema.id }, c) : null;
    if (r && r.status !== 200) {
      console.error(`[hub] retirada não feita (${r.status}): ${paraRegistro(r.corpo)}`);
      const n = curto(x.em.sistema.nome);
      if (r.status === 403 || r.status === 409) return aviso(c, r.status, "Não consegui retirar", String(r.corpo.erro), link("Abrir a página dele", paginaDe(x.j.pessoa.id)), JOGADORES);
      return aviso(c, 500, r.incerto ? "Não sei se ele foi retirado" : "Não consegui retirar", `${r.incerto ? "Abra a página dele e confira." : "Ele continua com acesso."} Se tiver pressa, retire dentro do ${n}.`, link("Abrir a página dele", paginaDe(x.j.pessoa.id)), JOGADORES);
    }
    redirecionar(c.res, paginaDe(x.j.pessoa.id));
  });

  // ------------------------------------------------------------------------------- desfazer uma ligação errada
  // Qualquer pessoa da equipe, num jogador; em quem é da equipe, só um dono, e em si, ninguém: emQuemMexo diz, e quem barra é o
  // banco (exigir_poder_sobre). A tela muda com o que o sistema diz da CONTA, e não com a pessoa já ter entrado ou não.

  const aConta = (n: string, nick: string | null) => (nick ? h`à conta <strong>${nick}</strong>, do ${n}` : h`à conta do ${n} que está ligada hoje`);
  function oQueAcontece(em: NoSistema, nick: string | null): Html {
    const n = curto(em.sistema.nome);
    const so = `Só entra lá pelo ${marca.nome} depois que você ligar a conta certa.`;
    const [paraEle, daConta]: [string, string] =
      em.la === "virou" ? [`Sai do ${n} em até 5 minutos. ${so}`, `Ela só abre pelo ${marca.nome}. Por isso fica fechada até você ligar ao dono certo. Nada se apaga.`]
      : em.la === "nao_liberado" || em.la === "liberado" ? [so, "Nada. Ela ainda usa o login de sempre, e quem tem a senha continua entrando."]
      : em.la === "bloqueada" ? [so, `Continua fechada. Ela foi retirada dentro do ${n}, e só lá se libera.`]
      : [`Se já entra pelo ${marca.nome}, sai do ${n} em até 5 minutos. ${so}`, `O ${n} não respondeu agora. Se ela só abre pelo ${marca.nome}, fica fechada até você ligar ao dono certo. Se ainda usa o login de sempre, quem tem a senha continua entrando. Nada se apaga.`];
    return efeitos(["O que muda para ele", paraEle], [`O que acontece com a conta${nick ? ` ${nick}` : ""}`, daConta]);
  }
  pagina("/jogador/desfazer", async (c, quem) => {
    const x = await jogadorESistema(c, quem, { id: c.url.searchParams.get("id"), sistema: c.url.searchParams.get("sistema") });
    if (!x) return;
    const { j, em } = x;
    if (!em.conta) return redirecionar(c.res, paginaDe(j.pessoa.id));
    const n = curto(em.sistema.nome);
    const nick = await nickDaConta(em.sistema.id, em.conta);
    responder(c.res, 200, {
      titulo: "Desfazer a ligação?",
      topo: { texto: "Voltar", para: paginaDe(j.pessoa.id) },
      corpo: placa("Desfazer a ligação?", [guia(h`<strong>${j.pessoa.nick}</strong> deixa de estar ligado ${aConta(n, nick)}.`), nick === null && guia("Não consegui ler o nick dela agora.")], formulario("/jogador/desfazer", [
        oQueAcontece(em, nick),
        escondido("id", j.pessoa.id),
        escondido("sistema", em.sistema.id),
        escondido("conta", em.conta), // a que esta pessoa viu: se for outra na hora do envio, nada é desfeito
        botao("Desfazer a ligação"),
        link("Cancelar", paginaDe(j.pessoa.id), "linha"),
      ])),
    });
  });
  envio("/jogador/desfazer", async (c, quem, f) => {
    const x = await jogadorESistema(c, quem, f);
    if (!x) return;
    const { j, em } = x;
    const feita = `/jogador/desfeita?id=${j.pessoa.id}&sistema=${em.sistema.id}`;
    if (!em.conta) return redirecionar(c.res, feita); // o outro toque no botão já fez
    const mudou = () => aviso(c, 409, "A conta ligada mudou", "Outra pessoa da equipe mexeu nela enquanto você olhava. Nada foi desfeito agora.", link("Abrir a página dele", paginaDe(j.pessoa.id)), JOGADORES);
    if (em.conta !== f.conta) return mudou();
    const nick = await nickDaConta(em.sistema.id, em.conta);
    // O banco confere a conta de novo, com a linha presa: entre a leitura daqui e ele, a ligação pode mudar.
    const r = await hub.apagarLigacao(quem, { pessoa_id: j.pessoa.id, sistema: em.sistema.id, conta_ref: em.conta }, c);
    if (r.corpo.motivo === "outra_conta") return mudou();
    if (r.status !== 200) {
      const agora = r.status === 403 || r.status === 409 ? null : await jogadorESistema(c, quem, f);
      if (agora && !agora.em.conta) return redirecionar(c.res, feita);
      console.error(`[hub] a ligação não foi desfeita (${r.status}): ${paraRegistro(r.corpo)}`);
      return aviso(c, r.status === 403 || r.status === 409 ? r.status : 500, "Não consegui desfazer", r.status === 403 || r.status === 409 ? String(r.corpo.erro) : "A ligação continua como estava. Tente de novo.", link("Abrir a página dele", paginaDe(j.pessoa.id)), JOGADORES);
    }
    const id = randomBytes(12).toString("base64url");
    if (nick) await c.guardados.por(id, { nick }, VIDA_DO_SORTEIO_S);
    redirecionar(c.res, `${feita}&feita=${id}`);
  });
  pagina("/jogador/desfeita", async (c, quem) => {
    const x = await jogadorESistema(c, quem, { id: c.url.searchParams.get("id"), sistema: c.url.searchParams.get("sistema") });
    if (!x) return;
    const { j, em } = x;
    if (em.temConta) return redirecionar(c.res, paginaDe(j.pessoa.id)); // já ligaram outra
    const n = curto(em.sistema.nome);
    const nick = (await c.guardados.ver<{ nick: string }>(c.url.searchParams.get("feita") ?? ""))?.valor.nick;
    const aOutra = depois(`E a ${nick ? `conta ${nick}` : "outra conta"}?`, `Ligue ao dono dela, pela página dele. Se ele não está no ${marca.nome}, quem cuida do ${n} resolve lá.`);
    responder(c.res, 200, {
      titulo: "Ligação desfeita",
      topo: JOGADORES,
      // Ligar a conta também libera: quem está retirado não volta por esta porta sem alguém querer.
      corpo: em.temAcesso
        ? solto("Ligação desfeita", [guia(h`Agora diga qual é a conta de <strong>${j.pessoa.nick}</strong> no ${n}.`), aOutra], link("Ligar a conta certa", `/jogador/liberar?id=${j.pessoa.id}&sistema=${em.sistema.id}&certa=sim`))
        : solto("Ligação desfeita", [guia(h`<strong>${j.pessoa.nick}</strong> está sem acesso ao ${n}. Se for liberar de novo, escolha a conta certa.`), aOutra], link("Abrir a página dele", paginaDe(j.pessoa.id))),
    });
  });

  // ------------------------------------------------------------------------------------- 13c. a senha provisória

  function telaDaProvisoria(c: Ctx, status: number, j: Jogador, s: Sorteado, erro?: string): void {
    const nomes = j.em.filter((x) => x.temAcesso).map((x) => curto(x.sistema.nome));
    responder(c.res, status, {
      titulo: "Senha provisória",
      topo: { texto: "Voltar", para: paginaDe(j.pessoa.id) },
      corpo: placa("Senha provisória", guia(h`Para <strong>${j.pessoa.nick}</strong>. Confirme antes que foi ele quem pediu.`), formulario("/jogador/provisoria", [
        erro && recado(erro),
        escondido("id", j.pessoa.id),
        escondido("sorteio", s.id),
        campoSorteado("Senha sorteada", s.senha),
        h`<div class="efeitos"><p>Ele sai do ${marca.nome} em todos os aparelhos.${nomes.map((n) => ` Se já entra no ${n} por ele, sai de lá também.`)}</p>${nomes.map((n) => h`<p>Se ainda usa o login de sempre, a senha do ${n} não muda.</p>`)}<p>Ele vê o aviso por 30 dias, e o seu nick fica no histórico.</p></div>`,
        botao("Definir esta senha"),
      ])),
    });
  }
  pagina("/jogador/provisoria", async (c, quem) => {
    const j = await emQuemMexo(c, quem, c.url.searchParams.get("id"));
    if (j) telaDaProvisoria(c, 200, j, await sortear(c, j.pessoa.id, j.pessoa.nick));
  });
  envio("/jogador/provisoria", async (c, quem, f) => {
    const j = await emQuemMexo(c, quem, f.id);
    if (!j) return;
    const s = await sorteioDe(c, f.sorteio, j.pessoa.id);
    if (!s) return aviso(c, 409, "Esta página venceu", "Nada mudou agora. Se ainda precisa, comece de novo pela página dele.", link("Abrir a página dele", paginaDe(j.pessoa.id)), JOGADORES);
    if (s.usado) return seguirFeito(c, s.id);
    if (f.acao === "sortear") {
      await c.guardados.tirar(s.id);
      return telaDaProvisoria(c, 200, j, await sortear(c, j.pessoa.id, j.pessoa.nick));
    }
    let recusa: Saida | null = null;
    try {
      await umaVez(c, s, async (senha) => {
        const r = await hub.exigirTroca(quem, { pessoa_id: j.pessoa.id, senha }, c);
        if (r.status !== 200) {
          recusa = r;
          throw new Error("troca recusada");
        }
        return { titulo: "Senha definida", nick: j.pessoa.nick, pessoaId: j.pessoa.id, senha, recados: [["", "Ao entrar com ela, ele cria a dele."]] };
      });
    } catch (e) {
      const r = recusa as Saida | null;
      if (!r || r.incerto) {
        console.error(`[hub] a provisória parou no meio: ${paraRegistro(r?.corpo ?? (e instanceof Error ? e.message : String(e)))}`);
        await c.guardados.tirar(s.id);
        return aviso(c, 500, "Não sei se a senha mudou", "Abra a página dele e confira no que a equipe fez. Se a provisória aparecer lá, defina outra: esta não dá mais para ver.", link("Abrir a página dele", paginaDe(j.pessoa.id)), JOGADORES);
      }
      await c.guardados.terminar(s.id, null); // não aconteceu: a mesma senha ainda serve
      // 403 e 409 são recusas escritas por nós, no banco do Hub: dizem o motivo. O resto é falha.
      telaDaProvisoria(c, r.status, j, s, r.status === 403 || r.status === 409 ? String(r.corpo.erro) : "Não consegui definir a senha. Nada mudou; tente de novo.");
    }
  });

  return { soEquipe, jogadores, sortear, sorteioDe, umaVez, seguirFeito };
}
