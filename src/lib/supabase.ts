// Cliente mínimo do Supabase por HTTP puro (Auth e API de dados). Sem biblioteca: cada chamada da prova
// fica visível e não depende da versão de um pacote.

export interface Resposta<T = unknown> {
  ok: boolean;
  status: number;
  corpo: T;
}

async function chamar<T>(url: string, init: RequestInit, tempoMs = 8000): Promise<Resposta<T>> {
  const r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(tempoMs) });
  const texto = await r.text();
  let corpo: unknown = texto;
  try {
    corpo = texto ? JSON.parse(texto) : null;
  } catch {
    /* corpo não é JSON */
  }
  return { ok: r.ok, status: r.status, corpo: corpo as T };
}

/**
 * As chaves novas do Supabase (sb_...) não são tokens: vão só em apikey, que é como o projeto hospedado as aceitou. As
 * antigas vão nos dois. O token da pessoa, quando há, vai sempre em authorization.
 */
function cabecalhos(chave: string, bearer?: string): Record<string, string> {
  const quem = bearer ?? (chave.startsWith("sb_") ? undefined : chave);
  return { apikey: chave, "content-type": "application/json", ...(quem ? { authorization: `Bearer ${quem}` } : {}) };
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  provider_token?: string;
  user?: Usuario;
}

export interface Identidade {
  id: string;
  identity_id?: string;
  user_id: string;
  provider: string;
  provider_id?: string;
  identity_data?: Record<string, unknown>;
}

export interface Usuario {
  id: string;
  email?: string;
  new_email?: string;
  email_confirmed_at?: string;
  identities?: Identidade[];
  app_metadata?: Record<string, unknown>;
  factors?: { id: string; status: string; factor_type?: string; created_at?: string }[];
}

export class Auth {
  constructor(
    readonly base: string,
    private readonly chave: string,
  ) {}

  private cab = (bearer?: string) => cabecalhos(this.chave, bearer);
  private post<T>(caminho: string, corpo: unknown, bearer?: string) {
    return chamar<T>(`${this.base}/auth/v1${caminho}`, { method: "POST", headers: this.cab(bearer), body: JSON.stringify(corpo) });
  }

  saude = () => chamar<{ version?: string; name?: string }>(`${this.base}/auth/v1/health`, { headers: this.cab() });
  senha = (email: string, password: string) => this.post<Tokens>("/token?grant_type=password", { email, password });
  renovar = (refresh_token: string) => this.post<Tokens>("/token?grant_type=refresh_token", { refresh_token });
  trocarCodigo = (auth_code: string, code_verifier: string) => this.post<Tokens>("/token?grant_type=pkce", { auth_code, code_verifier });
  cadastrar = (email: string, password: string) => this.post<unknown>("/signup", { email, password });
  linkPorEmail = (email: string) => this.post<unknown>("/otp", { email, create_user: true });
  recuperar = (email: string) => this.post<unknown>("/recover", { email });
  sair = (acesso: string) => this.post<unknown>("/logout", {}, acesso);
  /** Encerra só ESTA sessão. O /logout comum encerra todas as da conta, em todos os aparelhos. */
  sairDaqui = (acesso: string) => this.post<unknown>("/logout?scope=local", {}, acesso);

  usuario = (acesso: string) => chamar<Usuario>(`${this.base}/auth/v1/user`, { headers: this.cab(acesso) });
  atualizar = (acesso: string, corpo: Record<string, unknown>) =>
    chamar<Usuario>(`${this.base}/auth/v1/user`, { method: "PUT", headers: this.cab(acesso), body: JSON.stringify(corpo) });

  /** Endereço para o navegador começar o login por um provedor (fluxo com PKCE). */
  urlProvedor(provedor: string, voltarPara: string, desafio: string): string {
    const q = new URLSearchParams({ provider: provedor, redirect_to: voltarPara, code_challenge: desafio, code_challenge_method: "s256" });
    return `${this.base}/auth/v1/authorize?${q}`;
  }

  /** Endereço para ligar uma identidade à conta que está logada. */
  async urlLigar(acesso: string, provedor: string, voltarPara: string, desafio: string): Promise<Resposta<{ url?: string }>> {
    const q = new URLSearchParams({
      provider: provedor,
      redirect_to: voltarPara,
      code_challenge: desafio,
      code_challenge_method: "s256",
      skip_http_redirect: "true",
    });
    return chamar<{ url?: string }>(`${this.base}/auth/v1/user/identities/authorize?${q}`, { headers: this.cab(acesso) });
  }

  desligar = (acesso: string, identidadeId: string) =>
    chamar<unknown>(`${this.base}/auth/v1/user/identities/${identidadeId}`, { method: "DELETE", headers: this.cab(acesso) });

  // Servidor OAuth do Hub (a página de consentimento usa; os testes também, para aprovar direto pela API).
  detalhesDaAutorizacao = (acesso: string, id: string) =>
    chamar<{ authorization_id?: string; redirect_url?: string; redirect_uri?: string; client?: { id: string; name?: string } }>(
      `${this.base}/auth/v1/oauth/authorizations/${encodeURIComponent(id)}`,
      { headers: this.cab(acesso) },
    );
  consentir = (acesso: string, id: string, action: "approve" | "deny") =>
    this.post<{ redirect_url?: string }>(`/oauth/authorizations/${encodeURIComponent(id)}/consent`, { action }, acesso);

