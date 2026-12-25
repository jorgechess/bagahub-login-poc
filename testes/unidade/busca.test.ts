// A busca só vale se ela acha o que é plantado. Os exemplos são montados em pedaços, para este arquivo
// não disparar a própria busca.
import { describe, expect, it } from "vitest";
import { achadosNoTexto, lerTermos, termosNaLinha } from "../../src/prova/busca-segredos.ts";

const junta = (...p: string[]) => p.join("");

describe("busca por segredo", () => {
  it("acha cada tipo plantado", () => {
    const plantados: Record<string, string> = {
      "token JWT": junta("ey", "JhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTYifQ", ".", "abcDEF123456"),
      "chave do Supabase": junta("sb_", "secret_", "AbCdEf123456"),
      "chave privada": junta("-----BEGIN EC ", "PRIVATE KEY", "-----"),
      "segredo de plataforma": junta("gh", "p_", "a".repeat(36)),
      "endereço de projeto no ar": junta("abcdefghijklmnopqrst", ".supabase", ".co"),
      "senha embaralhada": junta("$2", "b$10$", "N".repeat(53)),
      "endereço do Postgres com senha": junta("postgresql://", "usuario:", "senha", "@127.0.0.1:5432/postgres"),
      "e-mail fora dos domínios de teste": junta("alguem", "@", "provedor.com"),
      "caminho de pasta pessoal": junta("C:", "/Users", "/alguem/projeto"),
    };
    for (const [nome, texto] of Object.entries(plantados)) {
      expect(achadosNoTexto(`const x = "${texto}";`), nome).toContain(nome);
    }
  });
  it("não reclama dos endereços fictícios nem dos nomes de pacote", () => {
    const limpo = ['"ana_teste@contas.interno.test"', '"bia@exemplo.test"', "uses: supabase/setup-cli@v1", '"@electric-sql/pglite": "0.6.4"', "http://hub.invalid"].join("\n");
    expect(achadosNoTexto(limpo)).toEqual([]);
  });
});

describe("busca por termo proibido (lista local, fora do git)", () => {
  const termos = lerTermos("# comentário\n\nNomeReal\n  Outro Nome  \nProjeto\n");

  it("lê a lista ignorando comentário, linha vazia e espaço nas pontas", () => {
    expect(termos).toEqual(["NomeReal", "Outro Nome", "Projeto"]);
  });
  it("acha o termo sem diferenciar maiúsculas, no meio de outra palavra também", () => {
    expect(termosNaLinha("isto cita o nomereal aqui", termos)).toEqual(["NomeReal"]);
    expect(termosNaLinha("OUTRO NOME e SubProjetoX", termos)).toEqual(["Outro Nome", "Projeto"]);
    expect(termosNaLinha("nada de mais", termos)).toEqual([]);
  });
  it("o nome do pacote é a única exceção, e só ele", () => {
    const curto = junta("ba", "ga");
    const lista = [junta(curto, "hub"), curto];
    expect(termosNaLinha(`"name": "${junta(curto, "hub")}-login-poc",`, lista)).toEqual([]);
    expect(termosNaLinha(junta("login central do ", curto, "Hub"), lista)).toEqual(lista);
  });
  it("sem lista, não acha termo nenhum (por isso a busca avisa quando o arquivo falta)", () => {
    expect(termosNaLinha("qualquer coisa", [])).toEqual([]);
  });
});
