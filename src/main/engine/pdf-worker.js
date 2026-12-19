'use strict';
// Processo separado dos PDFs: abre e desenha as páginas com o PDFium (o mesmo motor de PDF do Chrome, em
// WebAssembly), comprime e monta PDF com o pdf-lib. Fica fora do processo principal: PDF de 300 páginas
// não trava a janela e arquivo quebrado não derruba o app. Atende um pedido por vez, na ordem de chegada.
//
// Pedidos (cada um com id): info, render, compress, build, pageBytes, cancel.
const fs = require('node:fs');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const sharp = require('sharp');
const PL = require('pdf-lib');

sharp.cache(false);
const inflate = promisify(zlib.inflate);

const port = process.parentPort || null;
const send = (m) => (port ? port.postMessage(m) : process.send(m));
const onMessage = (fn) => (port ? port.on('message', (e) => fn(e.data)) : process.on('message', fn));

const cancelled = new Set();
const coded = (code, msg) => Object.assign(new Error(msg || code), { code });
function check(id) { if (cancelled.has(id)) throw coded('cancelled', 'Cancelado'); }

// ---------- PDFium: abrir e desenhar ----------

let libP = null;
function library() {
  if (!libP) {
    const { PDFiumLibrary } = require('@hyzyla/pdfium');
    libP = PDFiumLibrary.init().catch((e) => { libP = null; throw e; });
  }
  return libP;
}

// Os 2 últimos PDFs ficam abertos: converter página por página não relê o arquivo a cada uma.
const docs = new Map(); // chave -> documento do PDFium
async function openDoc(file) {
  const st = await fs.promises.stat(file);
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (docs.has(key)) { const d = docs.get(key); docs.delete(key); docs.set(key, d); return d; }
  const lib = await library();
  let doc;
  try { doc = await lib.loadDocument(new Uint8Array(await fs.promises.readFile(file))); } catch (e) {
    const m = String((e && e.message) || e);
    if (/password/i.test(m)) throw coded('password');
    throw coded('corrupt', m);
  }
  docs.set(key, doc);
  while (docs.size > 2) {
    const [k, d] = docs.entries().next().value;
    docs.delete(k);
    try { d.destroy(); } catch {}
  }
  return doc;
}

async function info({ file }) {
  const doc = await openDoc(file);
  const pages = doc.getPageCount();
  if (!pages) throw coded('empty');
  const p = doc.getPage(0);
  try {
    const s = p.getOriginalSize();
    return { pages, width: s.originalWidth, height: s.originalHeight };
  } finally { p.close(); }
}

// Página em RGBA, fundo branco, campos de formulário preenchidos e assinaturas visíveis.
// maxPixels segura página gigante (planta em A0 a 300 dpi passaria de 500 MB de memória).
async function render({ file, page, scale, maxPixels = 40e6 }) {
  const doc = await openDoc(file);
  if (page < 0 || page >= doc.getPageCount()) throw coded('page', `A página ${page + 1} não existe.`);
  const pg = doc.getPage(page);
  try {
    const s = pg.getOriginalSize();
    let k = scale;
    const px = s.originalWidth * k * s.originalHeight * k;
    if (px > maxPixels) k *= Math.sqrt(maxPixels / px);
    k = Math.max(k, 1 / Math.min(s.originalWidth, s.originalHeight));
    const r = await pg.render({ scale: k, render: 'bitmap', renderFormFields: true });
    return { width: r.width, height: r.height, data: r.data };
  } finally { pg.close(); }
}

// ---------- pdf-lib: comprimir um PDF que já existe ----------

const N = (n) => PL.PDFName.of(n);
const num = (o) => (o instanceof PL.PDFNumber ? o.asNumber() : null);

// Quantos canais a cor tem (só RGB e cinza: CMYK, paleta e cores especiais ficam como estão).
function channelsOf(ctx, cs) {
  cs = ctx.lookup(cs);
  if (cs === N('DeviceRGB')) return 3;
  if (cs === N('DeviceGray')) return 1;
  if (cs instanceof PL.PDFArray && cs.size() >= 2) {
    const kind = ctx.lookup(cs.get(0));
    if (kind === N('ICCBased')) {
      const st = ctx.lookup(cs.get(1));
      const n = st && st.dict ? num(ctx.lookup(st.dict.get(N('N')))) : null;
      return n === 1 || n === 3 ? n : null;
    }
    if (kind === N('CalRGB')) return 3;
    if (kind === N('CalGray')) return 1;
  }
  return null;
}

