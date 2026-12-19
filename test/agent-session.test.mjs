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
  session.toggleActivity(input.request, true);
  assert.equal(session.snapshot().pending.text, 'partial');
  const received = [];
  const unsubscribe = session.subscribe(() => received.push(session.snapshot()));
  finish({ ok: true, turn: { text: 'complete' } });
  await pending;
  assert.equal(received.at(-1).turns[0].text, 'complete');
  assert.equal(received.at(-1).pending, null);
  assert.equal(received.at(-1).activityChoices[input.request], true);
  assert.deepEqual(cancelled, []);
  unsubscribe();
  session.close();
});

test('agent polling keeps phase labels separate from previews and rejects replayed snapshots', async () => {
  const session = createAgentSession();
  let emit, finish, request;
  const services = {
    agentHistory: async () => [],
    onAgentProgress(fn) { emit = fn; return () => {}; },
    readerRequest: (_, input) => { request = input.request; return new Promise(resolve => { finish = resolve; }); },
    cancelJob: async () => {},
  };
  session.load('paper', services);
  await new Promise(setImmediate);
  const ask = session.ask({ paper: 'paper', question: 'Test', readPages: async () => ({}), services });
  await new Promise(setImmediate);
  emit({ request, phase: 'retrieving', text: 'legacy status' });
  assert.equal(session.snapshot().pending.phase, 'retrieving');
  assert.equal(session.snapshot().pending.text, '');
  emit({ request, phase: 'answering', text: 'answer', activity: { version: 1, seq: 3, elapsedMs: 5, steps: [] } });
  emit({ request, phase: 'waiting', text: '', activity: { version: 1, seq: 2, elapsedMs: 4, steps: [] } });
  assert.equal(session.snapshot().pending.text, 'answer');
  assert.equal(session.snapshot().pending.phase, 'answering');
  finish({ ok: true, turn: { id: request, answer: 'final' } });
  await ask;
});

test('formal card bridge binds request identity and delivers terminal activity between polls', async () => {
  const { createCardServices } = await import('../prototypes/tauri-reader/card-services.mjs');
  const activity = { version: 1, seq: 7, elapsedMs: 2, summary: '重复重复', steps: [
    { id: 'retrieving', state: 'done' }, { id: 'waiting', state: 'done' },
  ] };
  const commands = [];
  const bridge = createCardServices({ cardCall: async (action, data) => {
    commands.push([action, data.id || data.request]);
    if (action === 'poll') return { done: true, progress: { request: 'untrusted', phase: 'waiting',
      activity: { ...activity, seq: 6, summary: '' } }, result: { ok: true, turn: { id: data.id, activity, answer: 'Answer' } } };
    return {};
  } });
  const updates = [];
  bridge.agent.onAgentProgress(update => updates.push(update));
  const result = await bridge.request('agent', { request: 'request-id' });
  assert.deepEqual(commands, [['start', 'request-id'], ['poll', 'request-id']]);
  assert.equal(updates[0].request, 'request-id');
  assert.deepEqual(result.turn.activity, activity);
});

test('normalizes old history, limits Unicode and never interprets summary markup', async () => {
  const { normalizeReadingTurn } = await import('../src/reading-agent.mjs');
  assert.equal(normalizeReadingTurn({ answer: 'old' }).activity, undefined);
  const malicious = '<img src=x onerror=alert(1)>';
  const turn = normalizeReadingTurn({ answer: 'answer', activity: { version: 1, seq: 1,
    elapsedMs: 200, summary: malicious + '长'.repeat(5000), steps: [{ id: 'unknown', state: 'done' }] } });
  assert.equal(turn.text, 'answer');
  assert.equal([...turn.activity.summary].length, 4096);
  assert.ok(turn.activity.summary.startsWith(malicious));
  assert.ok(turn.activity.truncated);
  assert.deepEqual(turn.activity.steps, []);
});

