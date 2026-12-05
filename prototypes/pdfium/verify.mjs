import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { _electron as electron } from 'playwright-core';
import { PdfiumPool } from '../../src/pdfium-worker-pool.mjs';

const root = resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
const sample = join(root, 'assets', 'samples', 'Attention Is All You Need.pdf');
const executable = process.env.COREADER_PDFIUM_WORKER
  || join(root, 'crates/coreader-pdf/target/release', `coreader-pdf-worker${windows ? '.exe' : ''}`);
const library = process.env.COREADER_PDFIUM_LIBRARY
  || join(root, 'node_modules/.coreader-pdfium-tools', windows ? 'bin/pdfium.dll' : 'lib/libpdfium.dylib');
const options = { executable, library, document: sample };
const temporary = await mkdtemp(join(root, 'node_modules', 'coreader-pdfium-verify-'));
const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const sampleHash = await sha256(sample);
const full = (page, fullWidth = 612, fullHeight = 792, rotation = 0) => ({
  page, fullWidth, fullHeight, rotation, x: 0, y: 0, width: fullWidth, height: fullHeight,
});

function fixture() {
  const stream = '1 0 0 rg 25 60 10 10 re f\n0 0 1 rg 70 35 10 10 re f\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 130 110] /CropBox [20 30 100 80] /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 130 110] /CropBox [20 30 100 80] /Rotate 90 /Contents 5 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  return pdf + `xref\n0 6\n0000000000 65535 f \n`
    + offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
    + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

function pixel(pixels, width, x, y) {
  const offset = (y * width + x) * 4;
  return [...pixels.subarray(offset, offset + 4)];
}

function rotatedPoint(x, y, rotation) {
  return [[x, y], [49 - y, x], [79 - x, 49 - y], [y, 79 - x]][rotation];
}

function colorBounds({ pixels }, width, channel) {
  const bounds = [Infinity, Infinity, -1, -1];
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + channel] !== 255 || pixels[i + 1] !== 0 || pixels[i + 2 - channel] !== 0) continue;
    const x = i / 4 % width;
    const y = Math.floor(i / 4 / width);
    bounds[0] = Math.min(bounds[0], x);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.max(bounds[2], x);
    bounds[3] = Math.max(bounds[3], y);
  }
  return bounds;
}

function expectedBounds(x, y, turn, ratio) {
  const [ax, ay] = rotatedPoint(x, y, turn);
  const [bx, by] = rotatedPoint(x + 9, y + 9, turn);
  return [
    Math.min(ax, bx) * ratio,
    Math.min(ay, by) * ratio,
    (Math.max(ax, bx) + 1) * ratio - 1,
    (Math.max(ay, by) + 1) * ratio - 1,
  ];
}

async function verifyGeometry() {
  const fixturePath = join(temporary, 'geometry.pdf');
  await writeFile(fixturePath, fixture());
  const pool = new PdfiumPool({ ...options, document: fixturePath, slots: 1 });
  try {
    for (const intrinsic of [0, 1]) {
      for (const requested of [0, 1, 2, 3]) {
        const turn = (intrinsic + requested) % 4;
        const [width, height] = turn % 2 ? [50, 80] : [80, 50];
        for (const ratio of [1, 2]) {
          const bounds = full(intrinsic, width * ratio, height * ratio, requested);
          const frame = await pool.render(bounds);
          const { pixels } = frame;
          assert.deepEqual(colorBounds(frame, bounds.width, 0), expectedBounds(5, 10, turn, ratio));
          assert.deepEqual(colorBounds(frame, bounds.width, 2), expectedBounds(50, 35, turn, ratio));
          const [redX, redY] = rotatedPoint(10, 15, turn).map(value => value * ratio);
          const [blueX, blueY] = rotatedPoint(55, 40, turn).map(value => value * ratio);
          assert.deepEqual(pixel(pixels, bounds.width, redX, redY), [255, 0, 0, 255]);
          assert.deepEqual(pixel(pixels, bounds.width, blueX, blueY), [0, 0, 255, 255]);
          const crop = { ...bounds, x: redX - 2, y: redY - 2, width: 5, height: 5 };
          const clipped = await pool.render(crop);
          for (let y = 0; y < crop.height; y++) {
            const start = ((crop.y + y) * bounds.width + crop.x) * 4;
            assert.deepEqual(clipped.pixels.subarray(y * 20, y * 20 + 20), pixels.subarray(start, start + 20));
          }
        }
      }
    }
    console.log('Geometry: CropBox offset, all 4 rotations, intrinsic 90°, 1×/2×, matching crops');
  } finally {
    pool.close();
  }
}

