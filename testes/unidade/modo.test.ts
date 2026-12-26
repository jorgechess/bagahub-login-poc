// O modo da prova sem os gatilhos: só para teste, impossível de ligar por engano, e sempre dito no resumo.
// E os vereditos dos casos que dependem dele.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MSG_CREDENCIAL, MSG_S2_IDENTIDADE, MSG_S2_SUSPENSA, RAIZ } from "../../src/config.ts";
import { exigirBancoLocal, lerModo, modoMedido } from "../../src/prova/modo.ts";
import { GRUPOS, gruposDoModo, vereditoDaCredencial, vereditoDasDefesas, type Medicoes } from "../../src/prova/casos.ts";
import { relatorio } from "../../src/prova/rodar.ts";
import { motivoDaPagina, sessaoDoToken } from "../../src/prova/mundo.ts";
import type { ResultadoCaso } from "../../src/lib/veredito.ts";

const ler = (...partes: string[]) => readFileSync(join(RAIZ, ...partes), "utf8").replace(/\r\n/g, "\n");
const ids = (modo: "com-gatilho" | "sem-gatilho") => gruposDoModo(modo).flatMap((g) => g.previstos.map((p) => p.id));

describe("ligar o modo sem-gatilho", () => {
  const actions = { GITHUB_ACTIONS: "true", POC_TESTE: "1" };
  it("sem dizer nada, é o modo como o sistema se instala", () => {
    expect(lerModo({})).toBe("com-gatilho");
    expect(lerModo({ ...actions, POC_MODO: "" })).toBe("com-gatilho");
  });
  it("só liga pedido por nome, no GitHub Actions e em modo de teste; valor torto para tudo", () => {
    expect(lerModo({ ...actions, POC_MODO: "sem-gatilho" })).toBe("sem-gatilho");
    expect(() => lerModo({ POC_MODO: "sem-gatilho" })).toThrow(/só roda no GitHub Actions/);
    expect(() => lerModo({ POC_MODO: "sem-gatilho", GITHUB_ACTIONS: "true" })).toThrow(/só roda no GitHub Actions/);
    expect(() => lerModo({ ...actions, POC_MODO: "sem_gatilho" })).toThrow(/desconhecido/);
  });
  it("recusa banco que não seja local", () => {
    expect(() => exigirBancoLocal("postgresql://p@127.0.0.1:55322/postgres")).not.toThrow();
    expect(() => exigirBancoLocal("postgresql://p@banco.exemplo.test:5432/postgres")).toThrow(/banco local/);
  });
  it("o que se instala não conhece modo nenhum: nem a migração, nem o servidor, nem os textos do gancho", () => {
    for (const arquivo of [["sistema-a", "supabase", "migrations", "20261224000001_sistema.sql"], ["src", "web", "sistema.ts"], ["src", "web", "servidor.ts"], ["src", "web", "hub.ts"]]) {
      expect(ler(...arquivo), arquivo.join("/")).not.toMatch(/POC_MODO|sem-gatilho|prova\/modo/);
    }
  });
});

describe("o que cada modo roda", () => {
  it("todo caso roda em algum modo; o padrão tem o falhar fechado e não tem os casos das defesas de trás", () => {
    const todos = GRUPOS.flatMap((g) => g.previstos.map((p) => p.id));
    expect(new Set([...ids("com-gatilho"), ...ids("sem-gatilho")])).toEqual(new Set(todos));
    expect(ids("com-gatilho")).toEqual(expect.arrayContaining(["3.fecha", "3.credencial", "3.renovacao", "6f", "5"]));
    expect(ids("com-gatilho").filter((i) => i.startsWith("3.tras"))).toEqual([]);
  });
  it("sem-gatilho roda só as perguntas 0 e 3, com as defesas uma a uma, e sem as esperas longas de 5 e 6", () => {
    expect(ids("sem-gatilho")).toEqual(expect.arrayContaining(["0.1", "3c2.codigo", "3.tras.entrada", "3.tras.faxina", "3.tras.codigo", "3.tras.suspensao", "3.renovacao"]));
    expect(ids("sem-gatilho")).not.toContain("3.fecha");
    expect(new Set(gruposDoModo("sem-gatilho").flatMap((g) => g.previstos.map((p) => p.pergunta)))).toEqual(new Set([0, 3]));
  });
});

