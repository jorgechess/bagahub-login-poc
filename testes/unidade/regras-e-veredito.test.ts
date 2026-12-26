import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { destinoSeguro, ehEnderecoInterno, enderecoInterno, enderecoQueNaoExiste, escaparIlike, hashDaChave, nickValido, novoPkce } from "../../src/lib/regras.ts";
import { aplicarProvisorio, codigoDeSaida, completar, resumo, vereditoDaPergunta, vereditoTempo, type CasoPrevisto, type ResultadoCaso } from "../../src/lib/veredito.ts";
import { relatorio, rodarGrupos } from "../../src/prova/rodar.ts";
import { lerChavesDoStatus } from "../../src/prova/preparar.ts";
import type { Grupo } from "../../src/prova/casos.ts";
import type { Mundo } from "../../src/prova/mundo.ts";

describe("nick e endereço interno", () => {
  it("aceita o formato do nick e recusa o resto", () => {
    for (const n of ["ana_teste", "ana.teste", "Ana-Teste9", "abc"]) expect(nickValido(n), n).toBe(true);
    for (const n of ["ab", "a".repeat(31), "ana teste", "ana@teste", "ana%", "", "ana/teste"]) expect(nickValido(n), n).toBe(false);
  });
  it("nicks parecidos dão endereços diferentes; maiúsculas não mudam o endereço", () => {
    expect(enderecoInterno("ana_teste")).not.toBe(enderecoInterno("ana.teste"));
    expect(enderecoInterno("Ana_Teste")).toBe(enderecoInterno("ana_teste"));
    expect(ehEnderecoInterno(enderecoInterno("ana_teste"))).toBe(true);
    expect(ehEnderecoInterno("bia@exemplo.test")).toBe(false);
  });
  it("o endereço de nick inválido muda a cada chamada e fica no domínio interno", () => {
    const a = enderecoQueNaoExiste();
    expect(a).not.toBe(enderecoQueNaoExiste());
    expect(ehEnderecoInterno(a)).toBe(true);
  });
  it("escapa os curingas do ilike", () => {
    expect(escaparIlike("ana_teste")).toBe("ana\\_teste");
    expect(escaparIlike("100%")).toBe("100\\%");
  });
});

describe("destino depois do login: só caminho interno", () => {
  it("mantém caminho interno com consulta", () => {
    expect(destinoSeguro("/oauth/consent?authorization_id=abc")).toBe("/oauth/consent?authorization_id=abc");
    expect(destinoSeguro("/conta")).toBe("/conta");
  });
  it("manda para a página inicial tudo que sai do Hub", () => {
    for (const ruim of ["https://fora.test/x", "//fora.test/x", "/\\fora.test", "javascript:alert(1)", "fora.test", "", null, undefined, "/\u0000x", "http:/fora.test"]) {
      expect(destinoSeguro(ruim), String(ruim)).toBe("/");
    }
  });
  it("nenhuma forma de escrever leva o navegador para outro site: pontos, codificado, barra invertida, controle", () => {
    const pedacos = ["/", "//", ".", "..", "%2e", "%2E%2e", "%2f", "\\", "%5c", "\t", "%09", "\n", "\u007f", "\u2028", "@", "x"];
    let vistos = 0;
    for (const a of pedacos) for (const b of pedacos) for (const c of pedacos) for (const d of pedacos) {
      const escrito = `/${a}${b}${c}${d}/fora.test`;
      const destino = destinoSeguro(escrito);
      // O que o navegador faz com o Location: resolve contra a página em que está.
      if (new URL(destino, "https://hub.test/login").origin !== "https://hub.test") throw new Error(`${JSON.stringify(escrito)} leva a ${destino}`);
      // E passar de novo pela conferência não muda nada: o destino guardado é o mesmo que será usado.
      if (destinoSeguro(destino) !== destino) throw new Error(`${JSON.stringify(escrito)} muda na segunda conferência`);
      vistos++;
    }
    expect(vistos).toBe(pedacos.length ** 4);
    for (const ruim of ["/.//fora.test", "/%2e//fora.test", "/x/..//fora.test", "/././/fora.test?a=1"]) expect(destinoSeguro(ruim), ruim).toBe("/");
    expect(destinoSeguro("/conta?volta=//x")).toBe("/conta?volta=//x"); // na consulta não é endereço
  });
});