// Desfaz o "preditor PNG" (cada linha guarda a diferença pra linha de cima, de lado ou as duas).
function unpredict(buf, columns, colors) {
  const bpp = colors;
  const rowLen = columns * colors;
  const rows = Math.floor(buf.length / (rowLen + 1));
  const out = Buffer.alloc(rows * rowLen);
  let prev = Buffer.alloc(rowLen);
  for (let y = 0; y < rows; y++) {
    const ft = buf[y * (rowLen + 1)];
    const line = buf.subarray(y * (rowLen + 1) + 1, (y + 1) * (rowLen + 1));
    const cur = out.subarray(y * rowLen, (y + 1) * rowLen);
    for (let x = 0; x < rowLen; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (ft !== 0) return null;
      cur[x] = v & 255;
    }
    prev = cur;
  }
  return out;
}

// Imagens que o MINIME sabe recomprimir sem mudar a aparência: JPEG ou pixels comprimidos sem perda,
// 8 bits, RGB ou cinza, sem máscara por cor exata e sem ser máscara de outra imagem.
function candidates(ctx) {
  const masks = new Set();
  const noResize = new Set();
  const all = [];
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PL.PDFRawStream)) continue;
    const d = obj.dict;
    if (ctx.lookup(d.get(N('Subtype'))) !== N('Image')) continue;
    const sm = d.get(N('SMask'));
    if (sm instanceof PL.PDFRef) {
      masks.add(sm.toString());
      // Máscara com "Matte" exige o mesmo tamanho da imagem: essa não pode ser reduzida.
      const smObj = ctx.lookup(sm);
      if (smObj && smObj.dict && smObj.dict.get(N('Matte'))) noResize.add(ref.toString());
    }
    const mk = d.get(N('Mask'));
    if (mk instanceof PL.PDFRef) masks.add(mk.toString());
    all.push({ ref, obj, colorKey: ctx.lookup(mk) instanceof PL.PDFArray });
  }
  const out = [];
  for (const { ref, obj, colorKey } of all) {
    if (masks.has(ref.toString()) || colorKey) continue;
    const d = obj.dict;
    const get = (k) => ctx.lookup(d.get(N(k)));
    const w = num(get('Width')), h = num(get('Height'));
    if (!w || !h || w * h < 64 * 64) continue;
    if (get('ImageMask') === PL.PDFBool.True || get('Decode')) continue;
    if (num(get('BitsPerComponent')) !== 8) continue;
    let filter = get('Filter');
    let parms = get('DecodeParms');
    if (filter instanceof PL.PDFArray) {
      if (filter.size() !== 1) continue;
      filter = ctx.lookup(filter.get(0));
      if (parms instanceof PL.PDFArray) parms = parms.size() ? ctx.lookup(parms.get(0)) : null;
    }
    const kind = filter === N('DCTDecode') ? 'jpeg' : filter === N('FlateDecode') ? 'flate' : null;
    if (!kind) continue;
    const n = channelsOf(ctx, d.get(N('ColorSpace')));
    if (!n) continue;
    let predictor = 1;
    if (kind === 'flate' && parms instanceof PL.PDFDict) {
      predictor = num(ctx.lookup(parms.get(N('Predictor')))) || 1;
      if (predictor !== 1 && predictor < 10) continue; // preditor TIFF: raro, fica como está
      const colors = num(ctx.lookup(parms.get(N('Colors')))) || 1;
      const cols = num(ctx.lookup(parms.get(N('Columns')))) || 1;
      const bpc = num(ctx.lookup(parms.get(N('BitsPerComponent')))) || 8;
      if (predictor >= 10 && (colors !== n || cols !== w || bpc !== 8)) continue;
    }
    out.push({ ref, obj, w, h, n, kind, predictor, resize: !noResize.has(ref.toString()), bytes: obj.contents.length });
  }
  return out;
}

