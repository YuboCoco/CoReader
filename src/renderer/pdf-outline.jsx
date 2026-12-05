import React, { useState } from 'react';
import { EmptySkeleton, EmptyState } from './empty-state.jsx';

export const PdfOutline = React.memo(function PdfOutline({ id, open = true, nodes, current, status, onJump, onRetry }) {
  const [collapsed, setCollapsed] = useState(() => new Set());
  function toggle(id) {
    setCollapsed((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function render(entries) {
    return <ul>{entries.map((entry) => <li key={entry.id}>
      <div className="elr-outline-row">
        {entry.children.length ? <button className="elr-outline-toggle" type="button" onClick={() => toggle(entry.id)}
          aria-expanded={!collapsed.has(entry.id)} aria-label={(collapsed.has(entry.id) ? '展开 ' : '折叠 ') + entry.title}>
          {collapsed.has(entry.id) ? '▸' : '▾'}
        </button> : <span className="elr-outline-toggle" />}
        <button type="button" className="elr-outline-link" onClick={() => onJump({ ...entry, center: true })}
          aria-current={current === entry.id ? 'location' : undefined} title={entry.title}>
          <span>{entry.title}</span><small>{entry.page}</small>
        </button>
      </div>
      {!collapsed.has(entry.id) && entry.children.length > 0 && render(entry.children)}
    </li>)}</ul>;
  }
  return <aside id={id} className={'elr-pdf-outline' + (open ? ' is-open' : ' is-closed')}
    aria-label="文献目录" aria-hidden={!open || undefined} inert={!open}>
    <header><h2>目录</h2></header>
    <nav aria-label="章节导航">
      {status === 'loading' && <EmptySkeleton variant="outline" rows={6} label="正在读取目录…" />}
      {status === 'error' && <EmptyState size="card" icon="alert" title="无法读取目录"
        primaryAction={{ label: '重试', retry: true, onClick: onRetry }} />}
      {status === 'ready' && (nodes.length > 0 ? render(nodes)
        : <EmptyState size="card" icon="list" title="这篇 PDF 没有目录" />)}
    </nav>
  </aside>;
});
