import { createAgentCompose } from './agent-compose.mjs';
import { normalizeAgentActivity, normalizeReadingTurn } from '../reading-agent.mjs';

export function createAgentSession() {
  let state = { turns: null, pending: null, issue: '', activityChoices: {} };
  let job;
  let history;
  let closed = false;
  let cancellation;
  const listeners = new Set();
  const compose = createAgentCompose();
  const update = (patch) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => state,
    compose,
    toggleActivity(id, open) { update({ activityChoices: { ...state.activityChoices, [id]: open } }); },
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
    async ask({ paper, page, scope, question, quotes, model, readPages, services, isCurrent = () => true }) {
      if (closed || job || !state.turns) return;
      const id = crypto.randomUUID();
      const controller = new AbortController();
      const ticket = { cancel: () => controller.abort(), services };
      job = ticket;
      update({ pending: { id, phase: 'indexing', question, text: '',
        startedAt: performance.now(), effort: model?.reasoningEffort }, issue: '' });
      const unsubscribe = services.onAgentProgress(({ request, phase, text, activity }) => {
        if (id !== request || job !== ticket || controller.signal.aborted || !state.pending) return;
        if (!['retrieving', 'waiting', 'answering', 'planning', 'reading', 'indexing'].includes(phase)) return;
        const snapshot = normalizeAgentActivity(activity);
        if ((activity && !snapshot) || (state.pending.activity && (!snapshot || snapshot.seq <= state.pending.activity.seq))) return;
        const preview = phase === 'answering' && typeof text === 'string'
          && (snapshot || text !== '正在结合原文生成回答…') ? text : '';
        update({ pending: { ...state.pending, phase, activity: snapshot,
          text: preview || state.pending.text, syncedAt: performance.now() } });
      });
      try {
        await cancellation;
        controller.signal.throwIfAborted();
        const source = await readPages(scope, page, controller.signal);
        controller.signal.throwIfAborted();
        if (!isCurrent()) return false;
        const input = { ...model, ...source, paper, request: id, page, scope, question, quotes };
        ticket.requested = id;
        const dispatch = services.readerRequestWithProgress
          ? (ticket.dispatch = services.readerRequestWithProgress('/agent', input, controller.signal))
          : services.readerRequest('/agent', input);
        const response = await dispatch;
        controller.signal.throwIfAborted();
        if (job !== ticket || closed) return false;
        if (!response.ok || !response.turn) throw new Error(response.error || '阅读助手未返回可展示的回答。');
        job = null;
        update({ turns: [...state.turns, normalizeReadingTurn(response.turn)], pending: null });
        return true;
      } catch (error) {
        if (!controller.signal.aborted) update({ issue: error.message || 'Agent 问答失败。' });
      } finally {
        unsubscribe();
        if (job === ticket) {
          job = null;
          update({ pending: null });
        }
      }
    },
    stop() {
      if (!job) return;
      const previous = job;
      job = null;
      previous.cancel();
      if (previous.requested) {
        const cancel = () => previous.services.cancelJob(previous.requested);
        cancellation = Promise.resolve().then(cancel).catch(() => {}).then(async () => {
          if (!previous.dispatch) return;
          await previous.dispatch.catch(() => {});
          await cancel().catch(() => {});
        });
      }
      update({ pending: null, issue: closed ? '' : '已停止回答。' });
    },
    close() {
      closed = true;
      compose.close();
      this.stop();
    },
  };
}