describe("o resumo diz em qual modo correu", () => {
  const caso = (id: string, pergunta: ResultadoCaso["pergunta"], estado: ResultadoCaso["estado"], evidencia?: unknown): ResultadoCaso => ({ id, pergunta, nucleo: true, titulo: id, estado, evidencia });
  const chao = (a: string, b: string) => caso("0.1", 0, "passou", { modoMedidoNoBanco: { a, b } });
  it("com-gatilho e sem-gatilho aparecem no alto; o segundo diz que é só para teste", () => {
    expect(relatorio([chao("com-gatilho", "com-gatilho")]).texto).toMatch(/\*\*Modo: com-gatilho\.\*\*.*Conferido no banco/);
    const sem = relatorio([chao("sem-gatilho", "sem-gatilho"), caso("3a", 3, "passou")], "sem-gatilho").texto;
    expect(sem).toMatch(/Modo: sem-gatilho, SÓ PARA TESTE.*Conferido no banco/);
  });
  it("se o banco mostrou outro modo, ou ninguém olhou, o resumo avisa", () => {
    expect(relatorio([chao("com-gatilho", "sem-gatilho")]).texto).toMatch(/Atenção: o banco mostrou outro modo/);
    expect(relatorio([caso("0.1", 0, "passou")]).texto).toMatch(/Atenção: o modo não foi conferido/);
  });
  it("pergunta que o modo não roda aparece escrita assim e não vira 'sim'; a que roda e falha derruba a saída", () => {
    const certo = relatorio([chao("sem-gatilho", "sem-gatilho"), caso("3a", 3, "passou")], "sem-gatilho");
    expect(certo.resumo.pergunta_5).toBe("não roda neste modo");
    expect(certo.saida).toBe(0);
    expect(relatorio([chao("sem-gatilho", "sem-gatilho")], "sem-gatilho").saida).toBe(1); // a 3 devia ter rodado
    expect(relatorio([chao("sem-gatilho", "sem-gatilho"), caso("3a", 3, "falhou")], "sem-gatilho").saida).toBe(1);
    expect(relatorio([chao("com-gatilho", "com-gatilho"), caso("3a", 3, "passou")]).saida).toBe(1); // no padrão, faltam as outras
  });
  it("o modo medido vem do banco: gatilhos ligados com o falhar fechado anulado não é modo nenhum", () => {
    expect(modoMedido({ gatilhos: true, falharFechado: true, situacao: "de_pe" })).toBe("com-gatilho");
    expect(modoMedido({ gatilhos: false, falharFechado: false, situacao: "de_pe" })).toBe("sem-gatilho");
    expect(modoMedido({ gatilhos: true, falharFechado: false, situacao: "de_pe" })).toBe("desconhecido");
    expect(modoMedido({ gatilhos: false, falharFechado: true, situacao: "caida" })).toBe("desconhecido");
    expect(modoMedido({ gatilhos: true, falharFechado: true, situacao: "mudou" })).toBe("desconhecido");
  });
});

describe("a senha antiga não tranca o dono · o veredito", () => {
  const nao = { ok: false, status: 403, recusa: `{"code":"PT403","message":"A senha e o e-mail desta conta ${MSG_CREDENCIAL}."}` };
  const certo = { tentativas: [nao, nao], senhaIntacta: true, bancoRecusa: "recusou" as const, donaTrocou: true, reservaComASenhaNova: true, reservaComASenhaAntiga: false };
  it("passa só com a recusa provada e a dona trocando", () => {
    expect(vereditoDaCredencial(certo).estado).toBe("passou");
    expect(vereditoDaCredencial({ ...certo, donaTrocou: false }).estado).toBe("erro");
    expect(vereditoDaCredencial({ ...certo, bancoRecusa: "erro", tentativas: [{ ok: false, status: 500, recusa: "falha qualquer" }] }).estado).toBe("erro");
  });
  it("uma tentativa aceita, a senha mudada ou a reserva quebrada é 'falhou'", () => {
    expect(vereditoDaCredencial({ ...certo, tentativas: [nao, { ok: true, status: 200, recusa: "" }] }).estado).toBe("falhou");
    expect(vereditoDaCredencial({ ...certo, senhaIntacta: false }).estado).toBe("falhou");
    expect(vereditoDaCredencial({ ...certo, reservaComASenhaNova: false }).estado).toBe("falhou");
    expect(vereditoDaCredencial({ ...certo, reservaComASenhaAntiga: true }).estado).toBe("falhou");
  });
});

