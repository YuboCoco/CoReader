import { resolveEffort } from '../model-capabilities.mjs';
import { settingsData } from './settings-data.mjs';

const clients = new WeakMap();
const WORKBUDDY = 'workbuddy';
const invalidated = { status: 'invalidated', error: 'CodeBuddy 连接已失效，请重试。' };
const capabilityFields = ['efforts', 'defaultEffort', 'unrecognizedEfforts', 'toggleOnly'];

function withoutCapabilities(entry) {
  if (!entry) return entry;
  const clean = { ...entry };
  for (const field of capabilityFields) delete clean[field];
  return clean;
}

function canonical(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

const inactive = {
  subscribe: () => () => {},
  getVersion: () => 0,
  stateOf: () => null,
  entryOf: (_provider, _model, entry) => entry,
  getGeneration: () => 0,
  hostGeneration: () => undefined,
  key: (provider, model) => provider + ':' + model,
  ensure: () => Promise.resolve(null),
  retry: () => Promise.resolve(null),
};

function createStore(api) {
  const data = settingsData(api);
  const states = new Map();
  const listeners = new Set();
  let version = 0;
  let generation = 0;
  let tokenSeq = 0;
  let pendingChanges = 0;
  let observedConnection = null;
  let hostGeneration;
  let minimumGeneration;
  let expiryTimer;

  const changed = () => {
    version += 1;
    for (const listener of [...listeners]) {
      try { listener(); } catch {}
    }
  };
  const keyOf = (provider, model) => provider + ':' + model;
  const connection = () => data.connections.peek()?.find((item) => item.provider === WORKBUDDY);

  function invalidate() {
    generation += 1;
    for (const state of states.values()) state.invalidate?.(invalidated);
    states.clear();
  }

  function observeConnection() {
    const current = connection();
    if (current === observedConnection) return;
    const previous = observedConnection;
    observedConnection = current;
    if (current?.generation != null) {
      if (hostGeneration != null && current.generation > hostGeneration) invalidate();
      hostGeneration = Math.max(hostGeneration ?? 0, current.generation);
    } else if (!pendingChanges && previous && canonical(previous) !== canonical(current)) {
      invalidate();
    }
    clearTimeout(expiryTimer);
    if (current?.expiresAt > Date.now()) {
      expiryTimer = setTimeout(changed, current.expiresAt - Date.now());
      expiryTimer.unref?.();
    }
    const comparable = (item) => item && { ...item, expiresAt: undefined };
    if (canonical(comparable(previous)) !== canonical(comparable(current))) changed();
  }

  data.connections.subscribe(observeConnection);
  observeConnection();

  function beginConnectionChange() {
    pendingChanges += 1;
    if (hostGeneration != null) minimumGeneration = hostGeneration + 1;
    invalidate();
    const connections = data.connections.peek();
    if (connections) data.connections.write(connections.map((item) => item.provider !== WORKBUDDY ? item
      : { ...item, expiresAt: 0, models: item.models?.map(withoutCapabilities) }));
    changed();
    return () => {
      pendingChanges -= 1;
      changed();
    };
  }

  function entryOf(provider, model, entry) {
    if (provider !== WORKBUDDY) return entry;
    const current = connection();
    const fresh = current?.models?.find((item) => item.id === model || (model === 'default' && item.isDefault));
    if (pendingChanges || !current?.connected || current.problem || current.generation < Math.max(hostGeneration ?? 0, minimumGeneration ?? 0)
      || (current.expiresAt != null && current.expiresAt <= Date.now())) return withoutCapabilities(fresh || entry);
    return fresh ? { ...withoutCapabilities(entry), ...fresh } : withoutCapabilities(entry);
  }

  function patchConnections(id, actualModel, result) {
    const connections = data.connections.peek();
    if (!Array.isArray(connections)) return;
    let changedConnections = false;
    const next = connections.map((connection) => {
      if (!connection || connection.provider !== WORKBUDDY || !Array.isArray(connection.models)) return connection;
      let changedModels = false;
      const models = connection.models.map((entry) => {
        if (!entry || (entry.id !== id && entry.id !== actualModel)) return entry;
        const patched = { ...entry, efforts: [...result.efforts] };
        if (result.defaultEffort) patched.defaultEffort = result.defaultEffort;
        else delete patched.defaultEffort;
        if (result.status === 'unrecognized') patched.unrecognizedEfforts = true;
        else delete patched.unrecognizedEfforts;
        if (result.toggleOnly) patched.toggleOnly = true;
        else delete patched.toggleOnly;
        if (canonical(patched) === canonical(entry)) return entry;
        changedModels = true;
        return patched;
      });
      if (!changedModels) return connection;
      changedConnections = true;
      return { ...connection, models };
    });
    if (!changedConnections) return;
    observedConnection = next.find((item) => item.provider === WORKBUDDY);
    data.connections.write(next);
  }

  function stateOf(provider, model, entry) {
    if (provider !== WORKBUDDY) return null;
    const id = entryOf(provider, model, entry)?.id || model;
    const state = states.get(keyOf(provider, id));
    return state?.expiresAt <= Date.now() ? null : state || null;
  }

  function ensure(provider, model, entry, { force = false } = {}) {
    if (provider !== WORKBUDDY) return Promise.resolve(null);
    if (typeof api?.modelEfforts !== 'function') return Promise.resolve(null);
    if (pendingChanges) return Promise.resolve(invalidated);
    const fresh = entryOf(provider, model, entry);
    const id = fresh?.id || model;
    if (!id) return Promise.resolve(null);
    const key = keyOf(provider, id);
    const existing = stateOf(provider, id);
    if (existing?.status === 'loading') return existing.promise;
    if (!force) {
      if (existing?.status === 'failed') return Promise.resolve(null);
      if (existing && existing.generation === generation) return Promise.resolve(existing);
      if (Array.isArray(fresh?.efforts)) return Promise.resolve(null);
    }
    const token = ++tokenSeq;
    const requestGeneration = generation;
    const loading = {
      status: 'loading', provider: WORKBUDDY, model: id,
      efforts: [], defaultEffort: '', toggleOnly: false, error: '',
      token, generation: requestGeneration, promise: null,
    };
    states.set(key, loading);
    changed();
    const obsolete = new Promise((resolve) => { loading.invalidate = resolve; });
    const query = Promise.resolve().then(() => {
      if (requestGeneration === generation) return api.modelEfforts(WORKBUDDY, id);
    }).then((result) => {
      if (requestGeneration !== generation || states.get(key)?.token !== token) return invalidated;
      if (!result || result.status === 'failed' || result.provider !== WORKBUDDY
        || !result.model || (id !== 'default' && result.model !== id)
        || !['ok', 'none', 'unrecognized'].includes(result.status)) {
        throw new Error(result?.error || '无法确认目标模型的推理档位。');
      }
      if (result.generation < Math.max(hostGeneration ?? 0, minimumGeneration ?? 0) || result.expiresAt <= Date.now()) {
        states.delete(key);
        return invalidated;
      }
      if (result.generation != null && (hostGeneration == null || result.generation > hostGeneration)) {
        hostGeneration = result.generation;
        // The backend replaced an expired directory. Older snapshots cannot provide capabilities.
        for (const [otherKey, state] of states) {
          if (otherKey === key) continue;
          state.invalidate?.(invalidated);
          states.delete(otherKey);
        }
      }
      const status = result.status;
      const efforts = Array.isArray(result.efforts)
        ? result.efforts.filter((item) => typeof item === 'string' && item) : [];
      const defaultEffort = typeof result.defaultEffort === 'string' && efforts.includes(result.defaultEffort)
        ? result.defaultEffort : '';
      const actual = typeof result.model === 'string' && result.model ? result.model : id;
      const nextState = {
        status: status === 'unrecognized' ? 'unrecognized' : efforts.length ? 'ok' : (status === 'ok' ? 'none' : status),
        provider: WORKBUDDY, model: actual, efforts, defaultEffort,
        toggleOnly: Boolean(result.toggleOnly), error: '', token, generation: requestGeneration,
        expiresAt: result.expiresAt ?? Date.now() + 300000, hostGeneration: result.generation,
      };
      if (nextState.status === 'unrecognized') nextState.efforts = [];
      states.set(key, nextState);
      if (connection()?.generation === result.generation) patchConnections(id, actual, nextState);
      changed();
      return nextState;
    }).catch((error) => {
      const current = states.get(key);
      if (!current || current.token !== token || requestGeneration !== generation) return invalidated;
      const failed = { status: 'failed', provider: WORKBUDDY, model: id, efforts: [], defaultEffort: '',
        toggleOnly: false, error: String(error?.message || error || '无法读取推理档位。'), token, generation: requestGeneration };
      states.set(key, failed);
      changed();
      return failed;
    });
    loading.promise = Promise.race([query, obsolete]);
    return loading.promise;
  }

  return {
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getVersion: () => version,
    stateOf,
    entryOf,
    beginConnectionChange,
    getGeneration: () => generation,
    hostGeneration: () => hostGeneration,
    key: keyOf,
    ensure,
    retry(provider, model, entry) { return ensure(provider, model, entry, { force: true }); },
  };
}

export function modelEffortsStore(api) {
  if (!api || typeof api !== 'object') return inactive;
  if (!clients.has(api)) clients.set(api, createStore(api));
  return clients.get(api);
}

export function effectiveEffortEntry(entry, state) {
  if (!entry) return entry;
  if (state?.status === 'loading' || state?.status === 'failed') return withoutCapabilities(entry);
  if (!state || !['ok', 'none', 'unrecognized'].includes(state.status)) return entry;
  const next = { ...entry, efforts: [...state.efforts] };
  if (state.defaultEffort) next.defaultEffort = state.defaultEffort;
  else delete next.defaultEffort;
  if (state.status === 'unrecognized') next.unrecognizedEfforts = true;
  else delete next.unrecognizedEfforts;
  if (state.toggleOnly) next.toggleOnly = true;
  else delete next.toggleOnly;
  return next;
}

export function modelEffortStatus(entry, state) {
  if (state?.status === 'failed') return 'failed';
  if (state?.status === 'loading') return 'loading';
  if (entry?.unrecognizedEfforts || state?.status === 'unrecognized') return 'unrecognized';
  if (Array.isArray(entry?.efforts)) return entry.efforts.length ? 'ok' : 'none';
  if (state?.status === 'ok' || state?.status === 'none') return state.status;
  return 'loading';
}

export function invalidSavedEffort(provider, value, result, status) {
  return provider === WORKBUDDY && Boolean(value && value !== 'default')
    && !['loading', 'failed'].includes(status) && !result.ids.includes(value);
}

export async function prepareModelRequest(api, route, entry, isCurrent = () => true) {
  if (!route?.provider || route.provider === 'local') return route;
  const raw = route.reasoningEffort ?? '';
  if (route.provider !== WORKBUDDY) {
    const effort = resolveEffort(route.provider, route.model, entry, raw);
    return { ...route, reasoningEffort: effort.send ? effort.id : '' };
  }
  if (!raw || raw === 'default') return { ...route, reasoningEffort: '' };
  const store = modelEffortsStore(api);
  const generation = store.getGeneration();
  const result = await store.ensure(route.provider, route.model, entry);
  if (!isCurrent() || generation !== store.getGeneration() || result?.status === 'invalidated') {
    throw new DOMException(invalidated.error, 'AbortError');
  }
  const state = result || store.stateOf(route.provider, route.model, entry);
  if (state?.status === 'failed') throw new Error(state.error);
  const hostGeneration = store.hostGeneration();
  if (state?.hostGeneration != null && state.hostGeneration !== hostGeneration) {
    throw new DOMException(invalidated.error, 'AbortError');
  }
  const fresh = effectiveEffortEntry(store.entryOf(route.provider, route.model, entry) || { id: route.model }, state);
  const effort = resolveEffort(route.provider, route.model, fresh, raw);
  if (!effort.send) throw new Error('所选模型不支持已保存的推理强度，请重选或清除该档位。');
  return { ...route, model: state?.model || fresh?.id || route.model, reasoningEffort: effort.id,
    ...(hostGeneration == null ? {} : { effortGeneration: hostGeneration }) };
}

export function modelEffortSubmission(api) {
  let pending;
  return {
    cancel() { pending = undefined; },
    async run(route, entry, send, routeIsCurrent = () => true) {
      if (pending) return;
      const operation = {};
      pending = operation;
      const store = modelEffortsStore(api);
      const generation = store.getGeneration();
      const isCurrent = () => pending === operation && routeIsCurrent()
        && (route.provider !== WORKBUDDY || generation === store.getGeneration());
      try {
        const prepared = await prepareModelRequest(api, route, entry, isCurrent);
        if (isCurrent()) return await send(prepared, isCurrent);
      } finally {
        if (pending === operation) pending = undefined;
      }
    },
  };
}
