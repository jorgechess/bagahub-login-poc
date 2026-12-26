// Senha fácil de adivinhar: comum, sequência, só números ou o próprio nick. Tudo é conferido aqui dentro: nada da senha,
// nem um pedaço do resumo dela, sai para outro serviço.
//
// Não é uma lista de senhas vazadas. É uma lista curta de palavras com que as pessoas fazem senha, e uma regra que desfaz
// os disfarces de sempre: maiúscula, acento, número e símbolo no começo ou no fim, letra trocada por número (s3nh4),
// palavra repetida. Assim "Senha@2024", "s3nh4123" e "flamengo81" caem todas na mesma palavra. O que ela NÃO pega: uma
// senha forte que vazou em outro site. Isso só um serviço de fora sabe.

const PALAVRAS = new Set(
  `senha senhas senhanova novasenha minhasenha suasenha senhaforte senhasegura senhadificil senhafacil senhapadrao semsenha
  password passwd passw pass mypassword newpassword passphrase contrasena parola
  provisoria provisorio temporaria temporario trocar trocarsenha mudar mudarsenha mudeme primeiroacesso padrao inicial
  admin administrador administrator root user usuario guest visitante teste testes tester testando test testing default
  acesso entrar entrada login logon conta cadastro sistema suporte welcome bemvindo benvindo changeme letmein secret segredo
  qwerty qwertyuiop qwert asdf asdfgh asdfghjkl zxcvbn zxcvbnm qazwsx qazwsxedc abcdef abcabc abcd
  iloveyou iloveu loveyou teamo euteamo teamomuito teamodemais amor meuamor amorzinho amoreterno love lovely lover princess
  princesa principe rainha rei linda lindo gatinha gatinho gostosa gostoso bebe baby babygirl paixao coracao saudade
  felicidade feliz alegria esperanca liberdade sucesso vitoria sorte familia minhafamilia mamae papai maezinha paizinho filha
  filho filhos vida minhavida vidaloka estrela estrelinha borboleta flor florzinha margarida rosa violeta sol lua
  deus deusefiel deusfiel deuseamor deusnocomando jesus jesuscristo jesuscristo cristo jesuseamor senhor senhorjesus fe
  oracao biblia angel anjo anjinho gospel saomiguel nossasenhora aparecida
  brasil brazil saopaulo riodejaneiro minasgerais bahia curitiba portoalegre recife fortaleza salvador florianopolis brasilia
  goiania belohorizonte portugal lisboa argentina
  flamengo mengao corinthians corintians timao palmeiras palestra saopaulofc tricolor santos santosfc vasco vascodagama gremio
  internacional colorado cruzeiro atletico atleticomineiro galo botafogo fluminense nense bahiaec sport ceara vitoriaec coritiba
  athletico goias realmadrid barcelona chelsea liverpool arsenal juventus futebol football soccer baseball basketball neymar
  ronaldo ronaldinho messi pele cristiano
  poker pokerstars pokerface holdem texasholdem allin fullhouse royalflush straightflush flush bluff blefe fichas cassino casino
  dealer river torneio jogador jogadora player gamer game games sharkpoker pokerplayer aces pocketaces mesafinal grinder
  dragon dragao monkey macaco tiger tigre leao lion wolf lobo shark tubarao aguia eagle cachorro gato puppy kitty
  superman batman spiderman homemaranha ironman pokemon pikachu naruto goku dragonball starwars matrix ninja samurai pirata
  mickey minnie hellokitty barbie snoopy minecraft fortnite freefire roblox counterstrike leagueoflegends playstation xbox
  nintendo mario sonic
  sunshine shadow master mestre killer hunter hacker freedom whatever trustno trustnoone computer computador internet google
  facebook instagram whatsapp youtube twitter orkut hotmail gmail yahoo microsoft windows linux apple iphone samsung android
  chocolate cookie banana laranja morango cerveja pizza coffee cafezinho cheese ginger pepper
  mustang ferrari porsche mercedes corvette harley yamaha honda corolla
  janeiro fevereiro marco abril maio junho julho agosto setembro outubro novembro dezembro segunda terca quarta quinta sexta
  sabado domingo verao inverno outono primavera january february march april june july august september october november december
  summer winter spring autumn monday friday sunday natal anonovo carnaval
  dinheiro muitodinheiro money milionario rico ricos riqueza trabalho empresa escritorio banco
  maria mariaeduarda mariaclara mariajose ana anaclara anapaula anabeatriz joao joaopedro joaovitor jose josecarlos antonio
  francisco carlos paulo pedro pedrohenrique lucas luis luiz marcos marcelo gabriel gabriela gabrielle rafael rafaela daniel
  daniela danielle bruno bruna eduardo eduarda felipe rodrigo gustavo guilherme fernando fernanda ricardo leonardo thiago
  tiago mateus matheus vinicius vitor victor arthur artur henrique enzo miguel davi bernardo heitor samuel diego renato
  roberto roberta sergio andre andreia adriana adriano alexandre alessandra alice amanda aline beatriz bianca camila
  carla carolina caroline claudia cristina debora elaine fabiana fabio flavia giovana giovanna helena isabela isabella isabelle
  jessica julia juliana julio karina kelly larissa laura leticia lorena luana luciana luciano manuela marcela mariana marina
  melissa michele michelle monica natalia natasha nicole patricia paula priscila raquel regina renata sabrina sandra sara sarah
  silvia simone sofia sophia sonia stephanie tatiana valentina valeria vanessa veronica vitoria viviane yasmin
  michael jennifer jordan jordan ashley daniel andrew joshua matthew robert thomas william charlie george anthony alexander
  hello helloworld hellothere ola olamundo oi tudobem obrigado porfavor naosei naolembro esqueci esquecisenha sei la nada nenhuma
  qualquer qualquercoisa umdoistres abracadabra blablabla bla kkkkk cachaca vagabundo caralho porra foda fodase merda buceta`
    .split(/\s+/),
);

