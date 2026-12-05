import assert from 'node:assert/strict';
import { createServer } from 'node:http';

async function startFixtureServer() {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ model: 'shell-fixture-model', choices: [{ delta: { content: 'OK' } }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close() { server.close(); server.closeAllConnections(); },
  };
}

export async function verifyShell({ windowWith, dll, readDb, waitFor, paperId }) {
  const fixture = await startFixtureServer();
  try {
    await windowWith(dll, async (page) => {
      // Wait for startup splash to finish, PaperLibrary to mount, and dismiss onboarding welcome dialog if present
      await page.locator('#startup-screen').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
      await page.locator('.pl-home').waitFor({ timeout: 15000 });
      const skipWelcome = page.locator('.elr-welcome-backdrop').getByRole('button', { name: '跳过' });
      try {
        await skipWelcome.waitFor({ state: 'visible', timeout: 3000 });
        await skipWelcome.click();
        await page.locator('.elr-welcome-backdrop').waitFor({ state: 'detached' });
      } catch {}

      // 1. PaperLibrary: category creation, search filter, and metadata edit
      await page.getByRole('button', { name: '新建分类', exact: true }).click();
      const categoryDialog = page.getByRole('dialog', { name: '新建分类' });
      await categoryDialog.getByLabel('分类名称').fill('测试分类');
      await categoryDialog.getByRole('button', { name: '保存' }).click();
      await categoryDialog.waitFor({ state: 'detached' });
      await page.getByRole('navigation', { name: '自定义分类' }).getByRole('button', { name: /^测试分类/ }).waitFor();

      await page.getByRole('button', { name: /^全部论文/ }).click();
      const search = page.getByRole('searchbox', { name: '搜索论文' });
      await search.fill('Attention');
      await page.locator('.pl-paper-title', { hasText: /Attention Is All You Need/ }).waitFor();
      await search.fill('');

      await page.getByRole('button', { name: /查看详情 Attention Is All You Need/ }).click();
      const detailsDialog = page.getByRole('dialog');
      await detailsDialog.getByRole('button', { name: '编辑' }).click();
      await detailsDialog.getByLabel('作者').fill('Vaswani et al.');
      await detailsDialog.getByRole('button', { name: '保存' }).click();
      await waitFor(async () => JSON.parse(readDb((db) => db.prepare('SELECT metadata FROM paper_catalog WHERE paper=?').get(paperId)?.metadata) || '{}').authors === 'Vaswani et al.',
        'paper metadata update');
      await detailsDialog.getByRole('button', { name: '关闭' }).click();
      await detailsDialog.waitFor({ state: 'detached' });

      // 2. ModelCenter: compatible provider connection, task routing, testModel, and display settings
      await page.getByRole('button', { name: '设置', exact: true }).click();
      const center = page.getByRole('dialog', { name: '模型设置' });
      await center.waitFor();
      const ring = center.locator('.connection-ring-stage');
      const announcement = center.locator('.connection-announcement');
      await ring.focus();
      for (let i = 0; i < 12; i++) {
        const text = await announcement.textContent();
        if (text?.includes('自定义 API')) break;
        await ring.press('ArrowRight');
        await waitFor(async () => (await announcement.textContent()) !== text, 'card ring step');
      }
      await ring.press('Enter');
      const detail = page.getByRole('dialog', { name: /自定义 API 连接设置/ });
      await detail.waitFor();
      await detail.getByLabel('API 地址').fill(fixture.endpoint);
      await detail.getByLabel('API Key（可选）').fill('shell-test-key');
      await detail.getByLabel('模型 ID（可选）').fill('shell-fixture-model');
      await detail.getByRole('button', { name: /验证并连接/ }).click();
      await detail.getByRole('button', { name: '刷新模型' }).waitFor({ timeout: 15000 });
      await detail.getByRole('button', { name: '关闭连接设置' }).click();
      await detail.waitFor({ state: 'detached' });

      await center.locator('#question-model').selectOption('compatible:shell-fixture-model');
      await center.getByRole('button', { name: '测试问答模型' }).click();
      await center.getByText('连接成功，模型已返回结果。').waitFor({ timeout: 15000 });
      await center.getByRole('button', { name: '保存设置' }).click();
      await center.waitFor({ state: 'detached' });

      const savedModel = readDb((db) => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='model'").get()?.value || 'null'));
      assert.equal(savedModel?.provider, 'compatible');
      assert.equal(savedModel?.model, 'shell-fixture-model');
      assert.ok(fixture.requests.some((req) => req.auth === 'Bearer shell-test-key'));

      await page.getByRole('button', { name: '设置', exact: true }).click();
      await center.waitFor();
      await center.getByRole('tab', { name: '显示设置' }).click();
      await center.getByLabel('PDF 渲染引擎').waitFor();
      await center.getByRole('button', { name: '关闭设置' }).click();
      await center.waitFor({ state: 'detached' });

      // 3. Open paper into official Reader + verify PDF renders & fullscreen Esc sync
      await page.locator('.pl-paper-title', { hasText: /Attention Is All You Need/ }).click();
      await page.locator('.pdfViewer .page[data-page-number="1"] .textLayer span').first().waitFor({ timeout: 20000 });
      await page.evaluate(() => window.reader.toggleFullscreen(true));
      await waitFor(async () => await page.evaluate(() => window.reader.windowFullscreen()), 'native fullscreen enter');
      await page.keyboard.press('Escape');
      await waitFor(async () => !(await page.evaluate(() => window.reader.windowFullscreen())), 'native fullscreen exit via Escape');
      console.log('Shell: official main.jsx UI, PaperLibrary, ModelCenter, Reader PDF, and fullscreen Esc sync');
    });
  } finally {
    fixture.close();
  }
}
