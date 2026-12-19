import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { openLibrary } from '../../src/library.mjs';
import { noteMarkdown } from '../../src/renderer/note-markdown.mjs';
import { prepareProfile, project } from './prepare-profile.mjs';
import { startCardService } from './card-service.mjs';
import { verifyOfficial } from './verify-official.mjs';
import { verifyShell } from './verify-shell.mjs';
import { runHeadlessWindow } from './headless-bridge.mjs';

if (process.platform !== 'win32') throw new Error('This UI check uses the Windows WebView2 debugger');
const documentInputs = process.argv.flatMap((arg, index, args) => arg === '--pdf' && args[index + 1] ? [args[index + 1]] : []);
const profile = await prepareProfile('verify-' + randomUUID(), documentInputs);
const bingCache = join(profile, 'bing-wallpapers');
for (const kind of ['thumbs', 'full']) await mkdir(join(bingCache, kind), { recursive: true });
const bingDay = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
for (const market of ['zh-CN', 'en-US']) {
  await writeFile(join(bingCache, 'catalog-' + market + '.json'), JSON.stringify({
    updatedDay: bingDay,
    items: [{ date: bingDay, title: 'Local verification image', copyright: '', urlbase: '/fixture' }],
  }));
  for (const kind of ['thumbs', 'full']) {
    await copyFile(join(project, 'assets/reading-patterns/orange-grove.jpg'),
      join(bingCache, kind, market + '-' + bingDay + '.jpg'));
  }
}
const dbPath = join(profile, 'library.sqlite');
const worker = join(project, 'crates/coreader-pdf/target/release/coreader-pdf-worker.exe');
const dll = join(project, 'node_modules/.coreader-pdfium-tools/bin/pdfium.dll');
const executable = join(resolve(project, process.env.CARGO_TARGET_DIR || 'src-tauri/target'),
  'debug/coreader-tauri-preview.exe');
const paperId = readDb((db) => db.prepare("SELECT id FROM documents WHERE name LIKE 'Attention Is All You Need%'").get().id);
const pdfPath = join(profile, 'papers', paperId + '.pdf');
const pdfHash = async () => createHash('sha256').update(await readFile(pdfPath)).digest('hex');
const original = await pdfHash();
const notesOnly = process.argv.includes('--notes-only');
const marksOnly = process.argv.includes('--marks-only');
const parallelOnly = process.argv.includes('--parallel-only');
const cardsOnly = process.argv.includes('--cards-only');
const headless = process.argv.includes('--headless');
if (headless && !process.argv.includes('--shell-only')) throw new Error('完整回归需要真实 WebView2，请去掉 --headless。');
const legacyBody = { type: 'doc', content: [
  { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '隔离夹具' }] },
  { type: 'paragraph', attrs: { textAlign: 'center', lineHeight: '1.5', indent: 1 }, content: [
    { type: 'text', text: '旧笔记正文', marks: [{ type: 'bold' }, { type: 'textStyle', attrs: { fontSize: '18px', color: '#2568b9', backgroundColor: '#fff1a8' } }] },
    { type: 'hardBreak' }, { type: 'text', text: 'value', marks: [{ type: 'code' }] },
  ] },
  { type: 'orderedList', attrs: { start: 3, type: 'i' }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '列表条目' }] }] }] },
  { type: 'codeBlock', attrs: { language: 'rust' }, content: [{ type: 'text', text: 'let n = 1;' }] },
] };
const library = openLibrary(profile);
let legacy;
try {
  if (notesOnly) library.position(paperId, 4, 1.5, 15);
  const note = library.createNote(paperId);
  legacy = library.saveNote(note.id, { revision: 0, page: 2, title: 'Electron 旧笔记', body: legacyBody });
} finally {
  library.close();
}
const originalNotes = readDb((db) => db.prepare('SELECT * FROM notes').all());

function readDb(callback) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return callback(db);
  } finally {
    db.close();
  }
}

