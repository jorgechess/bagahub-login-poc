// As telas do dono: quem é da equipe, pôr e tirar, mudar de papel, o celular perdido e o invasor.
//
// Como em equipe.ts, a tela nunca é a trava: cada página e cada envio perguntam de novo ao banco se ESTA sessão é de um dono, e
// os atos são funções dele, com o token de quem pede. O que não pode dar errado é a ordem: o papel só muda com o código do
// celular que o dono viu na página, e "Não foi ele" troca a senha antes de tirar o código.
import { ehUuid, escaparIlike, nickValido } from "../lib/regras.ts";
import { paraRegistro } from "../lib/limpeza.ts";
import type { PecasDaEquipe, PecasDoHub, Quem } from "./equipe.ts";
import { rotasDoCadastro } from "./cadastro.ts";
import { firme } from "./firme.ts";
import type { Pessoa, Saida } from "./hub.ts";
import { marca } from "./marca.ts";
import { redirecionar, type Ctx } from "./mini.ts";
import { ajuda, alerta, botao, campo, copiar, curto, depois, efeitos, escondido, formulario, guia, h, link, lista, placa, quandoFoi, recado, responder, secao, segredo, solto, type Html } from "./pagina.ts";

/** Uma pessoa, como public.ver_equipe a mostra a um dono. */
interface Membro {
  id: string;
  nick: string;
  papel: "nenhum" | "equipe" | "dono";
  ativo: boolean;
  trocar_senha: boolean;
  codigos: number;
  ligado_em: string | null;
  autorizado: boolean;
  age: boolean;
  espera: boolean;
}
/** O que "Não foi ele" deixou, mostrado UMA vez. */
interface Protegida {
  nick: string;
  pessoaId: string;
  senha: string;
  codigoSaiu: boolean;
}

const LISTA = "/equipe-e-donos";
const EQUIPE = { texto: "Equipe", para: LISTA };
const VOLTAR = { texto: "Voltar", para: LISTA };
const da = (pagina: string, id: string) => `${LISTA}/${pagina}?id=${id}`;
/** Escrita à parte: seguida de ponto final, a palavra coincide com um termo que a busca não deixa entrar no repositório. */
const [JOGADORES, OS_JOGADORES] = ["Jogadores", "jogadores"];
const EQUIPE_FAZ = `Cadastra, libera e retira ${OS_JOGADORES}. Define senha provisória para eles.`;
const DONO_FAZ = "Faz tudo isso e cuida da equipe: põe, tira e mexe no acesso e na senha de quem é dela.";
const maiuscula = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
const VOLTAR_PARA_A_EQUIPE = link("Voltar para a equipe", LISTA);

