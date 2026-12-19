import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import StickyNote from 'kubai-icons-react/duotone/icons/sticky-note';
import { civilDate } from './reading-activity.mjs';
import { addCalendarDays, dateOf, followCalendarToday, memoLimit, moveCalendarMonth, visibleCalendarDays } from './library-calendar.mjs';
import { calendarDayDetails } from './calendar-lunar.mjs';
import { useCalendarWallpaper } from './calendar-wallpaper.js';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const dates = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
const directions = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };

function Chevron({ direction = 'left', size = 12 }) {
  return <svg width={size} height={size} viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d={direction === 'left' ? 'M7.5 2.5 4 6l3.5 3.5' : 'M4.5 2.5 8 6l-3.5 3.5'}
      stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function memoDraft(day, memo) {
  return { day, id: memo?.id, revision: memo?.revision, body: memo?.body || '', original: memo?.body || '' };
}

function Scenery({ selected, today, wallpaper, details }) {
  const date = dateOf(selected);
  const item = wallpaper?.item;
  const title = item?.title?.split(/\s*[（(]?\s*©/, 1)[0].trim();
  const location = item?.copyright?.match(/^(.+?)\s*[（(]?\s*©/)?.[1].trim();
  return <div className="pl-calendar-hero">
    <div className="pl-calendar-photo" aria-hidden="true">
      {item && <img className="pl-calendar-wallpaper" src={item.url} alt="" />}
    </div>
    <div className="pl-calendar-hero-copy">
      <h2 id="pl-calendar-title" className="pl-calendar-sr-only">阅读日历</h2>
      <span className="pl-calendar-sr-only">{dates.format(date)}，{details.full}</span>
      <strong aria-hidden="true">{selected.slice(-2)}</strong>
      <div aria-hidden="true">
        <b>{date.getMonth() + 1} 月 · 星期{('日一二三四五六')[date.getDay()]}{selected === today && ' · 今天'}</b>
        <small>{details.full}</small>
      </div>
    </div>
    {(title || location) && <div className="pl-calendar-caption">
      {title && <p className="pl-calendar-wallpaper-title" title={title}>{title}</p>}
      {location && location !== title && <p className="pl-calendar-location" title={location}>{location}</p>}
    </div>}
  </div>;
}

export default function LibraryCalendar({ desktop, active, market }) {
  const [calendar, setCalendar] = useState(() => {
    const today = civilDate(new Date());
    return { today, selected: today };
  });
  const { today, selected } = calendar;
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [issue, setIssue] = useState('');
  const [saving, setSaving] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [fetched, setFetched] = useState(null);
  const mutation = useRef(false);
  const focusTarget = useRef(null);
  const daysNode = useRef(null);
  const detailHeading = useRef(null);
  const addMemo = useRef(null);
  const input = useRef(null);
  const keepEditing = useRef(null);
  const month = selected.slice(0, 7);
  const { start, end, days } = useMemo(() => visibleCalendarDays(month + '-01'), [month]);
  const wallpaper = useCalendarWallpaper(desktop, market, today, selected, active);
  const grouped = useMemo(() => {
    const byDay = new Map();
    for (const memo of fetched?.records || []) {
      if (!byDay.has(memo.localDay)) byDay.set(memo.localDay, []);
      byDay.get(memo.localDay).push(memo);
    }
    return byDay;
  }, [fetched]);
  const current = fetched?.start === start;
  const selectedMemos = current ? grouped.get(selected) || [] : [];
  const details = calendarDayDetails(selected);
  const count = draft ? Array.from(draft.body.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')).length : 0;

  useEffect(() => {
    if (!active) return;
    const arrive = () => {
      const next = civilDate(new Date());
      setCalendar(previous => {
        if (previous.today === next) return previous;
        return { today: next, selected: followCalendarToday(previous.selected, previous.today, next, expanded) };
      });
    };
    arrive();
    const interval = window.setInterval(arrive, 10_000);
    const events = new AbortController();
    window.addEventListener('focus', arrive, { signal: events.signal });
    document.addEventListener('visibilitychange', arrive, { signal: events.signal });
    return () => { clearInterval(interval); events.abort(); };
  }, [active, expanded]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    Promise.resolve().then(() => desktop.calendarMemos(start, end)).then(records => {
      if (live) setFetched({ start, records });
    }).catch(error => {
      if (live) setFetched({ start, error: error.message });
    });
    return () => { live = false; };
  }, [active, desktop, start, end, reloadKey]);

  useLayoutEffect(() => {
    if (!active || saving) return;
    const target = focusTarget.current;
    focusTarget.current = null;
    if (target === 'day') daysNode.current?.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
    if (target === 'detail') detailHeading.current?.focus({ preventScroll: true });
    if (target === 'add') addMemo.current?.focus({ preventScroll: true });
    if (target === 'input') input.current?.focus({ preventScroll: true });
    if (target === 'confirm') keepEditing.current?.focus({ preventScroll: true });
  });

  function choose(day, focus = false) {
    if (focus) focusTarget.current = 'day';
    setCalendar(previous => ({ ...previous, selected: day }));
  }

  function changeDraft(next) {
    focusTarget.current = next ? 'input' : 'add';
    setConfirmation(null);
    setIssue('');
    setDraft(next);
  }

  function closeDetails() {
    changeDraft(null);
    setExpanded(false);
    focusTarget.current = 'day';
  }

  function requestDraft(next, close = false) {
    if (mutation.current) return;
    if (draft && draft.body !== draft.original) askConfirmation({ kind: 'discard', next, close });
    else if (close) closeDetails();
    else changeDraft(next);
  }

  function askConfirmation(question) {
    focusTarget.current = 'confirm';
    setConfirmation(question);
  }

  function clearConfirmation() {
    focusTarget.current = 'input';
    setConfirmation(null);
  }

  async function mutate(work, onSuccess, onError = setIssue) {
    if (mutation.current) return;
    mutation.current = true;
    setSaving(true);
    setIssue('');
    try {
      await work();
      onSuccess();
      setReloadKey(previous => previous + 1);
    } catch (error) {
      onError(error.message);
    } finally {
      mutation.current = false;
      setSaving(false);
    }
  }

  function editorError(message) {
    setIssue(message);
    setConfirmation(null);
    if (message.includes('重新读取')) setDraft(previous => ({ ...previous, conflict: true }));
  }

  function saveMemo() {
    const { id, revision, day, body } = draft;
    void mutate(() => id ? desktop.updateCalendarMemo({ id, revision, body })
      : desktop.createCalendarMemo({ localDay: day, body }), () => changeDraft(null), editorError);
  }

  function reloadDraft() {
    void mutate(async () => {
      const records = await desktop.calendarMemos(draft.day, addCalendarDays(draft.day, 1));
      const latest = records.find(record => record.id === draft.id);
      setDraft(previous => ({ ...previous, id: latest?.id, revision: latest?.revision,
        original: latest?.body || '', conflict: false }));
      setIssue(latest ? '已读取最新版本，草稿仍保留。确认后可重新保存。' : '原备忘已删除，可将当前草稿另存为新备忘。');
    }, () => { focusTarget.current = 'input'; });
  }

  function confirmChange() {
    if (confirmation.kind === 'discard') {
      if (confirmation.close) closeDetails();
      else changeDraft(confirmation.next);
      return;
    }
    const { id, revision } = draft;
    void mutate(() => desktop.deleteCalendarMemo({ id, revision }), () => changeDraft(null), editorError);
  }

  const [year, monthNumber] = month.split('-').map(Number);
  return <section className="pl-reading-panel pl-calendar" aria-labelledby="pl-calendar-title">
    <Scenery selected={selected} today={today} wallpaper={wallpaper} details={details} />
    <div className="pl-calendar-content">
      <div className="pl-calendar-picker" inert={expanded} aria-hidden={expanded || undefined}>
        <header className="pl-calendar-month">
          <strong aria-live="polite">
            <span className="pl-calendar-sr-only">{year} 年 {monthNumber} 月</span>
            <span className="pl-calendar-month-long" aria-hidden="true">{year} 年 {monthNumber} 月</span>
            <span className="pl-calendar-month-short" aria-hidden="true">{year}/{monthNumber}</span>
          </strong>
          <div className="pl-calendar-navigation">
            <button type="button" className="pl-calendar-step" aria-label="上个月" onClick={() => choose(moveCalendarMonth(month + '-01', -1))}>
              <Chevron direction="left" size={12} />
            </button>
            <button type="button" className="pl-calendar-today" onClick={() => choose(today)}>今天</button>
            <button type="button" className="pl-calendar-step" aria-label="下个月" onClick={() => choose(moveCalendarMonth(month + '-01', 1))}>
              <Chevron direction="right" size={12} />
            </button>
          </div>
          <button type="button" className="pl-calendar-memo-entry" aria-expanded={expanded}
            aria-label={'备忘，' + selectedMemos.length + ' 条'} onClick={() => {
              setExpanded(true);
              changeDraft(memoDraft(selected));
            }}>
            <StickyNote size={13} aria-hidden="true" />
            <span>备忘{selectedMemos.length > 0 && <span className="pl-calendar-memo-count" aria-hidden="true"> {selectedMemos.length}</span>}</span>
          </button>
        </header>
        <div className="pl-calendar-grid" ref={daysNode} role="group" aria-label="月历">
          {weekdays.map(label => <span key={label} aria-hidden="true">{label}</span>)}
          {days.map(day => {
            const number = current ? grouped.get(day)?.length || 0 : 0;
            const info = calendarDayDetails(day);
            return <button type="button" key={day} data-day={day} data-outside={day.slice(0, 7) !== month || undefined}
              data-memos={number || undefined} aria-current={day === today ? 'date' : undefined} aria-pressed={day === selected}
              aria-label={[dates.format(dateOf(day)), info.full, number ? number + ' 条备忘' : ''].filter(Boolean).join('，')}
              tabIndex={day === selected ? 0 : -1} onKeyDown={event => {
                const offset = directions[event.key];
                if (!offset) return;
                event.preventDefault();
                choose(addCalendarDays(day, offset), true);
              }} onClick={() => {
                choose(day);
                setExpanded(true);
                focusTarget.current = 'detail';
              }}>
              <span>{Number(day.slice(-2))}</span>
              <small data-kind={info.kind}>{info.label}</small>
              {info.status && <em data-status={info.status}>{info.status === 'off' ? '休' : '班'}</em>}
            </button>;
          })}
        </div>
      </div>
      {expanded && <section className="pl-calendar-editor" aria-labelledby="pl-calendar-detail-title" onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        event.preventDefault();
        if (saving) return;
        if (confirmation) clearConfirmation();
        else requestDraft(null, true);
      }}>
        <header className="pl-calendar-detail-header">
          <button type="button" className="pl-calendar-back" disabled={saving} onClick={() => requestDraft(null, true)}>
            <Chevron direction="left" size={12} /> 返回月历
          </button>
          <h3 id="pl-calendar-detail-title" ref={detailHeading} tabIndex={-1}>{dates.format(dateOf(selected))}</h3>
        </header>
        <div className="pl-calendar-detail-columns">
          <div className="pl-calendar-date-summary">
            <strong aria-hidden="true">{selected.slice(-2)}</strong>
            <p>{details.lunarDate}</p>
            {details.status && <p>{details.status === 'off' ? '放假' : '补班'}</p>}
            {details.occasions.length > 0 && <ul aria-label="当日节日与纪念日">
              {details.occasions.map(occasion => <li key={occasion}>{occasion}</li>)}
            </ul>}
          </div>
          <div className="pl-calendar-detail-memos">
            <header><h4>备忘录</h4><button type="button" className="pl-calendar-add-memo" ref={addMemo} disabled={saving}
              aria-label="新增备忘" onClick={() => requestDraft(memoDraft(selected))}><span aria-hidden="true">+</span> 新增</button></header>
            <div className="pl-calendar-memo-list">
              {!current ? <p>正在读取备忘…</p> : fetched.error ? <p role="alert">{fetched.error}
                <button type="button" onClick={() => setReloadKey(previous => previous + 1)}>重试</button></p>
                : !selectedMemos.length ? <p>暂无备忘</p> : <ul>{selectedMemos.map(memo => {
                  const label = Array.from(memo.body).slice(0, 32).join('');
                  return <li key={memo.id} data-done={memo.done || undefined}>
                    <input type="checkbox" checked={memo.done} disabled={saving || Boolean(confirmation)}
                      aria-label={(memo.done ? '取消完成 ' : '完成 ') + label} onChange={event => {
                        const done = event.target.checked;
                        const key = { id: memo.id, revision: memo.revision };
                        void mutate(() => desktop.updateCalendarMemo({ ...key, done }).then(updated => {
                          if (draft?.id === memo.id && draft.revision === memo.revision) {
                            setDraft(previous => ({ ...previous, revision: updated.revision }));
                          }
                        }), () => {}, message => { setIssue(message); setReloadKey(previous => previous + 1); });
                      }} />
                    <button type="button" className="pl-calendar-memo-body" title={memo.body} disabled={saving}
                      aria-label={'编辑备忘 ' + label}
                      onClick={() => requestDraft(memoDraft(selected, memo))}>{memo.body}</button>
                  </li>;
                })}</ul>}
            </div>
            {issue && <p className="pl-calendar-issue" role="alert">{issue}</p>}
            {draft && <form onSubmit={event => { event.preventDefault(); if (!confirmation && !draft.conflict && count && count <= memoLimit) saveMemo(); }}>
              <textarea ref={input} aria-label="备忘内容" placeholder="写下这一天的安排…" value={draft.body}
                readOnly={saving || Boolean(confirmation)} onChange={event => {
                  const body = event.target.value;
                  setDraft(previous => ({ ...previous, body }));
                }} />
              {count > memoLimit && <p className="pl-calendar-issue" role="alert">备忘最多 {memoLimit} 字符（当前 {count}）。</p>}
              {confirmation ? <footer>
                <span role="status">{confirmation.kind === 'delete' ? '删除这条备忘？' : '放弃未保存的修改？'}</span>
                <button type="button" ref={keepEditing} disabled={saving} onClick={clearConfirmation}>继续编辑</button>
                <button type="button" disabled={saving} className="pl-calendar-danger" onClick={confirmChange}>
                  {confirmation.kind === 'delete' ? '确认删除' : '放弃修改'}</button>
              </footer> : <footer>
                {draft.id && <button type="button" className="pl-calendar-danger" disabled={saving || draft.conflict}
                  onClick={() => askConfirmation({ kind: 'delete' })}>删除</button>}
                {draft.conflict && <button type="button" disabled={saving} onClick={reloadDraft}>重新读取备忘</button>}
                <button type="button" className="pl-calendar-cancel" disabled={saving} onClick={() => requestDraft(null)}>取消</button>
                <button type="submit" className="pl-calendar-save" disabled={saving || draft.conflict || !count || count > memoLimit}>保存备忘</button>
              </footer>}
            </form>}
          </div>
        </div>
      </section>}
    </div>
  </section>;
}