describe("as defesas de trás · um veredito por defesa", () => {
  const certo: Medicoes = {
    donaLiaAntes: true,
    donaEntraDepois: true,
    identidadeErradaNasceu: true,
    identidadeAindaLaNaTroca: true,
    trocaNaHora: { deuToken: false, status: 403, recusa: `A identidade do Hub desta conta ${MSG_S2_IDENTIDADE}.` },
    donaLeuComAErradaNaConta: false,
    erradaSaiuEmS: 12,
    desfeitasPeloSistema: 1,
    certaFicou: true,
    donaVoltouALer: true,
    codigosAntes: 1,
    codigosDepois: 0,
    trocaDepois: { deuToken: false, status: 404, recusa: "invalid flow state, no valid flow state found" },
    naSuspensao: { deuToken: false, status: 403, recusa: `${MSG_S2_SUSPENSA} nesta conta.`, veioCodigo: true },
  };
  const estados = (m: Partial<Medicoes>) => {
    const v = vereditoDasDefesas({ ...certo, ...m });
    return { entrada: v.entrada.estado, faxina: v.faxina.estado, codigo: v.codigo.estado, suspensao: v.suspensao.estado };
  };
  const token = { deuToken: true, status: 200, recusa: "" };
  it("tudo visto agindo: as quatro passam", () => {
    expect(estados({})).toEqual({ entrada: "passou", faxina: "passou", codigo: "passou", suspensao: "passou" });
  });
  it("cada defesa desligada derruba a sua, e só a sua", () => {
    expect(estados({ trocaNaHora: token })).toMatchObject({ entrada: "falhou", codigo: "passou" });
    expect(estados({ erradaSaiuEmS: null })).toMatchObject({ faxina: "falhou", entrada: "passou" });
    expect(estados({ certaFicou: false }).faxina).toBe("falhou");
    expect(estados({ donaLeuComAErradaNaConta: true }).faxina).toBe("falhou");
    expect(estados({ trocaDepois: token })).toMatchObject({ codigo: "falhou", suspensao: "passou" });
    expect(estados({ codigosDepois: 1 }).codigo).toBe("falhou");
    expect(estados({ naSuspensao: { ...token, veioCodigo: true } })).toMatchObject({ suspensao: "falhou", codigo: "passou" });
  });
  it("sem controle, ou se a identidade errada nem nasceu, nada 'passa': é 'erro'", () => {
    expect(estados({ donaEntraDepois: false })).toEqual({ entrada: "erro", faxina: "erro", codigo: "erro", suspensao: "erro" });
    expect(estados({ identidadeErradaNasceu: false, trocaNaHora: null, trocaDepois: null, codigosAntes: 0 })).toMatchObject({ entrada: "erro", faxina: "erro", codigo: "erro" });
  });
  it("recusa que não é a da defesa é 'erro'", () => {
    const outra = { deuToken: false, status: 403, recusa: "outra coisa" };
    expect(estados({ trocaNaHora: outra, trocaDepois: outra, naSuspensao: { ...outra, veioCodigo: true } })).toMatchObject({ entrada: "erro", codigo: "erro", suspensao: "erro" });
    expect(estados({ identidadeAindaLaNaTroca: false }).entrada).toBe("erro");
    expect(estados({ naSuspensao: { ...certo.naSuspensao, veioCodigo: false } }).suspensao).toBe("erro");
    expect(estados({ desfeitasPeloSistema: 0 }).faxina).toBe("erro");
  });
});

describe("leituras novas da prova", () => {
  it("o motivo da recusa sai da página como o Auth o deu, sem os códigos do HTML", () => {
    expect(motivoDaPagina('<h1>x</h1><p id="erro">Identity is already linked to another user [identity_already_exists]</p>')).toBe("Identity is already linked to another user [identity_already_exists]");
    expect(motivoDaPagina('<p id="erro">{&#34;msg&#34;:&#34;a&#34;}</p>')).toBe('{"msg":"a"}');
    expect(motivoDaPagina('<div class="caixa"></div><p class="erro" id="erro">A senha &#38; o resto</p>')).toBe("A senha & o resto"); // o erro no campo
    expect(motivoDaPagina('<p id="quem">sem sessão</p>')).toBeNull();
    expect(motivoDaPagina('<p id="erro"></p>')).toBeNull();
  });
  it("o número da sessão sai do token; token sem ele é erro", () => {
    const token = (dados: unknown) => ["x", Buffer.from(JSON.stringify(dados)).toString("base64url"), "y"].join(".");
    expect(sessaoDoToken(token({ session_id: "s-1" }))).toBe("s-1");
    expect(() => sessaoDoToken(token({}))).toThrow(/número da sessão/);
  });
});