  // Verificação em duas etapas, por aplicativo de códigos (TOTP).
  ligarFator = (acesso: string, nome: string) => this.post<{ id?: string; totp?: { secret?: string; uri?: string } }>("/factors", { factor_type: "totp", friendly_name: nome }, acesso);
  desafiarFator = (acesso: string, id: string) => this.post<{ id?: string }>(`/factors/${encodeURIComponent(id)}/challenge`, {}, acesso);
  conferirFator = (acesso: string, id: string, challenge_id: string, code: string) => this.post<Tokens>(`/factors/${encodeURIComponent(id)}/verify`, { challenge_id, code }, acesso);

  // Administrador (só com a chave de serviço).
  apagarFator = (usuario: string, id: string) =>
    chamar<unknown>(`${this.base}/auth/v1/admin/users/${encodeURIComponent(usuario)}/factors/${encodeURIComponent(id)}`, { method: "DELETE", headers: this.cab() });
  fatoresDe = (usuario: string) => chamar<unknown[] | null>(`${this.base}/auth/v1/admin/users/${encodeURIComponent(usuario)}/factors`, { headers: this.cab() });
  criarUsuario = (corpo: Record<string, unknown>) => this.post<Usuario & { msg?: string; message?: string }>("/admin/users", corpo);
  mudarUsuario = (id: string, corpo: Record<string, unknown>) => chamar<unknown>(`${this.base}/auth/v1/admin/users/${id}`, { method: "PUT", headers: this.cab(), body: JSON.stringify(corpo) });
  apagarUsuario = (id: string) => chamar<unknown>(`${this.base}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: this.cab() });
  criarClienteOAuth = (corpo: Record<string, unknown>) => this.post<{ client_id?: string; client_secret?: string }>("/admin/oauth/clients", corpo);
  criarProvedor = (corpo: Record<string, unknown>) => this.post<{ id?: string; message?: string; msg?: string; error_code?: string }>("/admin/custom-providers", corpo);
}

/**
 * API de dados (PostgREST). `bearer` é o token da pessoa; sem ele vale a própria chave. `esquema`: onde moram as tabelas e
 * funções, se não for em public. Ele precisa estar entre os esquemas expostos do projeto.
 */
export class Dados {
  constructor(
    readonly base: string,
    private readonly chave: string,
    private readonly bearer?: string,
    private readonly esquema?: string,
  ) {}

  private cab(extra: Record<string, string> = {}): Record<string, string> {
    return { ...cabecalhos(this.chave, this.bearer), ...(this.esquema ? { "accept-profile": this.esquema, "content-profile": this.esquema } : {}), ...extra };
  }

  ler<T = Record<string, unknown>>(tabela: string, consulta = "select=*") {
    return chamar<T[]>(`${this.base}/rest/v1/${tabela}?${consulta}`, { headers: this.cab() });
  }
  inserir<T = Record<string, unknown>>(tabela: string, linhas: unknown, opcoes = "return=representation") {
    return chamar<T[]>(`${this.base}/rest/v1/${tabela}`, { method: "POST", headers: this.cab({ prefer: opcoes }), body: JSON.stringify(linhas) });
  }
  gravar<T = Record<string, unknown>>(tabela: string, linhas: unknown, conflito: string) {
    return chamar<T[]>(`${this.base}/rest/v1/${tabela}?on_conflict=${conflito}`, {
      method: "POST",
      headers: this.cab({ prefer: "return=representation,resolution=merge-duplicates" }),
      body: JSON.stringify(linhas),
    });
  }
  mudar<T = Record<string, unknown>>(tabela: string, filtro: string, valores: unknown) {
    return chamar<T[]>(`${this.base}/rest/v1/${tabela}?${filtro}`, { method: "PATCH", headers: this.cab({ prefer: "return=representation" }), body: JSON.stringify(valores) });
  }
  apagar<T = Record<string, unknown>>(tabela: string, filtro: string) {
    return chamar<T[]>(`${this.base}/rest/v1/${tabela}?${filtro}`, { method: "DELETE", headers: this.cab({ prefer: "return=representation" }) });
  }
  rpc<T = unknown>(funcao: string, args: Record<string, unknown>, tempoMs = 8000) {
    return chamar<T>(`${this.base}/rest/v1/rpc/${funcao}`, { method: "POST", headers: this.cab(), body: JSON.stringify(args) }, tempoMs);
  }
}

/** Conta linhas de auth.users pela API de administrador. É a evidência dos casos "nenhuma conta nasceu". */
export async function contarUsuarios(base: string, chaveServico: string): Promise<number> {
  const r = await chamar<{ users?: unknown[] }>(`${base}/auth/v1/admin/users?page=1&per_page=1000`, { headers: cabecalhos(chaveServico) });
  if (!r.ok || !Array.isArray(r.corpo?.users)) throw new Error(`não consegui listar usuários (${r.status})`);
  return r.corpo.users.length;
}

/** A conta, com o status: "não existe" (404) não é o mesmo que "não consegui ver". */
export const consultarUsuario = (base: string, chaveServico: string, id: string) => chamar<Usuario>(`${base}/auth/v1/admin/users/${id}`, { headers: cabecalhos(chaveServico) });
export async function buscarUsuario(base: string, chaveServico: string, id: string): Promise<Usuario | null> {
  const r = await consultarUsuario(base, chaveServico, id);
  return r.ok ? r.corpo : null;
}
