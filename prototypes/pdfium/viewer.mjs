import { getDocument, GlobalWorkerOptions, TextLayer } from './pdf.mjs';

GlobalWorkerOptions.workerPort = new Worker('/pdf.worker.mjs', { type: 'module' });
const documentTask = getDocument({
  url: '/sample.pdf',
  cMapUrl: '/cmaps/',
  standardFontDataUrl: '/standard_fonts/',
  wasmUrl: '/wasm/',
  enableXfa: false,
});
const $ = id => document.getElementById(id);
const bridge = window.pdfiumPrototype;
const pages = $('pages');
const status = $('status');
const engine = $('engine');
const inspection = $('inspection');
const pdfTasks = new Set();
let generation = 0;
let pageNumber = 1;
let rotation = 0;
let geometry;
let visible = [];
let pdf;

function canvasFor(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
}

async function draw(page, scale, slots, revision, cropFraction) {
  const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
  const ratio = window.devicePixelRatio || 1;
  const fullWidth = Math.max(1, Math.floor(viewport.width * ratio));
  const fullHeight = Math.max(1, Math.floor(viewport.height * ratio));
  const x = cropFraction ? Math.floor(fullWidth * cropFraction[0]) : 0;
  const y = cropFraction ? Math.floor(fullHeight * cropFraction[1]) : 0;
  const width = cropFraction ? Math.max(1, Math.floor(fullWidth * cropFraction[2])) : fullWidth;
  const height = cropFraction ? Math.max(1, Math.floor(fullHeight * cropFraction[3])) : fullHeight;
  const bounds = { page: page.pageNumber - 1, fullWidth, fullHeight, rotation: rotation / 90, x, y, width, height };
  const canvas = canvasFor(width, height);
  const context = canvas.getContext('2d', { alpha: false });
  const started = performance.now();
  let label = 'PDF.js';
  let failure;

  if (slots) {
    try {
      const result = await bridge.render(bounds, revision);
      if (revision !== generation) return;
      context.putImageData(new ImageData(new Uint8ClampedArray(result.pixels), width, height), 0, 0);
      canvas.dataset.engine = 'pdfium';
      canvas.dataset.worker = String(result.workerPid);
      label = `PDFium · PID ${result.workerPid}`;
    } catch (error) {
      if (revision !== generation) return;
      failure = error.message.replace(/^.*?Error: /, '');
      label = 'PDF.js 回退';
    }
  }

  if (canvas.dataset.engine !== 'pdfium') {
    const task = page.render({
      canvas,
      canvasContext: context,
      viewport,
      transform: [fullWidth / viewport.width, 0, 0, fullHeight / viewport.height, -x, -y],
      annotationMode: 1,
    });
    pdfTasks.add(task);
    try {
      await task.promise;
    } finally {
      pdfTasks.delete(task);
    }
    canvas.dataset.engine = failure ? 'fallback' : 'pdfjs';
  }
  if (revision !== generation) return;
  canvas.dataset.ms = (performance.now() - started).toFixed(1);
  return { canvas, label: `${label} · ${canvas.dataset.ms} ms`, failure };
}

function buildPage(page, scale) {
  const viewport = page.getViewport({ scale, rotation: (page.rotate + rotation) % 360 });
  const width = Math.floor(viewport.width);
  const height = Math.floor(viewport.height);
  const figure = document.createElement('figure');
  const sheet = document.createElement('div');
  sheet.className = 'sheet';
  sheet.style.width = `${width}px`;
  sheet.style.height = `${height}px`;
  sheet.style.setProperty('--total-scale-factor', scale * viewport.userUnit);
  sheet.style.setProperty('--scale-round-x', '1px');
  sheet.style.setProperty('--scale-round-y', '1px');
  const text = document.createElement('div');
  text.className = 'textLayer';
  const caption = document.createElement('figcaption');
  caption.textContent = `第 ${page.pageNumber} 页 · 正在绘制`;
  sheet.append(text);
  figure.append(sheet, caption);
  const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
  const textReady = layer.render().then(() => {
    text.dataset.ready = 'true';
  }).catch(error => {
    if (error.name !== 'AbortException') console.error(error);
  });
  return { figure, sheet, caption, layer, textReady, page };
}

