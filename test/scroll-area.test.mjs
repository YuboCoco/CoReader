import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BAR_HOVER_WIDTH,
  LANDMARK_HOVER_WIDTH,
  barVisible,
  findPreview,
  groupAt,
  isVerticalScrollHovered,
  stickyTableEdge,
  thumbGeometry,
} from '../src/renderer/scroll-area.mjs';

test('thumb keeps proportional travel with the floor, cap and fractional rounding', () => {
  assert.equal(thumbGeometry(100, 300, 301, 0), null);
  assert.equal(thumbGeometry(12, 300, 500, 0), null);
  assert.deepEqual(thumbGeometry(100, 300, 320, 20), { target: 40, size: 40, offset: 60 });
  assert.deepEqual(thumbGeometry(200, 300, 2000, 850), { target: 32, size: 32, offset: 84 });
  assert.deepEqual(thumbGeometry(40, 20, 300, 280), { target: 16, size: 16, offset: 24 });
  assert.deepEqual(thumbGeometry(100, 100, 500, -5, 36), { target: 32, size: 36, offset: 0 });
});

test('visibility follows the measured mode, proximity, drag and 800ms of inactivity', () => {
  const state = { classic: false, lastActivity: 50 };
  assert.equal(barVisible(state, 849), true);
  assert.equal(barVisible(state, 850), false);
  for (const reason of ['classic', 'hover', 'drag', 'paging']) {
    assert.equal(barVisible({ ...state, [reason]: true }, 1000), true);
  }
});

test('the interval covered by a tall table bounds its sticky scrollbar', () => {
  assert.equal(stickyTableEdge(400, 1900, 20, 360), null);
  assert.equal(stickyTableEdge(240, 1900, 20, 360), 358);
  assert.equal(stickyTableEdge(-800, 800, 20, 360), 358);
  assert.equal(stickyTableEdge(-1000, 300, 20, 360), null);
  assert.equal(stickyTableEdge(200, 500, 20, 360), null);
});

test('group lookup respects actual boundaries in both drag directions', () => {
  const groups = [{ offset: 25, label: 'A' }, { offset: 230, label: 'B' }, { offset: 805, label: 'C' }];
  assert.deepEqual([0, 40, 230, 885, 804, 25].map(offset => groupAt(groups, offset)), ['A', 'A', 'B', 'C', 'B', 'A']);
});

test('search preview preserves raw match text and crops surrounding phrases', () => {
  const raw = 'The synthetic chapter has a gently flowing paragraph around the target phrase before another sentence gives the reader local context beyond the result.';
  const start = raw.indexOf('target');
  const preview = findPreview(raw, start, start + 'target phrase'.length);
  assert.equal(preview.text, 'target phrase');
  assert.equal(preview.before[0], '…');
  assert.equal(preview.after.at(-1), '…');
  assert.ok(preview.before.length <= 31);
  assert.ok(preview.after.length <= 45);
  assert.deepEqual(findPreview('Example', 0, 7), { before: '', text: 'Example', after: '' });
});

test('vertical scrollbar hover widens only while landmarks are open', () => {
  const bounds = { left: 100, top: 40, right: 500, bottom: 440 };

  assert.equal(BAR_HOVER_WIDTH, 16);
  assert.equal(LANDMARK_HOVER_WIDTH, 52);

  // Collapsed: only the 16px trigger strip along the right edge activates hover.
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 16, y: 200 }, { keepMarksOpen: false }), true);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right, y: 200 }, { keepMarksOpen: false }), true);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 17, y: 200 }, { keepMarksOpen: false }), false);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 30, y: 200 }, { keepMarksOpen: false }), false);

  // Expanded: gaps between landmark ticks stay hovered across the full 52px band.
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 24, y: 200 }, { keepMarksOpen: true }), true);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 42, y: 200 }, { keepMarksOpen: true }), true);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 52, y: 200 }, { keepMarksOpen: true }), true);

  // Exiting past the left edge or vertical bounds closes hover cleanly.
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 53, y: 200 }, { keepMarksOpen: true }), false);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 24, y: bounds.top - 1 }, { keepMarksOpen: true }), false);
  assert.equal(isVerticalScrollHovered(bounds, { x: bounds.right - 24, y: bounds.bottom + 1 }, { keepMarksOpen: true }), false);

  // Direct mark hit always counts; missing pointer or empty bounds never do.
  assert.equal(isVerticalScrollHovered(bounds, null, { onMark: true }), true);
  assert.equal(isVerticalScrollHovered(null, { x: 495, y: 200 }, { onMark: true }), true);
  assert.equal(isVerticalScrollHovered(bounds, null, { keepMarksOpen: true }), false);
  assert.equal(isVerticalScrollHovered({ left: 100, top: 40, right: 100, bottom: 440 }, { x: 100, y: 200 }, { keepMarksOpen: true }), false);
  assert.equal(isVerticalScrollHovered({ left: 100, top: 40, right: 500, bottom: 40 }, { x: 495, y: 40 }, { keepMarksOpen: true }), false);
});
