import { readingAgentLimits } from '../reading-agent.mjs';

const equalQuote = (a, b) => a.text === b.text && a.page === b.page && a.end === b.end;
const mergeQuotes = (first, second) => [...first, ...second.filter(quote => !first.some(item => equalQuote(quote, item)))];

export function createAgentCompose() {
  let state = { question: '', quotes: [], revision: 0, preparing: null, busy: false, recovery: [], issue: '', dismissedSuggestion: null };
  let operation;
  let route;
  let closed = false;
  let incoming;
  const listeners = new Set();
  const publish = patch => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };
  function settle(ticket, accepted, issue = '') {
    if (closed || operation !== ticket) return;
    operation = undefined;
    const next = { preparing: null, busy: false, issue };
    if (accepted !== true) {
      if (state.revision === ticket.revision) {
        next.question = ticket.draft;
        next.quotes = mergeQuotes(ticket.quotes, state.quotes);
      } else {
        next.recovery = [...state.recovery, ticket];
      }
    }
    publish(next);
  }
  return {
    snapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    dismissSuggestion(key) { publish({ dismissedSuggestion: key }); },
    edit(question) { publish({ question, revision: state.revision + 1 }); },
    receive(value, paper) {
      if (!value || value.paper !== paper || value === incoming) return;
      incoming = value;
      const additions = mergeQuotes(state.quotes, value.quotes.slice(0, readingAgentLimits.maxQuotes));
      publish({ quotes: additions.slice(0, Math.max(state.quotes.length, readingAgentLimits.maxQuotes)) });
    },
    remove(index) { publish({ quotes: state.quotes.filter((_, offset) => index !== offset) }); },
    route(next) {
      if (route === next) return;
      route = next;
      if (operation && !operation.requested) this.stop();
    },
    begin({ paper, value, routeKey, cancel }) {
      const question = value.trim();
      if (closed || operation || !question) return null;
      const quotes = state.quotes.slice(0, readingAgentLimits.maxQuotes);
      const ticket = { paper, question, draft: state.question, quotes, revision: state.revision, cancel };
      route = routeKey;
      operation = ticket;
      publish({ question: '', quotes: state.quotes.slice(quotes.length),
        preparing: ticket.question, busy: true, issue: '' });
      return ticket;
    },
    current(ticket, routeKey) { return !closed && operation === ticket && route === routeKey; },
    requested(ticket) {
      if (operation !== ticket) return;
      ticket.requested = true;
      publish({ preparing: null });
    },
    settle,
    stop() {
      if (!operation) return;
      const ticket = operation;
      ticket.cancel();
      settle(ticket, false);
    },
    recover(start) {
      const [ticket, ...other] = state.recovery;
      if (!ticket) return null;
      const left = state.question.slice(0, start);
      const right = state.question.slice(start);
      const insertion = [left && !/\s$/.test(left) ? '\n' : '', ticket.draft, right && !/^\s/.test(right) ? '\n' : ''].join('');
      const question = left + insertion + right;
      if (question.length > readingAgentLimits.maxQuestionChars) {
        publish({ issue: '空出一些输入空间后再恢复上次提问。' });
        return null;
      }
      publish({ question, quotes: mergeQuotes(ticket.quotes, state.quotes), recovery: other, issue: '', revision: state.revision + 1 });
      return left.length + insertion.length;
    },
    close() { closed = true; operation?.cancel(); operation = undefined; listeners.clear(); },
  };
}

export function agentSuggestion(turns, paper) {
  let result = { key: null, text: '' };
  const asked = new Set();
  for (const [index, turn] of (turns || []).entries()) {
    if (typeof turn.question === 'string') asked.add(turn.question.trim());
    if (typeof turn.text !== 'string' || !turn.text.trim()) continue;
    const key = JSON.stringify([paper, turn.id || [index, turn.text]]);
    const candidates = [...new Set((turn.followups || []).filter(value => typeof value === 'string').map(value => value.trim()))]
      .filter(value => value && value.length <= readingAgentLimits.maxQuestionChars && !asked.has(value));
    const different = candidates.filter(value => value !== result.text);
    const source = different.length ? different : candidates;
    const seed = Array.from(key).reduce((hash, char) => (Math.imul(hash, 31) + char.codePointAt(0)) >>> 0, 7);
    result = { key, text: source.length ? source[seed % source.length] : '' };
  }
  return result;
}
