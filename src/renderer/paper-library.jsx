import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Files from 'kubai-icons-react/icons/files';
import TagPlus from 'kubai-icons-react/icons/tag-plus';
import FileText from 'kubai-icons-react/duotone/icons/file-text';
import Folder from 'kubai-icons-react/duotone/icons/folder';
import FolderOpen from 'kubai-icons-react/duotone/icons/folder-open';
import FolderPlus from 'kubai-icons-react/duotone/icons/folder-plus';
import Grid from 'kubai-icons-react/duotone/icons/grid';
import History from 'kubai-icons-react/duotone/icons/history';
import Inbox from 'kubai-icons-react/duotone/icons/inbox';
import List from 'kubai-icons-react/duotone/icons/list';
import Search from 'kubai-icons-react/duotone/icons/search';
import Settings from 'kubai-icons-react/duotone/icons/settings';
import Sidebar from 'kubai-icons-react/icons/sidebar';
import Table from 'kubai-icons-react/duotone/icons/table';
import { animateCoverTransition, fittedImageRect } from './surface-motion.js';
import { watchFloatingSurface } from './floating-surface.js';
import appIcon from '../../assets/coreader-cr.png';
import wordmark from '../../assets/coreader-wordmark-duo.png';
import { ensurePdfJs, indexPaper, postReader, readStore, readerDesktop, renderPaperCover, writeStore } from './desktop-runtime.js';
import { EmptySkeleton, EmptyState } from './empty-state.jsx';
import { NotesPanel } from './notes-panel.jsx';
import { LibraryReadingSidebar, ResumeSpotlight } from './library-reading-sidebar.jsx';
import { continueReading } from './reading-activity.mjs';
import './paper-library.css';

const defaultApi = window.reader;
const defaultTranslateText = (part, signal) => postReader('/translate', { text: part }, 300000, signal);
const statuses = { unread: '未读', reading: '在读', read: '已读' };
const scopes = { notes: '全局笔记', all: '全部论文', recent: '最近阅读', uncategorized: '未分类' };
const paperMime = 'application/x-elr-paper';
const skipCategoryRemovalKey = 'skip-category-removal-confirmation';
const empty = { papers: [], categories: [], tags: [] };
const paperTitle = (paper) => paper.title || paper.name.replace(/\.pdf$/i, '');
const normalize = (value) => value.normalize('NFKC').toLowerCase();
function readingProgress(paper, indexedPages) {
  const total = paper.pageCount || indexedPages.get(paper.id);
  const readPages = Array.isArray(paper.readPages)
    ? paper.readPages.filter((p) => Number.isInteger(p) && p >= 1 && (!total || p <= total))
    : [];
  const readTo = readPages.length > 0 ? readPages.length : Math.min(total || Infinity, paper.furthestPage || 0);
  const ratio = total ? readTo / total : 0;
  const completed = Boolean(total && (readTo >= total || ratio >= 0.85));
  const status = completed ? 'read' : paper.status || (readTo > 0 || paper.opened ? 'reading' : 'unread');
  const percent = status === 'read' ? 100 : !readTo ? 0 : total ? Math.min(99, Math.round(ratio * 100)) : null;
  return { total, readTo, completed, status, percent };
}

function ReadingProgress({ paper, indexedPages, compact = false }) {
  const { total, readTo, status, percent } = readingProgress(paper, indexedPages);
  const label = percent == null ? '第 ' + readTo + ' 页' : percent + '%';
  const description = total && readTo > 0 ? '已有效阅读 ' + readTo + ' / ' + total + ' 页' : label;
  return <div className={'pl-reading-progress' + (compact ? ' is-compact' : '')} data-status={status} role="progressbar" aria-label="阅读进度"
    aria-valuenow={percent ?? undefined} aria-valuetext={description === label ? label : label + '，' + description} title={description}>
    {!compact && <span className="pl-progress-track" aria-hidden="true"><span style={{ '--pl-progress': (percent ?? 0) + '%' }} /></span>}
    <span className="pl-progress-value">{label}</span>
  </div>;
}

const libraryIcons = {
  all: Files, recent: History, uncategorized: Inbox, folder: Folder, paper: FileText,
  search: Search, folderPlus: FolderPlus, folderOpen: FolderOpen, tagPlus: TagPlus,
  list: List, table: Table, gallery: Grid, settings: Settings, sidebar: Sidebar,
};

function Icon({ name }) {
  const Glyph = libraryIcons[name];
  return <Glyph size={17} trigger="none" style={{ '--kd-b': 'color-mix(in srgb, currentColor var(--pl-icon-fill, 40%), transparent)' }} />;
}

const covers = new Map();
const coverLanes = [Promise.resolve(), Promise.resolve(), Promise.resolve()];
let nextCoverLane = 0;

async function loadPaperPreview(id, signal, renderCover = renderPaperCover) {
  const preview = covers.get(id) || await renderCover(id, signal);
  if (!preview || signal.aborted) return '';
  covers.set(id, preview);
  if (covers.size > 48) covers.delete(covers.keys().next().value);
  return preview;
}

function PaperCover({ paper, onOpen, selecting, renderCover }) {
  const ref = useRef(null);
  const [src, setSrc] = useState(() => covers.get(paper.id) || '');
  useEffect(() => {
    if (src || !ref.current) return;
    let controller;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) {
        controller?.abort();
        return;
      }
      if (controller && !controller.signal.aborted) return;
      controller = new AbortController();
      const { signal } = controller;
      const lane = nextCoverLane++ % coverLanes.length;
      coverLanes[lane] = coverLanes[lane].then(async () => {
        if (signal.aborted) return;
        const preview = await loadPaperPreview(paper.id, signal, renderCover);
        if (preview && !signal.aborted) setSrc(preview);
      }).catch(() => {});
    }, { root: ref.current.closest('.pl-results'), rootMargin: '100px' });
    observer.observe(ref.current);
    return () => { observer.disconnect(); controller?.abort(); };
  }, [paper.id, src, renderCover]);
  return <button type="button" ref={ref} className="pl-cover" title={paperTitle(paper)}
    aria-label={'阅读 ' + paperTitle(paper)} inert={selecting} onClick={() => onOpen(paper)}>
    {src ? <img src={src} alt="" draggable={false} />
      : <Icon name="paper" />}
  </button>;
}

function PaperPreview({ paper, initialSrc }) {
  const [src, setSrc] = useState(() => initialSrc || covers.get(paper.id) || '');
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (src) return;
    const controller = new AbortController();
    const { signal } = controller;
    loadPaperPreview(paper.id, signal).then((preview) => {
      if (signal.aborted) return;
      if (preview) setSrc(preview);
      else setUnavailable(true);
    }).catch(() => { if (!signal.aborted) setUnavailable(true); });
    return () => controller.abort();
  }, [paper.id, src]);
  return <div className="pl-detail-preview">
    {src && !unavailable ? <img src={src} alt="论文首页预览" draggable={false} onError={() => setUnavailable(true)} />
      : <p role="status">{unavailable ? '无法显示首页预览' : '正在加载首页预览…'}</p>}
  </div>;
}

