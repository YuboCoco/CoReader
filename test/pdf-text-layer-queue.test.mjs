import test from 'node:test';
import assert from 'node:assert/strict';
import { createPdfTextLayerQueue } from '../src/renderer/pdf-text-layer-queue.mjs';

class AbortException extends Error {}

function fixture() {
  const calls = [];
  const pages = [1, 2, 3].map((id) => {
    const layer = {
      div: { isConnected: false },
      async render(options) { calls.push([id, options.viewport]); },
      cancel() {},
    };
    return { id, textLayer: layer };
  });
  const viewer = {
    currentPageNumber: 2,
    getPageView: (index) => pages[index],
    _getVisiblePages: () => ({ ids: new Set([2, 3]) }),
  };
  const queue = createPdfTextLayerQueue({ viewer, AbortException, canDefer: () => true, shouldPrioritize: () => false });
  pages.forEach(queue.track);
  return { queue, pages, calls };
}

test('PDF text layers drain after scroll idle in current and visible page order', async () => {
  const { queue, pages, calls } = fixture();
  queue.noteMotion();
  const done = pages.map(({ textLayer }) => textLayer.render({ viewport: 1 }));
  assert.deepEqual(calls, []);
  await Promise.all(done);
  assert.deepEqual(calls, [[2, 1], [3, 1], [1, 1]]);
  queue.dispose();
});

test('PDF text layer priority bypasses scroll delay and reuses the latest viewport', async () => {
  const { queue, pages, calls } = fixture();
  queue.noteMotion();
  const done = pages[0].textLayer.render({ viewport: 1 });
  assert.equal(pages[0].textLayer.render({ viewport: 2 }), done);
  assert.equal(queue.prioritize(1), done);
  await done;
  assert.deepEqual(calls, [[1, 2]]);
  pages[1].textLayer.div.isConnected = true;
  await pages[1].textLayer.render({ viewport: 1 });
  assert.deepEqual(calls, [[1, 2], [2, 1]]);
  queue.dispose();
});

test('PDF text layers cancel cleanly when evicted or when the document closes', async () => {
  const { queue, pages, calls } = fixture();
  queue.noteMotion();
  const first = pages[0].textLayer.render({ viewport: 1 });
  const second = pages[1].textLayer.render({ viewport: 1 });
  const evicted = assert.rejects(first, AbortException);
  const closed = assert.rejects(second, AbortException);
  pages[0].textLayer.cancel();
  queue.dispose();
  await Promise.all([evicted, closed]);
  assert.deepEqual(calls, []);
});

test('PDF text layers wait for a dock drag to finish while explicit priority stays available', async () => {
  const { queue, pages, calls } = fixture();
  queue.noteMotion();
  const pending = pages[0].textLayer.render({ viewport: 1 });
  queue.pause();
  const current = pages[1].textLayer.render({ viewport: 1 });
  const urgent = pages[2].textLayer.render({ viewport: 1 });
  assert.equal(queue.prioritize(3), urgent);
  await urgent;
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.deepEqual(calls, [[3, 1]]);
  queue.resume();
  await Promise.all([pending, current]);
  assert.deepEqual(calls, [[3, 1], [2, 1], [1, 1]]);
  queue.dispose();
});
