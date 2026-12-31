import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import path from 'path';
import crypto from 'crypto';
import tls from 'tls';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1); // Render fica atrás de um proxy: req.ip passa a ser o IP real
app.use(cors());
// Envio de arquivos (orçamentos em PDF/imagem) aceita até 15 MB; o resto, até 1 MB
const jsonPadrao = express.json({ limit: '1mb' });
const jsonArquivos = express.json({ limit: '15mb' });
app.use((req, res, next) => (req.path.endsWith('/arquivo') ? jsonArquivos : jsonPadrao)(req, res, next));

// V49.1: no plano gratuito o Render "dorme" e a chamada das 7h do cron-job.org recebe 503 sem acordar o sistema.
// Garantia: a partir das 6h (Brasília), o primeiro acesso do dia ao painel dispara o resumo diário
// (enviarResumoDiario só envia uma vez por dia e respeita a opção "resumo" das configurações).
const HORA_RESUMO_NO_ACESSO = 6;
let resumoVerificadoEm = null, resumoRodando = false, resumoTentativaEm = 0;
function horaBR() { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(new Date())) % 24; }
app.use((req, res, next) => {
  next();
  if (process.env.RESUMO_NO_ACESSO === '0' || req.path.startsWith('/api/alertas/')) return; // o cron e o "enviar agora" já enviam
  const hoje = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  if (resumoRodando || resumoVerificadoEm === hoje || horaBR() < HORA_RESUMO_NO_ACESSO) return;
  if (Date.now() - resumoTentativaEm < 10 * 60 * 1000) return; // depois de um erro, tenta de novo em 10 min
  resumoRodando = true;
  resumoTentativaEm = Date.now();
  setTimeout(() => {
    enviarResumoDiario()
      .then(r => {
        resumoVerificadoEm = hoje; // enviado agora, já enviado antes, desligado ou e-mail não configurado: não tenta de novo hoje
        if (r.enviado) console.log(`✉️  resumo diário enviado no primeiro acesso do dia (${hoje}): ${r.responsaveis} responsável(is), administrativo ${r.administrativo}`);
      })
      .catch(e => console.error('❌ resumo diário no acesso:', e.message))
      .finally(() => { resumoRodando = false; });
  }, 3000); // deixa o servidor terminar de subir
});

// ===== LOGIN (V34) =====
// JWT_SECRET deve ser configurado no Render. Sem ele, gera um segredo temporário:
// funciona, mas todos precisam entrar de novo sempre que o servidor reiniciar.
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString('hex');
if (!process.env.JWT_SECRET) {
  console.warn('⚠️  JWT_SECRET não configurado: usando segredo temporário (sessões caem a cada reinício).');
}
const DURACAO_SESSAO = '12h';
const SENHA_MINIMA = 8;
const HASH_FICTICIO = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

// Servir arquivos estáticos
app.use(express.static(path.join(__dirname, 'public')));

// V58: um marco da comunicação com o proprietário
const STATUS_MARCO = ['nao_enviado', 'enviado', 'autorizado', 'quer_ajustar_valor', 'falar_com_equipe', 'respondido'];
const marcoProprietarioSchema = new mongoose.Schema({
  status: { type: String, enum: STATUS_MARCO, default: 'nao_enviado' },
  canal: String,            // whatsapp-api, whatsapp, email, telefone, manual
  enviadoEm: Date,
  enviadoPor: String,
  detalhe: String,          // ex.: visita ou proposta recebida
  respostaEm: Date,
  respostaTexto: String,    // botão tocado ou texto livre
  respostaPor: String,      // quem registrou a resposta
  atualizadoEm: Date,
  atualizadoPor: String
}, { _id: false });

// SCHEMA COM TIPO DESOCUPACAO
const contractSchema = new mongoose.Schema({
  contrato: String,
  locatario: String,
  endereco: String,
  tipoDesocupacao: { type: String, enum: ['comum', 'despejo'], default: 'comum' },
  comunicacaoInquilino: Date,
  agendamentoVistoria: Date,
  horaVistoria: String, // V38: horário da vistoria ("HH:MM"), usado no termo de comunicação de desocupação
  entregaChaves: Date,
  termoComunicacaoAssinado: { type: Boolean, default: false }, // V50: termo de comunicação de desocupação assinado
  dataRetiradaChaves: Date,
  dataDevolucaoChaves: Date,
  statusChaves: { type: String, enum: ['pendente', 'recebidas', 'nao-recebidas'], default: 'pendente' },
  finalizado: { type: String, enum: ['sim', 'nao'], default: 'nao' },
  dataFinalizacao: Date, // gravada automaticamente quando o contrato é finalizado
  nomeVistoriador: String,
  quantidadeChaves: { type: Number, default: 2 },
  responsavel: String,
  prioridade: { type: String, enum: ['baixa', 'media', 'alta', 'critica'], default: 'media' },
  statusImovel: { type: String, enum: ['em-desocupacao', 'em-reparo', 'pronto-para-aluguel', 'alugado', 'bloqueado'], default: 'em-desocupacao' },
  dataDisponivelAluguel: Date,
  reparos: [{
    descricao: String,
    urgencia: String,
    responsavel: String,
    dataLimite: Date,
    status: String,
    dataCriacao: { type: Date, default: Date.now },
    dataConclusao: Date,
    // Campos Prestador (V25.8)
    prestadorNome: String,
    prestadorTelefone: String,
    prestadorEmail: String,
    prestadorEspecialidade: String,
    prestadorDocumento: String, // V51: CPF ou CNPJ do prestador (vai no recibo de pagamento)
    dataRetiradaChaves: Date,
    dataDevolucaoChaves: Date,
    valorServico: Number,
    // V48: execução (dataLimite = previsão de término; dataConclusao = fim) e pagamentos ao prestador
    dataInicio: Date,
    // V55: programação do pagamento da mão de obra (parcelas com vencimento ou "na conclusão")
    condicaoPagamento: { type: String, enum: ['conclusao', 'sinal', 'data', 'parcelas', null], default: null },
    parcelas: [{
      descricao: String,          // ex.: "Sinal 50%", "Restante na conclusão", "Parcela 2/3"
      vencimento: Date,           // vazio quando é "na conclusão"
      valor: Number,
      naConclusao: { type: Boolean, default: false }, // só fica liberada depois do fim do serviço
      pagamentoId: String,        // pagamento que deu baixa
      criadaEm: { type: Date, default: Date.now }
    }],
    pagamentos: [{
      data: Date,
      valor: Number,
      forma: { type: String, enum: ['pix', 'transferencia', 'boleto', 'dinheiro', 'outro', null], default: null },
      observacao: String,
      arquivoUrl: String,
      arquivoNome: String,
      arquivoDriveId: String,
      usuario: String,
      registradoEm: { type: Date, default: Date.now }
    }]
  }],
  // V48 (sem uso desde a V48.1: todo reparo pela imobiliária passa pelos orçamentos; mantido para dados já gravados)
  modoReparo: { type: String, enum: ['orcamentos', 'imobiliaria', null], default: null },
  custoReparo: { type: String, enum: ['locatario', 'proprietario', 'imobiliaria', null], default: null },
  pastaComprovantes: { id: String, url: String },
  // Rescisão (V33): ao finalizar a desocupação, o contrato é encaminhado ao administrativo
  rescisao: {
    encaminhadoEm: Date,
    responsavel: String,
    transferenciaContas: { type: Boolean, default: false }, // Transferência de água e energia
    calculoDebitos: { type: Boolean, default: false },
    descontoReparos: { type: Boolean, default: false },
    caucao: { type: Boolean, default: false },              // Caução / garantia
    termoAssinado: { type: Boolean, default: false },       // Termo de rescisão assinado
    // V45: checklist do Administrativo (Locador / Locatário). Os 5 campos acima ficam para o histórico.
    transferirAgua: { type: Boolean, default: false },
    transferirEnergia: { type: Boolean, default: false },
    alterarDespesas: { type: Boolean, default: false },
    cancelarSeguro: { type: Boolean, default: false },
    consultarDebitos: { type: Boolean, default: false },
    gerarCobrancas: { type: Boolean, default: false },
    emitirTermo: { type: Boolean, default: false },
    assinaturaTermo: { type: Boolean, default: false },
    rescindirGarantidora: { type: Boolean, default: false },
    anexarDocumentos: { type: Boolean, default: false },
    naoAplica: { type: [String], default: undefined },      // itens marcados como "não se aplica"
    matriculaAgua: String,
    instalacaoEnergia: String,
    dataRescisao: Date,
    observacoes: String,
    concluidaEm: Date,
    orcamentosEnviadosEm: Date // V36: orçamentos repassados ao administrativo (antes mesmo de finalizar)
  },
  // Garantia da locação (V36): define para quem vão os orçamentos
  garantiaTipo: { type: String, enum: ['seguro-fianca', 'garantidora', 'caucao', 'fiador', 'titulo', 'sem-garantia', null], default: null },
  garantiaEmpresa: String,
  // Fase dos reparos no quadro (V36): orçamentos → execução → concluído
  faseReparo: { type: String, enum: ['orcamentos', 'execucao', 'concluido', null], default: null },
  orcamentos: [{
    prestador: String,
    telefone: String,
    descricao: String,
    valor: Number,
    validade: Date,
    arquivoUrl: String,      // link do arquivo (Google Drive ou outro)
    arquivoNome: String,
    arquivoDriveId: String,
    escolhido: { type: Boolean, default: false },
    dataCriacao: { type: Date, default: Date.now }
  }],
  // Encaminhamento dos orçamentos à seguradora / garantidora / jurídico / proprietário
  encaminhamento: {
    destino: { type: String, enum: ['seguradora', 'garantidora', 'juridico', 'proprietario', null], default: null },
    empresa: String,
    enviadoEm: Date,
    situacao: { type: String, enum: ['aguardando', 'aprovado', 'negado', 'pago', null], default: null },
    valorAprovado: Number,
    observacoes: String,
    // V49: pacote para a garantidora/seguradora
    numeroGarantia: String,     // nº do contrato ou apólice na garantidora/seguradora
    emailDestino: String,
    motivoNegativa: String,
    envioPendencias: String,    // motivo de ter enviado com itens faltando
    enviadoPor: String,
    enviadoVia: { type: String, enum: ['email', 'manual', null], default: null },
    respondidoEm: Date,
    pacoteUrl: String,
    pacoteNome: String,
    pacoteDriveId: String,
    pacoteGeradoEm: Date
  },
  // V49: documentos do pacote (laudo de saída, fotos, laudo de entrada, outros)
  anexosPacote: [{
    tipo: { type: String, enum: ['laudo-saida', 'fotos', 'laudo-entrada', 'outro'] },
    nome: String,
    url: String,
    driveId: String,
    usuario: String,
    registradoEm: { type: Date, default: Date.now }
  }],
  orcamentosDesde: Date, // V49: quando entrou (ou voltou) para "Montar orçamentos"
  pastaDrive: { id: String, url: String },
  // V41: controle de chaves — cada vez que as chaves mudam de mãos, com recibo
  movimentacoesChaves: [{
    tipo: { type: String, enum: ['entrega-locatario', 'retirada-vistoriador', 'devolucao-vistoriador', 'retirada-locatario', 'devolucao-locatario', 'retirada-prestador', 'devolucao-prestador'] },
    data: Date,            // momento da entrega/retirada (com hora)
    pessoa: String,        // quem entregou ou retirou (locatário, vistoriador ou prestador)
    documento: String,     // V51: CPF de quem entregou (entrega pelo locatário feita por outra pessoa)
    testemunhas: [{ nome: String, documento: String }], // V51: até 2, opcionais
    chaves: { type: Number, default: 0 },
    controles: { type: Number, default: 0 },
    tags: { type: Number, default: 0 },
    resultado: { type: String, enum: ['sem-reparos', 'com-reparos', null], default: null }, // devolução do vistoriador
    observacao: String,
    usuario: String,       // quem registrou no sistema
    protocolo: String,
    registradoEm: { type: Date, default: Date.now }
  }],
  // V51: materiais necessários e autorizações de compra ao estabelecimento
  materiais: [{
    descricao: String,
    quantidade: Number,
    unidade: String,
    valorEstimado: Number,
    autorizacaoId: String,  // autorização de compra em que entrou
    criadoEm: { type: Date, default: Date.now }
  }],
  autorizacoesCompra: [{
    numero: String,               // AC-2026-0001
    data: Date,
    estabelecimento: String,
    estabelecimentoDocumento: String, // CNPJ
    retiradoPor: String,          // prestador autorizado a retirar o material
    retiradoPorDocumento: String, // CPF
    itens: [{ descricao: String, quantidade: Number, unidade: String, valorUnitario: Number, marca: String }], // V51.2: valor cotado (un.); V54.1: marca
    valorMaximo: Number,
    pagamento: { type: String, enum: ['faturado', 'reembolso', 'imobiliaria', null], default: 'faturado' },
    situacao: { type: String, enum: ['emitida', 'utilizada', 'cancelada'], default: 'emitida' },
    valorNota: Number,            // valor efetivamente comprado
    notaNumero: String,
    compradoEm: Date,
    pagoEm: Date,
    vencimento: Date,             // V55: quando pagar a loja (faturado) ou reembolsar o prestador
    formaPagamento: { type: String, enum: ['pix', 'transferencia', 'boleto', 'dinheiro', 'outro', null], default: null },
    observacao: String,
    usuario: String,
    // V54: autorização emitida a partir de uma cotação
    cotacaoId: String,
    cotacaoNumero: String,        // COT-2026-0001
    fornecedorId: String,
    frete: Number,
    justificativa: String,        // por que foi emitida com menos de 3 cotações
    criadoEm: { type: Date, default: Date.now }
  }],
  // V54: pedidos de cotação de materiais e as respostas dos fornecedores
  cotacoes: [{
    numero: String,               // COT-2026-0001
    data: Date,
    itens: [{ materialId: String, descricao: String, quantidade: Number, unidade: String }],
    prazoResposta: Date,
    observacao: String,
    situacao: { type: String, enum: ['aberta', 'cancelada'], default: 'aberta' },
    // V54.2: fornecedores escolhidos para receber o pedido (cada um recebe o pedido com o próprio nome)
    convidados: [{ fornecedorId: String, nome: String, enviadoEm: Date, meio: String }],
    respostas: [{
      fornecedorId: String,
      fornecedorNome: String,
      fornecedorDocumento: String,
      precos: [{ materialId: String, valorUnitario: Number, marca: String }], // V54.1: marca cotada
      frete: Number,
      prazoEntrega: String,
      condicoes: String,
      usuario: String,
      respondidoEm: { type: Date, default: Date.now }
    }],
    usuario: String,
    criadoEm: { type: Date, default: Date.now }
  }],
  laudoEnviadoEm: Date,    // V41: laudo da vistoria enviado ao locatário (prazo de 2 dias para retirar as chaves)
  // V55: contato do locatário e envios da mensagem do laudo
  telefoneLocatario: String,
  emailLocatario: String,
  laudoEnvios: [{
    data: { type: Date, default: Date.now },
    meio: { type: String, enum: ['whatsapp', 'email', 'copiado', 'manual'] },
    para: String,
    usuario: String
  }],
  // V57: proprietário, comunicação com ele e nova locação
  proprietario: {
    nome: String,
    whatsapp: String,
    email: String,
    preferencia: { type: String, enum: ['whatsapp', 'email', 'telefone', null], default: null },
    observacao: String
  },
  // V58: dados do imóvel usados no comunicado pela API do WhatsApp (Isa)
  imovelCodigo: String,            // código do imóvel (contrato ou código Kenlo)
  bairro: String,
  cidade: String,
  relocacao: {
    iptu: Number,                  // V58: encargos mensais (vazio/zero = não tem)
    condominio: Number,
    valorSugerido: Number,         // V58: novo aluguel sugerido no comunicado (regra da casa: o último boleto)
    linkAnuncio: String,           // V58: link do anúncio ativado
    valorAnterior: Number,         // aluguel atual
    valorAnuncio: Number,          // valor combinado para o novo anúncio
    manterValor: { type: String, enum: ['manter', 'ajustar', null], default: null },
    autorizaDivulgacao: { type: String, enum: ['sim', 'nao', null], default: null },
    observacao: String,
    respondidoEm: Date,
    usuario: String
  },
  contatosProprietario: [{
    data: { type: Date, default: Date.now },
    modelo: String,                // comunicado, vistoria, reparos, pronto, encerramento, livre, ligacao, anuncio, visita
    meio: { type: String, enum: ['whatsapp', 'whatsapp-api', 'email', 'telefone', 'copiado', 'manual'] },
    para: String,
    resumo: String,
    usuario: String
  }],
  // V58: marcos informados ao proprietário (cada um com o próprio envio e resposta)
  marcosProprietario: {
    comunicado: marcoProprietarioSchema,  // aviso de desocupação (template aviso_desocupacao_proprietario)
    vistoria: marcoProprietarioSchema,    // chaves recebidas / resultado da vistoria
    anuncio: marcoProprietarioSchema,     // anúncio ativado para nova locação (link e valor)
    visita: marcoProprietarioSchema       // visita realizada / proposta recebida
  },
  // V47: ação de despejo (processo judicial antes da desocupação)
  despejo: {
    ativo: { type: Boolean, default: false },
    processo: String,
    vara: String,
    dataDistribuicao: Date,
    motivo: { type: String, enum: ['falta-pagamento', 'denuncia-vazia', 'infracao', 'outro', null], default: null },
    advogado: String,
    fase: { type: String, enum: ['distribuida', 'citacao', 'liminar', 'sentenca', 'mandado', 'agendado', 'cumprido', 'acordo', null], default: null },
    dataLiminar: Date,
    prazoDesocupacao: Date,   // fim do prazo para desocupação voluntária
    dataCumprimento: Date,    // data agendada para o cumprimento do mandado
    andamentos: [{
      data: Date,
      fase: String,
      nota: String,
      usuario: String,
      origem: String,          // V53: 'datajud' quando veio da consulta automática ao CNJ
      chave: String,           // V53: código + data/hora da movimentação no DataJud (evita duplicar)
      importante: Boolean,     // V53: citação, liminar, sentença, mandado, trânsito em julgado...
      registradoEm: { type: Date, default: Date.now }
    }],
    datajudConsultadoEm: Date, // V53: última consulta ao DataJud
    datajudErro: String        // V53: motivo da última falha (vazio quando deu certo)
  },
  // V46: tarefas avulsas do contrato (o que o sistema não controla sozinho)
  tarefas: [{
    descricao: String,
    para: String,          // nome do usuário responsável pela tarefa
    prazo: Date,           // dia (meia-noite UTC), opcional
    observacao: String,
    criadaPor: String,
    criadaEm: { type: Date, default: Date.now },
    concluida: { type: Boolean, default: false },
    concluidaPor: String,
    concluidaEm: Date
  }],
  dataCriacao: { type: Date, default: Date.now },
  dataAtualizacao: { type: Date, default: Date.now }
});

const Contract = mongoose.model('Contract', contractSchema);

// Configurações gerais guardadas no banco (ex.: pasta raiz do Google Drive)
const configSchema = new mongoose.Schema({ chave: { type: String, unique: true }, valor: String });
const Config = mongoose.model('Config', configSchema);

// V54: cadastro de fornecedores (lojas de material), comum a todos os contratos
const fornecedorSchema = new mongoose.Schema({
  nome: { type: String, required: true },
  documento: String,   // CNPJ
  whatsapp: String,
  email: String,
  contato: String,     // nome do vendedor/atendente
  cidade: String,
  observacao: String,
  ativo: { type: Boolean, default: true },
  criadoEm: { type: Date, default: Date.now }
});
const Fornecedor = mongoose.model('Fornecedor', fornecedorSchema);

// ===== GOOGLE DRIVE (V36) =====
// Usa OAuth com a conta Google da imobiliária. Variáveis no Render:
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
// Escopo "drive.file": o sistema só enxerga as pastas e arquivos que ele mesmo criou.
// A pasta raiz "Integrativa Desocupação - Orçamentos" é criada na primeira vez (ou use GOOGLE_DRIVE_PASTA_RAIZ_ID).
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const GOOGLE_DRIVE_API = process.env.GOOGLE_DRIVE_API || 'https://www.googleapis.com/drive/v3';
const GOOGLE_UPLOAD_API = process.env.GOOGLE_UPLOAD_API || 'https://www.googleapis.com/upload/drive/v3';
const NOME_PASTA_RAIZ = 'Integrativa Desocupação - Orçamentos';
const TIPOS_ARQUIVO_PERMITIDOS = [
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
];

function driveConfigurado() {
  return !!(credencialGoogle('GOOGLE_CLIENT_ID') && credencialGoogle('GOOGLE_CLIENT_SECRET') && credencialGoogle('GOOGLE_REFRESH_TOKEN'));
}

// Lê uma credencial do Google ignorando espaços, quebras de linha e aspas coladas por engano
// (esses valores nunca têm espaços de verdade)
function credencialGoogle(nome) {
  return String(process.env[nome] || '').replace(/\s+/g, '').replace(/^["']+|["']+$/g, '');
}

let tokenDrive = { valor: null, expiraEm: 0 };

async function driveToken() {
  if (tokenDrive.valor && Date.now() < tokenDrive.expiraEm - 60000) return tokenDrive.valor;
  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: credencialGoogle('GOOGLE_CLIENT_ID'),
      client_secret: credencialGoogle('GOOGLE_CLIENT_SECRET'),
      refresh_token: credencialGoogle('GOOGLE_REFRESH_TOKEN'),
      grant_type: 'refresh_token'
    })
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok || !dados.access_token) {
    const dicas = {
      invalid_client: 'confira GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no Render',
      invalid_grant: 'o GOOGLE_REFRESH_TOKEN expirou ou foi revogado; gere outro no OAuth Playground',
      unauthorized_client: 'o refresh token foi gerado com outro ID do cliente'
    };
    const dica = dicas[dados.error] ? ` — ${dicas[dados.error]}` : '';
    throw new Error(`autorização do Google recusada (${dados.error || resp.status})${dica}`);
  }
  tokenDrive = { valor: dados.access_token, expiraEm: Date.now() + (dados.expires_in || 3600) * 1000 };
  return tokenDrive.valor;
}

async function driveCriarPasta(nome, paiId) {
  const resp = await fetch(`${GOOGLE_DRIVE_API}/files?fields=id,webViewLink&supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await driveToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: nome, mimeType: 'application/vnd.google-apps.folder', ...(paiId ? { parents: [paiId] } : {}) })
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok || !dados.id) throw new Error(`falha ao criar pasta (${dados.error?.message || resp.status})`);
  return dados;
}

async function drivePastaRaiz() {
  if (process.env.GOOGLE_DRIVE_PASTA_RAIZ_ID) return process.env.GOOGLE_DRIVE_PASTA_RAIZ_ID;
  const salva = await Config.findOne({ chave: 'drivePastaRaizId' });
  if (salva && salva.valor) return salva.valor;
  const pasta = await driveCriarPasta(NOME_PASTA_RAIZ, null);
  await new Config({ chave: 'drivePastaRaizId', valor: pasta.id }).save();
  return pasta.id;
}

// Uma pasta por imóvel: "CA1814-2 - Rua Ilda Carrara Canevarollo 205"
async function garantirPastaDoContrato(contrato) {
  if (contrato.pastaDrive && contrato.pastaDrive.id) return contrato.pastaDrive.id;
  const nome = `${contrato.contrato || 'Contrato'} - ${contrato.endereco || contrato.locatario || ''}`
    .replace(/[\\/:*?"<>|]/g, '-').slice(0, 150);
  const pasta = await driveCriarPasta(nome, await drivePastaRaiz());
  contrato.pastaDrive = { id: pasta.id, url: pasta.webViewLink };
  return pasta.id;
}

async function driveEnviarArquivo(nome, tipo, conteudo, pastaId) {
  const limite = `limite_${crypto.randomBytes(12).toString('hex')}`;
  const corpo = Buffer.concat([
    Buffer.from(`--${limite}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: nome, parents: [pastaId] })}\r\n`),
    Buffer.from(`--${limite}\r\nContent-Type: ${tipo}\r\n\r\n`),
    conteudo,
    Buffer.from(`\r\n--${limite}--`)
  ]);
  const resp = await fetch(`${GOOGLE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,webViewLink&supportsAllDrives=true`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await driveToken()}`, 'Content-Type': `multipart/related; boundary=${limite}` },
    body: corpo
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok || !dados.id) throw new Error(`falha no envio (${dados.error?.message || resp.status})`);
  return dados;
}

