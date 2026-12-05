import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibrary } from '../src/library.mjs';
import { createModelCenterService } from '../src/model-center-service.mjs';

test('model-center-service manages connections, task routing, parallel routing, and credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coreader-model-center-'));
  const library = openLibrary(dir);
  const controller = new AbortController();
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ model: 'fixture-model', choices: [{ delta: { content: 'OK' } }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const service = createModelCenterService({
      library,
      dataDir: dir,
      signal: controller.signal,
      offlineTranslators: new Map([['hy-mt2', async () => '译文']]),
      protect: (value) => Buffer.from(value, 'utf8').toString('base64'),
      unprotect: (value) => Buffer.from(value, 'base64').toString('utf8'),
      openBrowser: () => {},
    });

    const initial = service.publicConfig();
    assert.equal(initial.translation.mode, 'local');
    assert.equal(initial.parallelTranslation, null);

    const connected = await service.updateConnection('compatible', {
      endpoint,
      model: 'fixture-model',
      key: 'secret-token',
    });
    assert.equal(connected.connected, true);
    assert.equal(connected.verifiedModel, 'fixture-model');

    const saved = await service.saveModel({
      question: { provider: 'compatible', model: 'fixture-model', effort: 'default' },
      translation: { mode: 'configured' },
      parallelTranslation: { mode: 'separate', provider: 'compatible', model: 'fixture-model', effort: 'default' },
    });
    assert.equal(saved.provider, 'compatible');
    assert.equal(saved.model, 'fixture-model');
    assert.equal(saved.translation.mode, 'configured');
    assert.equal(saved.parallelTranslation.mode, 'separate');
    assert.equal('secret' in saved, false);

    assert.equal(await service.testModel({ provider: 'compatible', model: 'fixture-model', effort: 'default' }), true);
    assert.ok(requests.length >= 2);
    assert.equal(requests[0].auth, 'Bearer secret-token');

    const disconnected = await service.updateConnection('compatible', { disconnect: true });
    assert.equal(disconnected.connected, false);
    assert.equal(service.publicConfig().translation.mode, 'local');
    service.dispose();
  } finally {
    controller.abort();
    server.close();
    server.closeAllConnections();
    library.close();
    await rm(dir, { recursive: true, force: true });
  }
});
