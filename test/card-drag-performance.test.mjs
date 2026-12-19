import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import { cardMergeHit, createEdgeAutoScroll, edgeScrollDelta, edgeScrollRemainder, edgeScrollSpeed, edgeScrollZone,
  EDGE_SCROLL_HOLD_MS, EDGE_SCROLL_MAX_DT_MS, EDGE_SCROLL_SPEED } from '../src/renderer/card-pointer.mjs';
import { mathHtml } from '../src/renderer/reader-markdown.mjs';

test('KaTeX caches normalized formulas by display mode and evicts old entries', (t) => {
  const render = t.mock.method(katex, 'renderToString', (tex, options) => tex + ':' + options.displayMode);
  assert.equal(mathHtml(' x＋y ', false), 'x+y:false');
  assert.equal(mathHtml('x+y', false), 'x+y:false');
  assert.equal(render.mock.callCount(), 1);
  assert.equal(mathHtml('x+y', true), 'x+y:true');
  assert.equal(mathHtml('x+y', true), 'x+y:true');
  assert.equal(render.mock.callCount(), 2);

  for (let index = 0; index < 512; index += 1) mathHtml('x_' + index, false);
  assert.equal(render.mock.callCount(), 514);
  assert.equal(mathHtml('x+y', false), 'x+y:false');
  assert.equal(render.mock.callCount(), 515);
});

const rect = (left, top, right, bottom) => ({ left, top, right, bottom, height: bottom - top });

test('cached merge hit testing honors stacking, clipping, edges and exclusion', () => {
  const cards = [
    { anchor: 'front', rect: rect(0, 0, 150, 150) },
    { anchor: 'background', rect: rect(0, 0, 150, 150) },
    { anchor: 'docked', rect: rect(50, 30, 250, 185), clip: rect(70, 70, 250, 140) },
  ];
  assert.equal(cardMergeHit(cards, 90, 80, 'other'), 'front');
  assert.equal(cardMergeHit(cards, 90, 80, 'front'), 'background');
  assert.equal(cardMergeHit(cards, 90, 80, 'front', 'background'), 'docked');
  assert.equal(cardMergeHit(cards, 90, 60, 'front', 'background'), null);
  assert.equal(cardMergeHit(cards, 65, 80, 'front', 'background'), null);
  assert.equal(cardMergeHit(cards, 90, 151, 'front', 'background'), null);
  assert.equal(cardMergeHit(cards, 20, 5, 'other'), null);
  assert.equal(cardMergeHit(cards, 20, 145, 'other'), null);
});

// CR-UX-03 A: pure edge auto-scroll speed/remainder helpers and the gesture
// controller used by the formal card drag painter.
test('edge speed follows the nearest edge, quiet centre and hard boundaries', () => {
  const rect = { left: 800, right: 1200, top: 100, bottom: 500 };
  const max = 2000;
  const halfDepth = edgeScrollSpeed(rect, 1000, 128, 1000, max); // 56px zone, p = .5
  assert.equal(+halfDepth.toFixed(3), -112.5);
  assert.equal(+edgeScrollSpeed(rect, 1000, 472, 1000, max).toFixed(3), 112.5);
  assert.equal(edgeScrollSpeed(rect, 1000, 100, 1000, max), -150);
  assert.equal(edgeScrollSpeed(rect, 1000, 500, 1000, max), 150);
  assert.equal(edgeScrollSpeed(rect, 1000, 300, 1000, max), 0, 'centre is quiet');
  assert.equal(edgeScrollSpeed(rect, 1000, 160, 1000, max), 0, 'beyond the zone is quiet');
  assert.equal(edgeScrollSpeed(rect, 700, 120, 1000, max), 0, 'PDF side does not trigger');
  assert.equal(edgeScrollSpeed(rect, 1000, 90, 1000, max), 0);
  assert.equal(edgeScrollSpeed(rect, 1000, 120, 0, max), 0, 'top endpoint');
  assert.equal(edgeScrollSpeed(rect, 1000, 480, max, max), 0, 'bottom endpoint');
  assert.equal(edgeScrollSpeed(rect, 1000, 120, 1000, 0), 0, 'not scrollable');
  const short = { left: 0, right: 400, top: 0, bottom: 40 };
  assert.equal(edgeScrollZone(short), 8);
  assert.equal(+edgeScrollSpeed(short, 200, 4, 5, 100).toFixed(3), -112.5, 'short container scales its zone');
});

