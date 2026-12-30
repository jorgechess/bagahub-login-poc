// O que o Hub faz sozinho: entregar aos sistemas os avisos e as senhas que não chegaram, e olhar se está tudo certo.
// O servidor das páginas usa a entrega na hora da mudança; o vigia agendado a repete a cada 30 segundos.
// Sem nada do Node nem pacote: a função agendada do Supabase (Deno) carrega este arquivo.
import type { Sistema } from "../config.ts";
import { ehEmbaralhado, exigirHttps } from "../lib/formatos.ts";
import { Dados } from "../lib/supabase.ts";
import { Medidas, SEM_SINAL_S, relatar, type Destino } from "./aviso.ts";

export interface ConfigDoVigiaDoHub {
  api: string;
  servico: string;
  /** Segredo que o Hub apresenta a cada sistema. */
  hubParaSistema: Partial<Record<Sistema, string>>;
  webDoSistema: Partial<Record<Sistema, string>>;
  aviso?: Destino;
  /** Só no teste: o caminho até o sistema está cortado? */
  cortado?: (s: Sistema) => boolean;
}

/** O que o sistema pode responder ao receber a senha. Fora desta lista, a resposta não vale. */
const SITUACOES_DA_SENHA = ["valendo", "confirmada", "antiga", "sem_conta", "outra_pessoa", "nao_liberado", "bloqueada", "entrada_social", "senha_antiga"];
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

export interface Entrega {
  /** 0 = o sistema não respondeu. */
  status: number;
  /** O que o sistema disse, da lista fechada. Sem ela, a senha não está entregue. */
  situacao?: string;
  /** Não há o que mandar: a pessoa ainda não escolheu senha, ou não tem acesso e conta confirmada lá. */
  nada?: boolean;
}

/** O que dizer ao time sobre cada problema que o banco do Hub mediu (vigia_medir). Nenhuma frase leva nome ou e-mail. */
const FRASES: Record<string, (alvo: string, n: number) => string> = {
  vigia_sistema: (s) => `O vigia do sistema ${s} está há mais de 2 minutos sem dar sinal ao Hub: parou, ou perdeu o caminho até aqui. Enquanto isso, a reserva dele não liga nem desliga sozinha.`,
  aviso_parado: (s, n) => `${n} ${n === 1 ? "aviso de acesso não chega" : "avisos de acesso não chegam"} ao sistema ${s} há mais de 3 minutos. Se for uma retirada, retire também no próprio sistema. A lista está nos avisos da equipe.`,
  aviso_desistiu: (s, n) => `O sistema ${s} diz que ${n} ${n === 1 ? "conta é" : "contas são"} de outra pessoa, e o Hub parou de tentar. Confira a ligação nos avisos da equipe.`,
  senha_parada: (s, n) => `A senha nova de ${n} ${n === 1 ? "pessoa não chega" : "pessoas não chegam"} ao sistema ${s} há mais de 5 minutos. Lá, a senha de antes ainda pode abrir a reserva. Veja quem é na lista de senhas da equipe.`,
  sistema_a_frente: (s) => `O sistema ${s} tem, de uma pessoa, uma senha mais nova que a do Hub. O Hub foi restaurado de uma cópia? Peça a ela para trocar a senha. Veja quem é na lista de senhas da equipe.`,
  trocada_por_fora: () => "A senha de uma pessoa foi mudada no Hub por fora da página, e os sistemas não sabem. Se ninguém do time fez isso, trate como invasão. Mande a pessoa trocar a senha; veja quem é na lista de senhas da equipe.",
  cadastro_parado: (s, n) => `A pool ou o nick de ${n} ${n === 1 ? "pessoa mudou" : "pessoas mudou"} no Hub há mais de 5 minutos, e o sistema ${s} ainda não respondeu. Lá vale o de antes. Um dono vê quem é na página de cada uma.`,
  cadastro_recusado: (s, n) => `O sistema ${s} recusou a pool ou o nick de ${n} ${n === 1 ? "pessoa" : "pessoas"}, e lá vale o de antes. Um dono vê o motivo na página de cada uma.`,
  cadastro_a_frente: (s, n) => `O sistema ${s} já aplicou, em ${n} ${n === 1 ? "pessoa" : "pessoas"}, uma pool ou um nick mais novo que o do Hub. O Hub foi restaurado de uma cópia? Um dono confere e manda de novo.`,
  protecao_do_hub: () => "Uma proteção do banco do Hub não está de pé (a que guarda a senha, o e-mail, o papel, a pool ou o nick de cada um). Confira quem mexeu no banco.",
};

