import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveEffort } from '../src/model-capabilities.mjs';
import { modelEffortsStore } from '../src/renderer/model-efforts.mjs';
import { settingsData } from '../src/renderer/settings-data.mjs';

function fixture() {
  const makeConnections = () => [
    { provider: 'workbuddy', connected: true, models: [
      { id: 'deepseek-v4.1-flash', label: 'Flash', isDefault: true, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
      { id: 'glm-5.4', label: 'GLM', isDefault: false },
      { id: 'hy4std', label: 'HY', isDefault: false },
      { id: 'kimi-k3.1-pro', label: 'Kimi', isDefault: false },
      { id: 'deepseek-v4-pro', label: 'V4 Pro', isDefault: false },
    ] },
    { provider: 'deepseek', connected: true, models: [{ id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', isDefault: true, efforts: ['none', 'low', 'high', 'max'] }] },
  ];
  let connections = makeConnections();
  const calls = [];
  const pending = new Map();
  const api = {
    getModel: async () => ({ provider: 'workbuddy', model: 'glm-5.4', effort: 'default' }),
    chatgptStatus: async () => ({ connected: false }),
    modelConnections: async () => connections,
    modelEfforts: (provider, model) => {
      calls.push([provider, model]);
      return new Promise((resolve, reject) => pending.set(model, { resolve, reject }));
    },
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const entryOf = (id, provider = 'workbuddy') =>
    settingsData(api).connections.peek().find((item) => item.provider === provider).models.find((item) => item.id === id);
  const replaceConnections = (next) => {
    connections = next;
    settingsData(api).connections.write(next);
  };
  return { api, calls, pending, flush, entryOf, replaceConnections, makeConnections };
}

test('on-demand workbuddy probe dedupes requests and patches entries into a new snapshot', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const store = modelEffortsStore(f.api);
  const before = settingsData(f.api).connections.peek();
  const original = f.entryOf('glm-5.4');
  const first = store.ensure('workbuddy', 'glm-5.4', original);
  assert.equal(store.stateOf('workbuddy', 'glm-5.4').status, 'loading');
  await f.flush();
  assert.deepEqual(f.calls, [['workbuddy', 'glm-5.4']]);
  const second = store.ensure('workbuddy', 'glm-5.4', original);
  assert.equal(first, second, 'concurrent requests for the same model are coalesced');
  assert.equal(f.calls.length, 1);
  f.pending.get('glm-5.4').resolve({ provider: 'workbuddy', model: 'glm-5.4', status: 'ok', efforts: ['low', 'high', 'max'], defaultEffort: 'high' });
  await first;
  const after = settingsData(f.api).connections.peek();
  assert.notEqual(after, before, 'a new snapshot is produced');
  assert.equal(original.efforts, undefined, 'the old entry object is not mutated in place');
  const patched = f.entryOf('glm-5.4');
  assert.deepEqual(patched.efforts, ['low', 'high', 'max']);
  assert.equal(patched.defaultEffort, 'high');
  assert.equal(f.entryOf('glm-5.4').isDefault, false);
  assert.equal(f.entryOf('deepseek-v4.1-flash').isDefault, true);
  assert.equal(f.entryOf('deepseek-v4.1-flash').efforts.length, 3, 'other entries are untouched');
  assert.equal(store.stateOf('workbuddy', 'glm-5.4').status, 'ok');
  // A completed entry needs no further query.
  await store.ensure('workbuddy', 'glm-5.4', patched);
  assert.equal(f.calls.length, 1);
  assert.equal(store.stateOf('workbuddy', 'glm-5.4').status, 'ok', 'loading never clears the resolved state');
});

test('non-workbuddy providers never trigger the workbuddy probe endpoint', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const store = modelEffortsStore(f.api);
  const entry = f.entryOf('deepseek-v4-pro', 'deepseek');
  assert.equal(await store.ensure('deepseek', 'deepseek-v4-pro', entry), null);
  assert.equal(f.calls.length, 0);
  assert.equal(store.stateOf('deepseek', 'deepseek-v4-pro'), null);
  await store.ensure('workbuddy', 'deepseek-v4.1-flash', f.entryOf('deepseek-v4.1-flash'));
  assert.equal(f.calls.length, 0, 'entries that already advertise efforts are not queried');
});

test('late responses are applied per model and stale connections discard old generation results', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const store = modelEffortsStore(f.api);
  const kimi = store.ensure('workbuddy', 'kimi-k3.1-pro', f.entryOf('kimi-k3.1-pro'));
  const glm = store.ensure('workbuddy', 'glm-5.4', f.entryOf('glm-5.4'));
  await f.flush();
  assert.deepEqual(f.calls.map((item) => item[1]), ['kimi-k3.1-pro', 'glm-5.4']);
  // The user switches A→B→C quickly; B and C resolve out of order.
  f.pending.get('glm-5.4').resolve({ provider: 'workbuddy', model: 'glm-5.4', status: 'ok', efforts: ['low', 'high', 'max'], defaultEffort: 'high' });
  f.pending.get('kimi-k3.1-pro').resolve({ provider: 'workbuddy', model: 'kimi-k3.1-pro', status: 'ok', efforts: ['low', 'high', 'max'], defaultEffort: 'high' });
  await Promise.all([kimi, glm]);
  assert.deepEqual(f.entryOf('kimi-k3.1-pro').efforts, ['low', 'high', 'max']);
  assert.deepEqual(f.entryOf('glm-5.4').efforts, ['low', 'high', 'max']);
  assert.equal(store.stateOf('workbuddy', 'kimi-k3.1-pro').status, 'ok');
  assert.equal(store.stateOf('workbuddy', 'glm-5.4').status, 'ok');

  // A reconnect/refresh replaces the connections snapshot while a probe is in flight.
  const stale = store.ensure('workbuddy', 'deepseek-v4-pro', f.entryOf('deepseek-v4-pro'));
  await f.flush();
  const fresh = f.makeConnections();
  fresh[0].models = fresh[0].models.map((item) => item.id === 'deepseek-v4-pro'
    ? { id: 'deepseek-v4-pro', label: 'V4 Pro', isDefault: false } : { ...item });
  fresh[0].models = fresh[0].models.filter((item) => item.id !== 'glm-5.4');
  f.replaceConnections(fresh);
  assert.equal(store.stateOf('workbuddy', 'deepseek-v4-pro'), null, 'new generation clears old states');
  f.pending.get('deepseek-v4-pro').resolve({ provider: 'workbuddy', model: 'deepseek-v4-pro', status: 'ok',
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' });
  await stale;
  assert.equal(store.stateOf('workbuddy', 'deepseek-v4-pro'), null, 'late response from the old connection is discarded');
  assert.equal(f.entryOf('deepseek-v4-pro').efforts, undefined, 'late response does not patch the new snapshot');
  assert.equal(f.entryOf('deepseek-v4.1-flash').efforts.length, 3);
});

test('failed probes stay visible without caching and can be retried', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const store = modelEffortsStore(f.api);
  const first = store.ensure('workbuddy', 'hy4std', f.entryOf('hy4std'));
  await f.flush();
  f.pending.get('hy4std').reject(new Error('读取 CodeBuddy 模型目录超时。'));
  await first;
  assert.equal(store.stateOf('workbuddy', 'hy4std').status, 'failed');
  assert.match(store.stateOf('workbuddy', 'hy4std').error, /超时/);
  assert.equal(f.entryOf('hy4std').efforts, undefined);
  assert.equal(await store.ensure('workbuddy', 'hy4std', f.entryOf('hy4std')), null, 'automatic ensure does not loop on failure');
  assert.equal(f.calls.length, 1);
  const retry = store.retry('workbuddy', 'hy4std', f.entryOf('hy4std'));
  await f.flush();
  assert.equal(f.calls.length, 2);
  f.pending.get('hy4std').resolve({ provider: 'workbuddy', model: 'hy4std', status: 'ok', efforts: ['high'], defaultEffort: 'high' });
  await retry;
  assert.deepEqual(f.entryOf('hy4std').efforts, ['high']);
  assert.equal(f.entryOf('hy4std').defaultEffort, 'high');

  const mismatch = store.retry('workbuddy', 'deepseek-v4-pro', f.entryOf('deepseek-v4-pro'));
  await f.flush();
  f.pending.get('deepseek-v4-pro').resolve({ provider: 'workbuddy', model: 'glm-5.4', status: 'failed', error: 'CodeBuddy CLI 未选中目标模型。' });
  await mismatch;
  assert.equal(store.stateOf('workbuddy', 'deepseek-v4-pro').status, 'failed');
  assert.equal(f.entryOf('deepseek-v4-pro').efforts, undefined);
});

test('empty, toggle-only and unrecognized results do not invent levels', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const store = modelEffortsStore(f.api);
  const p1 = store.ensure('workbuddy', 'glm-5.4', f.entryOf('glm-5.4'));
  const p2 = store.ensure('workbuddy', 'hy4std', f.entryOf('hy4std'));
  const p3 = store.ensure('workbuddy', 'deepseek-v4-pro', f.entryOf('deepseek-v4-pro'));
  await f.flush();
  f.pending.get('glm-5.4').resolve({ provider: 'workbuddy', model: 'glm-5.4', status: 'none', efforts: [], toggleOnly: true });
  f.pending.get('hy4std').resolve({ provider: 'workbuddy', model: 'hy4std', status: 'none', efforts: [] });
  f.pending.get('deepseek-v4-pro').resolve({ provider: 'workbuddy', model: 'deepseek-v4-pro', status: 'unrecognized', efforts: [] });
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(f.entryOf('glm-5.4').efforts, []);
  assert.equal(f.entryOf('glm-5.4').toggleOnly, true);
  assert.deepEqual(f.entryOf('hy4std').efforts, []);
  assert.equal(f.entryOf('hy4std').toggleOnly, undefined);
  assert.deepEqual(f.entryOf('deepseek-v4-pro').efforts, []);
  assert.equal(f.entryOf('deepseek-v4-pro').unrecognizedEfforts, true);
  assert.equal(resolveEffort('workbuddy', 'glm-5.4', f.entryOf('glm-5.4'), '').ids.length, 0);
  assert.equal(resolveEffort('workbuddy', 'hy4std', f.entryOf('hy4std'), '').source, 'unsupported');
  assert.equal(resolveEffort('workbuddy', 'deepseek-v4-pro', f.entryOf('deepseek-v4-pro'), '').source, 'unrecognized');
});

test('per-model capabilities resolve explicit saved effort first, then model default, with single/unspecified states', () => {
  const glm = { efforts: ['low', 'high', 'max'], defaultEffort: 'high' };
  assert.deepEqual(resolveEffort('workbuddy', 'glm-5.4', glm, 'low'), { ids: ['low', 'high', 'max'], id: 'low', source: 'explicit', send: true });
  assert.deepEqual(resolveEffort('workbuddy', 'glm-5.4', glm, 'max'), { ids: ['low', 'high', 'max'], id: 'max', source: 'explicit', send: true });
  assert.deepEqual(resolveEffort('workbuddy', 'glm-5.4', glm, 'xhigh'), { ids: ['low', 'high', 'max'], id: 'high', source: 'model-default', send: false });
  assert.deepEqual(resolveEffort('workbuddy', 'glm-5.4', glm, ''), { ids: ['low', 'high', 'max'], id: 'high', source: 'model-default', send: false });
  const v4 = { efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' };
  assert.deepEqual(resolveEffort('workbuddy', 'deepseek-v4-pro', v4, 'xhigh'), { ids: v4.efforts, id: 'xhigh', source: 'explicit', send: true });
  assert.equal(v4.efforts.indexOf('high') + 1, 4, 'V4 Pro high is the 4th of 6 levels');
  const hy = { efforts: ['high'], defaultEffort: 'high' };
  assert.deepEqual(resolveEffort('workbuddy', 'hy4std', hy, ''), { ids: ['high'], id: 'high', source: 'model-default', send: false });
  assert.deepEqual(resolveEffort('workbuddy', 'hy4std', { efforts: ['high'] }, ''), { ids: ['high'], id: 'high', source: 'fixed', send: false });
  const unknownDefault = { efforts: ['low', 'high', 'max'] };
  assert.equal(resolveEffort('workbuddy', 'kimi-k3.1-pro', unknownDefault, '').source, 'unspecified');
  assert.equal(resolveEffort('workbuddy', 'kimi-k3.1-pro', unknownDefault, '').send, false);
  const loading = resolveEffort('workbuddy', 'glm-5.4', {}, 'low');
  assert.equal(loading.send, false, 'saved effort is not sent while capabilities are still loading');
});

test('A: repeated submissions wait for the saved level and send once', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const { modelEffortSubmission } = await import('../src/renderer/model-efforts.mjs');
  const submit = modelEffortSubmission(f.api);
  const route = { provider: 'workbuddy', model: 'deepseek-v4-pro', reasoningEffort: 'xhigh' };
  const { createAgentSession } = await import('../src/renderer/agent-session.mjs');
  const session = createAgentSession();
  const sent = [];
  const question = 'Synthetic question';
  const quotes = [{ text: 'Synthetic quote', page: 1, end: 1 }];
  const services = {
    agentHistory: async () => [],
    onAgentProgress: () => () => {},
    readerRequest: async (path, body) => {
      sent.push({ path, route: { provider: body.provider, model: body.model, reasoningEffort: body.reasoningEffort },
        question: body.question, quotes: body.quotes });
      return { ok: true, turn: { id: body.request, answer: 'Synthetic reply' } };
    },
  };
  session.load('synthetic-paper', services);
  await f.flush();
  const send = () => submit.run(route, f.entryOf(route.model), (prepared, isCurrent) =>
    session.ask({ paper: 'synthetic-paper', page: 1, scope: 'page', question, quotes, model: prepared,
      readPages: async () => ({ pages: [{ page: 1, text: 'Synthetic source' }] }), services, isCurrent }));
  const first = send();
  await f.flush();
  await send();
  assert.deepEqual(sent, []);
  assert.deepEqual(quotes, [{ text: 'Synthetic quote', page: 1, end: 1 }]);
  f.pending.get(route.model).resolve({ provider: 'workbuddy', model: route.model, status: 'ok',
    efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high' });
  assert.equal(await first, true);
  assert.deepEqual(sent, [{ path: '/agent', route, question, quotes }]);
});

for (const oldFirst of [true, false]) {
  test('D: identical refresh invalidates pending work, old response first = ' + oldFirst, async () => {
    const f = fixture();
    await settingsData(f.api).connections.read();
    const store = modelEffortsStore(f.api);
    const id = 'glm-5.4';
    const query = () => store.ensure('workbuddy', id, f.entryOf(id));
    const old = query();
    await f.flush();
    const oldResult = f.pending.get(id);
    const finish = store.beginConnectionChange();
    assert.equal((await old).status, 'invalidated');
    assert.equal((await query()).status, 'invalidated');
    f.replaceConnections(f.makeConnections());
    finish();
    const fresh = query();
    await f.flush();
    const resolve = (probe, effort) => probe.resolve({ provider: 'workbuddy', model: id, status: 'ok', efforts: [effort] });
    if (oldFirst) resolve(oldResult, 'max');
    resolve(f.pending.get(id), 'low');
    await fresh;
    if (!oldFirst) resolve(oldResult, 'max');
    await f.flush();
    assert.deepEqual(f.entryOf(id).efforts, ['low']);
    assert.equal(f.calls.length, 2);
  });
}

test('B: failed, mismatched, unsupported and unrecognized capabilities preserve the explicit draft', async () => {
  const { modelEffortSubmission } = await import('../src/renderer/model-efforts.mjs');
  for (const response of [
    new Error('timeout'),
    { model: 'glm-5.4', status: 'ok', efforts: ['xhigh'] },
    { status: 'ok', efforts: ['high'] },
    { status: 'unrecognized', efforts: [] },
  ]) {
    const f = fixture();
    await settingsData(f.api).connections.read();
    const model = 'deepseek-v4-pro';
    const route = { provider: 'workbuddy', model, reasoningEffort: 'xhigh' };
    const submit = modelEffortSubmission(f.api);
    const send = () => assert.fail('invalid explicit level reached the sender');
    const result = assert.rejects(submit.run(route, f.entryOf(model), send));
    await f.flush();
    const probe = f.pending.get(model);
    if (response instanceof Error) probe.reject(response);
    else probe.resolve({ provider: route.provider, model, ...response });
    await result;
    assert.equal(route.reasoningEffort, 'xhigh');
  }
});

test('E: all joined callers immediately become invalid on disconnect, a same-model reconnect coalesces again', async () => {
  const f = fixture();
  await settingsData(f.api).connections.read();
  const store = modelEffortsStore(f.api);
  const id = 'glm-5.4';
  const query = () => store.ensure('workbuddy', id, f.entryOf(id));
  const first = query();
  assert.equal(first, query());
  await f.flush();
  const old = f.pending.get(id);
  const disconnected = store.beginConnectionChange();
  assert.equal((await first).status, 'invalidated');
  f.replaceConnections([{ provider: 'workbuddy', connected: false, models: [] }]);
  disconnected();
  const reconnected = store.beginConnectionChange();
  f.replaceConnections(f.makeConnections());
  reconnected();
  const fresh = query();
  assert.equal(fresh, query());
  await f.flush();
  old.resolve({ provider: 'workbuddy', model: id, status: 'ok', efforts: ['max'] });
  f.pending.get(id).resolve({ provider: 'workbuddy', model: id, status: 'ok', efforts: ['low'] });
  assert.deepEqual((await fresh).efforts, ['low']);
  assert.equal(f.calls.length, 2);
});

test('preparation cannot send on the new route after a rapid model change', async () => {
  const { modelEffortSubmission } = await import('../src/renderer/model-efforts.mjs');
  const f = fixture();
  await settingsData(f.api).connections.read();
  const model = 'glm-5.4';
  let current = model;
  const result = assert.rejects(modelEffortSubmission(f.api).run(
    { provider: 'workbuddy', model, reasoningEffort: 'low' }, f.entryOf(model),
    () => assert.fail('old submission sent'), () => current === model), { name: 'AbortError' });
  await f.flush();
  current = 'deepseek-v4-pro';
  f.pending.get(model).resolve({ provider: 'workbuddy', model, status: 'ok', efforts: ['low'] });
  await result;
});

test('expired snapshots cannot confirm an explicit effort, including the default alias', async () => {
  const { prepareModelRequest } = await import('../src/renderer/model-efforts.mjs');
  const f = fixture();
  const expired = f.makeConnections();
  expired[0] = { ...expired[0], generation: 4, expiresAt: Date.now() - 1000 };
  f.replaceConnections(expired);
  const actual = 'deepseek-v4.1-flash';
  const preparing = prepareModelRequest(f.api, { provider: 'workbuddy', model: 'default', reasoningEffort: 'low' },
    f.entryOf(actual));
  await f.flush();
  assert.deepEqual(f.calls, [['workbuddy', actual]]);
  f.pending.get(actual).resolve({ provider: 'workbuddy', model: actual, status: 'ok', efforts: ['low'],
    generation: 5, expiresAt: Date.now() + 300000 });
  assert.deepEqual(await preparing, { provider: 'workbuddy', model: actual, reasoningEffort: 'low', effortGeneration: 5 });
});

test('failed refresh cannot restore authority to an ordinary read from the retired server generation', async () => {
  const f = fixture();
  const snapshot = f.makeConnections();
  snapshot[0] = { ...snapshot[0], generation: 4, expiresAt: Date.now() + 300000 };
  f.replaceConnections(snapshot);
  const store = modelEffortsStore(f.api);
  const finish = store.beginConnectionChange();
  f.replaceConnections(snapshot);
  finish();
  const model = 'deepseek-v4.1-flash';
  const request = store.ensure('workbuddy', model, f.entryOf(model));
  await f.flush();
  f.pending.get(model).resolve({ provider: 'workbuddy', model, status: 'ok', efforts: ['high'],
    generation: 4, expiresAt: Date.now() + 300000 });
  assert.equal((await request).status, 'invalidated');
  assert.equal(store.entryOf('workbuddy', model, f.entryOf(model)).efforts, undefined);
  assert.equal(f.calls.length, 1);
});
