import { useEffect, useSyncExternalStore } from 'react';
import { effectiveEffortEntry, modelEffortStatus, modelEffortsStore } from './model-efforts.mjs';

// Shared subscription for a single workbuddy model entry. Only entries whose
// capabilities are missing trigger a query; failures stay visible with retry.
export function useModelEfforts(api, provider, entry, { active = true, menuOpen = false } = {}) {
  const store = modelEffortsStore(api);
  const version = useSyncExternalStore(store.subscribe, store.getVersion);
  const model = entry?.id || '';
  const isWorkbuddy = provider === 'workbuddy' && Boolean(model);
  const state = isWorkbuddy ? store.stateOf(provider, model) : null;
  const currentEntry = store.entryOf(provider, model, entry);
  const hasCapabilities = Array.isArray(currentEntry?.efforts);
  const needs = isWorkbuddy && active && !hasCapabilities;
  useEffect(() => {
    if (!needs) return;
    store.ensure(provider, model, entry);
  }, [needs, provider, model, store, version]);
  useEffect(() => {
    if (!isWorkbuddy || !active || !menuOpen) return;
    const current = store.stateOf(provider, model);
    if (current?.status === 'failed') store.retry(provider, model, entry);
    else if (needs) store.ensure(provider, model, entry);
  }, [menuOpen, isWorkbuddy, active, provider, model, store]);
  // The shared connections snapshot can arrive one render later than this
  // response; expose the fresh capabilities immediately instead of a stale entry.
  const effectiveEntry = isWorkbuddy ? effectiveEffortEntry(currentEntry, state) : entry;
  const status = isWorkbuddy ? modelEffortStatus(effectiveEntry, state) : 'idle';
  return {
    status,
    loading: status === 'loading',
    failed: status === 'failed',
    error: state?.status === 'failed' ? state.error : '',
    toggleOnly: Boolean(state?.toggleOnly ?? effectiveEntry?.toggleOnly),
    retry: () => { void store.retry(provider, model, entry); },
    state,
    entry: effectiveEntry,
  };
}