// Recomprime uma imagem. Devolve null quando não compensa (ou quando não deu pra ler).
async function recompress(c, o) {
  let img;
  if (c.kind === 'jpeg') {
    const meta = await sharp(c.obj.contents).metadata().catch(() => null);
    if (!meta || meta.channels === 4 || meta.space === 'cmyk' || meta.channels !== c.n) return null;
    img = sharp(c.obj.contents, { failOn: 'none', limitInputPixels: false });
    // Perfil de cor embutido no JPEG: mantém os valores como estão (o PDF diz como interpretar a cor).
    if (meta.icc) img = img.keepIccProfile();
  } else {
    let raw;
    try { raw = await inflate(c.obj.contents); } catch { return null; }
    if (c.predictor >= 10) raw = unpredict(raw, c.w, c.n);
    const need = c.w * c.h * c.n;
    if (!raw || raw.length < need) return null;
    img = sharp(raw.subarray(0, need), { raw: { width: c.w, height: c.h, channels: c.n } });
  }
  if (c.resize && o.maxPx && Math.max(c.w, c.h) > o.maxPx) img = img.resize({ width: o.maxPx, height: o.maxPx, fit: 'inside' });
  img = img.toColourspace(c.n === 1 ? 'b-w' : 'srgb');
  const q = Math.max(1, Math.min(100, Math.round(o.quality)));
  const { data, info: inf } = await img.jpeg({ quality: q, mozjpeg: true, chromaSubsampling: q >= 90 ? '4:4:4' : '4:2:0' })
    .toBuffer({ resolveWithObject: true });
  // JPEG só fica se encolher de verdade. Imagem sem perda (gráfico, texto) só vira JPEG se cair pela metade:
  // desenho de traço comprime bem sem perda e ficaria borrado em JPEG.
  const limit = c.kind === 'jpeg' ? 0.9 : 0.5;
  if (data.length >= c.bytes * limit) return null;
  return { data, w: inf.width, h: inf.height, channels: inf.channels };
}

function replaceImage(ctx, c, r) {
  const nd = ctx.obj({});
  const drop = new Set(['Filter', 'DecodeParms', 'Width', 'Height', 'Length', 'BitsPerComponent']);
  for (const [k, v] of c.obj.dict.entries()) if (!drop.has(k.decodeText())) nd.set(k, v);
  nd.set(N('Filter'), N('DCTDecode'));
  nd.set(N('Width'), PL.PDFNumber.of(r.w));
  nd.set(N('Height'), PL.PDFNumber.of(r.h));
  nd.set(N('BitsPerComponent'), PL.PDFNumber.of(8));
  nd.set(N('Length'), PL.PDFNumber.of(r.data.length));
  // Cinza que o JPEG gravou em RGB (ou o contrário) ganha o espaço de cor certo.
  if (r.channels !== c.n) nd.set(N('ColorSpace'), N(r.channels === 1 ? 'DeviceGray' : 'DeviceRGB'));
  ctx.assign(c.ref, PL.PDFRawStream.of(nd, new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.length)));
}

// Objetos que nenhuma página usa mais (revisões antigas, restos de edição): saem do arquivo.
function prune(ctx) {
  const seen = new Set();
  const stack = [];
  const ti = ctx.trailerInfo || {};
  for (const k of ['Root', 'Info', 'Encrypt']) if (ti[k]) stack.push(ti[k]);
  while (stack.length) {
    const o = stack.pop();
    if (!o) continue;
    if (o instanceof PL.PDFRef) {
      const k = o.toString();
      if (seen.has(k)) continue;
      seen.add(k);
      stack.push(ctx.lookup(o));
    } else if (o instanceof PL.PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PL.PDFArray) {
      for (let i = 0; i < o.size(); i++) stack.push(o.get(i));
    } else if (o instanceof PL.PDFStream) stack.push(o.dict);
  }
  if (!seen.size) return;
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.toString())) ctx.delete(ref);
}

async function loadForEdit(file) {
  const src = await fs.promises.readFile(file);
  let doc;
  try {
    doc = await PL.PDFDocument.load(src, { updateMetadata: false, throwOnInvalidObject: false });
  } catch (e) {
    if (e && (e.name === 'EncryptedPDFError' || /encrypted/i.test(String(e.message)))) throw coded('protected');
    throw coded('structure', String((e && e.message) || e));
  }
  if (doc.isEncrypted) throw coded('protected');
  return { doc, size: src.length };
}

const saveOpts = { useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false };

