import React, { useId, useRef } from 'react';
import { EmptyState } from './empty-state.jsx';
import { renderMarkdown } from './reader-markdown.mjs';
import { adjacentTerm, termPreview } from './term-list.mjs';
import './terms-panel.css';

export const TermsPanel = React.memo(function TermsPanel({ terms, selectedId, onSelect, onExplain, onRemove, open, t }) {
  const bodyId = useId();
  const list = useRef(null);
  const back = useRef(null);
  const active = terms.find((item) => item.id === selectedId);
  const selected = active || terms[0];
  const body = open ? selected?.body : '';
  const content = React.useMemo(() => body ? renderMarkdown(body) : null, [body]);
  if (!selected) return <div className="elr-terms-shell elr-card-fold-content" inert={!open}>
    <div className="elr-terms-workspace" data-detail="true">
      <div className="elr-terms-rail elr-terms-empty-rail">术语列表</div>
      <div className="elr-terms-empty">
        <EmptyState size="card" icon="tag" title="还没有术语记录" />
      </div>
    </div>
  </div>;

  const focusRow = (index) => list.current?.querySelectorAll('.elr-terms-choice')[index]?.focus();
  function choose(item, focusDetail) {
    onSelect(item.id);
    if (focusDetail) requestAnimationFrame(() => {
      if (back.current?.getClientRects().length) back.current.focus();
    });
  }
  function showList() {
    onSelect('');
    const index = terms.indexOf(selected);
    requestAnimationFrame(() => focusRow(index));
  }
  function listKey(event, item) {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = adjacentTerm(terms, item.id, step);
    if (!next) return;
    // In the narrow list, arrows move focus without closing the list.
    if (list.current?.querySelector('.elr-terms-preview')?.getClientRects().length === 0) onSelect(next.id);
    focusRow(terms.indexOf(next));
  }
  const remove = (item) => <button type="button" className="elr-card-control elr-remove-control"
    title={t('term.remove')} aria-label={t('term.remove') + ' · ' + item.term} onClick={() => onRemove(item.id)}>
    <span className="elr-trash-icon" aria-hidden="true" />
  </button>;
  const earlier = adjacentTerm(terms, selected.id, -1);
  const later = adjacentTerm(terms, selected.id, 1);
  const failed = !selected.busy && (selected.error || !selected.body);
  return <div className="elr-terms-shell elr-card-fold-content" inert={!open}>
    <div className="elr-terms-workspace" data-detail={Boolean(active)} onKeyDown={(event) => {
      if (event.key !== 'Escape' || !active || !back.current?.getClientRects().length) return;
      event.preventDefault();
      event.stopPropagation();
      showList();
    }}>
      <div className="elr-terms-rail" ref={list} aria-label="术语列表">
        {terms.map((item) => {
          const status = item.busy ? t('term.runningShort') : item.error || !item.body ? t('term.incomplete') : '';
          const preview = termPreview(item.body) || status;
          return <div key={item.id} className="elr-terms-entry" data-active={item === selected}>
            <button type="button" className="elr-terms-choice" aria-current={item === selected ? 'true' : undefined}
              aria-controls={bodyId} onClick={() => choose(item, true)} onKeyDown={(event) => listKey(event, item)}>
              <span className="elr-terms-label">
                {status && <span aria-label={status} title={status} className={'elr-term-status-dot' + (item.busy ? '' : ' is-error')} />}
                <span>{item.term}</span>
              </span>
              <span className="elr-terms-preview">{preview}</span>
            </button>
            <span className="elr-terms-list-remove">{remove(item)}</span>
          </div>;
        })}
      </div>
      <section id={bodyId} className="elr-terms-detail" aria-label="术语详情">
        <div className="elr-terms-heading">
          <button type="button" ref={back} className="elr-card-control elr-terms-back" onClick={showList}>‹ 列表</button>
          <strong title={selected.term}>{selected.term}</strong>
          <div className="elr-terms-step">
            <button type="button" className="elr-card-control" disabled={!earlier} aria-label="上一条术语" onClick={() => choose(earlier)}>‹</button>
            <button type="button" className="elr-card-control" disabled={!later} aria-label="下一条术语" onClick={() => choose(later)}>›</button>
          </div>
          <button type="button" className="elr-card-control elr-terms-retry" disabled={selected.busy}
            aria-label={failed ? t('term.retry') : '重新解释'} title={failed ? t('term.retry') : '重新解释'}
            onClick={() => onExplain(selected.term, selected.surrounding)}>↻</button>
          {remove(selected)}
        </div>
        <div key={selected.id} className="elr-terms-text elr-markdown" tabIndex={0} aria-busy={selected.busy || undefined}>
          {selected.busy && <p role="status">{t('term.runningShort')}</p>}
          {failed && <p role="status">{selected.error || t('term.incomplete')}</p>}
          {content}
        </div>
      </section>
    </div>
  </div>;
});
