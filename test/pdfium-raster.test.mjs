import assert from 'node:assert/strict';
import test from 'node:test';
import { createPdfiumRaster } from '../src/renderer/pdfium-raster.mjs';

test('a native failure renders through PDF.js and disables PDFium for that open document', async () => {
  const events = [];
  const page = {
    pageNumber: 1,
    rotate: 0,
    render() {
      events.push('pdfjs');
      return { promise: Promise.resolve(), cancel() {} };
    },
  };
  const view = {
    pdfPage: page,
    _drawCanvas(options) { return this.pdfPage.render(options).promise; },
  };
  const viewer = { pagesCount: 1, getPageView: () => view };
  const api = {
    async open(id) { events.push(['open', id]); return 'token'; },
    async render(token) { events.push(['native', token]); throw new Error('worker exited'); },
    async close(token) { events.push(['close', token]); },
  };
  const adapter = createPdfiumRaster({
    api, viewer, paperId: 'paper', onFailure: () => events.push('failure'),
  });
  const options = () => ({ canvas: { width: 120, height: 100, dataset: {} }, viewport: { rotation: 0 } });
  await view._drawCanvas(options());
  assert.deepEqual(events, ['pdfjs']);
  adapter.setEnabled(true, false);

  const failed = options();
  await view._drawCanvas(failed);
  assert.equal(failed.canvas.dataset.pdfRaster, 'pdfjs-fallback');
  assert.equal(view.pdfPage, page);
  await view._drawCanvas(options());
  assert.deepEqual(events, ['pdfjs', ['open', 'paper'], ['native', 'token'], 'failure', ['close', 'token'], 'pdfjs', 'pdfjs']);
  adapter.dispose();
});

test('PDFium queues one native job, drops obsolete pages, and keeps the session after a page-local failure', async () => {
  class RenderingCancelledException extends Error {}
  const starts = [];
  const requests = [];
  let opened = 0;
  let visible = new Set([1, 2, 3, 4]);
  const views = Array.from({ length: 4 }, (_, index) => ({
    id: index + 1,
    pdfPage: {
      pageNumber: index + 1, rotate: 0,
      render: () => ({ promise: Promise.resolve(), cancel() {} }),
    },
    _drawCanvas(options) {
      this.task = this.pdfPage.render(options);
      return this.task.promise;
    },
    reset() { this.task.cancel(); },
  }));
  const viewer = {
    pagesCount: views.length, getPageView: index => views[index],
    _getVisiblePages: () => ({ ids: visible }),
    renderingQueue: { isHighestPriority: view => view.id === 4 },
  };
  const api = {
    async open() { opened++; return 'token'; },
    render(_token, _id, bounds) {
      starts.push(bounds.page + 1);
      return new Promise((_resolve, reject) => requests.push(reject));
    },
    close: async () => {},
  };
  const adapter = createPdfiumRaster({
    api, viewer, paperId: 'paper', RenderingCancelledException,
    onFailure: () => assert.fail('Per-page unavailability should not close the worker'),
  });
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const draw = view => view._drawCanvas({ canvas: { width: 120, height: 100, dataset: {} }, viewport: { rotation: 0 } });
  adapter.setEnabled(true, false);
  const first = draw(views[0]);
  await turn();
  const stale = assert.rejects(draw(views[1]), RenderingCancelledException);
  const third = draw(views[2]);
  const fourth = draw(views[3]);
  visible = new Set([3, 4]);
  adapter.updateViewport();
  await stale;
  assert.deepEqual(starts, [1]);
  requests[0](new Error('PDFium 无法绘制此页'));
  await first;
  await turn();
  assert.deepEqual(starts, [1, 4]);
  requests[1](new Error('PDFium 队列已满'));
  await fourth;
  await turn();
  assert.deepEqual(starts, [1, 4, 3]);
  requests[2](new Error('PDFium 无法绘制此页'));
  await third;
  assert.equal(opened, 1);
  adapter.dispose();
});

test('a scroll preview remains on the same canvas until full-resolution pixels arrive', async (t) => {
  const previousImageData = globalThis.ImageData;
  globalThis.ImageData = class {
    constructor(_pixels, width) { this.width = width; }
  };
  t.after(() => {
    if (previousImageData) globalThis.ImageData = previousImageData;
    else delete globalThis.ImageData;
  });
  const context = {
    drawImage() {},
    putImageData(image) { assert.equal(image.width, 1000); },
  };
  const canvas = {
    width: 1000, height: 1200, dataset: {},
    ownerDocument: { createElement: () => ({ getContext: () => ({ putImageData() {} }) }) },
    getContext: () => context,
  };
  const page = { pageNumber: 1, rotate: 0 };
  const view = {
    id: 1, pdfPage: page, canvas, viewport: { rotation: 0 },
    _drawCanvas(options) { return this.pdfPage.render(options).promise; },
  };
  const container = new EventTarget();
  const viewer = {
    pagesCount: 1, getPageView: () => view, container,
    _getVisiblePages: () => ({ ids: new Set([1]) }),
  };
  const calls = [];
  let completeFull;
  const fullStarted = new Promise(resolve => {
    completeFull = resolve;
  });
  const api = {
    open: async () => 'token',
    render: async (_token, _id, bounds) => {
      calls.push(bounds);
      const frame = () => ({ pixels: new Uint8Array(bounds.width * bounds.height * 4) });
      if (calls.length === 1) return frame();
      return new Promise(resolve => completeFull(() => resolve(frame())));
    },
    close: async () => {},
  };
  const adapter = createPdfiumRaster({ api, viewer, paperId: 'paper', onFailure: () => assert.fail('Unexpected fallback') });
  t.after(() => adapter.dispose());
  adapter.setEnabled(true, false);
  container.dispatchEvent(new Event('scroll'));
  adapter.updateViewport();
  await view._drawCanvas({ canvas, viewport: view.viewport });
  assert.equal(canvas.dataset.pdfRasterQuality, 'preview');
  assert.deepEqual(calls.map(({ height }) => height), [896]);
  const finishFull = await fullStarted;
  assert.equal(view.canvas, canvas);
  assert.equal(canvas.dataset.pdfRasterQuality, 'preview');
  finishFull();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.canvas, canvas);
  assert.equal(canvas.dataset.pdfRasterQuality, 'full');
  assert.deepEqual(calls.map(({ height }) => height), [896, 1200]);
});