// o: { lossless, quality, maxPx }. Sem "out" é só estimativa: recomprime uma amostra das imagens e projeta.
async function compress({ id, file, o, out }) {
  const { doc, size } = await loadForEdit(file);
  const ctx = doc.context;
  prune(ctx);
  const list = o.lossless ? [] : candidates(ctx);
  if (!out) {
    const SAMPLE = 16;
    const pick = list.length <= SAMPLE ? list : Array.from({ length: SAMPLE }, (_, i) => list[Math.floor((i * list.length) / SAMPLE)]);
    let a = 0, b = 0;
    for (const c of pick) {
      check(id);
      const r = await recompress(c, o).catch(() => null);
      a += r ? r.data.length : c.bytes;
      b += c.bytes;
    }
    const base = (await doc.save(saveOpts)).length;
    const imgs = list.reduce((s, c) => s + c.bytes, 0);
    const est = Math.round(base - imgs + (b ? imgs * (a / b) : imgs));
    return { bytes: Math.min(size, est), kept: est >= size, approx: list.length > 0 };
  }
  let i = 0;
  for (const c of list) {
    check(id);
    const r = await recompress(c, o).catch(() => null);
    if (r) replaceImage(ctx, c, r);
    send({ id, progress: (++i / list.length) * 0.92 });
  }
  check(id);
  const bytes = await doc.save(saveOpts);
  check(id);
  // Nunca entrega um PDF maior que o original: se não encolheu, sai uma cópia igual.
  if (bytes.length >= size) { await fs.promises.copyFile(file, out); return { bytes: size, kept: true }; }
  await fs.promises.writeFile(out, bytes);
  return { bytes: bytes.length, kept: false };
}

// ---------- pdf-lib: montar PDF a partir de imagens ----------

// Lê um PNG gerado pelo sharp e devolve os dados comprimidos (IDAT) prontos pra virar imagem do PDF:
// o PDF entende o mesmo formato com o "preditor PNG", então nada é descomprimido de novo.
function pngToPdfImage(png) {
  let p = 8, w = 0, h = 0, depth = 8, type = 0, interlace = 0;
  const idat = [];
  while (p + 8 <= png.length) {
    const len = png.readUInt32BE(p);
    const t = png.toString('latin1', p + 4, p + 8);
    const body = png.subarray(p + 8, p + 8 + len);
    if (t === 'IHDR') { w = body.readUInt32BE(0); h = body.readUInt32BE(4); depth = body[8]; type = body[9]; interlace = body[12]; }
    else if (t === 'IDAT') idat.push(body);
    else if (t === 'IEND') break;
    p += 12 + len;
  }
  if (interlace || ![0, 2].includes(type) || ![8, 16].includes(depth)) throw new Error('PNG inesperado ao montar o PDF.');
  const colors = type === 2 ? 3 : 1;
  return {
    w, h, bytes: Buffer.concat(idat), filter: 'FlateDecode', cs: colors === 3 ? 'DeviceRGB' : 'DeviceGray', bpc: depth,
    parms: { Predictor: 15, Colors: colors, BitsPerComponent: depth, Columns: w },
  };
}

// Imagem de uma página: JPEG (com perda) ou PNG sem perda, e a transparência como máscara à parte.
// o: { lossless, quality, maxPx }
async function pageImage(src, density, o) {
  const open = () => sharp(src, { failOn: 'none', limitInputPixels: false, density: density || undefined });
  const meta = await open().metadata();
  let w = meta.width || 0, h = (meta.pageHeight && meta.pages > 1 ? meta.pageHeight : meta.height) || 0;
  const turned = meta.orientation && meta.orientation >= 5;
  if (turned) [w, h] = [h, w];
  if (!w || !h) throw new Error('Não consegui ler essa imagem.');
  const shrink = o.maxPx && Math.max(w, h) > o.maxPx;
  let img = open().autoOrient();
  if (shrink) {
    img = img.resize({ width: o.maxPx, height: o.maxPx, fit: 'inside' });
    const k = o.maxPx / Math.max(w, h);
    w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
  }
  const gray = meta.channels <= 2 && meta.space === 'b-w';
  const hasAlpha = meta.hasAlpha && !(await open().stats().then((s) => s.isOpaque).catch(() => true));
  const color = () => img.clone().removeAlpha().toColourspace(gray ? 'b-w' : 'srgb');
  // Foto JPEG que não precisa girar nem reduzir entra como está (sem perda nenhuma) quando é a menor opção.
  const original = meta.format === 'jpeg' && !shrink && (!meta.orientation || meta.orientation === 1) && meta.channels !== 4 && meta.space !== 'cmyk'
    ? await fs.promises.readFile(src) : null;
  let main;
  if (o.lossless) {
    main = original
      ? { w, h, bytes: original, filter: 'DCTDecode', cs: meta.channels === 1 ? 'DeviceGray' : 'DeviceRGB', bpc: 8 }
      : pngToPdfImage(await color().png({ compressionLevel: 6, adaptiveFiltering: true, palette: false }).toBuffer());
  } else {
    const q = Math.max(1, Math.min(100, Math.round(o.quality)));
    const { data, info: inf } = await color().jpeg({ quality: q, mozjpeg: true, chromaSubsampling: q >= 90 ? '4:4:4' : '4:2:0' })
      .toBuffer({ resolveWithObject: true });
    const useOrig = original && original.length <= data.length;
    main = {
      w: inf.width, h: inf.height, bytes: useOrig ? original : data, filter: 'DCTDecode', bpc: 8,
      cs: (useOrig ? meta.channels : inf.channels) === 1 ? 'DeviceGray' : 'DeviceRGB',
    };
  }
  let mask = null;
  if (hasAlpha) {
    mask = pngToPdfImage(await img.clone().ensureAlpha().extractChannel('alpha').toColourspace('b-w')
      .png({ compressionLevel: 6, adaptiveFiltering: true, palette: false }).toBuffer());
  }
  return { main, mask, w: main.w, h: main.h, dpi: meta.density || 0 };
}

