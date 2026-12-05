import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const frame = (page, key) => page.locator(`[data-card="${key}"]:visible`);
const center = (rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

async function drag(page, grip) {
  await grip.click({ trial: true });
  const origin = center(await grip.boundingBox());
  await page.mouse.move(origin.x, origin.y);
  await page.mouse.down();
  await page.locator('.preview-card-ghost').waitFor({ timeout: 3000 }).catch(async (error) => {
    const state = await page.evaluate(({ x, y }) => ({ hit: document.elementFromPoint(x, y)?.outerHTML.slice(0, 250),
      pressed: document.querySelector('[data-pressed]')?.dataset.cardAnchor }), origin);
    throw new Error(JSON.stringify({ origin, state }), { cause: error });
  });
  return origin;
}

export async function verifyWorkspaceGestures({ windowWith, dll, profile, waitFor, waitForPage }) {
  await writeFile(join(profile, 'card-layout.json'), JSON.stringify({
    dock: 'right', sideDock: 'right', cards: ['notes', 'terms', 'summary', 'clock'],
    dockRows: [{ left: 'notes', right: 'terms' }, { wide: 'summary' }, { wide: 'clock' }],
    cardHeights: { notes: 165, terms: 165, summary: 164, clock: 165 },
  }));

  async function open(page) {
    await page.locator('.pl-paper-title', { hasText: /Attention Is All You Need/ }).click();
    await waitForPage(page, 1, 'pdfjs');
    await page.getByRole('button', { name: '功能卡片', exact: true }).click();
    await frame(page, 'clock').waitFor();
  }
  await windowWith(dll, async (page) => {
    await open(page);
    const terms = frame(page, 'terms');
    const notes = frame(page, 'notes');
    const resize = center(await terms.locator('[data-edge="s"]').boundingBox());
    await page.mouse.move(resize.x, resize.y);
    await page.mouse.down();
    await page.mouse.move(resize.x, resize.y + 36);
    assert.equal(await page.locator('.preview-card-resize-box').count(), 2);
    await page.mouse.up();
    await waitFor(async () => Math.abs((await notes.boundingBox()).height - 201) < 2, 'linked height 201');
    assert.ok(Math.abs((await terms.boundingBox()).height - 201) < 2);
    await terms.getByRole('button', { name: '折叠卡片' }).click();
    await notes.getByRole('button', { name: '展开卡片' }).waitFor();
    await terms.getByRole('button', { name: '展开卡片' }).click();
    await notes.getByRole('button', { name: '折叠卡片' }).waitFor();
    const summaryGrip = frame(page, 'summary').getByRole('button', { name: '拖动论文分析' });
    await drag(page, summaryGrip);
    await page.mouse.up();
    await summaryGrip.waitFor();
    const before = await terms.getAttribute('data-slot');
    await drag(page, notes.getByRole('button', { name: '拖动笔记' }));
    assert.equal(await terms.getAttribute('data-slot'), 'wide');
    await page.keyboard.press('Escape');
    await page.locator('.preview-card-ghost').waitFor({ state: 'detached' });
    assert.equal(await terms.getAttribute('data-slot'), before);
    const clockGrip = frame(page, 'clock').getByRole('button', { name: '拖动时钟' });
    await clockGrip.scrollIntoViewIfNeeded();
    const grid = page.locator('.preview-card-grid');
    await grid.evaluate((node) => { node.scrollTop = 0; });
    const clockOrigin = await clockGrip.boundingBox();
    assert.ok(clockOrigin.y < 880);
    const destination = center(await frame(page, 'summary').boundingBox());
    await drag(page, clockGrip);
    await page.mouse.move(destination.x, destination.y);
    await page.getByRole('status', { name: '' }).filter({ hasText: '松手合并' }).waitFor();
    await page.mouse.up();
    await frame(page, 'clock').getByRole('button', { name: '切换堆叠卡片' }).click();
    await frame(page, 'summary').getByRole('button', { name: '拆分卡片' }).click();
    await frame(page, 'clock').getByRole('button', { name: '拖动时钟' }).waitFor();
    await page.getByRole('button', { name: '管理功能卡片' }).click();
    await page.getByLabel('功能栏位置').selectOption('bottom');
    await page.locator('.preview-dock-bottom').waitFor();
    const notesGrip = frame(page, 'notes').getByRole('button', { name: '拖动笔记' });
    await notesGrip.scrollIntoViewIfNeeded();
    await drag(page, notesGrip);
    assert.equal(await page.locator('.preview-card-ghost').getAttribute('data-vertical'), 'true');
    const pdf = await page.getByLabel('PDF 原文').boundingBox();
    await page.mouse.move(pdf.x + pdf.width * .7, pdf.y + 100);
    await page.locator('.preview-card-ghost[data-vertical="false"]').waitFor();
    await page.mouse.up();
    await frame(page, 'notes').locator('xpath=self::*[@data-floating="true"]').waitFor();
    console.log('Tauri workspace confirmed linked resizing, paired vacancy, Escape, press without move, merge/flip/split and vertical-to-horizontal undocking');

    await page.getByRole('button', { name: '管理功能卡片' }).click();
    const popup = page.getByLabel('管理功能卡片', { exact: true });
    await popup.getByRole('checkbox', { name: '时钟' }).uncheck();
    const tile = popup.getByRole('button', { name: '拖动时钟' });
    await tile.scrollIntoViewIfNeeded();
    await drag(page, tile);
    await page.mouse.move(pdf.x + pdf.width * .3, pdf.y + 110);
    await page.mouse.up();
    assert.equal(await frame(page, 'clock').getAttribute('data-floating'), 'true');

    const dates = ['20261202', '20261201'];
    const cache = join(profile, 'bing-wallpapers');
    await mkdir(join(cache, 'images'), { recursive: true });
    const today = new Date();
    const updatedDay = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')].join('');
    await writeFile(join(cache, 'catalog-zh-CN.json'), JSON.stringify({ updatedDay,
      items: dates.map((date) => ({ date, title: date, urlbase: '/ignored-' + date })) }));
    for (const [index, date] of dates.entries()) {
      const data = await page.evaluate((color) => {
        const canvas = document.createElement('canvas');
        canvas.width = 32; canvas.height = 18;
        const ctx = canvas.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, 32, 18);
        return canvas.toDataURL('image/jpeg').split(',')[1];
      }, index ? '#246cb2' : '#c75428');
      await writeFile(join(cache, 'images', `zh-CN-${date}-uhd.jpg`), Buffer.from(data, 'base64'));
    }
    await page.getByRole('button', { name: '外观', exact: true }).click();
    const appearance = page.getByRole('dialog', { name: '工作区外观' });
    await appearance.getByLabel('主题').selectOption('light');
    await appearance.getByRole('checkbox', { name: 'Bing 壁纸' }).check();
    const brand = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--elr-bing-brand'));
    await waitFor(async () => Boolean(await brand()), 'first Bing accent');
    const firstBrand = await brand();
    await appearance.getByLabel('壁纸日期').selectOption(dates[1]);
    await waitFor(async () => { const value = await brand(); return value && value !== firstBrand; }, 'second Bing accent');
    await appearance.getByRole('button', { name: '完成' }).click();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const grip = frame(page, 'clock').getByRole('button', { name: '拖动时钟' });
    await drag(page, grip);
    const material = await page.locator('.preview-card-ghost-shape').evaluate((node) => ({
      filter: getComputedStyle(node).backdropFilter, animations: node.getAnimations().length,
    }));
    assert.notEqual(material.filter, 'none');
    assert.equal(material.animations, 0);
    await page.keyboard.press('Escape');
    console.log('Tauri workspace confirmed drawer drag, light scheme, cached Bing palette change and static glass under reduced motion');
  });

  await windowWith(dll, async (page) => {
    await open(page);
    await page.locator('.preview-dock-bottom').waitFor();
    assert.equal(await frame(page, 'notes').getAttribute('data-floating'), 'true');
    assert.equal(await frame(page, 'clock').getAttribute('data-floating'), 'true');
    assert.equal(await page.locator('html').getAttribute('data-preview-scheme'), 'light');
    await drag(page, frame(page, 'clock').getByRole('button', { name: '拖动时钟' }));
    const dock = await page.locator('.preview-card-grid').boundingBox();
    await page.mouse.move(dock.x + dock.width * .4, dock.y + 30);
    await page.locator('.preview-card-ghost[data-vertical="true"]').waitFor();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.equal(await frame(page, 'clock').getAttribute('data-floating'), 'true');
    await page.getByRole('button', { name: '目录', exact: true }).click();
    await page.getByRole('complementary', { name: '文献目录' }).waitFor();
    const reader = page.getByLabel('PDF 原文');
    const rect = await reader.boundingBox();
    await page.mouse.move(rect.x + rect.width * .55, rect.y + rect.height * .52);
    for (let index = 0; index < 6; index++) {
      const initial = await reader.evaluate((node) => node.scrollTop);
      await page.mouse.wheel(0, 85);
      await page.waitForFunction(({ selector, initial }) => document.querySelector(selector).scrollTop > initial,
        { selector: '[aria-label="PDF 原文"]', initial });
    }
    console.log('Restart retained dock, floating positions and theme; six native wheel inputs scrolled the PDF with the outline open');
  });
}
