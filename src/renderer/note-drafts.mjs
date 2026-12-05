import { validateNoteContent } from '../note-content.mjs';

const storageKey = 'elr.note-recovery';
const pending = new Map();
const committed = new Map();
const events = new EventTarget();
let recovered = {};
try {
  recovered = JSON.parse(localStorage.getItem(storageKey) || '{}') || {};
} catch {}

function storeRecovery() {
  const data = { ...recovered };
  for (const [id, draft] of pending) data[id] = { value: draft.value, sent: draft.sent };
  try { localStorage.setItem(storageKey, JSON.stringify(data)); } catch {}
}

window.addEventListener('beforeunload', storeRecovery);
const changed = () => events.dispatchEvent(new Event('change'));
export function subscribeNotes(listener) {
  events.addEventListener('change', listener);
  return () => events.removeEventListener('change', listener);
}

export const noteDraft = (id) => pending.get(id);
export const noteSaveCount = () => saveCount;
let saveCount = 0;

export function restoreNote(record) {
  const latest = committed.get(record.id);
  if (latest?.revision > record.revision) record = latest;
  committed.set(record.id, record);
  const recovery = recovered[record.id];
  const matches = (value) => {
    if (!value || value.title?.trim() !== record.title || value.page !== record.page) return false;
    try { return JSON.stringify(validateNoteContent(value.body).body) === JSON.stringify(validateNoteContent(record.body).body); }
    catch { return false; }
  };
  const value = recovery?.value;
  if (value && !pending.has(record.id)) {
    delete recovered[record.id];
    if (!matches(value)) {
      const landed = recovery.sent?.revision + 1 === record.revision && matches(recovery.sent);
      pending.set(record.id, {
        value: landed ? { ...value, revision: record.revision } : value,
        error: '已恢复未保存的草稿，请点击重试。',
      });
    }
    storeRecovery();
  }
  return pending.get(record.id)?.value ?? record;
}

export function stageNote(notes, record, patch) {
  record = committed.get(record.id) ?? record;
  const draft = pending.get(record.id) ?? { value: {
    revision: record.revision, title: record.title, page: record.page, body: record.body,
  } };
  const statusChanged = !pending.has(record.id) || Boolean(draft.error);
  draft.value = { ...draft.value, ...patch };
  draft.error = '';
  pending.set(record.id, draft);
  clearTimeout(draft.timer);
  draft.timer = setTimeout(() => void flushNote(notes, record.id).catch(() => {}), 600);
  if (statusChanged) changed();
}

export async function flushNote(notes, id) {
  const draft = pending.get(id);
  if (!draft) return;
  clearTimeout(draft.timer);
  if (!draft.saving) {
    draft.error = '';
    draft.saving = (async () => {
      try {
        while (pending.get(id) === draft) {
          const sent = draft.value;
          draft.sent = sent;
          const saved = await notes.save(id, sent);
          committed.set(id, saved);
          saveCount++;
          if (sent === draft.value) {
            pending.delete(id);
            return saved;
          }
          draft.value = { ...draft.value, revision: saved.revision };
        }
      } catch (error) {
        draft.error = error.message;
        throw error;
      } finally {
        draft.saving = null;
        draft.sent = null;
        storeRecovery();
        changed();
      }
    })();
    changed();
  }
  return draft.saving;
}

export async function removeNote(notes, id) {
  await notes.remove(id);
  clearTimeout(pending.get(id)?.timer);
  pending.delete(id);
  committed.delete(id);
  delete recovered[id];
  storeRecovery();
  changed();
}