export function criarVigiaDoHub(cfg: ConfigDoVigiaDoHub) {
  const banco = new Dados(cfg.api, cfg.servico);
  const cortado = cfg.cortado ?? (() => false);
  const sistemas = Object.keys(cfg.hubParaSistema) as Sistema[];
  // Por eles passam a chave de serviço do Hub, o segredo de cada sistema e a senha embaralhada das pessoas.
  exigirHttps("o endereço do Hub", cfg.api);
  for (const s of sistemas) exigirHttps(`o endereço do sistema ${s.toUpperCase()}`, cfg.webDoSistema[s]);

  /**
   * Manda a um sistema a senha que vale AGORA, só embaralhada, pelo mesmo canal dos avisos. Pode repetir à vontade: o
   * sistema decide pelo número dela. Não registra nem devolve a senha em lugar nenhum.
   */
  async function entregarSenha(s: Sistema, pessoaId: string): Promise<Entrega> {
    try {
      const p = await banco.rpc<{ senha?: string; versao?: number } | null>("senha_para_o_sistema", { p_pessoa: pessoaId, p_sistema: s });
      if (!p.ok) return { status: p.status };
      if (p.corpo === null) return { status: 200, nada: true };
      // Há senha, e ela não veio no formato esperado: é defeito, e não "nada a mandar". O aviso continua na fila.
      if (!ehEmbaralhado(p.corpo.senha)) return { status: 500 };
      if (cortado(s)) return { status: 0 };
      const r = await fetch(`${cfg.webDoSistema[s]}/api/hub/senha`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` },
        body: JSON.stringify({ hub_sub: pessoaId, senha: p.corpo.senha, versao: p.corpo.versao }),
        redirect: "error", // o embaralhado só vai para o endereço configurado
        signal: AbortSignal.timeout(5000),
      });
      const situacao = r.ok ? ((await r.json().catch(() => null)) as { situacao?: unknown } | null)?.situacao : undefined;
      if (typeof situacao !== "string" || !SITUACOES_DA_SENHA.includes(situacao)) return { status: r.ok ? 502 : r.status };
      // Falso = ela trocou de novo enquanto esta ia: o aviso continua na fila, e leva a nova.
      await banco.rpc("anotar_senha", { p_pessoa: pessoaId, p_sistema: s, p_versao: p.corpo.versao, p_situacao: situacao });
      return { status: r.status, situacao };
    } catch {
      return { status: 0 };
    }
  }

  /** Só mexe em aviso ainda não entregue: duas entregas ao mesmo tempo não desfazem a baixa uma da outra. */
  const anotar = (id: number, valores: Record<string, unknown>) => banco.mudar("fila_avisos", `id=eq.${id}&entregue_em=is.null`, valores);

  // Cada sistema tem a sua fila, de 50 em 50, na ordem de "quando tentar". Um sistema fora do ar não segura os
  // avisos do outro, e um aviso que falha sempre vai para trás em vez de ocupar um dos 50 lugares.
  // Aviso é só um toque ("olhe esta pessoa"): o sistema lê o Hub na hora, então a ordem de entrega não importa, entregar
  // duas vezes não muda nada, e toda mudança nova no Hub gera um aviso novo. É isso que torna seguro desistir de um que
  // não dá certo, e que o vigia e o servidor das páginas entreguem ao mesmo tempo.
  /** Devolve se entregou algum: entregar pode fazer nascer outro (o sistema cria a conta, e a ligação muda aqui). */
  async function entregarDoSistema(s: Sistema, fim: number): Promise<boolean> {
    let entregou = false;
    const fila = await banco.ler<{ id: number; pessoa_id: string; tipo: string; tentativas: number }>(
      "fila_avisos",
      `select=id,pessoa_id,tipo,tentativas&sistema_id=eq.${s}&entregue_em=is.null&desistiu_em=is.null&proxima_em=lte.${encodeURIComponent(new Date().toISOString())}&order=proxima_em,id&limit=50`,
    );
    if (!fila.ok) return false;
    for (const aviso of fila.corpo) {
      if (Date.now() > fim) return entregou; // o resto fica para a próxima volta
      if (aviso.tipo === "senha") {
        // Entregue, quem dá baixa é o banco (anotar_senha), e só se ela ainda for a que vale.
        const e = await entregarSenha(s, aviso.pessoa_id);
        entregou ||= Boolean(e.situacao);
        if (e.situacao) continue;
        if (e.nada) {
          // Também aqui quem dá baixa é o banco, e só se ainda não houver o que mandar: a pessoa pode ter criado a senha
          // neste instante, e ela vai por este mesmo aviso.
          await banco.rpc<boolean>("baixar_senha_sem_envio", { p_aviso: aviso.id });
          continue;
        }
        await anotar(aviso.id, depoisDaTentativa(e.status, e.status === 0 ? "o sistema não respondeu" : `o sistema respondeu ${e.status}`, aviso.tentativas + 1, new Date()));
        if (e.status === 0) return entregou;
        continue;
      }
      let erro: string | null = null;
      let atencao: string | null = null;
      let status = 0; // 0 = o sistema não respondeu
      try {
        if (cortado(s)) throw new Error("caminho cortado (teste)");
        const r = await fetch(`${cfg.webDoSistema[s]}/api/hub/aviso`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` },
          body: JSON.stringify({ hub_sub: aviso.pessoa_id, tipo: aviso.tipo }),
          redirect: "error",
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
      await anotar(aviso.id, erro === null && atencao ? { ...mudanca, ultimo_erro: atencao.slice(0, 200) } : mudanca);
      entregou ||= erro === null;
      if (status === 0) return entregou; // sem resposta: os outros avisos dele esperam a próxima volta
    }
    return entregou;
  }

  // Só poupa trabalho dentro desta cópia do servidor. Entre cópias, duas entregas do mesmo aviso não fazem mal (acima).
  let entregando = false;
  /** Pediram outra entrega no meio desta: o aviso novo pode ter nascido depois de a fila ser lida. */
  let deNovo = false;
  async function entregarAvisos(fim = Infinity): Promise<void> {
    if (entregando) {
      deNovo = true; // quem está entregando dá mais uma passada; senão o aviso esperaria o vigia
      return;
    }
    entregando = true;
    let extras = 3; // se a baixa falhar, o mesmo aviso não pode rodar para sempre
    try {
      do {
        deNovo = false;
        // O Hub pode estar parado durante o teste da reserva: a falha de um não derruba o outro nem a volta.
        const voltas = await Promise.allSettled(sistemas.map((s) => entregarDoSistema(s, fim)));
        deNovo ||= extras-- > 0 && voltas.some((v) => v.status === "fulfilled" && v.value);
      } while (deNovo && Date.now() <= fim);
    } finally {
      entregando = false;
    }
  }

  /**
   * Quem virou no sistema-origem pela primeira vez: traz de lá a pool, e passa a mandar no nick se ele já é o mesmo. Uma vez
   * por pessoa, mesmo que ela saia e volte: quem segura é o banco. O Hub pergunta; nenhum sistema empurra valor. Sistema mudo:
   * fica para a próxima volta. Respondeu com erro: pode ser uma conta só, e então pergunta de uma em uma.
   */
  async function copiarDasViradas(): Promise<void> {
    const r = await banco.rpc<{ pessoa_id: string; sistema_id: Sistema; conta_ref: string }[]>("copias_da_virada", {}).catch(() => null);
    const lista = r?.ok && Array.isArray(r.corpo) ? r.corpo : [];
    const s = lista[0]?.sistema_id;
    if (!s || !sistemas.includes(s) || cortado(s)) return;
    type Copia = (typeof lista)[number];
    /** Falso: o sistema respondeu, mas não com a leitura. Null: não respondeu. */
    const copiar = async (quais: Copia[]): Promise<boolean | null> => {
      let v: Response;
      try {
        v = await fetch(`${cfg.webDoSistema[s]}/api/hub/cadastro`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.hubParaSistema[s]}` },
          body: JSON.stringify({ contas: quais.map((l) => l.conta_ref) }),
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        return null;
      }
      const contas = v.ok ? ((await v.json().catch(() => null)) as { contas?: Record<string, { virou?: unknown; nick?: unknown; pool?: unknown } | null> } | null)?.contas : undefined;
      if (!contas || typeof contas !== "object") return false;
      for (const l of quais) {
        const x = contas[l.conta_ref];
        if (x?.virou !== true) continue;
        // Uma que o banco não gravou continua na lista, e não segura as outras.
        await banco.rpc("copiar_na_virada", { p_pessoa: l.pessoa_id, p_conta: l.conta_ref, p_ref: typeof x.pool === "string" ? x.pool : null, p_nick: typeof x.nick === "string" ? x.nick : null }).catch(() => null);
      }
      return true;
    };
    const fim = Date.now() + 8000; // o resto fica para a próxima volta: os avisos também precisam deste tempo
    if ((await copiar(lista)) !== false || lista.length === 1) return;
    for (let i = 0; i < lista.length && Date.now() < fim; i += 10) await Promise.all(lista.slice(i, i + 10).map((l) => copiar([l])));
  }

  /**
   * Uma volta do vigia do Hub. Lança se nem conseguiu falar com o próprio banco. `trabalhou: false` = outra volta estava em
   * curso, e esta não fez nada.
   */
  async function vigiar(duracaoMs = 20_000): Promise<{ trabalhou: boolean; terminou?: boolean; mandados?: number; faltam?: number }> {
    const vez = crypto.randomUUID();
    const c = await banco.rpc<boolean>("vigia_comecar", { p_vez: vez });
    if (!c.ok) throw new Error(`o banco do Hub não respondeu ao vigia (${c.status})`);
    if (c.corpo !== true) return { trabalhou: false };

    // Quem acaba de acordar de uma parada não julga os outros: eles podem estar acordando também. Na próxima volta, sim.
    const minha = await banco.rpc<number | null>("vigia_idade_s", {});
    const euParei = !minha.ok || minha.corpo === null || minha.corpo > SEM_SINAL_S;

    await copiarDasViradas(); // antes da entrega: o que ela muda já sai nesta volta
    await entregarAvisos(Date.now() + duracaoMs);
    // Sessões vencidas das páginas. Num Hub sem essa migração a função não existe, e não há o que limpar.
    await banco.rpc("paginas_limpar", {}).catch(() => null);

    const m = new Medidas();
    const r = await banco.rpc<{ grupo: string; alvo: string | null; quantos: number }[]>("vigia_medir", {});
    m.mediu("conferencia");
    if (r.ok && Array.isArray(r.corpo)) {
      m.mediu(...Object.keys(FRASES).filter((g) => !(euParei && g === "vigia_sistema")));
      for (const l of r.corpo) {
        if (euParei && l.grupo === "vigia_sistema") continue;
        const alvo = l.alvo?.split(":")[0] ?? "";
        m.ha(l.alvo ? `${l.grupo}:${l.alvo}` : l.grupo, FRASES[l.grupo]?.(alvo.toUpperCase(), l.quantos) ?? "O banco do Hub apontou um problema que esta versão do vigia não conhece.");
      }
    } else m.ha("conferencia", "O vigia do Hub roda, mas não conseguiu conferir a fila, as senhas e os outros vigias. Veja o registro dele.");
    const minhaVez = await banco.rpc<boolean>("vigia_continua", { p_vez: vez });
    if (minhaVez.corpo !== true) return { trabalhou: true, terminou: false };
    const aviso = await relatar(banco, cfg.aviso ?? null, "vigia do Hub", m);
    const t = await banco.rpc<boolean>("vigia_terminar", { p_vez: vez });
    return { trabalhou: true, terminou: t.ok && t.corpo === true, ...aviso };
  }

  return { entregarSenha, entregarAvisos, vigiar };
}