// V45: itens do checklist do Administrativo
const ETAPAS_RESCISAO = ['transferirAgua', 'transferirEnergia', 'alterarDespesas', 'cancelarSeguro', 'consultarDebitos',
  'gerarCobrancas', 'emitirTermo', 'assinaturaTermo', 'rescindirGarantidora', 'anexarDocumentos'];
// Marcações do checklist antigo (V33) que valem para os itens novos, em rescisões já em andamento
const ETAPAS_ANTIGAS = {
  transferirAgua: 'transferenciaContas', transferirEnergia: 'transferenciaContas',
  consultarDebitos: 'calculoDebitos', gerarCobrancas: 'calculoDebitos',
  emitirTermo: 'termoAssinado', assinaturaTermo: 'termoAssinado', rescindirGarantidora: 'caucao'
};

function etapaRescisaoFeita(contrato, k) {
  if (contrato.get(`rescisao.${k}`) === true) return true;
  const antiga = ETAPAS_ANTIGAS[k];
  return !!antiga && contrato.get(`rescisao.${antiga}`) === true;
}
function etapaRescisaoNaoAplica(contrato, k) {
  return (contrato.get('rescisao.naoAplica') || []).includes(k);
}
// Quantas etapas foram feitas, entre as que se aplicam ao contrato
function progressoRescisao(contrato) {
  const aplicaveis = ETAPAS_RESCISAO.filter(k => !etapaRescisaoNaoAplica(contrato, k));
  return { feitas: aplicaveis.filter(k => etapaRescisaoFeita(contrato, k)).length, total: aplicaveis.length };
}

// Grava/limpa a data de conclusão conforme todas as etapas que se aplicam estejam marcadas
function atualizarConclusaoRescisao(contrato) {
  const p = progressoRescisao(contrato);
  const todas = p.feitas === p.total;
  if (todas && !contrato.get('rescisao.concluidaEm')) contrato.set('rescisao.concluidaEm', new Date());
  if (!todas) contrato.set('rescisao.concluidaEm', undefined);
}

// USUÁRIOS (V34)
const usuarioSchema = new mongoose.Schema({
  nome: { type: String, required: true, trim: true },
  email: { type: String, required: true, unique: true, lowercase: true, trim: true },
  senhaHash: { type: String, required: true },
  papel: { type: String, enum: ['admin', 'usuario'], default: 'usuario' },
  ativo: { type: Boolean, default: true },
  trocarSenha: { type: Boolean, default: false }, // obriga a trocar a senha no próximo acesso
  senhaAlteradaEm: Date,                          // sessões abertas antes disso deixam de valer
  ultimoAcesso: Date,
  dataCriacao: { type: Date, default: Date.now }
});
const Usuario = mongoose.model('Usuario', usuarioSchema);

function usuarioPublico(u) {
  return {
    id: String(u._id), nome: u.nome, email: u.email, papel: u.papel, ativo: u.ativo,
    trocarSenha: !!u.trocarSenha, ultimoAcesso: u.ultimoAcesso || null, dataCriacao: u.dataCriacao || null
  };
}

