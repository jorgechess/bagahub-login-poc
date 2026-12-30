// As telas do dono para a pool e o nick: a de cada pessoa, a lista de pools com o par de cada uma nos sistemas, e "Trazer", a
// cópia inicial de quem já entrava pelo Hub.
//
// A tela nunca é a trava: quem confere se a sessão é de um dono, se a pessoa não é ele mesmo, se o nick está livre e se nada mudou
// desde que a página abriu é o banco (migração 20270101000001_pool_e_nick.sql). O que só este servidor faz é PERGUNTAR aos
// sistemas antes de trocar um nick; a última palavra continua sendo do índice único de cada um.
import { createHash } from "node:crypto";
import type { Sistema } from "../config.ts";
import { ehUuid, nickValido } from "../lib/regras.ts";
import { paraRegistro } from "../lib/limpeza.ts";
import type { PecasDoHub, Quem } from "./equipe.ts";
import { firme, semLancar } from "./firme.ts";
import type { Saida, SistemaDoCadastro } from "./hub.ts";
import { marca } from "./marca.ts";
import { redirecionar, type Ctx } from "./mini.ts";
import { ajuda, botao, campo, curto, efeitos, escondido, formulario, guia, h, link, lista, opcao, placa, recado, responder, secao, solto, type Html } from "./pagina.ts";

type Tela = (nome: string, fazer: (c: Ctx, quem: Quem) => Promise<unknown>) => void;
type Envio = (nome: string, fazer: (c: Ctx, quem: Quem, f: Record<string, string>) => Promise<unknown>) => void;
export interface PecasDoDono {
  /** Só abrem para um dono, nesta sessão e agora. */
  pagina: Tela;
  envio: Envio;
  soUmDono: (c: Ctx) => void;
}

/** Uma pessoa, como public.ver_cadastro a mostra a um dono. */
interface Cadastro {
  id: string;
  nick: string;
  versao: number;
  /** Já entrou pelo Hub. Antes disso, quem manda é o sistema dela. */
  liberado: boolean;
  nick_manda: boolean;
  pool_manda: boolean;
  pool_id: number | null;
  pool: string | null;
  /** Falso: a pool veio do sistema, e nenhum dono a escolheu ainda. */
  pool_por_dono: boolean;
  sistemas: { id: Sistema; conta: string; entrou: boolean; ref: string | null; chegou: boolean; situacao: string | null }[];
}
interface Pool {
  id: number;
  nome: string;
  ativa: boolean;
  pessoas: number;
  pares: Partial<Record<Sistema, string>>;
}
interface PoolDeLa {
  ref: string;
  nome: string;
}
/** O que um sistema diz de uma conta dele. */
interface DeLa {
  virou: boolean;
  usa: boolean;
  usa_pool: boolean;
  nick: string | null;
  pool: string | null;
  aceita?: string;
}
interface PorTrazer {
  pessoa_id: string;
  nick: string;
  sistema_id: Sistema;
  conta_ref: string;
  pool_manda: boolean;
  nick_manda: boolean;
}

const RAIZ = "/equipe-e-donos";
const EQUIPE = { texto: "Equipe", para: RAIZ };
const POOLS = { texto: "Pools", para: `${RAIZ}/pools` };
const daPessoa = (id: string, qual = "") => `${RAIZ}/cadastro${qual}?id=${id}`;
const daPool = (id: number) => `${RAIZ}/pool?id=${id}`;
const SEM_POOL = "nenhuma";
const numero = (v: unknown) => (typeof v === "string" && /^[0-9]{1,15}$/.test(v) ? Number(v) : null);
const FORMATO_DO_NICK = "De 3 a 30 letras, números, ponto, traço ou sublinhado.";

/** Por que o sistema não pôs a pool e o nick, para um dono ler. */
const RECUSA: Record<string, (s: string) => string> = {
  nick_repetido: (s) => `O ${s} recusou: outra conta de lá já tem esse nick. Troque o nick, ou resolva com quem cuida do ${s}.`,
  nick_reservado: (s) => `O ${s} recusou: lá, esse nick dá uma permissão que ele não tinha. Escolha outro.`,
  pool_sem_par: (s) => `Falta dizer qual é a pool dele no ${s}. Enquanto isso, nem o nick muda lá.`,
  pool_nao_existe: (s) => `O ${s} não tem mais a pool que está como par desta. Corrija o par.`,
  precisa_de_dono: (s) => `No ${s} ele cuida de outros jogadores, e a pool daqui veio de outro sistema, sem um dono escolher. Em “Mudar a pool”, escolha a mesma para confirmar.`,
  sem_perfil: (s) => `O ${s} não achou o perfil dele lá, e nada foi gravado. Peça a quem cuida do ${s} para conferir, e mande de novo.`,
  antigo: (s) => `O ${s} já tem algo mais novo que o ${marca.nome}. Confira a pool e o nick aqui, e mande de novo.`,
};