async function verifyPool() {
  for (const slots of [1, 2]) {
    const pool = new PdfiumPool({ ...options, slots });
    try {
      const started = performance.now();
      const pair = await Promise.all([pool.render(full(0)), pool.render(full(1))]);
      assert.equal(new Set(pair.map(frame => frame.workerPid)).size, slots);
      assert.equal(pair[0].pixels.length, 612 * 792 * 4);
      assert.ok(pair[0].pixels.some(value => value < 30));
      const elapsed = (performance.now() - started).toFixed(1);
      const failed = assert.rejects(pool.render(full(0, 2000, 2400)), /exited|pipe closed|Truncated/);
      assert.equal(pool.interrupt(), true);
      await failed;
      if (slots === 1) await assert.rejects(pool.render(full(0)), /unavailable/);
      else assert.ok((await pool.render(full(0))).workerPid);
      console.log(`${slots} worker(s): two cold pages ${elapsed} ms; killed in-flight worker; surviving capacity verified`);
    } finally {
      pool.close();
    }
  }

  const serial = new PdfiumPool({ ...options, slots: 1 });
  try {
    const first = serial.render(full(0));
    const controller = new AbortController();
    const queued = assert.rejects(serial.render(full(1), { signal: controller.signal }), { name: 'AbortError' });
    controller.abort();
    await queued;
    await first;
    assert.ok((await serial.render(full(1))).pixels.length);
  } finally {
    serial.close();
  }
  console.log('Cancelled queued request without stopping the active worker');

  for (const override of [
    { library: join(temporary, 'missing.dll') },
    { timeout: 1 },
  ]) {
    const pool = new PdfiumPool({ ...options, slots: 1, ...override });
    try {
      await assert.rejects(pool.render(full(0)), /exited|Truncated|timed out/);
    } finally {
      pool.close();
    }
  }
  console.log('Worker startup failure and timeout rejected cleanly');
}

async function verifyWindow(environment = process.env, missing = false) {
  const app = await electron.launch({
    args: [
      ...(process.argv.includes('--no-sandbox') ? ['--no-sandbox'] : []),
      'prototypes/pdfium',
    ],
    cwd: root,
    env: environment,
    timeout: 15_000,
  });
  const errors = [];
  let scratch;
  try {
    scratch = await app.evaluate(({ app }) => ({ userData: app.getPath('userData'), session: app.getPath('sessionData') }));
    assert.equal(scratch.userData, scratch.session);
    assert.match(scratch.userData, /coreader-pdfium-[\w-]+$/);
    const page = await app.firstWindow({ timeout: 15_000 });
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const canvases = kind => page.locator(`#pages canvas[data-engine="${kind}"]`);
    async function waitForKind(kind, count = 2) {
      await page.waitForFunction(([engine, count]) =>
        document.querySelectorAll(`#pages canvas[data-engine="${engine}"]`).length === count,
      [kind, count], { timeout: 12_000 });
    }
    await waitForKind('pdfjs');
    await page.waitForSelector('.textLayer[data-ready="true"] span');
    const text = page.locator('.textLayer[data-ready="true"] span').filter({ hasText: 'Attention Is All You Need' }).first();
    const original = await text.evaluate(span => {
      const range = document.createRange();
      range.selectNodeContents(span);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
    assert.match(original, /Attention Is All You Need/i);
    await page.selectOption('#engine', '1');
    if (missing) {
      await waitForKind('fallback');
      assert.match(await page.locator('#status').textContent(), /回退/);
      assert.equal(await page.evaluate(() => window.getSelection().toString()), original);
      console.log('Electron: missing native library falls back and preserves the existing text selection');
      return;
    }
    await waitForKind('pdfium');
    assert.equal((await canvases('pdfium').evaluateAll(items => new Set(items.map(item => item.dataset.worker)).size)), 1);
    assert.equal(await page.evaluate(() => window.getSelection().toString()), original);
    await page.selectOption('#engine', '2');
    await page.waitForFunction(() => new Set([...document.querySelectorAll('#pages canvas[data-engine="pdfium"]')]
      .map(canvas => canvas.dataset.worker)).size === 2);
    await page.click('#inspect');
    await page.waitForSelector('#inspection canvas[data-engine="pdfium"]');
    await page.click('#inspect');
    await page.click('#interrupt');
    await page.waitForFunction(() => [...document.querySelectorAll('#pages canvas')]
      .every(canvas => canvas.dataset.worker !== undefined || canvas.dataset.engine === 'fallback'));
    await page.selectOption('#engine', '1');
    await waitForKind('pdfium');
    await page.click('#interrupt');
    await waitForKind('fallback');
    await page.click('#rotate');
    await page.selectOption('#zoom', '1.5');
    await page.click('#next');
    await waitForKind('fallback');
    assert.match(await page.locator('#page-count').textContent(), /^2 \/ /);
    await page.selectOption('#engine', '0');
    await waitForKind('pdfjs');
    await page.reload();
    await waitForKind('pdfjs');
    assert.deepEqual(errors, []);
    console.log('Electron: default, 1/2 native processes, text selection, thumbnail/crop, worker failure, rotate/zoom/page and reload');
  } finally {
    await app.close();
    if (scratch && /^coreader-pdfium-[\w-]+$/.test(scratch.userData.slice(join(root, 'node_modules').length + 1))
      && scratch.userData.startsWith(join(root, 'node_modules', 'coreader-pdfium-'))) {
      await rm(scratch.userData, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

try {
  await verifyGeometry();
  await verifyPool();
  if (!process.argv.includes('--worker-only')) {
    await verifyWindow();
    await verifyWindow({ ...process.env, COREADER_PDFIUM_LIBRARY: join(temporary, 'missing.dll') }, true);
  }
  assert.equal(await sha256(sample), sampleHash);
  console.log(`Bundled sample unchanged: ${sampleHash}`);
} finally {
  await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
}
