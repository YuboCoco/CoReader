const idleMs = 140;
const nextLayerDelay = 20;

// A PDFPageView can draw another bitmap while its previous text layer is pending.
export function createPdfTextLayerQueue({ viewer, AbortException, canDefer, shouldPrioritize }) {
  const tracked = new WeakSet();
  const waiting = new Map();
  const running = new Map();
  let lastMotion = -Infinity;
  let timer;
  let paused = false;
  let disposed = false;

  function remaining() {
    return canDefer() ? Math.max(0, idleMs - (performance.now() - lastMotion)) : 0;
  }

  function schedule() {
    if (disposed || paused || timer != null || !waiting.size || running.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (remaining()) { schedule(); return; }
      const visible = viewer._getVisiblePages().ids;
      const jobs = [...waiting.values()];
      const next = jobs.find((job) => job.page.id === viewer.currentPageNumber)
        ?? jobs.find((job) => visible.has(job.page.id)) ?? jobs[0];
      start(next);
    }, Math.max(nextLayerDelay, remaining()));
  }

  function cancel(job) {
    if (!job) return;
    waiting.delete(job.layer);
    job.reject(new AbortException('PDF text layer was replaced.'));
  }

  function start(job) {
    if (job.layer !== job.page.textLayer) {
      cancel(job);
      schedule();
      return;
    }
    waiting.delete(job.layer);
    running.set(job.layer, job);
    void Promise.resolve().then(() => {
      if (disposed || job.layer !== job.page.textLayer) throw new AbortException('PDF text layer was replaced.');
      return job.render.call(job.layer, job.options);
    }).then(job.resolve, job.reject).finally(() => {
      if (running.get(job.layer) === job) running.delete(job.layer);
      schedule();
    });
  }

  return {
    pause() {
      paused = true;
      clearTimeout(timer);
      timer = undefined;
    },
    resume() {
      paused = false;
      schedule();
    },
    noteMotion() {
      lastMotion = performance.now();
    },
    track(page) {
      const layer = page?.textLayer;
      if (!layer || tracked.has(layer)) return;
      tracked.add(layer);
      const { render, cancel: cancelLayer } = layer;
      layer.render = function (options) {
        const urgent = shouldPrioritize(page.id);
        const pending = waiting.get(layer);
        if (pending) {
          pending.options = options;
          if (urgent || !canDefer()) start(pending);
          return pending.promise;
        }
        const active = running.get(layer);
        if (active?.options.viewport === options.viewport) return active.promise;
        if (disposed || !canDefer() || urgent
          || (!paused && (layer.div.isConnected || (!remaining() && !waiting.size && !running.size)))) {
          return render.call(this, options);
        }
        const job = { page, layer, render, options };
        job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
        waiting.set(layer, job);
        schedule();
        return job.promise;
      };
      layer.cancel = function (...args) {
        cancel(waiting.get(layer));
        return cancelLayer.apply(this, args);
      };
    },
    prioritize(pageNumber) {
      const layer = viewer.getPageView(pageNumber - 1)?.textLayer;
      const pending = waiting.get(layer);
      if (pending) start(pending);
      return (pending ?? running.get(layer))?.promise;
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      for (const job of waiting.values()) cancel(job);
    },
  };
}
