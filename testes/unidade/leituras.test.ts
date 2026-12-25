// As três leituras que decidem "negou" ou "caiu" nos casos de integração, o resumo com parcial e
// provisório juntos, e a limpeza dos registros antes de publicar.
import { describe, expect, it } from "vitest";
import { estadoDaPagina, leituraDaApi, recusaDoGancho } from "../../src/prova/mundo.ts";
import { limpar, valoresDe } from "../../src/prova/limpar-registros.ts";
import { tambemProvisorio, type ResultadoCaso } from "../../src/lib/veredito.ts";
import { relatorio } from "../../src/prova/rodar.ts";
import { MSG_H4_SEM_ACESSO } from "../../src/config.ts";

describe("leitura direta na API: só 200 com lista vazia é 'o banco negou'", () => {
  it("200 com linhas entrega; 200 vazio é negativa", () => {
    expect(leituraDaApi(200, [{ texto: "a" }], "x")).toEqual(["a"]);
    expect(leituraDaApi(200, [], "x")).toEqual([]);
  });
  it("qualquer outro status é erro do caso, não negativa", () => {
    for (const s of [0, 401, 403, 404, 500, 502, 503]) expect(() => leituraDaApi(s, [], "x"), String(s)).toThrow(/erro, não negativa/);
    expect(() => leituraDaApi(200, { message: "falha" }, "x")).toThrow(/erro, não negativa/);
  });
});

describe("página: só 401 e 403 são queda", () => {
  it("200 com registros entrega; 401 e 403 caíram", () => {
    expect(estadoDaPagina(200, '{"registros":["a"]}', "p")).toBe(true);
    expect(estadoDaPagina(401, "{}", "p")).toBe(false);
    expect(estadoDaPagina(403, "{}", "p")).toBe(false);
  });
  it("500, 502, 404 e 200 sem registros são erro do caso", () => {
    for (const s of [404, 500, 502, 503]) expect(() => estadoDaPagina(s, "{}", "p"), String(s)).toThrow(/erro, não queda/);
    expect(() => estadoDaPagina(200, '{"registros":[]}', "p")).toThrow(/sem registros/);
  });
});

describe("foi o gancho do Hub que recusou?", () => {
  it("só 4xx com a mensagem do gancho conta como recusa do H4", () => {
    expect(recusaDoGancho(403, `{"error_description":"${MSG_H4_SEM_ACESSO}."}`, MSG_H4_SEM_ACESSO)).toBe("recusou");
    expect(recusaDoGancho(400, '{"error":"invalid_grant"}', MSG_H4_SEM_ACESSO)).toBe("sem_mensagem");
    expect(recusaDoGancho(500, MSG_H4_SEM_ACESSO, MSG_H4_SEM_ACESSO)).toBe("erro");
    expect(recusaDoGancho(200, "{}", MSG_H4_SEM_ACESSO)).toBe("deixou");
  });
  it("as mensagens que os testes procuram são as que o SQL do gancho devolve", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { RAIZ, MSG_H4_TROCAR_SENHA } = await import("../../src/config.ts");
    const sql = readFileSync(join(RAIZ, "hub", "supabase", "migrations", "20261224000001_hub.sql"), "utf8");
    expect(sql).toContain(`nega('${MSG_H4_SEM_ACESSO}.')`);
    expect(sql).toContain(`nega('${MSG_H4_TROCAR_SENHA}`);
  });
});

const caso = (id: string, pergunta: ResultadoCaso["pergunta"], nucleo: boolean, estado: ResultadoCaso["estado"], semeado = false): ResultadoCaso => ({ id, pergunta, nucleo, titulo: id, estado, semeado });

