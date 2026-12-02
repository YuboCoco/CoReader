import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCardGroups, normalizeDockRows, placeInDock, planDockedSplit, planFloatingSplit } from '../src/renderer/card-workspace.mjs';

test('side dock pairs, spans and moves cards without duplicating them', () => {
  const rows = placeInDock([], 'notes');
  const paired = placeInDock(rows, 'terms', { anchor: 'notes', slot: 'right', split: true });
  assert.deepEqual(paired, [{ left: 'notes', right: 'terms' }]);
  const spanned = placeInDock(paired, 'marks', { anchor: 'notes', after: true });
  assert.deepEqual(spanned, [{ left: 'notes', right: 'terms' }, { wide: 'marks' }]);
  for (const slot of ['left', 'wide', 'right']) {
    assert.deepEqual(placeInDock(spanned, 'marks', { anchor: 'notes', slot, after: false }),
      [{ wide: 'marks' }, { left: 'notes', right: 'terms' }]);
  }
  assert.deepEqual(placeInDock([{ left: 'notes' }], 'terms', { anchor: 'notes', slot: 'right', fillsSlot: true }),
    [{ left: 'notes', right: 'terms' }]);
  assert.deepEqual(normalizeDockRows(null, ['notes', 'terms', 'marks'], 2, { terms: 1, marks: 0 }),
    [{ left: 'notes', right: 'terms' }, { wide: 'marks' }]);
});

test('saved stacks keep up to three unique enabled cards and a valid active tab', () => {
  assert.deepEqual(normalizeCardGroups({
    notes: { members: ['notes', 'notes', 'terms', 'marks', 'clock'], active: 'clock' },
    clock: { members: ['clock', 'marks', 'disabled', 'figure'], active: 'figure' },
  }, ['notes', 'terms', 'marks', 'clock', 'figure']), {
    notes: { members: ['notes', 'terms', 'marks'], active: 'notes' },
    clock: { members: ['clock', 'figure'], active: 'figure' },
  });
});

test('splitting a docked card fills its open half or preserves an occupied pair and its wide neighbor', () => {
  assert.deepEqual(planDockedSplit([{ wide: 'notes' }, { wide: 'summary' }], 'notes', 'terms', true, 'left'), {
    direction: 'left', rows: [{ left: 'terms', right: 'notes' }, { wide: 'summary' }],
  });
  assert.deepEqual(planDockedSplit([{ left: 'notes' }], 'notes', 'terms', true, 'left'), {
    direction: 'right', rows: [{ left: 'notes', right: 'terms' }],
  });
  const paired = [{ left: 'notes', right: 'agent' }, { wide: 'summary' }, { wide: 'marks' }];
  assert.deepEqual(planDockedSplit(paired, 'notes', 'terms', true, 'right').rows,
    [...paired.slice(0, 2), { wide: 'terms' }, paired[2]]);
  assert.deepEqual(planDockedSplit([{ wide: 'notes' }, { wide: 'summary' }], 'notes', 'terms', false, 'left').rows,
    [{ wide: 'notes' }, { wide: 'terms' }, { wide: 'summary' }]);
});

test('floating splits use an open side and remain inside the viewport in a tight layout', () => {
  const bounds = { left: 0, top: 0, right: 1100, bottom: 680 };
  const size = { w: 300, h: 230 };
  const source = { left: 400, right: 700, top: 80, bottom: 310 };
  const obstacle = { left: 730, right: 940, top: 90, bottom: 330 };
  assert.deepEqual(planFloatingSplit(source, bounds, [obstacle], size),
    { direction: 'left', w: 300, h: 230, x: 88, y: 80 });
  assert.deepEqual(planFloatingSplit(source, bounds, [], size),
    { direction: 'right', w: 300, h: 230, x: 712, y: 80 });
  const tight = planFloatingSplit({ left: 75, right: 365, top: 40, bottom: 320 },
    { left: 0, top: 0, right: 450, bottom: 375 }, [], size);
  assert.ok(tight.x >= 0 && tight.x + tight.w <= 450 && tight.y >= 0 && tight.y + tight.h <= 375);
});