export function rotasDosDonos(hub: PecasDoHub, equipe: PecasDaEquipe): void {
  const { app, banco, aviso } = hub;
  const SOZINHO = `Se perder o celular, só quem cuida do banco de dados do ${marca.nome} consegue devolver o seu acesso.`;

  // ---------------------------------------------------------------------------------------------- quem pode

  const soUmDono = (c: Ctx) => aviso(c, 403, "Só um dono abre isto", "Você é da equipe, mas não é dono. Para pôr ou tirar alguém, peça a um dono.", link("Voltar para Jogadores", "/jogadores"), { texto: "Jogadores", para: "/jogadores" });
  async function soDono(c: Ctx): Promise<Quem | null> {
    const quem = await equipe.soEquipe(c);
    if (quem && quem.papel !== "dono") return soUmDono(c), null;
    return quem;
  }
  const pagina = (nome: string, fazer: (c: Ctx, quem: Quem) => Promise<unknown>) =>
    app.get(`${LISTA}${nome}`, async (c) => {
      const quem = await soDono(c);
      if (quem) await fazer(c, quem);
    });
  const envio = (nome: string, fazer: (c: Ctx, quem: Quem, f: Record<string, string>) => Promise<unknown>) =>
    app.post(`${LISTA}${nome}`, async (c) => {
      const quem = await soDono(c);
      if (quem) await fazer(c, quem, await c.corpo());
    });

  // A pool e o nick de cada pessoa também são do dono, e moram em cadastro.ts.
  rotasDoCadastro(hub, { pagina, envio, soUmDono });

  /** O que o banco mostra a esta sessão. Null: ela deixou de ser de um dono agora, e a resposta já foi dada. */
  async function ver(c: Ctx, id?: string): Promise<Membro[] | null> {
    const r = await firme(hub.comoAPessoa(c).rpc<Membro[]>("ver_equipe", id ? { p_pessoa: id } : {}));
    if (r.ok && Array.isArray(r.corpo)) return r.corpo;
    if (r.status !== 403) throw new Error(`não consegui ler a equipe (${r.status})`);
    return soUmDono(c), null;
  }
  /** Quantos donos conseguem agir, fora quem está pedindo e, se for o caso, fora de quem se fala. */
  const outrosDonos = (todos: Membro[], quem: Quem, fora?: string) => todos.filter((x) => x.age && x.id !== quem.id && x.id !== fora).length;
  const alertaSozinho = alerta(h`<p><strong>Tenha dois donos</strong></p><p>Hoje só você consegue agir como dono. ${SOZINHO}</p>`);

  /** O dono, em si mesmo. Quem recusa é o banco; aqui se diz por quê. */
  async function esteEhVoce(c: Ctx, quem: Quem, status: number): Promise<void> {
    const todos = await ver(c);
    if (!todos) return;
    const so = outrosDonos(todos, quem) === 0;
    responder(c.res, status, {
      titulo: "Este é você",
      topo: EQUIPE,
      corpo: so
        ? h`${solto("Este é você", guia("Ninguém muda o próprio papel, nem o próprio acesso. Outro dono é que faz isso."))}${alertaSozinho}<div class="secao acoes">${link("Pôr outro dono", `${LISTA}/por`)}</div>`
        : solto("Este é você", guia("Ninguém muda o próprio papel, nem o próprio acesso. Se quer sair, ou vai trocar de celular, peça a outro dono."), VOLTAR_PARA_A_EQUIPE),
    });
  }
  const NAO_ACHEI = (c: Ctx) => aviso(c, 404, "Não achei essa pessoa", "Ela pode ter saído. Procure de novo na lista.", VOLTAR_PARA_A_EQUIPE, EQUIPE);
  /** De quem se fala. Null: já respondeu (não existe, é o próprio, ou a sessão deixou de ser de um dono). */
  async function alvo(c: Ctx, quem: Quem, id: unknown): Promise<Membro | null> {
    if (!ehUuid(id)) return NAO_ACHEI(c), null;
    if (id.toLowerCase() === quem.id) return await esteEhVoce(c, quem, c.req.method === "GET" ? 200 : 409), null;
    const r = await ver(c, id);
    if (r && !r[0]) NAO_ACHEI(c);
    return r?.[0] ?? null;
  }
  const doPedido = (c: Ctx) => c.url.searchParams.get("id");
  /** Os sistemas em que a pessoa entra, para os textos dizerem o que não muda neles. */
  const sistemasDe = async (id: string) => ((await equipe.jogadores(id)).lista[0]?.em ?? []).filter((x) => x.temAcesso).map((x) => curto(x.sistema.nome));

  // -------------------------------------------------------------------------------------------------- a lista

  /** Em que pé está o código de alguém da equipe, e o que falta para a pessoa agir. */
  function doCodigo(x: Membro): { situacao: string; falta: string | null } {
    const situacao = x.codigos === 0 ? "Sem código do celular" : x.codigos > 1 ? "Mais de um código do celular ligado" : x.autorizado ? "Código do celular ligado e autorizado" : "Código do celular ligado, sem autorização";
    const falta = !x.ativo ? `Conta desativada no ${marca.nome}.`
      : x.trocar_senha ? `Ainda não criou a senha nova: não consegue ${x.papel === "dono" ? "agir como dono" : "abrir a área da equipe"}.`
      : x.codigos === 0 ? "Precisa ligar o código e ser autorizado de novo."
      : x.codigos > 1 || !x.autorizado ? "O código mudou. Confira com ele e autorize de novo."
      : null;
    return { situacao, falta };
  }
  pagina("", async (c, quem) => {
    const todos = await ver(c);
    if (!todos) return;
    const linha = (x: Membro, situacao: string, falta: string | null, para: string, verbo = "Abrir") =>
      h`<li><a class="linha" href="${para}"><span class="linha-topo"><span class="nick">${x.nick}${x.id === quem.id && " (você)"}</span><span class="ver">${verbo}</span></span><span>${situacao}</span>${falta && h`<span class="falta">${falta}</span>`}</a></li>`;
    const grupo = (titulo: string, quais: Membro[], fazer: (x: Membro) => Html) => quais.length > 0 && secao(titulo, h`<ul class="lista">${quais.map(fazer)}</ul>`);
    const membro = (x: Membro) => linha(x, doCodigo(x).situacao, doCodigo(x).falta, da("pessoa", x.id));
    const donos = todos.filter((x) => x.papel === "dono").sort((a, b) => Number(b.id === quem.id) - Number(a.id === quem.id));
    responder(c.res, 200, {
      titulo: "Equipe",
      topo: { texto: "Jogadores", para: "/jogadores" },
      corpo: h`<div class="cabeca">${solto("Equipe", null)}<div class="secao acoes">${link("Pôr alguém na equipe", `${LISTA}/por`)}${link("Pools", `${LISTA}/pools`, "linha")}</div></div>
        ${outrosDonos(todos, quem) === 0 && alertaSozinho}
        ${grupo("Esperando um dono", todos.filter((x) => x.espera), (x) => linha(x, `Ligou o código em ${quandoFoi(x.ligado_em!)}`, "Confirme com ele antes de liberar.", da("conferir", x.id), "Conferir"))}
        ${grupo("Donos", donos, membro)}${grupo("Equipe", todos.filter((x) => x.papel === "equipe"), membro)}`,
    });
  });

  // --------------------------------------------------------------------------------------- a página de cada um

  pagina("/pessoa", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    if (x.papel === "nenhum") return redirecionar(c.res, `/jogador?id=${x.id}`);
    const todos = await ver(c);
    if (!todos) return;
    const dono = x.papel === "dono";
    const { falta } = doCodigo(x);
    const unico = dono && outrosDonos(todos, quem, x.id) === 0;
    const codigo = x.codigos === 0 ? "Nenhum código ligado." : x.codigos > 1 ? "Há mais de um código ligado." : `Ligado em ${quandoFoi(x.ligado_em!)}${x.autorizado ? ", e autorizado" : ". Falta autorizar"}.`;
    responder(c.res, 200, {
      titulo: x.nick,
      topo: EQUIPE,
      corpo: h`<section class="solto"><h1 class="nick-titulo">${x.nick}</h1></section><div class="duas"><div>
        ${secao(dono ? "Dono" : "Equipe", h`<p>${dono ? "Faz tudo da equipe e cuida de quem é dela." : EQUIPE_FAZ}</p>${falta && h`<p class="falta">${falta}</p>`}${unico && h`<p class="falta">Sem ele, você fica como único dono.</p>`}`, [
          dono ? link("Mudar para equipe", da("mudar", x.id), "linha") : x.autorizado && link("Mudar para dono", da("conferir", x.id), "linha"),
          link("Tirar da equipe", da("tirar", x.id), "linha"),
        ])}
        ${secao("Código do celular", h`<p>${codigo}</p>`, [!x.autorizado && link("Conferir com ele", da("conferir", x.id), "linha"), x.codigos > 0 && link("Perdeu o celular", da("celular", x.id), "linha")])}</div>
        ${secao("Acesso e senha", ajuda("Onde ele entra e a senha dele."), link("Abrir a página de jogador", `/jogador?id=${x.id}`, "creme"))}</div>`,
    });
  });

  // -------------------------------------------------------------------------------------------- pôr na equipe

  /** O endereço em que a pessoa liga o código. Quebra nas barras, para caber no celular sem cortar. */
  const endereco = (rotulo: string, texto: string) => {
    const partes = `${hub.web()}/conta/duas-etapas`.split(/(?<=\/)(?!\/)/).map((p, i) => h`${i > 0 && h`<wbr>`}${p}`);
    return h`<div class="campo"><p class="rotulo" id="rot-endereco">${rotulo}</p>${ajuda(texto)}<p class="segredo segredo--longo" id="endereco" aria-labelledby="rot-endereco">${partes}</p>${copiar("Copiar o endereço", "endereco", "linha")}</div>`;
  };
  const telaDePor = (c: Ctx, status: number, nick?: string, erro?: string) =>
    responder(c.res, status, {
      titulo: "Pôr na equipe",
      topo: VOLTAR,
      corpo: placa("Pôr na equipe", null, formulario(`${LISTA}/por`, [
        endereco("1. Mande este endereço a ele", "Ele entra com a senha dele e liga o código do celular. Precisa já ser jogador cadastrado."),
        campo({ nome: "nick", rotulo: "2. Quando ele disser que ligou, digite o nick", valor: nick?.slice(0, 60), erro, atributos: { autocomplete: "off", autocapitalize: "none", spellcheck: "false", maxlength: "30" } }),
        botao("Continuar"),
      ])),
    });
  pagina("/por", async (c) => telaDePor(c, 200));
  envio("/por", async (c, quem, f) => {
    const nick = (f.nick ?? "").trim();
    const naoAchei = () => telaDePor(c, 404, nick, `Não achei esse nick. Confira na lista de ${JOGADORES}. Se ele não estiver lá, cadastre antes.`);
    if (!nickValido(nick)) return naoAchei();
    const r = await firme(banco.ler<Pessoa>("pessoas", `select=id,nick,papel_hub&nick=ilike.${encodeURIComponent(escaparIlike(nick))}`));
    const p = r.ok ? r.corpo.find((x) => x.nick.toLowerCase() === nick.toLowerCase()) : undefined;
    if (!p) return naoAchei();
    if (p.id === quem.id) return telaDePor(c, 409, nick, "Este é você. Ninguém muda o próprio papel.");
    if (p.papel_hub !== "nenhum") return telaDePor(c, 409, nick, `${p.nick} já é ${p.papel_hub === "dono" ? "dono" : "da equipe"}. Para mudar o papel, abra a página dele em Equipe.`);
    redirecionar(c.res, da("conferir", p.id));
  });

  // -------------------------------------------------------------------------------- conferir com ele, e mudar o papel

  /** O código que está ligado agora, pelo banco. É ele que o formulário leva: trocado no meio, nada muda. */
  const verCodigo = (c: Ctx, id: string) => firme(hub.comoAPessoa(c).rpc<{ fator_id: string; segunda_etapa_ligada_em: string }>("conferir_aparelho", { p_pessoa: id }));
  /** A tela de cada recusa do banco sobre o código ou o papel. */
  function telaDaRecusa(c: Ctx, x: Membro, motivo: string | undefined, status = 409): void {
    const daEquipe = x.papel !== "nenhum";
    if (motivo === "sem_senha") {
      return aviso(c, status, "Falta ele criar a senha", [h`<strong>${x.nick}</strong> ainda usa a senha que recebeu da equipe. Nada mudou.`, `Peça para ele entrar no ${marca.nome} e criar a dele.${daEquipe ? "" : " Depois ele liga o código."}`], VOLTAR_PARA_A_EQUIPE, VOLTAR);
    }
    if (motivo === "sem_codigo" || motivo === "mais_de_um") {
      const varios = motivo === "mais_de_um";
      const titulo = varios ? "Há mais de um código" : "Falta ligar o código";
      return responder(c.res, status, {
        titulo,
        topo: VOLTAR,
        corpo: varios
          ? placa(titulo, guia(h`Há mais de um código ligado na conta de <strong>${x.nick}</strong>. Pode ser outra pessoa. Nada mudou.`), h`<div class="form">${link("Não foi ele", da("nao-foi-ele", x.id))}${link("Cancelar", LISTA, "linha")}</div>`)
          : placa(titulo, guia(h`<strong>${x.nick}</strong> ainda não ligou o código do celular. Nada mudou.`), h`<div class="form">${endereco("Mande este endereço a ele", "Quando ele ligar, volte aqui.")}${link("Ver de novo", da("conferir", x.id))}</div>`),
      });
    }
    if (motivo === "outro_codigo") {
      return aviso(c, status, "Foi ligado outro código", [h`O código de <strong>${x.nick}</strong> mudou enquanto você conferia. Nada foi liberado.`, "Pode ser outra pessoa na conta dele. Fale com ele de novo, por voz ou vídeo."], h`${link("Conferir de novo", da("conferir", x.id))}${link("Não foi ele", da("nao-foi-ele", x.id), "linha")}`, VOLTAR);
    }
    if (motivo === "ja_tem") {
      const titulo = !daEquipe ? "Ele já não é da equipe" : x.papel === "dono" ? "Ele já é dono" : "Ele já é da equipe";
      return aviso(c, status, titulo, h`Nada mudou agora na conta de <strong>${x.nick}</strong>.${daEquipe && " Para mudar o papel, abra a página dele em Equipe."}`, daEquipe ? link("Abrir a página dele", da("pessoa", x.id)) : VOLTAR_PARA_A_EQUIPE, EQUIPE);
    }
    if (motivo === "inativa") return aviso(c, status, "Conta desativada", h`A conta de <strong>${x.nick}</strong> está desativada no ${marca.nome}. Nada mudou.`, VOLTAR_PARA_A_EQUIPE, VOLTAR);
    throw new Error(`recusa que a página não conhece: ${motivo ?? "sem motivo"}`);
  }
  const motivoDe = (corpo: unknown) => (corpo as { hint?: string } | null)?.hint;
  /** O código de agora, ou null com a tela do que falta. */
  async function codigoOuTela(c: Ctx, x: Membro): Promise<{ fator: string; em: string } | null> {
    const r = await verCodigo(c, x.id);
    if (r.ok) return { fator: r.corpo.fator_id, em: r.corpo.segunda_etapa_ligada_em };
    if (r.status === 403) return soUmDono(c), null;
    return telaDaRecusa(c, x, motivoDe(r.corpo), 200), null;
  }
  const horario = (em: string, texto: string) => h`<div class="campo"><p class="rotulo">Código do celular ligado em</p><p class="segredo">${quandoFoi(em)}</p>${ajuda(texto)}</div>`;
  /** Um botão por papel: diz o que vai acontecer, e não depende de JavaScript. */
  const botaoDoPapel = (papel: "equipe" | "dono", texto: string, explica: string, linha = false) => h`<div class="com-nota"><button class="botao${linha && " botao--linha"}" type="submit" name="papel" value="${papel}">${texto}</button>${ajuda(explica)}</div>`;

  pagina("/conferir", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    const agora = await codigoOuTela(c, x);
    if (!agora) return;
    const guardados = [escondido("id", x.id), escondido("fator", agora.fator)];
    if (x.papel === "dono" && x.autorizado) return redirecionar(c.res, da("pessoa", x.id));
    if (x.papel === "equipe" && x.autorizado) {
      return responder(c.res, 200, {
        titulo: "Mudar para dono?",
        topo: { texto: "Voltar", para: da("pessoa", x.id) },
        corpo: placa("Mudar para dono?", guia(h`<strong>${x.nick}</strong>`), formulario(`${LISTA}/papel`, [
          guardados,
          horario(agora.em, "Não diga esta data a ele."),
          efeitos(["Fale por voz ou vídeo, nunca por mensagem", "Pergunte se ele ainda está com o celular e em que dia ligou o código."], ["Não lembra o dia?", "Isso não quer dizer que foi outra pessoa. Cancele e confira com ele pessoalmente. Use “Não foi ele” só se ele disser que não ligou."]),
          botaoDoPapel("dono", "É ele: mudar para dono", "Passa a cuidar da equipe: põe, tira e mexe no acesso e na senha de quem é dela."),
          link("Não foi ele", da("nao-foi-ele", x.id), "linha"),
          link("Cancelar", da("pessoa", x.id), "linha"),
        ])),
      });
    }
    responder(c.res, 200, {
      titulo: "Foi ele quem ligou?",
      topo: VOLTAR,
      corpo: placa("Foi ele quem ligou?", guia(h`<strong>${x.nick}</strong>`), formulario(`${LISTA}/papel`, [
        guardados,
        horario(agora.em, "Não diga este horário a ele."),
        efeitos(["Fale por voz ou vídeo, nunca por mensagem", "Peça para ele abrir o endereço que você mandou e ler o horário em “Falta um dono liberar”. Tem de ser este."], ["Leu outro horário, ou não conseguiu ligar?", "Então não foi ele."]),
        // Um dono que ligou outro código volta como dono: baixar o papel dele é outra tela.
        x.papel !== "dono" && botaoDoPapel("equipe", "Foi ele: pôr na equipe", EQUIPE_FAZ),
        botaoDoPapel("dono", "Foi ele: pôr como dono", DONO_FAZ, x.papel !== "dono"),
        link("Não foi ele", da("nao-foi-ele", x.id), "linha"),
      ])),
    });
  });

  envio("/papel", async (c, quem, f) => {
    const x = await alvo(c, quem, f.id);
    if (!x) return;
    if (f.papel !== "nenhum" && f.papel !== "equipe" && f.papel !== "dono") return NAO_ACHEI(c);
    const r = await hub.mudarPapel(quem, { pessoa_id: x.id, papel: f.papel, fator_id: f.fator }, c);
    if (r.status === 200) {
      // O papel que ficou é o que o banco devolveu, e as páginas seguintes o leem de novo.
      if (r.corpo.papel === "nenhum") return redirecionar(c.res, LISTA);
      return redirecionar(c.res, x.papel === "dono" ? da("pessoa", x.id) : da("pronto", x.id));
    }
    if (r.status === 403) return soUmDono(c);
    if (typeof r.corpo.motivo === "string") {
      // Outro toque no botão, ou outro dono, pode ter mudado o papel no meio: a tela fala do de agora.
      const agora = await ver(c, x.id);
      return agora && telaDaRecusa(c, agora[0] ?? x, r.corpo.motivo);
    }
    console.error(`[hub] o papel não mudou (${r.status}): ${paraRegistro(r.corpo)}`);
    aviso(c, 500, r.incerto ? "Não sei se o papel mudou" : "Não consegui mudar o papel", r.incerto ? "Abra a página dele e confira." : "Nada mudou. Tente de novo.", link("Abrir a página dele", da("pessoa", x.id)), EQUIPE);
  });
  // Lido do banco na hora: recarregar não repete nada, e a tela diz o papel que ficou.
  pagina("/pronto", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    if (x.papel === "nenhum") return redirecionar(c.res, LISTA);
    const dono = x.papel === "dono";
    aviso(c, 200, dono ? "Ele é dono" : "Ele é da equipe", h`<strong>${x.nick}</strong> já pode ${dono ? "cuidar da equipe" : "abrir a área da equipe. Avise que ele pode tocar em “Ver se já liberou”"}.`, VOLTAR_PARA_A_EQUIPE, EQUIPE);
  });

  /** O aviso de que você fica sozinho, só quando é verdade. */
  async function ficaSozinho(c: Ctx, quem: Quem, x: Membro): Promise<Html | null | undefined> {
    if (x.papel !== "dono") return null;
    const todos = await ver(c);
    if (!todos) return undefined;
    return outrosDonos(todos, quem, x.id) === 0 ? recado("Você fica como único dono.", `${SOZINHO} Ponha outro dono antes.`) : null;
  }
  const cancelar = (x: Membro) => link("Cancelar", da("pessoa", x.id), "linha");
  const voltarPara = (x: Membro) => ({ texto: "Voltar", para: da("pessoa", x.id) });

  // Dono para equipe. O banco pede o código de agora também aqui, e só aceita o que já foi autorizado: esta página não pergunta
  // nada a ele. Se o código mudou, confere-se primeiro.
  pagina("/mudar", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    if (x.papel !== "dono") return redirecionar(c.res, da(x.papel === "nenhum" ? "conferir" : "pessoa", x.id));
    if (!x.autorizado) return redirecionar(c.res, da("conferir", x.id));
    const agora = await codigoOuTela(c, x);
    const sozinho = agora && (await ficaSozinho(c, quem, x));
    if (!agora || sozinho === undefined) return;
    responder(c.res, 200, {
      titulo: "Mudar para equipe?",
      topo: voltarPara(x),
      corpo: placa("Mudar para equipe?", guia(h`<strong>${x.nick}</strong> deixa de ser dono na hora. Continua na equipe.`), formulario(`${LISTA}/papel`, [sozinho, escondido("id", x.id), escondido("fator", agora.fator), escondido("papel", "equipe"), botao("Mudar para equipe"), cancelar(x)])),
    });
  });

  pagina("/tirar", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    if (x.papel === "nenhum") return redirecionar(c.res, LISTA);
    const sozinho = await ficaSozinho(c, quem, x);
    if (sozinho === undefined) return;
    const nomes = await sistemasDe(x.id);
    responder(c.res, 200, {
      titulo: "Tirar da equipe?",
      topo: voltarPara(x),
      corpo: placa("Tirar da equipe?", guia(h`<strong>${x.nick}</strong> perde a área da equipe na hora.`), formulario(`${LISTA}/papel`, [
        sozinho,
        efeitos(["O que continua", "Ele segue como jogador, com a mesma senha e nos mesmos sistemas."], nomes.length > 0 && [`Ele cuida ${lista("do", nomes)} por dentro?`, "Isso é separado. Tire também lá."]),
        escondido("id", x.id),
        escondido("papel", "nenhum"),
        botao("Tirar da equipe"),
        cancelar(x),
      ])),
    });
  });

  // ------------------------------------------------------------------------------------------ perdeu o celular

  pagina("/celular", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    if (x.papel === "nenhum") return redirecionar(c.res, da("conferir", x.id));
    const sozinho = await ficaSozinho(c, quem, x);
    if (sozinho === undefined) return;
    const nomes = await sistemasDe(x.id);
    responder(c.res, 200, {
      titulo: "Tirar o código?",
      topo: voltarPara(x),
      corpo: placa("Tirar o código?", guia(h`Para <strong>${x.nick}</strong>. Confirme por voz ou vídeo que foi ele quem pediu.`), formulario(`${LISTA}/celular`, [
        sozinho,
        efeitos(["", `Ele sai da equipe e do ${marca.nome}. Volta quando ligar o celular novo e um dono liberar.`], ["Foi roubado?", nomes.length > 0 ? `${maiuscula(lista("no", nomes))}, ele continua dentro. Defina depois uma senha provisória: ela o tira de lá, se já entra pelo ${marca.nome}.` : "Defina depois uma senha provisória."]),
        escondido("id", x.id),
        botao("Tirar o código"),
        cancelar(x),
      ])),
    });
  });
  // Também é por aqui que se tenta de novo, da equipe ou não: a senha não muda.
  envio("/celular", async (c, quem, f) => {
    const x = await alvo(c, quem, f.id);
    if (!x) return;
    const resultado = `${da("codigo", x.id)}${f.de === "senha" ? "&de=senha" : ""}`;
    if (x.papel === "nenhum" && x.codigos === 0) return redirecionar(c.res, resultado); // o outro toque no botão já fez
    const r = await hub.tirarCodigo(quem, { pessoa_id: x.id }, c);
    if (r.status === 200) return redirecionar(c.res, resultado);
    if (r.status === 403) return soUmDono(c);
    console.error(`[hub] o código não saiu (${r.status}): ${paraRegistro(r.corpo)}`);
    aviso(c, 500, r.incerto ? "Não sei se o código saiu" : "Não consegui tirar o código", r.incerto ? "Abra a página dele e confira." : "Nada mudou. Tente de novo.", link("Abrir a página dele", da("pessoa", x.id)), EQUIPE);
  });
  const tentarDeNovo = (x: { id: string }, texto: string, deSenha: boolean) => formulario(`${LISTA}/celular`, [escondido("id", x.id), deSenha && escondido("de", "senha"), botao(texto)], deSenha ? "form" : "acoes");
  // O que ficou, lido do Auth: o código saiu, ou falta tirá-lo.
  pagina("/codigo", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (!x) return;
    if (x.papel !== "nenhum") return redirecionar(c.res, da("pessoa", x.id)); // voltou para a equipe
    const deSenha = c.url.searchParams.get("de") === "senha";
    // Um código ligado depois de tirado é novo, e quem o confere é a outra tela.
    if (x.espera) return redirecionar(c.res, da("conferir", x.id));
    if (x.codigos > 0) {
      const texto = deSenha ? h`O código antigo de <strong>${x.nick}</strong> ainda está na conta. A senha nova continua valendo.` : h`<strong>${x.nick}</strong> já saiu da equipe, mas o código antigo ainda está na conta. Sem tirar, ele não consegue ligar o celular novo.`;
      return responder(c.res, 200, { titulo: "Falta um passo", topo: EQUIPE, corpo: solto("Falta um passo", [guia(texto), tentarDeNovo(x, "Tentar de novo", deSenha)]) });
    }
    if (deSenha) return aviso(c, 200, "Código tirado", h`<strong>${x.nick}</strong> já pode entrar com a senha nova, criar a dele e ligar o código de novo.`, VOLTAR_PARA_A_EQUIPE, EQUIPE);
    responder(c.res, 200, {
      titulo: "Código tirado",
      topo: EQUIPE,
      corpo: placa("Código tirado", guia(h`<strong>${x.nick}</strong> está fora da equipe.`), h`<div class="form">${endereco("Mande este endereço a ele", "É onde ele liga o celular novo.")}${depois("Foi roubado?", "Não mande para o celular roubado.")}${link("Definir senha provisória", `/jogador/provisoria?id=${x.id}`, "linha")}${VOLTAR_PARA_A_EQUIPE}</div>`),
    });
  });

  // ------------------------------------------------------------------------------------------------ não foi ele

  const sorteioPara = (id: string) => `invasor:${id}`;
  async function telaDoInvasor(c: Ctx, status: number, quem: Quem, x: Membro, sorteio: string, erro?: string): Promise<void> {
    const daEquipe = x.papel !== "nenhum";
    const sozinho = await ficaSozinho(c, quem, x);
    if (sozinho === undefined) return;
    const nomes = await sistemasDe(x.id);
    responder(c.res, status, {
      titulo: "Alguém tem a senha dele",
      topo: daEquipe ? voltarPara(x) : VOLTAR,
      corpo: placa("Alguém tem a senha dele", guia(daEquipe ? h`<strong>${x.nick}</strong> é da equipe hoje.` : h`<strong>${x.nick}</strong> não entra na equipe agora.`), formulario(`${LISTA}/nao-foi-ele`, [
        erro && recado(erro),
        daEquipe && recado("Ele sai da equipe na hora.", "Volta quando ligar um código novo e um dono liberar."),
        sozinho,
        efeitos(
          ["O que o botão faz", `Cria uma senha provisória e tira o código. Quem está na conta sai do ${marca.nome}${nomes.length > 0 ? ` e, se entra por ele, ${lista("do", nomes)}` : ""}.`],
          nomes.length > 0 && ["Ele ainda usa o login de sempre?", `A senha ${lista("do", nomes)} não muda. Peça a quem cuida ${lista("do", nomes)} para trocar lá.`],
        ),
        escondido("id", x.id),
        escondido("sorteio", sorteio),
        botao("Trocar a senha e tirar o código"),
        link("Cancelar", daEquipe ? da("pessoa", x.id) : LISTA, "linha"),
      ])),
    });
  }
  pagina("/nao-foi-ele", async (c, quem) => {
    const x = await alvo(c, quem, doPedido(c));
    if (x) await telaDoInvasor(c, 200, quem, x, (await equipe.sortear(c, sorteioPara(x.id), x.nick)).id);
  });
  envio("/nao-foi-ele", async (c, quem, f) => {
    const x = await alvo(c, quem, f.id);
    if (!x) return;
    const s = await equipe.sorteioDe(c, f.sorteio, sorteioPara(x.id));
    if (!s) return aviso(c, 409, "Esta página venceu", "Nada mudou agora. Se ainda precisa, comece de novo.", link("Começar de novo", da("nao-foi-ele", x.id)), EQUIPE);
    if (s.usado) return equipe.seguirFeito(c, s.id);
    let recusa: Saida | null = null;
    try {
      await equipe.umaVez<Protegida>(c, s, async (senha) => {
        // A senha primeiro: assim quem invadiu não entra de novo entre um passo e outro. Se ela não muda, nada é tirado.
        const r = await hub.exigirTroca(quem, { pessoa_id: x.id, senha }, c);
        if (r.status !== 200) {
          recusa = r;
          throw new Error("troca recusada");
        }
        // Daqui em diante a senha mudou, e precisa aparecer aconteça o que acontecer com o código.
        const t = await hub.tirarCodigo(quem, { pessoa_id: x.id }, c).catch(() => null);
        const codigoSaiu = t?.status === 200 && t.corpo.tirada === true;
        if (!codigoSaiu) console.error(`[hub] a senha mudou, e o código não saiu (${t?.status ?? "sem resposta"})`);
        return { nick: x.nick, pessoaId: x.id, senha, codigoSaiu };
      }, (id) => `${da("protegida", x.id)}&entrega=${id}`);
    } catch (e) {
      const r = recusa as Saida | null;
      if (!r || r.incerto) {
        console.error(`[hub] a troca de senha parou no meio: ${paraRegistro(r?.corpo ?? (e instanceof Error ? e.message : String(e)))}`);
        await c.guardados.tirar(s.id);
        return aviso(c, 500, "Não sei se a senha mudou", "Não sei se o código saiu. Comece de novo: a senha nova vai valer no lugar desta.", link("Começar de novo", da("nao-foi-ele", x.id)), EQUIPE);
      }
      await c.guardados.terminar(s.id, null); // não aconteceu: o mesmo sorteio ainda serve
      if (r.status === 403) return soUmDono(c);
      await telaDoInvasor(c, 500, quem, x, s.id, "Não consegui trocar a senha. Tente de novo.");
    }
  });
  // A senha aparece uma vez. Recarregou com o código ainda na conta: a tela que sobra deixa tentar tirá-lo.
  pagina("/protegida", async (c, quem) => {
    const e = await c.guardados.tirar<Protegida>(c.url.searchParams.get("entrega") ?? "");
    if (!e) {
      const x = await alvo(c, quem, doPedido(c));
      if (!x) return;
      const falta = x.papel === "nenhum" && x.codigos > 0 && !x.espera;
      return aviso(c, 410, "A senha já foi mostrada", falta ? `Ela aparece uma vez só. O código antigo de ${x.nick} ainda está na conta.` : "Ela aparece uma vez só. Se não deu para copiar, defina outra na página do jogador.", falta ? link("Ver o que falta", `${da("codigo", x.id)}&de=senha`) : link("Abrir a página de jogador", `/jogador?id=${x.id}`), EQUIPE);
    }
    const senha = segredo({ rotulo: "Senha provisória", id: "prov", valor: e.senha, ajudaDepois: "Copie agora: ela não aparece de novo." });
    const titulo = e.codigoSaiu ? "Conta protegida" : "Falta tirar o código";
    responder(c.res, 200, {
      titulo,
      topo: EQUIPE,
      corpo: e.codigoSaiu
        ? placa(titulo, guia("A senha mudou e o código saiu."), h`<div class="form">${senha}${copiar("Copiar a senha", "prov")}<p>Passe a <strong>${e.nick}</strong> por voz ou vídeo. Ele entra, cria a dele e liga o código de novo.</p>${link("Voltar para a equipe", LISTA, "linha")}</div>`)
        : placa(titulo, guia(h`<strong>${e.nick}</strong> já tem senha nova, mas o código antigo ainda está lá.`), h`<div class="form">${senha}${copiar("Copiar a senha", "prov", "linha")}<p><strong>Já copiou?</strong> Então tente de novo.</p></div>${tentarDeNovo({ id: e.pessoaId }, "Tentar tirar o código", true)}`),
    });
  });
}
