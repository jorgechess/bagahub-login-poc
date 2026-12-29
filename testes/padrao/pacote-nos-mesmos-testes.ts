// Liga o pacote por baixo dos testes da prova. O que não se aplica a ele é dito um por um, com o motivo; um nome que já não
// existe na prova faz o arquivo falhar, para esta lista não envelhecer calada.
import { afterAll, beforeEach, expect } from "vitest";
import { mundo } from "../sql/apoio.ts";

export function comOPacote(o: { todosViraram?: boolean; naoSeAplica?: Record<string, string> } = {}): void {
  mundo.pacote = true;
  mundo.todosViraram = o.todosViraram ?? false;
  const fora = o.naoSeAplica ?? {};
  const vistos = new Set<string>();
  beforeEach((c) => {
    const motivo = fora[c.task.name];
    if (motivo === undefined) return;
    vistos.add(c.task.name);
    c.skip(motivo);
  });
  afterAll(() => expect([...vistos].sort()).toEqual(Object.keys(fora).sort()));
}
