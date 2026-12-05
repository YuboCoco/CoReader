import assert from 'node:assert/strict';
import { openLibrary } from '../../src/library.mjs';
import { protectMath } from '../../src/renderer/pdf-media.mjs';

const sample = /Attention Is All You Need/;
const sheet = (page, number) => page.locator(`.elr-parallel-sheet[data-pdf-sheet="${number}"]`);
const compare = (page) => page.getByRole('button', { name: '对照阅读', exact: true });
const open = (page, name = sample) => page.locator('.pl-paper-title', { hasText: name }).click();
const article = (page, part) => sheet(page, part.page).locator(`article[data-pdf-paragraph="${part.paragraph}"]`);

async function enable(page) {
  const button = compare(page);
  if (await button.getAttribute('aria-pressed') !== 'true') await button.click();
  await page.getByRole('region', { name: 'PDF 对照译文' }).waitFor();
}

async function selectFixture(page, number) {
  const excerpts = sheet(page, number).locator('article .elr-paragraph-excerpt');
  await excerpts.first().waitFor({ timeout: 18000 });
  const parts = await excerpts.evaluateAll(nodes => nodes.map(node => ({
    paragraph: Number(node.closest('article').dataset.pdfParagraph), source: node.textContent,
  })));
  const part = parts.find(({ source }) => source.length > 100 && source.length < 1000
    && !protectMath(source).some(({ math }) => math));
  assert.ok(part, 'expected a paragraph without formula tokens to seed an exact old source');
  return { ...part, page: number, index: 30001 + part.paragraph };
}