function PaperAbstract({ paper, onSaved, editable = false, api = defaultApi, translateText = defaultTranslateText }) {
  const [draft, setDraft] = useState(paper.abstract || '');
  const abstract = editable ? draft : paper.abstract || '';
  const [chinese, setChinese] = useState(!editable);
  const [translation, setTranslation] = useState(null);
  const source = abstract.trim();
  const { id, abstract: savedAbstract, abstractTranslation } = paper;
  const current = [abstractTranslation, translation].find((entry) => entry?.source === source);
  const showChinese = chinese && Boolean(source) && !current?.error;

  useEffect(() => {
    if (!chinese || !source || current) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function translate() {
      const paragraphs = [];
      const limit = 6000;
      let remaining = source;
      while (remaining) {
        let end = remaining.length;
        if (end > limit) {
          const boundary = remaining.slice(0, limit).search(/\s\S*$/u);
          end = boundary >= limit / 2 ? boundary : limit;
          if (/[\uD800-\uDBFF]/.test(remaining[end - 1])) end--;
        }
        const part = remaining.slice(0, end).trim();
        remaining = remaining.slice(end).trimStart();
        const result = await translateText(part, signal);
        if (!result?.ok || typeof result.text !== 'string' || !result.text.trim()) {
          throw new Error(result?.error || '翻译未返回正文。');
        }
        paragraphs.push(result.text.trim());
      }
      signal.throwIfAborted();
      const translated = paragraphs.join('\n\n');
      setTranslation({ source, text: translated });
      if (source === savedAbstract) {
        // The current session can display a translation even if caching it fails.
        const record = await api.savePaperAbstractTranslation(id, source, translated).catch(() => null);
        if (record) onSaved(id, record);
      }
    }
    void translate().catch((error) => {
      if (!signal.aborted) {
        setTranslation({ source, error: error.timeout ? '摘要翻译超时。' : error.message || '摘要翻译失败。' });
      }
    });
    return () => controller.abort();
  }, [chinese, current, source, id, savedAbstract, onSaved, api, translateText]);

  function toggle() {
    if (current?.error) {
      setTranslation(null);
      setChinese(true);
    } else setChinese(!chinese);
  }

  return <section className={'pl-abstract' + (editable ? '' : ' is-reading')} aria-label="摘要">
    <div className="pl-abstract-heading">
      {editable ? <label htmlFor="pl-paper-abstract">摘要</label> : <h3>摘要</h3>}
      {(editable || source) && <button type="button" onClick={toggle} disabled={!source} aria-pressed={showChinese}>
        {current?.error ? '重试中文' : showChinese ? '查看原文' : '查看中文'}
      </button>}
    </div>
    {editable ? <textarea id="pl-paper-abstract" name="abstract" maxLength={10000} value={abstract} hidden={showChinese}
      onChange={(event) => { setChinese(false); setDraft(event.target.value); }} />
      : !showChinese && <p className="pl-abstract-original">{source || '暂无摘要'}</p>}
    {editable && current?.text && source !== paper.abstract && <input type="hidden" name="abstractTranslation" value={current.text} />}
    {current?.error && <p className="pl-error" role="status">{current.error}</p>}
    {showChinese && <div className="pl-abstract-translation" lang="zh-CN" aria-label="中文摘要"
      aria-busy={!current}>
      {current?.text || <p role="status">正在翻译摘要…</p>}
    </div>}
  </section>;
}

function PaperInformation({ paper, status, onAbstractSaved, api, translateText }) {
  const fields = [['作者', paper.authors], ['出处', paper.venue], ['年份', paper.year],
    ['阅读状态', status], ['笔记', paper.noteCount ? `已创建 ${paper.noteCount} 条笔记` : '暂无笔记'],
    ['DOI', paper.doi], ['arXiv', paper.arxiv]];
  return <div className="pl-paper-information">
    <dl className="pl-paper-metadata">
      {fields.filter(([, value]) => value).map(([label, value]) => <div key={label}>
        <dt>{label}</dt><dd>{value}</dd>
      </div>)}
    </dl>
    {paper.tags?.length > 0 && <section className="pl-paper-detail-tags" aria-label="标签">
      <h3>标签</h3><ul>{paper.tags.map((tag) => <li key={tag}>{tag}</li>)}</ul>
    </section>}
    <PaperAbstract paper={paper} onSaved={onAbstractSaved} api={api} translateText={translateText} />
  </div>;
}

function PaperTagPicker({ catalog, selected, onChange, onCreate, busy }) {
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [value, setValue] = useState('');
  const wrapRef = useRef(null);
  const triggerRef = useRef(null);
  const searchRef = useRef(null);
  const listRef = useRef(null);
  const panelRef = useRef(null);
  const full = selected.length >= 64;
  const query = normalize(filter.trim());
  const filtered = query ? catalog.filter((tag) => normalize(tag).includes(query)) : catalog;

  useLayoutEffect(() => {
    if (!open) return;
    const node = panelRef.current;
    node.showPopover({ source: triggerRef.current });
    const unwatch = watchFloatingSurface(node, triggerRef.current, { matchWidth: true, dismiss: () => {
      if (node.matches(':popover-open')) node.hidePopover();
    } });
    const focus = requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
    const onPointerDown = (event) => {
      if (!wrapRef.current?.contains(event.target)) {
        setOpen(false);
        setFilter('');
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(focus);
      unwatch();
      document.removeEventListener('pointerdown', onPointerDown, true);
      if (node.matches(':popover-open')) node.hidePopover();
    };
  }, [open]);

  function closePanel(focusTrigger = false) {
    setOpen(false);
    setFilter('');
    if (focusTrigger) triggerRef.current?.focus();
  }

  function toggleTag(tag) {
    if (busy) return;
    if (selected.includes(tag)) {
      onChange(selected.filter((item) => item !== tag));
    } else if (!full) {
      onChange([...selected, tag]);
    }
  }

  function onPanelKeyDown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePanel(true);
      return;
    }
    const items = [...(listRef.current?.querySelectorAll('[role="option"]:not(:disabled)') || [])];
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[idx < 0 ? 0 : (idx + 1) % items.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (idx <= 0) searchRef.current?.focus();
      else items[idx - 1]?.focus();
    }
  }

  async function create() {
    if (!value.trim() || busy || full) return;
    if (await onCreate(value)) {
      setValue('');
      setCreating(false);
    }
  }

  const triggerText = selected.length
    ? '已选 ' + selected.length + ' 个标签 · 选择或搜索'
    : catalog.length ? '选择或搜索已有标签' : '暂无已有标签';

  return <fieldset className="pl-tag-picker">
    <legend>标签</legend>
    {selected.length > 0 && <div className="pl-selected-tags">
      {selected.map((tag) => <button type="button" key={tag} disabled={busy} aria-label={'移除标签 ' + tag}
        title={'移除标签 ' + tag} onClick={() => onChange(selected.filter((item) => item !== tag))}>{tag}<span aria-hidden="true">×</span></button>)}
    </div>}
    <div className="pl-tag-controls">
      <div className="pl-tag-menu-wrap" ref={wrapRef}>
        <button ref={triggerRef} type="button" className="pl-tag-menu-trigger" disabled={busy || !catalog.length}
          aria-haspopup="listbox" aria-expanded={open} aria-controls="pl-existing-tag-listbox"
          onClick={() => setOpen((current) => !current)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' && !busy && catalog.length) {
              event.preventDefault();
              setOpen(true);
            } else if (event.key === 'Escape' && open) {
              event.preventDefault();
              event.stopPropagation();
              closePanel(true);
            }
          }}>
          <span>{triggerText}</span>
          <span className="pl-menu-caret" aria-hidden="true" />
        </button>
        {open && <div ref={panelRef} popover="auto" className="pl-tag-combobox" onKeyDown={onPanelKeyDown}
          onToggle={(event) => { if (event.newState === 'closed') closePanel(); }}>
          <input ref={searchRef} type="search" className="pl-tag-search" value={filter}
            role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="pl-existing-tag-listbox"
            aria-label="搜索已有标签" placeholder="搜索标签…"
            onChange={(event) => setFilter(event.target.value)} />
          <div id="pl-existing-tag-listbox" ref={listRef} className="pl-tag-listbox" role="listbox"
            aria-label="已有标签" aria-multiselectable="true">
            {filtered.length > 0 ? filtered.map((tag) => {
              const checked = selected.includes(tag);
              const disabled = busy || (!checked && full);
              return <button key={tag} type="button" role="option" aria-selected={checked} disabled={disabled}
                className="pl-tag-option" onClick={() => toggleTag(tag)}>
                <input type="checkbox" tabIndex={-1} aria-hidden="true" checked={checked} readOnly />
                <span>{tag}</span>
              </button>;
            }) : <EmptyState size="menu" live title={'没有匹配「' + filter.trim() + '」的标签'} />}
          </div>
        </div>}
      </div>
      <button type="button" disabled={busy || full} aria-expanded={creating} onClick={() => setCreating(!creating)}>
        <Icon name="tagPlus" />创建标签
      </button>
    </div>
    {creating && <div className="pl-tag-controls">
      <input aria-label="标签名称" placeholder="标签名称" maxLength={48} value={value} autoFocus
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void create();
        }} />
      <button type="button" className="pl-primary" disabled={busy || !value.trim() || full} onClick={create}>添加</button>
    </div>}
  </fieldset>;
}