function emailValido(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function senhaValida(senha) {
  return typeof senha === 'string' && senha.length >= SENHA_MINIMA;
}

function horaValida(h) {
  return typeof h === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(h);
}

function agoraEmSegundos() {
  return new Date(Math.floor(Date.now() / 1000) * 1000);
}

function gerarToken(u) {
  return jwt.sign({ id: String(u._id), papel: u.papel }, JWT_SECRET, { expiresIn: DURACAO_SESSAO });
}

async function contarAdminsAtivos() {
  return Usuario.countDocuments({ papel: 'admin', ativo: true });
}

// Cria o primeiro administrador a partir das variáveis ADMIN_EMAIL e ADMIN_SENHA (só se não houver usuários)
async function criarAdminInicial() {
  const total = await Usuario.countDocuments({});
  if (total > 0) return;
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const senha = process.env.ADMIN_SENHA || '';
  if (!emailValido(email) || !senhaValida(senha)) {
    console.warn(`⚠️  Nenhum usuário cadastrado. Configure ADMIN_EMAIL e ADMIN_SENHA (mín. ${SENHA_MINIMA} caracteres) no Render para criar o primeiro administrador.`);
    return;
  }
  const admin = new Usuario({
    nome: process.env.ADMIN_NOME || 'Administrador', email, papel: 'admin',
    senhaHash: await bcrypt.hash(senha, 10), trocarSenha: true
  });
  await admin.save();
  console.log(`✅ Administrador inicial criado: ${email} (deverá trocar a senha no primeiro acesso)`);
}

// Limite de tentativas de login: 5 erros a cada 15 minutos por IP + e-mail
const tentativasLogin = new Map();
const LIMITE_TENTATIVAS = 5;
const JANELA_TENTATIVAS_MS = 15 * 60 * 1000;

function chaveTentativa(req, email) { return `${req.ip}|${email}`; }

function bloqueadoPorTentativas(chave) {
  const t = tentativasLogin.get(chave);
  if (!t) return false;
  if (Date.now() - t.inicio > JANELA_TENTATIVAS_MS) { tentativasLogin.delete(chave); return false; }
  return t.erros >= LIMITE_TENTATIVAS;
}

function registrarErroLogin(chave) {
  const t = tentativasLogin.get(chave);
  if (!t || Date.now() - t.inicio > JANELA_TENTATIVAS_MS) tentativasLogin.set(chave, { erros: 1, inicio: Date.now() });
  else t.erros++;
}

// Exige um token válido de um usuário ativo
async function exigirLogin(req, res, next) {
  try {
    const cab = req.headers.authorization || '';
    const token = cab.startsWith('Bearer ') ? cab.slice(7) : null;
    if (!token) return res.status(401).json({ sucesso: false, erro: 'Faça login para continuar' });

    const dados = jwt.verify(token, JWT_SECRET);
    const u = await Usuario.findById(dados.id);
    if (!u || !u.ativo) return res.status(401).json({ sucesso: false, erro: 'Acesso não autorizado' });
    if (u.senhaAlteradaEm && dados.iat * 1000 < u.senhaAlteradaEm.getTime()) {
      return res.status(401).json({ sucesso: false, erro: 'Sessão expirada. Entre novamente.' });
    }
    req.usuario = u;
    next();
  } catch (erro) {
    return res.status(401).json({ sucesso: false, erro: 'Sessão inválida ou expirada. Entre novamente.' });
  }
}

function exigirAdmin(req, res, next) {
  if (!req.usuario || req.usuario.papel !== 'admin') {
    return res.status(403).json({ sucesso: false, erro: 'Apenas administradores podem fazer isso' });
  }
  next();
}

// ===== ALERTAS POR E-MAIL (V43) =====
// Variáveis no Render:
//   SMTP_USER  e-mail que envia (ex.: o Gmail da imobiliária)
//   SMTP_PASS  senha de app do Gmail (ou a senha SMTP do serviço de envio)
//   SMTP_HOST / SMTP_PORT  opcionais (padrão smtp.gmail.com:465, conexão segura direta)
//   ALERTAS_CHAVE  segredo usado pelo agendador externo que dispara o resumo diário
//   PAINEL_URL  opcional (padrão https://integrativa-desocupacao.onrender.com)
const PRAZO_RESCISAO_DIAS = 2;      // prazo para o administrativo emitir o termo de rescisão
const PRAZOS_CHAVES = { vistoriador: 1, prestador: 2, locatario: 5 };
const PRAZO_MONTAR_ORCAMENTOS = 5; // V49: dias para montar e enviar os 2 orçamentos à garantidora/seguradora
const PRAZO_LAUDO_DIAS = 2;
const PAINEL_URL = String(process.env.PAINEL_URL || 'https://integrativa-desocupacao.onrender.com').replace(/\/+$/, '');
const ALERTAS_PADRAO = { emailsAdministrativo: [], emailsFinanceiro: [], rescisao: true, chaves: true, responsavel: true, resumo: true, tarefas: true, pagamentos: true };
let ultimoErroEmail = null;

function smtpConfigurado() {
  return !!(String(process.env.SMTP_USER || '').trim() && String(process.env.SMTP_PASS || '').trim());
}

// V43.1: o plano gratuito do Render bloqueia as portas de e-mail (SMTP).
// Por isso o envio padrão é pela API do Gmail (HTTPS), usando a mesma autorização do Google Drive
// (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN, gerado com o escopo gmail.send).
// EMAIL_VIA=smtp força o envio por SMTP (para servidores que liberam essas portas).
const GMAIL_API = process.env.GMAIL_API || 'https://gmail.googleapis.com/gmail/v1';
function viaEnvio() {
  const escolha = String(process.env.EMAIL_VIA || '').trim().toLowerCase();
  if (escolha === 'smtp') return smtpConfigurado() ? 'smtp' : null;
  if (driveConfigurado()) return 'gmail';
  return smtpConfigurado() ? 'smtp' : null;
}
function emailConfigurado() { return !!viaEnvio(); }
function enderecoRemetente() {
  return String(process.env.EMAIL_REMETENTE || process.env.SMTP_USER || '').trim();
}

// Monta a mensagem MIME (texto + HTML, UTF-8)
function montarMensagem({ destinos, assunto, html, texto, remetente }) {
  const nomeRemetente = process.env.EMAIL_NOME || 'Integrativa Desocupação';
  const limite = `alt_${crypto.randomBytes(10).toString('hex')}`;
  return [
    ...(remetente ? [`From: ${cabecalhoUtf8(nomeRemetente)} <${remetente}>`] : []),
    `To: ${destinos.join(', ')}`,
    `Subject: ${cabecalhoUtf8(assunto)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@integrativa-desocupacao>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${limite}"`,
    '',
    `--${limite}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Linhas(texto),
    `--${limite}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Linhas(html),
    `--${limite}--`,
    ''
  ].join('\r\n');
}

async function gmailEnviar({ para, assunto, html, texto }) {
  const destinos = [...new Set(para.map(e => String(e).trim().toLowerCase()).filter(emailValido))];
  if (!destinos.length) throw new Error('nenhum destinatário válido');
  const mensagem = montarMensagem({ destinos, assunto, html, texto, remetente: enderecoRemetente() });
  const raw = Buffer.from(mensagem, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const resp = await fetch(`${GMAIL_API}/users/me/messages/send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await driveToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw })
  });
  const dados = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (dados.error && (dados.error.message || dados.error.status)) || `HTTP ${resp.status}`;
    const semPermissao = resp.status === 403 && /scope|insufficient|permission/i.test(JSON.stringify(dados));
    const desativada = /has not been used|is disabled|SERVICE_DISABLED/i.test(JSON.stringify(dados));
    const dica = desativada ? ' — ative a "Gmail API" no Google Cloud (APIs e serviços → Biblioteca)'
      : (semPermissao ? ' — gere um novo GOOGLE_REFRESH_TOKEN incluindo o escopo https://www.googleapis.com/auth/gmail.send' : '');
    throw new Error(`Gmail recusou o envio (${msg})${dica}`);
  }
  return destinos;
}

async function lerConfigAlertas() {
  const c = await Config.findOne({ chave: 'alertas' });
  let salvo = {};
  try { salvo = c && c.valor ? JSON.parse(c.valor) : {}; } catch (e) { salvo = {}; }
  return { ...ALERTAS_PADRAO, ...salvo };
}

async function salvarConfig(chave, valor) {
  const c = await Config.findOne({ chave });
  if (c) { c.valor = valor; await c.save(); } else { await new Config({ chave, valor }).save(); }
}

function base64Linhas(texto) {
  return Buffer.from(texto, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
}
function cabecalhoUtf8(texto) {
  return `=?UTF-8?B?${Buffer.from(texto, 'utf8').toString('base64')}?=`;
}

// Cliente SMTP mínimo (conexão TLS direta, AUTH LOGIN) — sem dependências externas
async function smtpEnviar({ para, assunto, html, texto }) {
  const host = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const usuario = String(process.env.SMTP_USER || '').trim();
  const senha = String(process.env.SMTP_PASS || '').replace(/\s+/g, ''); // senha de app do Google vem com espaços
  const destinos = [...new Set(para.map(e => String(e).trim().toLowerCase()).filter(emailValido))];
  if (!destinos.length) throw new Error('nenhum destinatário válido');

  const socket = await new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, servername: host, rejectUnauthorized: process.env.SMTP_INSEGURO !== '1' }, () => resolve(s));
    const limite = setTimeout(() => { s.destroy(); reject(new Error(`sem resposta de ${host}:${port} (a porta pode estar bloqueada pela hospedagem)`)); }, 15000);
    s.once('secureConnect', () => clearTimeout(limite));
    s.once('error', (e) => {
      clearTimeout(limite);
      const codigos = [e.code, ...((e.errors || []).map(x => x.code))].filter(Boolean);
      reject(new Error(`não foi possível conectar a ${host}:${port}${codigos.length ? ` (${[...new Set(codigos)].join(', ')})` : ''} — a hospedagem pode estar bloqueando as portas de e-mail`));
    });
  });
  socket.setTimeout(20000);
  let resto = '', linhas = [];
  const prontas = [], pendentes = [];
  const falhar = (erro) => { pendentes.splice(0).forEach(p => p.reject(erro)); };
  socket.on('data', (b) => {
    resto += b.toString('utf8');
    let i;
    while ((i = resto.indexOf('\n')) >= 0) {
      const l = resto.slice(0, i).replace(/\r$/, '');
      resto = resto.slice(i + 1);
      linhas.push(l);
      if (/^\d{3}(?: |$)/.test(l)) {
        const r = { codigo: Number(l.slice(0, 3)), texto: linhas.join(' | ') };
        linhas = [];
        if (pendentes.length) pendentes.shift().resolve(r); else prontas.push(r);
      }
    }
  });
  socket.on('error', falhar);
  socket.on('timeout', () => { falhar(new Error('tempo esgotado no servidor de e-mail')); socket.destroy(); });
  socket.on('close', () => falhar(new Error('conexão com o servidor de e-mail encerrada')));
  const resposta = () => prontas.length ? Promise.resolve(prontas.shift()) : new Promise((resolve, reject) => pendentes.push({ resolve, reject }));
  const comando = async (linha, esperados) => {
    if (linha !== null) socket.write(`${linha}\r\n`);
    const r = await resposta();
    if (!esperados.includes(r.codigo)) {
      const dica = r.codigo === 535 ? ' — confira SMTP_USER e SMTP_PASS (no Gmail use uma senha de app)' : '';
      throw new Error(`servidor de e-mail respondeu ${r.codigo}: ${r.texto.slice(0, 160)}${dica}`);
    }
    return r;
  };

  try {
    await comando(null, [220]);
    await comando('EHLO integrativa-desocupacao', [250]);
    await comando('AUTH LOGIN', [334]);
    await comando(Buffer.from(usuario).toString('base64'), [334]);
    await comando(Buffer.from(senha).toString('base64'), [235]);
    await comando(`MAIL FROM:<${usuario}>`, [250]);
    for (const d of destinos) await comando(`RCPT TO:<${d}>`, [250, 251]);
    await comando('DATA', [354]);
    socket.write(montarMensagem({ destinos, assunto, html, texto, remetente: usuario }));
    await comando('.', [250]);
    socket.write('QUIT\r\n');
  } finally {
    setTimeout(() => socket.destroy(), 500);
  }
  return destinos;
}

// Envia sem nunca derrubar a operação que disparou o aviso
async function enviarEmail(msg) {
  const via = viaEnvio();
  if (!via) { console.log(`✉️  (e-mail não configurado) ${msg.assunto} → ${msg.para.join(', ')}`); return false; }
  try {
    const destinos = via === 'gmail' ? await gmailEnviar(msg) : await smtpEnviar(msg);
    console.log(`✉️  enviado (${via}): ${msg.assunto} → ${destinos.join(', ')}`);
    ultimoErroEmail = null;
    return true;
  } catch (erro) {
    const texto = erro.message || erro.code || String(erro) || 'erro desconhecido';
    ultimoErroEmail = { quando: new Date(), erro: `${via === 'gmail' ? 'API do Gmail' : 'SMTP'}: ${texto}` };
    console.error(`❌ e-mail não enviado (${msg.assunto}) via ${via}: ${texto}`);
    return false;
  }
}

function escaparHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Datas no fuso de Brasília (o servidor roda em UTC)
const FUSO_BR = 'America/Sao_Paulo';
function diaBR(d) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: FUSO_BR, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
}
function dataBR(d) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO_BR, day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(d));
}
function dataHoraBR(d) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO_BR, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(d));
}
// Datas gravadas como "dia" (meia-noite UTC) são lidas sem conversão de fuso
function diaGravado(d) { return d ? new Date(d).toISOString().slice(0, 10) : ''; }
function diasEntre(diaA, diaB) { return Math.round((Date.parse(`${diaB}T00:00:00Z`) - Date.parse(`${diaA}T00:00:00Z`)) / 86400000); }
function somarDias(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }

function normalizarNome(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase(); }

// Usuário responsável pelo contrato (pelo nome; nomes antigos como "cassio" valem para o primeiro nome)
function responsavelDoContrato(contrato, usuarios) {
  return usuarioPorNome(contrato.responsavel, usuarios);
}
function usuarioPorNome(nome, usuarios) {
  const resp = normalizarNome(nome);
  if (!resp) return null;
  return usuarios.find(u => normalizarNome(u.nome) === resp)
    || usuarios.find(u => normalizarNome(u.nome).split(/\s+/)[0] === resp) || null;
}

// V46: aviso a quem recebeu uma tarefa
async function avisarTarefa(contrato, tarefa, quemCriou) {
  try {
    const cfg = await lerConfigAlertas();
    if (!cfg.tarefas) return;
    const usuarios = await Usuario.find({ ativo: true });
    const u = usuarioPorNome(tarefa.para, usuarios);
    if (!u || (quemCriou && String(u._id) === String(quemCriou._id))) return; // quem criou para si mesmo não precisa de aviso
    const prazo = tarefa.prazo ? dataBR(`${diaGravado(tarefa.prazo)}T12:00:00Z`) : null;
    const dados = {
      titulo: 'Nova tarefa para você',
      intro: `${escaparHtml(quemCriou ? quemCriou.nome : 'O sistema')} criou uma tarefa para você${prazo ? `, com prazo até <b>${prazo}</b>` : ''}: <b>${escaparHtml(tarefa.descricao)}</b>${tarefa.observacao ? `<br><span style="color:#666">${escaparHtml(tarefa.observacao)}</span>` : ''}`,
      linhas: [linhaContrato(contrato)]
    };
    await enviarEmail({ para: [u.email], assunto: `Tarefa: ${tarefa.descricao.slice(0, 60)} · ${contrato.contrato}${prazo ? ` · até ${prazo.slice(0, 5)}` : ''}`, html: htmlEmail(dados), texto: textoEmail(dados) });
  } catch (erro) { console.error('❌ aviso de tarefa:', erro.message); }
}

function emailsAdministrativo(cfg) {
  return (cfg.emailsAdministrativo || []).filter(emailValido);
}

function htmlEmail({ titulo, intro, linhas = [], rodape = '' }) {
  const corpo = linhas.map(l => `<tr><td style="padding:8px 10px;border-bottom:1px solid #e3e8ef;font-size:14px;color:#1b2333;">${l}</td></tr>`).join('');
  return `<!DOCTYPE html><html><body style="margin:0;background:#f4f6fa;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fa;padding:20px 0;"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e3e8ef;">
<tr><td style="background:#16264a;padding:16px 20px;color:#ffffff;font-size:13px;letter-spacing:1px;">INTEGRATIVA · GESTÃO DAS DESOCUPAÇÕES</td></tr>
<tr><td style="height:4px;background:#e8761a;font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td style="padding:20px;">
<h1 style="margin:0 0 8px;font-size:20px;color:#16264a;">${escaparHtml(titulo)}</h1>
<p style="margin:0 0 14px;font-size:14px;color:#444;line-height:1.5;">${intro}</p>
${corpo ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e3e8ef;border-radius:6px;">${corpo}</table>` : ''}
<p style="margin:18px 0 0;"><a href="${PAINEL_URL}" style="display:inline-block;background:#e8761a;color:#ffffff;text-decoration:none;font-weight:bold;padding:10px 18px;border-radius:5px;font-size:14px;">Abrir o painel</a></p>
${rodape ? `<p style="margin:16px 0 0;font-size:12px;color:#777;">${rodape}</p>` : ''}
</td></tr>
<tr><td style="padding:12px 20px;background:#f7f9fb;font-size:11px;color:#888;">E-mail automático do Painel Integrativa Desocupação. Os alertas podem ser ajustados por um administrador em Configurações.</td></tr>
</table></td></tr></table></body></html>`;
}

function textoEmail({ titulo, intro, linhas = [] }) {
  const limpar = (s) => String(s).replace(/<br\s*\/?>/gi, '\n  ').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return [titulo, '', limpar(intro), '', ...linhas.map(l => `• ${limpar(l)}`), '', `Painel: ${PAINEL_URL}`].join('\n');
}

function linhaContrato(c) {
  return `<b>${escaparHtml(c.contrato)}</b> · ${escaparHtml(c.locatario || '')}<br><span style="color:#666;font-size:13px;">${escaparHtml(c.endereco || '')}</span>`;
}

// --- Avisos na hora ---
async function avisarRescisao(contrato, motivo) {
  try {
    const cfg = await lerConfigAlertas();
    const para = emailsAdministrativo(cfg);
    if (!cfg.rescisao || !para.length) return;
    const desde = contrato.get('rescisao.encaminhadoEm') || new Date();
    const prazo = somarDias(desde, PRAZO_RESCISAO_DIAS);
    const titulo = motivo === 'orcamentos' ? 'Orçamentos enviados ao administrativo' : 'Contrato encaminhado para rescisão';
    const intro = motivo === 'orcamentos'
      ? `Os orçamentos de reparo foram enviados ao administrativo e a rescisão já está aberta. Prazo para emitir o termo de rescisão: <b>${PRAZO_RESCISAO_DIAS} dias (até ${dataBR(prazo)})</b>.`
      : `A desocupação foi finalizada e o contrato está com o administrativo. Prazo para emitir o termo de rescisão: <b>${PRAZO_RESCISAO_DIAS} dias (até ${dataBR(prazo)})</b>.`;
    const dados = { titulo, intro, linhas: [linhaContrato(contrato), 'Checklist de saída: transferir água e energia ao locador · alterar despesas e invalidar boletos · cancelar seguro incêndio · consultar débitos · gerar cobranças · emitir e assinar o termo de rescisão · rescindir garantidora · anexar documentos'] };
    await enviarEmail({ para, assunto: `${motivo === 'orcamentos' ? 'Orçamentos' : 'Rescisão'}: ${contrato.contrato} · prazo ${dataBR(prazo)}`, html: htmlEmail(dados), texto: textoEmail(dados) });
  } catch (erro) { console.error('❌ aviso de rescisão:', erro.message); }
}

async function avisarChaves(contrato, mov) {
  try {
    const cfg = await lerConfigAlertas();
    if (!cfg.chaves) return;
    const usuarios = await Usuario.find({ ativo: true });
    const resp = responsavelDoContrato(contrato, usuarios);
    if (!resp) return;
    const papel = { 'retirada-vistoriador': 'vistoriador', 'retirada-prestador': 'prestador', 'retirada-locatario': 'locatario' }[mov.tipo];
    let titulo, intro;
    if (papel) {
      const prazo = PRAZOS_CHAVES[papel];
      const quem = { vistoriador: 'o vistoriador', prestador: 'o prestador', locatario: 'o locatário (para reparos)' }[papel];
      titulo = `Chaves com ${quem}`;
      intro = `${escaparHtml(mov.pessoa || '')} retirou as chaves em ${dataHoraBR(mov.data)}. Prazo para devolver: <b>${prazo} dia(s) (até ${dataBR(somarDias(mov.data, prazo))})</b>. Registre a devolução no controle de chaves.`;
    } else if (mov.tipo === 'devolucao-vistoriador' && mov.resultado === 'com-reparos') {
      titulo = 'Vistoria com reparos';
      intro = contrato.tipoDesocupacao === 'despejo'
        ? 'A vistoria apontou reparos. Como é despejo, o contrato foi para os orçamentos com prestador (mínimo de 2 orçamentos).'
        : `A vistoria apontou reparos. Envie o laudo ao locatário: ele tem <b>${PRAZO_LAUDO_DIAS} dias</b> para retirar as chaves e fazer os reparos.`;
    } else return;
    const dados = { titulo, intro, linhas: [linhaContrato(contrato)] };
    await enviarEmail({ para: [resp.email], assunto: `${titulo}: ${contrato.contrato}`, html: htmlEmail(dados), texto: textoEmail(dados) });
  } catch (erro) { console.error('❌ aviso de chaves:', erro.message); }
}

async function avisarNovoResponsavel(contrato, quemAlterou) {
  try {
    const cfg = await lerConfigAlertas();
    if (!cfg.responsavel) return;
    const usuarios = await Usuario.find({ ativo: true });
    const resp = responsavelDoContrato(contrato, usuarios);
    if (!resp || (quemAlterou && String(resp._id) === String(quemAlterou._id))) return; // quem se atribuiu não precisa de aviso
    const dados = {
      titulo: 'Você é o responsável por uma desocupação',
      intro: `${escaparHtml(quemAlterou ? quemAlterou.nome : 'O sistema')} definiu você como responsável por este contrato.`,
      linhas: [linhaContrato(contrato)]
    };
    await enviarEmail({ para: [resp.email], assunto: `Novo contrato sob sua responsabilidade: ${contrato.contrato}`, html: htmlEmail(dados), texto: textoEmail(dados) });
  } catch (erro) { console.error('❌ aviso de responsável:', erro.message); }
}

// --- Resumo diário ---
// Pendências de um contrato (mesmas regras do "Atenção hoje" do painel)
function pendenciasDoContrato(c, hoje) {
  const itens = [];
  if (c.finalizado === 'sim') return itens;
  const movs = c.movimentacoesChaves || [];
  const ultima = movs[movs.length - 1];
  const posse = posseChaves(c);
  const recebidas = c.statusChaves === 'recebidas';
  const diasDesdeMov = ultima ? diasEntre(diaBR(ultima.data), hoje) : null;
  const vistoriaFeita = movs.some(m => m.tipo === 'devolucao-vistoriador');
  const fase = ['orcamentos', 'execucao'].includes(c.faseReparo) ? c.faseReparo
    : ((c.reparos || []).some(r => r.status !== 'CONCLUIDO') ? 'execucao' : (c.faseReparo !== 'concluido' && c.statusImovel === 'em-reparo' ? 'orcamentos' : null));

  if ((c.reparos || []).some(r => r.status !== 'CONCLUIDO' && r.urgencia === 'URGENTE')) itens.push({ grave: true, texto: 'Reparo urgente em aberto' });
  // V48: serviço em execução com a previsão de término vencida
  for (const r of (c.reparos || [])) {
    if (r.status === 'CONCLUIDO' || !r.dataInicio || !r.dataLimite) continue;
    const atraso = diasEntre(diaGravado(r.dataLimite), hoje);
    if (atraso > 0) itens.push({ grave: true, texto: `🛠️ ${r.descricao || 'Reparo'}${r.prestadorNome ? ` (${r.prestadorNome})` : ''}: previsão de término venceu há ${atraso} dia(s)` });
  }
  // V47: ação de despejo em andamento
  const dsp = c.despejo || {};
  if (dsp.ativo && dsp.fase && !['cumprido', 'acordo'].includes(dsp.fase)) {
    const agendado = diaGravado(dsp.dataCumprimento);
    if (agendado) {
      const d = diasEntre(hoje, agendado);
      if (d === 0 || d === 1) itens.push({ grave: false, hoje: true, texto: `⚖️ Despejo agendado para ${d === 0 ? 'hoje' : 'amanhã'} — preparar vistoriador e chaveiro` });
    }
    const prazo = diaGravado(dsp.prazoDesocupacao);
    if (prazo && ['liminar', 'sentenca'].includes(dsp.fase)) {
      const d = diasEntre(hoje, prazo);
      if (d >= 0 && d <= 2) itens.push({ grave: false, hoje: true, texto: `⚖️ Prazo de desocupação voluntária vence ${d === 0 ? 'hoje' : `em ${d} dia(s)`}` });
      else if (d < 0) itens.push({ grave: true, texto: `⚖️ Prazo de desocupação voluntária venceu há ${-d} dia(s) — pedir o mandado de despejo` });
    }
    const andamentos = dsp.andamentos || [];
    // V53: movimentações que chegaram do DataJud desde ontem
    const novos = andamentos.filter(a => a.origem === 'datajud' && a.registradoEm && Date.now() - new Date(a.registradoEm).getTime() < 26 * 3600 * 1000);
    novos.sort((a, b) => (b.importante ? 1 : 0) - (a.importante ? 1 : 0)).slice(0, 4).forEach(a =>
      itens.push({ grave: false, hoje: true, texto: `⚖️ ${a.importante ? 'Andamento importante' : 'Novo andamento'} (${dataBR(a.data)}): ${a.nota}` }));
    if (novos.length > 4) itens.push({ grave: false, hoje: true, texto: `⚖️ e mais ${novos.length - 4} andamento(s) novo(s) no processo` });
    const ultimo = andamentos.length ? andamentos[andamentos.length - 1].data : dsp.dataDistribuicao;
    if (ultimo) {
      // datas digitadas ficam à meia-noite UTC; as automáticas têm hora (dia no fuso de Brasília)
      const u = new Date(ultimo);
      const diaUlt = u.getUTCHours() === 0 && u.getUTCMinutes() === 0 ? diaGravado(u) : diaBR(u);
      const parado = diasEntre(diaUlt, hoje);
      if (parado > 30) itens.push({ grave: false, texto: `⚖️ Processo sem andamento há ${parado} dias — cobrar o advogado` });
    }
  }
  if (posse === 'vistoriador' && diasDesdeMov > PRAZOS_CHAVES.vistoriador) itens.push({ grave: true, texto: `Vistoriador (${ultima.pessoa || ''}) com as chaves há ${diasDesdeMov} dias` });
  if (posse === 'prestador' && diasDesdeMov > PRAZOS_CHAVES.prestador) itens.push({ grave: true, texto: `Prestador (${ultima.pessoa || ''}) com as chaves há ${diasDesdeMov} dias` });
  if (posse === 'locatario' && ultima && ultima.tipo === 'retirada-locatario' && diasDesdeMov > PRAZOS_CHAVES.locatario) itens.push({ grave: true, texto: `Locatário com as chaves para reparos há ${diasDesdeMov} dias` });
  if (posse === 'imobiliaria' && ultima && ultima.tipo === 'devolucao-vistoriador' && ultima.resultado === 'com-reparos' && c.tipoDesocupacao !== 'despejo' && !fase) {
    if (!c.laudoEnviadoEm) itens.push({ grave: false, texto: 'Vistoria com reparos: enviar o laudo ao locatário' });
    else if (diasEntre(diaGravado(c.laudoEnviadoEm), hoje) > PRAZO_LAUDO_DIAS) itens.push({ grave: true, texto: 'Laudo enviado há mais de 2 dias e o locatário não retirou as chaves' });
  }
  const entrega = diaGravado(c.entregaChaves);
  if (!recebidas && entrega && entrega < hoje) itens.push({ grave: true, texto: `Entrega das chaves atrasada (prevista ${dataBR(`${entrega}T12:00:00Z`)})` });
  if (!recebidas && entrega === hoje) itens.push({ grave: false, hoje: true, texto: 'Entrega das chaves prevista para hoje' });
  const vistoria = diaGravado(c.agendamentoVistoria);
  const amanha = diaGravado(somarDias(`${hoje}T00:00:00Z`, 1));
  const semChaves = !recebidas && posse === 'locatario';
  if (vistoria === hoje && !vistoriaFeita) {
    itens.push({ grave: false, hoje: true, texto: `Vistoria hoje${c.horaVistoria ? ` às ${c.horaVistoria}` : ''}${semChaves ? ' — o locatário ainda não trouxe as chaves' : (recebidas ? ' — chaves já na imobiliária' : '')}` });
  }
  // V44: véspera da vistoria sem as chaves — lembrar o locatário
  if (vistoria === amanha && !vistoriaFeita && semChaves) {
    itens.push({ grave: false, hoje: true, texto: `Vistoria amanhã${c.horaVistoria ? ` às ${c.horaVistoria}` : ''} e o locatário ainda não trouxe as chaves — lembrar o locatário` });
  }
  const comunicacao = diaGravado(c.comunicacaoInquilino);
  if (!recebidas && comunicacao && diasEntre(comunicacao, hoje) > 30) itens.push({ grave: false, texto: 'Aviso prévio de 30 dias vencido sem as chaves' });
  if (!recebidas && comunicacao && !c.agendamentoVistoria && diasEntre(comunicacao, hoje) >= 7) itens.push({ grave: false, texto: 'Comunicado há 7+ dias sem vistoria agendada' });
  if (fase === 'orcamentos' && (c.orcamentos || []).length < 2) itens.push({ grave: false, texto: `Orçamentos incompletos (${(c.orcamentos || []).length} de 2)` });
  const enc = c.encaminhamento || {};
  // V49: montando os orçamentos há mais de 5 dias (ainda não enviados, ou negados e não reenviados)
  const montando = fase === 'orcamentos' && !(enc.enviadoEm && enc.situacao === 'aguardando');
  const desde = c.orcamentosDesde || c.dataDevolucaoChaves;
  if (montando && desde && diasEntre(diaBR(desde), hoje) > PRAZO_MONTAR_ORCAMENTOS) {
    itens.push({ grave: true, texto: `Orçamentos para ${enc.empresa || 'a garantidora/seguradora'} em montagem há ${diasEntre(diaBR(desde), hoje)} dias (prazo ${PRAZO_MONTAR_ORCAMENTOS})${enc.situacao === 'negado' ? ' — foi negado, rever e reenviar' : ''}` });
  }
  if (fase === 'orcamentos' && enc.situacao === 'aguardando' && enc.enviadoEm && diasEntre(diaBR(enc.enviadoEm), hoje) >= 7) itens.push({ grave: false, texto: `${enc.empresa || 'Seguradora/garantidora'} sem resposta há ${diasEntre(diaBR(enc.enviadoEm), hoje)} dias` });
  // V57: comunicação com o proprietário
  const avisoProp = situacaoAvisoProprietario(c, hoje);
  if (avisoProp) itens.push({ grave: false, texto: avisoProp });
  // V58: comunicado enviado e o proprietário não respondeu em 2 dias úteis (remarketing)
  const mc = c.marcosProprietario && c.marcosProprietario.comunicado;
  if (mc && mc.status === 'enviado' && mc.enviadoEm && diasUteisEntre(diaBR(mc.enviadoEm), hoje) > PRAZO_RESPOSTA_PROPRIETARIO) {
    itens.push({ grave: false, texto: `Proprietário sem resposta ao comunicado há ${diasUteisEntre(diaBR(mc.enviadoEm), hoje)} dias úteis` });
  }
  return itens;
}

// V57: o proprietário deve saber do comunicado em até 2 dias e não ficar mais de 15 dias sem notícia
const PRAZO_AVISO_PROPRIETARIO = 2;
const PRAZO_SILENCIO_PROPRIETARIO = 15;
const PRAZO_RESPOSTA_PROPRIETARIO = 2; // V58: dias úteis para responder ao comunicado
// Dias úteis (seg a sex) depois de diaA até diaB, inclusive
function diasUteisEntre(diaA, diaB) {
  let n = 0;
  const d = new Date(`${diaA}T12:00:00Z`);
  const fim = Date.parse(`${diaB}T12:00:00Z`);
  for (d.setUTCDate(d.getUTCDate() + 1); d.getTime() <= fim; d.setUTCDate(d.getUTCDate() + 1)) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}
function situacaoAvisoProprietario(c, hoje) {
  if (c.finalizado === 'sim' || !c.comunicacaoInquilino || c.tipoDesocupacao === 'despejo') return '';
  const contatos = c.contatosProprietario || [];
  const desdeComunicado = diasEntre(diaGravado(c.comunicacaoInquilino), hoje);
  if (!contatos.length) return desdeComunicado >= PRAZO_AVISO_PROPRIETARIO ? `Proprietário ainda não avisado do comunicado (há ${desdeComunicado} dias)` : '';
  const ultimo = contatos.reduce((a, b) => (new Date(b.data) > new Date(a.data) ? b : a));
  const dias = diasEntre(diaBR(ultimo.data), hoje);
  return dias > PRAZO_SILENCIO_PROPRIETARIO ? `Proprietário sem notícia há ${dias} dias` : '';
}

async function enviarResumoDiario({ forcar = false } = {}) {
  const hoje = diaBR(new Date());
  // V53: busca os andamentos do dia no DataJud antes de montar o resumo (uma vez por dia, mesmo com o
  // resumo desligado; falha no DataJud não impede o e-mail)
  await sincronizarDespejosDoDia().catch(e => console.error('❌ DataJud:', e.message));
  const cfg = await lerConfigAlertas();
  if (!cfg.resumo && !forcar) return { enviado: false, motivo: 'resumo diário desligado' };
  if (!emailConfigurado()) return { enviado: false, motivo: 'envio de e-mail não configurado (autorização do Google ou SMTP)' };
  if (!forcar) {
    const ultimo = await Config.findOne({ chave: 'alertasUltimoResumo' });
    if (ultimo && ultimo.valor === hoje) return { enviado: false, motivo: 'resumo de hoje já enviado' };
  }
  await salvarConfig('alertasUltimoResumo', hoje);

  const contratos = await Contract.find();
  const usuarios = await Usuario.find({ ativo: true });
  const porUsuario = new Map();
  for (const c of contratos) {
    const itens = pendenciasDoContrato(c, hoje);
    if (!itens.length) continue;
    const resp = responsavelDoContrato(c, usuarios);
    if (!resp) continue;
    if (!porUsuario.has(resp.email)) porUsuario.set(resp.email, { usuario: resp, lista: [] });
    porUsuario.get(resp.email).lista.push({ c, itens });
  }
  // V46: tarefas com prazo hoje ou vencido vão para quem recebeu a tarefa
  for (const c of contratos) {
    for (const t of (c.tarefas || [])) {
      if (t.concluida || !t.prazo) continue;
      const dia = diaGravado(t.prazo);
      if (dia > hoje) continue;
      const u = usuarioPorNome(t.para, usuarios);
      if (!u) continue;
      if (!porUsuario.has(u.email)) porUsuario.set(u.email, { usuario: u, lista: [] });
      const lista = porUsuario.get(u.email).lista;
      let entrada = lista.find(x => String(x.c._id) === String(c._id));
      if (!entrada) { entrada = { c, itens: [] }; lista.push(entrada); }
      const atraso = diasEntre(dia, hoje);
      entrada.itens.push({ grave: atraso > 0, hoje: atraso === 0, texto: `📝 Tarefa: ${t.descricao}${atraso > 0 ? ` (venceu há ${atraso} dia(s))` : ' (vence hoje)'}` });
    }
  }

  const resultado = { enviado: true, dia: hoje, responsaveis: 0, administrativo: 0 };
  for (const { usuario, lista } of porUsuario.values()) {
    lista.sort((a, b) => b.itens.some(i => i.grave) - a.itens.some(i => i.grave));
    const total = lista.reduce((s, x) => s + x.itens.length, 0);
    const dados = {
      titulo: `Bom dia, ${usuario.nome.split(/\s+/)[0]}! ${total} ponto(s) de atenção hoje`,
      intro: `Estes são os contratos sob sua responsabilidade que pedem ação hoje (${dataBR(new Date())}).`,
      linhas: lista.map(({ c, itens }) => `${linhaContrato(c)}<br>${itens.map(i => `<span style="color:${i.grave ? '#c0392b' : (i.hoje ? '#2c5aa0' : '#b35a12')};font-size:13px;">${i.grave ? '⚠️' : (i.hoje ? '📅' : '•')} ${escaparHtml(i.texto)}</span>`).join('<br>')}`)
    };
    if (await enviarEmail({ para: [usuario.email], assunto: `Desocupações: ${total} ponto(s) de atenção hoje (${dataBR(new Date()).slice(0, 5)})`, html: htmlEmail(dados), texto: textoEmail(dados) })) resultado.responsaveis++;
  }

  // Administrativo: rescisões em aberto com o prazo de 2 dias
  const para = emailsAdministrativo(cfg);
  if (para.length) {
    const abertas = contratos.filter(c => c.get('rescisao.encaminhadoEm') && !c.get('rescisao.concluidaEm'))
      .map(c => {
        const desde = c.get('rescisao.encaminhadoEm');
        const prazo = somarDias(desde, PRAZO_RESCISAO_DIAS);
        const restam = diasEntre(hoje, diaBR(prazo));
        const p = progressoRescisao(c);
        return { c, prazo, restam, feitas: p.feitas, total: p.total };
      })
      .sort((a, b) => a.restam - b.restam);
    if (abertas.length) {
      const atrasadas = abertas.filter(a => a.restam < 0).length;
      const situacao = (a) => a.restam < 0 ? `<span style="color:#c0392b;font-weight:bold;">⚠️ prazo vencido há ${-a.restam} dia(s)</span>`
        : (a.restam === 0 ? '<span style="color:#b35a12;font-weight:bold;">vence hoje</span>' : `<span style="color:#2c5aa0;">vence em ${a.restam} dia(s)</span>`);
      const dados = {
        titulo: `Rescisões em aberto: ${abertas.length}${atrasadas ? ` (${atrasadas} com prazo vencido)` : ''}`,
        intro: `Prazo para emitir o termo de rescisão: ${PRAZO_RESCISAO_DIAS} dias a partir do encaminhamento.`,
        linhas: abertas.map(a => `${linhaContrato(a.c)}<br><span style="font-size:13px;">Prazo ${dataBR(a.prazo)} · ${situacao(a)} · checklist ${a.feitas}/${a.total}</span>`)
      };
      if (await enviarEmail({ para, assunto: `Rescisões: ${abertas.length} em aberto${atrasadas ? `, ${atrasadas} atrasada(s)` : ''} (${dataBR(new Date()).slice(0, 5)})`, html: htmlEmail(dados), texto: textoEmail(dados) })) resultado.administrativo = para.length;
    }
  }

  // V55: financeiro — pagamentos vencidos, de hoje e de amanhã (mão de obra e materiais)
  const paraFin = (cfg.emailsFinanceiro || []).filter(emailValido);
  resultado.financeiro = 0;
  if (cfg.pagamentos !== false && paraFin.length) {
    const agenda = agendaPagamentos(contratos, hoje).filter(i => i.atraso >= -1);
    if (agenda.length) {
      const moeda = v => `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const vencidos = agenda.filter(i => i.atraso > 0);
      const total = agenda.reduce((s, i) => s + i.valor, 0);
      const quando = i => i.atraso > 0 ? `<span style="color:#c0392b;font-weight:bold;">⚠️ venceu há ${i.atraso} dia(s)</span>` : (i.atraso === 0 ? '<span style="color:#b35a12;font-weight:bold;">vence hoje</span>' : '<span style="color:#2c5aa0;">vence amanhã</span>');
      const dados = {
        titulo: `Pagamentos: ${agenda.length} para pagar (${moeda(total)})${vencidos.length ? ` · ${vencidos.length} vencido(s)` : ''}`,
        intro: 'Mão de obra dos prestadores e materiais com vencimento até amanhã. Ao pagar, lance o pagamento no painel com o comprovante.',
        linhas: agenda.map(i => `${linhaContrato(i.c)}<br><span style="font-size:13px;">${i.tipo === 'Material' ? '🧱' : '👷'} <b>${escaparHtml(i.favorecido)}</b> · ${escaparHtml(i.descricao)} · <b>${moeda(i.valor)}</b> · ${dataBR(`${i.dia}T12:00:00Z`)} · ${quando(i)}</span>`)
      };
      if (await enviarEmail({ para: paraFin, assunto: `Pagamentos: ${agenda.length} até amanhã${vencidos.length ? `, ${vencidos.length} vencido(s)` : ''} (${dataBR(new Date()).slice(0, 5)})`, html: htmlEmail(dados), texto: textoEmail(dados) })) resultado.financeiro = paraFin.length;
    }
  }
  return resultado;
}

function chaveAlertasValida(chave) {
  const esperada = String(process.env.ALERTAS_CHAVE || '');
  if (esperada.length < 16 || typeof chave !== 'string') return false;
  const a = Buffer.from(chave), b = Buffer.from(esperada);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// CONECTAR MONGODB
mongoose.connect(process.env.MONGODB_URI)
  .then(() => { console.log('✅ MongoDB conectado'); return criarAdminInicial(); })
  .catch(err => console.error('❌ Erro:', err));

// ROTAS

// Servir HTML na raiz
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Health
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: 'V34-Login' });
});