describe("PKCE e chave do sistema", () => {
  it("o desafio é o SHA-256 do verificador, em base64url", () => {
    const p = novoPkce();
    expect(p.verificador.length).toBeGreaterThanOrEqual(43);
    expect(p.desafio).toBe(createHash("sha256").update(p.verificador).digest("base64url"));
  });
  it("o hash da chave é hexadecimal de 64 caracteres e muda com a chave", () => {
    expect(hashDaChave("a")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDaChave("a")).not.toBe(hashDaChave("b"));
  });
});

const caso = (id: string, pergunta: ResultadoCaso["pergunta"], nucleo: boolean, estado: ResultadoCaso["estado"], semeado = false): ResultadoCaso => ({ id, pergunta, nucleo, titulo: id, estado, semeado });

describe("veredito: nada vira sim por ausência", () => {
  it("sem nenhum caso de núcleo: não respondido", () => {
    expect(vereditoDaPergunta([])).toBe("nao_respondido");
    expect(vereditoDaPergunta([caso("x", 1, false, "passou")])).toBe("nao_respondido");
  });
  it("núcleo sem resposta ou com erro: não respondido, mesmo com outros casos passando", () => {
    expect(vereditoDaPergunta([caso("a", 1, true, "passou"), caso("b", 1, true, "nao_respondido")])).toBe("nao_respondido");
    expect(vereditoDaPergunta([caso("a", 1, true, "passou"), caso("b", 1, true, "erro")])).toBe("nao_respondido");
  });
  it("qualquer falha, de núcleo ou de segurança: não", () => {
    expect(vereditoDaPergunta([caso("a", 3, true, "passou"), caso("b", 3, false, "falhou")])).toBe("nao");
    expect(vereditoDaPergunta([caso("a", 3, true, "falhou"), caso("b", 3, true, "nao_respondido")])).toBe("nao");
  });
  it("parcial vence provisório; provisório vence sim", () => {
    expect(vereditoDaPergunta([caso("a", 6, true, "passou"), caso("b", 6, true, "parcial")])).toBe("parcial");
    expect(vereditoDaPergunta([caso("a", 3, true, "passou"), caso("b", 3, false, "nao_respondido")])).toBe("provisorio");
    expect(vereditoDaPergunta([caso("a", 5, true, "passou", true)])).toBe("provisorio");
    expect(vereditoDaPergunta([caso("a", 2, true, "passou")])).toBe("sim");
  });
  it("caso previsto que não rodou entra como não respondido", () => {
    const previstos: CasoPrevisto[] = [{ id: "a", pergunta: 1, nucleo: true, titulo: "a" }, { id: "b", pergunta: 1, nucleo: true, titulo: "b" }];
    const tudo = completar(previstos, [caso("a", 1, true, "passou")]);
    expect(tudo.find((c) => c.id === "b")?.estado).toBe("nao_respondido");
    expect(resumo(tudo).pergunta_1).toBe("nao_respondido");
  });
  it("perguntas 3, 4 e 6 sem caso de segurança aprovado saem provisórias", () => {
    const casos = [caso("3a", 3, true, "passou"), caso("2", 2, true, "passou")];
    const r = aplicarProvisorio(resumo(casos), casos);
    expect(r.pergunta_3).toBe("provisorio");
    expect(r.pergunta_2).toBe("sim");
  });
  it("o processo só termina com zero se nada ficou em não nem em não respondido", () => {
    expect(codigoDeSaida({ p: "sim", q: "provisorio", r: "parcial" }, [])).toBe(0);
    expect(codigoDeSaida({ p: "sim", q: "nao_respondido" }, [])).toBe(1);
    expect(codigoDeSaida({ p: "nao" }, [])).toBe(1);
    // Caso de segurança que erra não derruba a pergunta, mas derruba a execução. Parcial, não.
    for (const [estado, saida] of [["passou", 0], ["parcial", 0], ["erro", 1], ["falhou", 1], ["nao_respondido", 1]] as const) {
      expect(codigoDeSaida({ p: "parcial" }, [caso("a", 6, true, "passou"), caso("b", 6, false, estado)]), estado).toBe(saida);
    }
  });
});

describe("teste 5: um resultado para cada combinação de tempos", () => {
  it("página e API no prazo: sim", () => expect(vereditoTempo(60, 62, 240)).toBe("sim"));
  it("página no prazo e API acima do prazo: parcial", () => {
    expect(vereditoTempo(60, 62, 301)).toBe("parcial");
    expect(vereditoTempo(60, 62, null)).toBe("parcial"); // a API nunca negou dentro do limite medido
  });
  it("página acima do prazo, ou que nunca negou: não", () => {
    expect(vereditoTempo(301, 10, 10)).toBe("nao");
    expect(vereditoTempo(null, 10, 10)).toBe("nao");
  });
  it("nada medido: não respondido", () => expect(vereditoTempo(null, null, null)).toBe("nao_respondido"));
  it("exatamente no prazo conta como no prazo", () => expect(vereditoTempo(300, 300, 300)).toBe("sim"));
});