/** Fileiras do teclado, alfabeto e contagem. Um pedaço de 4 ou mais, para a frente ou para trás, é sequência. */
const FILEIRAS = ["abcdefghijklmnopqrstuvwxyz", "01234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm", "1qaz2wsx3edc4rfv5tgb6yhn", "q1w2e3r4t5y6u7i8o9p0", "1q2w3e4r5t6y7u8i9o0p", "a1b2c3d4e5f6g7h8i9", "1a2b3c4d5e6f7g8h9i"];
const SEQUENCIAS = FILEIRAS.flatMap((f) => [f, [...f].reverse().join("")]);
const TROCAS: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "9": "g", "@": "a", $: "s", "!": "i" };

const semAcento = (t: string) => t.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const destrocar = (t: string, um: string) => [...t].map((l) => (l === "1" || l === "!" ? um : (TROCAS[l] ?? l))).join("");
/** "abcabcabc" vira "abc". */
const semRepetir = (t: string) => /^(.+?)\1+$/.exec(t)?.[1] ?? t;

/** O que sobra da senha depois de tirar cada disfarce: a mesma palavra aparece em pelo menos uma das formas. */
function miolos(texto: string): Set<string> {
  const t = semAcento(texto);
  const saida = new Set<string>();
  const comeco = /^[^a-z]*/.exec(t)![0].length;
  const fim = t.length - /[^a-z]*$/.exec(t)![0].length;
  // O disfarce pode estar grudado na palavra ("s3nh4123"): tenta cada ponto de corte dos dois lados.
  for (let i = 0; i <= comeco; i++) {
    for (let j = Math.max(fim, i); j <= t.length; j++) {
      const meio = t.slice(i, j);
      for (const forma of [meio, destrocar(meio, "i"), destrocar(meio, "l")]) saida.add(semRepetir(forma.replace(/[^a-z0-9]/g, "")));
    }
  }
  return saida;
}

export function senhaFacil(senha: string, nick = ""): boolean {
  const t = semAcento(senha).replace(/[\s._-]/g, "");
  if (/^\d+$/.test(t)) return true; // só números, de qualquer tamanho: é data, telefone ou documento
  if (t.length < 14 && /^([a-z]{0,3}\d+|\d+[a-z]{0,3})\W*$/.test(t)) return true; // "ana12345"
  if (semRepetir(t).length <= 4) return true; // "aaaaaaaa", "abcabcabc"
  const doNick = nick ? [...miolos(nick)].filter((x) => x.length >= 3 && !/^\d+$/.test(x)) : [];
  for (const m of miolos(senha)) {
    if (PALAVRAS.has(m) || doNick.includes(m)) return true;
    if (m.length >= 4 && SEQUENCIAS.some((s) => s.includes(m))) return true;
  }
  return false;
}