test('stopping frees the session and stale events or results cannot attach to a new question', async () => {
  const session = createAgentSession();
  const jobs = [];
  const listeners = new Set();
  const services = {
    agentHistory: async () => [],
    cancelJob: async () => {},
    onAgentProgress(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    readerRequest: (_, input) => new Promise(resolve => jobs.push({ input, resolve })),
  };
  session.load('paper', services);
  await new Promise(setImmediate);
  const ask = question => session.ask({ paper: 'paper', question, readPages: async () => ({}), services });
  const first = ask('first');
  await new Promise(setImmediate);
  session.stop();
  const next = ask('next');
  await new Promise(setImmediate);
  for (const fn of listeners) fn({ request: jobs[0].input.request, phase: 'answering', text: 'old' });
  jobs[0].resolve({ ok: true, turn: { answer: 'old' } });
  await first;
  assert.equal(session.snapshot().pending.question, 'next');
  assert.equal(session.snapshot().pending.text, '');
  jobs[1].resolve({ ok: true, turn: { answer: 'new' } });
  await next;
  assert.deepEqual(session.snapshot().turns.map(turn => turn.text), ['new']);
});

test('the paper session clears its exact submit synchronously and never erases equal new text', async () => {
  const { compose } = createAgentSession();
  const quote = { text: 'Synthetic reference', page: 2 };
  compose.receive({ paper: 'a', quotes: [quote] }, 'a');
  compose.edit('  same question  ');
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const ticket = compose.begin({ paper: 'a', value: compose.snapshot().question,
    routeKey: 'a', cancel() {} });
  const complete = response.then(ok => compose.settle(ticket, ok));
  assert.equal(compose.snapshot().question, '');
  assert.equal(compose.snapshot().preparing, 'same question');
  assert.deepEqual(compose.snapshot().quotes, []);
  assert.deepEqual(ticket.quotes, [quote]);
  assert.equal(compose.begin({ value: 'duplicate' }), null);
  compose.edit('  same question  ');
  release(true);
  await complete;
  assert.equal(compose.snapshot().question, '  same question  ');
  assert.equal(compose.snapshot().busy, false);
});

test('late preparation cannot restore twice, modify a replacement, or leak across paper sessions', () => {
  const session = createAgentSession();
  const { compose } = session;
  let cancelled = 0;
  const begin = (value) => compose.begin({
    paper: 'a', value, routeKey: 'a', cancel() { cancelled++; },
  });
  compose.edit('old draft');
  const old = begin('old draft');
  compose.stop();
  assert.equal(cancelled, 1);
  assert.equal(compose.snapshot().question, 'old draft');
  compose.edit('replacement');
  const fresh = begin('replacement');
  compose.settle(old, false, 'late failure');
  assert.equal(compose.snapshot().busy, true);
  assert.equal(compose.snapshot().question, '');
  compose.edit('new editing');
  compose.receive({ paper: 'a', quotes: [{ text: 'new quote', page: 1 }] }, 'a');
  compose.settle(fresh, false);
  assert.equal(compose.snapshot().question, 'new editing');
  assert.equal(compose.snapshot().recovery.length, 1);
  compose.recover(0, 0);
  assert.equal(compose.snapshot().question, 'replacement\nnew editing');
  const pageQuestion = begin(compose.snapshot().question);
  assert.equal(compose.snapshot().question, '');
  assert.deepEqual(compose.snapshot().quotes, []);
  compose.settle(pageQuestion, false);
  assert.equal(compose.snapshot().question, 'replacement\nnew editing');
  assert.equal(compose.snapshot().quotes.length, 1);
  const departing = begin(compose.snapshot().question);
  session.close();
  compose.settle(departing, false);
  assert.equal(createAgentSession().compose.snapshot().question, '');
});

test('followups stay stable across reads, filter unusable choices, and change for a new answer', async () => {
  const { agentSuggestion } = await import('../src/renderer/agent-compose.mjs');
  const turns = [{ id: 'first', text: 'answer', question: 'asked',
    followups: ['asked', ' A ', 'A', '', '长'.repeat(4000)] }];
  const first = agentSuggestion(turns, 'paper-a');
  assert.equal(first.text, 'A');
  for (let i = 0; i < 10; i++) assert.deepEqual(agentSuggestion(turns, 'paper-a'), first);
  assert.notEqual(agentSuggestion(turns, 'paper-b').key, first.key);
  assert.equal(agentSuggestion([], 'paper-a').text, '');
  const second = [...turns, { text: 'legacy answer', question: 'next', followups: ['A', 'B', 'asked'] }];
  assert.equal(agentSuggestion(second, 'paper-a').text, 'B');
  assert.deepEqual(agentSuggestion(structuredClone(second), 'paper-a'), agentSuggestion(second, 'paper-a'));
  assert.equal(agentSuggestion([...second, { id: 'third', text: 'no followups' }], 'paper-a').text, '');
});

test('the real session still has an empty submitted draft while PDF reads and the answer are held', async () => {
  const session = createAgentSession();
  const { compose } = session;
  let releasePages, releaseAnswer;
  const calls = [];
  const services = {
    agentHistory: async () => [],
    onAgentProgress: () => () => {},
    readerRequest: (_, input) => new Promise(resolve => { calls.push(input); releaseAnswer = resolve; }),
  };
  session.load('a', services);
  await new Promise(setImmediate);
  compose.edit('Held draft');
  const ticket = compose.begin({ paper: 'a', value: 'Held draft', routeKey: 'a', cancel() {} });
  const result = session.ask({ paper: ticket.paper, question: ticket.question, quotes: ticket.quotes, services, page: 3, scope: 'page',
    readPages: (scope, page) => {
      assert.equal(scope, 'page');
      assert.equal(page, 3);
      return new Promise(resolve => { releasePages = resolve; });
    } });
  compose.requested(ticket);
  await new Promise(setImmediate);
  assert.equal(session.snapshot().pending.phase, 'indexing');
  assert.equal(session.snapshot().pending.question, 'Held draft');
  assert.equal(compose.snapshot().question, '');
  assert.equal(calls.length, 0);
  releasePages({ pages: [] });
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].scope, 'page');
  assert.equal(compose.snapshot().question, '');
  releaseAnswer({ ok: true, turn: { id: calls[0].request, question: calls[0].question, answer: 'Synthetic' } });
  compose.settle(ticket, await result);
  assert.equal(compose.snapshot().recovery.length, 0);
});

test('remounts keep a dismissed suggestion without sharing it or drafts across paper sessions', () => {
  const first = createAgentSession();
  first.compose.dismissSuggestion('answer-1');
  first.compose.edit('do not leak');
  assert.equal(first.compose.snapshot().dismissedSuggestion, 'answer-1');
  const second = createAgentSession();
  assert.equal(second.compose.snapshot().dismissedSuggestion, null);
  assert.equal(second.compose.snapshot().question, '');
});
