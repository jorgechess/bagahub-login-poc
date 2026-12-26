/**
 * Guarda na memória só por um tempo: o que não foi buscado some sozinho, sem depender de outro pedido chegar. É onde fica a
 * senha sorteada até ser mostrada. Guarda poucos: o mais antigo sai para o novo entrar.
 */
export class Passageiro<T> {
  private readonly itens = new Map<string, { valor: T; relogio: ReturnType<typeof setTimeout> }>();

  constructor(
    private readonly vidaMs: number,
    private readonly maximo = 20,
  ) {}

  get tamanho(): number {
    return this.itens.size;
  }
  ver(id: string): T | undefined {
    return this.itens.get(id)?.valor;
  }
  guardar(id: string, valor: T): void {
    this.tirar(id);
    for (const velho of this.itens.keys()) {
      if (this.itens.size < this.maximo) break;
      this.tirar(velho);
    }
    const relogio = setTimeout(() => void this.itens.delete(id), this.vidaMs);
    relogio.unref?.(); // não segura o servidor de pé
    this.itens.set(id, { valor, relogio });
  }
  tirar(id: string): T | undefined {
    const item = this.itens.get(id);
    if (item) clearTimeout(item.relogio);
    this.itens.delete(id);
    return item?.valor;
  }
}