function driveEdgeScroll(hz, { seconds = 1, integerWrites = false, maxScroll = 10000, startScroll = 3000 } = {}) {
  const scroll = createEdgeAutoScroll();
  const rect = { left: 800, right: 1200, top: 100, bottom: 500 };
  const point = { rect, x: 1000, y: 128 }; // p = .5, direction -1
  const frame = (now, scrollTop) => scroll.frame({ ...point, scrollTop, maxScroll, now });
  const dt = 1000 / hz;
  let scrollTop = startScroll;
  let total = 0;
  const holdFrames = Math.ceil(EDGE_SCROLL_HOLD_MS / dt);
  for (let i = 0; i < holdFrames; i++) frame(i * dt, scrollTop);
  for (let i = 0; i < Math.round(seconds * hz); i++) {
    const now = EDGE_SCROLL_HOLD_MS + i * dt;
    const delta = frame(now, scrollTop);
    const applied = integerWrites ? Math.sign(delta) * Math.floor(Math.abs(delta) + 1e-9) : delta;
    scrollTop += applied;
    total += applied;
    scroll.settle(delta, applied);
  }
  return { travelled: -total, scrollTop, direction: scroll.direction };
}

test('half-depth one-second scroll is ~112.5px at 60 and 120Hz', () => {
  const slow = driveEdgeScroll(60);
  const fast = driveEdgeScroll(120);
  assert.ok(Math.abs(slow.travelled - 112.5) < 2, '60Hz ' + slow.travelled);
  assert.ok(Math.abs(fast.travelled - 112.5) < 2, '120Hz ' + fast.travelled);
  assert.ok(Math.abs(slow.travelled - fast.travelled) <= 2, 'frame rate difference <= 2px');
  assert.equal(slow.direction, -1);
});

test('fractional remainder accumulates without forcing one pixel per frame', () => {
  const high = driveEdgeScroll(240);
  assert.ok(Math.abs(high.travelled - 112.5) < 2);
  const rounded = driveEdgeScroll(240, { integerWrites: true });
  assert.ok(Math.abs(rounded.travelled - 112.5) < 3, 'integer scrollTop still catches up: ' + rounded.travelled);
  // A tiny frame alone writes less than a pixel, then the remainder carries it.
  assert.ok(Math.abs(edgeScrollDelta(112.5, 4)) < 1);
  assert.ok(Math.abs(edgeScrollRemainder(.4, 0) - .4) < 1e-9);
  assert.equal(edgeScrollRemainder(.4, .4), 0);
  assert.ok(Math.abs(edgeScrollRemainder(1.4, 1) - .4) < 1e-9);
  assert.ok(Math.abs(edgeScrollRemainder(-1.4, -1) + .4) < 1e-9);
});

test('hold, direction switch, endpoint, stall and cancel stop scrolling', () => {
  const rect = { left: 0, right: 400, top: 0, bottom: 400 };
  const scroll = createEdgeAutoScroll();
  const frame = (now, scrollTop, y = 28, maxScroll = 5000) => scroll.frame({ rect, x: 200, y, scrollTop, maxScroll, now });
  assert.equal(frame(0, 2000), 0, 'first frame arms the direction');
  assert.equal(scroll.direction, -1);
  assert.equal(frame(60, 2000), 0, 'hold before scrolling');
  const moved = frame(120, 2000);
  assert.ok(moved < 0 && Math.abs(moved) < 10, 'one bounded frame: ' + moved);
  scroll.settle(moved, moved);
  assert.equal(frame(140, 0), 0, 'top endpoint');
  assert.equal(scroll.direction, 0, 'endpoint clears direction');
  assert.equal(frame(160, 2000, 372), 0, 'direction switch arms again');
  assert.equal(scroll.direction, 1);
  assert.equal(frame(200, 2000, 372), 0, 'hold after direction switch');
  // A stalled main thread cannot produce a long catch-up scroll.
  const stalled = frame(3000, 2000, 372);
  assert.ok(stalled > 0 && stalled <= EDGE_SCROLL_SPEED * 2 * EDGE_SCROLL_MAX_DT_MS / 1000 + .001,
    'dt clamped: ' + stalled);
  scroll.reset();
  assert.equal(scroll.direction, 0);
  assert.equal(frame(3100, 2000, 372), 0, 'cancel rearms the hold');
});