export async function verifyParallel({ windowWith, dll, profile, readDb, waitFor, waitForPage, goto, nativeWorkers, paperId }) {
  const parts = [];
  await windowWith(dll, async (page) => {
    await open(page);
    const initial = Number(await page.getByLabel('页码', { exact: true }).inputValue());
    await waitForPage(page, initial, 'pdfjs');
    await goto(page, 1);
    await enable(page);
    parts.push(await selectFixture(page, 1), await selectFixture(page, 2));
  });

  const library = openLibrary(profile);
  try {
    const position = readDb(db => db.prepare('SELECT zoom FROM documents WHERE id=?').get(paperId));
    library.position(paperId, 1, position?.zoom || 1, 15);
    for (const part of parts) library.saveParallelBlock(paperId, part.page, {
      ...part, text: `Electron 测试译文 ${part.page}`, model: `旧模型 ${part.page}`,
    });
    library.saveParallelBlock(paperId, 1, { index: 20000, source: 'stale fixture source', text: '未配对的旧译文', model: '历史模型' });
  } finally { library.close(); }
  const oldRecords = readDb(db => db.prepare('SELECT * FROM parallel_translations ORDER BY page,paragraph').all());
  const first = parts[0];
  const second = parts[1];
  await windowWith(dll, async (page) => {
    await open(page);
    await page.getByRole('region', { name: 'PDF 对照译文' }).waitFor();
    await article(page, first).getByText('Electron 测试译文 1').waitFor();
    await article(page, second).getByText('旧模型 2').waitFor();
    await sheet(page, 1).getByText(/旧译文未能定位到原文/).click();
    await sheet(page, 1).getByText('未配对的旧译文').waitFor();
    const divider = page.getByRole('separator', { name: '调整原文和译文宽度' });
    const ratio = Number(await divider.getAttribute('aria-valuenow'));
    await divider.press('ArrowRight');
    assert.equal(Number(await divider.getAttribute('aria-valuenow')), ratio + 3);
    const edge = await divider.boundingBox();
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
    await page.mouse.down();
    await page.mouse.move(edge.x - 30, edge.y + edge.height / 2);
    await page.locator('.elr-resize-curtain-clip').waitFor();
    await page.mouse.up();
    await page.locator('.elr-resize-curtain-clip').waitFor({ state: 'detached' });
    await waitFor(async () => Number(await divider.getAttribute('aria-valuenow')) < ratio + 3, 'divider resize');

    await article(page, second).click();
    await waitForPage(page, 2, 'pdfjs');
    assert.equal(await article(page, second).getAttribute('data-focused'), 'true');
    const visibleOriginal = await page.locator('.reader-container .page[data-page-number="2"]').evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const frame = node.closest('.reader-container').getBoundingClientRect();
      return rect.bottom > frame.top && rect.top < frame.bottom;
    });
    assert.ok(visibleOriginal);

    const textScroll = page.getByLabel('译文段落');
    await textScroll.focus();
    await textScroll.evaluate((node) => {
      const target = node.querySelector('[data-pdf-sheet="1"]');
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      node.scrollTop += target.getBoundingClientRect().top - node.getBoundingClientRect().top + 10;
    });
    await waitFor(async () => (await page.getByLabel('页码', { exact: true }).inputValue()) === '1', 'translation scrolling synchronizes original');
    const original = page.getByLabel('PDF 原文');
    await original.evaluate((node) => {
      const target = node.querySelector('.page[data-page-number="2"]');
      node.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      node.scrollTop += target.getBoundingClientRect().top - node.getBoundingClientRect().top + 45;
    });
    await page.waitForFunction(() => {
      const scroller = document.querySelector('.elr-parallel-scroll');
      const sheet = scroller.querySelector('[data-pdf-sheet="2"]');
      return Math.abs(sheet.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < scroller.clientHeight;
    });
    console.log('Parallel reading: old translation and original model, source mismatch separated, both scroll directions and original jump');

    await article(page, first).getByRole('button', { name: '段落操作' }).click();
    await page.getByRole('menuitem', { name: '与另一段合并已有译文' }).click();
    await article(page, second).click();
    await waitFor(async () => readDb(db => db.prepare('SELECT count(*) AS n FROM parallel_merges').get().n) === 2, 'atomic merge');
    assert.deepEqual(readDb(db => db.prepare('SELECT page,model FROM parallel_merges ORDER BY page').all()).map(({ page, model }) => [page, model]),
      [[1, '旧模型 1'], [2, '旧模型 2']]);
    await article(page, first).getByRole('button', { name: '段落操作' }).click();
    await page.getByRole('menuitem', { name: '删除此段' }).click();
    await article(page, first).waitFor({ state: 'detached' });
    await article(page, second).getByText('Electron 测试译文 2').waitFor();
  });

  await windowWith(dll, async (page, pid) => {
    await open(page);
    await page.getByRole('region', { name: 'PDF 对照译文' }).waitFor();
    await article(page, second).getByText('已合并', { exact: true }).waitFor();
    assert.equal(await article(page, first).count(), 0);
    await page.getByRole('button', { name: '恢复已删除的段落' }).click();
    await page.getByRole('button', { name: '恢复此段' }).click();
    await article(page, first).getByText('Electron 测试译文 1').waitFor();
    await article(page, second).getByRole('button', { name: '段落操作' }).click();
    await page.getByRole('menuitem', { name: '取消合并翻译' }).click();
    await waitFor(async () => readDb(db => db.prepare('SELECT count(*) AS n FROM parallel_merges').get().n) === 0, 'unmerge');
    assert.equal(await page.getByLabel('PDF 渲染引擎').inputValue(), 'pdfjs');
    await goto(page, 6);
    await page.getByLabel('PDF 渲染引擎').selectOption('pdfium');
    await waitForPage(page, 6, 'pdfium');
    const workers = nativeWorkers(pid);
    assert.equal(workers.length, 1);
    process.kill(workers[0]);
    await goto(page, 11);
    await waitForPage(page, 11, 'pdfjs-fallback');
    await sheet(page, 11).locator('article').first().waitFor();
    await compare(page).click();
    assert.equal(await page.getByRole('region', { name: 'PDF 对照译文' }).count(), 0);
    console.log('Restart: restored compare mode and edits; single PDFium worker exited and compare stayed available with PDF.js');
  });
  assert.deepEqual(readDb(db => db.prepare('SELECT * FROM parallel_translations ORDER BY page,paragraph').all()), oldRecords);

  const extras = readDb(db => db.prepare('SELECT name FROM documents WHERE id<>? ORDER BY name').all(paperId));
  if (extras.length) await windowWith(dll, async (page) => {
    for (const [index, { name }] of extras.entries()) {
      await open(page, new RegExp(name.replace(/\.pdf$/i, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      await waitForPage(page, 1, 'pdfjs');
      await enable(page);
      const number = 5;
      await goto(page, number);
      const current = sheet(page, number);
      await current.locator('article').first().waitFor({ timeout: 20000 });
      const media = current.locator('figure.elr-parallel-media');
      assert.ok(await media.count(), 'expected graphics or formulas on page ' + number);
      await media.locator('img').first().waitFor({ timeout: 15000 });
      await current.locator('article').first().press('Enter');
      await waitForPage(page, number, 'pdfjs');
      console.log(`PDF figure/formula and source navigation: ${name}, page ${number}`);
      if (index < extras.length - 1) await page.getByRole('button', { name: '返回论文库' }).click();
    }
  });
}