function categoryTree(categories) {
  const children = new Map();
  for (const item of categories) {
    const group = children.get(item.parent) || [];
    group.push(item);
    children.set(item.parent, group);
  }
  function walk(parent, depth, path) {
    return (children.get(parent) || []).flatMap((item) => {
      const fullPath = path ? path + ' / ' + item.name : item.name;
      return [{ ...item, depth, path: fullPath, hasChildren: children.has(item.id) },
        ...walk(item.id, depth + 1, fullPath)];
    });
  }
  return walk(null, 0, '');
}

function CategoryMenu({ entry, dismiss, create, remove }) {
  const menu = useRef(null);
  useLayoutEffect(() => {
    const node = menu.current;
    node.showPopover({ source: entry.trigger });
    const unwatch = watchFloatingSurface(node, entry.trigger, { point: entry, dismiss: () => {
      if (node.matches(':popover-open')) node.hidePopover();
    } });
    node.querySelector('button').focus({ preventScroll: true });
    return () => { unwatch(); if (node.matches(':popover-open')) node.hidePopover(); };
  }, [entry]);

  function close() {
    menu.current.hidePopover();
    entry.trigger.focus({ preventScroll: true });
    dismiss(entry);
  }

  return <div ref={menu} popover="auto" role="menu" aria-label={entry.category.name + '的分类操作'}
    className="pl-category-menu" onToggle={(event) => {
      if (!event.currentTarget.matches(':popover-open')) dismiss(entry);
    }} onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const buttons = [...menu.current.querySelectorAll('button')];
      const current = buttons.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (current + buttons.length + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length;
      buttons[next].focus({ preventScroll: true });
    }}>
    <button type="button" role="menuitem" onClick={() => { close(); create(entry.category); }}>
      <Icon name="folderPlus" />新建子分类
    </button>
    <button type="button" role="menuitem" className="pl-remove-category" onClick={() => { close(); remove(entry.category); }}>
      移除分类
    </button>
  </div>;
}

function LibraryDialog({ title, cancel, submit, busy, issue, children, action = '保存', destructive, paper, editing, onEdit, onRead, onDismiss, tone = '', cover, categoryEditor }) {
  const ref = useRef(null);
  const editButton = useRef(null);
  const wasEditing = useRef(false);
  const stopMotion = useRef(null);
  const closing = useRef(false);
  const backdropPointer = useRef(null);
  const hasPaper = Boolean(paper);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    if (hasPaper) document.dispatchEvent(new CustomEvent('reader-glass-sync', { detail: dialog }));
    if (cover) stopMotion.current = animateCoverTransition(dialog, cover);
    return () => {
      stopMotion.current?.();
      stopMotion.current = null;
      if (dialog.open) dialog.close();
    };
  }, [cover, hasPaper]);
  useLayoutEffect(() => {
    if (wasEditing.current && !editing) editButton.current?.focus({ preventScroll: true });
    wasEditing.current = editing;
  }, [editing]);
  function dismiss() {
    if (busy || closing.current) return;
    if (!hasPaper) { cancel(); return; }
    closing.current = true;
    stopMotion.current = animateCoverTransition(ref.current, cover, { onClosed: onDismiss, interrupt: stopMotion.current });
  }
  function onBackdrop(event) {
    if (!hasPaper || event.currentTarget !== event.target) return false;
    const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect();
    return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
  }
  const footer = <footer>
    <button type="button" disabled={busy} onClick={editing ? cancel : dismiss}>{paper && !editing ? '关闭' : '取消'}</button>
    {paper && !editing ? <>
      <button ref={editButton} type="button" disabled={busy} onClick={onEdit}>编辑</button>
      <button type="button" disabled={busy} className="pl-primary" onClick={onRead}>打开论文</button>
    </> : <button type="submit" disabled={busy} className={destructive ? 'pl-danger' : 'pl-primary'}>{action}</button>}
  </footer>;
  const error = issue && <p className="pl-error" role="alert">{issue}</p>;
  return <dialog ref={ref} className={'pl-dialog' + (paper ? ' is-details' : '') + (categoryEditor ? ' is-category-editor' : '') + tone} aria-label={title}
    style={cover ? { '--pl-preview-ratio': cover.box.width / cover.box.height } : undefined}
    onCancel={(event) => { event.preventDefault(); dismiss(); }}
    onPointerDown={(event) => { backdropPointer.current = event.button === 0 && onBackdrop(event) ? event.pointerId : null; }}
    onPointerCancel={() => { backdropPointer.current = null; }}
    onClick={(event) => {
      const startedOutside = backdropPointer.current !== null;
      backdropPointer.current = null;
      if (startedOutside && onBackdrop(event)) dismiss();
    }}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <form onSubmit={submit}>
      {paper ? <>
        <PaperPreview paper={paper} initialSrc={cover?.src} />
        <div className="pl-details-summary">
          <h2 className="pl-detail-title">{editing ? '编辑论文信息' : paperTitle(paper)}</h2>
          <div key={editing ? 'edit' : 'view'} className="pl-details-fields">{children}{error}</div>
          {footer}
        </div>
      </> : <><h2>{title}</h2><div className="pl-dialog-body">{children}{error}</div>{footer}</>}
    </form>
  </dialog>;
}

