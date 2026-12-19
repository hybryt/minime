// Teste do motor sem interface: gera arquivos de exemplo, estima, converte e compara estimativa x real.
// Uso: node scripts/test-engine.mjs [pasta-de-trabalho]
import { createRequire } from 'node:module';
import { mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ff = require(join(ROOT, 'src/main/engine/ffmpeg.js'));
const jobs = require(join(ROOT, 'src/main/engine/jobs.js'));
const hwmod = require(join(ROOT, 'src/main/engine/hardware.js'));
const pdfEngine = require(join(ROOT, 'src/main/engine/pdf.js'));
const PL = require('pdf-lib');
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';

const WORK = process.argv[2] || join(os.tmpdir(), 'minime-test');
const FIX = join(WORK, 'in');
const OUT = join(WORK, 'out');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(FIX, { recursive: true });
mkdirSync(OUT, { recursive: true });

const FF = ff.ffmpegPath();
const gen = (name, args) => {
  const p = join(FIX, name);
  if (!existsSync(p)) execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args, p]);
  return p;
};

console.log('Gerando arquivos de teste em', FIX);
const files = [
  gen('foto.jpg', ['-f', 'lavfi', '-i', 'mandelbrot=s=4000x3000:end_pts=1', '-frames:v', '1', '-q:v', '2']),
  gen('logo.png', ['-f', 'lavfi', '-i', 'testsrc2=s=1200x800,format=rgba,geq=r=r(X\\,Y):g=g(X\\,Y):b=b(X\\,Y):a=if(lt(hypot(X-600\\,Y-400)\\,350)\\,255\\,0)', '-frames:v', '1']),
  gen('scan.bmp', ['-f', 'lavfi', '-i', 'testsrc2=s=1600x1200', '-frames:v', '1']),
  gen('clipe.mkv', ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=12', '-f', 'lavfi', '-i', 'sine=f=440:d=12',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '8M', '-c:a', 'aac', '-b:a', '192k']),
  gen('vertical.mov', ['-f', 'lavfi', '-i', 'testsrc2=s=1080x1920:r=30:d=6', '-f', 'lavfi', '-i', 'sine=f=220:d=6',
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '6M', '-c:a', 'aac']),
  gen('voz.wav', ['-f', 'lavfi', '-i', 'anoisesrc=d=30:c=pink:a=0.2', '-ac', '2', '-ar', '48000']),
  gen('musica.mp3', ['-f', 'lavfi', '-i', 'sine=f=330:d=25', '-ac', '2', '-b:a', '128k']),
];

// PDF de exemplo: foto grande, página só de texto e imagem com transparência.
async function genPdf(name) {
  const p = join(FIX, name);
  if (existsSync(p)) return p;
  const doc = await PL.PDFDocument.create();
  const font = await doc.embedFont(PL.StandardFonts.Helvetica);
  const jpg = await doc.embedJpg(readFileSync(files[0]));
  const png = await doc.embedPng(readFileSync(files[1]));
  const a4 = [595.28, 841.89];
  let pg = doc.addPage(a4);
  pg.drawImage(jpg, { x: 40, y: 300, width: 515, height: 386 });
  pg.drawText('MINIME teste de PDF', { x: 40, y: 760, size: 28, font });
  pg = doc.addPage(a4);
  for (let i = 0; i < 40; i++) pg.drawText(`Linha ${i + 1}: texto de exemplo pra conferir nitidez.`, { x: 40, y: 800 - i * 19, size: 12, font });
  pg = doc.addPage(a4);
  pg.drawRectangle({ x: 0, y: 0, width: a4[0], height: a4[1], color: PL.rgb(0.9, 0.95, 1) });
  pg.drawImage(png, { x: 60, y: 300, width: 480, height: 320 });
  writeFileSync(p, await doc.save());
  return p;
}
files.push(await genPdf('amostra.pdf'));

const hw = await hwmod.detect(null);
console.log('Hardware:', JSON.stringify(hw));
jobs.setHardware(hw);

const list = await jobs.addPaths(files);
for (const it of list) console.log(`  ${it.ok ? 'ok ' : 'ERR'} ${it.name.padEnd(14)} ${it.category.padEnd(6)} ${it.meta} ${it.error || ''}`);

const settings = {
  image: { objective: 'balanced', quality: 80, resize: 'original', stripMetadata: true },
  video: { objective: 'balanced', quality: 60, resolution: 'original', engine: 'auto', codec: 'h264' },
  audio: { quality: 57, background: 'wave' },
  pdf: { objective: 'balanced', quality: 75, maxRes: 2339, page: 'fit', merge: false, renderDpi: 150, pages: 'all' },
};
const byName = Object.fromEntries(list.map((i) => [i.name, i]));
const plan = [
  ['foto.jpg', 'webp'], ['foto.jpg', 'avif'], ['foto.jpg', 'png'], ['foto.jpg', 'jpg'], ['logo.png', 'jpg'],
  ['logo.png', 'ico'], ['logo.png', 'webp'], ['scan.bmp', 'png'], ['foto.jpg', 'bmp'], ['foto.jpg', 'tiff'],
  ['clipe.mkv', 'mp4'], ['clipe.mkv', 'avi'], ['clipe.mkv', 'webm'], ['clipe.mkv', 'gif'], ['clipe.mkv', 'mp3'],
  ['vertical.mov', 'mp4'], ['voz.wav', 'mp3'], ['voz.wav', 'flac'], ['musica.mp3', 'wav'], ['musica.mp3', 'mp4'], ['musica.mp3', 'opus'],
  ['amostra.pdf', 'pdf'], ['amostra.pdf', 'jpg'], ['amostra.pdf', 'png'], ['amostra.pdf', 'webp'],
  ['foto.jpg', 'pdf'], ['logo.png', 'pdf'], ['scan.bmp', 'pdf'],
];
const jobsList = plan.map(([n, t]) => ({ id: byName[n].id, target: t, label: `${n} > ${t}` }));

// Converte em lotes por destino diferente da mesma origem (a fila aceita qualquer mistura).
// A estimativa é por item (na tela cada arquivo tem um destino), então estima job a job.
const est = {};
for (const j of jobsList) est[j.label] = (await jobs.estimate([j], settings))[j.id];
const results = {};
const t0 = Date.now();
for (const j of jobsList) {
  // um job por vez aqui só pra facilitar a leitura do relatório
  await jobs.convertAll([j], settings, { mode: 'folder', folder: OUT }, (ev) => {
    if (ev.status === 'done' || ev.status === 'error') results[j.label] = ev;
  });
}
console.log(`\nConversões em ${((Date.now() - t0) / 1000).toFixed(1)} s`);
const mb = (b) => (b / 1e6).toFixed(2).padStart(7);
console.log('arquivo > destino          origem   estimado     real   erro');
for (const j of jobsList) {
  const it = list.find((i) => i.id === j.id);
  const e = est[j.label] || {};
  const r = results[j.label] || {};
  if (r.status === 'error') { console.log(`${j.label.padEnd(24)} ERRO: ${r.error}`); continue; }
  const err = r.outSize && e.bytes ? `${(((e.bytes - r.outSize) / r.outSize) * 100).toFixed(0)}%` : '-';
  console.log(`${j.label.padEnd(24)} ${mb(it.size)} ${mb(e.bytes || 0)} ${mb(r.outSize || 0)}  ${err.padStart(5)}  ${e.detail ? JSON.stringify(e.detail) : ''}`);
}

// PDF: páginas numa pasta, "só a 1ª página" num arquivo e várias imagens juntas num PDF só.
let fail = 0;
const check = (ok, msg) => { console.log(`${ok ? 'ok ' : 'ERR'} ${msg}`); if (!ok) fail++; };
const pagesDir = results['amostra.pdf > jpg'] && results['amostra.pdf > jpg'].outPath;
check(pagesDir && statSync(pagesDir).isDirectory() && readdirSync(pagesDir).length === 3, `PDF > JPG gera pasta com 3 páginas (${pagesDir && readdirSync(pagesDir).join(', ')})`);
const firstOnly = { ...settings, pdf: { ...settings.pdf, pages: 'first' } };
const pdfId = byName['amostra.pdf'].id;
let ev1 = null;
await jobs.convertAll([{ id: pdfId, target: 'png' }], firstOnly, { mode: 'folder', folder: OUT }, (ev) => { if (ev.status === 'done' || ev.status === 'error') ev1 = ev; });
check(ev1 && ev1.status === 'done' && ev1.outPath.endsWith('.png') && statSync(ev1.outPath).isFile(), `Só a 1ª página vira um arquivo (${ev1 && (ev1.outPath || ev1.error)})`);
const merged = { ...settings, pdf: { ...settings.pdf, merge: true } };
const mergeJobs = ['scan.bmp', 'foto.jpg', 'logo.png'].map((n) => ({ id: byName[n].id, target: 'pdf' }));
const evs = {};
await jobs.convertAll(mergeJobs, merged, { mode: 'folder', folder: OUT }, (ev) => { if (ev.status === 'done' || ev.status === 'error') evs[ev.id] = ev; });
const outs = new Set(Object.values(evs).map((e) => e.outPath));
const one = [...outs][0];
const info = one ? await pdfEngine.probe(one) : null;
check(outs.size === 1 && info && info.pages === 3, `Juntar 3 imagens num PDF só (${one} · ${info && info.pages} páginas)`);
const parts = Object.values(evs).reduce((a, e) => a + (e.outSize || 0), 0);
check(one && Math.abs(parts - statSync(one).size) <= 3, `Soma das partes bate com o arquivo (${parts} x ${one && statSync(one).size})`);
const est2 = (await jobs.estimate([{ id: pdfId, target: 'pdf' }], settings))[pdfId];
check(est2 && est2.bytes > 0, `Estimativa do PDF comprimido (${est2 && est2.bytes} bytes)`);

pdfEngine.killAll();
console.log(fail ? `\n${fail} verificação(ões) de PDF falharam.` : '\nPDF: tudo certo.');
if (fail) process.exitCode = 1;
