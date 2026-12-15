import assert from 'node:assert/strict';
import test from 'node:test';
import { settingsData, settingsResource } from '../src/renderer/settings-data.mjs';

test('reader and settings share in-flight reads without sharing data across clients', async () => {
  let calls = 0;
  const api = { getModel: async () => ({ model: String(++calls) }) };
  const first = settingsData(api).config;
  const second = settingsData(api).config;
  const results = await Promise.all([first.read(), second.read()]);
  assert.equal(calls, 1);
  assert.equal(first.peek(), results[1]);
  assert.equal(settingsData({ ...api }).config.peek(), undefined);
  const update = second.read();
  assert.equal(first.peek().model, '1');
  await update;
  assert.equal(first.peek().model, '2');
});

test('a save supersedes delayed refreshes and failures leave the last good snapshot intact', async () => {
  let reject;
  const state = settingsResource(() => new Promise((_, fail) => { reject = fail; }));
  const old = state.read();
  await Promise.resolve();
  state.write('saved');
  reject(new Error('stale'));
  assert.equal(await old, 'saved');
  const failed = state.read();
  await Promise.resolve();
  reject(new Error('offline'));
  await assert.rejects(failed, /offline/);
  assert.equal(state.peek(), 'saved');
});