export function PaperLibrary({
  onOpen, onNoteSource, onOpenFile, onSettings, version, availableUpdate, updateState, onOpenUpdate, readerError, tone, sunlitAura, glassEnabled = true, bingMarket = 'zh-CN',
  desktop = readerDesktop, api = defaultApi, notesApi, translateText = defaultTranslateText,
  renderCover = renderPaperCover, indexMetadata = indexPaper,
}) {
  const [data, setData] = useState(empty);
  const [indexedPages, setIndexedPages] = useState(() => new Map());
  const indexedPapers = useRef(new Set());
  const [scope, setScope] = useState(() => localStorage.getItem('elr.library-scope') || 'all');
  const [layout, setLayout] = useState(() => localStorage.getItem('elr.library-view') === 'table' ? 'table' : 'list');
  const [gallery, setGallery] = useState(() => localStorage.getItem('elr.library-gallery') === 'true');
  useEffect(() => {
    if (gallery && data.papers.length) void ensurePdfJs().catch(() => {});
  }, [gallery, data.papers.length]);
  const [coverWidth, setCoverWidth] = useState(() => {
    const saved = Number(localStorage.getItem('elr.library-cover-width'));
    return saved >= 128 && saved <= 340 ? saved : 176;
  });
  const [collapsed, setCollapsed] = useState(new Set());
  const [query, setQuery] = useState('');
  const [tag, setTag] = useState('');
  const [status, setStatus] = useState('');
  const [sort, setSort] = useState('recent');
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(new Set());
  const operationButton = useRef(null);
  const restoreOperationFocus = useRef(false);
  useLayoutEffect(() => {
    if (!selecting && restoreOperationFocus.current) {
      restoreOperationFocus.current = false;
      operationButton.current?.focus({ preventScroll: true });
    }
  }, [selecting]);
  const resultsNode = useRef(null);
  const beforeSidebarToggle = useRef(null);
  const main = useRef(null);
  const [wide, setWide] = useState(false);
  const [sidebarPreference, setSidebarPreference] = useState(() => readStore('library-reading-sidebar', {}));
  useLayoutEffect(() => {
    if (!main.current) return;
    const key = main.current;
    const measure = () => setWide(key.clientWidth >= 900);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(key);
    return () => observer.disconnect();
  }, [scope]);
  const [editor, setEditor] = useState(null);
  const [categoryMenu, setCategoryMenu] = useState(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState('loading');
  const [drop, setDrop] = useState(null);
  const inFlight = useRef(false);
  const alive = useRef(false);
  const loading = useRef(null);

  function loadPaperLibrary() {
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    const { signal } = controller;
    setBusy('loading');
    setLoadFailed(false);
    setError('');
    desktop.library((first) => {
      if (alive.current && !signal.aborted) setData(first);
    }, signal).then((value) => {
      if (alive.current && !signal.aborted) {
        setData(value);
        setLoadFailed(false);
      }
    }).catch(() => {
      if (alive.current && !signal.aborted) setLoadFailed(true);
    }).finally(() => {
      if (alive.current && !signal.aborted) setBusy('');
    });
  }

  useEffect(() => {
    alive.current = true;
    loadPaperLibrary();
    return () => { alive.current = false; loading.current?.abort(); };
  }, []);
  useEffect(() => {
    // Preserve opportunistic metadata extraction without opening an entire large library.
    const pending = data.papers.slice(0, 12)
      .filter((paper) => (!paper.metadataIndexed || !paper.pageCount) && !indexedPapers.current.has(paper.id));
    if (!pending.length || busy === 'loading') return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      for (const { id } of pending) {
        if (signal.aborted) break;
        const result = await indexMetadata(id, signal).catch(() => null);
        if (signal.aborted) break;
        indexedPapers.current.add(id);
        if (result) {
          setIndexedPages((previous) => new Map(previous).set(id, result.pageCount));
          setData((previous) => ({ ...previous, papers: previous.papers.map((paper) => {
            if (paper.id !== id) return paper;
            const missing = Object.fromEntries(Object.entries(result).filter(([key]) => !paper[key]));
            return { ...paper, ...missing };
          }) }));
        }
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [data.papers, busy]);
  const bindGalleryZoom = useCallback((results) => {
    resultsNode.current = results;
    if (!results) return;
    if (!gallery) return () => { if (resultsNode.current === results) resultsNode.current = null; };
    const zoom = (event) => {
      if ((!event.ctrlKey && !event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
      const step = Math.round(Math.max(-120, Math.min(120, pixels)) / 4);
      setCoverWidth((width) => Math.max(128, Math.min(340, width - (step || Math.sign(pixels)))));
    };
    results.addEventListener('wheel', zoom, { passive: false });
    return () => {
      results.removeEventListener('wheel', zoom);
      if (resultsNode.current === results) resultsNode.current = null;
    };
  }, [gallery]);
  useEffect(() => { localStorage.setItem('elr.library-cover-width', String(coverWidth)); }, [coverWidth]);
  const categories = useMemo(() => categoryTree(data.categories), [data.categories]);
  const categoryById = useMemo(() => new Map(categories.map((item) => [item.id, item])), [categories]);
  const active = categoryById.get(scope);
  const current = active?.id || (Object.hasOwn(scopes, scope) ? scope : 'all');
  const categoryCount = (category) => data.papers.filter((paper) => paper.category === category.id).length;
  const paperStatus = (paper) => readingProgress(paper, indexedPages).status;
  const recentCount = data.papers.filter((paper) => paper.opened).length;
  const rootCount = current === 'uncategorized' ? data.papers.filter((paper) => !paper.category).length
    : current === 'recent' ? recentCount : data.papers.length;
  const tags = useMemo(() => data.tags.slice().sort((a, b) => a.localeCompare(b, 'zh-CN')), [data.tags]);
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
  const rows = data.papers.filter((paper) => {
    if (current === 'recent' && !paper.opened) return false;
    if (current === 'uncategorized' && paper.category) return false;
    if (active && paper.category !== active.id) return false;
    if (tag && !paper.tags?.includes(tag)) return false;
    if (status && paperStatus(paper) !== status) return false;
    const text = normalize([paperTitle(paper), paper.name, paper.authors, paper.venue, paper.year, paper.doi, paper.arxiv,
      ...(paper.tags || [])].join(' '));
    return terms.every((term) => text.includes(term));
  }).sort((a, b) => {
    if (sort === 'title') return paperTitle(a).localeCompare(paperTitle(b), 'zh-CN');
    if (sort === 'year') return (Number(b.year) || 0) - (Number(a.year) || 0) || b.touched - a.touched;
    return (b.opened || 0) - (a.opened || 0) || b.touched - a.touched;
  });
  const visible = current === 'recent' ? rows.slice(0, 20) : rows;
  const picked = visible.filter((paper) => selected.has(paper.id)).map((paper) => paper.id);
  const title = active?.name || scopes[current];
  const nextLayout = layout === 'list' ? 'table' : 'list';

  function navigate(key) {
    setScope(key);
    localStorage.setItem('elr.library-scope', key);
    setSelected(new Set());
  }

  function showGallery(enabled) {
    setGallery(enabled);
    localStorage.setItem('elr.library-gallery', String(enabled));
  }

  function selectViewMode(mode) {
    if (mode === 'gallery') {
      if (gallery) return;
      showGallery(true);
      return;
    }
    if (!gallery && layout === mode) return;
    if (gallery) {
      setGallery(false);
      localStorage.setItem('elr.library-gallery', 'false');
    }
    if (layout !== mode) {
      setLayout(mode);
      localStorage.setItem('elr.library-view', mode);
    }
  }

  async function mutate(action, after, label = 'save') {
    if (inFlight.current || busy === 'loading') return;
    inFlight.current = true;
    setBusy(label);
    setError('');
    setNotice('');
    try {
      const result = await action();
      const next = await desktop.library();
      if (alive.current) {
        setData(next);
        after?.(result);
      }
      return result;
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy('');
    }
  }

  function importFiles(files, category) {
    const pdfs = files && [...files].filter((file) => /\.pdf$/i.test(file.name) || file.type === 'application/pdf');
    if (pdfs && !pdfs.length) { setError('请选择 PDF 文件。'); return; }
    void mutate(() => pdfs ? api.dropLibraryPapers(pdfs, category) : api.chooseLibraryFolder(category), (result) => {
      if (result.count) setNotice('已收录 ' + result.count + ' 篇论文。');
      else if (result.empty) setNotice('此文件夹内没有 PDF 文件。');
      if (result.errors.length) setError(result.errors.join('；'));
    }, 'import');
  }

  function dragOver(event, key) {
    const { types } = event.dataTransfer;
    if (!types.includes('Files') && !(key && types.includes(paperMime))) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = types.includes(paperMime) ? 'move' : 'copy';
    setDrop(key || 'all');
  }

  function acceptDrop(event, key) {
    if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.types.includes(paperMime)) return;
    event.preventDefault();
    event.stopPropagation();
    setDrop(null);
    if (event.dataTransfer.files.length) importFiles(event.dataTransfer.files, key === 'uncategorized' ? null : key);
    else if (key) {
      const ids = event.dataTransfer.getData(paperMime).split(',').filter(Boolean);
      if (ids.length) void mutate(() => api.classifyPapers(ids, key === 'uncategorized' ? null : key), () => setSelected(new Set()));
    }
  }

  function startDrag(event, paper) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(paperMime, (selected.has(paper.id) ? picked : [paper.id]).join(','));
  }

  function togglePaper(id) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function finishSelection() {
    restoreOperationFocus.current = true;
    setSelecting(false);
    setSelected(new Set());
  }

  const paperSelection = (paper) => ({
    'data-paper-selected': selecting && selected.has(paper.id) ? '' : undefined,
    draggable: true,
    onDragStart: (event) => startDrag(event, paper),
    onClickCapture: selecting ? (event) => {
      if (event.target.matches('.pl-paper-check')) return;
      event.preventDefault();
      event.stopPropagation();
      togglePaper(paper.id);
    } : undefined,
  });

  const rememberAbstractTranslation = React.useCallback((id, translation) => {
    if (!alive.current) return;
    setData((previous) => ({ ...previous, papers: previous.papers.map((paper) =>
      paper.id === id && paper.abstract === translation.source ? { ...paper, abstractTranslation: translation } : paper) }));
  }, []);

  const detailPaper = editor?.kind === 'details'
    ? data.papers.find(({ id }) => id === editor.paper.id) || editor.paper : null;

  function showEditor(value) {
    setError('');
    setEditor(value);
  }

  function endEditing() {
    setError('');
    setEditor((previous) => previous?.kind === 'details' ? { ...previous, editing: false, tags: undefined } : previous);
  }

  function updateDetailTags(tags) {
    setEditor((previous) => previous?.kind === 'details' ? { ...previous, tags } : previous);
  }

  function createTag(name) {
    return mutate(() => api.createPaperTag(name), (tag) => updateDetailTags([...new Set([...editor.tags, tag])]));
  }

  function removeFromCategory() {
    void mutate(() => api.removePapersFromCategory(picked, active.id), () => {
      setSelected(new Set());
      setNotice('已移出 ' + picked.length + ' 篇论文。');
    });
  }

  function removeCategory(category, remember = false) {
    let isCurrentBranch = false;
    for (let item = active; item; item = categoryById.get(item.parent)) {
      if (item.id === category.id) { isCurrentBranch = true; break; }
    }
    void mutate(() => api.removePaperCategory(category.id), () => {
      if (remember) writeStore(skipCategoryRemovalKey, true);
      if (isCurrentBranch) navigate(category.parent || 'uncategorized');
      setEditor(null);
    });
  }

  function requestCategoryRemoval(category) {
    if (readStore(skipCategoryRemovalKey, false)) removeCategory(category);
    else showEditor({ kind: 'remove', category });
  }

  function submit(event) {
    event.preventDefault();
    if (editor.kind === 'details' && !editor.editing) return;
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (editor.kind === 'details') {
      const initial = { ...editor.paper, title: paperTitle(editor.paper) };
      const changed = Object.fromEntries(Object.entries(values).filter(([key, value]) => key === 'status' || value !== (initial[key] || '')));
      void mutate(() => api.updatePaperDetails(editor.paper.id, { ...changed, tags: editor.tags }), endEditing);
      return;
    }
    if (editor.kind === 'move') {
      void mutate(() => api.classifyPapers(editor.ids, values.category || null), () => {
        setSelected(new Set());
        setEditor(null);
      });
      return;
    }
    if (editor.kind === 'remove') {
      removeCategory(editor.category, values.skipCategoryRemoval === 'on');
      return;
    }
    void mutate(() => api.savePaperCategory({
      id: editor.category?.id, name: values.name, parent: values.parent || null,
    }), (id) => {
      setCollapsed(new Set());
      navigate(id);
      setEditor(null);
    });
  }

  const categoryOptions = (parentOnly = false) => categories.filter((item) => {
    if (!parentOnly) return true;
    const edited = editor?.category?.id;
    for (let node = item; node; node = categoryById.get(node.parent)) if (node.id === edited) return false;
    return true;
  }).map((item) => <option key={item.id} value={item.id}>{item.path}</option>);
  const isHidden = (item) => {
    for (let parent = categoryById.get(item.parent); parent; parent = categoryById.get(parent.parent)) {
      if (collapsed.has(parent.id)) return true;
    }
    return false;
  };
  function openCategoryMenu(event, category, keyboard) {
    event.preventDefault();
    event.stopPropagation();
    if (busy || editor) return;
    const trigger = event.currentTarget.querySelector('.pl-nav-button');
    const rect = trigger.getBoundingClientRect();
    setCategoryMenu({ category, trigger, x: keyboard ? rect.left : event.clientX, y: keyboard ? rect.bottom : event.clientY });
  }
  const link = (key, name, icon, count, depth = 0, expandable = false) => <div key={key}
    className={'pl-nav-row' + (drop === key ? ' is-drop' : '')}
    style={{ '--pl-depth': Math.min(depth, 8) }}
    onContextMenu={icon === 'folder' ? (event) => openCategoryMenu(event, categoryById.get(key), event.clientX === 0 && event.clientY === 0) : undefined}
    onKeyDown={icon === 'folder' ? (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openCategoryMenu(event, categoryById.get(key), true);
    } : undefined}
    onDragOver={(event) => dragOver(event, ['all', 'recent'].includes(key) ? null : key)}
    onDrop={(event) => {
      if (key === 'all' || key === 'recent') {
        if (event.dataTransfer.types.includes('Files')) acceptDrop(event, null);
      } else acceptDrop(event, key);
    }}>
    {expandable && <button type="button" className="pl-expand"
      aria-expanded={!collapsed.has(key)} aria-label={(collapsed.has(key) ? '展开 ' : '收起 ') + name}
      onClick={() => setCollapsed((previous) => {
        const next = new Set(previous);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
      })} />}
    <button type="button" className="pl-nav-button" aria-current={current === key ? 'page' : undefined} aria-haspopup={icon === 'folder' ? 'menu' : undefined}
      onClick={() => navigate(key)} title={name}>
      <Icon name={expandable && !collapsed.has(key) ? 'folderOpen' : icon} /><span>{name}</span>{count != null && <small>{count}</small>}
    </button>
  </div>;

  const tagButtons = (paper) => (paper.tags || []).slice(0, 6).map((value) => <button type="button" key={value}
    className="pl-tag" title={value} inert={selecting} onClick={() => setTag(value)}>{value}</button>);
  const showPaperDetails = (paper, event) => {
    const image = event.currentTarget.closest('.pl-gallery li')?.querySelector('.pl-cover > img');
    const box = fittedImageRect(image, image?.closest('.pl-results'));
    showEditor({ kind: 'details', paper, cover: box ? { box, image, src: image.currentSrc || image.src } : undefined });
  };
  const openTitle = (paper) => <button type="button" className="pl-paper-title" inert={selecting} onClick={() => onOpen(paper)}
    title={paperTitle(paper)}>{paperTitle(paper)}</button>;
  const selectPaper = (paper) => <input type="checkbox" className="pl-paper-check" checked={selected.has(paper.id)}
    aria-label={'选择 ' + paperTitle(paper)} onChange={() => togglePaper(paper.id)} />;
  const details = (paper) => <button type="button" className="pl-plain pl-quiet" title="论文详情" inert={selecting}
    aria-label={'查看详情 ' + paperTitle(paper)} onClick={(event) => showPaperDetails(paper, event)}>详情</button>;

  const sidebarEligible = current === 'all' && !loadFailed && busy !== 'loading';
  const widthKey = wide ? 'wide' : 'narrow';
  const sidebarOpen = sidebarEligible && (sidebarPreference?.[widthKey] ?? wide);
  const resume = useMemo(() => continueReading(data.papers, paper => readingProgress(paper, indexedPages)), [data.papers, indexedPages]);
  const quickPicks = useMemo(() => {
    if (!resume) return [];
    return data.papers
      .filter((paper) => paper.id !== resume.paper.id)
      .sort((a, b) => (Boolean(b.opened) - Boolean(a.opened))
        || (a.opened ? (b.opened || 0) - (a.opened || 0) : (b.touched || 0) - (a.touched || 0)))
      .slice(0, 2)
      .map((paper) => ({ paper, ...readingProgress(paper, indexedPages) }));
  }, [data.papers, resume, indexedPages]);
  const showSpotlight = current === 'all' && !loadFailed && busy !== 'loading' && Boolean(resume);
  useLayoutEffect(() => {
    const results = resultsNode.current;
    if (results && beforeSidebarToggle.current != null) {
      results.scrollTop = beforeSidebarToggle.current;
      beforeSidebarToggle.current = null;
    }
  }, [sidebarOpen]);
  function toggleSidebar() {
    beforeSidebarToggle.current = resultsNode.current?.scrollTop;
    const preference = { ...sidebarPreference, [widthKey]: !sidebarOpen };
    setSidebarPreference(preference);
    writeStore('library-reading-sidebar', preference);
  }

  return <div className={'pl-home' + (drop === 'all' ? ' is-drop' : '')} data-library-glass={glassEnabled ? 'on' : 'off'}
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !selecting || editor) return;
      event.preventDefault();
      event.stopPropagation();
      finishSelection();
    }}
    onDragOver={(event) => dragOver(event, null)}
    onDrop={(event) => { if (event.dataTransfer.types.includes('Files')) acceptDrop(event, active?.id || null); }}
    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDrop(null); }}
    onDragEnd={() => setDrop(null)}>
    {tone?.trim() === 'elr-tone-prism-dark' && <div className="polar-night__backdrop" aria-hidden="true">
      {[1, 2, 3].map((band) => <span key={band} className={'polar-night__band is-' + band} />)}
    </div>}
    {sunlitAura && <div className="elr-sunlit-aura" aria-hidden="true">
      {[1, 2, 3].map((id) => <span key={id} className={'elr-sunlit-aura-orb is-' + id} />)}
    </div>}
    <aside className="pl-sidebar" aria-label="论文分类">
      <div className="pl-brand">
        <img src={appIcon} alt="" width={29} height={29} />
        <span className="pl-wordmark" role="img" aria-label="CoReader" style={{ maskImage: 'url("' + wordmark + '")' }} />
      </div>
      <nav aria-label="论文视图">
        {link('all', scopes.all, 'all', data.papers.length)}
        {link('recent', scopes.recent, 'recent', recentCount)}
        <div className="pl-nav-row"><button type="button" className="pl-nav-button"
          aria-current={current === 'notes' ? 'page' : undefined} onClick={() => navigate('notes')}>
          <Icon name="paper" /><span>全局笔记</span>
        </button></div>
        {link('uncategorized', scopes.uncategorized, 'uncategorized', data.papers.filter((paper) => !paper.category).length)}
      </nav>
      <div className="pl-section-heading"><span>分类</span><button type="button" className="pl-icon" title="新建分类"
        aria-label="新建分类" onClick={() => showEditor({ kind: 'category' })}><Icon name="folderPlus" /></button></div>
      <nav className="pl-folders" aria-label="自定义分类">
        {categories.filter((item) => !isHidden(item)).map((item) => link(item.id, item.name,
          'folder', categoryCount(item), item.depth, item.hasChildren))}
      </nav>
      <footer className="pl-sidebar-footer">
        <div className="pl-sidebar-actions" role="group" aria-label="导入论文">
          <button type="button" className="pl-sidebar-secondary" onClick={onOpenFile}>打开 PDF</button>
          <button type="button" className="pl-primary" disabled={Boolean(busy)} onClick={() => importFiles(null, active?.id || null)}>
            <Icon name="folderOpen" />{busy === 'import' ? '导入中…' : '从文件夹导入'}
          </button>
        </div>
        <div className="pl-sidebar-utility">
          <button type="button" className="pl-quiet pl-settings-btn" onClick={onSettings}><Icon name="settings" /><span>设置</span></button>
          {availableUpdate?.version ? (
            <button type="button" className="pl-update-badge"
              title={'发现新版本 v' + availableUpdate.version + '，点击查看更新详情'}
              onClick={() => (onOpenUpdate ? onOpenUpdate() : api.openLink(availableUpdate.url))}>
              {updateState?.stage === 'installing'
                ? '正在安装更新…'
                : updateState?.stage === 'downloading'
                  ? (updateState.progress?.total > 0 ? <>正在下载 <span className="stable-percent">{updateState.progress.percent}%</span></> : '正在下载更新…')
                  : `有新版本 v${availableUpdate.version}`}
            </button>
          ) : (
            version && <span className="pl-version" title="当前版本">v{version}</span>
          )}
        </div>
      </footer>
    </aside>
    <div ref={main} className="pl-stage" data-sidebar={current === 'notes' ? 'closed' : (sidebarOpen ? (wide ? 'side' : 'inline') : 'closed')}>
    {current === 'notes' ? <section className="pl-main pl-notes-main" aria-label="全局笔记">
      <header className="pl-masthead"><div className="pl-title"><h1>全局笔记</h1></div></header>
      <NotesPanel notes={notesApi} globalOnly onSource={onNoteSource} />
    </section> : <>
      <div className="pl-center-column">
      {showSpotlight && <ResumeSpotlight
        continuePaper={resume}
        cover={<PaperCover key={resume.paper.id} paper={resume.paper} onOpen={onOpen} renderCover={renderCover} />}
        progress={readingProgress(resume.paper, indexedPages).percent != null
          ? <ReadingProgress paper={resume.paper} indexedPages={indexedPages} /> : null}
        quickPicks={quickPicks}
        titleFor={paperTitle}
        onOpen={onOpen}
      />}
      <section className="pl-main pl-paper-main" aria-label={title}>
      <header className="pl-masthead">
        <div className="pl-title"><h1 title={active?.path}>{title}</h1><span>{active ? categoryCount(active) : rootCount} 篇</span></div>
        <div className="pl-head-actions">
          {active && <button type="button" className="pl-manage-category"
            onClick={() => showEditor({ kind: 'category', category: active })}>管理分类</button>}
          <div className="pl-views" role="group" aria-label="论文显示方式">
            <button type="button" className="pl-view-button" aria-pressed={!gallery && layout === 'list'}
              onClick={(event) => selectViewMode('list', !event.detail)}>
              <Icon name="list" />列表
            </button>
            <button type="button" className="pl-view-button" aria-pressed={!gallery && layout === 'table'}
              onClick={(event) => selectViewMode('table', !event.detail)}>
              <Icon name="table" />表格
            </button>
            <button type="button" className="pl-view-button" aria-pressed={gallery} title="平铺显示论文首页"
              onClick={(event) => selectViewMode('gallery', !event.detail)}>
              <Icon name="gallery" />视图
            </button>
          </div>
          {sidebarEligible && <button type="button" className="pl-reading-toggle" aria-controls="pl-reading-sidebar"
            aria-expanded={sidebarOpen} title={sidebarOpen ? '收起阅读侧栏' : '展开阅读侧栏'} onClick={toggleSidebar}>
            <Icon name="sidebar" /><span>{sidebarOpen ? '收起侧栏' : '阅读侧栏'}</span>
          </button>}
        </div>
      </header>
      {!selecting ? (
        <div className="pl-controls">
          <div className="pl-filters">
            <label className="pl-search"><Icon name="search" /><input type="search" aria-label="搜索论文" placeholder="搜索标题、作者、标签…"
              value={query} onChange={(event) => setQuery(event.target.value)} /></label>
            <div className="pl-filter-group">
              <div className="pl-filter-select">
                <select aria-label="标签筛选" value={tag} onChange={(event) => setTag(event.target.value)}>
                  <option value="">全部标签</option>{tags.map((value) => <option key={value}>{value}</option>)}
                </select>
              </div>
              <div className="pl-filter-select">
                <select aria-label="阅读状态" value={status} onChange={(event) => setStatus(event.target.value)}>
                  <option value="">全部状态</option>{Object.entries(statuses).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                </select>
              </div>
              <div className="pl-filter-select">
                <select aria-label="论文排序" value={sort} onChange={(event) => setSort(event.target.value)}>
                  <option value="recent">最近打开</option><option value="title">标题顺序</option><option value="year">年份倒序</option>
                </select>
              </div>
            </div>
          </div>
          <span className="pl-controls-divider" aria-hidden="true" />
          <button type="button" className="pl-operation" ref={operationButton} aria-pressed={false}
            disabled={busy === 'loading' || !visible.length} onClick={() => setSelecting(true)}>
            操作
          </button>
        </div>
      ) : (
        <div className="pl-controls is-selecting" role="toolbar" aria-label="批量操作">
          <div className="pl-selection-bar">
            <label className="pl-select-all">
              <input type="checkbox" checked={visible.length > 0 && picked.length === visible.length}
                ref={(node) => { if (node) node.indeterminate = picked.length > 0 && picked.length !== visible.length; }}
                onChange={(event) => setSelected(new Set(event.target.checked ? visible.map((paper) => paper.id) : []))} />
              <span>全选</span>
            </label>
            <span className="pl-selection-count" aria-live="polite">已选 {picked.length} 篇</span>
            <div className="pl-selection-actions">
              <button type="button" className="pl-selection-action" disabled={Boolean(busy) || !picked.length}
                onClick={() => showEditor({ kind: 'move', ids: picked })}>分类到…</button>
              {active && <button type="button" className="pl-selection-action" disabled={Boolean(busy) || !picked.length}
                onClick={removeFromCategory}>移出分类</button>}
              <button type="button" className="pl-operation pl-primary" ref={operationButton} aria-pressed={true}
                onClick={finishSelection}>完成</button>
            </div>
          </div>
        </div>
      )}
      {(notice || (error && !editor) || readerError) && <div className="pl-feedback-slot">
        {notice && <div className="pl-feedback" role="status">{notice}</div>}
        {(error && !editor || readerError) && <div className="pl-error pl-feedback" role="alert">{error && !editor ? error : readerError}</div>}
      </div>}
      <div className="pl-results" ref={bindGalleryZoom} tabIndex={-1} data-pl-selecting={selecting ? '' : undefined}>
        {busy === 'loading' && visible.length === 0 ? (
          <EmptySkeleton variant="library" rows={5} label="正在读取论文库…" />
        ) : loadFailed && visible.length === 0 ? (
          <EmptyState
            size="page"
            icon="alert"
            title="无法读取论文库"
            description="本地文献库暂时无法访问，原有论文文件未受影响。"
            primaryAction={{ label: '重试', variant: 'secondary', retry: true, spinning: busy === 'loading', onClick: loadPaperLibrary }}
          />
        ) : visible.length === 0 ? (query || tag || status ? (
          <EmptyState
            size="page"
            wireframe="search"
            live
            title={query.trim() ? '没有匹配「' + query.trim() + '」的论文' : '当前筛选下没有论文'}
            description="检查关键词拼写，或清除筛选条件查看全部论文。"
            primaryAction={{
              label: query.trim() && !tag && !status ? '清除搜索' : '清除筛选',
              variant: 'secondary',
              onClick: () => { setQuery(''); setTag(''); setStatus(''); },
            }}
            secondaryAction={active ? { label: '搜索全部论文', variant: 'ghost', onClick: () => selectScope('all') } : undefined}
          />
        ) : (
          <EmptyState
            size="page"
            wireframe="library"
            title={active ? '此分类还没有论文' : '还没有收录论文'}
            description={'将 PDF 拖到这里，或点击下方按钮导入第一篇文献' + (active ? '到当前分类' : '') + '。'}
            primaryAction={{ label: '导入 PDF', onClick: onOpenFile }}
            secondaryAction={{ label: '导入文件夹', variant: 'secondary', onClick: () => importFiles(null, active?.id || null) }}
          />
        )) : gallery ? <ul className="pl-gallery" style={{ '--pl-cover-width': coverWidth + 'px' }}>
          {visible.map((paper) => <li key={paper.id} {...paperSelection(paper)}>
            {selecting && selectPaper(paper)}
            <PaperCover paper={paper} onOpen={onOpen} selecting={selecting} renderCover={renderCover} />
            <div className="pl-gallery-caption">
              {openTitle(paper)}
              <div className="pl-gallery-actions">
                <ReadingProgress paper={paper} indexedPages={indexedPages} />
                {details(paper)}
              </div>
            </div>
          </li>)}
        </ul> : layout === 'list' ? <ul className="pl-list">
          {visible.map((paper) => <li key={paper.id} {...paperSelection(paper)}>
            {selecting && selectPaper(paper)}
            <div className="pl-document-icon"><Icon name="paper" /></div>
            <div className="pl-paper-copy">
              {openTitle(paper)}
              <div className="pl-meta">{[paper.year, paper.venue, categoryById.get(paper.category)?.path]
                .filter(Boolean).join(' · ') || paper.name}<span className="pl-note-count"> · {paper.noteCount ?? 0} 条笔记</span></div>
              {paper.tags?.length > 0 && <div className="pl-tags">{tagButtons(paper)}</div>}
            </div>
            <div className="pl-row-aside">
              <ReadingProgress paper={paper} indexedPages={indexedPages} />
              <span className={'pl-state is-' + paperStatus(paper)}>{statuses[paperStatus(paper)]}</span>
              {details(paper)}
            </div>
          </li>)}
        </ul> : <table className="pl-table">
          <colgroup>
            {selecting && <col className="pl-col-select" />}<col className="pl-col-title" /><col className="pl-col-authors" />
            <col className="pl-col-year" /><col className="pl-col-category" /><col className="pl-col-tags" />
            <col className="pl-col-status" /><col className="pl-col-progress" /><col className="pl-col-notes" /><col className="pl-col-actions" />
          </colgroup>
          <thead><tr>{selecting && <th aria-label="选择" />}<th><button type="button" onClick={() => setSort('title')}>标题</button></th>
            <th>作者</th><th><button type="button" onClick={() => setSort('year')}>年份</button></th>
            <th>分类</th><th>标签</th><th>状态</th><th>进度</th><th className="pl-note-count">笔记</th><th aria-label="操作" /></tr></thead>
          <tbody>{visible.map((paper) => <tr key={paper.id} {...paperSelection(paper)}>
            {selecting && <td>{selectPaper(paper)}</td>}<td>{openTitle(paper)}</td>
            <td><span className="pl-table-authors" title={paper.authors || undefined}>{paper.authors || '—'}</span></td>
            <td className="pl-paper-year">{paper.year || '—'}</td>
            <td>{categoryById.get(paper.category)?.path || '—'}</td>
            <td>{paper.tags?.length ? paper.tags.join('；') : '—'}</td>
            <td className="pl-paper-status">{statuses[paperStatus(paper)]}</td>
            <td><ReadingProgress paper={paper} indexedPages={indexedPages} compact /></td>
            <td className="pl-note-count">{paper.noteCount ?? 0}</td>
            <td>{details(paper)}</td>
          </tr>)}</tbody>
        </table>}
      </div>
      </section>
      </div>
      {sidebarEligible && <LibraryReadingSidebar id="pl-reading-sidebar" active={sidebarOpen}
        desktop={desktop} papers={data.papers} titleFor={paperTitle} onOpen={onOpen} market={bingMarket} />}
    </>}
    </div>
    {categoryMenu && <CategoryMenu entry={categoryMenu}
      dismiss={(entry) => setCategoryMenu((open) => open === entry ? null : open)}
      create={(category) => showEditor({ kind: 'category', parent: category.id })} remove={requestCategoryRemoval} />}
    {editor && <LibraryDialog key={editor.kind + (editor.paper?.id || '')} tone={tone} busy={Boolean(busy)} categoryEditor={editor.kind === 'category'}
      paper={detailPaper} editing={editor.editing} cover={editor.cover} issue={error} submit={submit}
      onEdit={() => setEditor({ ...editor, paper: detailPaper, editing: true, tags: detailPaper.tags || [] })}
      onRead={() => { setEditor(null); onOpen(detailPaper); }}
      onDismiss={() => { setEditor(null); setError(''); }}
      cancel={() => { if (editor.editing) endEditing(); else { setEditor(null); setError(''); } }}
      title={editor.kind === 'details' ? '论文详情' : editor.kind === 'move' ? '分类论文' : editor.kind === 'remove' ? '移除分类'
        : editor.category ? '编辑分类' : '新建分类'}
      action={editor.kind === 'remove' ? '确认移除' : editor.kind === 'move' ? '确认分类' : '保存'}
      destructive={editor.kind === 'remove'}>
      {editor.kind === 'details' ? editor.editing ? <>
        <div className="pl-fields pl-title-fields">
          <label>标题<input name="title" maxLength={400} defaultValue={paperTitle(editor.paper)} autoFocus required /></label>
          <label>作者<input name="authors" maxLength={600} defaultValue={editor.paper.authors} /></label>
        </div>
        <div className="pl-fields pl-publication-fields">
          <label>出处<input name="venue" maxLength={240} defaultValue={editor.paper.venue} /></label>
          <label>年份<input name="year" maxLength={12} defaultValue={editor.paper.year} /></label>
          <label>状态{readingProgress(editor.paper, indexedPages).completed
            ? <><input value={statuses.read} readOnly /><input type="hidden" name="status" value="read" /></>
            : <select name="status" defaultValue={paperStatus(editor.paper)}>{Object.entries(statuses)
                .map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>}</label>
        </div>
        <div className="pl-fields">
          <label>DOI<input name="doi" maxLength={240} defaultValue={editor.paper.doi} /></label>
          <label>arXiv<input name="arxiv" maxLength={80} defaultValue={editor.paper.arxiv} /></label>
        </div>
        <PaperTagPicker catalog={tags} selected={editor.tags} onChange={updateDetailTags} onCreate={createTag} busy={Boolean(busy)} />
        <PaperAbstract paper={editor.paper} onSaved={rememberAbstractTranslation} editable api={api} translateText={translateText} />
      </> : <PaperInformation paper={detailPaper} status={statuses[paperStatus(detailPaper)]} onAbstractSaved={rememberAbstractTranslation} api={api} translateText={translateText} />
      : editor.kind === 'move' ? <>
        <label>将 {editor.ids.length} 篇论文分类到<select name="category" defaultValue={active?.id || ''} autoFocus>
          <option value="">未分类</option>{categoryOptions()}
        </select></label>
      </> : editor.kind === 'remove' ? <>
        <p>移除「{editor.category.name}」{editor.category.hasChildren ? '及其子分类' : ''}后，论文将归入「{categoryById.get(editor.category.parent)?.name || '未分类'}」，阅读记录会保留。</p>
        <label className="pl-category-removal-option"><input type="checkbox" name="skipCategoryRemoval" />不再提示</label>
      </>
        : <>
          <label>分类名称<input name="name" required maxLength={80} defaultValue={editor.category?.name} autoFocus /></label>
          <label>上级分类<select name="parent" defaultValue={editor.category?.parent || editor.parent || ''}>
            <option value="">顶级分类</option>{categoryOptions(true)}
          </select></label>
          {editor.category && <button type="button" className="pl-remove-category"
            onClick={() => requestCategoryRemoval(editor.category)}>移除分类…</button>}
        </>}
    </LibraryDialog>}
  </div>;
}
