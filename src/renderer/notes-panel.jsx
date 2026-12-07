import React, { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushNote, noteSaveCount, removeNote, subscribeNotes } from './note-drafts.mjs';
import { electronNotesDesktop } from './platform/reader-desktop.mjs';
import './notes-panel.css';

const NoteEditor = lazy(() => import('./note-editor.jsx'));
const noteViews = new Map();
const electronNotes = window.reader && electronNotesDesktop(window.reader);

export const NotesPanel = React.memo(function NotesPanel({ notes = electronNotes, paper = null, page, visible = true, globalOnly = false, onSource }) {
  const viewKey = globalOnly ? 'library' : paper || 'reader';
  const [view] = useState(() => {
    if (!noteViews.has(viewKey)) noteViews.set(viewKey, {
      global: globalOnly || !paper, selections: {}, scroll: {}, editorResume: { current: null },
    });
    return noteViews.get(viewKey);
  });
  const [global, setGlobal] = useState(view.global);
  const [selected, setSelected] = useState(view.selections[view.global] ?? null);
  const [editing, setEditing] = useState(Boolean(view.editing));
  const [list, setList] = useState(null);
  const [record, setRecord] = useState(null);
  const [reload, setReload] = useState(0);
  const [issue, setIssue] = useState('');
  const [creating, setCreating] = useState(false);
  const listRef = useRef(null);
  const newNoteButton = useRef(null);
  const [focusTitle, setFocusTitle] = useState(false);
  const [newNoteId, setNewNoteId] = useState(null);
  const saveCount = useSyncExternalStore(subscribeNotes, noteSaveCount);
  const scope = global ? null : paper;
  useEffect(() => {
    if (!visible) return;
    let active = true;
    notes.list(scope).then((items) => { if (active) setList(items); },
      (error) => { if (active) setIssue(error.message); });
    return () => { active = false; };
  }, [notes, scope, visible, reload, saveCount]);
  useEffect(() => {
    if (!selected || !visible) return;
    let active = true;
    notes.get(selected).then((note) => { if (active) setRecord(note); },
      (error) => { if (active) setIssue(error.message); });
    return () => { active = false; };
  }, [notes, selected, visible, reload]);
  useEffect(() => {
    if (!visible) return;
    const scrollTop = view.scroll[global] ?? 0;
    const frame = requestAnimationFrame(() => {
      const listElement = listRef.current;
      if (listElement?.clientHeight) listElement.scrollTop = scrollTop;
    });
    return () => cancelAnimationFrame(frame);
  }, [global, editing, list === null, view, visible]);

  function choose(id, moveFocus = false) {
    rememberListScroll();
    if (selected && id !== selected) void flushNote(notes, selected).catch(() => {});
    view.selections[global] = id;
    view.editing = Boolean(id);
    setNewNoteId(moveFocus ? id : null);
    setFocusTitle(Boolean(id) && moveFocus);
    setSelected(id);
    setEditing(Boolean(id));
    setIssue('');
  }
  function switchScope(next) {
    if (next === global) return;
    rememberListScroll();
    if (selected) void flushNote(notes, selected).catch(() => {});
    view.global = next;
    view.editing = false;
    setGlobal(next);
    setSelected(view.selections[next] ?? null);
    setList(null);
    setEditing(false);
    setNewNoteId(null);
    setFocusTitle(false);
    setIssue('');
  }
  function rememberListScroll() {
    const listElement = listRef.current;
    if (listElement?.clientHeight) view.scroll[global] = listElement.scrollTop;
  }
  function backToList() {
    view.editing = false;
    setEditing(false);
    setNewNoteId(null);
    setFocusTitle(false);
    void flushNote(notes, selected).catch(() => {});
    requestAnimationFrame(() => {
      const item = listRef.current?.querySelector('[aria-current="true"]');
      (item ?? newNoteButton.current)?.focus({ preventScroll: true });
    });
  }
  async function create() {
    setCreating(true);
    try {
      const note = await notes.create(scope);
      setRecord(note);
      choose(note.id, true);
      setReload((value) => value + 1);
    } catch (error) { setIssue(error.message); } finally { setCreating(false); }
  }

  return <div className="elr-notes">
    <div className="elr-notes-issue-slot">{issue && <div className="elr-notes-issue" role="alert">{issue}
      <button type="button" onClick={() => { setIssue(''); setReload((value) => value + 1); }}>重试</button></div>}</div>
    <div className={`elr-notes-workspace ${globalOnly ? 'is-library' : 'is-reader'}${editing && selected ? ' is-editing' : ''}`}>
      <div className="elr-notes-index">
        <div className="elr-notes-top">
          {!globalOnly && <div className="elr-notes-scopes" role="group" aria-label="笔记范围">
            <button type="button" disabled={!paper || creating} aria-pressed={!global} onClick={() => switchScope(false)}>本文笔记</button>
            <button type="button" disabled={creating} aria-pressed={global} onClick={() => switchScope(true)}>全局笔记</button>
          </div>}
          <button type="button" ref={newNoteButton} className="elr-notes-new elr-notes-accent"
            aria-label="新建笔记" title="新建笔记" disabled={creating} onClick={create}><span aria-hidden="true">＋</span><span>新建</span></button>
        </div>
        <div className="elr-notes-list" ref={listRef} onScroll={rememberListScroll}
          aria-label={global ? '全局笔记列表' : '本文笔记列表'}>
          {list === null && !issue && <div className="elr-notes-empty">正在加载笔记…</div>}
          {list?.length === 0 && <div className="elr-notes-empty">{global ? '还没有全局笔记' : '还没有本文笔记'}</div>}
          {list?.map((item) => <button key={item.id} type="button" className="elr-notes-item" title={item.title || '未命名笔记'}
            aria-current={selected === item.id ? 'true' : undefined} onClick={() => choose(item.id)}>
            <strong>{item.title || '未命名笔记'}</strong>
            {item.preview && <span className="elr-notes-preview">{item.preview}</span>}
            <span className="elr-notes-item-meta">
              {global && item.paperTitle && <span title={item.paperTitle}>{item.paperTitle}</span>}
              {item.page && <span className="elr-notes-item-page">第 {item.page} 页</span>}
              <time dateTime={new Date(item.updated).toISOString()}>{new Date(item.updated).toLocaleDateString([], { month: 'short', day: 'numeric' })}</time>
            </span>
          </button>)}
        </div>
      </div>
      {visible && editing && selected && record?.id === selected
        ? <Suspense fallback={<div className="elr-notes-placeholder">
          <button type="button" className="elr-notes-back" onClick={backToList}>返回列表</button>
          <span role="status">正在加载编辑器…</span>
        </div>}>
          <NoteEditor key={selected} notes={notes} record={record} page={page} resumeRef={view.editorResume} initialEditing={selected === newNoteId} focusTitle={focusTitle} onTitleFocus={setFocusTitle}
            canLocate={paper === record.paper && Boolean(paper && page)} global={global} onSource={onSource}
            onBack={backToList}
            onMembership={async (id, enabled) => {
              setRecord(await notes.setGlobal(id, enabled));
              if (global && !enabled) choose(null);
              setReload((value) => value + 1);
            }}
            onDelete={async (id) => { await removeNote(notes, id); choose(null); setReload((value) => value + 1); }} />
        </Suspense>
        : <div className="elr-notes-placeholder">
          {selected && editing && <button type="button" className="elr-notes-back" onClick={backToList}>返回列表</button>}
          <span>{editing && selected ? (issue ? '暂时无法打开笔记' : '正在打开笔记…') : '选择一条笔记阅览'}</span>
        </div>}
    </div>
  </div>;
});
