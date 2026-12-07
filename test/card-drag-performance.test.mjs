import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import { cardMergeHit } from '../src/renderer/card-pointer.mjs';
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
