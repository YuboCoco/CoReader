import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openLibrary } from '../../src/library.mjs';

const title = /Attention Is All You Need/;
const pageIndicator = (page) => page.locator('.elr-reader-page');
const nextPage = (page) => page.getByRole('button', { name: '下一页', exact: true });
const previousPage = (page) => page.getByRole('button', { name: '上一页', exact: true });
const engine = (page) => page.getByLabel('PDF 渲染引擎');
const compare = (page) => page.locator('.elr-reader-compare');

async function openPaper(page, pattern = title) {
  const paper = page.locator('.pl-paper-title').filter({ hasText: pattern });
  await paper.or(pageIndicator(page)).first().waitFor();
  if (!await pageIndicator(page).isVisible()) await paper.click();
  await pageIndicator(page).waitFor();
}

export async function officialGoto(page, number) {
  let current = Number((await pageIndicator(page).textContent()).split('/')[0]);
  while (current !== number) {
    const forward = current < number;
    await (forward ? nextPage(page) : previousPage(page)).click();
    current += forward ? 1 : -1;
    await page.waitForFunction((expected) => Number(document.querySelector('.elr-reader-page')?.textContent.split('/')[0]) === expected, current);
  }
}

async function chooseEngine(page, value) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '模型设置' });
  await settings.getByRole('tab', { name: '显示设置' }).click();
  if (value) await engine(page).selectOption(value);
  const selected = await engine(page).inputValue();
  await settings.getByRole('button', { name: '关闭设置' }).click();
  return selected;
}

async function fixtureModels() {
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: ['question-fixture', 'compare-fixture'].map((id) => ({ id })) }));
      return;
    }
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const { model, messages } = JSON.parse(Buffer.concat(chunks));
    requests.push(model);
    const content = messages[0].content;
    const output = content.includes('[[COREADER_PAGE_BREAK]]') ? '跨页上半段[[COREADER_PAGE_BREAK]]跨页下半段'
      : messages.at(-1).content.startsWith('Requested line range:')
      ? '{"entries":[{"startLine":2,"endLine":2,"title":"Fixture Reference","firstAuthor":"A. Reader","year":"2024"}]}'
      : content.includes('Copy the title, authors, venue and year')
      ? '[{"id":"ref","title":"Fixture Reference","zh":"测试文献","authors":"A. Reader","year":"2024"}]'
      : content.includes('citation') || content.includes('reference') ? '[]' : '用于隔离验证的译文';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ model, choices: [{ delta: { content: output } }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready); });
  return { endpoint: `http://127.0.0.1:${server.address().port}/v1`, requests,
    close() { server.closeAllConnections(); server.close(); } };
}

