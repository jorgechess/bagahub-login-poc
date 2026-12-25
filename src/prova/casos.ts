// Os casos de integração. Rodam contra os três Supabase locais, no GitHub Actions.
// Cada grupo registra um resultado por caso. O que não for registrado sai "não respondido" no resumo.
//
// Regras de leitura que valem para todos os casos:
// - "o banco negou" é só resposta 200 com lista vazia; outro status derruba o caso como erro (mundo.lerNaApi);
// - "a página caiu" é só 401 ou 403; outro status derruba o caso como erro (mundo.paginaEntrega);
// - toda negativa tem um controle positivo ao lado; sem o controle, o caso sai "erro", nunca "passou".
import { execFileSync } from "node:child_process";
import bcrypt from "bcryptjs";
import { JANELA_BANCO_S, MSG_H4_SEM_ACESSO, MSG_H4_TROCAR_SENHA, PRAZO_S, PROVEDOR_GOOGLE_FALSO, urlApi, urlWeb } from "../config.ts";
import { Auth, Dados } from "../lib/supabase.ts";
import { enderecoInterno, segredoAleatorio } from "../lib/regras.ts";
import { vereditoTempo, type CasoPrevisto, type EstadoCaso } from "../lib/veredito.ts";
import { Mundo, dormir, recusaDoGancho, type PessoaTeste } from "./mundo.ts";
import { Navegador } from "./navegador.ts";

export interface Parcial {
  estado: EstadoCaso;
  motivo?: string;
  evidencia?: unknown;
  semeado?: boolean;
}
export type Registrar = (id: string, r: Parcial) => void;

export interface Grupo {
  nome: string;
  previstos: CasoPrevisto[];
  /** O grupo inteiro depende do provedor próprio (teste 0.2). Sem ele, sai "não respondido". */
  precisaProvedor?: boolean;
  /** Sem `rodar`: caso previsto e ainda não montado. */
  rodar?: (m: Mundo, reg: Registrar) => Promise<void>;
}

const c = (id: string, pergunta: CasoPrevisto["pergunta"], nucleo: boolean, titulo: string): CasoPrevisto => ({ id, pergunta, nucleo, titulo });
const veredito = (certo: boolean, evidencia: unknown, motivo?: string, semeado = false): Parcial =>
  certo ? { estado: "passou", evidencia, semeado } : { estado: "falhou", evidencia, motivo, semeado };

async function acessoDoHub(m: Mundo, p: PessoaTeste): Promise<string> {
  const r = await m.hub.auth.senha(p.email, p.senha);
  if (!r.ok) throw new Error(`${p.nick} não conseguiu sessão no Hub (${r.status})`);
  return r.corpo.access_token;
}

/** Cadastra no Hub uma pessoa sem conta em sistema nenhum. */
async function cadastrar(m: Mundo, nick: string, extra: Record<string, unknown> = {}): Promise<PessoaTeste> {
  const senha = segredoAleatorio(18);
  const r = await m.time<{ id?: string; email?: string }>("/equipe/pessoas", { nick, senha, ...extra });
  if (r.status !== 201 || !r.corpo.id || !r.corpo.email) throw new Error(`cadastro de ${nick} falhou (${r.status})`);
  const p: PessoaTeste = { nick, hubId: r.corpo.id, senha, email: r.corpo.email, conta: {} };
  m.pessoas.set(nick, p);
  return p;
}

/** Pessoas e contas fictícias de todos os casos. */
export async function semear(m: Mundo): Promise<void> {
  await m.semearDono();
  for (const nick of ["ana_teste", "ana.teste", "dani_teste", "edu_teste", "fabi_teste", "gil_teste", "hugo_teste", "iris_teste", "jana_teste", "kelly_teste"]) {
    await m.semearPessoa(nick, { a: "existente" });
  }
  await m.semearPessoa("eva_teste", { a: "existente" }, { trocarSenha: true });
  await m.semearPessoa("bia_teste", { b: "existente" });
  await m.semearPessoa("lia_teste", { a: "a_criar", b: "a_criar" });
  // O Caio existe só no Sistema A. Ninguém no Hub é ele (até o caso 3c2 cadastrar o Caio de verdade).
  const caio = await m.contaNoSistema("a", "caio_teste", enderecoInterno("caio_teste"));
  m.pessoas.set("caio_no_a", { nick: "caio_teste", hubId: "", senha: "", email: caio.email, conta: { a: caio } });
}