describe("o executor dos casos", () => {
  const previsto = (id: string, nucleo = true): CasoPrevisto => ({ id, pergunta: 1, nucleo, titulo: id });
  const mundoFalso = (provedorOk: boolean) => async () => ({ provedorOk }) as unknown as Mundo;

  it("ambiente que não subiu: todos os casos saem não respondidos e a saída é de erro", async () => {
    const grupos: Grupo[] = [{ nome: "g", previstos: [previsto("a"), previsto("b")], rodar: async (_m, reg) => reg("a", { estado: "passou" }) }];
    const casos = await rodarGrupos(grupos, async () => {
      throw new Error("supabase não subiu");
    });
    expect(casos.map((c) => c.estado)).toEqual(["nao_respondido", "nao_respondido"]);
    expect(casos[0]!.motivo).toMatch(/não ficou pronto/);
    expect(relatorio(casos).saida).toBe(1);
  });
  it("grupo que depende do provedor recusado não roda e não passa", async () => {
    let rodou = false;
    const grupos: Grupo[] = [{ nome: "g", precisaProvedor: true, previstos: [previsto("a")], rodar: async () => void (rodou = true) }];
    const casos = await rodarGrupos(grupos, mundoFalso(false));
    expect(rodou).toBe(false);
    expect(casos[0]!.estado).toBe("nao_respondido");
  });
  it("grupo que para no meio: o que já foi registrado fica; o resto vira erro", async () => {
    const grupos: Grupo[] = [
      {
        nome: "g",
        previstos: [previsto("a"), previsto("b")],
        rodar: async (_m, reg) => {
          reg("a", { estado: "passou" });
          throw new Error("caiu");
        },
      },
    ];
    const casos = await rodarGrupos(grupos, mundoFalso(true));
    expect(casos.map((c) => c.estado)).toEqual(["passou", "erro"]);
    expect(relatorio(casos).resumo.pergunta_1).toBe("nao_respondido");
  });
  it("grupo que termina sem registrar um caso, e grupo sem montagem: não respondido", async () => {
    const grupos: Grupo[] = [
      { nome: "g1", previstos: [previsto("a"), previsto("b")], rodar: async (_m, reg) => reg("a", { estado: "passou" }) },
      { nome: "g2", previstos: [previsto("c", false)] },
    ];
    const casos = await rodarGrupos(grupos, mundoFalso(true));
    expect(casos.map((c) => `${c.id}:${c.estado}`)).toEqual(["a:passou", "b:nao_respondido", "c:nao_respondido"]);
  });
  it("registrar um caso que não está previsto derruba o grupo", async () => {
    const grupos: Grupo[] = [{ nome: "g", previstos: [previsto("a")], rodar: async (_m, reg) => reg("zzz", { estado: "passou" }) }];
    const casos = await rodarGrupos(grupos, mundoFalso(true));
    expect(casos.find((c) => c.id === "a")?.estado).toBe("erro");
    expect(casos.some((c) => c.id === "zzz")).toBe(false);
  });
  it("o relatório mostra um resultado por pergunta e marca a ligação semeada", () => {
    const rel = relatorio([caso("5", 5, true, "passou", true)]);
    expect(rel.texto).toContain("ligação semeada");
    expect(rel.resumo.pergunta_5).toBe("provisorio");
    expect(rel.resumo.pergunta_1).toBe("nao_respondido");
  });
});

describe("leitura das chaves do supabase status", () => {
  it("aceita os nomes antigos e os novos", () => {
    const antigo = lerChavesDoStatus('API_URL="http://127.0.0.1:54321"\nANON_KEY="valor-a"\nSERVICE_ROLE_KEY="valor-s"\nDB_URL="postgresql://x"\n');
    expect(antigo).toEqual({ anon: "valor-a", servico: "valor-s", db: "postgresql://x" });
    const novo = lerChavesDoStatus("PUBLISHABLE_KEY=valor-p\r\nSECRET_KEY=valor-k\r\nDB_URL=postgresql://y\r\n");
    expect(novo).toEqual({ anon: "valor-p", servico: "valor-k", db: "postgresql://y" });
  });
  it("falha em voz alta quando falta chave", () => {
    expect(() => lerChavesDoStatus("API_URL=x\n")).toThrow(/não achei as chaves/);
  });
});
