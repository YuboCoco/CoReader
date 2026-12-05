import assert from 'node:assert/strict';
import { openLibrary } from '../../src/library.mjs';

const oldQuote = '旧版 SQLite 批注引用';
const oldNote = '旧版 SQLite 批注正文';
const currentNote = '选区跨页批注';

const paperButton = (page) => page.locator('.pl-paper-title', { hasText: /Attention Is All You Need/ });
const openMarks = (page) => page.getByRole('button', { name: '高亮与批注', exact: true }).click();
const panel = (page) => page.getByRole('complementary', { name: '高亮与批注' });
const markPage = (number) => `.pdfViewer .page[data-page-number="${number}"]`;
const boxes = (page, number, id) => page.locator(`${markPage(number)} .preview-page-marks [data-mark-id="${id}"]`);

function editProfile(profile, apply) {
  const library = openLibrary(profile);
  try { return apply(library); } finally { library.close(); }
}

async function selectAcrossPages(page) {
  await page.evaluate(() => {
    const first = document.querySelector('.pdfViewer .page[data-page-number="1"]');
    const next = document.querySelector('.pdfViewer .page[data-page-number="2"]');
    const spans = (element) => [...element.querySelectorAll('.textLayer span')]
      .filter((span) => span.firstChild?.nodeType === Node.TEXT_NODE && span.firstChild.length > 2);
    const start = spans(first).at(-1).firstChild;
    const end = spans(next)[0].firstChild;
    const container = document.querySelector('.reader-container');
    container.scrollTop += next.getBoundingClientRect().top - container.getBoundingClientRect().top - 190;
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.setBaseAndExtent(start, Math.max(0, start.length - 14), end, Math.min(end.length, 22));
  });
  const toolbar = page.getByRole('toolbar', { name: '划词标记' });
  await toolbar.waitFor();
  return toolbar;
}