const A4 = [595.28, 841.89];
const LETTER = [612, 792];
// Tamanho da página em pontos (1/72 de polegada) e onde a imagem entra.
function pageBox(w, h, mode, dpi) {
  if (mode === 'a4' || mode === 'letter') {
    let [pw, ph] = mode === 'a4' ? A4 : LETTER;
    if (w > h) [pw, ph] = [ph, pw];
    const k = Math.min(pw / w, ph / h);
    return { pw, ph, x: (pw - w * k) / 2, y: (ph - h * k) / 2, dw: w * k, dh: h * k };
  }
  // Do formato da imagem. Digitalização (150 dpi ou mais) sai no tamanho real do papel; foto de celular
  // (72 dpi) sairia com mais de 1 metro, então ganha o lado maior de uma folha A4.
  const k = dpi >= 150 && dpi <= 2400 && Math.max(w, h) / dpi <= 60 ? 72 / dpi : A4[1] / Math.max(w, h);
  return { pw: w * k, ph: h * k, x: 0, y: 0, dw: w * k, dh: h * k };
}

function addImage(ctx, im, smask) {
  const dict = { Type: 'XObject', Subtype: 'Image', Width: im.w, Height: im.h, ColorSpace: im.cs, BitsPerComponent: im.bpc, Filter: im.filter };
  if (im.parms) dict.DecodeParms = im.parms;
  if (smask) dict.SMask = smask;
  return ctx.register(ctx.stream(new Uint8Array(im.bytes.buffer, im.bytes.byteOffset, im.bytes.length), dict));
}

// pages: [{ src, density }]. o: { lossless, quality, maxPx, page: 'fit'|'a4'|'letter' }
async function build({ id, pages, o, out }) {
  const doc = await PL.PDFDocument.create({ updateMetadata: false });
  doc.setProducer('MINIME');
  doc.setCreator('MINIME');
  const ctx = doc.context;
  const perPage = [];
  for (let i = 0; i < pages.length; i++) {
    check(id);
    const pi = await pageImage(pages[i].src, pages[i].density, o);
    const smask = pi.mask ? addImage(ctx, { ...pi.mask, cs: 'DeviceGray' }) : null;
    const ref = addImage(ctx, pi.main, smask);
    const b = pageBox(pi.w, pi.h, o.page, pi.dpi);
    const page = doc.addPage([b.pw, b.ph]);
    const name = page.node.newXObject('Im', ref);
    page.pushOperators(PL.pushGraphicsState(), PL.concatTransformationMatrix(b.dw, 0, 0, b.dh, b.x, b.y), PL.drawObject(name), PL.popGraphicsState());
    perPage.push(pi.main.bytes.length + (pi.mask ? pi.mask.bytes.length : 0));
    send({ id, progress: (i + 1) / pages.length, page: i });
  }
  check(id);
  const bytes = await doc.save(saveOpts);
  check(id);
  await fs.promises.writeFile(out, bytes);
  return { bytes: bytes.length, perPage };
}

// Estimativa de uma página sem montar o PDF: tamanho da imagem e da máscara.
async function pageBytes({ src, density, o }) {
  const pi = await pageImage(src, density, o);
  return { bytes: pi.main.bytes.length + (pi.mask ? pi.mask.bytes.length : 0) };
}

// ---------- Fila ----------

const HANDLERS = { info, render, compress, build, pageBytes };
let chain = Promise.resolve();
onMessage((m) => {
  if (!m || !m.cmd) return;
  if (m.cmd === 'cancel') { cancelled.add(m.id); return; }
  chain = chain.then(async () => {
    try {
      check(m.id);
      const r = await HANDLERS[m.cmd](m);
      send({ id: m.id, ok: true, ...r });
    } catch (e) {
      send({ id: m.id, error: String((e && e.message) || e), code: (e && e.code) || null });
    } finally { cancelled.delete(m.id); }
  });
});
