const KEEP_LAYERS = {
  keepAnnotationLayer: true,
  keepAnnotationEditorLayer: true,
  keepXfaLayer: true,
  keepTextLayer: true,
  keepCanvasWrapper: true,
};
const PREVIEW_MAX_EDGE = 896;
const SCROLL_SETTLE_MS = 120;
const PREFETCH_PAGE_LIMIT = 3;
const PREFETCH_BYTE_LIMIT = 64 * 1024 * 1024;

function previewBounds(bounds) {
  const scale = PREVIEW_MAX_EDGE / Math.max(bounds.width, bounds.height);
  if (scale >= 1) return bounds;
  const width = Math.max(1, Math.round(bounds.width * scale));
  const height = Math.max(1, Math.round(bounds.height * scale));
  return { ...bounds, width, height, fullWidth: width, fullHeight: height };
}

function paintBitmap(canvas, bitmap, bounds, preview) {
  const context = canvas.getContext('2d', { alpha: false });
  const image = new ImageData(new Uint8ClampedArray(bitmap), bounds.width, bounds.height);
  if (preview) {
    const buffer = canvas.ownerDocument.createElement('canvas');
    buffer.width = bounds.width;
    buffer.height = bounds.height;
    buffer.getContext('2d', { alpha: false }).putImageData(image, 0, 0);
    context.drawImage(buffer, 0, 0, canvas.width, canvas.height);
    buffer.width = buffer.height = 0;
  } else {
    context.putImageData(image, 0, 0);
  }
  canvas.dataset.pdfRaster = 'pdfium';
  canvas.dataset.pdfRasterQuality = preview ? 'preview' : 'full';
}

function nativeBounds(page, { canvas, viewport, transform, pageColors, isEditing, recordOperations, recordImages }) {
  if (!canvas || !viewport || pageColors || isEditing || recordOperations || recordImages
    || (transform && (transform[1] || transform[2] || transform[4] || transform[5]))) return null;
  const { width, height } = canvas;
  if (!width || !height || width > 8192 || height > 8192 || width * height > 4096 ** 2) return null;
  const rotation = ((viewport.rotation - page.rotate) % 360 + 360) % 360;
  if (rotation % 90) return null;
  return { page: page.pageNumber - 1, fullWidth: width, fullHeight: height, rotation: rotation / 90,
    x: 0, y: 0, width, height };
}

