// As peças das páginas: cabeçalho, bloco creme, campo, botão e aviso. Visual em recursos/estilo.css.
//
// Texto e HTML não se misturam: tudo o que entra num h`...` é escapado, menos o que já saiu de outro h`...`. Nenhuma peça
// aceita HTML em texto comum, então o que a pessoa digitou não tem por onde virar marcação.
import { marca } from "./marca.ts";
import type { ErroGeral, Resposta } from "./mini.ts";

const escapar = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

export class Html {
  constructor(readonly cru: string) {}
}
type Pedaco = Html | string | number | false | null | undefined | readonly Pedaco[];
const juntar = (p: Pedaco): string => (p instanceof Html ? p.cru : Array.isArray(p) ? p.map(juntar).join("") : p === false || p === null || p === undefined ? "" : escapar(String(p)));
export const h = (partes: TemplateStringsArray, ...valores: Pedaco[]) => new Html(partes.reduce((t, parte, i) => t + juntar(valores[i - 1]) + parte));

// --------------------------------------------------------------------------------------------------- textos

export const EQUIPE = `a equipe do ${marca.time}`;
/** "Exemplo Treino" vira "Treino", quando o nome completo já apareceu na tela. */
export const curto = (sistema: string) => (sistema.startsWith(`${marca.time} `) && sistema.length > marca.time.length + 1 ? sistema.slice(marca.time.length + 1) : sistema);
/** "no A", "no A e no B", "no A, no B e no C". */
export function lista(antes: string, nomes: string[]): string {
  const partes = nomes.map((n) => `${antes} ${n}`);
  return partes.length < 2 ? partes.join("") : `${partes.slice(0, -1).join(", ")} e ${partes.at(-1)}`;
}
/** "26/12/2026, às 14h05", na hora de Brasília. */
export function quandoFoi(iso: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year}, às ${p.hour}h${p.minute}`;
}

// ---------------------------------------------------------------------------------------------------- peças

const NAIPES = [
  ["p", "M10 1.6 17.6 9.8A4.3 4.3 0 0 1 11 14.4L12.6 18.4H7.4L9 14.4A4.3 4.3 0 0 1 2.4 9.8Z"],
  ["v", "M10 18.2 2.3 9.7A4.5 4.5 0 0 1 10 4.3 4.5 4.5 0 0 1 17.7 9.7Z"],
  ["p", "M10 1.6A4 4 0 0 1 13.2 8 4 4 0 1 1 11.2 14.2L12.6 18.4H7.4L8.8 14.2A4 4 0 1 1 6.8 8 4 4 0 0 1 10 1.6Z"],
  ["v", "M10 1.4 17 10 10 18.6 3 10Z"],
] as const;
export const naipes = (classe = "naipes") => h`<svg class="${classe}" viewBox="0.5 1 19 78" aria-hidden="true">${NAIPES.map(([c, d], i) => h`<path class="${c}" transform="translate(0 ${i * 20})" d="${d}"/>`)}</svg>`;
export const espera = h`<div class="espera" aria-hidden="true">${NAIPES.map(([c, d]) => h`<svg viewBox="1 0 18 20"><path class="${c}" d="${d}"/></svg>`)}</div>`;

export const guia = (t: Pedaco) => h`<p class="guia">${t}</p>`;
/** Por que não deu, num aviso. */
export const motivo = (t: Pedaco) => h`<p class="guia" id="erro">${t}</p>`;
export const ajuda = (t: Pedaco) => h`<p class="ajuda">${t}</p>`;
/** Uma pergunta em negrito e a resposta embaixo, depois do formulário. */
export const depois = (pergunta: string, resposta: string) => h`<p class="depois"><strong>${pergunta}</strong> ${resposta}</p>`;

export type EstiloDoBotao = "" | "creme" | "linha";
const classeDoBotao = (estilo: EstiloDoBotao) => (estilo ? `botao botao--${estilo}` : "botao");
export const botao = (t: string, estilo: EstiloDoBotao = "") => h`<button class="${classeDoBotao(estilo)}" type="submit">${t}</button>`;
export const link = (t: Pedaco, para: string, estilo: EstiloDoBotao = "") => h`<a class="${classeDoBotao(estilo)}" href="${para}">${t}</a>`;

export interface Campo {
  /** O nome com que o valor chega ao servidor. É também o id, a não ser que se diga outro. */
  nome: string;
  id?: string;
  rotulo: string;
  tipo?: "text" | "password";
  ajuda?: string;
  /** O que há de errado neste campo. Fica ligado a ele, e o foco vem para cá. Uma página tem um erro só. */
  erro?: string;
  /** Este campo tem a ver com o erro mostrado noutro lugar da página (o recado do formulário). */
  noErro?: boolean;
  /** Recebe o foco ao abrir. Só depois de um erro: ao abrir a página, o teclado do celular taparia o texto. */
  foco?: boolean;
  /** Senha nunca volta preenchida. */
  valor?: string;
  classe?: string;
  /** Pode ficar vazio. */
  opcional?: boolean;
  /** Atributos do campo: autocomplete, inputmode... */
  atributos?: Record<string, string>;
}
export function campo(c: Campo): Html {
  const id = c.id ?? c.nome;
  const tipo = c.tipo ?? "text";
  const descricao = [c.ajuda && `${id}-ajuda`, (c.erro || c.noErro) && "erro"].filter(Boolean).join(" ");
  const atributos = Object.entries(c.atributos ?? {}).map(([k, v]) => h` ${k}="${v}"`);
  return h`<div class="campo${c.classe ? ` ${c.classe}` : ""}${c.erro ? " com-erro" : ""}"><label for="${id}">${c.rotulo}</label>
    ${c.ajuda && h`<p class="ajuda" id="${id}-ajuda">${c.ajuda}</p>`}<div class="caixa"><input id="${id}" name="${c.nome}" type="${tipo}"${tipo !== "password" && c.valor ? h` value="${c.valor}"` : ""}${atributos}${!c.opcional && h` required`}${descricao ? h` aria-describedby="${descricao}"` : ""}${c.erro || c.noErro ? h` aria-invalid="true"` : ""}${c.erro || c.foco ? h` autofocus` : ""}>${
      tipo === "password" && h`<button type="button" hidden data-mostrar="${id}" aria-label="Mostrar ${c.rotulo.toLowerCase()}">Mostrar</button>`
    }</div>${c.erro && h`<p class="erro" id="erro">${c.erro}</p>`}</div>`;
}
export const campoDoNick = (c: Partial<Campo> = {}) => campo({ nome: "nick", rotulo: "Nick", atributos: { autocomplete: "username", autocapitalize: "none", autocorrect: "off", spellcheck: "false", enterkeyhint: "next" }, ...c });
export const campoDeSenha = (c: Partial<Campo> & { auto: "current-password" | "new-password"; ultimo?: boolean }) => {
  const { auto, ultimo, ...resto } = c;
  return campo({ nome: "senha", rotulo: "Senha", tipo: "password", atributos: { autocomplete: auto, autocapitalize: "none", spellcheck: "false", ...(ultimo ? { enterkeyhint: "go" } : {}) }, ...resto });
};
export const campoDaSenhaNova = (c: Partial<Campo> = {}) => campoDeSenha({ id: "nova", rotulo: "Senha nova", auto: "new-password", ajuda: "Pelo menos 8 caracteres. Três ou quatro palavras sem ligação entre si funcionam bem. Não use uma senha que você já usa.", ...c });
/** Quem cola "123 456" não perde número: o campo deixa passar, e quem tira os espaços é o servidor (semEspacos). */
export const campoDoCodigo = (rotulo: string, erro?: string) => campo({ nome: "codigo", rotulo, erro, classe: "codigo", atributos: { inputmode: "numeric", autocomplete: "one-time-code", maxlength: "20" } });
export const semEspacos = (codigo: string | undefined) => (codigo ?? "").replace(/\s/g, "");

/** Um valor para copiar: a senha sorteada ou a chave do celular. */
export const segredo = (s: { rotulo: string; id: string; valor: string; ajuda?: string; ajudaDepois?: string; depois?: Pedaco }) => h`<div class="campo"><p class="rotulo" id="rot-${s.id}">${s.rotulo}</p>${s.ajuda && ajuda(s.ajuda)}<p class="segredo" id="${s.id}" aria-labelledby="rot-${s.id}">${s.valor}</p>${s.ajudaDepois && ajuda(s.ajudaDepois)}${s.depois}</div>`;
/** Copia o texto de outro elemento. Só com JavaScript: sem ele o botão nem aparece, e a pessoa seleciona o texto. */
export const copiar = (t: string, de: string, estilo: EstiloDoBotao = "") => h`<button class="${classeDoBotao(estilo)}" type="button" hidden data-copiar="${de}">${t}</button>`;
/** Uma opção de marcar: a linha inteira é clicável. */
export const opcao = (o: { tipo: "checkbox" | "radio"; nome: string; valor: string; texto: string; marcada?: boolean }) => h`<label class="opcao"><input type="${o.tipo}" name="${o.nome}" value="${o.valor}"${o.marcada && h` checked`}>${o.texto}</label>`;

/** Quem confere é o servidor (novalidate): o erro sai com o desenho da página, no idioma dela. */
export const formulario = (acao: string, miolo: Pedaco, classe = "form") => h`<form class="${classe}" method="post" action="${acao}" novalidate>${miolo}</form>`;
export const escondido = (nome: string, valor: string) => h`<input type="hidden" name="${nome}" value="${valor}">`;
/** O erro do formulário inteiro, quando não é de um campo só. */
export const recado = (titulo: string, texto?: string) => h`<div class="recado" role="alert"><p id="erro">${titulo}</p>${texto && h`<p>${texto}</p>`}</div>`;

/** O bloco creme: o lugar onde a pessoa faz alguma coisa. `cabeca` é o que vem depois do título. */
export const placa = (titulo: string, cabeca: Pedaco, miolo: Pedaco, grande = false) => h`<section class="placa placa--dupla"><div class="com-naipes"><h1 class="titulo${grande ? "" : " titulo--medio"}">${titulo}</h1>${cabeca}${naipes()}</div>${miolo}</section>`;
/** Texto no preto: aviso e leitura. */
export const solto = (titulo: string, miolo: Pedaco, acoes?: Pedaco) => h`<section class="solto"><h1 class="titulo titulo--medio">${titulo}</h1>${miolo}${acoes && h`<div class="acoes">${acoes}</div>`}</section>`;
export const secao = (titulo: string, miolo: Pedaco, acoes?: Pedaco) => h`<section class="secao"><h2>${titulo}</h2>${miolo}${acoes && h`<div class="acoes">${acoes}</div>`}</section>`;
/** O que um botão vai fazer, em pares de título e texto. Sem título, só o texto. */
export const efeitos = (...pares: ([titulo: string, texto: string] | false)[]) => h`<div class="efeitos">${pares.map((p) => p && h`<p>${p[0] && h`<strong>${p[0]}</strong>`}${p[1]}</p>`)}</div>`;
export const alerta = (miolo: Pedaco) => h`<section class="alerta" id="alerta" role="note">${miolo}</section>`;

// --------------------------------------------------------------------------------------------------- página

export interface Pagina {
  titulo: string;
  corpo: Html;
  /** O link do canto de cima. */
  topo?: { texto: string; para: string } | null;
  /** Leva a pessoa a outro endereço assim que a página aparece, sem JavaScript. */
  seguirPara?: string;
  /** Tela que mora num sistema: cinza, sem marca, com este nome na faixa. O visual final é o do próprio sistema. */
  esboco?: string;
}

export function responder(res: Resposta, status: number, p: Pagina): void {
  const cabecalho = h`<header class="topo"><a class="marca" href="${marca.portal ?? "/"}" aria-label="${marca.nome}, início"><img src="/recursos/${marca.logo.arquivo}" alt="" width="${marca.logo.largura}" height="${marca.logo.altura}"><span aria-hidden="true">${marca.letreiro}</span></a>${p.topo && h`<a class="topo-link" href="${p.topo.para}">${p.topo.texto}</a>`}</header>`;
  const documento = h`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content">
