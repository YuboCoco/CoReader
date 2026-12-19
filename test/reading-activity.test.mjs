import assert from 'node:assert/strict';
import test from 'node:test';
import { activityCalendar, activityDuration, civilDate, continueReading } from '../src/renderer/reading-activity.mjs';

test('calendar aligns Monday to Sunday and shares exact integer millisecond sums', () => {
  const now = new Date(2026, 11, 17, 12);
  const records = [{date:'2026-12-14',millis:29_600},{date:'2026-12-17',millis:29_600}];
  for (const weeks of [8,16,28]) {
    const calendar = activityCalendar(weeks, now, records);
    assert.equal(calendar.length, weeks);
    const last = calendar.at(-1);
    assert.equal(last.first, '2026-12-14');
    assert.equal(last.last, civilDate(now));
    assert.equal(last.days[0].date.getDay(), 1);
    assert.equal(last.days[6].date.getDay(), 0);
    assert.equal(last.days.filter(day => day.future).length, 3);
    assert.equal(last.millis, 59_200);
    assert.equal(activityDuration(last.millis), '1 分钟');
  }
});

test('continue selection prioritizes real recently opened in-progress papers', () => {
  const papers = [{id:1,status:'read',opened:120,touched:130}, {id:2,status:'unread',touched:200},
    {id:3,status:'reading',opened:85,touched:100}, {id:4,status:'reading',opened:102,touched:120}];
  assert.equal(continueReading(papers, paper => paper).paper.id, 4);
  assert.equal(continueReading(papers.slice(0,2), paper => paper).paper.id,2);
  assert.equal(continueReading(papers.slice(0,1), paper => paper).label,'回顾论文');
  assert.equal(continueReading([], paper => paper),null);
});

test('foreground activity ignores background jumps and restarts after trusted input', async () => {
  const { trackForegroundReading, settledReadingActivity } = await import('../src/renderer/reading-activity.mjs');
  let now = 0;
  let focused = true;
  let id = 0;
  let timer;
  const windowEvents = new Map();
  const documentEvents = new Map();
  const sent = [];
  const win = {
    document: { visibilityState: 'visible', hasFocus: () => focused, addEventListener: (key, fn) => documentEvents.set(key, fn) },
    performance: { now: () => now }, crypto: { randomUUID: () => String(++id) },
    setTimeout: (fn, delay) => { timer = { fn, time: now + delay }; return 1; },
    addEventListener: (key, fn) => windowEvents.set(key, fn),
  };
  const stop = trackForegroundReading('paper', async (input) => sent.push(input), win);
  function advance(deadline) {
    while (timer?.time <= deadline) {
      const next = timer;
      timer = undefined;
      now = next.time;
      next.fn();
    }
    now = deadline;
  }
  try {
    advance(5_000);
    advance(300_010);
    await settledReadingActivity();
    assert.equal(sent[0].action, 'start');
    assert.equal(sent[1].action, 'pulse');
    assert.equal(sent.at(-1).action, 'stop');
    const target = { closest: selector => selector.includes('.elr-reading-space') ? target : null };
    documentEvents.get('scroll')({ type: 'scroll', isTrusted: true, target });
    await settledReadingActivity();
    assert.equal(sent.at(-1).action, 'stop');
    documentEvents.get('wheel')({ type: 'wheel', isTrusted: true, target });
    await settledReadingActivity();
    assert.equal(sent.at(-1).action, 'start');
    assert.equal(sent.at(-1).session, '2');
    focused = false;
    windowEvents.get('blur')();
    await settledReadingActivity();
    assert.equal(sent.at(-1).action, 'stop');
  } finally {
    stop();
  }
});