describe("resumo: parcial e provisório aparecem juntos", () => {
  it("parcial com caso de segurança sem rodar, ou com ligação semeada, é também provisório", () => {
    expect(tambemProvisorio([caso("a", 6, true, "parcial"), caso("b", 6, false, "nao_respondido")])).toBe(true);
    expect(tambemProvisorio([caso("a", 5, true, "parcial", true)])).toBe(true);
    expect(tambemProvisorio([caso("a", 6, true, "parcial"), caso("b", 6, false, "passou")])).toBe(false);
    expect(tambemProvisorio([caso("a", 6, true, "passou"), caso("b", 6, false, "nao_respondido")])).toBe(false); // esse já é "provisório"
  });
  it("caso de segurança que rodou e saiu parcial é 'parcial', não 'provisório'; com erro, continua provisório", () => {
    const ultimaRodada = [caso("6a", 6, true, "passou"), caso("6d", 6, false, "parcial"), caso("6f", 6, true, "parcial")];
    expect(tambemProvisorio(ultimaRodada)).toBe(false);
    expect(relatorio(ultimaRodada).resumo.pergunta_6).toBe("parcial");
    expect(tambemProvisorio([...ultimaRodada, caso("6e", 6, false, "erro")])).toBe(true);
    expect(relatorio([caso("6a", 6, true, "passou"), caso("6d", 6, false, "parcial")]).resumo.pergunta_6).toBe("parcial"); // nunca "sim"
  });
  it("o relatório escreve os dois", () => {
    const rel = relatorio([caso("6f", 6, true, "parcial"), caso("6d", 6, false, "nao_respondido"), caso("5", 5, true, "parcial")]);
    expect(rel.resumo.pergunta_6).toBe("parcial e provisorio");
    expect(rel.resumo.pergunta_5).toBe("parcial");
    expect(rel.texto).toContain("**parcial e provisorio**");
  });
  it("o alto do relatório diz se o gatilho existe em A e em B, e avisa quando falta ou não foi medido", () => {
    const modoMedidoNoBanco = { a: "com-gatilho", b: "com-gatilho" };
    const com = (a?: boolean, b?: boolean) => relatorio([{ ...caso("0.1", 0, true, "passou"), evidencia: { modoMedidoNoBanco, gatilhoEmAuthIdentities: { a: { instalado: a }, b: { instalado: b } } } }]).texto;
    const alto = (t: string) => t.split("| Pergunta | Resultado |")[0]!;
    expect(alto(com(true, true))).toContain("Sistema A instalado; Sistema B instalado");
    expect(alto(com(true, true))).not.toContain("Atenção");
    expect(alto(com(true, false))).toMatch(/Sistema B NÃO instalado.*Atenção/);
    expect(alto(com())).toMatch(/não medido.*Atenção/);
    expect(alto(relatorio([caso("5", 5, true, "passou")]).texto)).toMatch(/não medido.*Atenção/);
  });
});

describe("limpeza dos registros antes de publicar", () => {
  const segredo = "S".repeat(24);
  it("tira os segredos da execução e tudo com cara de chave", () => {
    const jwt = ["ey", "JhbGciOiJFUzI1NiJ9", ".", "eyJzdWIiOiJhYmNkZWYifQ", ".", "assinatura123"].join("");
    const banco = ["postgresql://", "postgres:", "senha", "@127.0.0.1:54322/postgres"].join("");
    const texto = `chave=${segredo} token=${jwt} db=${banco} resto=mantido`;
    const limpo = limpar(texto, [segredo]);
    expect(limpo).not.toContain(segredo);
    expect(limpo).not.toContain(jwt);
    expect(limpo).not.toContain("senha@");
    expect(limpo).toContain("resto=mantido");
    expect(limpo.match(/\[removido\]/g)!.length).toBe(3);
  });
  it("não mexe em texto comum, como a mensagem de erro do teste 0.2a", () => {
    const msg = "URL must use HTTPS";
    expect(limpar(msg, [segredo])).toBe(msg);
  });
  it("recolhe todo texto longo de um JSON de segredos, em qualquer profundidade", () => {
    expect(valoresDe({ a: "curto", b: { c: "x".repeat(20), d: ["y".repeat(16), 3] } }).sort()).toEqual(["x".repeat(20), "y".repeat(16)].sort());
  });
});