// RESUMO DIÁRIO (público, protegido pela ALERTAS_CHAVE) — chamado todo dia por um agendador externo
// (ex.: cron-job.org às 7h). No plano gratuito do Render o servidor dorme; a chamada também o acorda.
app.get('/api/alertas/resumo-diario', async (req, res) => {
  if (!chaveAlertasValida(req.query.chave)) return res.status(403).json({ sucesso: false, erro: 'Chave inválida' });
  try {
    res.json({ sucesso: true, ...(await enviarResumoDiario()) });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// LOGIN (público)
app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const senha = String(req.body.senha || '');
    const chave = chaveTentativa(req, email);

    if (bloqueadoPorTentativas(chave)) {
      return res.status(429).json({ sucesso: false, erro: 'Muitas tentativas. Aguarde 15 minutos e tente de novo.' });
    }

    const u = email ? await Usuario.findOne({ email }) : null;
    // Compara mesmo quando o e-mail não existe, para o tempo de resposta não revelar quem é usuário
    const senhaOk = await bcrypt.compare(senha, u ? u.senhaHash : HASH_FICTICIO) && !!u && u.ativo;
    if (!senhaOk) {
      registrarErroLogin(chave);
      return res.status(401).json({ sucesso: false, erro: 'E-mail ou senha incorretos' });
    }

    tentativasLogin.delete(chave);
    u.ultimoAcesso = new Date();
    await u.save();
    res.json({ sucesso: true, token: gerarToken(u), usuario: usuarioPublico(u) });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== A PARTIR DAQUI, TODA ROTA /api EXIGE LOGIN =====
app.use('/api', exigirLogin);

// Quem está logado
app.get('/api/auth/me', (req, res) => {
  res.json({ sucesso: true, usuario: usuarioPublico(req.usuario) });
});

// Trocar a própria senha
app.post('/api/auth/alterar-senha', async (req, res) => {
  try {
    const { senhaAtual, novaSenha } = req.body;
    const u = req.usuario;
    if (!(await bcrypt.compare(String(senhaAtual || ''), u.senhaHash))) {
      return res.status(400).json({ sucesso: false, erro: 'Senha atual incorreta' });
    }
    if (!senhaValida(novaSenha)) {
      return res.status(400).json({ sucesso: false, erro: `A nova senha precisa ter pelo menos ${SENHA_MINIMA} caracteres` });
    }
    if (await bcrypt.compare(novaSenha, u.senhaHash)) {
      return res.status(400).json({ sucesso: false, erro: 'A nova senha precisa ser diferente da atual' });
    }
    u.senhaHash = await bcrypt.hash(novaSenha, 10);
    u.trocarSenha = false;
    u.senhaAlteradaEm = agoraEmSegundos(); // derruba as outras sessões abertas
    await u.save();
    res.json({ sucesso: true, token: gerarToken(u), usuario: usuarioPublico(u) });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Nomes dos usuários ativos (para escolher o responsável no contrato) — qualquer usuário logado
app.get('/api/usuarios/nomes', async (req, res) => {
  try {
    const nomes = (await Usuario.find({ ativo: true })).map(u => u.nome).sort((a, b) => a.localeCompare(b));
    res.json({ sucesso: true, nomes });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// USUÁRIOS (somente administradores)
app.get('/api/usuarios', exigirAdmin, async (req, res) => {
  try {
    const lista = (await Usuario.find({})).map(usuarioPublico).sort((a, b) => a.nome.localeCompare(b.nome));
    res.json({ sucesso: true, usuarios: lista });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.post('/api/usuarios', exigirAdmin, async (req, res) => {
  try {
    const nome = String(req.body.nome || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const senha = req.body.senha;
    const papel = req.body.papel === 'admin' ? 'admin' : 'usuario';

    if (!nome) return res.status(400).json({ sucesso: false, erro: 'Informe o nome' });
    if (!emailValido(email)) return res.status(400).json({ sucesso: false, erro: 'E-mail inválido' });
    if (!senhaValida(senha)) return res.status(400).json({ sucesso: false, erro: `A senha precisa ter pelo menos ${SENHA_MINIMA} caracteres` });
    if (await Usuario.findOne({ email })) return res.status(409).json({ sucesso: false, erro: 'Já existe um usuário com este e-mail' });

    const u = new Usuario({ nome, email, papel, senhaHash: await bcrypt.hash(senha, 10), trocarSenha: true });
    await u.save();
    res.status(201).json({ sucesso: true, usuario: usuarioPublico(u) });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Editar nome/papel, ativar/desativar ou redefinir a senha de um usuário
app.put('/api/usuarios/:id', exigirAdmin, async (req, res) => {
  try {
    const u = await Usuario.findById(req.params.id);
    if (!u) return res.status(404).json({ sucesso: false, erro: 'Usuário não encontrado' });
    const eleMesmo = String(u._id) === String(req.usuario._id);

    const novoPapel = req.body.papel === undefined ? u.papel : (req.body.papel === 'admin' ? 'admin' : 'usuario');
    const novoAtivo = typeof req.body.ativo === 'boolean' ? req.body.ativo : u.ativo;

    // Nunca deixar o sistema sem administrador ativo, nem o admin se bloquear sozinho
    if (eleMesmo && (!novoAtivo || novoPapel !== 'admin')) {
      return res.status(400).json({ sucesso: false, erro: 'Você não pode desativar nem remover o acesso de administrador da sua própria conta' });
    }
    if (u.papel === 'admin' && u.ativo && (novoPapel !== 'admin' || !novoAtivo) && (await contarAdminsAtivos()) <= 1) {
      return res.status(400).json({ sucesso: false, erro: 'É preciso manter pelo menos um administrador ativo' });
    }

    if (req.body.nome !== undefined) {
      const nome = String(req.body.nome).trim();
      if (!nome) return res.status(400).json({ sucesso: false, erro: 'Informe o nome' });
      u.nome = nome;
    }
    u.papel = novoPapel;
    if (u.ativo && !novoAtivo) u.senhaAlteradaEm = agoraEmSegundos(); // derruba as sessões de quem foi desativado
    u.ativo = novoAtivo;

    if (req.body.novaSenha !== undefined) {
      if (!senhaValida(req.body.novaSenha)) {
        return res.status(400).json({ sucesso: false, erro: `A senha precisa ter pelo menos ${SENHA_MINIMA} caracteres` });
      }
      u.senhaHash = await bcrypt.hash(req.body.novaSenha, 10);
      u.trocarSenha = !eleMesmo;
      u.senhaAlteradaEm = agoraEmSegundos();
    }

    await u.save();
    res.json({ sucesso: true, usuario: usuarioPublico(u) });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== ALERTAS POR E-MAIL: configuração (somente administradores) =====
app.get('/api/alertas/config', exigirAdmin, async (req, res) => {
  try {
    const ultimo = await Config.findOne({ chave: 'alertasUltimoResumo' });
    res.json({
      sucesso: true,
      config: await lerConfigAlertas(),
      smtpConfigurado: emailConfigurado(),
      via: viaEnvio(),
      remetente: enderecoRemetente() || (viaEnvio() === 'gmail' ? 'a conta Google autorizada (a mesma do Drive)' : ''),
      agendadorConfigurado: String(process.env.ALERTAS_CHAVE || '').length >= 16,
      urlResumo: `${PAINEL_URL}/api/alertas/resumo-diario?chave=…`,
      ultimoResumo: ultimo ? ultimo.valor : null,
      ultimoErro: ultimoErroEmail,
      prazoRescisaoDias: PRAZO_RESCISAO_DIAS
    });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.put('/api/alertas/config', exigirAdmin, async (req, res) => {
  try {
    const atual = await lerConfigAlertas();
    const b = req.body || {};
    const novo = { ...atual };
    if (b.emailsAdministrativo !== undefined) {
      const lista = (Array.isArray(b.emailsAdministrativo) ? b.emailsAdministrativo : String(b.emailsAdministrativo).split(/[,;\s]+/))
        .map(e => String(e).trim().toLowerCase()).filter(Boolean);
      const invalidos = lista.filter(e => !emailValido(e));
      if (invalidos.length) return res.status(400).json({ sucesso: false, erro: `E-mail inválido: ${invalidos.join(', ')}` });
      novo.emailsAdministrativo = [...new Set(lista)].slice(0, 10);
    }
    // V55: e-mails do financeiro (agenda de pagamentos)
    if (b.emailsFinanceiro !== undefined) {
      const lista = (Array.isArray(b.emailsFinanceiro) ? b.emailsFinanceiro : String(b.emailsFinanceiro).split(/[,;\s]+/))
        .map(e => String(e).trim().toLowerCase()).filter(Boolean);
      const invalidos = lista.filter(e => !emailValido(e));
      if (invalidos.length) return res.status(400).json({ sucesso: false, erro: `E-mail inválido: ${invalidos.join(', ')}` });
      novo.emailsFinanceiro = [...new Set(lista)].slice(0, 10);
    }
    ['rescisao', 'chaves', 'responsavel', 'resumo', 'tarefas', 'pagamentos'].forEach(k => { if (typeof b[k] === 'boolean') novo[k] = b[k]; });
    await salvarConfig('alertas', JSON.stringify(novo));
    res.json({ sucesso: true, config: novo });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// E-mail de teste para quem está logado
app.post('/api/alertas/teste', exigirAdmin, async (req, res) => {
  try {
    if (!emailConfigurado()) return res.status(400).json({ sucesso: false, erro: 'Envio de e-mail não configurado: autorize o Google (Gmail) ou configure SMTP no Render' });
    const dados = { titulo: 'Teste de alertas por e-mail', intro: `Se você recebeu este e-mail, os alertas do painel estão funcionando. Enviado por ${escaparHtml(req.usuario.nome)}.` };
    const ok = await enviarEmail({ para: [req.usuario.email], assunto: 'Teste: alertas do Painel Integrativa Desocupação', html: htmlEmail(dados), texto: textoEmail(dados) });
    if (!ok) return res.status(502).json({ sucesso: false, erro: ultimoErroEmail ? ultimoErroEmail.erro : 'Falha no envio' });
    res.json({ sucesso: true, para: req.usuario.email });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Enviar o resumo diário agora (mesmo que já tenha sido enviado hoje)
app.post('/api/alertas/resumo', exigirAdmin, async (req, res) => {
  try {
    res.json({ sucesso: true, ...(await enviarResumoDiario({ forcar: true })) });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// GET contratos
app.get('/api/contracts', async (req, res) => {
  try {
    const contratos = await Contract.find();
    res.json({ sucesso: true, contratos });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// GET um contrato
app.get('/api/contracts/:id', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// CREATE contrato
app.post('/api/contracts', async (req, res) => {
  try {
    const novoContrato = new Contract({
      contrato: req.body.contrato,
      locatario: req.body.locatario,
      endereco: req.body.endereco,
      tipoDesocupacao: req.body.tipoDesocupacao || 'comum',
      comunicacaoInquilino: req.body.comunicacaoInquilino,
      agendamentoVistoria: req.body.agendamentoVistoria,
      horaVistoria: horaValida(req.body.horaVistoria) ? req.body.horaVistoria : undefined,
      entregaChaves: req.body.entregaChaves,
      dataRetiradaChaves: req.body.dataRetiradaChaves,
      dataDevolucaoChaves: req.body.dataDevolucaoChaves,
      statusChaves: req.body.statusChaves || 'pendente',
      finalizado: req.body.finalizado || 'nao',
      dataFinalizacao: req.body.finalizado === 'sim' ? new Date() : undefined,
      rescisao: req.body.finalizado === 'sim' ? { encaminhadoEm: new Date() } : undefined,
      // V38: o responsável é quem está cadastrando, se não vier outro escolhido
      responsavel: (req.body.responsavel && String(req.body.responsavel).trim()) || req.usuario.nome,
      prioridade: req.body.prioridade || 'media',
      statusImovel: req.body.statusImovel || 'em-desocupacao',
      dataDisponivelAluguel: req.body.dataDisponivelAluguel,
      // V37: garantia vinda da importação da planilha da Superlógica
      garantiaTipo: req.body.garantiaTipo || null,
      garantiaEmpresa: req.body.garantiaEmpresa ? String(req.body.garantiaEmpresa).trim() : undefined,
      // V57: proprietário vindo da importação da planilha
      proprietario: dadosProprietario(req.body.proprietario),
      reparos: req.body.reparos || [],
      telefoneLocatario: textoLimpo(req.body.telefoneLocatario, 25) || undefined, // V55
      emailLocatario: emailValido(String(req.body.emailLocatario || '')) ? String(req.body.emailLocatario).trim().toLowerCase() : undefined
    });
    await novoContrato.save();
    res.status(201).json({ sucesso: true, contrato: novoContrato });
    // V43: avisos por e-mail (depois de responder, sem atrasar quem cadastrou)
    if (novoContrato.finalizado === 'sim') avisarRescisao(novoContrato, 'finalizado');
    if (normalizarNome(novoContrato.responsavel) !== normalizarNome(req.usuario.nome)) avisarNovoResponsavel(novoContrato, req.usuario);
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// UPDATE contrato (COM TIPO!)
app.put('/api/contracts/:id', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });

    contrato.locatario = req.body.locatario || contrato.locatario;
    contrato.endereco = req.body.endereco || contrato.endereco;
    // V55: contato do locatário ('' limpa)
    if (req.body.telefoneLocatario !== undefined) contrato.telefoneLocatario = textoLimpo(req.body.telefoneLocatario, 25) || undefined;
    if (req.body.emailLocatario !== undefined) {
      const em = String(req.body.emailLocatario || '').trim().toLowerCase();
      if (em && !emailValido(em)) return res.status(400).json({ sucesso: false, erro: 'E-mail do locatário inválido' });
      contrato.emailLocatario = em || undefined;
    }
    contrato.tipoDesocupacao = req.body.tipoDesocupacao || contrato.tipoDesocupacao;
    const semComunicacaoAntes = !contrato.comunicacaoInquilino;
    contrato.comunicacaoInquilino = req.body.comunicacaoInquilino || contrato.comunicacaoInquilino;
    contrato.agendamentoVistoria = req.body.agendamentoVistoria || contrato.agendamentoVistoria;
    if (req.body.horaVistoria !== undefined) contrato.horaVistoria = horaValida(req.body.horaVistoria) ? req.body.horaVistoria : undefined;
    contrato.entregaChaves = req.body.entregaChaves || contrato.entregaChaves;
    if (req.body.termoComunicacaoAssinado !== undefined) contrato.termoComunicacaoAssinado = !!req.body.termoComunicacaoAssinado; // V50
    contrato.dataRetiradaChaves = req.body.dataRetiradaChaves || contrato.dataRetiradaChaves;
    contrato.dataDevolucaoChaves = req.body.dataDevolucaoChaves || contrato.dataDevolucaoChaves;
    contrato.statusChaves = req.body.statusChaves || contrato.statusChaves;
    // Data de finalização: grava quando passa para "sim" e limpa se voltar para "nao"
    const estavaFinalizado = contrato.finalizado === 'sim';
    const responsavelAntes = contrato.responsavel;
    let encaminhouRescisao = false;
    contrato.finalizado = req.body.finalizado || contrato.finalizado;
    if (contrato.finalizado === 'sim' && !estavaFinalizado) {
      contrato.dataFinalizacao = new Date();
      // Encaminha ao administrativo para a rescisão (mantém a data se já tinha sido encaminhado)
      if (!contrato.get('rescisao.encaminhadoEm')) {
        contrato.set('rescisao.encaminhadoEm', new Date());
        encaminhouRescisao = true;
      }
    } else if (contrato.finalizado !== 'sim') {
      contrato.dataFinalizacao = undefined;
    }
    contrato.responsavel = req.body.responsavel || contrato.responsavel;
    // V38: quem registra a comunicação ao inquilino passa a ser o responsável (se não escolheu outro)
    const responsavelEscolhido = req.body.responsavel && req.body.responsavel !== req.body.responsavelAnterior;
    if (semComunicacaoAntes && contrato.comunicacaoInquilino && !responsavelEscolhido) {
      contrato.responsavel = req.usuario.nome;
    }
    contrato.prioridade = req.body.prioridade || contrato.prioridade;
    contrato.statusImovel = req.body.statusImovel || contrato.statusImovel;
    contrato.dataDisponivelAluguel = req.body.dataDisponivelAluguel || contrato.dataDisponivelAluguel;
    // V36: garantia e fase dos reparos ('' limpa o campo)
    if (req.body.garantiaTipo !== undefined) contrato.garantiaTipo = req.body.garantiaTipo || null;
    if (req.body.garantiaEmpresa !== undefined) contrato.garantiaEmpresa = String(req.body.garantiaEmpresa || '').trim();
    // V57: importação completa só os dados do proprietário que estiverem vazios
    if (req.body.proprietarioImportado) {
      const novo = dadosProprietario(req.body.proprietarioImportado) || {};
      for (const k of ['nome', 'whatsapp', 'email']) if (novo[k] && !contrato.get(`proprietario.${k}`)) contrato.set(`proprietario.${k}`, novo[k]);
    }
    // V48: de quem o custo do reparo será cobrado
    if (req.body.custoReparo !== undefined) contrato.custoReparo = ['locatario', 'proprietario', 'imobiliaria'].includes(req.body.custoReparo) ? req.body.custoReparo : null;
    if (req.body.faseReparo !== undefined) {
      if (req.body.faseReparo === 'orcamentos' && contrato.faseReparo !== 'orcamentos') contrato.orcamentosDesde = new Date(); // V49
      contrato.faseReparo = req.body.faseReparo || null;
    } else if (req.body.statusImovel === 'em-reparo') entrarEmOrcamentos(contrato);
    if (req.body.laudoEnviadoEm !== undefined) contrato.laudoEnviadoEm = req.body.laudoEnviadoEm || undefined; // V41
    contrato.dataAtualizacao = new Date();

    await contrato.save();
    res.json({ sucesso: true, contrato });
    // V43: avisos por e-mail
    if (encaminhouRescisao) avisarRescisao(contrato, 'finalizado');
    if (normalizarNome(contrato.responsavel) !== normalizarNome(responsavelAntes)) avisarNovoResponsavel(contrato, req.usuario);
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== ORÇAMENTOS (V36) =====
function dadosOrcamento(body) {
  const d = {};
  ['prestador', 'telefone', 'descricao', 'arquivoUrl', 'arquivoNome'].forEach(k => {
    if (body[k] !== undefined) d[k] = String(body[k] || '').trim();
  });
  if (body.valor !== undefined) d.valor = Number(body.valor) > 0 ? Number(body.valor) : undefined;
  if (body.validade !== undefined) d.validade = body.validade || undefined;
  if (typeof body.escolhido === 'boolean') d.escolhido = body.escolhido;
  return d;
}

function entrarEmOrcamentos(contrato) {
  if (contrato.finalizado !== 'sim' && (!contrato.faseReparo || contrato.faseReparo === 'concluido')) {
    contrato.faseReparo = 'orcamentos'; // V48.1: reparo pela imobiliária sempre começa pelos orçamentos
    contrato.orcamentosDesde = new Date(); // V49
  }
}

app.post('/api/contracts/:id/orcamentos', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const d = dadosOrcamento(req.body);
    if (!d.prestador) return res.status(400).json({ sucesso: false, erro: 'Informe o prestador' });
    contrato.orcamentos.push(d);
    entrarEmOrcamentos(contrato);
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.put('/api/contracts/:id/orcamentos/:oid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const orc = contrato.orcamentos.id(req.params.oid);
    if (!orc) return res.status(404).json({ sucesso: false, erro: 'Orçamento não encontrado' });
    const d = dadosOrcamento(req.body);
    if (d.prestador === '') return res.status(400).json({ sucesso: false, erro: 'Informe o prestador' });
    // Só um orçamento pode ser o escolhido
    if (d.escolhido === true) contrato.orcamentos.forEach(o => { o.escolhido = false; });
    orc.set(d);
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.delete('/api/contracts/:id/orcamentos/:oid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const orc = contrato.orcamentos.id(req.params.oid);
    if (!orc) return res.status(404).json({ sucesso: false, erro: 'Orçamento não encontrado' });
    orc.deleteOne();
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Envia o arquivo do orçamento (PDF/imagem em base64) para a pasta do imóvel no Google Drive
app.post('/api/contracts/:id/orcamentos/:oid/arquivo', async (req, res) => {
  try {
    if (!driveConfigurado()) {
      return res.status(400).json({ sucesso: false, erro: 'Google Drive não configurado. Cole o link do arquivo no orçamento.' });
    }
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const orc = contrato.orcamentos.id(req.params.oid);
    if (!orc) return res.status(404).json({ sucesso: false, erro: 'Orçamento não encontrado' });

    const nome = String(req.body.nome || 'orcamento').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
    const tipo = String(req.body.tipo || 'application/octet-stream');
    const conteudo = Buffer.from(String(req.body.base64 || ''), 'base64');
    if (!conteudo.length) return res.status(400).json({ sucesso: false, erro: 'Arquivo vazio' });
    if (!TIPOS_ARQUIVO_PERMITIDOS.includes(tipo)) {
      return res.status(400).json({ sucesso: false, erro: 'Envie PDF, imagem (JPG/PNG) ou documento do Word' });
    }

    const pastaId = await garantirPastaDoContrato(contrato);
    const prefixo = (orc.prestador || 'orcamento').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const arquivo = await driveEnviarArquivo(`${prefixo} - ${nome}`, tipo, conteudo, pastaId);

    orc.arquivoDriveId = arquivo.id;
    orc.arquivoUrl = arquivo.webViewLink;
    orc.arquivoNome = nome;
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    console.error('❌ Google Drive:', erro.message);
    res.status(502).json({ sucesso: false, erro: `Não foi possível enviar ao Google Drive: ${erro.message}` });
  }
});

// Encaminhamento dos orçamentos (seguradora / garantidora / jurídico / proprietário)
app.put('/api/contracts/:id/encaminhamento', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body;
    if (b.destino !== undefined && b.destino && !['seguradora', 'garantidora', 'juridico', 'proprietario'].includes(b.destino)) return res.status(400).json({ sucesso: false, erro: 'Destino inválido' });
    if (b.situacao !== undefined && b.situacao && !['aguardando', 'aprovado', 'negado', 'pago'].includes(b.situacao)) return res.status(400).json({ sucesso: false, erro: 'Situação inválida' });
    if (b.emailDestino && !emailValido(String(b.emailDestino))) return res.status(400).json({ sucesso: false, erro: 'E-mail da garantidora inválido' });
    const situacaoAntes = contrato.get('encaminhamento.situacao');
    const enviadoAntes = contrato.get('encaminhamento.enviadoEm');
    if (b.destino !== undefined) contrato.set('encaminhamento.destino', b.destino || null);
    if (b.empresa !== undefined) contrato.set('encaminhamento.empresa', String(b.empresa || '').trim());
    if (b.enviadoEm !== undefined) contrato.set('encaminhamento.enviadoEm', b.enviadoEm || undefined);
    if (b.situacao !== undefined) contrato.set('encaminhamento.situacao', b.situacao || null);
    if (b.valorAprovado !== undefined) contrato.set('encaminhamento.valorAprovado', Number(b.valorAprovado) > 0 ? Number(b.valorAprovado) : undefined);
    if (b.observacoes !== undefined) contrato.set('encaminhamento.observacoes', String(b.observacoes || ''));
    // V49: dados do pacote e do envio
    ['numeroGarantia', 'motivoNegativa', 'envioPendencias'].forEach(k => { if (b[k] !== undefined) contrato.set(`encaminhamento.${k}`, String(b[k] || '').trim().slice(0, 500)); });
    if (b.emailDestino !== undefined) contrato.set('encaminhamento.emailDestino', String(b.emailDestino || '').trim().toLowerCase());
    if (b.enviadoEm && (!enviadoAntes || b.situacao === 'aguardando')) { // envio novo (ou reenvio depois de negado)
      contrato.set('encaminhamento.enviadoPor', req.usuario ? req.usuario.nome : '');
      contrato.set('encaminhamento.enviadoVia', 'manual');
      if (b.situacao === undefined) contrato.set('encaminhamento.situacao', 'aguardando');
    }
    const situacao = contrato.get('encaminhamento.situacao');
    if (situacao !== situacaoAntes && ['aprovado', 'negado', 'pago'].includes(situacao)) contrato.set('encaminhamento.respondidoEm', new Date());
    // Negado: volta para "Montar orçamentos" (novo ciclo, conta o prazo de novo)
    if (situacao === 'negado' && situacaoAntes !== 'negado' && contrato.faseReparo === 'orcamentos') contrato.orcamentosDesde = new Date();
    // Aprovado ou pago: o reparo pode começar
    if (['aprovado', 'pago'].includes(contrato.get('encaminhamento.situacao')) && contrato.faseReparo === 'orcamentos') {
      contrato.faseReparo = 'execucao';
    }
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Repassa os orçamentos ao administrativo: já abre a rescisão, mesmo antes de finalizar a desocupação
app.post('/api/contracts/:id/enviar-administrativo', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    if (!contrato.orcamentos.length) {
      return res.status(400).json({ sucesso: false, erro: 'Cadastre os orçamentos antes de enviar ao administrativo' });
    }
    if (!contrato.get('rescisao.encaminhadoEm')) contrato.set('rescisao.encaminhadoEm', new Date());
    contrato.set('rescisao.orcamentosEnviadosEm', new Date());
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
    avisarRescisao(contrato, 'orcamentos'); // V43
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== PACOTE PARA A GARANTIDORA / SEGURADORA (V49) =====
const TIPOS_ANEXO_PACOTE = { 'laudo-saida': 'Laudo de vistoria de saída', fotos: 'Fotos', 'laudo-entrada': 'Laudo de vistoria de entrada', outro: 'Documento' };

app.post('/api/contracts/:id/anexos', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    if (!TIPOS_ANEXO_PACOTE[b.tipo]) return res.status(400).json({ sucesso: false, erro: 'Tipo de documento inválido' });
    const url = String(b.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return res.status(400).json({ sucesso: false, erro: 'O link precisa começar com http:// ou https://' });
    contrato.anexosPacote.push({ tipo: b.tipo, url, nome: String(b.nome || TIPOS_ANEXO_PACOTE[b.tipo]).trim().slice(0, 150), usuario: req.usuario ? req.usuario.nome : '' });
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.post('/api/contracts/:id/anexos/arquivo', async (req, res) => {
  try {
    if (!driveConfigurado()) return res.status(400).json({ sucesso: false, erro: 'Google Drive não configurado. Cole o link do documento.' });
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    if (!TIPOS_ANEXO_PACOTE[b.tipo]) return res.status(400).json({ sucesso: false, erro: 'Tipo de documento inválido' });
    const mime = String(b.mime || 'application/octet-stream');
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(mime)) return res.status(400).json({ sucesso: false, erro: 'Envie PDF ou imagem (JPG/PNG)' });
    const conteudo = Buffer.from(String(b.base64 || ''), 'base64');
    if (!conteudo.length) return res.status(400).json({ sucesso: false, erro: 'Arquivo vazio' });
    const original = nomeArquivoSeguro(b.nome || 'documento', 120);
    const nome = `${TIPOS_ANEXO_PACOTE[b.tipo]} - ${original}`;
    const arquivo = await driveEnviarArquivo(nome, mime, conteudo, await garantirPastaDoContrato(contrato));
    contrato.anexosPacote.push({ tipo: b.tipo, nome: original, url: arquivo.webViewLink, driveId: arquivo.id, usuario: req.usuario ? req.usuario.nome : '' });
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato });
  } catch (erro) {
    console.error('❌ Google Drive (documento do pacote):', erro.message);
    res.status(502).json({ sucesso: false, erro: `Não foi possível enviar ao Google Drive: ${erro.message}` });
  }
});

app.delete('/api/contracts/:id/anexos/:aid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const a = contrato.anexosPacote.id(req.params.aid);
    if (!a) return res.status(404).json({ sucesso: false, erro: 'Documento não encontrado' });
    a.deleteOne(); // o arquivo no Drive é mantido
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Arquivos do Drive que pertencem ao contrato (para montar o pacote único no navegador)
function arquivosDoContrato(c) {
  const ids = new Set();
  (c.orcamentos || []).forEach(o => o.arquivoDriveId && ids.add(o.arquivoDriveId));
  (c.anexosPacote || []).forEach(a => a.driveId && ids.add(a.driveId));
  (c.reparos || []).forEach(r => (r.pagamentos || []).forEach(p => p.arquivoDriveId && ids.add(p.arquivoDriveId)));
  if (c.get && c.get('encaminhamento.pacoteDriveId')) ids.add(c.get('encaminhamento.pacoteDriveId'));
  return ids;
}
async function driveBaixarArquivo(id) {
  const resp = await fetch(`${GOOGLE_DRIVE_API}/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${await driveToken()}` }
  });
  if (!resp.ok) {
    const dados = await resp.json().catch(() => ({}));
    throw new Error(`falha ao baixar do Drive (${dados.error?.message || resp.status})`);
  }
  return { tipo: resp.headers.get('content-type') || 'application/octet-stream', conteudo: Buffer.from(await resp.arrayBuffer()) };
}

app.get('/api/contracts/:id/drive/:fileId', async (req, res) => {
  try {
    if (!driveConfigurado()) return res.status(400).json({ sucesso: false, erro: 'Google Drive não configurado' });
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    if (!arquivosDoContrato(contrato).has(req.params.fileId)) return res.status(404).json({ sucesso: false, erro: 'Arquivo não pertence a este contrato' });
    const { tipo, conteudo } = await driveBaixarArquivo(req.params.fileId);
    res.setHeader('Content-Type', tipo);
    res.setHeader('Cache-Control', 'no-store');
    res.send(conteudo);
  } catch (erro) {
    res.status(502).json({ sucesso: false, erro: erro.message });
  }
});

// O PDF do pacote (montado no navegador) vai para a pasta do imóvel no Drive
app.post('/api/contracts/:id/pacote/arquivo', async (req, res) => {
  try {
    if (!driveConfigurado()) return res.status(400).json({ sucesso: false, erro: 'Google Drive não configurado' });
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const conteudo = Buffer.from(String((req.body || {}).base64 || ''), 'base64');
    if (conteudo.length < 5 || conteudo.slice(0, 5).toString() !== '%PDF-') return res.status(400).json({ sucesso: false, erro: 'O pacote precisa ser um PDF' });
    const nome = `Pacote ${nomeArquivoSeguro(contrato.get('encaminhamento.empresa') || 'garantidora', 40)} - ${nomeArquivoSeguro(contrato.contrato, 30).replace(/\//g, '-')} - ${diaBR(new Date())}.pdf`;
    const arquivo = await driveEnviarArquivo(nome, 'application/pdf', conteudo, await garantirPastaDoContrato(contrato));
    contrato.set('encaminhamento.pacoteUrl', arquivo.webViewLink);
    contrato.set('encaminhamento.pacoteNome', nome);
    contrato.set('encaminhamento.pacoteDriveId', arquivo.id);
    contrato.set('encaminhamento.pacoteGeradoEm', new Date());
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    console.error('❌ Google Drive (pacote):', erro.message);
    res.status(502).json({ sucesso: false, erro: `Não foi possível salvar o pacote no Google Drive: ${erro.message}` });
  }
});

// E-mail com anexo (multipart/mixed), enviado pelo endpoint de upload da API do Gmail (até 35 MB)
const GMAIL_UPLOAD_API = process.env.GMAIL_UPLOAD_API || GMAIL_API.replace('/gmail/v1', '/upload/gmail/v1');
function montarMensagemComAnexos({ destinos, cc = [], assunto, html, texto, remetente, responderPara, anexos = [] }) {
  const nomeRemetente = process.env.EMAIL_NOME || 'Integrativa Desocupação';
  const misto = `mix_${crypto.randomBytes(10).toString('hex')}`;
  const alt = `alt_${crypto.randomBytes(10).toString('hex')}`;
  const linhas = [
    ...(remetente ? [`From: ${cabecalhoUtf8(nomeRemetente)} <${remetente}>`] : []),
    `To: ${destinos.join(', ')}`,
    ...(cc.length ? [`Cc: ${cc.join(', ')}`] : []),
    ...(responderPara ? [`Reply-To: ${responderPara}`] : []),
    `Subject: ${cabecalhoUtf8(assunto)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@integrativa-desocupacao>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${misto}"`,
    '',
    `--${misto}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    '',
    `--${alt}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Linhas(texto),
    `--${alt}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', base64Linhas(html),
    `--${alt}--`
  ];
  for (const a of anexos) {
    linhas.push(`--${misto}`,
      `Content-Type: ${a.tipo}; name="${cabecalhoUtf8(a.nome)}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${cabecalhoUtf8(a.nome)}"`,
      '',
      a.conteudo.toString('base64').replace(/.{1,76}/g, '$&\r\n'));
  }
  linhas.push(`--${misto}--`, '');
  return linhas.join('\r\n');
}

app.post('/api/contracts/:id/pacote/enviar', async (req, res) => {
  try {
    if (viaEnvio() !== 'gmail') return res.status(400).json({ sucesso: false, erro: 'Envio pela API do Gmail não configurado' });
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const para = String(b.para || '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
    if (!para.length || !para.every(emailValido)) return res.status(400).json({ sucesso: false, erro: 'Informe um e-mail válido da garantidora/seguradora' });
    const pacoteId = contrato.get('encaminhamento.pacoteDriveId');
    if (!pacoteId) return res.status(400).json({ sucesso: false, erro: 'Gere o pacote antes de enviar' });
    const assunto = String(b.assunto || '').trim().slice(0, 250);
    const corpo = String(b.corpo || '').trim().slice(0, 20000);
    if (!assunto || !corpo) return res.status(400).json({ sucesso: false, erro: 'Assunto e texto do e-mail são obrigatórios' });
    const pendencias = String(b.pendencias || '').trim().slice(0, 500);

    const pacote = await driveBaixarArquivo(pacoteId);
    const meuEmail = req.usuario && emailValido(String(req.usuario.email || '')) ? String(req.usuario.email).toLowerCase() : null;
    const cc = [...new Set([...(String(b.cc || '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(emailValido)), ...(meuEmail ? [meuEmail] : [])])].filter(e => !para.includes(e));
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222">${escaparHtml(corpo).replace(/\n/g, '<br>')}</div>`;
    const mime = montarMensagemComAnexos({
      destinos: para, cc, assunto, html, texto: corpo, remetente: enderecoRemetente(), responderPara: meuEmail || undefined,
      anexos: [{ nome: contrato.get('encaminhamento.pacoteNome') || 'Pacote.pdf', tipo: 'application/pdf', conteudo: pacote.conteudo }]
    });
    if (Buffer.byteLength(mime) > 34 * 1024 * 1024) return res.status(400).json({ sucesso: false, erro: 'O pacote passou de 35 MB, limite do Gmail. Reduza as fotos.' });
    const resp = await fetch(`${GMAIL_UPLOAD_API}/users/me/messages/send?uploadType=media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await driveToken()}`, 'Content-Type': 'message/rfc822' },
      body: mime
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(`Gmail recusou o envio (${(dados.error && (dados.error.message || dados.error.status)) || `HTTP ${resp.status}`})`);

    contrato.set('encaminhamento.enviadoEm', new Date());
    contrato.set('encaminhamento.situacao', 'aguardando');
    contrato.set('encaminhamento.enviadoPor', req.usuario ? req.usuario.nome : '');
    contrato.set('encaminhamento.enviadoVia', 'email');
    contrato.set('encaminhamento.emailDestino', para.join(', '));
    contrato.set('encaminhamento.envioPendencias', pendencias);
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    console.log(`✉️  pacote de ${contrato.contrato} enviado → ${para.join(', ')}`);
    res.json({ sucesso: true, contrato, para, cc });
  } catch (erro) {
    console.error('❌ envio do pacote:', erro.message);
    res.status(502).json({ sucesso: false, erro: erro.message });
  }
});

app.get('/api/drive/status', (req, res) => {
  res.json({ sucesso: true, configurado: driveConfigurado() });
});

// RESCISÃO (V33 → V45) - encaminhar ao administrativo e atualizar o checklist
// Corpo aceito: { responsavel, observacoes, <itens de ETAPAS_RESCISAO>: boolean, naoAplica: [itens],
//                 matriculaAgua, instalacaoEnergia, dataRescisao }
app.put('/api/contracts/:id/rescisao', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    // V36: a rescisão também pode ter sido aberta antes, quando os orçamentos foram enviados ao administrativo
    if (contrato.finalizado !== 'sim' && !contrato.get('rescisao.encaminhadoEm')) {
      return res.status(400).json({ sucesso: false, erro: 'Finalize a desocupação antes de encaminhar a rescisão' });
    }

    let encaminhouAgora = false;
    if (!contrato.get('rescisao.encaminhadoEm')) {
      contrato.set('rescisao.encaminhadoEm', new Date());
      encaminhouAgora = true;
    }
    if (req.body.responsavel !== undefined) contrato.set('rescisao.responsavel', String(req.body.responsavel).trim());
    if (req.body.observacoes !== undefined) contrato.set('rescisao.observacoes', String(req.body.observacoes));
    // V45: leva as marcações do checklist antigo para os itens novos (uma vez) e depois aplica o que veio
    ETAPAS_RESCISAO.forEach(k => { if (etapaRescisaoFeita(contrato, k)) contrato.set(`rescisao.${k}`, true); });
    ['transferenciaContas', 'calculoDebitos', 'caucao', 'termoAssinado'].forEach(k => {
      if (contrato.get(`rescisao.${k}`) === true) contrato.set(`rescisao.${k}`, false);
    });
    ETAPAS_RESCISAO.forEach(k => {
      if (typeof req.body[k] === 'boolean') contrato.set(`rescisao.${k}`, req.body[k]);
    });
    if (Array.isArray(req.body.naoAplica)) {
      contrato.set('rescisao.naoAplica', [...new Set(req.body.naoAplica.filter(k => ETAPAS_RESCISAO.includes(k)))]);
    }
    if (req.body.matriculaAgua !== undefined) contrato.set('rescisao.matriculaAgua', String(req.body.matriculaAgua || '').trim().slice(0, 40));
    if (req.body.instalacaoEnergia !== undefined) contrato.set('rescisao.instalacaoEnergia', String(req.body.instalacaoEnergia || '').trim().slice(0, 40));
    if (req.body.dataRescisao !== undefined) {
      const d = req.body.dataRescisao ? new Date(req.body.dataRescisao) : null;
      contrato.set('rescisao.dataRescisao', d && !isNaN(d) ? d : undefined);
    }
    atualizarConclusaoRescisao(contrato);
    contrato.dataAtualizacao = new Date();

    await contrato.save();
    res.json({ sucesso: true, contrato });
    if (encaminhouAgora) avisarRescisao(contrato, 'finalizado'); // V43
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== CONTROLE DE CHAVES (V41) =====
// De quem para quem vão as chaves em cada tipo de movimentação
const MOV_CHAVES = {
  'entrega-locatario': { de: 'locatario', para: 'imobiliaria' },
  'retirada-vistoriador': { de: 'imobiliaria', para: 'vistoriador' },
  'devolucao-vistoriador': { de: 'vistoriador', para: 'imobiliaria' },
  'retirada-locatario': { de: 'imobiliaria', para: 'locatario' },
  'devolucao-locatario': { de: 'locatario', para: 'imobiliaria' },
  'retirada-prestador': { de: 'imobiliaria', para: 'prestador' },
  'devolucao-prestador': { de: 'prestador', para: 'imobiliaria' }
};
const NOMES_POSSE = { locatario: 'o locatário', imobiliaria: 'a imobiliária', vistoriador: 'o vistoriador', prestador: 'o prestador' };

// Com quem estão as chaves agora (contratos antigos, sem histórico, usam o status das chaves)
function posseChaves(contrato) {
  const movs = contrato.movimentacoesChaves || [];
  const ultima = movs[movs.length - 1];
  if (ultima) return MOV_CHAVES[ultima.tipo].para;
  return contrato.statusChaves === 'recebidas' ? 'imobiliaria' : 'locatario';
}

function quantidade(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 999) : 0;
}

app.post('/api/contracts/:id/chaves', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const regra = MOV_CHAVES[b.tipo];
    if (!regra) return res.status(400).json({ sucesso: false, erro: 'Tipo de movimentação inválido' });

    const movs = contrato.movimentacoesChaves || [];
    const ultima = movs[movs.length - 1];
    const posse = posseChaves(contrato);
    if (posse !== regra.de) {
      return res.status(400).json({ sucesso: false, erro: `As chaves estão com ${NOMES_POSSE[posse]}, não com ${NOMES_POSSE[regra.de]}` });
    }
    // Locatário: a primeira entrega é "entrega"; depois de retirar para reparos, é "devolução"
    if (b.tipo === 'entrega-locatario' && movs.some(m => m.tipo === 'entrega-locatario')) {
      return res.status(400).json({ sucesso: false, erro: 'A entrega das chaves pelo locatário já foi registrada' });
    }
    if (b.tipo === 'devolucao-locatario' && !(ultima && ultima.tipo === 'retirada-locatario')) {
      return res.status(400).json({ sucesso: false, erro: 'Registre antes a retirada das chaves pelo locatário' });
    }

    const data = b.data ? new Date(b.data) : new Date();
    if (isNaN(data)) return res.status(400).json({ sucesso: false, erro: 'Data inválida' });
    const mov = {
      tipo: b.tipo,
      data,
      pessoa: String(b.pessoa || '').trim().slice(0, 120),
      chaves: quantidade(b.chaves),
      controles: quantidade(b.controles),
      tags: quantidade(b.tags),
      resultado: b.tipo === 'devolucao-vistoriador' ? (['sem-reparos', 'com-reparos'].includes(b.resultado) ? b.resultado : null) : null,
      observacao: String(b.observacao || '').trim().slice(0, 500),
      // V51: CPF de quem entregou e testemunhas (só na entrega pelo locatário)
      documento: b.tipo === 'entrega-locatario' ? String(b.documento || '').trim().slice(0, 20) : '',
      testemunhas: b.tipo === 'entrega-locatario' && Array.isArray(b.testemunhas)
        ? b.testemunhas.map(t => ({ nome: String((t && t.nome) || '').trim().slice(0, 120), documento: String((t && t.documento) || '').trim().slice(0, 20) })).filter(t => t.nome).slice(0, 2)
        : [],
      usuario: req.usuario ? req.usuario.nome : '',
      protocolo: `CH-${Date.now().toString(36).toUpperCase()}`
    };
    if (['vistoriador', 'prestador'].includes(regra.para) || ['vistoriador', 'prestador'].includes(regra.de)) {
      if (!mov.pessoa) return res.status(400).json({ sucesso: false, erro: `Informe o nome do ${regra.para === 'imobiliaria' ? regra.de : regra.para}` });
    }
    if (!mov.pessoa && (regra.de === 'locatario' || regra.para === 'locatario')) mov.pessoa = contrato.locatario || '';
    if (mov.chaves + mov.controles + mov.tags === 0) {
      return res.status(400).json({ sucesso: false, erro: 'Informe a quantidade de chaves, controles ou tags' });
    }
    if (b.tipo === 'devolucao-vistoriador' && !mov.resultado) {
      return res.status(400).json({ sucesso: false, erro: 'Informe se a vistoria apontou reparos' });
    }

    contrato.movimentacoesChaves.push(mov);
    // Efeitos no contrato
    if (b.tipo === 'entrega-locatario') contrato.statusChaves = 'recebidas';
    // V46.1: o locatário vai fazer os reparos — sai da fase de orçamentos com prestador (se estava)
    if (b.tipo === 'retirada-locatario' && (contrato.faseReparo === 'orcamentos' || (!contrato.faseReparo && contrato.statusImovel === 'em-reparo'))) {
      contrato.faseReparo = null;
      if (contrato.statusImovel === 'em-reparo') contrato.statusImovel = 'em-desocupacao';
    }
    // V48: retirada pelo prestador = início da execução; devolução = fim (serviços desse prestador)
    if (b.tipo === 'retirada-prestador' || b.tipo === 'devolucao-prestador') registrarExecucaoPelasChaves(contrato, b.tipo, mov.pessoa, data);
    if (b.tipo === 'retirada-vistoriador') { contrato.dataRetiradaChaves = data; contrato.nomeVistoriador = mov.pessoa; }
    if (b.tipo === 'devolucao-vistoriador') {
      contrato.dataDevolucaoChaves = data;
      if (mov.resultado === 'com-reparos') {
        // Despejo: não há locatário para fazer os reparos — vai direto para os orçamentos com prestador
        if (contrato.tipoDesocupacao === 'despejo') entrarEmOrcamentos(contrato);
        else if (b.laudoEnviadoEm) contrato.laudoEnviadoEm = new Date(b.laudoEnviadoEm);
      }
    }
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    const registrada = contrato.movimentacoesChaves[contrato.movimentacoesChaves.length - 1];
    res.status(201).json({ sucesso: true, contrato, movimentacao: registrada });
    avisarChaves(contrato, registrada); // V43: aviso ao responsável (retiradas e vistoria com reparos)
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== AÇÃO DE DESPEJO (V47) =====
const FASES_DESPEJO = ['distribuida', 'citacao', 'liminar', 'sentenca', 'mandado', 'agendado', 'cumprido', 'acordo'];
const NOMES_FASE_DESPEJO = {
  distribuida: 'Distribuída', citacao: 'Citação / aguardando liminar', liminar: 'Liminar deferida', sentenca: 'Sentença',
  mandado: 'Mandado de despejo expedido', agendado: 'Despejo agendado', cumprido: 'Despejo cumprido / imissão na posse',
  acordo: 'Encerrada por acordo / pagamento'
};
function dataOuNada(v) {
  if (v === undefined) return undefined;
  const d = v ? new Date(v) : null;
  return d && !isNaN(d) ? d : null;
}

// Grava os dados da ação; mudança de fase entra no histórico de andamentos
app.put('/api/contracts/:id/despejo', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    if (b.fase !== undefined && b.fase && !FASES_DESPEJO.includes(b.fase)) return res.status(400).json({ sucesso: false, erro: 'Fase inválida' });
    const faseAntes = contrato.get('despejo.fase');
    contrato.set('despejo.ativo', b.ativo === false ? false : true);
    ['processo', 'vara', 'advogado'].forEach(k => { if (b[k] !== undefined) contrato.set(`despejo.${k}`, String(b[k] || '').trim().slice(0, 120)); });
    if (b.motivo !== undefined) contrato.set('despejo.motivo', ['falta-pagamento', 'denuncia-vazia', 'infracao', 'outro'].includes(b.motivo) ? b.motivo : null);
    ['dataDistribuicao', 'dataLiminar', 'prazoDesocupacao', 'dataCumprimento'].forEach(k => {
      const d = dataOuNada(b[k]);
      if (d !== undefined) contrato.set(`despejo.${k}`, d || undefined);
    });
    if (b.fase !== undefined) contrato.set('despejo.fase', b.fase || null);
    const faseNova = contrato.get('despejo.fase');
    const nota = String(b.nota || '').trim().slice(0, 500);
    if ((faseNova && faseNova !== faseAntes) || nota) {
      contrato.despejo.andamentos.push({
        data: dataOuNada(b.dataAndamento) || new Date(),
        fase: faseNova !== faseAntes ? faseNova : undefined,
        nota,
        usuario: req.usuario ? req.usuario.nome : ''
      });
    }
    // "Não é despejo" (ativo=false) volta o contrato para desocupação comum
    contrato.tipoDesocupacao = contrato.get('despejo.ativo') ? 'despejo' : 'comum';
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== ANDAMENTOS PELO DATAJUD (V53) =====
// API pública do CNJ: movimentações de todos os tribunais pelo número único do processo (CNJ).
// A chave pública é divulgada pelo CNJ e pode mudar: se mudar, defina DATAJUD_API_KEY no Render.
const DATAJUD_CHAVE_PUBLICA = 'cDZHYzlZa0JadVREZDJCendQbXY6SkJlTzNjLV9TRENyQk1RdnFKZGRQdw==';
const UF_TRIBUNAL = ['', 'ac', 'al', 'ap', 'am', 'ba', 'ce', 'dft', 'es', 'go', 'ma', 'mt', 'ms', 'mg', 'pa', 'pb', 'pr', 'pe', 'pi', 'rj', 'rn', 'rs', 'ro', 'rr', 'sc', 'se', 'sp', 'to'];
const ANDAMENTO_IMPORTANTE = /cita[çc][ãa]o|citad|liminar|tutela|antecipa|senten[çc]a|julgad|mandado|despejo|desocupa|tr[âa]nsito|acordo|homologa|audi[êe]ncia|penhora|arquiv|extin/i;

// "1001234-56.2026.8.26.0400" -> { numero: '10012345620268260400', indice: 'api_publica_tjsp' }
function processoDatajud(texto) {
  const numero = String(texto || '').replace(/\D/g, '');
  if (numero.length !== 20) return null;
  const j = numero[13], tr = Number(numero.slice(14, 16));
  if (j !== '8' || !UF_TRIBUNAL[tr]) return null; // só Justiça Estadual (despejo)
  return { numero, indice: `api_publica_tj${UF_TRIBUNAL[tr]}` };
}

async function buscarMovimentosDatajud(proc) {
  const ctrl = new AbortController();
  const tempo = setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(`https://api-publica.datajud.cnj.jus.br/${proc.indice}/_search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `APIKey ${process.env.DATAJUD_API_KEY || DATAJUD_CHAVE_PUBLICA}` },
      body: JSON.stringify({ query: { match: { numeroProcesso: proc.numero } }, size: 10 }),
      signal: ctrl.signal
    });
    if (resp.status === 401 || resp.status === 403) throw new Error('o DataJud recusou a chave de acesso (a chave pública do CNJ pode ter mudado)');
    if (!resp.ok) throw new Error(`o DataJud respondeu com erro ${resp.status}`);
    const dados = await resp.json();
    const hits = (dados.hits && dados.hits.hits) || [];
    if (!hits.length) return null; // processo ainda não aparece no DataJud (ou está em segredo de justiça)
    const movimentos = [];
    hits.forEach(h => ((h._source && h._source.movimentos) || []).forEach(m => movimentos.push(m)));
    return movimentos;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('o DataJud não respondeu a tempo');
    throw e;
  } finally {
    clearTimeout(tempo);
  }
}

function textoMovimento(m) {
  const compl = (m.complementosTabelados || []).map(c => c.nome || c.descricao).filter(Boolean);
  return `${m.nome || 'Movimentação'}${compl.length ? ` – ${compl.join(', ')}` : ''}`.slice(0, 500);
}

// Consulta o processo e grava as movimentações novas. Não salva: quem chama salva o contrato.
async function sincronizarDespejoDatajud(contrato) {
  const dsp = contrato.despejo || {};
  const proc = processoDatajud(dsp.processo);
  contrato.set('despejo.datajudConsultadoEm', new Date());
  if (!proc) {
    const erro = dsp.processo ? 'número do processo fora do padrão CNJ (0000000-00.0000.8.26.0000)' : 'número do processo não cadastrado';
    contrato.set('despejo.datajudErro', erro);
    return { novos: 0, erro };
  }
  let movimentos;
  try {
    movimentos = await buscarMovimentosDatajud(proc);
  } catch (e) {
    contrato.set('despejo.datajudErro', e.message);
    return { novos: 0, erro: e.message };
  }
  if (movimentos === null) {
    const erro = 'processo não encontrado no DataJud (pode levar alguns dias para aparecer, ou está em segredo de justiça)';
    contrato.set('despejo.datajudErro', erro);
    return { novos: 0, erro };
  }
  contrato.set('despejo.datajudErro', '');
  const existentes = new Set((dsp.andamentos || []).map(a => a.chave).filter(Boolean));
  const primeiraVez = !(dsp.andamentos || []).some(a => a.origem === 'datajud');
  let novos = 0;
  const importantes = [];
  movimentos.forEach(m => {
    const data = new Date(m.dataHora);
    if (isNaN(data)) return;
    const chave = `${m.codigo || ''}|${data.toISOString()}`;
    if (existentes.has(chave)) return;
    existentes.add(chave);
    const nota = textoMovimento(m);
    const importante = ANDAMENTO_IMPORTANTE.test(nota);
    contrato.despejo.andamentos.push({
      data, nota, origem: 'datajud', chave, importante, usuario: 'DataJud (CNJ)',
      // na primeira importação, o histórico antigo não conta como "novidade" do resumo diário
      registradoEm: primeiraVez ? new Date(0) : new Date()
    });
    novos++;
    if (importante) importantes.push(nota);
  });
  if (novos) {
    const ordenados = [...contrato.despejo.andamentos].sort((a, b) => new Date(a.data) - new Date(b.data));
    contrato.set('despejo.andamentos', ordenados);
  }
  return { novos, importantes, primeiraVez };
}

// Uma vez por dia: todas as ações de despejo em andamento com número de processo
let datajudRodando = false;
async function sincronizarDespejosDoDia({ forcar = false } = {}) {
  const hoje = diaBR(new Date());
  if (datajudRodando) return { consultados: 0, motivo: 'consulta já em andamento' };
  if (!forcar) {
    const ultima = await Config.findOne({ chave: 'datajudUltimaSync' });
    if (ultima && ultima.valor === hoje) return { consultados: 0, motivo: 'já consultado hoje' };
  }
  datajudRodando = true;
  const r = { consultados: 0, novos: 0, erros: 0 };
  try {
    await salvarConfig('datajudUltimaSync', hoje);
    const lista = await Contract.find({ 'despejo.ativo': true, 'despejo.processo': { $nin: [null, ''] }, 'despejo.fase': { $nin: ['cumprido', 'acordo'] } });
    for (const c of lista) {
      const s = await sincronizarDespejoDatajud(c);
      r.consultados++;
      r.novos += s.novos;
      if (s.erro) r.erros++;
      await c.save();
      await new Promise(ok => setTimeout(ok, 500)); // sem pressa: não sobrecarregar o DataJud
    }
    if (r.consultados) console.log(`⚖️  DataJud: ${r.consultados} processo(s), ${r.novos} andamento(s) novo(s), ${r.erros} com erro`);
  } finally {
    datajudRodando = false;
  }
  return r;
}

app.post('/api/contracts/:id/despejo/datajud', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    if (!contrato.get('despejo.ativo')) return res.status(400).json({ sucesso: false, erro: 'O contrato não está em ação de despejo' });
    const r = await sincronizarDespejoDatajud(contrato);
    await contrato.save();
    res.json({ sucesso: true, contrato, ...r });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== TAREFAS (V46) =====
function dadosTarefa(b) {
  const d = {};
  if (b.descricao !== undefined) d.descricao = String(b.descricao || '').trim().slice(0, 200);
  if (b.para !== undefined) d.para = String(b.para || '').trim().slice(0, 120);
  if (b.observacao !== undefined) d.observacao = String(b.observacao || '').trim().slice(0, 500);
  if (b.prazo !== undefined) {
    const p = b.prazo ? new Date(b.prazo) : null;
    d.prazo = p && !isNaN(p) ? p : undefined;
  }
  return d;
}

app.post('/api/contracts/:id/tarefas', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const d = dadosTarefa(req.body || {});
    if (!d.descricao) return res.status(400).json({ sucesso: false, erro: 'Descreva a tarefa' });
    if (!d.para) d.para = req.usuario ? req.usuario.nome : '';
    contrato.tarefas.push({ ...d, criadaPor: req.usuario ? req.usuario.nome : '' });
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    const tarefa = contrato.tarefas[contrato.tarefas.length - 1];
    res.status(201).json({ sucesso: true, contrato, tarefa });
    avisarTarefa(contrato, tarefa, req.usuario);
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Concluir/reabrir ou editar uma tarefa
app.put('/api/contracts/:id/tarefas/:tid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const t = contrato.tarefas.id(req.params.tid);
    if (!t) return res.status(404).json({ sucesso: false, erro: 'Tarefa não encontrada' });
    const d = dadosTarefa(req.body || {});
    if (d.descricao === '') return res.status(400).json({ sucesso: false, erro: 'Descreva a tarefa' });
    const paraAntes = t.para;
    t.set(d);
    if (typeof req.body.concluida === 'boolean' && req.body.concluida !== t.concluida) {
      t.concluida = req.body.concluida;
      t.concluidaPor = req.body.concluida && req.usuario ? req.usuario.nome : undefined;
      t.concluidaEm = req.body.concluida ? new Date() : undefined;
    }
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato, tarefa: t });
    if (d.para && normalizarNome(d.para) !== normalizarNome(paraAntes) && !t.concluida) avisarTarefa(contrato, t, req.usuario);
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.delete('/api/contracts/:id/tarefas/:tid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const t = contrato.tarefas.id(req.params.tid);
    if (!t) return res.status(404).json({ sucesso: false, erro: 'Tarefa não encontrada' });
    t.deleteOne();
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Desfaz a última movimentação (registro feito por engano)
app.delete('/api/contracts/:id/chaves/:mid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const movs = contrato.movimentacoesChaves || [];
    const ultima = movs[movs.length - 1];
    if (!ultima || String(ultima._id) !== String(req.params.mid)) {
      return res.status(400).json({ sucesso: false, erro: 'Só é possível desfazer a última movimentação' });
    }
    if (ultima.tipo === 'entrega-locatario') contrato.statusChaves = 'pendente';
    ultima.deleteOne();
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// DELETE contrato
app.delete('/api/contracts/:id', async (req, res) => {
  try {
    await Contract.findByIdAndDelete(req.params.id);
    res.json({ sucesso: true, mensagem: 'Deletado' });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// REPAROS
app.post('/api/repairs/:contractId', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });

    contrato.reparos.push({
      descricao: req.body.descricao,
      urgencia: req.body.urgencia,
      responsavel: req.body.responsavel,
      dataLimite: req.body.dataLimite,
      status: 'PENDENTE',
      dataCriacao: new Date(),
      // V35: o formulário já enviava estes campos, mas o servidor não salvava
      prestadorNome: req.body.prestadorNome || undefined,
      prestadorTelefone: req.body.prestadorTelefone || undefined,
      prestadorEmail: req.body.prestadorEmail || undefined,
      prestadorEspecialidade: req.body.prestadorEspecialidade || undefined,
      dataRetiradaChaves: req.body.dataRetiradaChaves || undefined,
      dataDevolucaoChaves: req.body.dataDevolucaoChaves || undefined,
      valorServico: Number(req.body.valorServico) > 0 ? Number(req.body.valorServico) : undefined,
      dataInicio: dataOuNada(req.body.dataInicio) || undefined
    });
    const novo = contrato.reparos[contrato.reparos.length - 1];
    if (novo.dataInicio) novo.status = 'EM_ANDAMENTO';
    entrarEmOrcamentos(contrato); // V36: reparo novo começa pelos orçamentos
    contrato.dataAtualizacao = new Date();
    await contrato.save();

    res.status(201).json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.get('/api/repairs/:contractId', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    res.json({ sucesso: true, reparos: contrato.reparos });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.put('/api/repairs/:contractId/:reparoId', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });

    const reparo = contrato.reparos.id(req.params.reparoId);
    if (!reparo) return res.status(404).json({ sucesso: false, erro: 'Reparo não encontrado' });

    const b = req.body || {};
    if (b.status && !['PENDENTE', 'EM_ANDAMENTO', 'CONCLUIDO'].includes(b.status)) return res.status(400).json({ sucesso: false, erro: 'Situação inválida' });
    // V48: dados do serviço e datas da execução (início, previsão de término e fim)
    ['descricao', 'prestadorNome', 'prestadorTelefone', 'prestadorDocumento'].forEach(k => { if (b[k] !== undefined) reparo[k] = String(b[k] || '').trim().slice(0, 300) || undefined; });
    if (b.valorServico !== undefined) reparo.valorServico = Number(b.valorServico) > 0 ? Number(b.valorServico) : undefined;
    const inicio = dataOuNada(b.dataInicio), previsao = dataOuNada(b.previsaoTermino), fim = dataOuNada(b.dataFim);
    if (inicio !== undefined) reparo.dataInicio = inicio || undefined;
    if (previsao !== undefined) reparo.dataLimite = previsao || undefined;
    if (reparo.dataInicio && fim && fim < reparo.dataInicio) return res.status(400).json({ sucesso: false, erro: 'O fim não pode ser antes do início' });
    if (b.status) {
      reparo.status = b.status;
      if (b.status === 'CONCLUIDO') reparo.dataConclusao = fim || reparo.dataConclusao || new Date();
      else reparo.dataConclusao = undefined;
    } else if (fim !== undefined) {
      // informar o fim conclui o serviço; apagar o fim reabre
      reparo.dataConclusao = fim || undefined;
      reparo.status = fim ? 'CONCLUIDO' : (reparo.dataInicio ? 'EM_ANDAMENTO' : 'PENDENTE');
    }
    if (reparo.status === 'PENDENTE' && reparo.dataInicio) reparo.status = 'EM_ANDAMENTO';
    atualizarFaseAposReparo(contrato);

    contrato.dataAtualizacao = new Date();
    await contrato.save();

    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.delete('/api/repairs/:contractId/:reparoId', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });

    contrato.reparos.id(req.params.reparoId).deleteOne();
    contrato.dataAtualizacao = new Date();
    await contrato.save();

    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// V48: as movimentações de chaves do prestador preenchem o início e o fim dos serviços dele.
// Retirada: serviços em aberto sem início, do mesmo prestador (ou sem prestador, que passam a ser dele).
// Devolução: serviços em andamento do mesmo prestador são concluídos com a data da devolução.
function registrarExecucaoPelasChaves(contrato, tipo, pessoa, data) {
  const quem = normalizarNome(pessoa);
  if (!quem) return [];
  const doPrestador = r => normalizarNome(r.prestadorNome) === quem;
  const abertos = contrato.reparos.filter(r => r.status !== 'CONCLUIDO');
  const afetados = [];
  if (tipo === 'retirada-prestador') {
    // ainda em orçamentos (via seguradora/garantidora): o prestador foi orçar, não executar
    if (contrato.faseReparo === 'orcamentos') return afetados;
    let alvo = abertos.filter(r => !r.dataInicio && doPrestador(r));
    if (!alvo.length) alvo = abertos.filter(r => !r.dataInicio && !normalizarNome(r.prestadorNome));
    alvo.forEach(r => { r.dataInicio = data; r.status = 'EM_ANDAMENTO'; if (!r.prestadorNome) r.prestadorNome = pessoa; afetados.push(r); });
    if (alvo.length && contrato.faseReparo === 'concluido' && contrato.finalizado !== 'sim') contrato.faseReparo = 'execucao';
  } else {
    abertos.filter(r => r.dataInicio && doPrestador(r)).forEach(r => { r.status = 'CONCLUIDO'; r.dataConclusao = data; afetados.push(r); });
    if (afetados.length) atualizarFaseAposReparo(contrato);
  }
  return afetados;
}

// V36: todos os reparos concluídos durante a execução → fase concluída; algum reaberto → volta à execução
function atualizarFaseAposReparo(contrato) {
  const todos = contrato.reparos.length > 0 && contrato.reparos.every(r => r.status === 'CONCLUIDO');
  if (contrato.faseReparo === 'execucao' && todos) contrato.faseReparo = 'concluido';
  else if (contrato.faseReparo === 'concluido' && !todos && contrato.reparos.length) contrato.faseReparo = 'execucao';
}

// ===== PAGAMENTOS AOS PRESTADORES (V48) =====
const FORMAS_PAGAMENTO = ['pix', 'transferencia', 'boleto', 'dinheiro', 'outro'];

app.post('/api/repairs/:contractId/:reparoId/pagamentos', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const reparo = contrato.reparos.id(req.params.reparoId);
    if (!reparo) return res.status(404).json({ sucesso: false, erro: 'Reparo não encontrado' });
    const b = req.body || {};
    const valor = Number(b.valor);
    if (!(valor > 0)) return res.status(400).json({ sucesso: false, erro: 'Informe o valor pago' });
    const data = dataOuNada(b.data);
    if (!data) return res.status(400).json({ sucesso: false, erro: 'Informe a data do pagamento' });
    const link = String(b.arquivoUrl || '').trim();
    if (link && !/^https?:\/\//i.test(link)) return res.status(400).json({ sucesso: false, erro: 'O link do comprovante precisa começar com http:// ou https://' });
    // V55: pagamento de uma parcela programada
    let parcela = null;
    if (b.parcelaId) {
      parcela = reparo.parcelas.id(String(b.parcelaId));
      if (!parcela) return res.status(404).json({ sucesso: false, erro: 'Parcela não encontrada' });
      if (parcela.pagamentoId) return res.status(400).json({ sucesso: false, erro: 'Esta parcela já foi paga' });
      if (parcela.naConclusao && reparo.status !== 'CONCLUIDO' && !b.antesDaConclusao) {
        return res.status(400).json({ sucesso: false, erro: 'Esta parcela só é liberada depois que o serviço for concluído (informe a data de fim)' });
      }
    }
    reparo.pagamentos.push({
      data, valor: Math.round(valor * 100) / 100,
      forma: FORMAS_PAGAMENTO.includes(b.forma) ? b.forma : null,
      observacao: String(b.observacao || (parcela ? parcela.descricao : '') || '').trim().slice(0, 300),
      arquivoUrl: link || undefined, arquivoNome: link ? 'Comprovante' : undefined,
      usuario: req.usuario ? req.usuario.nome : ''
    });
    const pagamento = reparo.pagamentos[reparo.pagamentos.length - 1];
    if (parcela) parcela.pagamentoId = String(pagamento._id);
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato, pagamento });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Comprovante vai para a subpasta "Comprovantes de pagamento" dentro da pasta do imóvel no Drive
async function garantirPastaComprovantes(contrato) {
  if (contrato.pastaComprovantes && contrato.pastaComprovantes.id) return contrato.pastaComprovantes.id;
  const pasta = await driveCriarPasta('Comprovantes de pagamento', await garantirPastaDoContrato(contrato));
  contrato.pastaComprovantes = { id: pasta.id, url: pasta.webViewLink };
  return pasta.id;
}
function nomeArquivoSeguro(s, max = 80) { return String(s || '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, max); }
function valorBR(v) { return `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }

app.post('/api/repairs/:contractId/:reparoId/pagamentos/:pagId/arquivo', async (req, res) => {
  try {
    if (!driveConfigurado()) return res.status(400).json({ sucesso: false, erro: 'Google Drive não configurado. Cole o link do comprovante.' });
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const reparo = contrato.reparos.id(req.params.reparoId);
    const pag = reparo && reparo.pagamentos.id(req.params.pagId);
    if (!pag) return res.status(404).json({ sucesso: false, erro: 'Pagamento não encontrado' });
    const tipo = String(req.body.tipo || 'application/octet-stream');
    const conteudo = Buffer.from(String(req.body.base64 || ''), 'base64');
    if (!conteudo.length) return res.status(400).json({ sucesso: false, erro: 'Arquivo vazio' });
    if (!TIPOS_ARQUIVO_PERMITIDOS.includes(tipo)) return res.status(400).json({ sucesso: false, erro: 'Envie PDF ou imagem (JPG/PNG)' });
    const original = nomeArquivoSeguro(req.body.nome || 'comprovante', 120);
    const extensao = (original.match(/\.[a-z0-9]{2,5}$/i) || [''])[0];
    // ex.: "2026-12-01 - Luiz Paulo da Silva - R$ 850,00.pdf"
    const nome = `${diaGravado(pag.data)} - ${nomeArquivoSeguro(reparo.prestadorNome || reparo.descricao || 'Prestador')} - ${valorBR(pag.valor)}${extensao}`;
    const pastaId = await garantirPastaComprovantes(contrato);
    const arquivo = await driveEnviarArquivo(nome, tipo, conteudo, pastaId);
    pag.arquivoDriveId = arquivo.id;
    pag.arquivoUrl = arquivo.webViewLink;
    pag.arquivoNome = nome;
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    console.error('❌ Google Drive (comprovante):', erro.message);
    res.status(502).json({ sucesso: false, erro: `Não foi possível enviar ao Google Drive: ${erro.message}` });
  }
});

app.delete('/api/repairs/:contractId/:reparoId/pagamentos/:pagId', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const reparo = contrato.reparos.id(req.params.reparoId);
    const pag = reparo && reparo.pagamentos.id(req.params.pagId);
    if (!pag) return res.status(404).json({ sucesso: false, erro: 'Pagamento não encontrado' });
    (reparo.parcelas || []).forEach(p => { if (p.pagamentoId === String(pag._id)) p.pagamentoId = undefined; }); // V55: a parcela volta a ficar em aberto
    pag.deleteOne(); // o arquivo no Drive é mantido
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== MENSAGEM DO LAUDO AO LOCATÁRIO (V55) =====
const MODELO_LAUDO_PADRAO = {
  assunto: 'Laudo da vistoria de saída – {endereco}',
  texto: [
    'Olá, {locatario}!',
    '',
    'Aqui é da Integrativa Imobiliária. A vistoria de saída do imóvel {endereco} (contrato {contrato}), realizada em {data_vistoria}, apontou reparos que precisam ser feitos antes da entrega definitiva:',
    '',
    '{reparos}',
    '',
    'Segue o laudo da vistoria com os detalhes e as fotos.',
    '',
    'Como funciona:',
    '• Você tem {prazo_retirada} dias para retirar as chaves na imobiliária e fazer os reparos;',
    '• Depois de retirar as chaves, o prazo para concluir os reparos e devolvê-las é de {prazo_reparos} dias;',
    '• Se preferir não fazer, ou se os prazos não forem cumpridos, a imobiliária fará os orçamentos e executará os reparos, e os custos serão cobrados conforme o contrato.',
    '',
    'Qualquer dúvida, é só responder esta mensagem.',
    '',
    'Atenciosamente,',
    '{usuario}',
    'Integrativa Imobiliária'
  ].join('\n')
};
async function lerModeloLaudo() {
  const c = await Config.findOne({ chave: 'modeloLaudo' });
  try { return { ...MODELO_LAUDO_PADRAO, ...(c && c.valor ? JSON.parse(c.valor) : {}) }; } catch (e) { return { ...MODELO_LAUDO_PADRAO }; }
}
app.get('/api/config/modelo-laudo', async (req, res) => {
  try { res.json({ sucesso: true, modelo: await lerModeloLaudo(), padrao: MODELO_LAUDO_PADRAO }); } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});
app.put('/api/config/modelo-laudo', exigirAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    if (b.restaurar) { await salvarConfig('modeloLaudo', JSON.stringify({})); return res.json({ sucesso: true, modelo: MODELO_LAUDO_PADRAO }); }
    const assunto = String(b.assunto || '').trim().slice(0, 200);
    const texto = String(b.texto || '').trim().slice(0, 5000);
    if (!assunto || !texto) return res.status(400).json({ sucesso: false, erro: 'Assunto e texto são obrigatórios' });
    await salvarConfig('modeloLaudo', JSON.stringify({ assunto, texto }));
    res.json({ sucesso: true, modelo: { assunto, texto } });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// Marca o laudo como enviado (o prazo de 2 dias começa a contar)
function registrarEnvioDoLaudo(contrato, meio, para, usuario) {
  contrato.laudoEnvios.push({ data: new Date(), meio, para: String(para || '').slice(0, 200), usuario: usuario ? usuario.nome : '' });
  if (!contrato.laudoEnviadoEm) contrato.laudoEnviadoEm = new Date(`${diaBR(new Date())}T00:00:00.000Z`);
  contrato.dataAtualizacao = new Date();
}

// WhatsApp (o envio é feito no aparelho) ou texto copiado / outro meio
app.post('/api/contracts/:id/laudo/envio', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    if (!['whatsapp', 'copiado', 'manual'].includes(b.meio)) return res.status(400).json({ sucesso: false, erro: 'Meio de envio inválido' });
    registrarEnvioDoLaudo(contrato, b.meio, b.para, req.usuario);
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// E-mail pelo Gmail do sistema, com o laudo de saída (do Drive) em anexo
app.post('/api/contracts/:id/laudo/email', async (req, res) => {
  try {
    if (viaEnvio() !== 'gmail') return res.status(400).json({ sucesso: false, erro: 'Envio pela API do Gmail não configurado' });
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const para = String(b.para || '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
    if (!para.length || !para.every(emailValido)) return res.status(400).json({ sucesso: false, erro: 'Informe um e-mail válido do locatário' });
    const assunto = String(b.assunto || '').trim().slice(0, 250);
    const corpo = String(b.corpo || '').trim().slice(0, 20000);
    if (!assunto || !corpo) return res.status(400).json({ sucesso: false, erro: 'Assunto e texto são obrigatórios' });
    const anexos = [];
    let total = 0;
    for (const a of (contrato.anexosPacote || []).filter(x => x.tipo === 'laudo-saida' && x.driveId)) {
      const arq = await driveBaixarArquivo(a.driveId);
      total += arq.conteudo.length;
      if (total > 24 * 1024 * 1024) break;
      const ext = arq.tipo === 'application/pdf' ? '.pdf' : (arq.tipo === 'image/png' ? '.png' : (/jpe?g/.test(arq.tipo) ? '.jpg' : ''));
      const nome = /\.[a-z0-9]{2,5}$/i.test(a.nome || '') ? a.nome : `Laudo de vistoria de saida - ${nomeArquivoSeguro(contrato.contrato, 30)}${ext}`;
      anexos.push({ nome, tipo: arq.tipo, conteudo: arq.conteudo });
    }
    if (!anexos.length && !b.semAnexo) return res.status(400).json({ sucesso: false, erro: 'Nenhum laudo de saída anexado ao contrato (envie na janela de orçamentos, passo 3). Para mandar só o texto, confirme o envio sem anexo.' });
    const meuEmail = req.usuario && emailValido(String(req.usuario.email || '')) ? String(req.usuario.email).toLowerCase() : null;
    const cc = [...new Set([...(String(b.cc || '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(emailValido)), ...(meuEmail ? [meuEmail] : [])])].filter(e => !para.includes(e));
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222">${escaparHtml(corpo).replace(/\n/g, '<br>')}</div>`;
    const mime = montarMensagemComAnexos({ destinos: para, cc, assunto, html, texto: corpo, remetente: enderecoRemetente(), responderPara: meuEmail || undefined, anexos });
    const resp = await fetch(`${GMAIL_UPLOAD_API}/users/me/messages/send?uploadType=media`, {
      method: 'POST', headers: { Authorization: `Bearer ${await driveToken()}`, 'Content-Type': 'message/rfc822' }, body: mime
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(`Gmail recusou o envio (${(dados.error && (dados.error.message || dados.error.status)) || `HTTP ${resp.status}`})`);
    registrarEnvioDoLaudo(contrato, 'email', para.join(', '), req.usuario);
    if (!contrato.emailLocatario) contrato.emailLocatario = para[0];
    await contrato.save();
    console.log(`✉️  laudo de ${contrato.contrato} enviado → ${para.join(', ')} (${anexos.length} anexo(s))`);
    res.json({ sucesso: true, contrato, para, cc, anexos: anexos.length });
  } catch (erro) {
    console.error('❌ envio do laudo:', erro.message);
    res.status(502).json({ sucesso: false, erro: erro.message });
  }
});

// ===== PROPRIETÁRIO: DADOS, CONTATOS E NOVA LOCAÇÃO (V57) =====
const MODELOS_PROPRIETARIO = ['comunicado', 'vistoria', 'reparos', 'pronto', 'encerramento', 'livre', 'ligacao', 'anuncio', 'visita'];
function dadosProprietario(p) {
  if (!p || typeof p !== 'object') return undefined;
  const nome = String(p.nome || '').trim().slice(0, 150);
  const whatsapp = String(p.whatsapp || '').trim().slice(0, 25);
  const email = String(p.email || '').trim().toLowerCase().slice(0, 150);
  const r = {};
  if (nome) r.nome = nome;
  if (whatsapp) r.whatsapp = whatsapp;
  if (email && emailValido(email)) r.email = email;
  return Object.keys(r).length ? r : undefined;
}
function registrarContatoProprietario(contrato, { modelo, meio, para, resumo }, usuario) {
  contrato.contatosProprietario.push({
    data: new Date(), modelo: MODELOS_PROPRIETARIO.includes(modelo) ? modelo : 'livre', meio,
    para: String(para || '').slice(0, 200), resumo: String(resumo || '').trim().slice(0, 500), usuario: usuario ? usuario.nome : ''
  });
  contrato.dataAtualizacao = new Date();
}

// Dados do proprietário e resposta sobre valor / divulgação
app.put('/api/contracts/:id/proprietario', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const tem = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    if (b.proprietario) {
      const p = b.proprietario;
      if (tem(p, 'email')) {
        const email = String(p.email || '').trim().toLowerCase();
        if (email && !emailValido(email)) return res.status(400).json({ sucesso: false, erro: 'E-mail do proprietário inválido' });
        contrato.set('proprietario.email', email || undefined);
      }
      if (tem(p, 'preferencia')) {
        if (p.preferencia && !['whatsapp', 'email', 'telefone'].includes(p.preferencia)) return res.status(400).json({ sucesso: false, erro: 'Preferência de contato inválida' });
        contrato.set('proprietario.preferencia', p.preferencia || null);
      }
      if (tem(p, 'whatsapp')) {
        const w = textoLimpo(p.whatsapp, 25);
        if (w && !whatsappApi(w)) return res.status(400).json({ sucesso: false, erro: 'WhatsApp do proprietário inválido: informe DDD e número (ex.: 17 99999-9999)' });
        contrato.set('proprietario.whatsapp', w ? formatarWhatsapp(w) : undefined);
      }
      if (tem(p, 'nome')) contrato.set('proprietario.nome', textoLimpo(p.nome, 150) || undefined);
      if (tem(p, 'observacao')) contrato.set('proprietario.observacao', textoLimpo(p.observacao, 500) || undefined);
    }
    // V58: dados do imóvel para o comunicado
    if (b.imovel) {
      const i = b.imovel;
      if (tem(i, 'codigo')) contrato.imovelCodigo = textoLimpo(i.codigo, 40) || undefined;
      if (tem(i, 'bairro')) contrato.bairro = textoLimpo(i.bairro, 80) || undefined;
      if (tem(i, 'cidade')) contrato.cidade = textoLimpo(i.cidade, 80) || undefined;
      if (tem(i, 'entregaChaves')) {
        const d = i.entregaChaves ? new Date(`${String(i.entregaChaves).slice(0, 10)}T00:00:00.000Z`) : null;
        if (d && isNaN(d)) return res.status(400).json({ sucesso: false, erro: 'Data de entrega das chaves inválida' });
        contrato.entregaChaves = d || undefined;
      }
    }
    if (b.relocacao) {
      const r = b.relocacao;
      if (r.manterValor && !['manter', 'ajustar'].includes(r.manterValor)) return res.status(400).json({ sucesso: false, erro: 'Resposta sobre o valor inválida' });
      if (r.autorizaDivulgacao && !['sim', 'nao'].includes(r.autorizaDivulgacao)) return res.status(400).json({ sucesso: false, erro: 'Resposta sobre a divulgação inválida' });
      const antes = contrato.relocacao || {};
      const respondeuAgora = (r.manterValor || r.autorizaDivulgacao)
        && ((r.manterValor || null) !== (antes.manterValor || null) || (r.autorizaDivulgacao || null) !== (antes.autorizaDivulgacao || null));
      for (const k of ['valorAnterior', 'valorAnuncio', 'valorSugerido', 'iptu', 'condominio']) if (tem(r, k)) contrato.set(`relocacao.${k}`, valorOuNada(r[k]));
      if (tem(r, 'linkAnuncio')) {
        const link = textoLimpo(r.linkAnuncio, 500);
        if (link && !/^https?:\/\//i.test(link)) return res.status(400).json({ sucesso: false, erro: 'O link do anúncio deve começar com http:// ou https://' });
        contrato.set('relocacao.linkAnuncio', link || undefined);
      }
      if (tem(r, 'manterValor')) contrato.set('relocacao.manterValor', r.manterValor || null);
      if (tem(r, 'autorizaDivulgacao')) contrato.set('relocacao.autorizaDivulgacao', r.autorizaDivulgacao || null);
      if (tem(r, 'observacao')) contrato.set('relocacao.observacao', textoLimpo(r.observacao, 500) || undefined);
      if (respondeuAgora) { contrato.set('relocacao.respondidoEm', new Date()); contrato.set('relocacao.usuario', req.usuario.nome); }
      else if (!contrato.get('relocacao.manterValor') && !contrato.get('relocacao.autorizaDivulgacao')) { contrato.set('relocacao.respondidoEm', undefined); contrato.set('relocacao.usuario', undefined); }
    }
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Contato feito pelo WhatsApp (no aparelho), ligação, texto copiado ou registro manual
app.post('/api/contracts/:id/proprietario/contato', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    if (!['whatsapp', 'whatsapp-api', 'telefone', 'copiado', 'manual'].includes(b.meio)) return res.status(400).json({ sucesso: false, erro: 'Meio de contato inválido' });
    if (['manual', 'whatsapp-api'].includes(b.meio) && !String(b.resumo || '').trim()) return res.status(400).json({ sucesso: false, erro: 'Descreva o contato feito' });
    registrarContatoProprietario(contrato, b, req.usuario);
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.delete('/api/contracts/:id/proprietario/contato/:cid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const ct = contrato.contatosProprietario.id(req.params.cid);
    if (!ct) return res.status(404).json({ sucesso: false, erro: 'Contato não encontrado' });
    ct.deleteOne();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// E-mail ao proprietário pelo Gmail do sistema (com cópia para quem envia)
app.post('/api/contracts/:id/proprietario/email', async (req, res) => {
  try {
    if (viaEnvio() !== 'gmail') return res.status(400).json({ sucesso: false, erro: 'Envio pela API do Gmail não configurado. Use o WhatsApp ou copie o texto.' });
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const para = String(b.para || '').split(/[,;\s]+/).map(e => e.trim().toLowerCase()).filter(Boolean);
    if (!para.length || !para.every(emailValido)) return res.status(400).json({ sucesso: false, erro: 'Informe um e-mail válido do proprietário' });
    const assunto = String(b.assunto || '').trim().slice(0, 250);
    const corpo = String(b.corpo || '').trim().slice(0, 20000);
    if (!assunto || !corpo) return res.status(400).json({ sucesso: false, erro: 'Assunto e texto são obrigatórios' });
    const meuEmail = req.usuario && emailValido(String(req.usuario.email || '')) ? String(req.usuario.email).toLowerCase() : null;
    const cc = meuEmail && !para.includes(meuEmail) ? [meuEmail] : [];
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222">${escaparHtml(corpo).replace(/\n/g, '<br>')}</div>`;
    const mime = montarMensagemComAnexos({ destinos: para, cc, assunto, html, texto: corpo, remetente: enderecoRemetente(), responderPara: meuEmail || undefined });
    const resp = await fetch(`${GMAIL_UPLOAD_API}/users/me/messages/send?uploadType=media`, {
      method: 'POST', headers: { Authorization: `Bearer ${await driveToken()}`, 'Content-Type': 'message/rfc822' }, body: mime
    });
    const dados = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(`Gmail recusou o envio (${(dados.error && (dados.error.message || dados.error.status)) || `HTTP ${resp.status}`})`);
    registrarContatoProprietario(contrato, { modelo: b.modelo, meio: 'email', para: para.join(', '), resumo: assunto }, req.usuario);
    if (!contrato.get('proprietario.email')) contrato.set('proprietario.email', para[0]);
    await contrato.save();
    console.log(`✉️  mensagem ao proprietário de ${contrato.contrato} → ${para.join(', ')}`);
    res.json({ sucesso: true, contrato, para, cc });
  } catch (erro) {
    console.error('❌ e-mail ao proprietário:', erro.message);
    res.status(502).json({ sucesso: false, erro: erro.message });
  }
});

// ===== COMUNICAÇÃO COM O PROPRIETÁRIO PELA API DO WHATSAPP (V58) =====
// Quem dispara é a Isa (atendimento digital), fora do painel. O painel guarda os campos, a prévia, o status
// e o histórico. O token da Meta nunca passa por aqui (nem pelo navegador, nem pelo repositório).
const NUMERO_WHATSAPP_API = process.env.WHATSAPP_API_NUMERO || '(17) 3281-4600';
const TEMPLATE_COMUNICADO = { nome: 'aviso_desocupacao_proprietario', idioma: 'pt_BR', categoria: 'UTILITY', botoes: ['Autorizo anunciar', 'Quero ajustar o valor', 'Falar com a equipe'] };
const MARCOS_PROPRIETARIO = {
  comunicado: 'Comunicado de desocupação',
  vistoria: 'Chaves recebidas / resultado da vistoria',
  anuncio: 'Anúncio ativado para nova locação',
  visita: 'Visita realizada / proposta recebida'
};
const CANAIS_MARCO = { 'whatsapp-api': 'WhatsApp API', whatsapp: 'WhatsApp', email: 'e-mail', telefone: 'ligação', manual: 'outro meio' };
const RESPOSTAS_BOTAO = { 'autorizo anunciar': 'autorizado', 'quero ajustar o valor': 'quer_ajustar_valor', 'falar com a equipe': 'falar_com_equipe' };
const MODELO_API_PADRAO = [
  'Olá, {{1}}! Aqui é da Imobiliária Integrativa.',
  '',
  'O locatário do imóvel {{2}} ({{3}}) comunicou a desocupação, com entrega das chaves prevista para {{4}}. Nossa equipe já está trabalhando na nova locação.',
  '',
  'Último aluguel: {{5}}',
  'Encargos: {{6}}',
  'Novo aluguel sugerido: {{7}}',
  '',
  'Podemos anunciar o imóvel com esse valor?'
].join('\n');

// "17 99999-9999" -> "5517999999999" ('' se inválido)
function whatsappApi(v) {
  let d = String(v || '').replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) d = '55' + d;
  return /^55\d{10,11}$/.test(d) ? d : '';
}
function formatarWhatsapp(v) {
  const d = whatsappApi(v);
  if (!d) return String(v || '').trim();
  const n = d.slice(4);
  return `+55 (${d.slice(2, 4)}) ${n.length === 9 ? `${n.slice(0, 5)}-${n.slice(5)}` : `${n.slice(0, 4)}-${n.slice(4)}`}`;
}
function moedaBR(v) { return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' '); }
function dataBRCurta(d) { if (!d) return ''; const [a, m, dd] = diaGravado(d).split('-'); return `${dd}/${m}/${a}`; }
function dataHoraSP(d) {
  const t = new Date(d).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  const [data, hora] = t.split(/,?\s+/);
  return { data, hora };
}
function textoEncargos(r) {
  const p = [];
  if (Number(r.iptu) > 0) p.push(`IPTU ${moedaBR(r.iptu)}`);
  if (Number(r.condominio) > 0) p.push(`condomínio ${moedaBR(r.condominio)}`);
  return p.length ? p.join('; ') : 'sem IPTU/condomínio';
}
// Os 7 parâmetros do template, na ordem aprovada pela Meta, e o que falta para disparar
function parametrosComunicado(c) {
  const p = c.proprietario || {};
  const r = c.relocacao || {};
  const sugerido = Number(r.valorSugerido) > 0 ? r.valorSugerido : r.valorAnterior;
  const campos = [
    { n: 1, campo: 'nome', rotulo: 'Nome do proprietário', valor: p.nome || '' },
    { n: 2, campo: 'codigo', rotulo: 'Código do imóvel', valor: c.imovelCodigo || c.contrato || '' },
    { n: 3, campo: 'bairroCidade', rotulo: 'Bairro • Cidade', valor: c.bairro && c.cidade ? `${c.bairro} • ${c.cidade}` : '' },
    { n: 4, campo: 'entregaChaves', rotulo: 'Data prevista de entrega das chaves', valor: dataBRCurta(c.entregaChaves) },
    { n: 5, campo: 'ultimoAluguel', rotulo: 'Último aluguel', valor: Number(r.valorAnterior) > 0 ? moedaBR(r.valorAnterior) : '' },
    { n: 6, campo: 'encargos', rotulo: 'Encargos', valor: textoEncargos(r), opcional: true },
    { n: 7, campo: 'novoAluguel', rotulo: 'Novo aluguel sugerido', valor: Number(sugerido) > 0 ? moedaBR(sugerido) : '' }
  ];
  const para = whatsappApi(p.whatsapp);
  const faltando = campos.filter(x => !x.opcional && !x.valor).map(x => x.rotulo);
  if (!para) faltando.unshift('WhatsApp do proprietário');
  return { template: TEMPLATE_COMUNICADO, para, campos, parametros: campos.map(x => x.valor), faltando, pronto: !faltando.length };
}
function resumoEnvioMarco(c, marco, quando, canal, detalhe) {
  const { data, hora } = dataHoraSP(quando);
  const via = canal === 'whatsapp-api' ? `pela API do fixo ${NUMERO_WHATSAPP_API}` : `por ${CANAIS_MARCO[canal] || canal}`;
  if (marco === 'comunicado') {
    const v = Object.fromEntries(parametrosComunicado(c).campos.map(x => [x.campo, x.valor]));
    const p = c.proprietario || {};
    return `Comunicado de desocupação enviado ${via} em ${data} às ${hora} para ${v.nome || 'o proprietário'} (${formatarWhatsapp(p.whatsapp) || 'sem WhatsApp'}). Último aluguel ${v.ultimoAluguel || 'não informado'}, encargos ${v.encargos}, novo aluguel sugerido ${v.novoAluguel || 'não informado'}, chaves previstas para ${v.entregaChaves || 'data não informada'}.`;
  }
  let extra = detalhe ? ` ${detalhe}.` : '';
  if (marco === 'anuncio') {
    const r = c.relocacao || {};
    const valor = Number(r.valorAnuncio) > 0 ? r.valorAnuncio : r.valorSugerido;
    extra = `${Number(valor) > 0 ? ` Valor ${moedaBR(valor)}.` : ''}${r.linkAnuncio ? ` Anúncio: ${r.linkAnuncio}` : ''}${extra}`;
  }
  return `${MARCOS_PROPRIETARIO[marco]}: informado ao proprietário ${via} em ${data} às ${hora}.${extra}`;
}
function normalizarResposta(t) {
  return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
function dataInformadaOuAgora(v) {
  const d = v ? new Date(v) : null;
  return d && !isNaN(d) && d.getTime() <= Date.now() + 5 * 60000 ? d : new Date();
}
function pegarMarco(req, res) {
  const marco = req.params.marco;
  if (!MARCOS_PROPRIETARIO[marco]) { res.status(400).json({ sucesso: false, erro: 'Marco inválido (use comunicado, vistoria, anuncio ou visita)' }); return null; }
  return marco;
}

// Modelo do texto aprovado na Meta (só para a prévia no painel; quem dispara é a Isa)
app.get('/api/config/modelo-api-proprietario', async (req, res) => {
  try {
    const c = await Config.findOne({ chave: 'modeloApiProprietario' });
    res.json({ sucesso: true, texto: (c && c.valor) || MODELO_API_PADRAO, padrao: MODELO_API_PADRAO, template: TEMPLATE_COMUNICADO, numero: NUMERO_WHATSAPP_API });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});
app.put('/api/config/modelo-api-proprietario', exigirAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    if (b.restaurar) { await salvarConfig('modeloApiProprietario', ''); return res.json({ sucesso: true, texto: MODELO_API_PADRAO }); }
    const texto = String(b.texto || '').trim().slice(0, 2000);
    if (!texto) return res.status(400).json({ sucesso: false, erro: 'Informe o texto do modelo' });
    await salvarConfig('modeloApiProprietario', texto);
    res.json({ sucesso: true, texto });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// Parâmetros do comunicado de um contrato (para a Isa disparar ou para conferência)
app.get('/api/contracts/:id/proprietario/comunicado', async (req, res) => {
  try {
    const c = await Contract.findById(req.params.id);
    if (!c) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    res.json({ sucesso: true, id: String(c._id), contrato: c.contrato, marco: (c.marcosProprietario && c.marcosProprietario.comunicado) || { status: 'nao_enviado' }, ...parametrosComunicado(c) });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// Desocupações comunicadas cujo proprietário ainda não recebeu o comunicado (fila da Isa)
app.get('/api/proprietario/comunicados/pendentes', async (req, res) => {
  try {
    const lista = (await Contract.find()).filter(c => c.finalizado !== 'sim' && c.comunicacaoInquilino && c.tipoDesocupacao !== 'despejo'
      && !(c.marcosProprietario && c.marcosProprietario.comunicado && c.marcosProprietario.comunicado.status && c.marcosProprietario.comunicado.status !== 'nao_enviado'));
    res.json({ sucesso: true, total: lista.length, contratos: lista.map(c => ({ id: String(c._id), contrato: c.contrato, endereco: c.endereco, comunicadoEm: c.comunicacaoInquilino, ...parametrosComunicado(c) })) });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// Registra o envio de um marco (pela Isa/API ou por outro meio) e lança no histórico
app.post('/api/contracts/:id/proprietario/marcos/:marco/envio', async (req, res) => {
  try {
    const marco = pegarMarco(req, res); if (!marco) return;
    const c = await Contract.findById(req.params.id);
    if (!c) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const canal = b.canal || 'whatsapp-api';
    if (!CANAIS_MARCO[canal]) return res.status(400).json({ sucesso: false, erro: 'Canal inválido' });
    if (marco === 'comunicado' && canal === 'whatsapp-api') {
      const pc = parametrosComunicado(c);
      if (!pc.pronto) return res.status(400).json({ sucesso: false, erro: `Faltam dados para o comunicado: ${pc.faltando.join(', ')}`, faltando: pc.faltando });
    }
    const quando = dataInformadaOuAgora(b.enviadoEm);
    const detalhe = textoLimpo(b.detalhe, 300);
    c.set(`marcosProprietario.${marco}`, {
      status: 'enviado', canal, enviadoEm: quando, enviadoPor: req.usuario.nome, detalhe: detalhe || undefined,
      atualizadoEm: new Date(), atualizadoPor: req.usuario.nome
    });
    const para = canal === 'email' ? (c.get('proprietario.email') || '') : formatarWhatsapp(c.get('proprietario.whatsapp'));
    registrarContatoProprietario(c, { modelo: marco, meio: canal, para, resumo: resumoEnvioMarco(c, marco, quando, canal, detalhe) }, req.usuario);
    c.contatosProprietario[c.contatosProprietario.length - 1].data = quando;
    await c.save();
    res.json({ sucesso: true, contrato: c });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// Registra a resposta do proprietário (botão tocado ou texto livre)
app.post('/api/contracts/:id/proprietario/marcos/:marco/resposta', async (req, res) => {
  try {
    const marco = pegarMarco(req, res); if (!marco) return;
    const c = await Contract.findById(req.params.id);
    if (!c) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const texto = textoLimpo(b.resposta, 1000);
    if (!texto) return res.status(400).json({ sucesso: false, erro: 'Informe a resposta do proprietário' });
    const canal = b.canal && CANAIS_MARCO[b.canal] ? b.canal : 'whatsapp-api';
    const quando = dataInformadaOuAgora(b.respondidoEm);
    // No comunicado, texto livre também pede atenção da equipe
    const status = marco === 'comunicado' ? (RESPOSTAS_BOTAO[normalizarResposta(texto)] || 'falar_com_equipe') : 'respondido';
    const antes = (c.marcosProprietario && c.marcosProprietario[marco] && c.marcosProprietario[marco].toObject ? c.marcosProprietario[marco].toObject() : (c.marcosProprietario && c.marcosProprietario[marco])) || {};
    c.set(`marcosProprietario.${marco}`, {
      ...antes, status, respostaEm: quando, respostaTexto: texto, respostaPor: req.usuario.nome,
      atualizadoEm: new Date(), atualizadoPor: req.usuario.nome
    });
    if (marco === 'comunicado') {
      if (status === 'autorizado') c.set('relocacao.autorizaDivulgacao', 'sim');
      if (status === 'quer_ajustar_valor') c.set('relocacao.manterValor', 'ajustar');
      if (status !== 'falar_com_equipe') { c.set('relocacao.respondidoEm', quando); c.set('relocacao.usuario', req.usuario.nome); }
    }
    const { data, hora } = dataHoraSP(quando);
    registrarContatoProprietario(c, { modelo: marco, meio: canal, para: '', resumo: `Resposta do proprietário (${MARCOS_PROPRIETARIO[marco].toLowerCase()}) em ${data} às ${hora}: "${texto}"` }, req.usuario);
    c.contatosProprietario[c.contatosProprietario.length - 1].data = quando;
    await c.save();
    res.json({ sucesso: true, contrato: c, status });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// Reabre um marco registrado por engano (o histórico é mantido e ganha um registro do ajuste)
app.post('/api/contracts/:id/proprietario/marcos/:marco/desfazer', async (req, res) => {
  try {
    const marco = pegarMarco(req, res); if (!marco) return;
    const c = await Contract.findById(req.params.id);
    if (!c) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    c.set(`marcosProprietario.${marco}`, { status: 'nao_enviado', atualizadoEm: new Date(), atualizadoPor: req.usuario.nome });
    registrarContatoProprietario(c, { modelo: marco, meio: 'manual', resumo: `Registro do marco "${MARCOS_PROPRIETARIO[marco]}" desfeito (o histórico anterior foi mantido).` }, req.usuario);
    await c.save();
    res.json({ sucesso: true, contrato: c });
  } catch (erro) { res.status(500).json({ sucesso: false, erro: erro.message }); }
});

// ===== PROGRAMAÇÃO DO PAGAMENTO DA MÃO DE OBRA (V55) =====
// Substitui as parcelas em aberto; as já pagas ficam como estão
app.put('/api/repairs/:contractId/:reparoId/parcelas', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.contractId);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const reparo = contrato.reparos.id(req.params.reparoId);
    if (!reparo) return res.status(404).json({ sucesso: false, erro: 'Reparo não encontrado' });
    const b = req.body || {};
    if (b.condicao && !['conclusao', 'sinal', 'data', 'parcelas'].includes(b.condicao)) return res.status(400).json({ sucesso: false, erro: 'Condição de pagamento inválida' });
    const novas = Array.isArray(b.parcelas) ? b.parcelas : [];
    if (novas.length > 24) return res.status(400).json({ sucesso: false, erro: 'No máximo 24 parcelas' });
    const limpas = [];
    for (const [i, p] of novas.entries()) {
      const valor = Number(p.valor);
      if (!(valor > 0)) return res.status(400).json({ sucesso: false, erro: `Parcela ${i + 1}: informe o valor` });
      const naConclusao = !!p.naConclusao;
      const vencimento = dataOuNada(p.vencimento);
      if (!naConclusao && !vencimento) return res.status(400).json({ sucesso: false, erro: `Parcela ${i + 1}: informe o vencimento` });
      limpas.push({ descricao: String(p.descricao || `Parcela ${i + 1}`).trim().slice(0, 80), vencimento: vencimento || undefined, valor: Math.round(valor * 100) / 100, naConclusao });
    }
    const pagas = (reparo.parcelas || []).filter(p => p.pagamentoId);
    reparo.parcelas = [...pagas.map(p => p.toObject()), ...limpas];
    reparo.condicaoPagamento = b.condicao || null;
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Agenda de pagamentos (parcelas da mão de obra e materiais comprados) que ainda não foram pagos
function agendaPagamentos(contratos, hoje) {
  const itens = [];
  for (const c of contratos) {
    for (const r of (c.reparos || [])) {
      for (const p of (r.parcelas || [])) {
        if (p.pagamentoId) continue;
        const liberada = !p.naConclusao || r.status === 'CONCLUIDO';
        if (!liberada) continue; // aguardando a conclusão do serviço
        const dia = p.vencimento ? diaGravado(p.vencimento) : (r.dataConclusao ? diaGravado(r.dataConclusao) : hoje);
        itens.push({ c, tipo: 'Mão de obra', favorecido: r.prestadorNome || '-', descricao: `${r.descricao || 'Serviço'} · ${p.descricao || ''}`, valor: Number(p.valor) || 0, dia, atraso: diasEntre(dia, hoje) });
      }
    }
    for (const a of (c.autorizacoesCompra || [])) {
      if (a.situacao !== 'utilizada' || a.pagoEm || !a.vencimento) continue;
      const dia = diaGravado(a.vencimento);
      itens.push({ c, tipo: 'Material', favorecido: a.pagamento === 'reembolso' ? `${a.retiradoPor} (reembolso)` : a.estabelecimento, descricao: `${a.numero}${a.notaNumero ? ` · NF ${a.notaNumero}` : ''}`, valor: Number(a.valorNota) || 0, dia, atraso: diasEntre(dia, hoje) });
    }
  }
  return itens.sort((x, y) => x.dia.localeCompare(y.dia));
}

// ===== MATERIAIS E AUTORIZAÇÕES DE COMPRA (V51) =====
const PAGAMENTO_COMPRA = ['faturado', 'reembolso', 'imobiliaria'];
const textoLimpo = (v, max = 200) => String(v || '').trim().slice(0, max);
const valorOuNada = v => (Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : undefined);

app.post('/api/contracts/:id/materiais', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const descricao = textoLimpo(b.descricao, 200);
    if (!descricao) return res.status(400).json({ sucesso: false, erro: 'Descreva o material' });
    contrato.materiais.push({ descricao, quantidade: Number(b.quantidade) > 0 ? Number(b.quantidade) : 1, unidade: textoLimpo(b.unidade, 20) || 'un', valorEstimado: valorOuNada(b.valorEstimado) });
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.delete('/api/contracts/:id/materiais/:mid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const mat = contrato.materiais.id(req.params.mid);
    if (!mat) return res.status(404).json({ sucesso: false, erro: 'Material não encontrado' });
    const aut = mat.autorizacaoId && contrato.autorizacoesCompra.id(mat.autorizacaoId);
    if (aut && aut.situacao !== 'cancelada') return res.status(400).json({ sucesso: false, erro: `Este material está na autorização ${aut.numero}. Cancele a autorização antes.` });
    mat.deleteOne();
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// ===== FORNECEDORES E COTAÇÕES (V54) =====
const MIN_COTACOES = 3;
function dadosFornecedor(b) {
  return {
    nome: textoLimpo(b.nome, 150),
    documento: textoLimpo(b.documento, 20),
    whatsapp: textoLimpo(b.whatsapp, 25),
    email: textoLimpo(b.email, 120),
    contato: textoLimpo(b.contato, 100),
    cidade: textoLimpo(b.cidade, 80),
    observacao: textoLimpo(b.observacao, 300)
  };
}

app.get('/api/fornecedores', async (req, res) => {
  try {
    const lista = await Fornecedor.find(req.query.todos ? {} : { ativo: true }).sort({ nome: 1 }).lean();
    res.json({ sucesso: true, fornecedores: lista });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.post('/api/fornecedores', async (req, res) => {
  try {
    const d = dadosFornecedor(req.body || {});
    if (!d.nome) return res.status(400).json({ sucesso: false, erro: 'Informe o nome do fornecedor' });
    const f = await new Fornecedor(d).save();
    res.status(201).json({ sucesso: true, fornecedor: f });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.put('/api/fornecedores/:fid', async (req, res) => {
  try {
    const f = await Fornecedor.findById(req.params.fid);
    if (!f) return res.status(404).json({ sucesso: false, erro: 'Fornecedor não encontrado' });
    const b = req.body || {};
    const d = dadosFornecedor({ ...f.toObject(), ...b });
    if (!d.nome) return res.status(400).json({ sucesso: false, erro: 'Informe o nome do fornecedor' });
    Object.assign(f, d);
    if (b.ativo !== undefined) f.ativo = !!b.ativo;
    await f.save();
    res.json({ sucesso: true, fornecedor: f });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Próximo número de um documento no ano (AC-2026-0001, COT-2026-0001), olhando todos os contratos
async function proximoNumero(sigla, campo) {
  const ano = new Date().getFullYear();
  const prefixo = `${sigla}-${ano}-`;
  const docs = await Contract.find({ [`${campo}.numero`]: { $regex: `^${prefixo}` } }, `${campo}.numero`).lean();
  let maior = 0;
  docs.forEach(d => (d[campo] || []).forEach(a => {
    if (a.numero && a.numero.startsWith(prefixo)) maior = Math.max(maior, Number(a.numero.slice(prefixo.length)) || 0);
  }));
  return `${prefixo}${String(maior + 1).padStart(4, '0')}`;
}

// Fornecedores ativos escolhidos (lista de ids) -> convidados da cotação
async function convidadosDe(ids) {
  const lista = Array.isArray(ids) ? [...new Set(ids.map(String))] : [];
  const out = [];
  for (const id of lista) {
    const f = await Fornecedor.findById(id).catch(() => null);
    if (f && f.ativo !== false) out.push({ fornecedorId: String(f._id), nome: f.nome });
  }
  return out;
}

app.post('/api/contracts/:id/cotacoes', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    const ids = Array.isArray(b.materiais) ? b.materiais.map(String) : [];
    const mats = ids.map(id => contrato.materiais.id(id)).filter(Boolean);
    if (!mats.length) return res.status(400).json({ sucesso: false, erro: 'Escolha ao menos um material' });
    const prazo = dataOuNada(b.prazoResposta);
    contrato.cotacoes.push({
      numero: await proximoNumero('COT', 'cotacoes'),
      data: new Date(),
      itens: mats.map(m => ({ materialId: String(m._id), descricao: m.descricao, quantidade: m.quantidade, unidade: m.unidade })),
      prazoResposta: prazo || undefined,
      convidados: await convidadosDe(b.fornecedores),
      observacao: textoLimpo(b.observacao, 300),
      usuario: req.usuario ? req.usuario.nome : ''
    });
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato, cotacao: contrato.cotacoes[contrato.cotacoes.length - 1] });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.put('/api/contracts/:id/cotacoes/:cid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const cot = contrato.cotacoes.id(req.params.cid);
    if (!cot) return res.status(404).json({ sucesso: false, erro: 'Cotação não encontrada' });
    const b = req.body || {};
    if (b.situacao !== undefined) {
      if (!['aberta', 'cancelada'].includes(b.situacao)) return res.status(400).json({ sucesso: false, erro: 'Situação inválida' });
      cot.situacao = b.situacao;
    }
    if (b.prazoResposta !== undefined) cot.prazoResposta = dataOuNada(b.prazoResposta) || undefined;
    if (b.observacao !== undefined) cot.observacao = textoLimpo(b.observacao, 300);
    // V54.2: incluir / retirar fornecedor convidado e marcar o envio do pedido
    if (b.convidar) {
      const novos = await convidadosDe([b.convidar]);
      novos.forEach(n => { if (!cot.convidados.some(x => x.fornecedorId === n.fornecedorId)) cot.convidados.push(n); });
    }
    if (b.retirar) {
      if (cot.respostas.some(r => r.fornecedorId === String(b.retirar))) return res.status(400).json({ sucesso: false, erro: 'Este fornecedor já respondeu; exclua a resposta antes' });
      const x = cot.convidados.find(c => c.fornecedorId === String(b.retirar));
      if (x) x.deleteOne();
    }
    if (b.enviado && b.enviado.fornecedorId) {
      const x = cot.convidados.find(c => c.fornecedorId === String(b.enviado.fornecedorId));
      if (x) { x.enviadoEm = new Date(); x.meio = ['whatsapp', 'email', 'impresso'].includes(b.enviado.meio) ? b.enviado.meio : 'outro'; }
    }
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Resposta de um fornecedor (lançar de novo o mesmo fornecedor substitui a resposta anterior)
app.post('/api/contracts/:id/cotacoes/:cid/respostas', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const cot = contrato.cotacoes.id(req.params.cid);
    if (!cot) return res.status(404).json({ sucesso: false, erro: 'Cotação não encontrada' });
    if (cot.situacao === 'cancelada') return res.status(400).json({ sucesso: false, erro: 'Cotação cancelada' });
    const b = req.body || {};
    const forn = b.fornecedorId ? await Fornecedor.findById(String(b.fornecedorId)) : null;
    if (!forn) return res.status(400).json({ sucesso: false, erro: 'Escolha o fornecedor (cadastre-o antes, se for novo)' });
    const valores = b.precos && typeof b.precos === 'object' ? b.precos : {};
    const marcas = b.marcas && typeof b.marcas === 'object' ? b.marcas : {};
    const precos = cot.itens.map(it => ({ materialId: it.materialId, valorUnitario: valorOuNada(valores[it.materialId]), marca: textoLimpo(marcas[it.materialId], 60) || undefined })).filter(p => p.valorUnitario);
    if (!precos.length) return res.status(400).json({ sucesso: false, erro: 'Informe o preço de ao menos um item' });
    const resposta = {
      fornecedorId: String(forn._id), fornecedorNome: forn.nome, fornecedorDocumento: forn.documento || '',
      precos, frete: valorOuNada(b.frete), prazoEntrega: textoLimpo(b.prazoEntrega, 80), condicoes: textoLimpo(b.condicoes, 150),
      usuario: req.usuario ? req.usuario.nome : '', respondidoEm: new Date()
    };
    if (!cot.convidados.some(x => x.fornecedorId === resposta.fornecedorId)) cot.convidados.push({ fornecedorId: resposta.fornecedorId, nome: forn.nome }); // V54.2
    const anterior = cot.respostas.find(r => r.fornecedorId === resposta.fornecedorId);
    if (anterior) anterior.deleteOne();
    cot.respostas.push(resposta);
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.delete('/api/contracts/:id/cotacoes/:cid/respostas/:rid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const cot = contrato.cotacoes.id(req.params.cid);
    const resp = cot && cot.respostas.id(req.params.rid);
    if (!resp) return res.status(404).json({ sucesso: false, erro: 'Resposta não encontrada' });
    const usada = contrato.autorizacoesCompra.some(a => a.cotacaoId === String(cot._id) && a.fornecedorId === resp.fornecedorId && a.situacao !== 'cancelada');
    if (usada) return res.status(400).json({ sucesso: false, erro: 'Já há autorização emitida para este fornecedor. Cancele a autorização antes.' });
    resp.deleteOne();
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

app.post('/api/contracts/:id/autorizacoes', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const b = req.body || {};
    // V54: emitida a partir de uma cotação: loja e preços vêm da resposta do fornecedor escolhido
    let cot = null, resp = null;
    if (b.cotacaoId) {
      cot = contrato.cotacoes.id(String(b.cotacaoId));
      if (!cot || cot.situacao === 'cancelada') return res.status(400).json({ sucesso: false, erro: 'Cotação não encontrada ou cancelada' });
      resp = cot.respostas.find(r => r.fornecedorId === String(b.fornecedorId || ''));
      if (!resp) return res.status(400).json({ sucesso: false, erro: 'Este fornecedor não respondeu a cotação' });
      if (cot.respostas.length < MIN_COTACOES && !textoLimpo(b.justificativa, 300)) {
        return res.status(400).json({ sucesso: false, erro: `A cotação tem ${cot.respostas.length} resposta(s); o mínimo é ${MIN_COTACOES}. Informe a justificativa.` });
      }
      b.estabelecimento = resp.fornecedorNome;
      b.estabelecimentoDocumento = resp.fornecedorDocumento;
      b.valores = {};
      b.marcasCotadas = {};
      resp.precos.forEach(p => { b.valores[p.materialId] = p.valorUnitario; if (p.marca) b.marcasCotadas[p.materialId] = p.marca; });
    }
    const estabelecimento = textoLimpo(b.estabelecimento, 150);
    const retiradoPor = textoLimpo(b.retiradoPor, 120);
    if (!estabelecimento) return res.status(400).json({ sucesso: false, erro: 'Informe o estabelecimento' });
    if (!retiradoPor) return res.status(400).json({ sucesso: false, erro: 'Informe quem vai retirar o material' });
    const ids = Array.isArray(b.materiais) ? b.materiais.map(String) : [];
    const mats = ids.map(id => contrato.materiais.id(id)).filter(Boolean);
    if (!mats.length) return res.status(400).json({ sucesso: false, erro: 'Escolha ao menos um material' });
    const ocupado = mats.find(m => m.autorizacaoId && (contrato.autorizacoesCompra.id(m.autorizacaoId) || {}).situacao !== 'cancelada');
    if (ocupado) return res.status(400).json({ sucesso: false, erro: `"${ocupado.descricao}" já está em outra autorização` });
    if (cot) {
      const fora = mats.find(m => !cot.itens.some(it => it.materialId === String(m._id)));
      if (fora) return res.status(400).json({ sucesso: false, erro: `"${fora.descricao}" não está nesta cotação` });
      const semPreco = mats.find(m => !(b.valores[String(m._id)] > 0));
      if (semPreco) return res.status(400).json({ sucesso: false, erro: `${resp.fornecedorNome} não cotou "${semPreco.descricao}"` });
    }
    // V51.2: valor cotado de cada item (por unidade); sem cotação, usa o valor estimado do material
    const valores = b.valores && typeof b.valores === 'object' ? b.valores : {};
    const cotado = m => (valores[String(m._id)] !== undefined && valores[String(m._id)] !== '' ? valorOuNada(valores[String(m._id)]) : valorOuNada(m.valorEstimado));
    const estimado = mats.reduce((s, m) => s + (cotado(m) || 0) * (Number(m.quantidade) || 1), 0);
    contrato.autorizacoesCompra.push({
      numero: await proximoNumero('AC', 'autorizacoesCompra'),
      data: new Date(),
      estabelecimento,
      estabelecimentoDocumento: textoLimpo(b.estabelecimentoDocumento, 20),
      retiradoPor,
      retiradoPorDocumento: textoLimpo(b.retiradoPorDocumento, 20),
      itens: mats.map(m => ({ descricao: m.descricao, quantidade: m.quantidade, unidade: m.unidade, valorUnitario: cotado(m), marca: (b.marcasCotadas || {})[String(m._id)] })),
      valorMaximo: valorOuNada(b.valorMaximo) || valorOuNada(estimado + (resp && resp.frete ? resp.frete : 0)),
      cotacaoId: cot ? String(cot._id) : undefined,
      cotacaoNumero: cot ? cot.numero : undefined,
      fornecedorId: resp ? resp.fornecedorId : undefined,
      frete: resp ? resp.frete : undefined,
      justificativa: cot && cot.respostas.length < MIN_COTACOES ? textoLimpo(b.justificativa, 300) : undefined,
      pagamento: PAGAMENTO_COMPRA.includes(b.pagamento) ? b.pagamento : 'faturado',
      observacao: textoLimpo(b.observacao, 300),
      usuario: req.usuario ? req.usuario.nome : ''
    });
    const aut = contrato.autorizacoesCompra[contrato.autorizacoesCompra.length - 1];
    mats.forEach(m => { m.autorizacaoId = String(aut._id); });
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.status(201).json({ sucesso: true, contrato, autorizacao: aut });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// Registrar a compra (valor da nota), o pagamento ou o cancelamento
app.put('/api/contracts/:id/autorizacoes/:aid', async (req, res) => {
  try {
    const contrato = await Contract.findById(req.params.id);
    if (!contrato) return res.status(404).json({ sucesso: false, erro: 'Não encontrado' });
    const aut = contrato.autorizacoesCompra.id(req.params.aid);
    if (!aut) return res.status(404).json({ sucesso: false, erro: 'Autorização não encontrada' });
    const b = req.body || {};
    if (b.situacao !== undefined && !['emitida', 'utilizada', 'cancelada'].includes(b.situacao)) return res.status(400).json({ sucesso: false, erro: 'Situação inválida' });
    const valorFinal = b.valorNota !== undefined ? valorOuNada(b.valorNota) : aut.valorNota;
    if ((b.situacao || aut.situacao) === 'utilizada' && !(valorFinal > 0)) return res.status(400).json({ sucesso: false, erro: 'Informe o valor da nota' });
    if (b.situacao !== undefined) {
      aut.situacao = b.situacao;
      if (b.situacao === 'cancelada') contrato.materiais.forEach(m => { if (m.autorizacaoId === String(aut._id)) m.autorizacaoId = undefined; });
    }
    if (b.valorNota !== undefined) aut.valorNota = valorOuNada(b.valorNota);
    if (b.notaNumero !== undefined) aut.notaNumero = textoLimpo(b.notaNumero, 40);
    if (b.compradoEm !== undefined) aut.compradoEm = dataOuNada(b.compradoEm) || undefined;
    if (b.pagoEm !== undefined) aut.pagoEm = dataOuNada(b.pagoEm) || undefined;
    if (b.vencimento !== undefined) aut.vencimento = dataOuNada(b.vencimento) || undefined; // V55
    if (b.formaPagamento !== undefined) aut.formaPagamento = FORMAS_PAGAMENTO.includes(b.formaPagamento) ? b.formaPagamento : null;
    contrato.dataAtualizacao = new Date();
    await contrato.save();
    res.json({ sucesso: true, contrato });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// SEED (somente administradores)
app.post('/api/seed', exigirAdmin, async (req, res) => {
  try {
    const existe = await Contract.findOne({ contrato: 'CA0535/1' });
    if (existe) return res.json({ sucesso: false, mensagem: 'Banco já populado' });

    const contratos = [
      { contrato: 'CA0535/1', locatario: 'Município de Olímpia', endereco: 'R. Conselheiro Antônio Prado 230', tipoDesocupacao: 'comum' },
      { contrato: 'CA1814/2', locatario: 'Andre Ruiz Spegiorin', endereco: 'Rua Ilda Carrara Canevarollo 205', tipoDesocupacao: 'comum' },
      { contrato: 'CA1374/3', locatario: 'Maria de Lourdes Barriento', endereco: 'Rua Expedicionário Lonildo Porcionato 42', tipoDesocupacao: 'comum' },
      { contrato: 'CA1979/1', locatario: 'Leonilda São Jose da Silva', endereco: 'Rua do Tico-tico 308', tipoDesocupacao: 'comum' },
      { contrato: 'CA1338/2', locatario: 'Richard Alexssander de Matos', endereco: 'Rua Paschoal Michelli 82', tipoDesocupacao: 'comum' },
      { contrato: 'AP0208/2', locatario: 'Aléxia Andreia Lomba', endereco: 'Alameda das Orquídeas 125, Apto 12', tipoDesocupacao: 'comum' },
      { contrato: 'CA2796/1', locatario: 'Olivia Aparecida Pimenta', endereco: 'Rua Adevar José de Castro 48', tipoDesocupacao: 'comum' },
      { contrato: 'CA2762/1', locatario: 'Daniel Costa Paraguassu', endereco: 'Rua Doutor Otávio Lopez Ferraz 622', tipoDesocupacao: 'comum' },
      { contrato: 'CA2902/1', locatario: 'Naila Aparecida de Sá Gimente', endereco: 'Rua Alexandre Bonini 85', tipoDesocupacao: 'comum' },
      { contrato: 'CA2458/1', locatario: 'Dionatan Vieira Costa', endereco: 'Rua Sebastião Marins 149', tipoDesocupacao: 'comum' }
    ];

    await Contract.insertMany(contratos);
    res.json({ sucesso: true, mensagem: '✅ Banco populado!' });
  } catch (erro) {
    res.status(500).json({ sucesso: false, erro: erro.message });
  }
});

// START
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`✅ Servidor V34-Login rodando na porta ${PORT}`);
});