async function inspect(slots, revision) {
  if (inspection.hidden) return;
  const cover = await pdf.getPage(1);
  if (revision !== generation) return;
  const variants = [
    { label: '首页缩略图', scale: 0.26 },
    { label: `第 ${pageNumber} 页裁图`, scale: 1, crop: [0.23, 0.28, 0.44, 0.26] },
  ];
  const figures = await Promise.all(variants.map(async ({ label, scale, crop }) => {
    const page = crop ? visible[0].page : cover;
    const result = await draw(page, scale, slots, revision, crop);
    if (!result) return;
    const figure = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = `${label} · ${result.label}`;
    figure.append(result.canvas, caption);
    return figure;
  }));
  if (revision === generation) inspection.replaceChildren(...figures.filter(Boolean));
}

async function refresh() {
  if (!pdf) return;
  const revision = ++generation;
  const slots = Number(engine.value);
  const scale = Number($('zoom').value);
  const pageKey = `${pageNumber}/${scale}/${rotation}`;
  for (const task of pdfTasks) task.cancel();
  status.textContent = '正在绘制…';
  try {
    await bridge.setMode(slots, revision);
    if (revision !== generation) return;
    if (geometry !== pageKey) {
      const indices = [pageNumber, pageNumber + 1].filter(index => index <= pdf.numPages);
      const loaded = await Promise.all(indices.map(index => pdf.getPage(index)));
      if (revision !== generation) return;
      for (const item of visible) item.layer.cancel();
      visible = loaded.map(page => buildPage(page, scale));
      pages.replaceChildren(...visible.map(item => item.figure));
      geometry = pageKey;
    }
    const items = visible;
    $('page-count').textContent = `${pageNumber} / ${pdf.numPages}`;
    $('previous').disabled = pageNumber <= 1;
    $('next').disabled = pageNumber >= pdf.numPages;
    $('interrupt').disabled = !slots;
    const errors = await Promise.all(items.map(async item => {
      const result = await draw(item.page, scale, slots, revision);
      if (!result || revision !== generation) return;
      const existing = item.sheet.querySelector('canvas');
      if (existing) existing.replaceWith(result.canvas);
      else item.sheet.prepend(result.canvas);
      item.caption.textContent = `第 ${item.page.pageNumber} 页 · ${result.label}`;
      await item.textReady;
      return result.failure;
    }));
    if (revision !== generation) return;
    const failure = errors.find(Boolean);
    status.textContent = failure ? `本次绘制已回退：${failure}` : '文字层 · PDF.js';
    await inspect(slots, revision);
  } catch (error) {
    if (revision === generation) status.textContent = `绘制失败：${error.message}`;
  }
}

engine.addEventListener('change', refresh);
$('zoom').addEventListener('change', refresh);
$('previous').addEventListener('click', () => { pageNumber = Math.max(1, pageNumber - 1); void refresh(); });
$('next').addEventListener('click', () => { pageNumber = Math.min(pdf.numPages, pageNumber + 1); void refresh(); });
$('rotate').addEventListener('click', () => { rotation = (rotation + 90) % 360; void refresh(); });
$('inspect').addEventListener('click', () => {
  inspection.hidden = !inspection.hidden;
  if (!inspection.hidden) void refresh();
  else inspection.replaceChildren();
});
$('interrupt').addEventListener('click', async () => {
  if (await bridge.interrupt()) void refresh();
});
let lastDpr = window.devicePixelRatio;
window.addEventListener('resize', () => {
  if (window.devicePixelRatio === lastDpr) return;
  lastDpr = window.devicePixelRatio;
  void refresh();
});

try {
  pdf = await documentTask.promise;
  await refresh();
} catch (error) {
  status.textContent = `无法打开示例论文：${error.message}`;
}
