import { normalizeReadingTurn } from '../reading-agent.mjs';

export function createAgentSession() {
  let state = { turns: null, pending: null, issue: '' };
  let job;
  let history;
  let closed = false;
  const listeners = new Set();
  const update = (patch) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    load(paper, services) {
      if (closed || history || state.turns !== null) return;
      history = Promise.resolve().then(() => services.agentHistory(paper)).then((turns) => {
        if (!closed) update({ turns: turns.filter((turn) => turn && typeof turn === 'object').map(normalizeReadingTurn), issue: '' });
      }, (error) => {
        if (!closed) update({ issue: error.message || '读取 Agent 对话失败。' });
      }).finally(() => { history = null; });
    },
    async ask({ paper, page, scope, question, quotes, model, readPages, services }) {
      if (closed || job || !state.turns) return;
      const id = crypto.randomUUID();
      const controller = new AbortController();
      const cancel = () => {
        controller.abort();
        void services.cancelJob(id).catch(() => {});
      };
      job = { cancel };
      update({ pending: { id, phase: 'indexing', question, text: '' }, issue: '' });
      const unsubscribe = services.onAgentProgress(({ request, phase, text }) => {
        if (id !== request || controller.signal.aborted) return;
        update({ pending: { ...state.pending, phase, text: text || state.pending.text } });
      });
      try {
        const source = await readPages(scope, page, controller.signal);
        controller.signal.throwIfAborted();
        const response = await services.readerRequest('/agent', { ...model, ...source, paper, request: id, page, scope, question, quotes });
        controller.signal.throwIfAborted();
        if (!response.ok || !response.turn) throw new Error(response.error || '阅读助手未返回可展示的回答。');
        update({ turns: [...state.turns, normalizeReadingTurn(response.turn)] });
      } catch (error) {
        if (!controller.signal.aborted) update({ issue: error.message || 'Agent 问答失败。' });
      } finally {
        unsubscribe();
        job = null;
        update({ pending: null });
      }
    },
    stop() {
      if (job && state.pending.phase !== 'stopping') {
        update({ pending: { ...state.pending, phase: 'stopping' } });
        job.cancel();
      }
    },
    close() {
      closed = true;
      this.stop();
    },
  };
}
