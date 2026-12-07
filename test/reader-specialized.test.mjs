import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { generationTime, parseGeneratedTime } from '../src/renderer/generation-time.mjs';
import { cachePdfSelectionPage, captureCachedSelectionAnchors } from '../src/renderer/pdf-mark-geometry.mjs';
import { adjacentTerm, termPreview } from '../src/renderer/term-list.mjs';

test('generation times preserve epoch, historical milliseconds and nested metadata', () => {
  const iso = '2026-12-07T07:17:34.123Z';
  const ms = Date.parse(iso);
  assert.equal(parseGeneratedTime(iso), ms);
  assert.equal(parseGeneratedTime(String(ms)), ms);
  assert.equal(parseGeneratedTime(ms), ms);
  assert.equal(parseGeneratedTime(0), 0);
  assert.equal(parseGeneratedTime('not recorded'), null);
  assert.equal(parseGeneratedTime('123'), null);
  assert.equal(generationTime({ generatedAt: 'invalid', metadata: { finishedAt: String(ms) } }), ms);
});

test('drag geometry reuses complete span rectangles and only measures partial endpoints', () => {
  const rect = (left, right) => ({ left, right, top: 10, bottom: 20, width: right - left, height: 10 });
  let reads = 0;
  let queries = 0;
  const page = {
    dataset: { pageNumber: '1' }, getBoundingClientRect: () => ({ ...rect(0, 100), top: 0, bottom: 100, height: 100 }),
    querySelector: () => null, querySelectorAll: () => { queries++; return spans; },
  };
  const ownerDocument = { createRange() {
    let node, from, to;
    return { setStart(textNode, start) { node = textNode; from = start; },
      setEnd(_, end) { to = end; }, getClientRects() { reads++; return [rect(node.x + from, node.x + to)]; } };
  } };
  const spans = [10, 24, 40].map((x) => {
    const span = { closest: () => page, getBoundingClientRect: () => rect(x, x + 10) };
    span.firstChild = { nodeType: 3, length: 10, x, parentElement: span, ownerDocument };
    return span;
  });
  const range = { startContainer: spans[0].firstChild, startOffset: 3, endContainer: spans[2].firstChild, endOffset: 6 };
  const cache = new Map();
  cachePdfSelectionPage(page, cache);
  const [result] = captureCachedSelectionAnchors(range, cache, { contains: () => true });
  assert.equal(queries, 1);
  assert.equal(reads, 2);
  assert.equal(result.page, 1);
  assert.deepEqual(result.rects.map(({ x, w }) => [Math.round(x * 100), Math.round(w * 100)]), [[13, 7], [24, 10], [40, 6]]);
});

test('terms navigation preserves order and narrow and wide layouts share one breakpoint', () => {
  const terms = [{ id: 'first' }, { id: 'second' }, { id: 'third' }];
  assert.equal(adjacentTerm(terms, 'second', -1), terms[0]);
  assert.equal(adjacentTerm(terms, 'second', 1), terms[2]);
  assert.equal(adjacentTerm(terms, 'first', -1), null);
  assert.equal(termPreview('# **Attention**\n- $x_i$ in [the paper](source)'), 'Attention x i in the paper');
  const css = readFileSync(new URL('../src/renderer/terms-panel.css', import.meta.url), 'utf8');
  assert.match(css, /@container terms \(width < 420px\)[\s\S]*?data-detail="true"[\s\S]*?display: none/);
  assert.match(css, /@container terms \(width >= 420px\)[\s\S]*?grid-template-columns: clamp\(140px, 34%, 220px\)/);
});