export function rotasDoCadastro(hub: PecasDoHub, { pagina, envio, soUmDono }: PecasDoDono): void {
  const { aviso } = hub;

  // ------------------------------------------------------------------------------------------------- o que se sabe

  /** Uma leitura com o token do dono. Null: a sessão deixou de ser de um dono, e a resposta já foi dada. */
  async function ler<T>(c: Ctx, funcao: string, args: Record<string, unknown> = {}): Promise<{ valor: T } | null> {
    const r = await firme(hub.comoAPessoa(c).rpc<T>(funcao, args));
    if (r.ok) return { valor: r.corpo };
    if (r.status !== 403) throw new Error(`não consegui ler ${funcao} (${r.status})`);
    return soUmDono(c), null;
  }
  const naoAchei = (c: Ctx) => aviso(c, 404, "Não achei essa pessoa", "Ela pode ter saído. Procure de novo na lista.", link("Ver a lista", "/jogadores"), EQUIPE);
  /** De quem se fala. Null: já respondeu (não existe, ou é o próprio). `soVer`: a página não muda nada, e abre também para o próprio. */
  async function alvo(c: Ctx, quem: Quem, id: unknown, soVer = false): Promise<Cadastro | null> {
    if (!ehUuid(id)) return naoAchei(c), null;
    if (!soVer && id.toLowerCase() === quem.id) {
      aviso(c, c.req.method === "GET" ? 200 : 409, "Este é você", "Ninguém muda a própria pool nem o próprio nick.", link("Ver os meus", daPessoa(quem.id)), EQUIPE);
      return null;
    }
    const r = await ler<Cadastro | null>(c, "ver_cadastro", { p_pessoa: id });
    if (r && !r.valor) naoAchei(c);
    return r?.valor ?? null;
  }
  const pools = async (c: Ctx) => (await ler<Pool[]>(c, "ver_pools"))?.valor ?? null;
  const nomeDe = (s: string, sistemas: SistemaDoCadastro[]) => curto(sistemas.find((x) => x.id === s)?.nome ?? `sistema ${s.toUpperCase()}`);
  const daPagina = (c: Ctx) => c.url.searchParams.get("id");

  /** O que o sistema diz das contas dele. Null: não respondeu. Conta que ele não conhece não aparece. */
  async function deLa(s: Sistema, contas: string[], nickNovo?: string): Promise<Map<string, DeLa> | null> {
    const saida = new Map<string, DeLa>();
    for (let i = 0; i < contas.length; i += 50) {
      const r = await hub.perguntar(s, "cadastro", { contas: contas.slice(i, i + 50), ...(nickNovo === undefined ? {} : { nick_novo: nickNovo }) });
      if (!r?.contas || typeof r.contas !== "object") return null;
      for (const [conta, x] of Object.entries(r.contas as Record<string, Record<string, unknown> | null>)) {
        if (!x) continue;
        saida.set(conta, { virou: x.virou === true, usa: x.usa === true, usa_pool: x.usa_pool === true, nick: typeof x.nick === "string" ? x.nick : null, pool: typeof x.pool === "string" ? x.pool : null, ...(typeof x.aceita === "string" ? { aceita: x.aceita } : {}) });
      }
    }
    return saida;
  }
  async function poolsDeLa(s: Sistema): Promise<PoolDeLa[] | null> {
    const r = await hub.perguntar(s, "pools", {});
    if (!Array.isArray(r?.pools)) return null;
    return (r.pools as Record<string, unknown>[]).filter((p): p is Record<string, unknown> & PoolDeLa => typeof p?.ref === "string" && typeof p.nome === "string").map((p) => ({ ref: p.ref, nome: p.nome }));
  }

  // ------------------------------------------------------------------------------------------------- fazer algo

  /** Um ato, com o token de quem pede: quem decide é o banco. Certo, os sistemas são avisados. */
  async function fazer(c: Ctx, funcao: string, args: Record<string, unknown>): Promise<Saida> {
    const r = await semLancar(hub.comoAPessoa(c).rpc<unknown>(funcao, args));
    if (r.ok) hub.avisarSistemas(c);
    return hub.doBanco(r, { valor: r.corpo });
  }
  /** O ato não aconteceu, por um motivo que não é de um campo do formulário. */
  function naoFez(c: Ctx, r: Saida, voltar: string, topo = EQUIPE): void {
    if (r.status === 403) return soUmDono(c);
    if (r.corpo.motivo === "mudou") return aviso(c, 409, "Algo mudou enquanto você olhava", "Nada foi feito agora. Abra de novo e confira.", link("Abrir de novo", voltar), topo);
    if (r.corpo.motivo === "ja_tem") return aviso(c, 409, "Já está assim", "Nada mudou agora.", link("Voltar", voltar), topo);
    if (r.status < 500) return aviso(c, r.status, "Não deu", String(r.corpo.erro), link("Voltar", voltar), topo);
    console.error(`[hub] pool e nick: não gravou (${r.status}): ${paraRegistro(r.corpo)}`);
    aviso(c, 500, r.incerto ? "Não sei se mudou" : "Não consegui mudar", r.incerto ? "Abra de novo e confira." : "Nada mudou. Tente de novo.", link("Abrir de novo", voltar), topo);
  }

  // --------------------------------------------------------------------------------------------- a página da pessoa

  /** Como o dono muda os próprios, já que não é por aqui. Null: a sessão deixou de ser de um dono, e a resposta já foi dada. */
  async function comoMudarOsMeus(c: Ctx, quem: Quem): Promise<string | null> {
    const equipe = await ler<{ id: string; age: boolean }[]>(c, "ver_equipe");
    if (!equipe) return null;
    return equipe.valor.some((x) => x.age && x.id !== quem.id)
      ? "Aqui você só vê. Para mudar a sua pool, o seu nick, ou mandar de novo, peça a outro dono."
      : `Aqui você só vê, e hoje não há outro dono para mudar. Sozinho, é pelo painel do banco do ${marca.nome}: siga o roteiro 8, em roteiros/equipe.md.`;
  }
  const poolDe = (x: Cadastro) => (x.pool_manda ? (x.pool ?? "Sem pool") : null);
  pagina("/cadastro", async (c, quem) => {
    const x = await alvo(c, quem, daPagina(c), true);
    if (!x) return;
    const soVer = x.id === quem.id ? await comoMudarOsMeus(c, quem) : undefined;
    if (soVer === null) return;
    const muda = soVer === undefined;
    const sistemas = await hub.cadastro();
    const manda = x.pool_manda || x.nick_manda;
    const situacao = (s: Cadastro["sistemas"][number]): Html => {
      const n = nomeDe(s.id, sistemas);
      const recusa = s.chegou && s.situacao ? RECUSA[s.situacao]?.(n) : undefined;
      const texto = !manda ? "Vale o que está lá." : !s.entrou ? `Ele ainda não entrou no ${n} pelo ${marca.nome}. Lá vale o de lá.` : !s.chegou ? `Ainda não chegou ao ${n}. O ${marca.nome} continua tentando.` : s.situacao === "aplicado" ? "Igual ao daqui." : s.situacao === "nao_usa" ? `O ${n} não recebe a pool nem o nick daqui.` : `No ${n} ainda vale o de lá.`;
      return h`<div class="sistema"><h3>${sistemas.find((y) => y.id === s.id)?.nome ?? n}</h3>${recusa ? h`<p class="falta">${recusa}</p>` : h`<p>${texto}</p>`}</div>`;
    };
    responder(c.res, 200, {
      titulo: `Pool e nick de ${x.nick}`,
      topo: { texto: "Voltar", para: `/jogador?id=${x.id}` },
      corpo: h`<section class="solto"><h1 class="nick-titulo">${x.nick}</h1></section><div class="duas"><div>
        ${!muda && secao("Este é você", h`<p>${soVer}</p>`)}
        ${secao("Pool", x.pool_manda ? h`<p><strong>${poolDe(x)}</strong></p>${ajuda("Vale em todos os sistemas dele.")}` : ajuda(x.liberado ? `O ${marca.nome} ainda não manda na pool dele: vale a de cada sistema.` : `Ele ainda não entrou pelo ${marca.nome}: vale a pool que está no sistema.`), muda && x.liberado && link(x.pool_manda ? "Mudar a pool" : "Escolher a pool", daPessoa(x.id, "/pool"), "linha"))}
        ${secao("Nick", ajuda(x.nick_manda ? `É com ele que entra no ${marca.nome}, e o mesmo vale nos sistemas.` : `É com ele que entra no ${marca.nome}. Nos sistemas, vale o de lá.`), muda && link("Trocar o nick", daPessoa(x.id, "/nick"), "linha"))}</div>
        ${secao("Nos sistemas", x.sistemas.length === 0 ? h`<p>Ele não entra em nenhum.</p>` : h`<div class="lado">${x.sistemas.map(situacao)}</div>`, muda && manda && formulario(`${RAIZ}/cadastro/de-novo`, [escondido("id", x.id), botao("Mandar de novo", "linha")], "acoes"))}</div>`,
    });
  });
  envio("/cadastro/de-novo", async (c, quem, f) => {
    const x = await alvo(c, quem, f.id);
    if (!x) return;
    const r = await fazer(c, "mandar_cadastro_de_novo", { p_pessoa: x.id });
    if (r.status !== 200) return naoFez(c, r, daPessoa(x.id));
    redirecionar(c.res, daPessoa(x.id));
  });

  // ------------------------------------------------------------------------------------------------- mudar a pool

  const aindaNaoEntrou = (c: Ctx, x: Cadastro) => aviso(c, 409, "Ainda não é por aqui", h`<strong>${x.nick}</strong> ainda não entrou pelo ${marca.nome}. Até lá, a pool dele é a que está no sistema.`, link("Voltar", daPessoa(x.id)), EQUIPE);
  pagina("/cadastro/pool", async (c, quem) => {
    const x = await alvo(c, quem, daPagina(c));
    if (!x) return;
    if (!x.liberado) return aindaNaoEntrou(c, x);
    const todas = await pools(c);
    if (!todas) return;
    const abertas = todas.filter((p) => p.ativa && (p.id !== x.pool_id || !x.pool_por_dono));
    responder(c.res, 200, {
      titulo: "Mudar a pool",
      topo: { texto: "Voltar", para: daPessoa(x.id) },
      corpo: placa("Mudar a pool", guia(h`De <strong>${x.nick}</strong>. ${x.pool_manda ? h`Hoje: <strong>${poolDe(x)}</strong>.` : "Hoje vale a de cada sistema."}`), formulario(`${RAIZ}/cadastro/pool`, [
        escondido("id", x.id),
        escondido("versao", String(x.versao)),
        h`<div role="radiogroup" aria-label="Pool nova">${abertas.map((p, i) => opcao({ tipo: "radio", nome: "pool", valor: String(p.id), texto: p.nome, marcada: i === 0 }))}${(!x.pool_manda || x.pool_id !== null) && opcao({ tipo: "radio", nome: "pool", valor: SEM_POOL, texto: "Sem pool", marcada: abertas.length === 0 })}</div>`,
        botao("Continuar"),
        link("Cancelar", daPessoa(x.id), "linha"),
      ])),
    });
  });
  envio("/cadastro/pool", async (c, quem, f) => {
    const x = await alvo(c, quem, f.id);
    if (!x) return;
    if (!x.liberado) return aindaNaoEntrou(c, x);
    const versao = numero(f.versao);
    const todas = await pools(c);
    if (!todas) return;
    const nova = f.pool === SEM_POOL ? null : todas.find((p) => p.id === numero(f.pool));
    if (nova === undefined || versao === null) return aviso(c, 400, "Escolha uma pool", "Nada mudou. Volte e escolha uma da lista.", link("Voltar", daPessoa(x.id, "/pool")), EQUIPE);
    if (f.certo !== "sim") {
      const sistemas = await hub.cadastro();
      const deles = x.sistemas.filter((s) => s.entrou);
      const semPar = nova ? deles.filter((s) => !nova.pares[s.id]).map((s) => nomeDe(s.id, sistemas)) : [];
      const comPar = deles.map((s) => nomeDe(s.id, sistemas)).filter((n) => !semPar.includes(n));
      const para = nova?.nome ?? "Sem pool";
      return responder(c.res, 200, {
        titulo: "Mudar a pool?",
        topo: { texto: "Voltar", para: daPessoa(x.id, "/pool") },
        corpo: placa("Mudar a pool?", guia(nova && nova.id === x.pool_id ? h`<strong>${x.nick}</strong> continua na <strong>${para}</strong>, agora por escolha de um dono.` : h`<strong>${x.nick}</strong>${x.pool_manda && h`, de <strong>${poolDe(x)}</strong>`} para <strong>${para}</strong>.`), formulario(`${RAIZ}/cadastro/pool`, [
          semPar.length > 0 && recado(`Falta dizer qual é a pool ${para} ${lista("no", semPar)}.`, "Lá, nada muda até você definir o par, em Pools."),
          efeitos(
            comPar.length > 0 && ["Onde muda", `${lista("No", comPar).replace(/ e No /g, " e no ")}, em instantes.`],
            ["Ele cuida de outros jogadores?", nova ? `Então passa a cuidar dos jogadores da pool ${para}, e deixa os da pool de antes.` : "Então deixa os jogadores da pool de antes."],
          ),
          escondido("id", x.id),
          escondido("versao", String(versao)),
          escondido("pool", nova ? String(nova.id) : SEM_POOL),
          escondido("certo", "sim"),
          botao("Mudar a pool"),
          link("Cancelar", daPessoa(x.id), "linha"),
        ])),
      });
    }
    const r = await fazer(c, "trocar_pool", { p_pessoa: x.id, p_pool: nova?.id ?? null, p_versao: versao });
    // O segundo toque no botão: o primeiro já fez.
    if (r.status !== 200 && !(r.corpo.motivo === "mudou" && x.pool_manda && x.pool_id === (nova?.id ?? null))) return naoFez(c, r, daPessoa(x.id));
    redirecionar(c.res, daPessoa(x.id));
  });

  // ------------------------------------------------------------------------------------------------- trocar o nick

  function telaDoNick(c: Ctx, status: number, x: Cadastro, valor?: string, erro?: string): void {
    responder(c.res, status, {
      titulo: "Trocar o nick",
      topo: { texto: "Voltar", para: daPessoa(x.id) },
      corpo: placa("Trocar o nick", guia(h`De <strong>${x.nick}</strong>.`), formulario(`${RAIZ}/cadastro/nick`, [
        escondido("id", x.id),
        escondido("versao", String(x.versao)),
        campo({ nome: "nick", rotulo: "Nick novo", ajuda: FORMATO_DO_NICK, valor: valor?.slice(0, 60), erro, atributos: { autocomplete: "off", autocapitalize: "none", spellcheck: "false", maxlength: "30" } }),
        efeitos(
          ["Muda como ele entra", `Ele passa a entrar no ${marca.nome} com o nick novo. O antigo para de valer, e não vai para mais ninguém. Avise ele.`],
          x.liberado ? ["Nos sistemas", "O nick muda também em cada um em que ele já entra por aqui. Se o antigo dava alguma permissão a ele lá, ela se perde."] : ["Nos sistemas", "Nada muda: ele ainda não entrou por aqui."],
        ),
        botao("Trocar o nick"),
        link("Cancelar", daPessoa(x.id), "linha"),
      ])),
    });
  }
  /** Cada sistema da pessoa aceita este nick? Um que recusa, ou não responde, segura a troca: null só quando todos aceitam. */
  async function quemRecusa(x: Cadastro, nick: string): Promise<string | null> {
    if (!x.liberado) return null; // nenhum sistema vai segui-lo ainda
    const sistemas = await hub.cadastro();
    const todas = await Promise.all(
      x.sistemas.filter((s) => s.entrou).map(async (s) => {
        const n = nomeDe(s.id, sistemas);
        const la = (await deLa(s.id, [s.conta], nick))?.get(s.conta);
        if (!la) return `O ${n} não respondeu, e sem ele não dá para trocar. Espere um minuto e tente de novo.`;
        if (!la.virou || !la.usa) return null; // lá, quem manda no nick é ele
        if (la.usa_pool && x.pool_manda && x.pool_id !== null && !s.ref) return `Antes, diga qual é a pool ${x.pool ?? ""} no ${n}, em Pools. Sem isso ele não aceita o nick.`;
        if (la.aceita === "livre") return null;
        return RECUSA[la.aceita ?? ""]?.(n) ?? `O ${n} não aceitou esse nick.`;
      }),
    );
    return todas.find((t) => t !== null) ?? null;
  }
  pagina("/cadastro/nick", async (c, quem) => {
    const x = await alvo(c, quem, daPagina(c));
    const sugerido = c.url.searchParams.get("nick") ?? "";
    if (x) telaDoNick(c, 200, x, nickValido(sugerido) ? sugerido : undefined);
  });
  envio("/cadastro/nick", async (c, quem, f) => {
    const x = await alvo(c, quem, f.id);
    if (!x) return;
    const nick = (f.nick ?? "").trim();
    const versao = numero(f.versao);
    if (!nickValido(nick)) return telaDoNick(c, 400, x, nick, FORMATO_DO_NICK);
    if (versao !== x.versao) {
      if (x.nick === nick) return redirecionar(c.res, daPessoa(x.id)); // o primeiro toque no botão já fez
      return naoFez(c, { status: 409, corpo: { motivo: "mudou" } }, daPessoa(x.id));
    }
    const recusa = await quemRecusa(x, nick);
    if (recusa) return telaDoNick(c, 409, x, nick, `${recusa} Nada mudou.`);
    const r = await fazer(c, "trocar_nick", { p_pessoa: x.id, p_nick: nick, p_versao: versao });
    if (r.status === 200) return redirecionar(c.res, daPessoa(x.id));
    if (r.corpo.motivo === "nick_ocupado") return telaDoNick(c, 409, x, nick, "Esse nick é, ou já foi, de outra pessoa. Escolha outro.");
    if (r.corpo.motivo === "ja_tem") return telaDoNick(c, 409, x, nick, "Ele já tem esse nick.");
    naoFez(c, r, daPessoa(x.id));
  });

  // -------------------------------------------------------------------------------------------------- as pools

  async function telaDasPools(c: Ctx, status: number, nome?: string, erro?: string): Promise<void> {
    const [todas, sistemas, faltam] = [await pools(c), await hub.cadastro(), await ler<PorTrazer[]>(c, "cadastros_por_trazer").catch(() => null)];
    if (!todas) return;
    const linha = (p: Pool) => h`<li><a class="linha" href="${daPool(p.id)}"><span class="linha-topo"><span class="nick">${p.nome}</span><span class="ver">Abrir</span></span><span>${p.pessoas === 1 ? "1 pessoa" : `${p.pessoas} pessoas`}${!p.ativa && ". Fechada"}</span>${sistemas.filter((s) => !p.pares[s.id]).map((s) => h`<span class="falta">Falta dizer qual é no ${curto(s.nome)}.</span>`)}</a></li>`;
    const n = faltam?.valor.length ?? 0;
    responder(c.res, status, {
      titulo: "Pools",
      topo: EQUIPE,
      corpo: h`${solto("Pools", null)}<div class="duas"><div>
        ${secao("A lista", todas.length === 0 ? h`<p>Ainda não há nenhuma.</p>` : h`<ul class="lista">${todas.map(linha)}</ul>`)}
        ${n > 0 && secao("Trazer do sistema", ajuda(`${n === 1 ? "1 pessoa já entra" : `${n} pessoas já entram`} pelo ${marca.nome}, e a pool ou o nick ainda ${n === 1 ? "é o" : "são os"} do sistema.`), link("Ver quem são", `${RAIZ}/trazer`, "creme"))}</div>
        ${secao("Criar uma pool", formulario(`${RAIZ}/pools`, [campo({ nome: "nome", rotulo: "Nome", valor: nome?.slice(0, 60), erro, atributos: { autocomplete: "off", maxlength: "60" } }), botao("Criar")]))}</div>`,
    });
  }
  const erroDoNome = (r: Saida) => (r.corpo.motivo === "nome_repetido" ? "Já há uma pool com esse nome." : r.corpo.motivo === "nome" ? "Escreva um nome, de até 60 letras." : null);
  pagina("/pools", (c) => telaDasPools(c, 200));
  envio("/pools", async (c, _quem, f) => {
    const nome = (f.nome ?? "").trim();
    const r = await fazer(c, "criar_pool", { p_nome: nome });
    if (r.status === 200) return redirecionar(c.res, daPool(Number(r.corpo.valor)));
    const erro = erroDoNome(r);
    return erro ? telaDasPools(c, r.status, nome, erro) : naoFez(c, r, `${RAIZ}/pools`, POOLS);
  });

  async function aPool(c: Ctx, id: unknown): Promise<Pool | null> {
    const todas = await pools(c);
    if (!todas) return null;
    const p = todas.find((y) => y.id === numero(id));
    if (!p) aviso(c, 404, "Não achei essa pool", "Procure de novo na lista.", link("Ver as pools", POOLS.para), POOLS);
    return p ?? null;
  }
  async function telaDaPool(c: Ctx, status: number, p: Pool, nome?: string, erro?: string): Promise<void> {
    const sistemas = await hub.cadastro();
    const deLaPorSistema = await Promise.all(sistemas.map((s) => (p.pares[s.id] ? poolsDeLa(s.id) : null)));
    const cartao = (s: SistemaDoCadastro, i: number) => {
      const n = curto(s.nome);
      const ref = p.pares[s.id];
      const la = deLaPorSistema[i];
      const texto = !ref ? h`<p class="falta">Falta dizer qual é.</p>` : !la ? h`<p>Tem par. Não consegui ler o nome dela agora.</p>` : la.some((y) => y.ref === ref) ? h`<p>É a pool <strong>${la.find((y) => y.ref === ref)!.nome}</strong></p>` : h`<p class="falta">O par não existe mais no ${n}. Escolha outro.</p>`;
      return h`<div class="sistema"><h3>${s.nome}</h3>${texto}${link(ref ? "Mudar o par" : "Dizer qual é", `${RAIZ}/pool/par?id=${p.id}&sistema=${s.id}`, "linha")}</div>`;
    };
    responder(c.res, status, {
      titulo: p.nome,
      topo: POOLS,
      corpo: h`<section class="solto"><h1 class="nick-titulo">${p.nome}</h1>${ajuda(p.pessoas === 1 ? "1 pessoa." : `${p.pessoas} pessoas.`)}</section><div class="duas">
        ${secao("Nos sistemas", h`<div class="lado">${sistemas.map(cartao)}</div>`)}
        ${secao("Nome e entrada", formulario(`${RAIZ}/pool`, [escondido("id", String(p.id)), campo({ nome: "nome", rotulo: "Nome", ajuda: "Só aqui. Nos sistemas, o nome dela não muda.", valor: nome ?? p.nome, erro, atributos: { autocomplete: "off", maxlength: "60" } }), opcao({ tipo: "checkbox", nome: "ativa", valor: "sim", texto: "Aceita gente nova", marcada: p.ativa }), botao("Salvar", "linha")]))}</div>`,
    });
  }
  pagina("/pool", async (c) => {
    const p = await aPool(c, daPagina(c));
    if (p) await telaDaPool(c, 200, p);
  });
  envio("/pool", async (c, _quem, f) => {
    const p = await aPool(c, f.id);
    if (!p) return;
    const nome = (f.nome ?? "").trim();
    const r = await fazer(c, "mudar_pool", { p_id: p.id, p_nome: nome, p_ativa: f.ativa === "sim" });
    if (r.status === 200) return redirecionar(c.res, daPool(p.id));
    const erro = erroDoNome(r);
    return erro ? telaDaPool(c, r.status, p, nome, erro) : naoFez(c, r, daPool(p.id), POOLS);
  });

  /** O sistema do pedido, o que ele diz das pools dele, e o que já é par de outra. Null: já respondeu. */
  async function parDe(c: Ctx, p: Pool, sistema: unknown): Promise<{ s: SistemaDoCadastro; n: string; la: PoolDeLa[] } | null> {
    const s = (await hub.cadastro()).find((x) => x.id === sistema);
    if (!s) return aviso(c, 404, "Não achei esse sistema", "Volte e escolha de novo.", link("Voltar", daPool(p.id)), POOLS), null;
    const n = curto(s.nome);
    const la = await poolsDeLa(s.id);
    if (!la) return aviso(c, 503, `O ${n} não respondeu`, "Sem a lista dele não dá para dizer qual é a pool. Espere um minuto e tente de novo.", link("Tentar de novo", `${RAIZ}/pool/par?id=${p.id}&sistema=${s.id}`), POOLS), null;
    return { s, n, la };
  }
  pagina("/pool/par", async (c) => {
    const todas = await pools(c);
    const p = todas?.find((x) => x.id === numero(daPagina(c)));
    if (!todas) return;
    if (!p) return void (await aPool(c, null));
    const x = await parDe(c, p, c.url.searchParams.get("sistema"));
    if (!x) return;
    const { s, n, la } = x;
    const atual = p.pares[s.id];
    const donaDe = new Map(todas.flatMap((o) => (o.pares[s.id] && o.id !== p.id ? [[o.pares[s.id]!, o.nome] as const] : [])));
    const livres = la.filter((y) => !donaDe.has(y.ref) && y.ref !== atual);
    responder(c.res, 200, {
      titulo: `Qual é no ${n}?`,
      topo: { texto: "Voltar", para: daPool(p.id) },
      corpo: placa(`Qual é no ${n}?`, guia(h`A pool <strong>${p.nome}</strong> daqui é qual das de lá?`), formulario(`${RAIZ}/pool/par`, [
        escondido("id", String(p.id)),
        escondido("sistema", s.id),
        escondido("vista", atual ?? ""),
        livres.length === 0 && ajuda(`Não há outra pool livre no ${n}.`),
        h`<div role="radiogroup" aria-label="Pool no ${s.nome}">${livres.map((y, i) => opcao({ tipo: "radio", nome: "ref", valor: y.ref, texto: y.nome, marcada: i === 0 }))}${atual && opcao({ tipo: "radio", nome: "ref", valor: "", texto: "Nenhuma: desfazer o par", marcada: livres.length === 0 })}</div>`,
        (livres.length > 0 || atual) && botao("Continuar"),
        link("Cancelar", daPool(p.id), "linha"),
      ])),
    });
  });
  envio("/pool/par", async (c, _quem, f) => {
    const p = await aPool(c, f.id);
    if (!p) return;
    const x = await parDe(c, p, f.sistema);
    if (!x) return;
    const { s, n, la } = x;
    const nova = f.ref ? la.find((y) => y.ref === f.ref) : null;
    if (nova === undefined) return aviso(c, 409, "Essa pool saiu da lista", `O ${n} não tem mais a que você escolheu. Nada mudou.`, link("Escolher de novo", `${RAIZ}/pool/par?id=${p.id}&sistema=${s.id}`), POOLS);
    if (f.certo !== "sim") {
      const quantas = p.pessoas === 0 ? "Ninguém está nesta pool agora." : nova ? `${p.pessoas === 1 ? "1 pessoa passa" : `${p.pessoas} pessoas passam`} para ela no ${n}, se já ${p.pessoas === 1 ? "entra" : "entram"} por aqui.` : `Quem está nesta pool fica, no ${n}, com a que tem lá hoje. Daqui, nada mais chega até haver outro par.`;
      return responder(c.res, 200, {
        titulo: nova ? "É esta?" : "Desfazer o par?",
        topo: { texto: "Voltar", para: `${RAIZ}/pool/par?id=${p.id}&sistema=${s.id}` },
        corpo: placa(nova ? "É esta?" : "Desfazer o par?", guia(nova ? h`<strong>${p.nome}</strong>, daqui, é <strong>${nova.nome}</strong>, no ${n}.` : h`<strong>${p.nome}</strong> deixa de ter par no ${n}.`), formulario(`${RAIZ}/pool/par`, [
          efeitos(["O que muda", quantas]),
          escondido("id", String(p.id)),
          escondido("sistema", s.id),
          escondido("ref", nova?.ref ?? ""),
          escondido("vista", f.vista ?? ""),
          escondido("certo", "sim"),
          botao(nova ? "É esta" : "Desfazer o par"),
          link("Cancelar", daPool(p.id), "linha"),
        ])),
      });
    }
    const r = await fazer(c, "ligar_pool", { p_pool: p.id, p_sistema: s.id, p_ref: nova?.ref ?? null, p_vista: f.vista || null });
    if (r.status !== 200 && !(r.corpo.motivo === "mudou" && (p.pares[s.id] ?? null) === (nova?.ref ?? null))) return naoFez(c, r, daPool(p.id), POOLS);
    redirecionar(c.res, daPool(p.id));
  });

  // ------------------------------------------------------------------------------------- trazer: a cópia inicial

  /** O que aconteceria com cada um, com o que o sistema diz AGORA. Null: já respondeu. */
  async function porTrazer(c: Ctx, quem: Quem) {
    const r = await ler<PorTrazer[]>(c, "cadastros_por_trazer");
    const todas = r && (await pools(c));
    if (!r || !todas) return null;
    const s = r.valor[0]?.sistema_id;
    if (!s) return { s: null, n: "", linhas: [] };
    const n = nomeDe(s, await hub.cadastro());
    const [la, nomes] = await Promise.all([deLa(s, r.valor.map((l) => l.conta_ref)), poolsDeLa(s)]);
    if (!la) return aviso(c, 503, `O ${n} não respondeu`, "Sem ele não dá para trazer nada. Espere um minuto e tente de novo.", link("Tentar de novo", `${RAIZ}/trazer`), POOLS), null;
    const linhas = r.valor.map((l) => {
      const x = la.get(l.conta_ref);
      const par = x?.pool ? todas.find((p) => p.pares[s] === x.pool) : undefined;
      const nomeDeLa = x?.pool ? (nomes?.find((y) => y.ref === x.pool)?.nome ?? "uma pool sem nome") : null;
      const mesmoNick = x?.nick?.toLowerCase() === l.nick.toLowerCase();
      const fora = l.pessoa_id === quem.id ? "É você, e ninguém traz a própria. Abra para ver como se faz." : !x?.virou ? `No ${n}, ele não está entrando pelo ${marca.nome} agora.` : null;
      const pool = l.pool_manda ? null : !nomeDeLa ? `Sem pool no ${n}. Escolha uma na página dele, se for o caso.` : par ? `Pool: ${nomeDeLa}, que aqui é ${par.nome}.` : `Pool: ${nomeDeLa}, que ainda não tem par aqui.`;
      const nick = l.nick_manda ? null : !x?.nick ? `Sem nick no ${n}.` : mesmoNick ? "Nick: o mesmo." : `Nick diferente: ${l.nick} aqui, ${x.nick} no ${n}. Escolha qual fica, na página dele.`;
      const traz = !fora && ((!l.pool_manda && par !== undefined) || (!l.nick_manda && mesmoNick));
      // O que decide o que se grava: a pool daqui, a de lá, o nick dos dois lados, e em que o Hub já manda. Vai no formulário em
      // resumo, porque cabem centenas de pessoas num envio só.
      const visto = createHash("sha256").update(JSON.stringify([l.pessoa_id, l.conta_ref, l.pool_manda, par?.id ?? null, x?.pool ?? null, l.nick_manda, l.nick, x?.nick ?? null])).digest("base64url");
      return { ...l, traz, visto, textos: fora ? [fora] : [pool, nick].filter((t): t is string => t !== null), ref: x?.pool ?? null, nickLa: x?.nick ?? null };
    });
    return { s, n, linhas };
  }
  pagina("/trazer", async (c, quem) => {
    const x = await porTrazer(c, quem);
    if (!x) return;
    const { n, linhas } = x;
    if (linhas.length === 0) return aviso(c, 200, "Nada a trazer", `De quem já entra pelo ${marca.nome}, a pool e o nick já são os daqui.`, link("Ver as pools", POOLS.para), POOLS);
    const [vao, ficam] = [linhas.filter((l) => l.traz), linhas.filter((l) => !l.traz)];
    const textos = (l: (typeof linhas)[number]) => l.textos.map((t) => h`<p class="ajuda">${t}</p>`);
    responder(c.res, 200, {
      titulo: `Trazer do ${n}`,
      topo: POOLS,
      corpo: h`${vao.length > 0 ? placa(`Trazer do ${n}`, guia(`A pool e o nick deles passam a ser os daqui, e valem em todos os sistemas deles. Nada muda no ${n} agora.`), formulario(`${RAIZ}/trazer`, [vao.map((l) => h`<div class="campo">${opcao({ tipo: "checkbox", nome: `t_${l.pessoa_id}`, valor: l.visto, texto: l.nick, marcada: true })}${textos(l)}</div>`), botao("Trazer os marcados"), link("Cancelar", POOLS.para, "linha")])) : solto(`Trazer do ${n}`, guia("Falta decidir algo em cada um antes."))}
        ${ficam.length > 0 && secao("Falta decidir", h`<ul class="lista">${ficam.map((l) => h`<li><a class="linha" href="${daPessoa(l.pessoa_id)}"><span class="linha-topo"><span class="nick">${l.nick}</span><span class="ver">Abrir</span></span>${l.textos.map((t) => h`<span class="falta">${t}</span>`)}</a></li>`)}</ul>`)}`,
    });
  });
  // Só se grava o que o dono viu E o sistema ainda diz. O sistema é lido de novo, e o valor gravado vem dele; o que veio do formulário
  // só serve para comparar. Diferente: aquela pessoa fica de fora, e as outras seguem. O banco confere a conta, e só mexe onde o Hub
  // ainda não manda.
  envio("/trazer", async (c, quem, f) => {
    const x = await porTrazer(c, quem);
    if (!x) return;
    let trouxe = 0;
    const falhou: string[] = [];
    const mudou: string[] = [];
    for (const l of x.linhas) {
      const marcada = f[`t_${l.pessoa_id}`];
      if (!marcada) continue;
      if (!l.traz || marcada !== l.visto) {
        mudou.push(l.nick);
        continue;
      }
      const r = await fazer(c, "trazer_cadastro", { p_pessoa: l.pessoa_id, p_conta: l.conta_ref, p_ref: l.ref, p_nick: l.nickLa });
      if (r.status === 403) return soUmDono(c);
      if (r.status === 200) trouxe++;
      else {
        falhou.push(l.nick);
        console.error(`[hub] a pool e o nick não vieram (${r.status}): ${paraRegistro(r.corpo)}`);
      }
    }
    const vieram = trouxe === 0 ? "Nenhum veio." : trouxe === 1 ? "1 veio." : `${trouxe} vieram.`;
    const tentar = falhou.length > 0 ? ` Tente de novo com: ${falhou.join(", ")}.` : "";
    if (mudou.length > 0) return aviso(c, 409, "Algo mudou enquanto você olhava", `${vieram} Nada foi gravado de: ${mudou.join(", ")}. Abra de novo e confira a pool e o nick.${tentar}`, link("Abrir de novo", `${RAIZ}/trazer`), POOLS);
    if (falhou.length > 0) return aviso(c, 500, "Alguns não vieram", `${vieram}${tentar}`, link("Ver quem falta", `${RAIZ}/trazer`), POOLS);
    aviso(c, 200, trouxe === 0 ? "Ninguém estava marcado" : "Pronto", trouxe === 0 ? "Nada mudou." : `${trouxe === 1 ? "1 pessoa passou" : `${trouxe} pessoas passaram`} a ter a pool e o nick daqui.`, link("Ver as pools", POOLS.para), POOLS);
  });
}
