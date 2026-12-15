import { useSyncExternalStore } from 'react';

const stores = new WeakMap();
const empty = { data: null, problem: '', progress: null, refresh: async () => {} };
const inactive = { subscribe: () => () => {}, snapshot: () => empty, list: () => null };

function createStore(service) {
  let state = { ...empty, refresh };
  const listeners = new Set();
  let stop;
  let revision = 0;
  function publish(patch) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  async function refresh() {
    const request = ++revision;
    try {
      const data = await service.list();
      if (request !== revision) return;
      if (state.problem || JSON.stringify(state.data) !== JSON.stringify(data)) {
        publish({ data, problem: '', progress: data.active ? state.progress : null });
      }
    } catch (error) {
      if (request === revision) publish({ problem: error?.message || String(error) });
    }
  }
  function subscribe(listener) {
    listeners.add(listener);
    if (listeners.size === 1) {
      stop = service.subscribe?.((event) => {
        publish({ progress: event.done ? null : event });
        if (event.done) void refresh();
      });
      void refresh();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) stop?.();
    };
  }
  return { subscribe, snapshot: () => state, list: () => state.data };
}

export function useOfflineModels(service, trackProgress = true) {
  if (service && !stores.has(service)) stores.set(service, createStore(service));
  const store = stores.get(service) ?? inactive;
  const snapshot = useSyncExternalStore(store.subscribe, trackProgress ? store.snapshot : store.list);
  return trackProgress ? snapshot : { data: snapshot, refresh: store.snapshot().refresh };
}