<meta name="robots" content="noindex, nofollow"><meta name="theme-color" content="${p.esboco ? "#c9c9c9" : "#050505"}">${p.seguirPara && h`
<meta http-equiv="refresh" content="0;url=${p.seguirPara}">`}
<title>${p.titulo} | ${p.esboco ?? marca.nome}</title>
<link rel="icon" href="/recursos/${marca.icone}"><link rel="stylesheet" href="/recursos/estilo.css"><script src="/recursos/tela.js" defer></script></head>
<body${p.esboco && h` class="esboco"`}><div class="pagina">${p.esboco ? h`<p class="faixa">Esboço. O visual final desta tela é o do ${curto(p.esboco)}.</p>` : cabecalho}<main>${p.corpo}</main></div></body></html>
`;
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(documento.cru);
}

const ERROS_GERAIS: Record<ErroGeral, [titulo: string, texto: string]> = {
  400: ["Endereço inválido", "Confira o endereço e tente de novo."],
  403: ["Envio recusado", "Ele veio de outro endereço. Abra a página por aqui e tente de novo."],
  404: ["Página não encontrada", "Confira o endereço ou volte ao início."],
  500: ["Algo falhou aqui", "Espere um minuto e tente de novo."],
  503: ["Não consegui agora", "Espere um minuto e tente de novo."],
};
/** A página dos erros que nenhuma tela trata. `esboco`: o nome do sistema, quando o erro é dele. */
export const paginaDeErro = (esboco?: string) => (res: Resposta, status: ErroGeral) => {
  const [titulo, texto] = ERROS_GERAIS[status];
  const inicio = link("Voltar ao início", "/");
  responder(res, status, { titulo, esboco, corpo: esboco ? h`<h1>${titulo}</h1>${motivo(texto)}<div class="acoes">${inicio}</div>` : solto(titulo, motivo(texto), inicio) });
};
