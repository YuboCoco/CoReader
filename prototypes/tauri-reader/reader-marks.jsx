import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { captureHighlightAnchors, HIGHLIGHT_COLORS, highlightAnchors, highlightSurface, indexMarkText, normalizedRect, quoteRects } from '../../src/renderer/pdf-mark-geometry.mjs';

const colorNames = { yellow: '黄色', green: '绿色', blue: '蓝色', red: '红色' };
const validRect = (rect) => rect && [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) && rect.w > 0 && rect.h > 0;

function normalizeMarks(entries) {
  return entries.flatMap((entry) => {
    if (typeof entry?.id !== 'string' || typeof entry.text !== 'string') return [];
    const note = typeof entry.note === 'string' ? entry.note.trim() : '';
    const isNote = entry.kind === 'note' || !['hl', 'highlight'].includes(entry.kind) && Boolean(note);
    if (isNote && !note) return [];
    const anchors = Array.isArray(entry.anchors) ? entry.anchors.flatMap((part) => {
      if (!Number.isInteger(part?.page) || part.page < 1 || !Array.isArray(part.rects)) return [];
      const rects = part.rects.filter(validRect);
      return rects.length ? [{ page: part.page, rects, legacy: part.legacy === true }] : [];
    }) : [];
    return [{ ...entry, isNote, note, anchors, rects: Array.isArray(entry.rects) ? entry.rects.filter(validRect) : [] }];
  });
}

function paintPage(page, marks) {
  if (!page) return;
  const layer = page.querySelector('.textLayer');
  const surface = highlightSurface(page);
  surface.querySelector(':scope > .preview-page-marks')?.remove();
  if (!layer || page === surface) return;
  const canvasBounds = surface.getBoundingClientRect();
  if (!canvasBounds.width || !canvasBounds.height) return;
  const number = Number(page.dataset.pageNumber);
  const overlay = document.createElement('div');
  overlay.className = 'preview-page-marks';
  overlay.setAttribute('aria-hidden', 'true');
  let index;
  for (const mark of marks) {
    const anchors = highlightAnchors(mark);
    let rects = [];
    if (!anchors.length && mark.isNote) {
      index ??= indexMarkText(layer);
      rects = quoteRects(index, mark.text, canvasBounds);
    } else {
      for (const anchor of anchors) {
        if (anchor.page !== number) continue;
        if (anchor.legacy) {
          const bounds = page.getBoundingClientRect();
          rects.push(...anchor.rects.map((rect) => normalizedRect(new DOMRect(
            bounds.left + rect.x * bounds.width, bounds.top + rect.y * bounds.height,
            rect.w * bounds.width, rect.h * bounds.height,
          ), canvasBounds)).filter(Boolean));
        } else rects.push(...anchor.rects);
      }
    }
    for (const rect of rects) {
      const box = document.createElement('span');
      box.className = mark.isNote ? 'is-annotation' : 'is-highlight';
      box.dataset.markId = mark.id;
      Object.assign(box.style, { left: rect.x * 100 + '%', top: rect.y * 100 + '%',
        width: rect.w * 100 + '%', height: rect.h * 100 + '%' });
      if (!mark.isNote) box.style.backgroundColor = (HIGHLIGHT_COLORS[mark.color] || HIGHLIGHT_COLORS.yellow).ink;
      overlay.append(box);
    }
  }
  if (overlay.childElementCount) surface.append(overlay);
}

function pick(container, event) {
  const page = event.target.closest('.page[data-page-number]');
  if (!page || !container.contains(page)) return null;
  for (const box of page.querySelectorAll('.preview-page-marks .is-annotation')) {
    const rect = box.getBoundingClientRect();
    if (event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) {
      return { id: box.dataset.markId, x: event.clientX, top: rect.top, bottom: rect.bottom };
    }
  }
  return null;
}