test('the isolated dual-worker experiment sends full bounds on two separate slots', async () => {
  const container = new EventTarget();
  const views = Array.from({ length: 3 }, (_, index) => ({
    pdfPage: {
      pageNumber: index + 1, rotate: 0,
      render: () => ({ promise: Promise.resolve(), cancel() {} }),
    },
    _drawCanvas(options) { return this.pdfPage.render(options).promise; },
  }));
  const calls = [];
  const rejectFrame = [];
  const adapter = createPdfiumRaster({
    viewer: { container, pagesCount: views.length, getPageView: index => views[index] },
    api: {
      workerExperiment: true,
      async open(_id, workers) { assert.equal(workers, 2); return 'token'; },
      render(_token, _id, bounds, slot) {
        calls.push({ slot, height: bounds.height });
        return new Promise((_resolve, reject) => rejectFrame.push(reject));
      },
      close: async () => {},
    },
    paperId: 'paper',
    onFailure: () => assert.fail('Unexpected worker failure'),
  });
  adapter.setEnabled(true, false, 2);
  container.dispatchEvent(new Event('scroll'));
  const jobs = views.map(view => view._drawCanvas({
    canvas: { width: 1000, height: 1200, dataset: {} }, viewport: { rotation: 0 },
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ slot: 0, height: 1200 }, { slot: 1, height: 1200 }]);
  const perPageFailure = new Error('PDFium 无法绘制此页');
  rejectFrame[1](perPageFailure);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls[2], { slot: 1, height: 1200 });
  rejectFrame[0](perPageFailure);
  rejectFrame[2](perPageFailure);
  await Promise.all(jobs);
  adapter.dispose();
});

test('directional prefetch respects the bitmap byte limit and serves a matching page without a new request', async (t) => {
  const previousImageData = globalThis.ImageData;
  globalThis.ImageData = class {};
  t.after(() => {
    if (previousImageData) globalThis.ImageData = previousImageData;
    else delete globalThis.ImageData;
  });
  const container = new EventTarget();
  const viewport = { width: 1000, height: 1400, rotation: 0 };
  const views = Array.from({ length: 9 }, (_, index) => ({
    id: index + 1, viewport, pdfPage: { pageNumber: index + 1, rotate: 0 },
    _drawCanvas(options) { return this.pdfPage.render(options).promise; },
  }));
  const visible = new Set([5]);
  const viewer = {
    container, pagesCount: views.length, getPageView: index => views[index],
    currentPageNumber: 5, _getVisiblePages: () => ({ ids: visible }),
  };
  const calls = [];
  const cancellations = [];
  const adapter = createPdfiumRaster({
    viewer, paperId: 'paper',
    api: {
      workerExperiment: true,
      open: async () => 'token',
      render: async (_token, _id, bounds) => {
        calls.push(bounds.page + 1);
        return { pixels: new ArrayBuffer(bounds.width * bounds.height * 4) };
      },
      cancel: async (_token, id) => { cancellations.push(id); },
      close: async () => {},
    },
    onFailure: () => assert.fail('Unexpected worker failure'),
  });
  t.after(() => adapter.dispose());
  const draw = async (view) => {
    view.canvas = { width: 2000, height: 2800, dataset: {}, getContext: () => ({ putImageData() {} }) };
    await view._drawCanvas({ canvas: view.canvas, viewport });
    return view.canvas;
  };
  adapter.setEnabled(true, false);
  adapter.setPrefetch(true);
  await draw(views[4]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [5, 6, 7]); // Three frames of 22.4 MB exceed 64 MiB.
  const next = await draw(views[5]);
  assert.equal(next.dataset.pdfRasterQuality, 'full');
  assert.equal(next.dataset.pdfRasterPrefetched, 'true');
  assert.equal(calls.filter(page => page === 6).length, 1);
  adapter.invalidatePrefetch();
  assert.equal(cancellations.length, 1);
  const cleared = await draw(views[6]);
  assert.equal(cleared.dataset.pdfRasterPrefetched, undefined);
  assert.equal(calls.filter(page => page === 7).length, 2);
  container.scrollTop = 100;
  container.dispatchEvent(new Event('scroll'));
  container.scrollTop = 50;
  container.dispatchEvent(new Event('scroll'));
  await draw(views[4]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(-3), [5, 4, 3]);
});