export async function verifyOfficial({ windowWith, dll, profile, pdfPath, paperId, readDb, waitFor, waitForPage, nativeWorkers, extras }) {
  const layoutFile = join(profile, 'card-layout.json');
  const dropPath = join(profile, 'CoReader Drop Fixture.pdf');
  await writeFile(dropPath, Buffer.concat([await readFile(pdfPath), Buffer.from('\n% CoReader drag fixture\n')]));
  await writeFile(layoutFile, JSON.stringify({
    dock: 'side', sideDock: 'left', cards: ['clock', 'notes', 'marks', 'agent', 'references'],
    sectionOrder: ['clock', 'notes', 'marks', 'agent', 'references'], clockOpen: false, paperId: 'must-not-import',
  }));
  const library = openLibrary(profile);
  try {
    library.addMark(paperId, { page: 2, kind: 'note', quote: '旧批注定位夹具', note: '从旧标记表加载的批注',
      rects: [{ x: .28, y: .34, w: .15, h: .024 }] });
  } finally { library.close(); }
  const fixture = await fixtureModels();
  try {
    await windowWith(dll, async (page, pid) => {
      const snapshot = await page.evaluate(() => JSON.parse(localStorage.getItem('elr.snapshot')));
      assert.equal(snapshot.sideDock, 'left');
      assert.equal(snapshot.clockOpen, false);
      assert.notEqual(snapshot.paperId, 'must-not-import');
      const target = await page.locator('.pl-main').boundingBox();
      const drop = await page.evaluate(({ path, x, y }) => {
        let event;
        const onDrop = (value) => { event = { types: Array.from(value.dataTransfer.types), path: value.dataTransfer.files[0]?.path }; };
        document.addEventListener('drop', onDrop, true);
        window.dispatchEvent(new CustomEvent('coreader-native-drop', { detail: { paths: [path], x, y } }));
        document.removeEventListener('drop', onDrop, true);
        return { event, target: document.elementFromPoint(x, y)?.className };
      }, { path: dropPath, x: target.x + target.width * .55, y: target.y + target.height * .55 });
      assert.ok(drop.event?.types.includes('Files') && drop.event?.path === dropPath, JSON.stringify(drop));
      const imported = await waitFor(async () => readDb(db => db.prepare('SELECT id FROM documents WHERE name=?').get('CoReader Drop Fixture.pdf')), 'dropped PDF import')
        .catch(async (error) => {
          throw new Error(JSON.stringify({ drop, alerts: await page.getByRole('alert').allTextContents(),
            files: readDb(db => db.prepare('SELECT name FROM documents').all()) }), { cause: error });
        });
      await page.evaluate((id) => window.reader.updatePaperDetails(id, { title: 'CoReader Drop Fixture' }), imported.id);

      const denied = await page.evaluate(async (id) => {
        const allowed = window.reader.mediaUrl('/documents/' + id);
        const without = new URL(allowed);
        without.search = '';
        const media = window.reader.mediaUrl('/album-file?folder=' + encodeURIComponent('C:/not-authorized') + '&name=photo.jpg');
        const authorizing = await window.__TAURI__.core.invoke('reader_card_service', {
          input: { action: 'media-folder-authorize', data: { kind: 'album', folder: 'C:/' } },
        }).then(() => false, () => true);
        const pdf = await fetch(allowed, { headers: { Range: 'bytes=0-4' } });
        const rejected = await fetch(without).then(() => false, () => true);
        const blocked = await fetch(media).then(() => false, () => true);
        const album = await window.reader.listAlbumFolder();
        const picture = await fetch(window.reader.mediaUrl('/album-file?' + new URLSearchParams({ folder: album.path, name: album.images[0] })));
        const ambient = await window.reader.listAmbientTracks();
        const audio = await fetch(window.reader.mediaUrl('/ambient-file?' + new URLSearchParams({ source: 'builtin', name: ambient.tracks[0].name })));
        return { url: allowed, rejected, blocked, authorizing, album: picture.ok, audio: audio.ok,
          status: pdf.status, bytes: await pdf.text() };
      }, paperId);
      assert.equal(denied.status, 206);
      assert.equal(denied.bytes, '%PDF-');
      assert.ok(denied.rejected && denied.blocked && denied.authorizing);
      assert.ok(denied.album && denied.audio);
      const untrusted = await fetch(denied.url, { headers: { Origin: 'https://untrusted.invalid' } });
      assert.equal(untrusted.status, 403);

      const tasks = await page.evaluate(async ({ endpoint, paper }) => {
        const api = window.reader;
        const model = (id) => ({ provider: 'compatible', model: id });
        await api.updateModelConnection('compatible', { endpoint });
        await api.saveModel({ question: model('question-fixture'), translation: { mode: 'configured' },
          parallelTranslation: { mode: 'separate', ...model('compare-fixture') } });
        const task = (route, input) => api.readerRequest('/' + route, { ...input, request: crypto.randomUUID() });
        const abstract = await task('translate', { text: 'An example abstract.' });
        const comparison = await task('translate', { paper, text: 'An example passage.', provider: 'compatible',
          model: 'question-fixture', full: false, translationModel: model('compare-fixture') });
        const merged = await task('translate', { paper, parallelParts: ['An unfinished', 'sentence.'],
          full: false, translationModel: model('compare-fixture') });
        const referenceWindow = { start: 0, end: 2, offset: 0, totalLines: 2, cursor: 0, windows: 1,
          lines: [{ t: 'References', page: 1 }, { t: 'A. Reader. Fixture Reference. 2024.', page: 1 }] };
        const segment = await task('references/segment', { paper, referenceWindow });
        const fields = await task('references/fields', { paper, entries: [{ id: 'ref', raw: 'A. Reader. Fixture Reference. 2024.' }] });
        const resolve = await task('references/resolve', { paper, entries: [{ id: 'ref' }] });
        return { abstract, comparison, merged, segment, fields, resolve };
      }, { endpoint: fixture.endpoint, paper: paperId });
      assert.equal(tasks.abstract.modelName, 'question-fixture');
      assert.equal(tasks.comparison.modelName, 'compare-fixture');
      assert.deepEqual(fixture.requests.slice(0, 2), ['question-fixture', 'compare-fixture']);
      assert.equal(tasks.merged.modelName, 'compare-fixture');
      assert.deepEqual(tasks.merged.parts, ['跨页上半段', '跨页下半段']);
      assert.equal(tasks.segment.ok, true);
      assert.equal(tasks.segment.entries[0].title, 'Fixture Reference');
      assert.equal(tasks.fields.fields[0].title, 'Fixture Reference');
      assert.deepEqual(tasks.resolve.results, [{ id: 'ref', status: 'pending' }]);
      console.log('Official host: native drop handoff, scoped media access, abstract translation, separate model and all three reference routes');

      const fontFailures = [];
      page.on('console', (message) => {
        if (/Math\.sumPrecise is not a function|Cannot load system font: CM(?:BX|EX|MI|R|SY)\d+/i.test(message.text())) {
          fontFailures.push(message.text());
        }
      });
      await openPaper(page);
      await waitForPage(page, 1, 'pdfium');
      assert.equal(await chooseEngine(page), 'pdfium');
      assert.equal(nativeWorkers(pid).length, 1);
      assert.equal(await chooseEngine(page, 'pdfjs'), 'pdfjs');
      await waitForPage(page, 1, 'pdfjs');
      const show = page.getByRole('button', { name: '展开功能栏', exact: true });
      if (await show.isVisible()) await show.click();
      const clock = page.locator('[data-elr-docked-card="clock"]');
      await clock.getByRole('button', { name: '展开时钟', exact: true }).press('Enter');
      const grip = clock.locator('.elr-card-drag-grip');
      await grip.scrollIntoViewIfNeeded();
      const handle = await grip.boundingBox();
      await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
      await page.mouse.down();
      await page.locator('.elr-card-drag-shell').waitFor({ state: 'attached', timeout: 4500 });
      await page.keyboard.press('Escape');
      await page.mouse.up();
      await clock.locator('.elr-card-drag-grip').waitFor();
      const marks = page.locator('[data-elr-docked-card="marks"]');
      await marks.getByText('从旧标记表加载的批注').waitFor();
      await marks.locator('button:has(.elr-mark-locate-icon)').click();
      await waitForPage(page, 2, 'pdfjs');
      await officialGoto(page, 1);
      await page.getByRole('button', { name: '目录', exact: true }).click();
      await page.locator('.elr-pdf-outline.is-open').waitFor();
      await page.getByRole('button', { name: '目录', exact: true }).click();
      const zoom = page.getByRole('spinbutton', { name: '缩放比例', exact: true });
      await zoom.fill('45');
      await zoom.press('Enter');
      await officialGoto(page, 2);
      await page.getByRole('button', { name: '在文中搜索', exact: true }).click();
      const search = page.getByRole('search').locator('input');
      await search.fill('attention');
      await search.press('Enter');
      await page.locator('.elr-find-overlay.is-active').first().waitFor();
      await search.press('Escape');
      await search.waitFor({ state: 'hidden' });
      assert.match(await pageIndicator(page).textContent(), /^2\s*\//);
      await previousPage(page).click();
      await page.waitForFunction(async () => {
        const frame = document.querySelector('.elr-pdf-container');
        const first = frame?.querySelector('.pdfViewer .page[data-page-number="1"]');
        for (let i = 0; i < 8; i++) {
          await new Promise(requestAnimationFrame);
          if (!first || !/^1\s*\//.test(document.querySelector('.elr-reader-page')?.textContent)) return false;
          const top = first.getBoundingClientRect().top - frame.getBoundingClientRect().top;
          if (top < -1 || top > 20) return false;
        }
        return true;
      });

      await page.getByRole('button', { name: '设置', exact: true }).click();
      const settings = page.getByRole('dialog', { name: '模型设置' });
      await settings.getByRole('tab', { name: '阅读设置' }).click();
      await settings.getByRole('switch', { name: '打开文章后自动翻译全文' }).uncheck();
      await settings.getByRole('button', { name: '关闭设置' }).click();
      await compare(page).click();
      const excerpt = page.locator('.elr-parallel-sheet[data-pdf-sheet="1"] article').first();
      await excerpt.waitFor();
      await excerpt.getByRole('button', { name: '段落操作' }).click();
      await page.getByRole('menuitem', { name: '翻译此段' }).click();
      await excerpt.getByText('compare-fixture', { exact: true }).waitFor();
      await compare(page).click();
      await officialGoto(page, 4);
      await waitForPage(page, 4, 'pdfjs');
      const fontState = await page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts].filter(font => font.family.startsWith('g_') && font.status === 'loaded').length;
      });
      assert.ok(fontState > 1, 'PDF.js must load embedded fonts for the attention equation and body text');
      assert.deepEqual(fontFailures, []);
      assert.equal(await chooseEngine(page, 'pdfium'), 'pdfium');
      await waitForPage(page, 4, 'pdfium');
      const workers = nativeWorkers(pid);
      assert.equal(workers.length, 1);
      process.kill(workers[0]);
      await page.getByRole('button', { name: '放大', exact: true }).click();
      await page.locator('.pdfViewer canvas[data-pdf-raster="pdfjs-fallback"]').first().waitFor({ state: 'attached' });
      await page.locator('.pdfViewer .page[data-page-number="12"]').evaluate((node) => node.scrollIntoView({ block: 'start' }));
      await waitForPage(page, 12, ['pdfjs', 'pdfjs-fallback']);
      assert.equal(await chooseEngine(page), 'pdfium');
      await chooseEngine(page, 'pdfjs');
      await officialGoto(page, 4);
      await waitFor(async () => readDb((db) => db.prepare('SELECT page FROM documents WHERE id=?').get(paperId).page) === 4,
        'saved page 4');
      console.log('Official reader: outline, search, comparison translation model and single-worker PDF.js fallback');
    });

    await windowWith(join(profile, 'missing-pdfium.dll'), async (page) => {
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('elr.snapshot')).clockOpen), true);
      await openPaper(page);
      await waitForPage(page, 4, 'pdfjs');
      assert.equal(await chooseEngine(page), 'pdfjs');
      assert.equal(await chooseEngine(page, 'pdfium'), 'pdfium');
      await page.locator('.pdfViewer canvas[data-pdf-raster="pdfjs-fallback"]').first().waitFor({ state: 'attached' });
      await chooseEngine(page, 'pdfjs');
      console.log('Restart: restored chapter, preserved adjusted card layout and fell back with the PDFium DLL missing');
      for (const name of extras) {
        await page.getByRole('button', { name: '主页', exact: true }).click();
        const title = await page.evaluate(async (filename) => {
          const { papers } = await window.reader.paperLibrary();
          return papers.find((paper) => paper.name === filename)?.title;
        }, name);
        await openPaper(page, title || name.replace(/\.pdf$/i, ''));
        await waitForPage(page, 1, 'pdfjs');
        await officialGoto(page, 5);
        await compare(page).click();
        const sheet = page.locator('.elr-parallel-sheet[data-pdf-sheet="5"]');
        await sheet.locator('article').first().waitFor();
        await sheet.locator('figure.elr-parallel-media img').first().waitFor();
        console.log(`Extra PDF: ${name}, compare media on page 5`);
      }
      await page.getByRole('button', { name: '主页', exact: true }).click();
    });
  } finally { fixture.close(); }
}