export const GRUPOS: Grupo[] = [
  // ------------------------------------------------------------------------------------------------ teste 0
  {
    nome: "0 · o chão",
    previstos: [c("0.1", 0, true, "Três instâncias no mesmo executor"), c("0.2a", 0, true, "O provedor próprio aceita o Hub local (degrau a)")],
    async rodar(m, reg) {
      const saude = await Promise.all((["hub", "a", "b"] as const).map((p) => new Auth(urlApi(p), m.amb.chaves[p].anon).saude()));
      const medir = (cmd: string, args: string[]) => {
        try {
          return execFileSync(cmd, args, { encoding: "utf8" }).trim().split(/\r?\n/);
        } catch {
          return ["(não medido)"];
        }
      };
      const sessao = await m.hub.auth.senha(m.dono.email, m.dono.senha);
      const eu = sessao.ok ? await m.hub.auth.usuario(sessao.corpo.access_token) : null;
      reg(
        "0.1",
        veredito(
          saude.every((s) => s.ok) && eu?.ok === true,
          {
            versoesAuth: m.amb.versoesAuth,
            saude: saude.map((s) => s.status),
            hubAceitaOProprioToken: eu?.ok ?? false,
            memoria: medir("free", ["-m"]),
            conteineres: medir("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.MemUsage}}"]),
          },
          "alguma instância não respondeu, ou o Hub não aceitou o token que ele mesmo emitiu",
        ),
      );
      // O Hub continua local; o que os sistemas recebem como emissor é o endereço HTTPS temporário dele.
      reg("0.2a", veredito(m.provedorOk, { emissor: m.amb.emissor, ...m.amb.provedor }, "o Auth dos sistemas recusou o Hub como emissor (ver a mensagem na evidência)"));
    },
  },

  // ------------------------------------------------------------------------------------------------ teste 2
  {
    nome: "2 · senhas sem troca",
    previstos: [c("2", 2, true, "Senha embaralhada de um sistema entra no Hub sem troca")],
    async rodar(m, reg) {
      const senha = segredoAleatorio(18);
      const origem = await m.sis.a.admin.criarUsuario({ email: enderecoInterno("origem_senha"), password: senha, email_confirm: true });
      if (!origem.ok || !origem.corpo.id) throw new Error("conta de origem não criada no Sistema A");
      const hash = m.sql("a", `select encrypted_password from auth.users where id = ${Mundo.uuid(origem.corpo.id)}`)[0]![0]!;
      const cad = await m.time<{ id?: string; email?: string }>("/equipe/pessoas", { nick: "senha_teste", password_hash: hash });
      const entrou = cad.corpo.email ? (await m.hub.auth.senha(cad.corpo.email, senha)).ok : false;
      const comSenhaErrada = cad.corpo.email ? (await m.hub.auth.senha(cad.corpo.email, segredoAleatorio(18))).ok : true;
      const noHub = cad.corpo.id ? m.sql("hub", `select encrypted_password from auth.users where id = ${Mundo.uuid(cad.corpo.id)}`)[0]?.[0] : null;

      const formatos: Record<string, boolean> = {};
      for (const prefixo of ["$2a$", "$2b$", "$2y$"]) {
        const s = segredoAleatorio(18);
        const h = bcrypt.hashSync(s, 10).replace(/^\$2[aby]\$/, prefixo);
        const r = await m.time<{ email?: string }>("/equipe/pessoas", { nick: `fmt_${prefixo.slice(1, 3)}`, password_hash: h });
        formatos[prefixo] = r.corpo.email ? (await m.hub.auth.senha(r.corpo.email, s)).ok : false;
      }
      const evidencia = { cadastro: cad.status, entrouComASenhaAntiga: entrou, senhaErradaRecusada: !comSenhaErrada, mesmoValorNoHub: noHub === hash, prefixoDeOrigem: hash.slice(0, 4), formatos };
      if (!entrou || comSenhaErrada) return reg("2", { estado: "falhou", evidencia, motivo: "a senha trazida do Sistema A não entrou no Hub, ou uma senha errada entrou" });
      const todos = Object.values(formatos).every(Boolean) && noHub === hash;
      reg("2", todos ? { estado: "passou", evidencia } : { estado: "parcial", evidencia, motivo: "entrou, mas algum formato falhou ou o valor guardado mudou" });
    },
  },

  // ------------------------------------------------------------------------------- teste 4 (lado do Hub)
  {
    nome: "4 · barrar quem não é cadastrado ou não tem acesso",
    previstos: [
      c("4a", 4, true, "Google falso desconhecido não cria conta em lugar nenhum"),
      c("4b", 4, true, "Cadastrada liga o Google falso e entra com ele"),
      c("4f", 4, true, "Cadastrada sem acesso ao sistema é negada pela página"),
      c("4g", 4, true, "Aprovar direto pela API: o gancho do token do Hub recusa quem não tem acesso"),
      c("4e", 4, false, "Cadastro público recusado nos três; Google direto no sistema recusado"),
      c("4h", 4, false, "O que o token do sistema alcança no Hub (o sistema consegue ler a conta da pessoa)"),
      c("4i", 4, false, "Destino do login só aceita caminho interno"),
    ],
    async rodar(m, reg) {
      const contas = () => ({ hub: m.contarContas("hub"), a: m.contarContas("a"), b: m.contarContas("b") });
      const iguais = (x: ReturnType<typeof contas>, y: ReturnType<typeof contas>) => x.hub === y.hub && x.a === y.a && x.b === y.b;
      let pendente4a: Parcial = { estado: "nao_respondido" };

      // 4a (o resultado só vale se o 4b, que é o controle, mostrar que o Google falso funciona)
      {
        const antes = contas();
        const nav = new Navegador();
        await m.escolherNoFalso(nav, "desconhecida");
        const v = await nav.ir(`${urlWeb("hub")}/login/google`);
        const inicio = await nav.ir(`${urlWeb("hub")}/`);
        const depois = contas();
        pendente4a = veredito(iguais(antes, depois) && inicio.texto.includes("sem sessão"), { antes, depois, fim: v.url, status: v.status }, "nasceu conta ou sessão para quem não é cadastrada");
      }

      // 4b
      {
        const ana = m.pessoa("ana_teste");
        const nav = new Navegador();
        await m.entrarNoHub(nav, ana.nick, ana.senha);
        await m.escolherNoFalso(nav, "google_da_ana");
        const ligou = await nav.ir(`${urlWeb("hub")}/conta/ligar/google`);
        const identidades = m.sql("hub", `select provider from auth.identities where user_id = ${Mundo.uuid(ana.hubId)} order by provider`).map((l) => l[0]);
        await nav.ir(`${urlWeb("hub")}/sair`, { metodo: "POST" });
        const antes = nav.enviosDeSenha;
        const voltou = await nav.ir(`${urlWeb("hub")}/login/google`);
        const mesma = voltou.texto.includes(`logado: ${ana.nick}`) && nav.enviosDeSenha === antes;
        let noSistema: boolean | null = null;
        if (m.provedorOk) noSistema = m.entrouNoSistema(await nav.ir(`${urlWeb("a")}/entrar`), "a") && nav.enviosDeSenha === antes;
        const googleFunciona = identidades.includes(PROVEDOR_GOOGLE_FALSO) && mesma;
        reg(
          "4b",
          veredito(googleFunciona && noSistema !== false, { ligou: ligou.status, identidades, entrouComOGoogle: mesma, entrouNoSistemaASemSenha: noSistema }, "a ligação ou a entrada com o Google falso falhou", noSistema === null),
        );
        reg("4a", googleFunciona ? pendente4a : { estado: "erro", evidencia: pendente4a.evidencia, motivo: "sem controle: o Google falso não funcionou nem para quem é cadastrada, então a negativa não prova nada" });
      }

      // 4f e 4g
      {
        const dani = m.pessoa("dani_teste"); // acesso ao A, nenhum ao B
        const eva = m.pessoa("eva_teste"); // troca de senha pendente
        const ana = m.pessoa("ana_teste");
        const lia = m.pessoa("lia_teste"); // tem conta e acesso nos dois sistemas
        const antesB = m.contarContas("b");

        const nav = new Navegador();
        await m.entrarNoHub(nav, dani.nick, dani.senha);
        const pagina = await m.codigoPelaPagina(nav, "b");
        reg("4f", veredito(pagina.codigo === null && pagina.visita.status === 403 && m.contarContas("b") === antesB, { status: pagina.visita.status, codigoEmitido: pagina.codigo !== null }, "a página deixou passar quem não tem acesso"));

        // Controles positivos, um por cliente: pelo mesmo caminho (aprovação direta), quem tem acesso recebe token.
        await m.esperar(() => m.sql("hub", `select count(*) from public.contas_ligadas where pessoa_id = ${Mundo.uuid(lia.hubId)} and estado = 'confirmada'`)[0]![0] === "2", 20);
        const controleA = await m.codigoDiretoPelaApi(await acessoDoHub(m, ana), "a");
        const tokenA = controleA.codigo ? await m.trocarNoHub("a", controleA.codigo, controleA.verificador) : null;
        const controleB = await m.codigoDiretoPelaApi(await acessoDoHub(m, lia), "b");
        const tokenB = controleB.codigo ? await m.trocarNoHub("b", controleB.codigo, controleB.verificador) : null;

        const semAcesso = await m.codigoDiretoPelaApi(await acessoDoHub(m, dani), "b");
        const trocaSemAcesso = semAcesso.codigo ? await m.trocarNoHub("b", semAcesso.codigo, semAcesso.verificador) : null;
        const pendente = await m.codigoDiretoPelaApi(await acessoDoHub(m, eva), "a");
        const trocaPendente = pendente.codigo ? await m.trocarNoHub("a", pendente.codigo, pendente.verificador) : null;
        const r1 = trocaSemAcesso ? recusaDoGancho(trocaSemAcesso.status, trocaSemAcesso.texto, MSG_H4_SEM_ACESSO) : "erro";
        const r2 = trocaPendente ? recusaDoGancho(trocaPendente.status, trocaPendente.texto, MSG_H4_TROCAR_SENHA) : "erro";

        const evidencia = {
          controleA: { nota: controleA.nota, codigo: controleA.codigo !== null, token: tokenA?.ok ?? false },
          controleB: { nota: controleB.nota, codigo: controleB.codigo !== null, token: tokenB?.ok ?? false },
          semAcesso: { nota: semAcesso.nota, codigoEmitido: semAcesso.codigo !== null, status: trocaSemAcesso?.status, decisao: r1, corpo: trocaSemAcesso?.texto.slice(0, 200) },
          trocaDeSenhaPendente: { nota: pendente.nota, codigoEmitido: pendente.codigo !== null, status: trocaPendente?.status, decisao: r2, corpo: trocaPendente?.texto.slice(0, 200) },
          contasNoB: { antes: antesB, depois: m.contarContas("b") },
        };
        if (tokenA?.ok !== true || tokenB?.ok !== true) reg("4g", { estado: "erro", evidencia, motivo: "um controle falhou: nem quem tem acesso recebeu token naquele cliente; a negativa não prova nada" });
        else if (r1 === "deixou" || r2 === "deixou") reg("4g", { estado: "falhou", evidencia, motivo: "o Hub emitiu token para quem não tem acesso ou tem troca de senha pendente" });
        else if (r1 === "recusou" && r2 === "recusou") reg("4g", { estado: "passou", evidencia });
        else reg("4g", { estado: "erro", evidencia, motivo: "não saiu token, mas o código não foi emitido, a resposta foi 5xx ou não trouxe a mensagem do gancho: não dá para afirmar que foi o gancho do Hub que recusou" });

        // 4h: com o token que o Hub emitiu para o cliente do Sistema A
        const t = tokenA?.corpo.access_token;
        if (!t) reg("4h", { estado: "nao_respondido", motivo: "sem token de cliente para testar" });
        else {
          const comCliente = new Dados(urlApi("hub"), m.amb.chaves.hub.anon, t);
          const tabelas: Record<string, number | string> = {};
          for (const tab of ["pessoas", "acessos", "contas_ligadas", "sistemas", "fila_avisos"]) {
            const r = await comCliente.ler(tab, "select=*");
            tabelas[tab] = r.ok ? (r.corpo as unknown[]).length : `negado (${r.status})`;
          }
          // Controle: a mesma pessoa, com a sessão do próprio Hub, lê a própria linha.
          const semCliente = await new Dados(urlApi("hub"), m.amb.chaves.hub.anon, await acessoDoHub(m, ana)).ler("pessoas", "select=id");
          const hubAuth = new Auth(urlApi("hub"), m.amb.chaves.hub.anon);
          const user = await hubAuth.usuario(t);
          const mudar = await hubAuth.atualizar(t, { data: { teste: true } });
          const identidades = (user.corpo?.identities ?? []).map((i) => ({ provedor: i.provider, trazEmail: typeof i.identity_data?.email === "string" }));
          const evid = { tabelas, controleSemCliente: semCliente.ok ? (semCliente.corpo as unknown[]).length : semCliente.status, getUser: { status: user.status, devolveEmailDaConta: typeof user.corpo?.email === "string", identidades }, putUser: mudar.status, sistemaLeAContaDaPessoa: user.ok };
          if (!semCliente.ok || (semCliente.corpo as unknown[]).length !== 1) reg("4h", { estado: "erro", evidencia: evid, motivo: "o controle falhou: nem a sessão do próprio Hub leu a linha da pessoa" });
          else reg("4h", veredito(Object.values(tabelas).every((v) => v === 0 || typeof v === "string") && !mudar.ok, evid, "o token do sistema leu tabela do Hub ou conseguiu alterar a conta"));
        }
      }

      // 4e
      {
        const antes = contas();
        const tentativas: Record<string, number> = {};
        for (const p of ["hub", "a", "b"] as const) {
          const a = new Auth(urlApi(p), m.amb.chaves[p].anon);
          tentativas[`cadastro_${p}`] = (await a.cadastrar(`intruso_${p}@exemplo.test`, segredoAleatorio(18))).status;
          tentativas[`link_${p}`] = (await a.linkPorEmail(`intruso_link_${p}@exemplo.test`)).status;
        }
        const google = await fetch(`${urlApi("a")}/auth/v1/authorize?provider=google`, { redirect: "manual" });
        const depois = contas();
        reg("4e", veredito(iguais(antes, depois) && google.status >= 400 && google.status < 500, { antes, depois, tentativas, googleDiretoNoA: google.status }, "alguma conta nasceu, ou o Google direto no sistema está aberto"));
      }

      // 4i
      {
        const ana = m.pessoa("ana_teste");
        const fins: string[] = [];
        for (const next of ["https://fora.test/roubo", "//fora.test/roubo", "/\\fora.test"]) {
          const nav = new Navegador();
          fins.push((await m.entrarNoHub(nav, ana.nick, ana.senha, next)).url);
        }
        reg("4i", veredito(fins.every((u) => u === `${urlWeb("hub")}/`), { fins }, "o login mandou para fora do Hub"));
      }
    },
  },

  // -------------------------------------------------------------------------------------------- teste 1
  {
    nome: "1 · entrar uma vez (apoio, sem o provedor)",
    previstos: [c("1h", 1, false, "Com uma senha só, o Hub emite token para os dois sistemas")],
    async rodar(m, reg) {
      const lia = m.pessoa("lia_teste");
      const nav = new Navegador();
      await m.entrarNoHub(nav, lia.nick, lia.senha);
      const a = await m.codigoPelaPagina(nav, "a");
      const b = await m.codigoPelaPagina(nav, "b");
      const ta = a.codigo ? await m.trocarNoHub("a", a.codigo, a.verificador) : null;
      const tb = b.codigo ? await m.trocarNoHub("b", b.codigo, b.verificador) : null;
      reg("1h", veredito(ta?.ok === true && tb?.ok === true && nav.enviosDeSenha === 1, { tokenA: ta?.ok ?? false, tokenB: tb?.ok ?? false, enviosDeSenha: nav.enviosDeSenha }, "o Hub não emitiu os dois tokens com uma senha só"));
    },
  },
  {
    nome: "1 · entrar uma vez (de ponta a ponta)",
    precisaProvedor: true,
    previstos: [c("1", 1, true, "Login no Hub abre o segundo sistema sem senha")],
    async rodar(m, reg) {
      const lia = m.pessoa("lia_teste");
      const nav = new Navegador();
      const a = await m.entrarPeloHub(nav, lia, "a");
      const b = await nav.ir(`${urlWeb("b")}/entrar`);
      const certo = m.entrouNoSistema(a, "a") && m.entrouNoSistema(b, "b") && nav.enviosDeSenha === 1;
      reg("1", veredito(certo, { a: [a.status, a.url], b: [b.status, b.url], enviosDeSenha: nav.enviosDeSenha, caminhoDoB: b.caminho.length }, "o segundo sistema não abriu, ou pediu senha"));
    },
  },

  // -------------------------------------------------------------------------------------------- teste 3
  {
    nome: "3 · ligar contas (sem o provedor)",
    previstos: [
      c("3d", 3, false, "Troca de e-mail no Hub para o endereço de outra conta é barrada"),
      c("3i.criacao", 3, false, "Pessoa nova: o aviso de concessão cria a conta no sistema e confirma a ligação"),
      c("3b.excecao", 3, false, "Primeira ligação: login antigo aceito só com pendência, e sem ler dado"),
      c("3.avisos", 3, false, "Ligação dada depois do acesso, trocada e recusada: a pendência acompanha"),
    ],
    async rodar(m, reg) {
      // 3d
      {
        const ana = m.pessoa("ana_teste");
        const alvo = m.pessoa("bia_teste").conta.b!.email;
        const r = await m.hub.auth.atualizar(await acessoDoHub(m, ana), { email: alvo });
        const noBanco = m.emailNoBanco("hub", ana.hubId);
        reg("3d", veredito(noBanco === ana.email, { respostaDaApi: r.status, emailNoBancoMudou: noBanco !== ana.email, comOGatilhoDesligado: "não roda nesta montagem" }, "o e-mail da conta do Hub mudou no banco"));
      }

      // 3i.criacao
      {
        const antes = m.contarContas("a");
        const nova = await m.semearPessoa("nova_teste", { a: "a_criar" });
        const criada = await m.esperar(() => m.sql("hub", `select estado from public.contas_ligadas where pessoa_id = ${Mundo.uuid(nova.hubId)}`)[0]?.[0] === "confirmada", 20);
        const ref = m.sql("hub", `select conta_ref from public.contas_ligadas where pessoa_id = ${Mundo.uuid(nova.hubId)}`)[0]?.[0] ?? "";
        if (ref) nova.conta.a = { id: ref, email: nova.email, senha: "" };
        reg("3i.criacao", veredito(criada !== null && ref !== "" && m.contarContas("a") === antes + 1 && m.emailNoBanco("a", ref) === nova.email, { segundos: criada, contasNoA: [antes, m.contarContas("a")] }, "a conta não foi criada no sistema pelo aviso de concessão"));
      }

      // 3b.excecao: a parte da primeira ligação que não depende do provedor próprio
      {
        const bia = m.pessoa("bia_teste");
        const conta = bia.conta.b!;
        const nasceu = await m.esperar(() => m.temPendencia("b", conta.id), 20);
        const antigo = await m.sis.b.auth.senha(conta.email, conta.senha);
        let registros: number | null = null;
        let base: number | null = null;
        if (antigo.ok) {
          registros = (await m.lerNaApi("b", antigo.corpo.access_token)).length;
          base = (await m.lerNaApi("b", antigo.corpo.access_token, "linha_de_base")).length; // controle: o token funciona
          await m.sis.b.auth.sair(antigo.corpo.access_token);
        }
        // Conta do B que o time nunca confirmou: sem pendência, o login antigo tem de ser recusado.
        const solta = await m.contaNoSistema("b", "solta_teste", "solta_teste@exemplo.test");
        const semPendencia = await m.sis.b.auth.senha(solta.email, solta.senha);
        const evidencia = { pendenciaNasceuEmS: nasceu, loginAntigo: antigo.status, registrosLidos: registros, tabelaSemTravaLida: base, loginAntigoSemPendencia: semPendencia.status };
        if (base !== 1 && antigo.ok) reg("3b.excecao", { estado: "erro", evidencia, motivo: "o controle falhou: o token da exceção não leu nem a tabela sem trava; a leitura vazia não prova a trava" });
        else reg("3b.excecao", veredito(nasceu !== null && antigo.ok && registros === 0 && !semPendencia.ok, evidencia, "a exceção da primeira ligação não se comportou como previsto (aceita com pendência, sem ler dado; recusada sem pendência)"));
      }

      // 3.avisos: acesso antes da ligação, troca de conta e recusa
      {
        const p = await cadastrar(m, "olga_teste");
        const conta1 = await m.contaNoSistema("b", "olga_teste", "olga_teste@exemplo.test");
        const conta2 = await m.contaNoSistema("b", "olga2_teste", "olga2_teste@exemplo.test");
        const login = (cta: typeof conta1) => m.sis.b.auth.senha(cta.email, cta.senha);

        await m.conceder(p, "b"); // acesso ANTES da ligação: o aviso chega sem conta prevista
        await dormir(6);
        const antesDaLigacao = { pendencia1: m.temPendencia("b", conta1.id), login1: (await login(conta1)).ok };

        await m.time("/equipe/ligacoes", { pessoa_id: p.hubId, sistema: "b", conta_ref: conta1.id });
        const nasceu = await m.esperar(() => m.temPendencia("b", conta1.id), 20);
        const comLigacao = { pendenciaNasceuEmS: nasceu, login1: (await login(conta1)).ok };

        await m.time("/equipe/ligacoes", { pessoa_id: p.hubId, sistema: "b", conta_ref: conta2.id }); // o time troca a conta
        const trocou = await m.esperar(() => m.temPendencia("b", conta2.id) && !m.temPendencia("b", conta1.id), 20);
        const depoisDaTroca = { trocouEmS: trocou, login1: (await login(conta1)).ok, login2: (await login(conta2)).ok, estadoDaConta1: m.estadoNoSistema("b", conta1.id) };

        const rec = await m.time("/equipe/ligacoes/recusar", { pessoa_id: p.hubId, sistema: "b" });
        const sumiu = await m.esperar(() => !m.temPendencia("b", conta2.id), 20);
        const depoisDeRecusar = { resposta: rec.status, pendenciaSumiuEmS: sumiu, login2: (await login(conta2)).ok };

        const certo =
          !antesDaLigacao.pendencia1 && !antesDaLigacao.login1 &&
          nasceu !== null && comLigacao.login1 &&
          trocou !== null && !depoisDaTroca.login1 && depoisDaTroca.login2 && depoisDaTroca.estadoDaConta1 === null &&
          rec.status === 200 && sumiu !== null && !depoisDeRecusar.login2;
        reg("3.avisos", veredito(certo, { antesDaLigacao, comLigacao, depoisDaTroca, depoisDeRecusar }, "a pendência da primeira ligação não acompanhou a ligação confirmada pelo time"));
      }
    },
  },
  {
    nome: "3 · ligar contas (de ponta a ponta)",
    precisaProvedor: true,
    previstos: [
      c("3a", 3, true, "E-mail igual: liga na conta que já existia"),
      c("3b", 3, true, "E-mail diferente: barrada, liga pela exceção da primeira ligação e passa a entrar"),
      c("3c", 3, true, "Nick parecido cai na conta certa"),
      c("3c2", 3, true, "Nick igual ao de outra pessoa: a ligação errada existe, é desfeita e nada é lido"),
      c("3f", 3, true, "E-mail não confirmado no Hub não liga nem cria"),
      c("3i", 3, true, "Pessoa nova entra pelo caminho normal e lê só o que é dela"),
    ],
    async rodar(m, reg) {
      // 3a
      {
        const ana = m.pessoa("ana_teste");
        const antes = m.contarContas("a");
        const nav = new Navegador();
        const v = await m.entrarPeloHub(nav, ana, "a");
        const ids = m.identidadesHubNoBanco("a", ana.conta.a!.id);
        reg("3a", veredito(m.entrouNoSistema(v, "a") && v.texto.includes(`registro de ${ana.nick}`) && m.contarContas("a") === antes && ids.length === 1 && ids[0] === ana.hubId, { status: v.status, contas: [antes, m.contarContas("a")], identidades: ids.length }, "não caiu na conta que já existia, ou duplicou"));
      }
      // 3c
      {
        const ana2 = m.pessoa("ana.teste");
        const nav = new Navegador();
        const v = await m.entrarPeloHub(nav, { ...ana2, nick: ana2.nick.toUpperCase() }, "a");
        reg("3c", veredito(m.entrouNoSistema(v, "a") && v.texto.includes("registro de ana.teste") && !v.texto.includes("registro de ana_teste"), { status: v.status }, "caiu na conta de nick parecido"));
      }
      // 3b
      {
        const bia = m.pessoa("bia_teste");
        const conta = bia.conta.b!;
        const antes = m.contarContas("b");
        const nav = new Navegador();
        const primeira = await m.entrarPeloHub(nav, bia, "b");
        const barrada = !m.entrouNoSistema(primeira, "b") && m.contarContas("b") === antes;
        const antigo = await m.sis.b.auth.senha(conta.email, conta.senha);
        const leuNaExcecao = antigo.ok ? (await m.lerNaApi("b", antigo.corpo.access_token)).length : null;
        const baseNaExcecao = antigo.ok ? (await m.lerNaApi("b", antigo.corpo.access_token, "linha_de_base")).length : null; // controle
        await m.entrarAntigo(nav, bia, "b");
        const ligou = await m.ligarPeloHub(nav, bia, "b");
        const segunda = await m.entrarPeloHub(new Navegador(), bia, "b");
        const antigoDeNovo = await m.sis.b.auth.senha(conta.email, conta.senha);
        const evidencia = { barradaSemLigar: barrada, loginAntigoNaExcecao: antigo.status, leituraNaExcecao: leuNaExcecao, tabelaSemTravaNaExcecao: baseNaExcecao, ligou: ligou.status, entrouDepois: segunda.status, loginAntigoDepois: antigoDeNovo.status };
        if (antigo.ok && baseNaExcecao !== 1) reg("3b", { estado: "erro", evidencia, motivo: "o controle falhou: o token da exceção não leu a tabela sem trava" });
        else {
          const certo = barrada && antigo.ok && leuNaExcecao === 0 && m.entrouNoSistema(segunda, "b") && segunda.texto.includes(`registro de ${bia.nick}`) && !antigoDeNovo.ok && m.contarContas("b") === antes;
          reg("3b", veredito(certo, evidencia, "a ligação explícita não se comportou como previsto"));
        }
      }
      // 3c2: nick igual. A ligação errada tem de ter existido (o sistema registra o que desfez) e nada é lido.
      {
        const caio = m.pessoa("caio_no_a").conta.a!;
        const foiDesfeita = async (conta: string, sub: string) => (await m.desfeitas("a")).filter((d) => d.conta === conta && d.hub_sub === sub).length;

        // (i) o cadastro para na colisão; (ii-a) forçando, com a conta do Caio ainda sem ligação
        const intrusa = await cadastrar(m, "caio_teste");
        const colisao = await m.time("/equipe/ligacoes", { pessoa_id: intrusa.hubId, sistema: "a", a_criar: true });
        await m.time("/equipe/ligacoes", { pessoa_id: intrusa.hubId, sistema: "a", a_criar: true, pular_colisao: true });
        await m.conceder(intrusa, "a");
        await dormir(6);
        const v1 = await m.entrarPeloHub(new Navegador(), intrusa, "a");
        const semLigacao = { entrou: m.entrouNoSistema(v1, "a"), leu: v1.texto.includes("registro de caio_teste"), desfeitas: await foiDesfeita(caio.id, intrusa.hubId), sobraram: m.identidadesHubNoBanco("a", caio.id).length };

        // O Caio de verdade entra no Hub com outro nick, liga a conta dele pelo login antigo e fica ativo.
        const caioReal = await cadastrar(m, "caio_real");
        caioReal.conta.a = caio;
        await m.time("/equipe/ligacoes", { pessoa_id: caioReal.hubId, sistema: "a", conta_ref: caio.id });
        await m.conceder(caioReal, "a");
        await m.esperar(() => m.temPendencia("a", caio.id), 20);
        const navCaio = new Navegador();
        await m.entrarAntigo(navCaio, caioReal, "a", "caio_teste");
        await m.ligarPeloHub(navCaio, caioReal, "a");
        const sCaio = await m.sessaoNoSistema(caioReal, "a");
        const caioLiaAntes = await m.bancoEntrega("a", sCaio.acesso);

        // (ii-b) a mesma pessoa de nick igual tenta de novo, agora com a conta do Caio já ativa
        const v2 = await m.entrarPeloHub(new Navegador(), intrusa, "a");
        const comContaAtiva = { entrou: m.entrouNoSistema(v2, "a"), leu: v2.texto.includes("registro de caio_teste"), desfeitas: await foiDesfeita(caio.id, intrusa.hubId), identidadesDaConta: m.identidadesHubNoBanco("a", caio.id) };
        const caioVoltou = m.entrouNoSistema(await m.entrarPeloHub(new Navegador(), caioReal, "a"), "a");

        // (iii) ligação confirmada para OUTRA conta, mas o endereço da pessoa no Hub é o de uma terceira conta
        const solo = await m.contaNoSistema("a", "solo_teste", enderecoInterno("solo_teste"));
        const solo2 = await m.contaNoSistema("a", "solo2_teste", enderecoInterno("solo2_teste"));
        const tres = await cadastrar(m, "tres_teste", { email: solo.email });
        await m.time("/equipe/ligacoes", { pessoa_id: tres.hubId, sistema: "a", conta_ref: solo2.id });
        await m.conceder(tres, "a");
        await dormir(6);
        const v3 = await m.entrarPeloHub(new Navegador(), tres, "a");
        const contaTrocada = { entrou: m.entrouNoSistema(v3, "a"), leu: v3.texto.includes("registro de solo_teste"), desfeitas: await foiDesfeita(solo.id, tres.hubId), sobraram: m.identidadesHubNoBanco("a", solo.id).length };

        const evidencia = { cadastroParouNaColisao: colisao.status, semLigacao, caioLiaAntes, comContaAtiva, caioVoltouAEntrar: caioVoltou, contaTrocada };
        const nadaLido = !semLigacao.entrou && !semLigacao.leu && !comContaAtiva.entrou && !comContaAtiva.leu && !contaTrocada.entrou && !contaTrocada.leu;
        const tudoDesfeito = semLigacao.sobraram === 0 && comContaAtiva.identidadesDaConta.length === 1 && comContaAtiva.identidadesDaConta[0] === caioReal.hubId && contaTrocada.sobraram === 0;
        const erradaExistiu = semLigacao.desfeitas >= 1 && comContaAtiva.desfeitas >= 2 && contaTrocada.desfeitas >= 1;
        if (!caioLiaAntes) reg("3c2", { estado: "erro", evidencia, motivo: "o controle falhou: o Caio de verdade não lia o próprio registro antes do ataque" });
        else if (!nadaLido || !tudoDesfeito || colisao.status !== 409 || !caioVoltou) reg("3c2", { estado: "falhou", evidencia, motivo: "a pessoa de nick igual ficou ligada à conta de outra pessoa, leu o registro dela, ou o dono ficou de fora" });
        else if (!erradaExistiu) reg("3c2", { estado: "erro", evidencia, motivo: "não há registro de que a ligação errada chegou a existir: o caso pode ter passado sem testar o desfazer" });
        else reg("3c2", { estado: "parcial", evidencia, motivo: "esperado: a ligação errada chega a existir por instantes e é desfeita; o que não foi observado aqui é a tentativa de leitura DURANTE esse intervalo (só a trava do banco, provada no SQL em memória)" });
      }
      // 3f: com a confirmação de e-mail ligada, a conta não confirmada nem consegue sessão no Hub
      {
        const antes = m.contarContas("a");
        const senha = segredoAleatorio(18);
        const cad = await m.time<{ email?: string }>("/equipe/pessoas", { nick: "naoconf_teste", senha, sem_confirmar: true });
        const r = cad.corpo.email ? await m.hub.auth.senha(cad.corpo.email, senha) : null;
        const evidencia = { loginNoHub: r?.status, contasNoA: [antes, m.contarContas("a")] };
        if (r === null || r.ok || m.contarContas("a") !== antes) reg("3f", { estado: "falhou", evidencia, motivo: "conta com e-mail não confirmado conseguiu sessão no Hub" });
        else reg("3f", { estado: "parcial", evidencia, motivo: "só o modo fixado: a conta não confirmada é barrada já no Hub, então a ligação no sistema não chega a ser testada; o modo com a confirmação desligada não roda nesta montagem" });
      }
      // 3i
      {
        const nova = m.pessoa("nova_teste");
        const v = await m.entrarPeloHub(new Navegador(), nova, "a");
        reg("3i", veredito(m.entrouNoSistema(v, "a") && !v.texto.includes("registro de"), { status: v.status }, "a pessoa nova não entrou, ou leu registro de outra pessoa"));
      }
    },
  },
  {
    nome: "3 · casos de segurança ainda não montados (3e e 3h têm de rodar antes de qualquer implantação)",
    previstos: [c("3e", 3, false, "Troca de e-mail no sistema para endereço interno"), c("3g", 3, false, "Ligação dupla"), c("3h", 3, false, "linkIdentity direto pela API")],
  },
  {
    nome: "4 · casos de segurança ainda não montados",
    previstos: [c("4c", 4, false, "Discord falso com e-mail igual ao de contato"), c("4d", 4, false, "Segunda pessoa tenta ligar o mesmo Google falso")],
  },

  // -------------------------------------------------------------------------------------------- teste 5
  {
    nome: "5 · tirar e devolver o acesso",
    previstos: [c("5", 5, true, "Retirada derruba página e API no prazo"), c("5d", 5, true, "Depois da retirada, o gancho do token do Hub não emite nem renova"), c("5e", 5, true, "Devolver o acesso funciona")],
    async rodar(m, reg) {
      const edu = m.pessoa("edu_teste");
      let semeado = false;

      async function rodada(avisos: boolean, navegar: boolean, limiteS: number, passoS: number) {
        const s = await m.sessaoNoSistema(edu, "a");
        semeado ||= s.semeado;
        if (!(await m.paginaEntrega(s.nav, "a")) || !(await m.bancoEntrega("a", s.acesso))) throw new Error("antes da retirada a pessoa já não lia os dados");
        let pagina: number | null = null;
        let api: number | null = null;
        let controle = false;
        try {
          if (!avisos) await m.cortarAvisos("a", true);
          const t0 = Date.now();
          await m.retirar(edu, "a");
          while ((Date.now() - t0) / 1000 <= limiteS) {
            const agora = Math.round((Date.now() - t0) / 100) / 10;
            if (navegar && pagina === null && !(await m.paginaEntrega(s.nav, "a"))) pagina = agora;
            if (api === null && !(await m.bancoEntrega("a", s.acesso))) api = agora;
            if ((pagina !== null || !navegar) && api !== null) break;
            await dormir(passoS);
          }
          // Controle obrigatório: o MESMO token ainda lê a tabela sem a trava. Só assim "a API negou" quer
          // dizer "a trava do banco negou", e não "o token morreu" ou "a API caiu".
          controle = await m.bancoEntrega("a", s.acesso, "linha_de_base");
        } finally {
          await m.cortarAvisos("a", false);
          await m.conceder(edu, "a");
          await m.esperar(() => m.estadoNoSistema("a", edu.conta.a!.id)?.ativo === true, 30);
        }
        return { pagina, api, tokenAntigoAindaLeATabelaSemTrava: controle };
      }

      const comAviso = await rodada(true, true, 60, 2);
      const soConsulta = await rodada(false, true, PRAZO_S + 30, 5);
      const soApi = await rodada(false, false, PRAZO_S + 30, 5);
      const v = vereditoTempo(soConsulta.pagina, soConsulta.api, soApi.api, PRAZO_S);
      const evidencia = { comAviso, soConsulta, soApi, janelaDoBancoS: JANELA_BANCO_S, comAvisoEmAte30s: comAviso.api !== null && comAviso.api <= 30 && comAviso.pagina !== null && comAviso.pagina <= 30 };
      const controles = comAviso.tokenAntigoAindaLeATabelaSemTrava && soConsulta.tokenAntigoAindaLeATabelaSemTrava && soApi.tokenAntigoAindaLeATabelaSemTrava;
      if (!controles) reg("5", { estado: "erro", evidencia, semeado, motivo: "o controle falhou em alguma rodada: o token antigo não leu a tabela sem trava, então a negativa pode não ser da trava" });
      else reg("5", { estado: v === "sim" ? "passou" : v === "parcial" ? "parcial" : v === "nao" ? "falhou" : "nao_respondido", evidencia, semeado, motivo: v === "sim" ? undefined : "ver os tempos na evidência" });

      // 5d: fabi entra uma vez (cria consentimento), perde o acesso e tenta de novo pela página e pela API.
      {
        const fabi = m.pessoa("fabi_teste");
        const nav = new Navegador();
        await m.entrarNoHub(nav, fabi.nick, fabi.senha);
        const antes = await m.codigoPelaPagina(nav, "a");
        const tokenAntes = antes.codigo ? await m.trocarNoHub("a", antes.codigo, antes.verificador) : null;
        const refresh = tokenAntes?.corpo.refresh_token;
        await m.retirar(fabi, "a");
        const pagina = await m.codigoPelaPagina(nav, "a");
        const tokenPagina = pagina.codigo ? await m.trocarNoHub("a", pagina.codigo, pagina.verificador) : null;
        const api = await m.codigoDiretoPelaApi(await acessoDoHub(m, fabi), "a");
        const tokenApi = api.codigo ? await m.trocarNoHub("a", api.codigo, api.verificador) : null;
        const decisaoApi = tokenApi ? recusaDoGancho(tokenApi.status, tokenApi.texto, MSG_H4_SEM_ACESSO) : "erro";
        const renovou = refresh ? await m.renovarNoHub("a", refresh) : null;
        const evidencia5d = {
          antesDaRetirada: { token: tokenAntes?.ok ?? false, tinhaRenovacao: Boolean(refresh) },
          pelaPagina: { codigo: pagina.codigo !== null, token: tokenPagina?.ok ?? false, status: pagina.visita.status },
          pelaApi: { nota: api.nota, codigoEmitido: api.codigo !== null, status: tokenApi?.status, decisao: decisaoApi, corpo: tokenApi?.texto.slice(0, 200) },
          renovacaoDoTokenAntigo: renovou ? { status: renovou.status, corpo: renovou.texto.slice(0, 200) } : null,
        };
        const renovacaoRecusada = renovou !== null && renovou.status >= 400 && renovou.status < 500;
        if (tokenAntes?.ok !== true || !refresh) reg("5d", { estado: "erro", evidencia: evidencia5d, motivo: "o controle falhou: antes da retirada ela não recebeu token com renovação" });
        else if (tokenPagina?.ok === true || decisaoApi === "deixou" || (renovou !== null && renovou.status < 300)) reg("5d", { estado: "falhou", evidencia: evidencia5d, motivo: "depois da retirada o Hub ainda emitiu ou renovou token para o sistema" });
        else if (decisaoApi === "recusou" && renovacaoRecusada) reg("5d", { estado: "passou", evidencia: evidencia5d });
        else reg("5d", { estado: "erro", evidencia: evidencia5d, motivo: "não saiu token, mas o código não foi emitido, a resposta foi 5xx ou não trouxe a mensagem do gancho: não dá para afirmar que foi o gancho do Hub" });
      }

      // 5e: devolver. (1) o aviso de concessão reativa; (2) sem aviso, a entrada pelo Hub, sozinha, reativa.
      {
        const iris = m.pessoa("iris_teste");
        const conta = iris.conta.a!.id;
        await m.garantirLigacao(iris, "a");
        await m.retirar(iris, "a");
        const caiu = await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === false, 30);
        await m.conceder(iris, "a");
        const voltou = await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === true, 30);
        let leu = false;
        if (voltou !== null) {
          const s = await m.sessaoNoSistema(iris, "a");
          semeado ||= s.semeado;
          leu = await m.bancoEntrega("a", s.acesso);
        }
        let soPelaEntrada: boolean | null = null;
        if (m.provedorOk) {
          await m.retirar(iris, "a");
          await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === false, 30);
          await m.cortarAvisos("a", true);
          try {
            await m.conceder(iris, "a"); // o aviso de concessão não chega
            await dormir(6);
            const aindaFora = m.estadoNoSistema("a", conta)?.ativo === false;
            const v = await m.entrarPeloHub(new Navegador(), iris, "a");
            soPelaEntrada = aindaFora && m.entrouNoSistema(v, "a") && m.estadoNoSistema("a", conta)?.ativo === true;
          } finally {
            await m.cortarAvisos("a", false);
          }
        }
        const evidencia5e = { caiuEmS: caiu, voltouEmS: voltou, leuDeNovo: leu, entradaPeloHubSemAvisoReativa: soPelaEntrada ?? "não roda sem o provedor próprio" };
        if (caiu === null) reg("5e", { estado: "erro", evidencia: evidencia5e, motivo: "a retirada não chegou ao sistema; não dá para testar a devolução" });
        else if (voltou === null || !leu || soPelaEntrada === false) reg("5e", { estado: "parcial", evidencia: evidencia5e, semeado, motivo: "a pessoa ficou de fora depois de o acesso ser devolvido: a devolução precisa de conserto" });
        else if (soPelaEntrada === null) reg("5e", { estado: "parcial", evidencia: evidencia5e, semeado, motivo: "devolução pelo aviso confirmada; a devolução só pela entrada do Hub não rodou (depende do provedor próprio)" });
        else reg("5e", { estado: "passou", evidencia: evidencia5e, semeado });
        await m.retirar(iris, "a"); // a Íris fica retirada, com aviso entregue: é a pessoa do caso 6c
        await m.esperar(() => m.estadoNoSistema("a", conta)?.ativo === false, 30);
      }
    },
  },

  // -------------------------------------------------------------------------------------------- teste 6
  {
    nome: "6 · reserva",
    previstos: [
      c("6b.antes", 6, true, "Com o Hub de pé, o login antigo é recusado (página e direto no Auth)"),
      c("6a", 6, true, "Hub fora: quem está dentro continua, depois que a reserva liga"),
      c("6b", 6, true, "Hub fora: pessoa ativa entra pelo login antigo"),
      c("6c", 6, true, "Quem perdeu o acesso não entra pela reserva"),
      c("6g", 6, true, "Retirada local sobrevive à volta do Hub e a um aviso antigo"),
      c("6f", 6, true, "Hub de pé e caminho cortado: aviso não entregue aparece e a reserva tem prazo"),
    ],
    async rodar(m, reg) {
      const gil = m.pessoa("gil_teste");
      const hugo = m.pessoa("hugo_teste");
      const iris = m.pessoa("iris_teste");
      const jana = m.pessoa("jana_teste");
      const kelly = m.pessoa("kelly_teste");
      const direto = (p: PessoaTeste) => m.sis.a.auth.senha(p.conta.a!.email, p.conta.a!.senha);
      const liga = await Promise.all([m.garantirLigacao(hugo, "a"), m.garantirLigacao(jana, "a"), m.garantirLigacao(kelly, "a")]);
      let semeado = liga.some((l) => l.semeado);
      const conferenciaVelha = (p: PessoaTeste) => m.esperar(() => m.idadeDaConferencia("a", p.conta.a!.id) > JANELA_BANCO_S + 5, JANELA_BANCO_S + 60, 5);

      // 6b.antes
      {
        const pagina = await m.entrarAntigo(new Navegador(), hugo, "a");
        const auth = await direto(hugo);
        reg("6b.antes", veredito(pagina.status === 401 && !auth.ok && auth.status < 500, { pagina: pagina.status, diretoNoAuth: auth.status }, "o login antigo entrou com o Hub de pé e a reserva desligada", semeado));
      }

      const sGil = await m.sessaoNoSistema(gil, "a");
      const sJana = await m.sessaoNoSistema(jana, "a");
      semeado ||= sGil.semeado;

      let hugoForaNaReserva = false;
      m.pararHub();
      try {
        const ligou = await m.esperar(() => m.reservaLigada("a"), 180, 5);
        // 6a: só vale depois que a conferência do Gil passou da janela do banco. Antes disso ele leria de
        // qualquer jeito, e o caso não mostraria que é a reserva que o mantém dentro.
        const velha = await conferenciaVelha(gil);
        const idade = m.idadeDaConferencia("a", gil.conta.a!.id);
        if (velha === null) reg("6a", { estado: "erro", evidencia: { reservaLigouEmS: ligou, idadeDaConferenciaS: idade }, motivo: "a conferência não envelheceu além da janela: o caso não testaria a reserva" });
        else reg("6a", veredito(ligou !== null && (await m.paginaEntrega(sGil.nav, "a")) && (await m.bancoEntrega("a", sGil.acesso)), { reservaLigouEmS: ligou, idadeDaConferenciaS: idade }, "com o Hub fora, quem estava dentro deixou de ler mesmo com a reserva ligada", semeado));
        // 6b
        const h = await direto(hugo);
        const leu = h.ok ? (await m.lerNaApi("a", h.corpo.access_token)).length : 0;
        reg("6b", veredito(h.ok && leu === 1, { login: h.status, registros: leu }, "pessoa ativa não entrou pelo login antigo com o Hub fora", semeado));
        // 6c (controle: o Hugo, ativo, entrou pelo mesmo caminho logo acima)
        const estadoDaIris = m.estadoNoSistema("a", iris.conta.a!.id);
        const i = await direto(iris);
        if (estadoDaIris?.ativo !== false || !h.ok) reg("6c", { estado: "erro", evidencia: { estadoDaIris, controle: h.status }, motivo: "a pessoa do caso não estava retirada com aviso entregue, ou o controle (pessoa ativa entra) falhou" });
        else reg("6c", veredito(!i.ok && i.status < 500, { login: i.status, estado: estadoDaIris }, "quem perdeu o acesso entrou pela reserva", semeado));
        // 6g (1ª parte): o time retira o Hugo no próprio sistema, com o Hub fora
        const ret = await m.local("a", "/local/retirar", { user_id: hugo.conta.a!.id });
        if (ret.status !== 200) throw new Error(`a retirada local respondeu ${ret.status}`);
        hugoForaNaReserva = !(await direto(hugo)).ok;
      } finally {
        await m.ligarHub();
      }

      // 6g (2ª parte): o Hub volta com o acesso do Hugo intacto e reentrega um aviso antigo de concessão
      {
        const conta = hugo.conta.a!.id;
        const desligou = await m.esperar(() => !m.reservaLigada("a"), 120, 5);
        const re = await m.time<{ reabertos?: number }>("/__teste/reentregar", { pessoa_id: hugo.hubId, sistema: "a" });
        const reabriu = re.status === 200 && (re.corpo.reabertos ?? 0) >= 1;
        const pendentes = () => Number(m.sql("hub", `select count(*) from public.fila_avisos where pessoa_id = ${Mundo.uuid(hugo.hubId)} and sistema_id = 'a' and entregue_em is null`)[0]![0]);
        const entregue = reabriu ? await m.esperar(() => pendentes() === 0, 30) : null;
        if (!reabriu || entregue === null) {
          reg("6g", { estado: "erro", evidencia: { reservaDesligouEmS: desligou, reentregar: re.status, reabertos: re.corpo.reabertos ?? 0, entregueDeNovoEmS: entregue }, motivo: "o aviso antigo não foi reaberto ou não foi entregue de novo: o caso não testaria o que diz" });
        } else {
          const depoisDoAviso = m.estadoNoSistema("a", conta);
          let entradaPeloHub: number | null = null;
          if (m.provedorOk) entradaPeloHub = (await m.entrarPeloHub(new Navegador(), hugo, "a")).status;
          const depoisDaEntrada = m.estadoNoSistema("a", conta);
          const liberou = await m.local("a", "/local/liberar", { user_id: conta });
          const depoisDeLiberar = m.estadoNoSistema("a", conta);
          const ficouFora = depoisDoAviso?.ativo === false && depoisDoAviso.origem === "local" && depoisDaEntrada?.ativo === false && depoisDaEntrada.origem === "local" && entradaPeloHub !== 200;
          const evidencia = { reservaDesligouEmS: desligou, foraNaReserva: hugoForaNaReserva, avisoEntregueDeNovoEmS: entregue, depoisDoAvisoAntigo: depoisDoAviso, entradaPeloHub: entradaPeloHub ?? "não roda sem o provedor próprio", depoisDaEntrada, liberar: liberou.status, depoisDeLiberar };
          reg("6g", veredito(hugoForaNaReserva && ficouFora && liberou.status === 200 && depoisDeLiberar?.ativo === true, evidencia, "a volta do Hub desfez a retirada local, ou o time não conseguiu liberar", entradaPeloHub === null || semeado));
        }
      }

      // 6f: Hub de pé, caminho cortado nos dois sentidos
      {
        await m.cortarCaminhoDoSistema("a", true);
        await m.cortarAvisos("a", true);
        try {
          const ligou = await m.esperar(() => m.reservaLigada("a"), 180, 5);
          await m.retirar(gil, "a");
          await dormir(65);
          const continuaLendo = await m.bancoEntrega("a", sGil.acesso);
          const entrouPelaReserva = (await direto(gil)).ok; // o buraco, do lado do login
          const avisos = await m.equipe.ir(`${urlWeb("hub")}/equipe/avisos?idade=60`);
          if (avisos.status !== 200) throw new Error(`a lista de avisos respondeu ${avisos.status}`);
          const lista = (JSON.parse(avisos.texto) as { nao_entregues: { pessoa_id: string; tipo: string; ordem: string }[] }).nao_entregues;
          const apareceu = lista.some((a) => a.pessoa_id === gil.hubId && a.tipo === "retirada" && a.ordem.includes("Retire o acesso no próprio sistema"));
          const ret = await m.local("a", "/local/retirar", { user_id: gil.conta.a!.id });
          const caiuComRetiradaLocal = ret.status === 200 && !(await m.bancoEntrega("a", sGil.acesso)) && !(await direto(gil)).ok;
          const controleDoToken = await m.bancoEntrega("a", sGil.acesso, "linha_de_base");
          // Vence a reserva: o banco tem de parar de entregar para quem depende dela (conferência velha).
          const velha = await conferenciaVelha(jana);
          const antesDeVencer = await m.bancoEntrega("a", sJana.acesso);
          const loginAntesDeVencer = (await direto(kelly)).ok;
          m.sql("a", "update public.hub_reserva set expira_em = now() - interval '1 minute'");
          await dormir(40); // mais de uma volta do vigia: a reserva automática não pode se rearmar sozinha
          const depoisDeVencer = await m.bancoEntrega("a", sJana.acesso);
          const loginDepoisDeVencer = (await direto(kelly)).ok;
          const evidencia = { reservaLigouEmS: ligou, continuouLendoAposRetiradaNoHub: continuaLendo, entrouPelaReservaAposRetiradaNoHub: entrouPelaReserva, avisoNaoEntregueApareceu: apareceu, caiuComRetiradaLocal, controleDoToken, conferenciaDaJanaEnvelheceu: velha !== null, janaLiaComAReserva: antesDeVencer, janaLeuDepoisDeVencer: depoisDeVencer, loginPelaReservaAntesDeVencer: loginAntesDeVencer, loginPelaReservaDepoisDeVencer: loginDepoisDeVencer };
          if (velha === null || !controleDoToken || !antesDeVencer || !loginAntesDeVencer) reg("6f", { estado: "erro", evidencia, semeado, motivo: "um controle falhou (conferência não envelheceu, token morto, ou a reserva não funcionava antes de vencer): o caso não testaria o que diz" });
          else if (ligou === null || !apareceu || !caiuComRetiradaLocal || depoisDeVencer || loginDepoisDeVencer) reg("6f", { estado: "falhou", evidencia, semeado, motivo: "o aviso não entregue não apareceu, a retirada local não derrubou, ou a reserva não venceu" });
          else if (continuaLendo || entrouPelaReserva) reg("6f", { estado: "parcial", evidencia, semeado, motivo: "limitação conhecida da reserva: com o caminho cortado, a retirada no Hub só vale depois da retirada local" });
          else reg("6f", { estado: "passou", evidencia, semeado });
        } finally {
          await m.cortarCaminhoDoSistema("a", false);
          await m.cortarAvisos("a", false);
        }
      }
    },
  },
  {
    nome: "6 · casos de segurança ainda não montados",
    previstos: [c("6d", 6, false, "Aviso perdido e Hub fora em seguida"), c("6e", 6, false, "Hub volta: a reserva desliga e o login antigo volta a ser recusado")],
  },
];