async function waitFor(check, label) {
  for (let index = 0; index < 120; index++) {
    const value = await check().catch(() => null);
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function endpoint() {
  const listener = createServer();
  await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const url = 'http://127.0.0.1:' + listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return url;
}

async function windowWith(libraryPath, check) {
  if (headless) {
    const service = await startCardService(profile);
    try {
      await runHeadlessWindow({ distDir: join(project, 'dist-tauri-preview'), profile, service, check });
    } finally {
      service.close();
    }
    return;
  }
  const url = await endpoint();
  const processHandle = spawn(executable, [], {
    cwd: project,
    env: {
      ...process.env,
      COREADER_TAURI_PREVIEW_DIR: profile,
      COREADER_PDFIUM_WORKER: worker,
      COREADER_PDFIUM_LIBRARY: libraryPath,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + new URL(url).port,
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  processHandle.on('error', (error) => console.error(error.message));
  let browser;
  try {
    await waitFor(async () => (await fetch(url + '/json/version')).ok, 'WebView2 CDP');
    browser = await chromium.connectOverCDP(url, { timeout: 6000 });
    const page = await waitFor(async () => browser.contexts()[0]?.pages().find(page => page.url().includes('tauri.localhost')),
      'the Tauri preview');
    page.on('pageerror', (error) => console.error('WebView2:', error.message));
    await page.locator(':is(.pl-home, .elr-reader-page):visible').first().waitFor({ timeout: 15000 });
    await page.locator('#startup-screen').waitFor({ state: 'detached', timeout: 15000 });
    const skip = page.locator('.elr-welcome-backdrop').getByRole('button', { name: '跳过' });
    await skip.click({ timeout: 2500 }).catch(() => {});
    await check(page, processHandle.pid);
  } finally {
    if (processHandle.pid && processHandle.exitCode === null) {
      spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + processHandle.pid + ' -ErrorAction SilentlyContinue).CloseMainWindow() | Out-Null'],
      { windowsHide: true, timeout: 5000 });
      await waitFor(async () => processHandle.exitCode !== null, 'the preview window to exit')
        .catch(() => processHandle.kill());
    }
    await browser?.close().catch(() => {});
  }
}

async function waitForPage(page, number, source) {
  await page.waitForFunction(({ number, source }) => {
    const view = document.querySelector('.pdfViewer .page[data-page-number="' + number + '"]');
    const canvas = view?.querySelector('.canvasWrapper canvas');
    const selected = canvas?.dataset.pdfRaster || 'pdfjs';
    return Boolean(canvas?.width && view.querySelector('.textLayer span')
      && (Array.isArray(source) ? source.includes(selected) : selected === source));
  }, { number, source }, { timeout: 12000 }).catch(async (error) => {
    const state = await page.locator('.pdfViewer .page').evaluateAll((pages) => pages.flatMap((view) => {
      const canvas = view.querySelector('.canvasWrapper canvas');
      return canvas?.width ? [{ page: view.dataset.pageNumber, raster: canvas.dataset.pdfRaster, text: !!view.querySelector('.textLayer span') }] : [];
    }));
    throw new Error(`Page ${number}, expected ${source}: ${JSON.stringify(state)}`, { cause: error });
  });
}

function nativeWorkers(parentPid) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process -ErrorAction Stop -Filter "ParentProcessId = ' + parentPid
      + " AND Name = 'coreader-pdf-worker.exe'\" | Select-Object -ExpandProperty ProcessId"],
  { windowsHide: true, encoding: 'utf8', timeout: 9000 });
  if (result.status !== 0) throw new Error(result.stderr || 'Cannot inspect the preview worker');
  return result.stdout.trim().split(/\s+/).filter(Boolean).map(Number);
}

if (process.argv.includes('--shell-only')) {
  await verifyShell({ windowWith, dll, readDb, waitFor, paperId });
  process.exit(0);
}