export function createPdfiumRaster({ api, viewer, paperId, RenderingCancelledException, onFailure }) {
  const advancedSettings = api.advancedSettings ?? api.workerExperiment;
  let session;
  let installed = false;
  let disposed = false;
  let requested = false;
  let requestId = 0;
  const activeSlots = new Set();
  let scheduled = false;
  let visible = new Set();
  let scrollTimer = null;
  const pending = new Set();
  const previews = new WeakMap();
  const prefetched = new Map();
  const rejectedPrefetch = new Set();
  let prefetch = false;
  let cacheBytes = 0;
  let generation = 0;
  let prefetchJob;
  let geometry;
  let scrollTop = viewer.container?.scrollTop ?? 0;
  let direction = 1;

  function removeCached(page) {
    const entry = prefetched.get(page);
    if (entry) {
      cacheBytes -= entry.pixels.byteLength;
      prefetched.delete(page);
    }
    return entry;
  }

  function clearPrefetch() {
    generation++;
    prefetched.clear();
    cacheBytes = 0;
    rejectedPrefetch.clear();
    if (prefetchJob?.token && !prefetchJob.cancelled) {
      prefetchJob.cancelled = true;
      void api.cancel(prefetchJob.token, prefetchJob.id).catch(() => {});
    }
  }

  function invalidatePrefetch() {
    geometry = undefined;
    clearPrefetch();
  }

  function aheadPages() {
    if (!prefetch || !geometry || !visible.size) return [];
    const edge = direction > 0 ? Math.max(...visible) : Math.min(...visible);
    return Array.from({ length: PREFETCH_PAGE_LIMIT }, (_, i) => edge + direction * (i + 1))
      .filter(id => id >= 1 && id <= viewer.pagesCount);
  }

  function takePrefetched(bounds) {
    const entry = removeCached(bounds.page + 1);
    if (entry && entry.bounds.width === bounds.width && entry.bounds.height === bounds.height
      && entry.bounds.rotation === bounds.rotation) return entry.pixels;
  }

  function close(target) {
    if (!target) return;
    if (session === target) {
      session = undefined;
      invalidatePrefetch();
    }
    target.token?.then(token => api.close(token)).catch(() => {});
  }

  function onScroll() {
    if (prefetch) {
      const top = viewer.container.scrollTop;
      if (top !== scrollTop) {
        const next = Math.sign(top - scrollTop);
        scrollTop = top;
        if (next !== direction) {
          direction = next;
          clearPrefetch();
        }
      }
    }
    if (!session || api.workerExperiment || prefetch || session.workers === 2) return;
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      updateViewport();
    }, SCROLL_SETTLE_MS);
  }

  function nextRefinement() {
    if (scrollTimer !== null || !session) return;
    for (const id of visible) {
      const view = viewer.getPageView(id - 1);
      const preview = view?.canvas && previews.get(view.canvas);
      if (preview?.target === session && preview.viewport === view.viewport) return preview;
    }
  }

  function availableSlot() {
    const count = session?.workers ?? 1;
    return [0, 1].find(index => index < count && !activeSlots.has(index));
  }

  function nextPrefetch() {
    if (!prefetch || !session?.token || !geometry || prefetchJob || prefetched.size >= PREFETCH_PAGE_LIMIT
      || cacheBytes + geometry.bounds.width * geometry.bounds.height * 4 > PREFETCH_BYTE_LIMIT) return;
    for (const id of visible) {
      const view = viewer.getPageView(id - 1);
      if (!view?.canvas?.dataset.pdfRaster && view?.renderingState !== 3) return;
    }
    for (const id of aheadPages()) {
      if (prefetched.has(id) || rejectedPrefetch.has(id)) continue;
      const view = viewer.getPageView(id - 1);
      const candidate = view?.viewport;
      if (!candidate || view.canvas?.dataset.pdfRaster || candidate.width !== geometry.viewport.width
        || candidate.height !== geometry.viewport.height || candidate.rotation !== geometry.viewport.rotation) continue;
      const bounds = { ...geometry.bounds, page: id - 1 };
      if (view.pdfPage) bounds.rotation = ((candidate.rotation - view.pdfPage.rotate) % 360 + 360) % 360 / 90;
      return { run: slot => prefetchPage(session, id, bounds, slot) };
    }
  }

  async function prefetchPage(target, page, bounds, slot) {
    const job = { id: ++requestId, token: null, cancelled: false };
    prefetchJob = job;
    const epoch = generation;
    try {
      const token = await target.token;
      if (session !== target || epoch !== generation) return;
      job.token = token;
      const pixels = await fetchBitmap(token, job.id, bounds, slot);
      if (session === target && epoch === generation && (visible.has(page) || aheadPages().includes(page))) {
        prefetched.set(page, { bounds, pixels });
        cacheBytes += pixels.byteLength;
      }
    } catch (error) {
      if (session === target && epoch === generation) {
        rejectedPrefetch.add(page);
        handleFailure(target, error);
      }
    } finally {
      if (prefetchJob === job) prefetchJob = undefined;
    }
  }

  function schedule() {
    if (scheduled || disposed || availableSlot() === undefined
      || (!pending.size && !nextRefinement() && !nextPrefetch())) return;
    scheduled = true;
    queueMicrotask(async () => {
      scheduled = false;
      const slot = availableSlot();
      if (slot === undefined || disposed) return;
      const jobs = [...pending];
      const job = jobs.find(({ view }) => visible.has(view.id)
        && viewer.renderingQueue?.isHighestPriority(view))
        ?? jobs.find(({ view }) => visible.has(view.id)) ?? nextRefinement() ?? nextPrefetch() ?? jobs.at(-1);
      if (!job) return;
      pending.delete(job);
      activeSlots.add(slot);
      schedule();
      try {
        await job.run(slot);
      } finally {
        activeSlots.delete(slot);
        schedule();
      }
    });
  }

  function updateViewport() {
    if (disposed || !requested) return;
    const ids = viewer._getVisiblePages?.().ids;
    if (ids) visible = ids;
    if (prefetch && prefetched.size) {
      const ahead = aheadPages();
      for (const page of prefetched.keys()) {
        if (!visible.has(page) && !ahead.includes(page)) removeCached(page);
      }
    }
    for (const job of pending) {
      if (ids?.size && !ids.has(job.view.id)) job.view.reset(KEEP_LAYERS);
    }
    if (!session) restoreVisiblePreviews();
    schedule();
  }

  function restoreVisiblePreviews() {
    let redraw = false;
    for (const id of visible) {
      const view = viewer.getPageView(id - 1);
      if (view?.canvas && previews.delete(view.canvas)) {
        view.reset(KEEP_LAYERS);
        redraw = true;
      }
    }
    if (redraw) queueMicrotask(() => { if (!disposed) viewer.update(); });
  }

  async function fetchBitmap(token, id, bounds, slot) {
    const { pixels } = await api.render(token, id, bounds, slot);
    if (pixels.byteLength !== bounds.width * bounds.height * 4) throw new Error('Invalid PDFium bitmap');
    return pixels;
  }

  function handleFailure(target, error) {
    const reason = error?.message ?? String(error);
    if (session === target && !/^(?:PDFium 队列已满|PDFium 请求已取消|PDFium 页面尺寸无效|PDFium 无法绘制此页|PDFium queue full)$/.test(reason)) {
      close(target);
      restoreVisiblePreviews();
      onFailure();
    }
  }

  function rememberPreview(target, view, canvas, bounds, token) {
    const viewport = view.viewport;
    const current = () => session === target && view.canvas === canvas && view.viewport === viewport;
    previews.set(canvas, {
      target, viewport,
      async run(slot) {
        previews.delete(canvas);
        if (!current()) return;
        try {
          const pixels = await fetchBitmap(token, ++requestId, bounds, slot);
          if (current()) paintBitmap(canvas, pixels, bounds, false);
        } catch (error) {
          if (!current()) return;
          handleFailure(target, error);
          view.reset(KEEP_LAYERS);
          viewer.update();
        }
      },
    });
  }

  function render(target, view, page, options, bounds) {
    const { canvas } = options;
    let defaultTask;
    let cancelled = false;
    let rejectCancellation;
    let resolveRendering;
    let rejectRendering;
    const id = ++requestId;
    let renderingToken;
    const task = {
      get separateAnnots() { return defaultTask?.separateAnnots; },
      get recordedBBoxes() { return defaultTask?.recordedBBoxes; },
      cancel(delay) {
        if (cancelled) return;
        cancelled = true;
        pending.delete(job);
        if (defaultTask) {
          defaultTask.cancel(delay);
        } else {
          if (renderingToken) void api.cancel(renderingToken, id).catch(() => {});
          const error = new RenderingCancelledException('PDFium rendering cancelled', delay);
          task.onError?.(error);
          rejectCancellation(error);
        }
      },
    };
    const cancellation = new Promise((_resolve, reject) => { rejectCancellation = reject; });
    const rendering = new Promise((resolve, reject) => {
      resolveRendering = resolve;
      rejectRendering = reject;
    });
    const nativeAttempt = async (slot) => {
      try {
        if (session !== target) return false;
        target.token ??= api.open(paperId, target.workers);
        const token = await target.token;
        if (cancelled) return true;
        if (session !== target) return false;
        renderingToken = token;
        const raster = scrollTimer === null ? bounds : previewBounds(bounds);
        const cached = prefetch && takePrefetched(raster);
        const pixels = cached || await fetchBitmap(token, id, raster, slot);
        if (cancelled) return true;
        if (session !== target) return false;
        const preview = raster !== bounds;
        paintBitmap(canvas, pixels, raster, preview);
        if (cached) canvas.dataset.pdfRasterPrefetched = 'true';
        if (preview) rememberPreview(target, view, canvas, bounds, token);
        return true;
      } catch (error) {
        if (cancelled) return true;
        handleFailure(target, error);
        return false;
      }
    };
    const usePdfJs = async () => {
      if (!cancelled) {
        defaultTask = page.render(options);
        defaultTask.onContinue = task.onContinue;
        defaultTask.onFrame = task.onFrame;
        defaultTask.onError = task.onError;
        await defaultTask.promise;
        if (!cancelled) canvas.dataset.pdfRaster = 'pdfjs-fallback';
      }
    };
    const job = {
      view, cancel: task.cancel,
      async run(slot) {
        if (await nativeAttempt(slot)) {
          resolveRendering();
        } else {
          usePdfJs().then(resolveRendering, rejectRendering);
        }
      },
    };
    pending.add(job);
    task.promise = Promise.race([cancellation, rendering]);
    if (advancedSettings && (visible.has(view.id) || viewer.currentPageNumber === view.id)) {
      geometry = { bounds, viewport: view.viewport ?? options.viewport };
    }
    const cached = prefetch && takePrefetched(bounds);
    if (cached) {
      pending.delete(job);
      queueMicrotask(() => {
        if (!cancelled && session === target) {
          try {
            paintBitmap(canvas, cached, bounds, false);
            canvas.dataset.pdfRasterPrefetched = 'true';
            resolveRendering();
          } catch (error) {
            rejectRendering(error);
          }
        } else if (!cancelled) {
          usePdfJs().then(resolveRendering, rejectRendering);
        }
        schedule();
      });
    } else {
      schedule();
    }
    return task;
  }

  function views() {
    return Array.from({ length: viewer.pagesCount }, (_, index) => viewer.getPageView(index));
  }

  function install() {
    for (const view of views()) {
      const drawCanvas = view._drawCanvas;
      view._drawCanvas = function (options, ...callbacks) {
        const target = session;
        const page = this.pdfPage;
        const bounds = target && page && nativeBounds(page, options);
        if (!bounds) return drawCanvas.call(this, options, ...callbacks);
        // PDFPageView starts its raster task synchronously before awaiting it.
        // Keep this adapter local to that call so operator lists, detail canvases,
        // annotations and every other caller still see the original PDFPageProxy.
        const rasterPage = Object.create(page, { render: { value: () => render(target, this, page, options, bounds) } });
        this.pdfPage = rasterPage;
        try {
          return drawCanvas.call(this, options, ...callbacks);
        } finally {
          this.pdfPage = page;
        }
      };
    }
    viewer.container?.addEventListener('scroll', onScroll, { passive: true });
    installed = true;
  }

  return {
    updateViewport,
    invalidatePrefetch,
    setPrefetch(enabled) {
      const next = Boolean(advancedSettings && enabled);
      if (prefetch === next) return;
      prefetch = next;
      scrollTop = viewer.container?.scrollTop ?? 0;
      if (!prefetch) clearPrefetch();
      else {
        clearTimeout(scrollTimer);
        scrollTimer = null;
        updateViewport();
      }
    },
    setEnabled(enabled, refresh = true, workerCount = 1) {
      const workers = advancedSettings && workerCount === 2 ? 2 : 1;
      if (disposed || (enabled === requested && (!enabled || workers === session?.workers))) return;
      requested = enabled;
      close(session);
      clearTimeout(scrollTimer);
      scrollTimer = null;
      if (enabled) {
        if (!installed) install();
        session = { workers };
      }
      if (!refresh) return;
      for (const view of views()) {
        if (view.canvas) view.reset(KEEP_LAYERS);
      }
      viewer.update();
    },
    dispose() {
      disposed = true;
      clearTimeout(scrollTimer);
      viewer.container?.removeEventListener('scroll', onScroll);
      for (const job of pending) job.cancel();
      close(session);
    },
  };
}
