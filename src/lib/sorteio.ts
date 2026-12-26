// A senha provisória que a equipe passa a alguém: quatro palavras sorteadas, fáceis de ditar e de digitar no celular.
// Palavras curtas, sem acento nem cedilha, e nenhuma que ofenda ao lado de outra. O sorteio é o do sistema operacional
// (randomInt), sem viés. Nada daqui guarda nem registra o que saiu.
import { randomInt } from "node:crypto";
import { problemaDaSenha } from "./regras.ts";

export const PALAVRAS_DO_SORTEIO: readonly string[] = [
  ...new Set(
    `abacate abacaxi abelha abismo abrigo acerola adesivo adubo agasalho agenda agulha alarme albergue alcachofra alecrim alface algema
  algibeira algodao alicate alicerce almofada almoxarife alpargata alpiste altar altura aluno alvo amarelo ameixa amendoa
  amora ampulheta ancora andaime andar andorinha anel anexo anta antena anzol apito aquarela arado arame arara arco areia arena
  argila argola armario arpa arquivo arraia arroz artista arvoredo asa asfalto aspirador atalho atlas atum aurora avelar aveia avenida
  avental aviador azeite azeitona azulejo babador bacia bacalhau badejo bainha bairro balanca balcao balde bambu
  bandeja bandeira bandolim banheira banjo banquete baralho barbante barca barraca barril barro batata bateria batom
  bau baunilha bazar beco beijo beira beliche bengala berco berinjela bermuda besouro beterraba bezerro bicicleta bico bigode bilhete
  binoculo biombo biscoito bisteca bloco bloqueio blusa boato bobina bocejo bode boia boina bolacha bolha bolo bolota bolsa bolso
  bomba bombeiro bonde boneca bonito borda bordado borracha bosque bota botao bote botina boxe bracelete branco brasa brejo breque
  brilho brincadeira brinco brinde brisa broa broche bronze brotinho bruma bucha budista bueiro bufalo bule buquinha busca bussola buzina
  cabana cabelo cabide cabine cabo cabra cacau cachimbo cachoeira cacto cadarco cadeado cadeira caderno cadete caixa caixote caju
  calabresa calcada calculo caldeira caldo calendario calha calma calota camada camaleao camarada camarim camelo caminho caminhada camisa camiseta
  campainha campina campo canario caneca canela caneta canga canguru canhoto canivete canjica canoa cantiga canto canudo capa
  capacete capela capim capitao capivara capoeira capota capuz caqui caracol caramelo caranguejo caravela carbono cardume 
  carimbo carinho carne carneiro caroco carona carpete carreta carrinho carrossel carta cartaz carteiro cartola carvalho carvao casaco casca cascata
  casebre caseiro castanha castelo castor casulo catavento catedral cauda caule cavalete cavalo caverna cebola cedro cegonha ceia celeiro celeste
  cenario cenoura centavo centeio cera cerca cereal cereja cerimonia certo cesta cesto cetim chacara chafariz chale chaleira chama
  chamine chapa chapada chapeu charada charco charque charuto chave chaveiro chefe chegada cheiro chicote chifre chinelo chiqueiro chocalho chuchu
  chumbo churrasco chuteira chuva chuveiro cicatriz ciclone ciclovia cidade cigarra cilada cimento cinema cinta cinto cinza cinzel ciranda circo
  cisne cisterna clareira clarinete claro clima clorofila cobertor cobre cocada coelho cofre cogumelo coice coisa cola colar colcha colchete
  colheita colher colina colmeia coluna comadre combate comboio cometa comida comodo compasso compota concha concreto cone confete conserto
  consolo contorno convento convite cooperativa copa copo coqueiro coral corda cordeiro cordilheira coreto coringa corneta coro coroa corredor correio corrente
  corrida cortejo cortina coruja corvo costela costura cotonete cotovelo couro couve coxinha cozinha cratera cravo creme crepe crista
  cristal crochete cubo cueca cuia cuidado cume cupim cupom cupula curral cursor curva cuscuz dado damasco dama
  dardo debate decreto dedal dedo degrau delta dente dentista deposito deserto desenho desfile despensa despertador detalhe diamante diario dica
  dique direita disco ditado divisa dobra dobradura doce domador domino dono dose doutor drama ducha dueto duna duplex
  dupla duque durex eclipse edredom eixo elefante elenco elevador elmo embalagem embarque embrulho emenda empada empate
  encaixe encanador encomenda encontro enfeite engenho engrenagem enredo ensaio ensopado entalhe enxada enxame enxoval enxurrada
  equador equipe erva ervilha escada escadaria escama escavadeira escola escolta escova escudo escultura escuna esfera esfinge esfirra esgrima
  esmalte esmeralda espada espadarte espanador espantalho esparadrapo espelho espeto espiga espinafre espinho espiral esponja espora esporte esposa espuma esquadro esquerda
  esquilo esquina estaca estaleiro estampa estante estatua esteira estepe estilingue estojo estopa estrada estribo estrondo estudante
  estufa etapa etiqueta eucalipto evento exame excursao expediente fabrica fachada fada faisca faixa falcao falua fantasia fantoche
  farelo farinha farofa farol farpa fatia fauna favela favo favorito fazenda fazendeiro fechadura feijoada feira feixe feltro feno fermento ferradura
  ferramenta ferro ferrolho festa fiapo fibra ficha figo figura figurino fila filme filtro fita fivela flanela flauta flecha
  floco floresta flutuador foca foco fogareiro fogo fogueira folclore fole folga folha folheto fonte forma formiga formigueiro forno forquilha
  forro fosforo fosso foto fraco fralda framboesa franja frasco freguesia freio frente fresta frevo frigideira frio frisa frota fruta fruteira
  fubu fuga fumaceira funil furadeira furo fuso futuro gado gafanhoto gaita gaivota galera galeria galho galope gamela
  ganso garagem garfo gargalo garimpo garoa garoto garrafa gaveta gazela geladeira gelatina geleia geleira gelo gema gemada
  gengibre gerador gesso gesto gibi gigante ginasio ginga girafa girassol giro giz globo goiaba goiabada gola goleiro
  golfinho golfista gomo gondola gongo gorjeta gorro gota goteira governo grade grafite gralha gramado grampo 
  granito graveto gravata gravura graxa grilo grinalda gruta grupo guache guarda guaxinim guelra guerreiro guia guidao guincho
  guindaste guirlanda guisado guitarra gume haste hectare helice heroi hipismo hino hipopotamo historia horizonte horta hortela hospede hotel
  iate iceberg idade idioma iglu igreja iguana ilha imagem imbuia incenso indice inseto invento iogurte isca isopor isqueiro
  jabuti jaca jacare jade jaleco jambo jangada janela jardim jardineira jarra jasmim jatoba jaula javali jazida jegue jeito
  jiboia jilo joaninha joelho jornada jornal jubarte juba judoca juiz junco jurado jurema juta labareda labirinto lacre
  ladeira ladrilho lagarta lagarto lago lagoa lagosta lama lambari lamparina lampiao lancha lanche lanterna lapela
   laranjeira lareira largada lasanha lasca lastro lata laticinio lavanda lavoura lebre legenda legume leiloeiro leite leme lenda
  lenha lente lentilha leque lesma letra letreiro levedura libelula licor lima limoeiro limpeza lince lingote linha linho
  lira lirio liso lista listra litoral livraria livreto livro lixa locutor lodo logotipo loja lombada lona longe lontra lousa
  louva lucro lugar luneta lupa lustre luva luxo macarrao machado macieira madeira madrugada maestro magia
  magma maionese maiolo malabares maleta malha mamadeira mamao manada mancha mandioca mangaba mangue mangueira manha manivela manjar manopla manta
  manteiga manto mapa maquete maquinista maraca marcador marfim mariposa marimba marinheiro mariscada marmelo marmita marreco martelo mascara
  mascote massagem mastro mata matilha mato maxixe mecanico medalha medida medusa meia melado melancia melodia membro memoria
  menta mercado mergulho merenda meridiano mesada mesa mestica metade metal metro mexerica mexilhao microfone migalha milharal
  milho mimosa mina minhoca minuto miolo mirante missanga mistura mochila moeda moinho molde moldura molho molusco momento
  montanha monte moqueca morcego morro mosaico moscatel mosquito mostarda motor motorista movimento mudanca muleta multa mundo mural muralha
  museu musgo musica mutirao nabo nadador namorico narciso nariz natureza naufrago navalha nave navio neblina nectarina neve
  ninhada ninho nobre nogueira noite noiva nome norte nota novela novelo novilho nublado numero nuvem oasis obelisco objeto oboe
  observador oceano oculos oeste oferta oficina oito oleiro olfato oliveira ombro omelete onda onibus opala
  opereta orca orelha orgulho origami orquestra orquidea orvalho osso ostra otimista ouro ourives outeiro ouvido ovelha
  pacote padaria padeiro padrinho pagode painel paisagem palacio palavra palco paleta palete palha palheta palhoca palito palma palmito
  paloma pamonha panda pandeiro panela pano panqueca pantanal pantera pantufa papagaio papel papelada papoula paqueta parafuso
  paraquedas parceiro pardal parede parque parreira partida partitura parque passarela passarinho passeio pasta pastel pastilha pato
  patinete patio pauta pavio pazinha pedal pedestal pedido pedra pedreiro pedregulho peixe pelicano peneira penhasco pente penteado pepino pequi
  pera perfume pergaminho pergunta periquito perna perola persiana peruca peteca petisco piano piao picada pichador picole
  pijama pilha pilotis piloto pimenta pinguim pinhal pinheiro pintura pinta pipa pipoca piquenique piramide pirarucu pires pirulito pisca piscina
  pista pitanga pito placa planador planalto planeta planilha planta plataforma plateia pluma pneu poeira poema poeta polenta polia
  poltrona polvilho polvo pomada pomar pomba pombo ponta ponte ponteiro ponto porcelana portal porteira portela porto poste postal pote potro
  pouso povoado praia prancha prata prateleira prato prece prego preguica prensa presente presilha presunto primata primo prisma
  proa produto profeta programa projeto promessa prosa proveta puleiro pulga pulmao pulo pulseira punhado purpurina quadra quadrilha quadro
  quarteto quartzo quati queda queijada queijo queixo querido quiabo quilha quilombo quilo quimono quindim quintal quitanda rabanete rabeca rabisco
   radar radio raia raio raiz ralador ralo ramalhete ramo rampa raposa raquete rascunho raspadinha rastelo rastro ratoeira rebanada rebanho rebite
  recado receita recheio recibo recife recorte recreio rede redoma reforma refresco regador regata regente regra regua reino relampago
  relato relevo relogio relva remada remendo remo renda repolho reposteiro represa resina respingo resto resumo retalho reta retrato
  revista riacho ribeira rima ringue rio ripa risada risco risoto ritmo robalo robo rocambole rocha rochedo roda rodeio rodo rodovia
  rojao rolha rolimã roldana romance romaria roseira rosca rosto roteiro rotina roupa roupeiro rubi rufo rugido rumo sabia sabonete
  sabor sabre sacada sacola safira safra sagui saia sala salada saleiro salgueiro saliva salsa salsicha salto samambaia samba sanfona sapateiro
  sapato sapo saquinho sardinha satelite saveiro saxofone seda segredo segundo seiva selaria sela selo selva semana semente semaforo
  sentinela sequoia sereia serenata serpente serra serragem serrote sertanejo servico sesta seta sifao silencio silo silvestre simpatia
  sinal sineta sino siri sirene sobrado soja solado soldado soleira soneca soneto sopa soprano sorriso sorvete sossego sotaque
  sovela sublinhado suco suculenta suor surfista surpresa suspiro sutil tabela tablado tabuada tabuleiro taca talco talento talher talismã
  tamanco tamarindo tambor tampa tampinha tanque tapera tapete tapioca tarefa tarifa tartaruga tatu teatro tear tecido teclado tecelagem
  teia teimoso telha telhado telescopio tema tempero templo tempestade tenda tenente terno terra terraco terreiro tesoura tesouro testa teto texto
  tigela tijela tijolo tilapia timbre timoneiro tinta tinteiro tiracolo tirolesa titular toalha toca tocha toco toldo tomada tomate tombo tonel tonelada
  topete topo torcida tornado torneira torrada torre torresmo torta touca toucinho toupeira toureiro trajeto trama trampolim tranca
  trapezio trator trave travessa travesseiro treino trem trena trevo triangulo tribo tricicleta trigal trigo trilha trilho trincheira trio 
  troco trofeu trombone trompete tronco tropa trovador trovoada truta tucano tulipa tunel turbante turbina turista turma turquesa tutor
  umbigo umbu universo unha urso urtiga urubu usina uvaia uva vaga vagalume vagonete vale valeta valsa vantagem
  vapor vaqueiro varal varanda varejo varinha vaso vassoura vegetal veia vela veleiro veludo veneziana ventania
  ventilador vento verbena verdura vereda verniz verruga vertente vespa vestido viaduto viagem vidraca vidro viela viga vigilante vila vime vinagre vinheta
  vinho viola violeiro violino viseira visita vitral vitrola vitrine viveiro vizinho voleibol volante volta vulcao xadrez xale xampu xarope xerife xicara
  xilofone zabumba zagueiro zangado zebra zelador zero zinco zodiaco zumbido`
      .split(/\s+/)
      .filter((p) => /^[a-z]{3,11}$/.test(p)),
  ),
];
const PALAVRAS_POR_SENHA = 4;
/** De quantas senhas diferentes o sorteio tira uma. */
export const COMBINACOES = PALAVRAS_DO_SORTEIO.length ** PALAVRAS_POR_SENHA;

/** Uma senha provisória nova. Passa pela mesma regra de qualquer senha: a rara que ela recusa é sorteada de novo. */
export function sortearSenha(nick = ""): string {
  for (let i = 0; i < 100; i++) {
    const senha = Array.from({ length: PALAVRAS_POR_SENHA }, () => PALAVRAS_DO_SORTEIO[randomInt(PALAVRAS_DO_SORTEIO.length)]!).join("-");
    if (problemaDaSenha(senha, nick) === null) return senha;
  }
  throw new Error("não consegui sortear uma senha que sirva");
}
