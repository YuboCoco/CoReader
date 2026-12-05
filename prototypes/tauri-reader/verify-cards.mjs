import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { protectMath } from '../../src/renderer/pdf-media.mjs';

const labels = ['划词翻译', '最近阅读', '术语解释', '高亮与批注', '笔记', '论文分析', '参考文献', '内容解析', '阅读助手', '相册', '白噪音', '时钟'];
const tab = (page, name) => page.getByRole('navigation', { name: '切换功能卡片' }).getByRole('button', { name, exact: true });
const card = (page, key) => page.locator(`.preview-card-frame[data-card="${key}"]`);

async function modelServer() {
  const requests = [];
  let finishAgent;
  const gate = new Promise((resolve) => { finishAgent = resolve; });
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer preview-test-key');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const system = String(body.messages[0].content);
      const user = body.messages[1].content;
      requests.push({ system, user });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const output = (text) => res.write('data: ' + JSON.stringify({ model: 'preview-actual-model', choices: [{ delta: { content: text } }] }) + '\n\n');
      if (system.includes('FOLLOW_UP_QUESTIONS')) {
        output('流式回答前半段 [S1]。');
        await Promise.race([gate, delay(15000, null, { ref: false })]);
        if (res.destroyed) return;
        output(' 后台回答已完成。\n<<<FOLLOW_UP_QUESTIONS>>>["作者使用了怎样的实验？"]');
      } else if (system.includes('headingLine')) {
        output('{"entries":[],"headingLine":null,"endLine":null,"incomplete":false}');
      } else if (system.includes('[[COREADER_PAGE_BREAK]]')) {
        output('跨页第一段 [[COREADER_PAGE_BREAK]] 跨页第二段');
      } else if (typeof user === 'string' && user.startsWith('术语：\n')) {
        output('Transformer 是一种序列建模架构。');
      } else if (typeof user === 'string' && user.startsWith('X = QK^T')) {
        output('该公式计算矩阵乘积。');
      } else if (Array.isArray(user)) {
        output('模拟视觉模型解读了图表。');
      } else {
        output('## 主要结论\n\n本次模型调用正常完成。');
      }
      res.end('data: [DONE]\n\n');
    } catch { res.destroy(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { endpoint: `http://127.0.0.1:${server.address().port}/v1`, requests,
    finishAgent, close() { finishAgent(); server.close(); server.closeAllConnections(); } };
}

async function saveModel(page, endpoint) {
  await page.getByRole('button', { name: '模型设置', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '模型设置' });
  await dialog.getByLabel('兼容 API 地址').fill(endpoint);
  await dialog.getByLabel('在线模型 ID').fill('preview-fixture');
  await dialog.getByLabel('API Key').fill('preview-test-key');
  await dialog.locator('label').filter({ hasText: /^对照翻译/ }).locator('select').selectOption('online');
  await dialog.getByRole('button', { name: '保存设置' }).click();
  await dialog.waitFor({ state: 'detached' });
}

async function paragraphOn(page, number) {
  const paragraphs = page.locator(`[data-pdf-sheet="${number}"] article`);
  await paragraphs.first().waitFor({ timeout: 35000 });
  const entries = await paragraphs.evaluateAll((items) => items.map((item) => item.querySelector('.elr-paragraph-excerpt')?.textContent));
  const index = entries.findIndex((text) => text && text.length > 50 && text.length < 500 && !protectMath(text).some(({ math }) => math));
  assert.ok(index >= 0, `No plain-text candidate on page ${number}`);
  return paragraphs.nth(index);
}

export async function verifyCards({ windowWith, dll, profile, readDb, waitFor, waitForPage, goto, paperId }) {
  await writeFile(join(profile, 'card-layout.json'), JSON.stringify({
    cards: ['clock', 'notes', 'agent', 'marks', 'selection', 'summary', 'references', 'figure', 'recent', 'album', 'ambient', 'terms'],
    dock: 'side', sideDock: 'left', featureColumns: 2,
    dockRows: [{ left: 'clock', right: 'notes' }, { wide: 'agent' }, { wide: 'marks' }],
    cardHeights: { clock: 270, notes: 292 }, cardGroups: { agent: { members: ['agent', 'selection'], active: 'agent' } },
    clockOpen: false,
  }));
  const model = await modelServer();
  async function open(page) {
    await page.locator('.pl-paper-title', { hasText: /Attention Is All You Need/ }).click();
    const current = Number(await page.getByLabel('页码', { exact: true }).inputValue());
    await waitForPage(page, current, 'pdfjs');
    await page.getByRole('button', { name: '功能卡片', exact: true }).click();
    await page.getByRole('navigation', { name: '切换功能卡片' }).waitFor();
  }
  try {
    await windowWith(dll, async (page) => {
      await open(page);
      await page.locator('.preview-dock-left').waitFor();
      const tabs = page.getByRole('navigation', { name: '切换功能卡片' });
      assert.deepEqual((await tabs.getByRole('button').allTextContents()).sort(), [...labels].sort());
      assert.equal(await card(page, 'clock').getAttribute('data-slot'), 'left');
      assert.equal(await card(page, 'notes').getAttribute('data-slot'), 'right');
      assert.equal(await card(page, 'clock').getByRole('button', { name: '展开卡片' }).count(), 1);
      assert.equal(await card(page, 'notes').evaluate((node) => node.style.getPropertyValue('--card-legacy-height')), '292px');
      await saveModel(page, model.endpoint);
      await tab(page, '阅读助手').click();
      await card(page, 'agent').getByRole('button', { name: '当前页' }).click();
      await card(page, 'agent').getByRole('textbox', { name: '向论文提问' }).fill('请概括论文的方法');
      await card(page, 'agent').getByRole('textbox', { name: '向论文提问' }).press('Control+Enter');
      await card(page, 'agent').getByText(/流式回答前半段/).waitFor({ timeout: 15000 });
      await card(page, 'agent').getByRole('button', { name: '折叠卡片' }).click();
      await card(page, 'agent').getByRole('button', { name: '展开卡片' }).click();
      await card(page, 'agent').getByRole('button', { name: '切换堆叠卡片' }).click();
      await card(page, 'selection').getByRole('button', { name: '翻译选段' }).waitFor();
      await page.getByRole('button', { name: '对照阅读', exact: true }).click();
      await tab(page, '时钟').click();
      await card(page, 'clock').locator('time').waitFor();
      model.finishAgent();
      await waitFor(async () => readDb((db) => db.prepare('SELECT count(*) n FROM agent_turns WHERE paper=?').get(paperId).n) === 1,
        'the background agent after switching cards and opening compare');
      await tab(page, '阅读助手').click();
      await card(page, 'agent').getByText(/后台回答已完成/).waitFor();
      await card(page, 'agent').getByRole('button', { name: '作者使用了怎样的实验？' }).waitFor();
      console.log('Workspace: 12 registered cards, legacy dock/columns/heights/stack, running streamed answer survived switching cards and compare');

      await page.getByRole('button', { name: '收起功能栏' }).click();
      await goto(page, 3);
      const first = await paragraphOn(page, 3);
      const second = await paragraphOn(page, 4);
      await first.getByRole('button', { name: '段落操作' }).click();
      await page.getByRole('menuitem', { name: '翻译此段' }).click();
      await first.getByText('preview-actual-model').waitFor();
      await first.getByRole('button', { name: '段落操作' }).click();
      await page.getByRole('menuitem', { name: '与另一段合并翻译', exact: true }).click();
      await second.click();
      await first.getByText('跨页第一段', { exact: true }).waitFor();
      await second.getByText('跨页第二段', { exact: true }).waitFor();
      await second.getByRole('button', { name: '段落操作' }).click();
      await page.getByRole('menuitem', { name: '取消合并翻译' }).click();
      await waitFor(async () => readDb((db) => db.prepare('SELECT count(*) n FROM parallel_merges').get().n) === 0, 'live merge removed');
      await first.getByText('preview-actual-model').waitFor();
      console.log('Online translation: actual model label, atomic cross-page generation and reversible cached records');
      await page.getByRole('button', { name: '对照阅读', exact: true }).click();
      await page.getByRole('button', { name: '功能卡片', exact: true }).click();
      await tab(page, '划词翻译').click();
      const selection = card(page, 'selection');
      await selection.getByLabel('原文').fill('This paper studies machine translation.');
      await selection.getByLabel('翻译模型').selectOption('haidass-translate-143m');
      await selection.getByRole('button', { name: '翻译选段' }).click();
      await selection.getByRole('region', { name: '划词译文' }).locator('p').filter({ hasText: /[\p{Script=Han}]/u }).waitFor({ timeout: 90000 });
      console.log('Selection card: real offline translation produced Chinese text');

      await tab(page, '术语解释').click();
      await card(page, 'terms').getByLabel('术语', { exact: true }).fill('Transformer');
      await card(page, 'terms').getByRole('button', { name: '解释术语' }).click();
      await card(page, 'terms').getByText('Transformer', { exact: true }).waitFor();
      await tab(page, '内容解析').click();
      await card(page, 'figure').getByLabel('公式', { exact: true }).fill('X = QK^T');
      await card(page, 'figure').getByRole('button', { name: '解释输入的公式' }).click();
      await card(page, 'figure').getByText(/X = QK\^T/).waitFor();
      await tab(page, '论文分析').click();
      await card(page, 'summary').getByRole('button', { name: '分析论文' }).click();
      await card(page, 'summary').getByText(/本次模型调用正常完成/).first().waitFor({ timeout: 30000 });
      await tab(page, '参考文献').click();
      await card(page, 'references').getByRole('button', { name: '整理参考文献' }).click();
      await waitFor(async () => readDb((db) => db.prepare("SELECT count(*) n FROM research WHERE kind='references'").get().n) === 1, 'reference scan persisted');
      await tab(page, '最近阅读').click();
      await card(page, 'recent').getByRole('button', { name: /Attention Is All You Need/ }).waitFor();
      await tab(page, '相册').click();
      await card(page, 'album').getByRole('img', { name: '示例风景' }).waitFor();
      await card(page, 'album').getByLabel('导入相片').setInputFiles({ name: 'coreader-card-preview-album.jpg', mimeType: 'image/jpeg',
        buffer: await readFile('assets/coreader-card-preview-album.jpg') });
      await card(page, 'album').getByRole('img', { name: 'coreader-card-preview-album.jpg' }).waitFor({ timeout: 8000 }).catch(async (error) => {
        throw new Error(await card(page, 'album').innerText(), { cause: error });
      });
      await tab(page, '白噪音').click();
      const sounds = card(page, 'ambient').getByLabel('白噪音列表');
      await sounds.getByRole('checkbox').first().check();
      await card(page, 'ambient').getByRole('button', { name: '收藏组合' }).click();
      await page.evaluate(() => {
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
          return play.call(this).then(() => { window.previewSoundPlaying = !this.paused; });
        };
      });
      await card(page, 'ambient').getByRole('button', { name: '播放混音' }).click();
      await page.waitForFunction(() => window.previewSoundPlaying === true);
      await card(page, 'ambient').getByRole('button', { name: '停止混音' }).waitFor();
      await card(page, 'ambient').getByRole('button', { name: '停止混音' }).click();
      await tab(page, '笔记').click();
      await card(page, 'notes').getByRole('button', { name: '本文笔记' }).waitFor();
      await tab(page, '高亮与批注').click();
      await card(page, 'marks').getByLabel('筛选').waitFor();
      await page.getByRole('button', { name: '管理功能卡片' }).click();
      await page.getByLabel('功能栏位置').selectOption('bottom');
      await page.locator('.preview-dock-bottom').waitFor();
      console.log('Workspace: analysis, formula, glossary, reference tasks, notes, marks, album, sounds, clock and recent UI exercised');
    });

    await windowWith(dll, async (page) => {
      await open(page);
      await page.locator('.preview-dock-bottom').waitFor();
      await tab(page, '阅读助手').click();
      await card(page, 'agent').getByText(/后台回答已完成/).waitFor();
      await tab(page, '白噪音').click();
      await card(page, 'ambient').getByRole('button', { name: '载入收藏' }).waitFor();
      assert.equal(await card(page, 'ambient').getByRole('button', { name: '载入收藏' }).isEnabled(), true);
      await tab(page, '相册').click();
      await card(page, 'album').getByRole('img', { name: 'coreader-card-preview-album.jpg' }).waitFor();
      assert.ok(model.requests.length >= 5);
      const config = readDb((db) => db.prepare("SELECT value FROM settings WHERE key='tauri-preview-models'").get().value);
      assert.ok(!config.includes('preview-test-key'));
      console.log('Restart: bottom layout, persisted assistant turn, saved mix, ephemeral API credential');
    });
  } finally { model.close(); }
}