if (!notesOnly) {
  const extras = documentInputs.length ? readDb(db => db.prepare('SELECT name FROM documents WHERE id<>? ORDER BY name').all(paperId)).map(({ name }) => name) : [];
  await verifyOfficial({ windowWith, dll, profile, pdfPath, paperId, readDb, waitFor, waitForPage, nativeWorkers, extras });
  assert.equal(await pdfHash(), original);
  assert.deepEqual(readDb(db => db.prepare('SELECT * FROM notes').all()), originalNotes);
  if (cardsOnly || marksOnly || parallelOnly || process.argv.includes('--gestures-only') || process.argv.includes('--official-only')) process.exit(0);
}

function savedNote() {
  return readDb(db => db.prepare('SELECT * FROM notes WHERE id=?').get(legacy.id));
}

function confirmSave(pid, initial) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    join(import.meta.dirname, 'verify-save-dialog.ps1')], {
    env: { ...process.env, COREADER_SAVE_PID: String(pid),
      COREADER_SAVE_INITIAL: initial, COREADER_SAVE_TITLE: '导出 Markdown', TEMP: profile, TMP: profile },
    windowsHide: true, encoding: 'utf8', timeout: 16000,
  });
  if (result.status !== 0) throw new Error((result.stdout || '') + (result.stderr || 'Cannot complete test export dialog'));
  return result.stdout.trim();
}

async function globalNotebook(page) {
  const home = page.getByRole('button', { name: '主页', exact: true });
  if (await home.isVisible()) await home.click();
  await page.getByRole('button', { name: '全局笔记', exact: true }).click();
  await page.getByRole('heading', { name: '全局笔记' }).waitFor();
}

const sharedTitle = 'Tauri 全局修改';
const draftTitle = '重载后恢复的笔记';
const noteRaster = notesOnly ? 'pdfium' : 'pdfjs';
await windowWith(dll, async (page, pid) => {
  await page.locator('.pl-paper-title', { hasText: /Attention Is All You Need/ }).click();
  await waitForPage(page, 4, noteRaster);
  const show = page.getByRole('button', { name: '展开功能栏', exact: true });
  if (await show.isVisible()) await show.click();
  const card = page.locator('[data-elr-docked-card="notes"], [data-elr-floating-card="notes"]').first();
  await card.waitFor();
  const panel = card.locator('.elr-notes');
  await panel.locator('.elr-notes-item').filter({ hasText: legacy.title }).click();
  const title = panel.getByRole('textbox', { name: '笔记标题' });
  const body = panel.getByRole('textbox', { name: '笔记正文' });
  await body.getByText('旧笔记正文').waitFor();
  assert.equal(await body.locator('strong').textContent(), '旧笔记正文');
  assert.equal(await body.getAttribute('contenteditable'), 'false');
  assert.equal(await title.count(), 0);
  await panel.getByRole('button', { name: '编辑', exact: true }).click();
  await title.fill('Tauri 本文修改');
  await waitFor(async () => savedNote().title === 'Tauri 本文修改', 'paper note autosave');
  assert.deepEqual(JSON.parse(savedNote().body), legacy.body);
  await panel.getByRole('button', { name: '加入全局', exact: true }).click();
  await panel.getByText('已加入全局').waitFor();
  const backToList = panel.getByRole('button', { name: '返回列表', exact: true });
  if (await backToList.isVisible()) await backToList.click();
  await panel.getByRole('button', { name: '全局笔记', exact: true }).click();
  await panel.locator('.elr-notes-item').filter({ hasText: 'Tauri 本文修改' }).click();
  await panel.getByRole('button', { name: '编辑', exact: true }).click();
  await title.fill(sharedTitle);
  await waitFor(async () => savedNote().title === sharedTitle, 'global note autosave');
  const row = savedNote();
  assert.equal(row.in_global, 1);
  assert.equal(row.paper, paperId);
  assert.equal(row.page, 2);
  assert.deepEqual(JSON.parse(row.body), legacy.body);
  assert.equal(readDb(db => db.prepare('SELECT count(*) AS count FROM notes').get().count), 1);
  const conflict = await page.evaluate(async ({ id, body, revision }) => {
    try {
      await window.__TAURI__.core.invoke('reader_note_save', { id, input: { revision, title: '过期写入', page: 2, body } });
      return '';
    } catch (error) { return String(error); }
  }, legacy);
  assert.match(conflict, /笔记已有更新/);
  assert.equal(savedNote().title, sharedTitle);
  await panel.getByRole('button', { name: '笔记操作' }).click();
  await panel.getByRole('button', { name: '导出 Markdown' }).click();
  const exported = join(profile, 'exports', sharedTitle + '.md');
  let dialogControls;
  try { dialogControls = confirmSave(pid, sharedTitle); }
  catch (error) {
    const issues = await panel.getByRole('alert').allTextContents();
    throw new Error([error.message, ...issues].join('\n'));
  }
  await panel.getByText('Markdown 已导出').waitFor({ timeout: 12000 }).catch(async (error) => {
    const issues = await panel.getByRole('alert').allTextContents();
    throw new Error([error.message, dialogControls, ...issues, await panel.getByRole('status').allTextContents()].join('\n'));
  });
  const expected = noteMarkdown({ ...legacy, title: sharedTitle });
  assert.equal(await readFile(exported, 'utf8'), expected);
  console.log('Tauri: old rich-text formatting, autosave, one record across both views and native Markdown export');
});

