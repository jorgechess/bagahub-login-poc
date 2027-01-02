// "npm run preparar-hub": o Hub de verdade, sozinho, ainda sem sistema nenhum ligado. Os mesmos cuidados do preparar-ensaio, de
// quem isto usa a área de transferência, a limpeza e as paradas: a chave secreta só passa pela área, e sai dela na hora. Monta um
// texto para colar na Vercel e cria a primeira pessoa, com o nick dito no comando e uma senha provisória. Ela nasce jogadora;
// quem a faz dona é o painel do banco, depois de ela ligar o celular. Repetir funciona até ela entrar e criar a própria senha.
import { nickValido, segredoAleatorio } from "../lib/regras.ts";
import { Auth, Dados, type Resposta } from "../lib/supabase.ts";
import { marcaParaAmbiente } from "../web/marca.ts";
import { ARQUIVO_DE_PROIBIDOS, BANCO, NADA_MUDOU, Parada, areaDoWindows, chaveDe, criarPrimeira, paraColar, proibido, rede, rodar, type Mesa, type Trabalho } from "./ensaio.ts";

const NOMES = ["hub", "hub-publica", "hub-pagina", "nick", "marca"] as const;
type Pedido = Record<(typeof NOMES)[number], string>;

/** Número fixo: ao repetir, só a conta que este comando criou pode ser refeita. */
export const NUMERO_DO_DONO = "d0d00000-0000-4000-8000-000000000001";
/** A Vercel aceita 64 KB somando todas as variáveis. A folga é para as que vierem depois: sistemas, vigias. */
const CABE = 56 * 1024;
/** O nick de exemplo do roteiro, para quem colou o comando sem trocar. */
const NICK_DE_EXEMPLO = "seu-nick";
const PAGINA = /^https:\/\/([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\/?$/;

/**
 * Refazer a primeira pessoa apaga a conta dela, e o papel vai junto. Só pode com a que este comando criou e ninguém assumiu.
 * trocar_senha sozinho não diz isso: quem esqueceu a senha recebe uma provisória e volta a tê-lo. Por isso também o papel, o
 * celular e a auditoria, que guarda a troca de senha e ninguém apaga.
 */
async function jaAssumida(hub: string, chave: string): Promise<Resposta & { recusa: string | null }> {
  const dados = new Dados(hub, chave);
  const recusa = "o Hub já tem gente que entrou. Este comando só serve antes da primeira entrada.";
  const p = await dados.ler<{ id: string; trocar_senha: boolean; papel_hub: string }>("pessoas", "select=id,trocar_senha,papel_hub&limit=2");
  if (!p.ok) return { ...p, recusa: null };
  if (!p.corpo.every((x) => x.id === NUMERO_DO_DONO && x.trocar_senha && x.papel_hub === "nenhum")) return { ...p, recusa };
  const a = await dados.ler("auditoria", `select=id&alvo->>pessoa=eq.${NUMERO_DO_DONO}&limit=1`);
  if (!a.ok) return { ...a, recusa: null };
  if (p.corpo.length > 0 && a.corpo.length > 0) return { ...a, recusa };
  const f = await new Auth(hub, chave).fatoresDe(NUMERO_DO_DONO);
  if (f.status === 404) return { ...f, ok: true, recusa: null }; // a conta ainda não existe
  if (!f.ok) return { ...f, recusa: null };
  return { ...f, recusa: (f.corpo ?? []).length > 0 ? recusa : null };
}

async function preparar(e: Pedido, mesa: Mesa, proibidos: string[] | null): Promise<void> {
  const errado = (texto: string) => new Parada(`${texto} ${NADA_MUDOU}`);
  const codigo = BANCO.exec(e.hub)?.[1];
  if (!codigo) throw errado("--hub não é o endereço de um projeto do Supabase. Copie de novo o comando que a equipe mandou.");
  // No ensaio a falta da lista é um aviso. Aqui o destino é de verdade: sem ela, não há como saber que não é outro projeto.
  if (!proibidos) throw errado("não achei a lista dos seus outros projetos (.projetos-proibidos.txt). Avise a equipe.");
  if (proibido(codigo, proibidos)) throw errado("--hub é um projeto da lista de proibidos. Avise a equipe.");
  if (!/^sb_publishable_\S+$/.test(e["hub-publica"])) throw errado("--hub-publica não é a chave pública (sb_publishable_). Copie de novo o comando que a equipe mandou.");
  if (!PAGINA.test(e["hub-pagina"]) || /\.supabase\.(co|com)\/?$/.test(e["hub-pagina"])) throw errado("--hub-pagina não é o endereço da página do Hub: só https:// e o nome, sem nada depois.");
  if (!nickValido(e.nick)) throw errado("--nick precisa ter de 3 a 30 letras, números, ponto, traço ou sublinhado.");
  if (e.nick.toLowerCase() === NICK_DE_EXEMPLO) throw errado("--nick ainda é o exemplo do roteiro. Troque SEU-NICK pelo seu nick e cole de novo.");
  let marca: string;
  try {
    marca = marcaParaAmbiente(e.marca);
  } catch {
    throw errado("--marca não é uma pasta com o marca.json, o logo e o ícone.");
  }
  if (/[^\x20-\x7e]|'/.test(marca)) throw errado("o marca.json tem acento ou aspa simples, que se perdem ao colar. Avise a equipe.");

  const [hub, pagina] = [new URL(e.hub).origin, new URL(e["hub-pagina"]).origin];
  mesa.dizer(`Este é o Hub DE VERDADE. Vou mexer só nele:\n  banco do Hub:    ${hub}\n  página do Hub:   ${pagina}\n  primeira pessoa: ${e.nick}`);
  for (;;) {
    const resposta = (await mesa.esperar("Abra o projeto do Hub no Supabase. Escreva as 4 últimas letras do código que aparece na barra do navegador, depois de /project/, e aperte Enter:")).trim().toLowerCase();
    if (resposta === codigo.slice(-4)) break;
    if (resposta !== "") throw errado("as letras não são as do projeto do comando. Confira se abriu o projeto certo.");
  }

  const nome = "do Hub";
  const o = await rede(nome, fetch(`${hub}/auth/v1/settings`, { headers: { apikey: e["hub-publica"] }, redirect: "manual", signal: AbortSignal.timeout(8000) }).then(async (r) => ({ status: r.status, corpo: r.ok ? ((await r.json()) as { disable_signup?: unknown; external?: { email?: unknown } }) : null })));
  if (!o.corpo) throw errado(`a chave pública do comando não abriu o projeto do Hub (resposta ${o.status}). Avise a equipe.`);
  if (o.corpo.disable_signup !== true) throw errado("o cadastro público do Hub está aberto. Desligue-o em Authentication > Sign In / Providers e rode de novo.");
  if (o.corpo.external?.email !== true) throw errado("a entrada por e-mail do Hub está desligada, e o nick e a senha dependem dela. Avise a equipe.");

  const secreta = await chaveDe(mesa, nome, async (chave) => {
    const banco = new Dados(hub, chave);
    const r = await jaAssumida(hub, chave);
    if (!r.ok || r.recusa) return r;
    const s = await banco.ler("sistemas", "select=id&limit=1");
    if (!s.ok) return { ...s, recusa: null };
    if (s.corpo.length > 0) return { ...s, recusa: "o Hub já tem sistema cadastrado, e o texto daqui o desligaria. Avise a equipe." };
    const ultima = await banco.rpc("nick_ja_usado", { p_nick: e.nick }); // nasce na última migração
    return { ...ultima, recusa: ultima.ok ? null : "falta uma migração no banco do Hub. Avise a equipe." };
  });

  const sessao = segredoAleatorio(32);
  mesa.guardar(sessao);
  const texto = paraColar({ PAPEL: "hub", ENDERECO: pagina, SUPABASE_URL: hub, SUPABASE_PUBLICA: e["hub-publica"], SUPABASE_SECRETA: secreta, SESSAO_CHAVE: sessao, HUB_SISTEMAS: "{}", MARCA: marca });
  if (Buffer.byteLength(texto) > CABE) throw errado(`o texto tem ${Math.ceil(Buffer.byteLength(texto) / 1024)} KB, e não cabe na Vercel. O logo precisa ser menor. Avise a equipe.`);
  mesa.copiar(texto);
  await mesa.esperar("O texto do Hub está copiado. Na Vercel, no projeto do Hub: Settings > Environment Variables. Se houver variáveis de uma tentativa anterior, apague-as. Cole no campo do nome (Key), marque só Production, tipo Secret, e salve. Depois aperte Enter aqui.");
  mesa.limpar();
  // De novo, porque entre a chave e aqui a pessoa pode ter levado o tempo que quis.
  const agora = await rede(nome, jaAssumida(hub, secreta));
  if (!agora.ok || agora.recusa) throw new Parada(`${agora.recusa ?? `não consegui conferir se alguém já entrou no Hub (resposta ${agora.status}).`} O banco não foi mudado, mas o texto já foi copiado: avise a equipe antes de publicar.`);
  const senha = await criarPrimeira(hub, secreta, { id: NUMERO_DO_DONO, nick: e.nick }, "o texto está colado");
  mesa.dizer(`A sua conta: nick ${e.nick}, senha provisória ${senha}. Anote: você entra com ela, e a página pede uma senha nova.`);
  mesa.dizer("Pronto. Na Vercel: Deployments, os três pontos do mais novo, Redeploy.");
}

export const DEFINITIVO: Trabalho = {
  nomes: NOMES,
  fazer: (valores, mesa, proibidos) => preparar(valores as Pedido, mesa, proibidos),
};

if (process.argv[1]?.endsWith("definitivo.ts")) process.exit(await rodar(process.argv.slice(2), areaDoWindows, ARQUIVO_DE_PROIBIDOS, process.stdin, process.stdout, process, DEFINITIVO));