export async function verifyMarks({ windowWith, dll, profile, readDb, waitFor, waitForPage, goto, nativeWorkers, paperId }) {
  const [legacy] = editProfile(profile, (library) => library.addMark(paperId, { page: 2, kind: 'note',
    quote: oldQuote, note: oldNote, rects: [{ x: .28, y: .34, w: .15, h: .024 }] }));
  const rawOld = readDb(db => db.prepare('SELECT * FROM marks').all());
  const savedMarks = () => readDb(db => {
    const row = db.prepare("SELECT payload FROM reader_data WHERE paper=? AND kind='marks'").get(paperId);
    return row ? JSON.parse(row.payload) : [];
  });

  await windowWith(dll, async (page) => {
    page.on('pageerror', (error) => console.error(error.message));
    await paperButton(page).click();
    await openMarks(page);
    await panel(page).getByRole('button', { name: new RegExp(oldQuote) }).click();
    await waitForPage(page, 2, 'pdfjs');
    const oldBox = boxes(page, 2, legacy.id).first();
    await oldBox.waitFor();
    await page.waitForFunction((id) => {
      const box = document.querySelector(`.preview-page-marks [data-mark-id="${id}"]`);
      const rect = box?.getBoundingClientRect();
      return rect && Boolean(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest('.page[data-page-number="2"]'));
    }, legacy.id, { timeout: 4500 }).catch(async (error) => {
      const geometry = await oldBox.evaluate((box) => {
        const rect = box.getBoundingClientRect();
        const container = document.querySelector('.reader-container');
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return { rect: rect.toJSON(), viewport: container.getBoundingClientRect().toJSON(),
          scroll: [container.scrollLeft, container.scrollTop], hit: hit?.outerHTML.slice(0, 180) };
      });
      throw new Error('Old annotation did not reach the viewport: ' + JSON.stringify(geometry), { cause: error });
    });
    await oldBox.hover({ force: true });
    await page.getByRole('tooltip').filter({ hasText: oldNote }).waitFor({ timeout: 4500 });
    assert.equal(savedMarks().length, 0);
    console.log('Legacy marks table: anchored jump, hover preview and read-only open');
  });

  const oldSnapshot = { id: 'electron-existing-cross-page', kind: 'hl', hl: true, color: 'blue', note: '', text: 'Electron 旧跨页高亮',
    anchors: [{ page: 1, rects: [{ x: .23, y: .7, w: .2, h: .018 }] }, { page: 2, rects: [{ x: .2, y: .15, w: .16, h: .018 }] }] };
  const textOnly = { id: 'electron-text-only', text: 'The dominant sequence transduction models', note: '早期按原文定位的批注' };
  editProfile(profile, (library) => library.saveReaderData(paperId, 'marks', [
    { ...legacy, text: legacy.quote, hl: false }, oldSnapshot, textOnly,
  ]));
  let savedCross;
  let freshHighlight;

  await windowWith(dll, async (page, pid) => {
    await paperButton(page).click();
    await goto(page, 1);
    await waitForPage(page, 1, 'pdfjs');
    await page.getByRole('button', { name: '目录', exact: true }).click();
    const chapters = page.getByRole('navigation', { name: '章节导航' }).locator('.elr-outline-link');
    await chapters.first().waitFor({ timeout: 20000 });
    const targets = await chapters.evaluateAll(nodes => nodes.map(node => Number(node.querySelector('small').textContent)));
    const laterSection = targets.findIndex((number) => number >= 3);
    assert.ok(laterSection >= 0, 'expected a chapter on page 3 or later');
    await chapters.nth(laterSection).click();
    await waitForPage(page, targets[laterSection], 'pdfjs');
    await page.keyboard.press('Control+f');
    const search = page.getByRole('searchbox', { name: '搜索正文' });
    await search.fill('attention');
    const result = page.getByLabel('搜索结果');
    await result.filter({ hasText: /\d+ \/ \d+/ }).waitFor();
    const previous = Number((await result.textContent()).split('/')[0]);
    await search.press('Enter');
    await waitFor(async () => Number((await result.textContent()).split('/')[0]) !== previous, 'next search match');
    await search.press('Shift+Enter');
    await waitFor(async () => Number((await result.textContent()).split('/')[0]) === previous, 'previous search match');
    await search.fill('zzy nonexistent paper match');
    await result.filter({ hasText: '无匹配' }).waitFor();
    await page.keyboard.press('Escape');
    await search.waitFor({ state: 'detached' });
    console.log('PDF.js: chapter navigation, search count, previous/next, no results and close');

    await openMarks(page);
    await panel(page).getByRole('button', { name: /Electron 旧跨页高亮/ }).click();
    await waitForPage(page, 1, 'pdfjs');
    await boxes(page, 1, oldSnapshot.id).first().waitFor();
    await boxes(page, 1, textOnly.id).first().waitFor();
    await goto(page, 2);
    await waitForPage(page, 2, 'pdfjs');
    await boxes(page, 2, oldSnapshot.id).first().waitFor();
    let toolbar = await selectAcrossPages(page);
    await toolbar.getByRole('button', { name: '绿色高亮' }).click();
    freshHighlight = await waitFor(async () => savedMarks().find(mark => mark.color === 'green'), 'cross-page highlight');
    assert.deepEqual(freshHighlight.anchors.map(({ page }) => page), [1, 2]);
    toolbar = await selectAcrossPages(page);
    await toolbar.getByRole('button', { name: '批注', exact: true }).click();
    await page.getByRole('textbox', { name: '批注内容' }).fill(currentNote);
    await page.getByRole('button', { name: '保存批注' }).click();
    savedCross = await waitFor(async () => savedMarks().find(mark => mark.note === currentNote), 'cross-page annotation');
    assert.deepEqual(savedCross.anchors.map(({ page }) => page), [1, 2]);
    const display = panel(page).getByRole('listitem').filter({ hasText: currentNote });
    await display.getByRole('button', { name: '编辑批注' }).click();
    await page.getByRole('textbox', { name: '批注内容' }).fill(currentNote + '（已编辑）');
    await page.getByRole('button', { name: '保存批注' }).click();
    await display.getByText(currentNote + '（已编辑）', { exact: true }).waitFor();
    assert.deepEqual(savedMarks().find(mark => mark.id === savedCross.id).anchors, savedCross.anchors);

    await page.getByLabel('缩放', { exact: true }).selectOption('1.5');
    await display.locator('.preview-mark-quote').click();
    await waitForPage(page, 1, 'pdfjs');
    const position = await boxes(page, 1, savedCross.id).first().evaluate((mark) => ({ x: mark.style.left, y: mark.style.top }));
    assert.ok(Math.abs(parseFloat(position.x) - savedCross.anchors[0].rects[0].x * 100) < .001);
    assert.ok(Math.abs(parseFloat(position.y) - savedCross.anchors[0].rects[0].y * 100) < .001);
    await goto(page, 2);
    await waitForPage(page, 2, 'pdfjs');
    await boxes(page, 2, savedCross.id).first().waitFor();
    await page.getByLabel('PDF 渲染引擎').selectOption('pdfium');
    await waitForPage(page, 2, 'pdfium');
    await boxes(page, 2, savedCross.id).first().waitFor();
    const workers = nativeWorkers(pid);
    assert.equal(workers.length, 1);
    process.kill(workers[0]);
    await goto(page, 12);
    await waitForPage(page, 12, 'pdfjs-fallback');
    await display.locator('.preview-mark-quote').click();
    await boxes(page, 1, savedCross.id).first().waitFor();
    await page.keyboard.press('Control+f');
    await search.fill('attention');
    await result.filter({ hasText: /\d+ \/ \d+/ }).waitFor();
    console.log('Cross-page highlight and annotation: stored under separate IDs, edited in place, aligned at 150%, kept through PDFium and fallback');
  });

  await windowWith(dll, async (page) => {
    await paperButton(page).click();
    assert.equal(await page.getByLabel('PDF 渲染引擎').inputValue(), 'pdfjs');
    await openMarks(page);
    const edited = panel(page).getByRole('listitem').filter({ hasText: currentNote });
    await edited.getByText(currentNote + '（已编辑）', { exact: true }).waitFor();
    await edited.locator('.preview-mark-quote').click();
    await waitForPage(page, 1, 'pdfjs');
    await boxes(page, 1, savedCross.id).first().waitFor();
    await edited.getByRole('button', { name: '删除批注' }).click();
    await page.getByRole('button', { name: '确认删除' }).click();
    await edited.waitFor({ state: 'detached' });
    assert.ok(savedMarks().some(mark => mark.id === freshHighlight.id));
    assert.deepEqual(savedMarks().find(mark => mark.id === oldSnapshot.id), oldSnapshot);
    assert.deepEqual(readDb(db => db.prepare('SELECT * FROM marks').all()), rawOld);
    console.log('Restart and delete: existing SQLite row and Electron snapshot preserved, sibling highlight retained');
  });
}