await windowWith(dll, async (page) => {
  await globalNotebook(page);
  const notebook = page.locator('.pl-notes-main');
  await notebook.locator('.elr-notes-item').filter({ hasText: sharedTitle }).click();
  const title = notebook.getByRole('textbox', { name: '笔记标题' });
  await notebook.getByRole('heading', { name: sharedTitle }).waitFor();
  await notebook.locator('.elr-notes-source-link').filter({ hasText: '第 2 页' }).click();
  await waitForPage(page, 2, noteRaster);
  assert.equal(Number((await page.locator('.elr-reader-page').textContent()).split('/')[0]), 2);
  await page.getByRole('button', { name: '主页', exact: true }).click();
  await page.getByRole('button', { name: /^全部论文/ }).waitFor();
  await globalNotebook(page);
  await notebook.getByRole('button', { name: '新建笔记' }).click();
  await notebook.locator('.elr-notes-item[aria-current="true"]').filter({ hasText: '未命名笔记' }).waitFor({ state: 'attached' });
  await waitFor(async () => await title.inputValue() === '', 'the new note editor');
  await title.fill('隔离临时全局笔记');
  const created = await waitFor(async () => readDb(db => db.prepare("SELECT id FROM notes WHERE title='隔离临时全局笔记'").get()), 'new global note');
  await notebook.getByRole('textbox', { name: '笔记正文' }).fill('隔离临时正文');
  await waitFor(async () => readDb(db => db.prepare('SELECT preview FROM notes WHERE id=?').get(created.id).preview === '隔离临时正文'),
    'new note body autosave');
  const body = notebook.getByRole('textbox', { name: '笔记正文' });
  for (const label of ['插入图片', '插入链接']) {
    assert.equal(await notebook.locator('.elr-notes-format-insert button[aria-label="' + label + '"] svg').count(), 1);
    assert.equal(await notebook.locator('.elr-notes-more-formats button[aria-label="' + label + '"] svg').count(), 1);
  }
  await body.evaluate(async (element) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 700;
    const context = canvas.getContext('2d');
    context.fillStyle = '#2657a9';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([blob], 'isolated.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  });
  const pasted = body.locator('img[alt="isolated.png"]');
  await pasted.waitFor();
  await waitFor(async () => await pasted.evaluate((image) => image.naturalWidth > 0), 'decoded clipboard image');
  const imageSize = await pasted.evaluate((image) => {
    window.fixtureNoteImage = image;
    const { width, height } = image.getBoundingClientRect();
    return { width, height, naturalWidth: image.naturalWidth, opacity: getComputedStyle(image).opacity };
  });
  assert.equal(imageSize.naturalWidth, 1000);
  assert.equal(imageSize.opacity, '1');
  assert.ok(imageSize.width <= 460 && imageSize.height <= 260 && Math.abs(imageSize.width / imageSize.height - 10 / 7) < .02);
  await title.fill('隔离临时全局笔记 修订');
  await title.fill('隔离临时全局笔记');
  assert.equal(await pasted.evaluate((image) => image === window.fixtureNoteImage && image.complete), true);
  const insertLink = notebook.getByRole('button', { name: '插入链接', exact: true });
  if (!await insertLink.isVisible()) await notebook.getByRole('button', { name: '更多格式', exact: true }).click();
  await insertLink.click();
  const targetLink = 'https://example.invalid/note-link';
  await notebook.getByLabel('链接地址').fill(targetLink);
  await notebook.getByRole('button', { name: '保存链接', exact: true }).click();
  const link = body.locator(`a[href="${targetLink}"]`);
  await link.waitFor({ timeout: 5000 }).catch(async (error) => {
    const state = await body.evaluate((element) => ({
      contents: element.editor?.getJSON(), selection: element.editor?.state.selection.toJSON(),
    }));
    throw new Error(`Could not find inserted note link: ${JSON.stringify(state)}`, { cause: error });
  });
  await page.evaluate(() => {
    window.noteLinkClicks = [];
    window.reader.openLink = async (href) => { window.noteLinkClicks.push(href); };
  });
  await link.click();
  assert.deepEqual(await page.evaluate(() => window.noteLinkClicks), []);
  await link.click({ modifiers: ['Control'] });
  assert.deepEqual(await page.evaluate(() => window.noteLinkClicks), [targetLink]);
  await notebook.getByRole('button', { name: '完成', exact: true }).click();
  await notebook.getByRole('heading', { name: '隔离临时全局笔记' }).waitFor();
  assert.equal(await body.getAttribute('contenteditable'), 'false');
  assert.equal(await pasted.evaluate((image) => image === window.fixtureNoteImage && image.complete), true);
  await link.click();
  assert.deepEqual(await page.evaluate(() => window.noteLinkClicks), [targetLink, targetLink]);
  console.log('Notes: decoded and size-limited clipboard image, stable photo node through edits and read mode, and link clicks');
  await notebook.getByRole('button', { name: '笔记操作' }).click();
  await notebook.getByRole('button', { name: '删除笔记', exact: true }).click();
  await notebook.getByRole('button', { name: '确认删除' }).click();
  await waitFor(async () => readDb(db => db.prepare('SELECT count(*) AS count FROM notes').get().count === 1), 'deleted test note');
  console.log('Restart: saved note, global-to-original page jump, new note and delete');

  await notebook.locator('.elr-notes-item').filter({ hasText: sharedTitle }).click();
  await notebook.getByRole('button', { name: '编辑', exact: true }).click();
  await title.waitFor();
  await page.evaluate(() => {
    const timer = window.setTimeout.bind(window);
    window.setTimeout = (callback, ms, ...args) => timer(callback, ms === 600 ? 60_000 : ms, ...args);
  });
  await title.fill(draftTitle);
  await notebook.getByText('保存中…').waitFor();
  assert.equal(savedNote().title, sharedTitle);
  await page.reload();
  await globalNotebook(page);
  await notebook.locator('.elr-notes-item').filter({ hasText: sharedTitle }).click();
  await notebook.getByText('已恢复未保存的草稿，请点击重试。').waitFor();
  await notebook.getByRole('heading', { name: draftTitle }).waitFor();
  await notebook.getByRole('button', { name: '重试', exact: true }).click();
  await waitFor(async () => savedNote().title === draftTitle, 'recovered draft save');
  console.log('Unsaved draft restored on reload and saved to its original record');
});

const electronReadback = openLibrary(profile);
try {
  const note = electronReadback.getNote(legacy.id);
  assert.equal(note.title, draftTitle);
  assert.deepEqual(note.body, legacy.body);
  assert.equal(electronReadback.listNotes(paperId)[0].id, electronReadback.listNotes()[0].id);
} finally {
  electronReadback.close();
}
assert.equal(await pdfHash(), original);
console.log('Electron API reopens the Rust-saved note with identical ID and rich text');
