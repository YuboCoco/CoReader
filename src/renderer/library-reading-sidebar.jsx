import LibraryCalendar from './library-calendar.jsx';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { activityCalendar, activityDuration, civilDate, settledReadingActivity } from './reading-activity.mjs';

const weekRanges = [8, 16, 28];
const weekdays = ['一','二','三','四','五','六','日'];
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });

function spotlightEyebrow(label) {
  if (label === '继续阅读') return '正在阅读';
  if (label === '开始阅读') return '快速开始';
  if (label === '回顾论文') return '已完成';
  return label;
}

function spotlightCtaLabel(label) {
  if (label === '继续阅读') return '继续阅读';
  if (label === '开始阅读') return '开始阅读';
  if (label === '回顾论文') return '回顾论文';
  return '打开阅读';
}

function ActivityPanel({ desktop, papers, onOpen, titleFor }) {
  const [weeks, setWeeks] = useState(16);
  const [today, setToday] = useState(() => new Date());
  const [result, setResult] = useState(null);
  const [selection, setSelection] = useState(null);
  const [details, setDetails] = useState(null);
  const [hover, setHover] = useState(null);
  const grid = useRef(null);
  const scrollRef = useRef(null);
  const key = civilDate(today);
  useEffect(() => {
    const refresh = () => setToday(current => civilDate(current) === civilDate(new Date()) ? current : new Date());
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  const calendar = useMemo(() => activityCalendar(weeks, today), [weeks, today]);
  const range = calendar[0].first + ':' + key;
  useEffect(() => {
    let live = true;
    settledReadingActivity().then(() => desktop.readingActivity(calendar[0].first, key))
      .then(data => { if (live) setResult({ range, data }); })
      .catch(() => { if (live) setResult({ range, error: true }); });
    return () => { live = false; };
  }, [desktop, range]);
  const chosen = selection?.range === range ? selection : null;
  useEffect(() => {
    if (!chosen) return;
    let live = true;
    Promise.resolve().then(() => desktop.readingActivityDetails(chosen.first, chosen.last))
      .then(result => { if (live) setDetails({ chosen, records: result?.papers || [] }); })
      .catch(() => { if (live) setDetails({ chosen, error: true }); });
    return () => { live = false; };
  }, [desktop, chosen]);
  const answer = result?.range === range ? result : null;
  const hasPlot = Boolean(answer && !answer.error && answer.data);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const syncFade = () => {
      const scrollable = weeks === 28 && scroller.scrollWidth > scroller.clientWidth + 1;
      scroller.dataset.fadeLeft = scrollable && scroller.scrollLeft > 2 ? 'true' : 'false';
      scroller.dataset.fadeRight = scrollable && scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 2 ? 'true' : 'false';
    };
    scroller.scrollLeft = weeks === 28 ? scroller.scrollWidth : 0;
    syncFade();
    const onScroll = () => syncFade();
    const onWheel = event => {
      if (weeks !== 28 || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      if (scroller.scrollWidth <= scroller.clientWidth + 1) return;
      const max = scroller.scrollWidth - scroller.clientWidth;
      if ((event.deltaY < 0 && scroller.scrollLeft <= 0) || (event.deltaY > 0 && scroller.scrollLeft >= max - 1)) return;
      event.preventDefault();
      scroller.scrollLeft = Math.max(0, Math.min(max, scroller.scrollLeft + event.deltaY));
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: false });
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(syncFade) : null;
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      observer?.disconnect();
    };
  }, [weeks, hasPlot]);
  const series = useMemo(() => activityCalendar(weeks, today, answer?.data?.days), [weeks, today, answer]);
  const total = series.reduce((sum, group) => sum + group.millis, 0);
  const activeDays = series.flatMap(group => group.days).filter(day => !day.future && day.millis > 0).length;
  const weekMaximum = Math.max(1, ...series.map(week => week.millis));
  const dayMaximum = Math.max(1, ...series.flatMap(group => group.days.map(day => day.millis)));
  const selectedWeek = hover?.week ?? chosen?.week;
  const byId = useMemo(() => new Map(papers.map(paper => [paper.id, paper])), [papers]);
  const [focusDay, setFocusDay] = useState('');
  const dayFocus = series.some(group => group.days.some(day => day.key === focusDay && !day.future)) ? focusDay : key;
  const [focusWeek, setFocusWeek] = useState('');
  const weekFocus = series.some(group => group.first === focusWeek) ? focusWeek : series.at(-1).first;

  function detail(first, last, week, label) {
    setSelection({ first, last, week, label, range });
  }
  function moveDay(event, day) {
    const amount = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[event.key];
    if (!amount) return;
    const next = new Date(day.date);
    next.setDate(next.getDate() + amount);
    const button = grid.current.querySelector('[data-date="' + civilDate(next) + '"]');
    if (button) {
      event.preventDefault();
      setFocusDay(button.dataset.date);
      button.focus();
      button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }
  function moveWeek(event, index) {
    const delta = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    const next = delta && series[index + delta];
    if (!next) return;
    event.preventDefault();
    setFocusWeek(next.first);
    const button = grid.current.querySelector('[data-week="' + next.first + '"]');
    button?.focus();
    button?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  return <section className="pl-reading-panel pl-activity" aria-labelledby="pl-activity-title">
    <header><h2 id="pl-activity-title">阅读活动</h2>
      <div className="pl-filter-select pl-activity-range">
        <select aria-label="阅读活动周数" value={weeks} onChange={event => { setWeeks(Number(event.target.value)); setHover(null); }}>
          {weekRanges.map(week => <option key={week} value={week}>近 {week} 周</option>)}
        </select>
      </div>
    </header>
    {!answer ? <p role="status">正在读取本地阅读活动…</p> : answer.error || !answer.data
      ? <p role="status">无法读取阅读活动。</p>
      : <><div className="pl-activity-totals">
        <div className="pl-activity-kpi">
          <strong>{activityDuration(total)}</strong>
          <span>累计阅读</span>
        </div>
        <div className="pl-activity-kpi">
          <strong>{activeDays} 天</strong>
          <span>活跃天数</span>
        </div>
      </div>
      <p className="pl-home-caption">{answer.data.since
        ? '全库 · 自 ' + answer.data.since + ' 起记录' : '全库 · 尚未开始记录，旧阅读不计入时长'}</p>
      <div className="pl-activity-plot" data-weeks={weeks} style={{ '--pl-weeks': weeks }} ref={grid} onPointerLeave={() => setHover(null)}>
        <div className="pl-activity-axis" aria-hidden="true">
          <span className="pl-activity-axis-bar" />
          <span className="pl-activity-axis-month" />
          {weekdays.map((day, index) => <span key={day}>{index === 0 || index === 2 || index === 4 ? day : ''}</span>)}
        </div>
        <div className="pl-activity-scroll" ref={scrollRef} data-scrollable={weeks === 28 || undefined}>
          <div className="pl-activity-weeks">{series.map((week, index) => {
            const label = shortDate.format(week.days[0].date) + ' 起的一周';
            const month = week.days.find(day => day.date.getDate() === 1 && !day.future);
            return <div className="pl-activity-week" key={week.first} data-current={selectedWeek === index || undefined}>
              <button type="button" className="pl-activity-bar" style={{ '--level': week.millis / weekMaximum }}
                data-week={week.first} data-empty={!week.millis || undefined} tabIndex={weekFocus === week.first ? 0 : -1} onKeyDown={event => moveWeek(event, index)}
                aria-label={label + ' ' + activityDuration(week.millis)} title={label + ' · ' + activityDuration(week.millis)}
                aria-pressed={chosen?.first === week.first && chosen?.last === week.last}
                onPointerEnter={() => setHover({ week: index, label, millis: week.millis })}
                onFocus={() => { setFocusWeek(week.first); setHover({ week: index, label, millis: week.millis }); }}
                onBlur={() => setHover(null)}
                onClick={() => detail(week.first, week.last, index, label)} />
              <span className="pl-activity-month" aria-hidden="true">{month ? month.date.getMonth() + 1 + '月' : ''}</span>
              {week.days.map(day => day.future ? <span className="pl-activity-future" key={day.key} /> :
                <button className="pl-activity-day" type="button" key={day.key} data-date={day.key}
                  data-level={day.millis ? Math.max(1, Math.ceil(4 * Math.sqrt(day.millis / dayMaximum))) : 0}
                  data-active={hover?.day === day.key || undefined}
                  title={day.key + ' · ' + activityDuration(day.millis)} aria-label={day.key + ' ' + activityDuration(day.millis)}
                  aria-pressed={chosen?.first === day.key && chosen?.last === day.key} tabIndex={dayFocus === day.key ? 0 : -1}
                  onKeyDown={event => moveDay(event, day)}
                  onPointerEnter={() => setHover({ week: index, day: day.key, label: day.key, millis: day.millis })}
                  onFocus={() => { setFocusDay(day.key); setHover({ week: index, day: day.key, label: day.key, millis: day.millis }); }}
                  onBlur={() => setHover(null)}
                  onClick={() => detail(day.key, day.key, index, day.key)} />)}
            </div>;
          })}</div>
        </div>
      </div>
      <div className="pl-activity-foot">
        <p className="pl-home-caption pl-activity-hint">{hover
          ? hover.label + ' · ' + activityDuration(hover.millis) : '周阅读时长 · 每日记录'}</p>
        <div className="pl-activity-legend" aria-hidden="true">
          <span>少</span>
          {[0, 1, 2, 3, 4].map(level => <i key={level} data-level={level} />)}
          <span>多</span>
        </div>
      </div>
      {chosen && <div className="pl-activity-detail" aria-label={chosen.label} aria-busy={details?.chosen !== chosen}>
        <div><strong>{chosen.label}</strong><button type="button" onClick={() => setSelection(null)}>关闭明细</button></div>
        {details?.chosen !== chosen ? <p>正在读取明细…</p> : details.error ? <p>无法读取明细。</p>
          : !details.records.length ? <p>没有阅读记录。</p> : <ul>{details.records.map(({ paper: id, millis }) => {
            const paper = byId.get(id);
            return paper && <li key={id}><button type="button" title={titleFor(paper)} onClick={() => onOpen(paper)}>{titleFor(paper)}</button>
              <span>{activityDuration(millis)}</span></li>;
          })}</ul>}
      </div>}
    </>}
  </section>;
}

export function ResumeSpotlight({ continuePaper, cover, progress, quickPicks = [], titleFor, onOpen }) {
  if (!continuePaper) return null;
  const hasQueue = quickPicks.length > 0;
  const hasOpenedQueue = quickPicks.some(item => item.paper.opened);
  const metaParts = [continuePaper.paper.authors, continuePaper.paper.venue, continuePaper.paper.year].filter(Boolean);
  return <section className="pl-reading-panel pl-resume pl-spotlight" data-layout={hasQueue ? 'split' : 'single'} aria-labelledby="pl-resume-title">
    <div className="pl-spotlight-main">
      {cover}
      <div className="pl-resume-body">
        <div className="pl-resume-eyebrow">
          <span className="pl-spotlight-dot" aria-hidden="true" />
          <h2 id="pl-resume-title">{spotlightEyebrow(continuePaper.label)}</h2>
          {continuePaper.paper.opened && continuePaper.paper.page
            ? <span className="pl-resume-page">第 {continuePaper.paper.page} 页</span>
            : (continuePaper.paper.year ? <span className="pl-resume-page">{continuePaper.paper.year}</span> : null)}
        </div>
        <button type="button" className="pl-resume-paper-title" title={titleFor(continuePaper.paper)} onClick={() => onOpen(continuePaper.paper)}>
          {titleFor(continuePaper.paper)}
        </button>
        {metaParts.length > 0 ? <p className="pl-home-caption pl-resume-authors" title={metaParts.join(' · ')}>{metaParts.join(' · ')}</p> : null}
        <div className="pl-resume-controls">
          {progress}
          <button type="button" className="pl-resume-cta pl-primary" onClick={() => onOpen(continuePaper.paper)}>
            {spotlightCtaLabel(continuePaper.label)}
          </button>
        </div>
      </div>
    </div>
    {hasQueue && <div className="pl-spotlight-queue" aria-label={hasOpenedQueue ? '最近接续' : '稍后阅读'}>
      <div className="pl-spotlight-queue-head">
        <span>{hasOpenedQueue ? '最近接续' : '稍后阅读'}</span>
      </div>
      <ul className="pl-spotlight-queue-list">
        {quickPicks.map(({ paper, status, percent }) => (
          <li key={paper.id}>
            <button type="button" className="pl-spotlight-item" title={titleFor(paper)} onClick={() => onOpen(paper)}>
              <span className="pl-spotlight-item-dot" data-status={status} aria-hidden="true" />
              <span className="pl-spotlight-item-title">{titleFor(paper)}</span>
              <span className="pl-spotlight-item-meta">{status === 'read' ? '已读' : percent > 0 ? `${percent}%` : '未读'}</span>
              <span className="pl-spotlight-item-arrow" aria-hidden="true">›</span>
            </button>
          </li>
        ))}
      </ul>
    </div>}
  </section>;
}

export function LibraryReadingSidebar({ id, active, desktop, papers, titleFor, onOpen, market }) {
  return <aside className="pl-reading-sidebar" id={id} aria-label="阅读侧栏" hidden={!active}>
    {active && <ActivityPanel desktop={desktop} papers={papers} titleFor={titleFor} onOpen={onOpen} />}
    <LibraryCalendar desktop={desktop} active={active} market={market} />
  </aside>;
}
