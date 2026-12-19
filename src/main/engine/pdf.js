'use strict';
// PDF no MINIME. O trabalho pesado (ler, desenhar página, comprimir, montar) roda em engine/pdf-worker.js,
// um processo separado; aqui ficam a fila de pedidos, as opções da tela e os nomes amigáveis.
//
//   PDF ──▶ PDF menor      as fotos de dentro são recomprimidas; nunca sai maior que o original
//   PDF ──▶ JPG, PNG...    cada página vira uma imagem (várias páginas: pasta com o nome do PDF)
//   imagem ──▶ PDF         uma página por imagem, ou todas juntas num PDF só
const path = require('node:path');
const { fork } = require('node:child_process');
const sharp = require('sharp');

sharp.cache(false);

// ---------- Processo do PDF ----------

let worker = null;
let idleTimer = null;
let seq = 0;
const waiting = new Map(); // id -> { resolve, reject, onProgress }

function startWorker() {
  if (worker) return worker;
  const script = path.join(__dirname, 'pdf-worker.js');
  let electron = null;
  try { electron = require('electron'); } catch {}
  let me = null;
  if (electron && electron.utilityProcess && typeof electron.utilityProcess.fork === 'function') {
    const w = electron.utilityProcess.fork(script, [], { serviceName: 'MINIME PDF', stdio: 'ignore' });
    me = { send: (m) => w.postMessage(m), kill: () => { try { w.kill(); } catch {} } };
    w.on('message', onMessage);
    w.on('exit', () => onExit(me));
  } else {
    // Testes fora do Electron (node puro). "advanced" leva os pixels da página sem virar texto.
    const w = fork(script, [], { stdio: 'ignore', serialization: 'advanced' });
    me = { send: (m) => w.send(m), kill: () => { try { w.kill('SIGKILL'); } catch {} } };
    w.on('message', onMessage);
    w.on('exit', () => onExit(me));
  }
  worker = me;
  return worker;
}

function onMessage(m) {
  const r = waiting.get(m.id);
  if (!r) return;
  if (m.progress !== undefined && !m.ok && !m.error) { if (r.onProgress) r.onProgress(m.progress, m); return; }
  waiting.delete(m.id);
  if (m.error) r.reject(Object.assign(new Error(friendly(m.code, m.error)), { code: m.code, cancelled: m.code === 'cancelled' }));
  else r.resolve(m);
  scheduleIdle();
}
// Só reage à saída do processo certo: o fechado por inatividade não derruba um novo que já começou.
function onExit(which) {
  if (worker && worker !== which) return;
  worker = null;
  for (const [, r] of waiting) r.reject(new Error('O leitor de PDF fechou no meio. Tente de novo.'));
  waiting.clear();
}
// Um minuto sem PDF: fecha o processo e devolve a memória.
function scheduleIdle() {
  clearTimeout(idleTimer);
  if (waiting.size) return;
  idleTimer = setTimeout(() => { if (worker && !waiting.size) { worker.kill(); worker = null; } }, 60000);
}
function killAll() { clearTimeout(idleTimer); if (worker) worker.kill(); worker = null; }

function call(cmd, payload = {}, { signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(Object.assign(new Error('Cancelado'), { cancelled: true }));
    const w = startWorker();
    clearTimeout(idleTimer);
    const id = ++seq;
    const onAbort = () => w.send({ cmd: 'cancel', id });
    const done = (fn) => (v) => { if (signal) signal.removeEventListener('abort', onAbort); fn(v); };
    waiting.set(id, { resolve: done(resolve), reject: done(reject), onProgress });
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    w.send({ cmd, id, ...payload });
  });
}

function friendly(code, msg) {
  switch (code) {
    case 'password': return 'PDF com senha. Abra num leitor de PDF, tire a senha e tente de novo.';
    case 'protected': return 'PDF protegido contra edição: dá pra converter em imagem, mas não comprimir.';
    case 'structure': return 'Não consegui reorganizar esse PDF pra comprimir. Ainda dá pra converter em imagem.';
    case 'corrupt': return 'PDF corrompido ou num formato que não consegui ler.';
    case 'empty': return 'Esse PDF não tem nenhuma página.';
    case 'cancelled': return 'Cancelado';
    default: return msg || 'Não consegui ler esse PDF.';
  }
}

