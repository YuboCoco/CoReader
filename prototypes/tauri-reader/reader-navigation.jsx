import React, { useEffect, useRef, useState } from 'react';
import { FindState } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import { embeddedOutline, flattenOutline, outlineAt, outlineFromHeadings, readingLines } from '../../src/renderer/pdf-reading.mjs';
import { highlightSurface } from '../../src/renderer/pdf-mark-geometry.mjs';
import { PdfOutline } from '../../src/renderer/pdf-outline.jsx';

const cachedOutlines = new WeakMap();

export function createReaderNavigation(viewer, bus) {
  let pending;
  let queued;
  let ready = false;
  const applyDestination = ({ pageNumber } = {}) => {
    if (!pending || (pageNumber && pending.page !== pageNumber)) return;
    const { page, x, y, rect, legacy } = pending;
    const pageView = viewer.getPageView(page - 1);
    if (!pageView?.pdfPage || !pageView.div.querySelector('.canvasWrapper canvas')) return;
    const viewport = pageView.viewport;
    const surface = highlightSurface(pageView.div, legacy).getBoundingClientRect();
    const canvas = highlightSurface(pageView.div).getBoundingClientRect();
    pending = null;
    const container = viewer.container;
    const visible = container.getBoundingClientRect();
    if (rect) {
      container.scrollLeft += surface.left + (rect.x + rect.w / 2) * surface.width - visible.left - container.clientWidth / 2;
      container.scrollTop += surface.top + (rect.y + rect.h / 2) * surface.height - visible.top - container.clientHeight / 2;
    } else {
      const [, top] = viewport.convertToViewportPoint(x ?? viewport.viewBox[0], y);
      container.scrollTop += canvas.top + top - visible.top - container.clientHeight / 2;
    }
  };
  bus.on('pagerendered', applyDestination);
  bus.on('textlayerrendered', applyDestination);
  function jump(target) {
    if (!Number.isInteger(target.page) || target.page < 1) return;
    if (!ready) { queued = target; return; }
    if (target.page > viewer.pagesCount) return;
    pending = target.rect || Number.isFinite(target.y) ? target : null;
    viewer.scrollPageIntoView({ pageNumber: target.page });
    applyDestination();
  }
  return {
    jump,
    ready() {
      ready = true;
      if (queued) jump(queued);
      queued = null;
    },
    cancel() { pending = null; queued = null; },
  };
}

export function ReaderOutline({ pdf, location, onJump }) {
  const [outline, setOutline] = useState({ nodes: [], status: 'loading' });
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!pdf) return;
    if (cachedOutlines.has(pdf)) { setOutline(cachedOutlines.get(pdf)); return; }
    const abort = new AbortController();
    const { signal } = abort;
    setOutline({ nodes: [], status: 'loading' });
    async function load() {
      const embedded = await embeddedOutline(pdf, signal).catch(() => {
        signal.throwIfAborted();
        return [];
      });
      if (embedded.length) return embedded;
      return outlineFromHeadings(pdf.numPages, async (number) => {
        const page = await pdf.getPage(number);
        signal.throwIfAborted();
        const { items } = await page.getTextContent();
        return { positioned: readingLines(items), view: page.view };
      }, signal);
    }
    load().then((nodes) => {
      if (signal.aborted) return;
      const result = { nodes, entries: flattenOutline(nodes), status: 'ready' };
      cachedOutlines.set(pdf, result);
      setOutline(result);
    }).catch(() => {
      if (!signal.aborted) setOutline({ nodes: [], status: 'error' });
    });
    return () => abort.abort();
  }, [pdf, attempt]);
  return <PdfOutline id="preview-outline" {...outline} onJump={onJump}
    current={outlineAt(outline.entries || [], location)?.id} onRetry={() => retry(attempt + 1)} />;
}

export function ReaderSearch({ session, request, onClose, onFind, ready }) {
  const input = useRef(null);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState({ current: 0, total: 0 });
  const currentQuery = useRef('');
  const requested = useRef(null);

  function find(value, type, findPrevious = false) {
    onFind?.();
    session.current?.navigation.cancel();
    session.current?.eventBus.dispatch('find', { source: input.current, type, query: value,
      highlightAll: true, findPrevious, caseSensitive: false, entireWord: false, matchDiacritics: false });
  }

  useEffect(() => {
    const bus = session.current?.eventBus;
    const events = new AbortController();
    bus?.on('updatefindmatchescount', ({ source, matchesCount }) => {
      if (currentQuery.current.trim() && source.state?.query === currentQuery.current) setResult(matchesCount);
    }, { signal: events.signal });
    bus?.on('updatefindcontrolstate', ({ matchesCount, rawQuery, state }) => {
      if (rawQuery === currentQuery.current && rawQuery.trim()) {
        setResult(state === FindState.PENDING ? { pending: true } : matchesCount);
      }
    }, { signal: events.signal });
    return () => {
      events.abort();
      bus?.dispatch('findbarclose', { source: null });
    };
  }, [session]);

  useEffect(() => {
    if (!ready || requested.current === request) return;
    requested.current = request;
    input.current.focus();
    if (!request?.query) { input.current.select(); return; }
    currentQuery.current = request.query;
    setQuery(request.query);
    find(request.query, 'again');
  }, [request, ready]);

  function change(event) {
    const value = event.target.value;
    currentQuery.current = value;
    setQuery(value);
    setResult(value.trim() ? { pending: true } : { current: 0, total: 0 });
    find(value.trim() ? value : '', '');
  }

  return <form className="preview-search" role="search" onSubmit={(event) => { event.preventDefault(); if (query.trim()) find(query, 'again'); }}
    onKeyDown={(event) => {
      if (event.key === 'Enter' && event.shiftKey && event.target === input.current) {
        event.preventDefault();
        if (query.trim()) find(query, 'again', true);
      }
    }}>
    <input aria-label="搜索正文" ref={input} type="search" value={query} onChange={change} disabled={!ready} placeholder="搜索正文" />
    <output aria-label="搜索结果">{!query.trim() ? '' : result.pending ? '正在搜索…' : result.total ? `${result.current} / ${result.total}` : '无匹配'}</output>
    <button type="button" disabled={!query.trim()} onClick={() => find(query, 'again', true)}>上一处</button>
    <button type="submit" disabled={!query.trim()}>下一处</button>
    <button type="button" onClick={onClose}>关闭搜索</button>
  </form>;
}