export function ReaderMarks({ paper, api, session, visible, listHost, onJump, onLookup, onSelectionAction }) {
  const [marks, setMarks] = useState([]);
  const [selection, setSelection] = useState(null);
  const [editor, setEditor] = useState(null);
  const [remove, setRemove] = useState(null);
  const [preview, setPreview] = useState(null);
  const [filter, setFilter] = useState('all');
  const [problem, setProblem] = useState('');
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const markRef = useRef(marks);
  const closePreview = useRef(() => {});
  markRef.current = marks;
  const active = useRef(false);

  useEffect(() => {
    let ignore = false;
    api.list(paper).then((entries) => {
      if (!ignore) { setMarks(normalizeMarks(entries)); setProblem(''); setReady(true); }
    }).catch((error) => { if (!ignore) setProblem(error.message); });
    return () => { ignore = true; };
  }, [paper, api]);

  useEffect(() => {
    if (!session) return;
    for (const layer of session.viewer.container.querySelectorAll('.page > .textLayer')) paintPage(layer.parentElement, marks);
  }, [marks, session]);

  useEffect(() => {
    if (!session) return;
    const { viewer, eventBus } = session;
    const container = viewer.container;
    const abort = new AbortController();
    const options = { signal: abort.signal };
    let hover, showTimer, closeTimer, hoverFrame, selectionFrame;
    let dragging = false;

    function updateSelection() {
      cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(() => {
        if (dragging || active.current) { setSelection(null); return; }
        const value = document.getSelection();
        const text = value?.toString().trim();
        const ranges = value && text && container.contains(value.anchorNode) && container.contains(value.focusNode)
          ? Array.from({ length: value.rangeCount }, (_, index) => value.getRangeAt(index).cloneRange()) : [];
        if (!ranges.length) { setSelection(null); return; }
        const rect = ranges[0].getBoundingClientRect();
        const client = container.getBoundingClientRect();
        const intersects = rect.height && rect.bottom > client.top && rect.top < client.bottom;
        setSelection(intersects ? { text, ranges, x: (Math.max(client.left, rect.left) + Math.min(client.right, rect.right)) / 2,
          top: Math.max(client.top, rect.top), bottom: Math.min(client.bottom, rect.bottom) } : null);
      });
    }

    function dismiss() {
      clearTimeout(showTimer);
      clearTimeout(closeTimer);
      showTimer = undefined;
      closeTimer = undefined;
      hover = null;
      setPreview(null);
    }
    function leave() {
      clearTimeout(showTimer);
      closeTimer ??= setTimeout(dismiss, 140);
    }
    function hold() { clearTimeout(closeTimer); closeTimer = undefined; }
    closePreview.current = (stays) => { if (stays) hold(); else leave(); };

    function pointerMove(event) {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = requestAnimationFrame(() => {
        if (dragging || active.current || event.pointerType === 'touch' || !document.getSelection()?.isCollapsed) return;
        const hit = pick(container, event);
        if (!hit) { if (hover) leave(); return; }
        const same = hover?.id === hit.id && hover.bottom === hit.bottom;
        const returning = closeTimer !== undefined;
        hold();
        if (same && (!returning || hover.shown)) {
          hover.x = hit.x;
          setPreview((value) => value && { ...value, x: hit.x });
          return;
        }
        const entry = markRef.current.find(({ id }) => id === hit.id);
        if (!entry) return;
        clearTimeout(showTimer);
        setPreview(null);
        hover = hit;
        showTimer = setTimeout(() => {
          hit.shown = true;
          setPreview({ ...hit, note: entry.note });
        }, 250);
      });
    }
    function stopDragging() { dragging = false; updateSelection(); }
    document.addEventListener('selectionchange', updateSelection, options);
    window.addEventListener('resize', updateSelection, options);
    container.addEventListener('scroll', () => { dismiss(); updateSelection(); }, { ...options, passive: true });
    container.addEventListener('pointerdown', () => { dragging = true; dismiss(); setSelection(null); }, options);
    window.addEventListener('pointerup', stopDragging, options);
    window.addEventListener('pointercancel', stopDragging, options);
    container.addEventListener('pointermove', pointerMove, options);
    container.addEventListener('pointerleave', leave, options);
    container.addEventListener('dblclick', (event) => {
      const hit = pick(container, event);
      const mark = hit && markRef.current.find(({ id }) => id === hit.id);
      if (mark) { event.preventDefault(); dismiss(); setEditor({ id: mark.id, text: mark.text, note: mark.note }); }
    }, options);
    eventBus.on('textlayerrendered', (event) => paintPage(event.source.div, markRef.current), options);
    return () => {
      abort.abort(); clearTimeout(showTimer); clearTimeout(closeTimer); cancelAnimationFrame(hoverFrame); cancelAnimationFrame(selectionFrame);
    };
  }, [session]);

  const modalOpen = Boolean(editor || remove);
  useEffect(() => {
    active.current = modalOpen;
    if (modalOpen) { setSelection(null); setPreview(null); }
  }, [modalOpen]);

  async function save(operation, done) {
    if (!ready || busy) return;
    setBusy(true);
    setProblem('');
    try { setMarks(normalizeMarks(await operation())); done?.(); }
    catch (error) { setProblem(error.message); }
    finally { setBusy(false); }
  }

  function selected(color) {
    if (!selection || !session) return;
    const { text, ranges } = selection;
    const anchors = captureHighlightAnchors(session.viewer.container, ranges);
    if (!anchors.length) { setProblem('选区尚未就绪，请重新选择原文。'); return; }
    if (text.length > 6000) { setProblem('选区超过长度限制，请缩小选区。'); return; }
    if (color) {
      void save(async () => { await session.record(); return api.add(paper, { text, anchors, color }); }, clearSelection);
    } else {
      setEditor({ text, anchors, note: '' });
      clearSelection();
    }
  }

  function clearSelection() { document.getSelection()?.removeAllRanges(); setSelection(null); }

  function jump(mark) {
    const anchor = highlightAnchors(mark)[0];
    if (anchor) onJump({ ...anchor, rect: anchor.rects[0] });
    else if (mark.text) onLookup(mark.text);
  }

  const list = <aside className="preview-marks" id="preview-marks" aria-label="高亮与批注">
      <header><h2>高亮与批注</h2><label>筛选 <select value={filter} onChange={(event) => setFilter(event.target.value)}>
        <option value="all">全部</option><option value="highlights">高亮</option><option value="annotations">批注</option>
      </select></label></header>
      {!marks.length && <p>{ready ? '选择 PDF 正文即可添加高亮或批注。' : problem ? '无法读取标记。' : '正在读取标记…'}</p>}
      <ul>{marks.filter((mark) => filter === 'all' || mark.isNote === (filter === 'annotations')).map((mark) => {
        const pages = highlightAnchors(mark).map(({ page }) => page);
        return <li key={mark.id}>
          <button type="button" className="preview-mark-quote" onClick={() => jump(mark)}>
            <span>{mark.text}</span><small>{pages.length ? `第 ${pages.at(0)}${pages.length > 1 ? `–${pages.at(-1)}` : ''} 页` : '按原文定位'}</small>
          </button>
          {mark.isNote && <p>{mark.note}</p>}
          <div className="preview-mark-actions">
            {mark.isNote && <button type="button" disabled={busy} onClick={() => setEditor({ id: mark.id, text: mark.text, note: mark.note })}>编辑批注</button>}
            <button type="button" disabled={busy} onClick={() => setRemove(mark)}>{mark.isNote ? '删除批注' : '删除高亮'}</button>
          </div>
        </li>;
      })}</ul>
    </aside>;
  return <>
    {listHost ? createPortal(list, listHost) : visible ? list : null}
    {ready && selection && <div className="preview-selection-tools" role="toolbar" aria-label="划词标记" style={overlayPosition(selection, 265, 46)}
      onPointerDown={(event) => event.preventDefault()}>
      <span>高亮</span>{Object.entries(HIGHLIGHT_COLORS).map(([color, { dot }]) => <button type="button" key={color}
        aria-label={colorNames[color] + '高亮'} title={colorNames[color] + '高亮'} disabled={busy} onClick={() => selected(color)}>
        <span style={{ background: dot }} />
      </button>)}<button type="button" disabled={busy} onClick={() => selected()}>批注</button>
      {onSelectionAction && <span className="preview-selection-card-actions">
        {[['translate', '翻译'], ['term', '解释术语'], ['agent', '询问阅读助手']].map(([type, label]) =>
          <button type="button" key={type} onClick={() => { onSelectionAction(type, selection.text); clearSelection(); }}>{label}</button>)}
      </span>}
    </div>}
    {preview && !editor && !remove && <div className="preview-annotation-popover" role="tooltip"
      style={overlayPosition(preview, 300, 155)} onPointerEnter={() => closePreview.current(true)} onPointerLeave={() => closePreview.current(false)}>{preview.note}</div>}
    {problem && !editor && !remove && <div className="preview-mark-error" role="alert">{problem}<button type="button" onClick={() => setProblem('')}>关闭</button></div>}
    {editor && <MarkDialog label={editor.id ? '编辑批注' : '添加批注'} onCancel={() => { setEditor(null); setProblem(''); }} busy={busy}>
      <form onSubmit={(event) => {
        event.preventDefault();
        void save(async () => {
          if (editor.id) return api.edit(paper, editor.id, editor.note);
          await session?.record();
          return api.add(paper, { text: editor.text, note: editor.note, anchors: editor.anchors });
        }, () => setEditor(null));
      }}>
        <blockquote>{editor.text}</blockquote>
        <label>批注内容<textarea autoFocus maxLength={8000} value={editor.note}
          onChange={(event) => setEditor({ ...editor, note: event.target.value })} /></label>
        {problem && <p role="alert">{problem}</p>}
        <div className="preview-mark-actions"><button type="button" disabled={busy} onClick={() => { setEditor(null); setProblem(''); }}>取消</button>
          <button type="submit" disabled={busy || !editor.note.trim()}>保存批注</button></div>
      </form>
    </MarkDialog>}
    {remove && <MarkDialog label={remove.isNote ? '删除这条批注？' : '删除这条高亮？'} onCancel={() => { setRemove(null); setProblem(''); }} busy={busy}>
      <blockquote>{remove.text}</blockquote>
      {problem && <p role="alert">{problem}</p>}
      <div className="preview-mark-actions"><button type="button" disabled={busy} onClick={() => { setRemove(null); setProblem(''); }}>取消</button>
        <button type="button" disabled={busy} onClick={() => void save(() => api.remove(paper, remove.id), () => setRemove(null))}>确认删除</button></div>
    </MarkDialog>}
  </>;
}

function overlayPosition(item, width, height) {
  const left = Math.max(8, Math.min(window.innerWidth - width - 8, item.x - width / 2));
  return item.top >= height + 10 ? { left, bottom: window.innerHeight - item.top + 4 } : { left, top: item.bottom + 4 };
}

function MarkDialog({ label, onCancel, busy, children }) {
  const dialog = useRef(null);
  useEffect(() => { dialog.current.showModal(); }, []);
  return <dialog ref={dialog} className="preview-mark-dialog" aria-label={label} onCancel={(event) => {
    event.preventDefault();
    if (!busy) onCancel();
  }}><h2>{label}</h2>{children}</dialog>;
}
