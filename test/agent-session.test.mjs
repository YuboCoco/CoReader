import assert from 'node:assert/strict';
import test from 'node:test';
import { createAgentSession } from '../src/renderer/agent-session.mjs';

test('a remounted agent card resumes the stream and receives the answer without cancelling its task', async () => {
  const session = createAgentSession();
  let report, input, finish;
  const cancelled = [];
  const services = {
    agentHistory: async () => [],
    onAgentProgress(listener) { report = listener; return () => { report = null; }; },
    readerRequest: async (_, payload) => { input = payload; return new Promise((resolve) => { finish = resolve; }); },
    cancelJob: async (id) => { cancelled.push(id); },
  };
  session.load('paper', services);
  await new Promise(setImmediate);
  const unmount = session.subscribe(() => {});
  const pending = session.ask({ paper: 'paper', page: 1, question: 'Explain', quotes: [],
    readPages: async () => ({}), services });
  await new Promise(setImmediate);
  unmount();
  report({ request: input.request, phase: 'answering', text: 'partial' });
  assert.equal(session.snapshot().pending.text, 'partial');
  const received = [];
  const unsubscribe = session.subscribe(() => received.push(session.snapshot()));
  finish({ ok: true, turn: { text: 'complete' } });
  await pending;
  assert.equal(received.at(-1).turns[0].text, 'complete');
  assert.equal(received.at(-1).pending, null);
  assert.deepEqual(cancelled, []);
  unsubscribe();
  session.close();
});
