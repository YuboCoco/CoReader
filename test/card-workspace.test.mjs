import assert from 'node:assert/strict';
import test from 'node:test';
import { linkedDockKeys, normalizeCardGroups, normalizeDockRows, placeInDock, planCardDrop, planDockedSplit, planFloatingSplit, sideCardGeometry, trackDockPair } from '../src/renderer/card-workspace.mjs';
import { CARD_KEYS, applyWorkspaceDrop, moveWorkspaceCard, restoreCardWorkspace, saveCardWorkspace, splitWorkspaceGroup } from '../src/renderer/card-registry.mjs';

test('docking a pair requires staying in the same slot until its preview is visible', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let previews = 0;
  const pair = trackDockPair(() => { previews++; });
  const left = { row: 0, anchor: 'terms', slot: 'left', split: true };
  const right = { ...left, slot: 'right', split: false, fillsSlot: true };
  const line = { row: 0, anchor: 'terms', slot: 'wide', after: true };
  assert.equal(pair.preview(left), null);
  t.mock.timers.tick(130);
  assert.equal(pair.drop(left), null);
  assert.equal(pair.preview(right), null);
  t.mock.timers.tick(179);
  assert.equal(previews, 0);
  t.mock.timers.tick(1);
  assert.equal(previews, 1);
  assert.equal(pair.drop(right), null);
  assert.deepEqual(pair.preview({ ...right }), right);
  assert.equal(pair.drop(left), null);
  assert.equal(pair.drop(right), right);
  assert.equal(pair.preview(line), line);
  assert.equal(pair.drop(right), null);
  assert.equal(pair.drop(line), line);
  assert.equal(pair.preview(left), null);
  pair.clear();
  t.mock.timers.tick(200);
  assert.equal(previews, 1);
});

test('card gestures preserve independent columns and swap a dragged pair through its peer', () => {
  const rows = [{ left: 'notes', right: 'terms' }, { left: 'marks', right: 'clock' }, { wide: 'summary' }];
  const sizes = { notes: { height: 180 }, terms: { height: 220 } };
  const geometry = sideCardGeometry(rows, sizes, {});
  assert.equal(geometry.slots.get('marks').top, 188);
  assert.equal(geometry.slots.get('clock').top, 228);
  assert.deepEqual(linkedDockKeys(rows, 'notes'), ['notes']);
  assert.deepEqual(linkedDockKeys(rows, 'clock'), ['marks', 'clock']);
  const bounds = { left: 0, right: 440, top: 0, bottom: 600 };
  const target = planCardDrop(bounds, [{ key: 'terms', slot: 'right', peer: 'notes',
    rect: { left: 222, top: 0, right: 440, bottom: 212, width: 218, height: 212 } }], 'notes', 420, 105);
  const layout = restoreCardWorkspace({ cards: ['notes', 'terms', 'marks', 'clock', 'summary'], dockRows: rows });
  assert.deepEqual(applyWorkspaceDrop(layout, 'notes', target, { height: 212 }).rows[0], { left: 'terms', right: 'notes' });
});

test('splitting an active anchor promotes the remaining card and preserves the fallback height', () => {
  const layout = restoreCardWorkspace({ cards: ['notes', 'terms', 'clock'], dockRows: [{ wide: 'notes' }, { wide: 'clock' }],
    cardGroups: { notes: { members: ['notes', 'terms'], active: 'notes' } }, cardHeights: { notes: 278 } });
  const next = splitWorkspaceGroup(layout, 'notes', { width: 420, height: 278 }, {}, []);
  assert.deepEqual(next.rows, [{ left: 'notes', right: 'terms' }, { wide: 'clock' }]);
  assert.deepEqual(next.groups, {});
  assert.equal(next.sizes.terms.height, 278);
});

test('workspace imports the Electron layout and round-trips cards, floating bounds and stacks', () => {
  assert.equal(CARD_KEYS.length, 12);
  const layout = restoreCardWorkspace({ cards: ['clock', 'terms', 'agent', 'selection', 'removed'],
    dock: 'bottom', dockRows: [{ left: 'clock', right: 'terms' }, { wide: 'agent' }],
    clockOpen: false, cardWidths: { clock: 260 }, floatingCards: { terms: { x: 40, y: 60, w: 310, h: 230 } },
    cardGroups: { agent: { members: ['agent', 'selection'], active: 'selection' } } });
  assert.deepEqual(layout.enabled, ['clock', 'terms', 'agent', 'selection']);
  assert.deepEqual(layout.groups.agent, { members: ['agent', 'selection'], active: 'selection' });
  assert.equal(layout.open.clock, false);
  assert.deepEqual(restoreCardWorkspace(saveCardWorkspace(layout)), layout);
  assert.deepEqual(moveWorkspaceCard(layout, 'terms', { anchor: 'agent', slot: 'right', split: true }).rows,
    [{ wide: 'clock' }, { left: 'agent', right: 'terms' }]);
});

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