// ---------- Opções da tela ----------

// Ajustes de PDF que a tela manda (settings.pdf), já no formato do processo do PDF.
function opts(s = {}) {
  const res = s.maxRes === 'original' || !s.maxRes ? 0 : Number(s.maxRes) || 0;
  return {
    lossless: s.objective === 'lossless',
    quality: Number.isFinite(Number(s.quality)) ? Number(s.quality) : 75,
    maxPx: s.objective === 'lossless' ? 0 : res,
    page: ['fit', 'a4', 'letter'].includes(s.page) ? s.page : 'fit',
  };
}
const DPI = [72, 150, 300];
const dpiOf = (s = {}) => (DPI.includes(Number(s.renderDpi)) ? Number(s.renderDpi) : 150);
const pagesWanted = (info, s = {}) => (s.pages === 'first' ? 1 : info.pages);

function capabilities(s = {}) {
  if (s.objective === 'lossless') return { slider: false, note: 'Sem perda, a qualidade das fotos não muda.' };
  return { slider: true, note: null };
}

// ---------- Leitura ----------

async function probe(file) {
  const r = await call('info', { file });
  return { pages: r.pages, width: r.width, height: r.height, hasAlpha: false, vector: true };
}

// Nome do papel pelo tamanho em pontos (A4, Carta...); senão, milímetros.
const PAPERS = [['A4', 595, 842], ['Carta', 612, 792], ['Ofício', 612, 1008], ['A3', 842, 1191], ['A5', 420, 595]];
function paperName(w, h) {
  const a = Math.min(w, h), b = Math.max(w, h);
  const p = PAPERS.find(([, x, y]) => Math.abs(a - x) <= 4 && Math.abs(b - y) <= 4);
  if (p) return p[0];
  const mm = (v) => Math.round((v / 72) * 25.4);
  return `${mm(w)} × ${mm(h)} mm`;
}

// Página desenhada em RGBA (fundo branco). Devolve a entrada que o image.js sabe codificar.
async function renderPage(file, index, dpi, { signal } = {}) {
  const r = await call('render', { file, page: index, scale: dpi / 72 }, { signal });
  const data = Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  return { raw: { width: r.width, height: r.height, channels: 4 }, data, opaque: true };
}

async function thumbnail(file, size = 160) {
  const info = await call('info', { file });
  const scale = Math.min(2, (size * 2) / Math.max(1, Math.min(info.width, info.height)));
  const r = await call('render', { file, page: 0, scale });
  // Capa do documento: corta do alto da página (onde fica o título), não do meio.
  return sharp(Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength), { raw: { width: r.width, height: r.height, channels: 4 } })
    .removeAlpha().resize(size, size, { fit: 'cover', position: 'top' }).webp({ quality: 72 }).toBuffer();
}

// ---------- Comprimir ----------

async function estimateCompress(file, s) {
  const r = await call('compress', { file, o: opts(s) });
  return { bytes: r.bytes, approx: !!r.approx, kept: !!r.kept };
}
async function compress(file, s, out, { signal, onProgress } = {}) {
  const r = await call('compress', { file, o: opts(s), out }, { signal, onProgress });
  return { bytes: r.bytes, kept: !!r.kept };
}

// ---------- Montar a partir de imagens ----------

// pages: [{ src, density }], src é um arquivo que o sharp abre (HEIC e RAW já decodificados).
async function build(pages, s, out, { signal, onProgress } = {}) {
  return call('build', { pages, o: opts(s), out }, { signal, onProgress });
}
// O "esqueleto" do PDF (catálogo, páginas, tabela de objetos) pesa uns 600 bytes, mais uns 150 por página.
const OVERHEAD = { base: 600, page: 150 };
async function pageBytes(src, density, s) {
  const r = await call('pageBytes', { src, density, o: opts(s) });
  return r.bytes + OVERHEAD.page;
}

module.exports = {
  probe, paperName, renderPage, thumbnail, estimateCompress, compress, build, pageBytes, capabilities,
  opts, dpiOf, pagesWanted, killAll, OVERHEAD, DPI,
};
