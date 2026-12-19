import React, { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { agentStepLabels, readingAgentLimits } from '../reading-agent.mjs';
import { resolveEffort, effortLabels } from '../model-capabilities.mjs';
import { useWideReaderCard } from './reader-card-width.mjs';
import { AgentStrength } from './agent-strength.jsx';
import { EmptySkeleton, EmptyState } from './empty-state.jsx';
import { useModelEfforts } from './model-efforts-hook.js';
import { invalidSavedEffort, modelEffortSubmission } from './model-efforts.mjs';
import { watchFloatingSurface } from './floating-surface.js';
import { ProviderIcon } from './provider-icon.jsx';
import { agentSuggestion } from './agent-compose.mjs';
import './agent-panel.css';

const api = window.reader;
const phases = {
  indexing: '正在读取 PDF 文字…',
  planning: '正在确定检索方向…',
  reading: '正在匹配原文片段…',
  retrieving: '正在检索原文…',
  waiting: '等待模型回答…',
  answering: '正在生成回答…',
  stopping: '正在停止…',
};

function ActivityTime({ running, activity, startedAt, syncedAt }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!running) return;
    const tick = () => setNow(performance.now());
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [running]);
  const milliseconds = (activity?.elapsedMs ?? 0) + (running ? Math.max(0, now - (syncedAt ?? startedAt)) : 0);
  return <span className="elr-agent-activity-time" aria-live="off">
    {activity ? '总用时 ' : ''}{(milliseconds / 1000).toFixed(1)} 秒
  </span>;
}

function AgentActivity({ turn, running = false, visible, manual, onToggle, strength }) {
  const id = useId();
  const activity = turn.activity;
  const summary = activity?.summary?.trim();
  const steps = activity?.steps || [];
  const expandable = Boolean(summary || steps.length > 1);
  const open = expandable && (manual ?? (running && !turn.text));
  const lively = Boolean(running && open && visible && summary && !turn.text);
  if (!expandable && !running) return null;
  const heading = summary ? '思考摘要' : '处理记录';
  const status = phases[turn.phase];
  const time = <ActivityTime activity={activity} running={running && visible && turn.phase !== 'stopping'}
    startedAt={turn.startedAt} syncedAt={turn.syncedAt} />;
  return <div className="elr-agent-activity" data-summary-active={lively || undefined}
    style={lively ? { '--elr-agent-glow-time': (4.4 - strength * 1.6) + 's' } : undefined}>
    {expandable ? <button type="button" className="elr-agent-activity-toggle" aria-expanded={open}
      aria-controls={id} onClick={() => onToggle(!open)}>
      <span>{heading}</span>{time}<span className="elr-agent-activity-chevron"><Chevron /></span>
    </button> : <div className="elr-agent-activity-line"><span role="status">{status}</span>{time}</div>}
    {expandable && running && <div className="elr-agent-activity-status" role="status">{status}</div>}
    {expandable && <div className="elr-agent-activity-fold" data-open={open} id={id} inert={!open}>
      <div className="elr-agent-activity-clip">
        <div className="elr-agent-activity-content">
          {summary && <div className="elr-agent-activity-summary">
            {summary}{activity.truncated && <span className="elr-agent-activity-truncated">…（摘要已截断）</span>}
          </div>}
          {steps.length > 0 && <div>
            {summary && <strong>处理记录</strong>}
            <ul>{steps.map(step => <li key={step.id}>
              <span aria-hidden="true">{step.state === 'done' ? '✓' : '·'}</span> {agentStepLabels[step.id]}
            </li>)}</ul>
          </div>}
        </div>
      </div>
    </div>}
  </div>;
}

function pageLabel(source) {
  if (!source.page) return '选段';
  return source.end > source.page ? '第 ' + source.page + '–' + source.end + ' 页' : '第 ' + source.page + ' 页';
}

function SourceButton({ source, onJump, inline = false }) {
  const label = pageLabel(source);
  return source.page ? <button type="button" className={'elr-agent-cite' + (inline ? ' inline' : '')}
    title={source.text} aria-label={'跳到' + label + ' ' + (source.id || '')}
    onClick={() => onJump(source)}>{label}{!inline && source.id ? ' · ' + source.id : ''}</button>
    : <span className="elr-agent-source-tag" title={source.text}>{label}{source.id ? ' · ' + source.id : ''}</span>;
}

const Answer = React.memo(function Answer({ turn, onJump, renderAnswer, visible }) {
  const cited = turn.sources.some((source) => source.cited);
  const shown = cited ? turn.sources.filter((source) => source.cited) : turn.sources;
  const content = React.useMemo(() => visible ? renderAnswer(turn.text, (id, key) => {
    const source = turn.sources.find((item) => item.id === id && item.cited);
    return source ? <SourceButton key={key} source={source} onJump={onJump} inline /> : null;
  }) : null, [visible, turn.text, turn.sources, onJump, renderAnswer]);
  return <section className="elr-agent-answer">
    <div className="elr-agent-meta">{turn.metadata?.modelName || turn.metadata?.model || 'Agent'}
      {turn.metadata?.reasoningEffort ? ' · ' + turn.metadata.reasoningEffort : ''}
      {turn.scope === 'paper' ? ' · 全文检索' : ' · 当前页'}</div>
    <div className="elr-markdown">{content}</div>
    {shown.length > 0 && <details className="elr-agent-sources">
      <summary>{cited ? '回答引用' : '查阅的原文'} · {shown.length}</summary>
      {shown.map((source) => <div key={source.id} className="elr-agent-source">
        <SourceButton source={source} onJump={onJump} />
        <p>{source.text}</p>
      </div>)}
    </details>}
    {turn.scope === 'paper' && turn.indexedPages < turn.pageCount &&
      <div className="elr-agent-meta">已检索 {turn.indexedPages} / {turn.pageCount} 页</div>}
  </section>;
});

function QuoteList({ quotes, onJump, onRemove }) {
  return <ul className="elr-agent-quotes" aria-label="引用选段">
    {quotes.map((quote, index) => <li key={index}>
      <SourceButton source={quote} onJump={onJump} />
      <span title={quote.text}>{quote.text}</span>
      {onRemove && <button type="button" className="elr-agent-remove" aria-label={'移除选段 ' + (index + 1)}
        onClick={() => onRemove(index)}>×</button>}
    </li>)}
  </ul>;
}

function Chevron() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path d="M4 6 L8 10 L12 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function AgentModelList({ providers, model, custom, label, open, onChange }) {
  const id = useId();
  const trigger = useRef(null);
  const list = useRef(null);
  const stopPosition = useRef(null);
  const search = useRef({ text: '', timestamp: 0 });
  const [expanded, setExpanded] = useState(false);
  const [cursor, setCursor] = useState(0);
  const options = [{ name: '跟随问答设置', route: null }, ...providers.flatMap(provider => provider.models.map(item => ({
    name: item.name || item.id, route: { provider: provider.id, model: item.id },
  })))];
  const selected = custom ? options.findIndex(item => item.route?.provider === model.provider && item.route?.model === model.model) : 0;
  const unwatch = () => {
    stopPosition.current?.();
    stopPosition.current = null;
  };
  const close = (restoreFocus = false) => {
    const panel = list.current;
    if (panel?.matches(':popover-open')) panel.hidePopover();
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  };
  const choose = index => {
    const option = options[index];
    if (!option) return;
    if (index !== selected) onChange(option.route);
    close(true);
  };
  const prepareList = (event) => {
    if (event.target !== event.currentTarget) return;
    const panel = event.currentTarget;
    unwatch();
    if (event.newState === 'closed') {
      delete panel.dataset.elrPositioning;
      return;
    }
    search.current = { text: '', timestamp: 0 };
    setCursor(Math.max(0, selected));
    panel.dataset.elrPositioning = '';
  };
  const onListToggle = (event) => {
    if (event.target !== event.currentTarget) return;
    const panel = event.currentTarget;
    const anchor = trigger.current;
    const visible = panel.matches(':popover-open');
    setExpanded(visible);
    if (!visible || !anchor || stopPosition.current) return;
    stopPosition.current = watchFloatingSurface(panel, anchor, {
      matchWidth: true,
      heightLimit: () => Math.min(240, (window.visualViewport?.height || window.innerHeight) * .34),
      follow: anchor.closest('.elr-agent-reasoning-menu'),
      dismiss: () => close(),
      positioned: () => {
        if (!panel.matches(':popover-open') || !panel.hasAttribute('data-elr-positioning')) return;
        delete panel.dataset.elrPositioning;
        panel.focus({ preventScroll: true });
      },
    });
    if (!panel.matches(':popover-open')) unwatch();
  };
  useEffect(() => { if (!open) close(); }, [open]);
  useEffect(() => unwatch, []);
  useLayoutEffect(() => {
    const panel = list.current;
    if (!expanded || !panel.matches(':popover-open')) return;
    const option = document.getElementById(id + '-' + cursor);
    if (!option) return;
    const row = option.getBoundingClientRect();
    const top = panel.getBoundingClientRect().top + panel.clientTop;
    const bottom = top + panel.clientHeight;
    if (row.top < top) panel.scrollTop -= top - row.top;
    else if (row.bottom > bottom) panel.scrollTop += row.bottom - bottom;
  }, [cursor, expanded, id]);
  const keyDown = event => {
    let next;
    if (event.key === 'ArrowDown') next = Math.min(options.length - 1, cursor + 1);
    else if (event.key === 'ArrowUp') next = Math.max(0, cursor - 1);
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = options.length - 1;
    else if (event.key === 'Escape') close(true);
    else if (event.key === ' ' || event.key === 'Enter') { if (!event.repeat) choose(cursor); }
    else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.nativeEvent.isComposing) {
      const now = performance.now();
      const letter = event.key.toLocaleLowerCase();
      const typed = now - search.current.timestamp > 700 ? letter : search.current.text + letter;
      search.current = { text: typed, timestamp: now };
      const indexes = options.map((_, index) => (cursor + 1 + index) % options.length);
      next = indexes.find(index => options[index].name.toLocaleLowerCase().startsWith(typed));
      if (next === undefined && [...typed].every(char => char === letter)) {
        next = indexes.find(index => options[index].name.toLocaleLowerCase().startsWith(letter));
      }
    } else return;
    event.preventDefault();
    event.stopPropagation();
    if (next !== undefined) setCursor(next);
  };
  const row = index => <div className="elr-agent-model-option" role="option" key={index}
    id={id + '-' + index} aria-selected={index === selected} data-active={index === cursor || undefined}
    onClick={() => choose(index)}><span>{options[index].name}</span>
    {index === selected && <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>}</div>;
  let index = 1;
  return <div className="elr-agent-picker">
    <button type="button" ref={trigger} className="elr-agent-model-choice" aria-label={'模型：' + label}
      aria-haspopup="listbox" aria-expanded={expanded} aria-controls={id} popoverTarget={id} popoverTargetAction="toggle"
      onKeyDown={event => {
        if (!list.current.matches(':popover-open') && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat) list.current.showPopover({ source: trigger.current });
        }
      }}><ProviderIcon provider={model?.provider} className="elr-agent-provider-icon" /><span>{label}</span><Chevron /></button>
    <div ref={list} id={id} popover="auto" className="elr-agent-model-list" role="listbox"
      onBeforeToggle={prepareList} onToggle={onListToggle}
      tabIndex={expanded ? 0 : -1} aria-label="模型" aria-activedescendant={expanded ? id + '-' + cursor : undefined} onKeyDown={keyDown}>
      {row(0)}
      {providers.map(provider => <div role="group" aria-label={provider.name} key={provider.id}>
        <div className="elr-agent-model-group" aria-hidden="true">
          <ProviderIcon provider={provider.id} className="elr-agent-provider-icon" />{provider.name}
        </div>
        {provider.models.map(() => row(index++))}
      </div>)}
    </div>
  </div>;
}

function AgentModelMenu({ providers, model, entry, custom, onChange, onSettings }) {
  const id = useId();
  const menu = useRef(null);
  const [open, setOpen] = useState(false);
  const [denseLabels, setDenseLabels] = useState(false);
  const service = useModelEfforts(api, model?.provider, entry, { active: Boolean(entry), menuOpen: open });
  const activeEntry = service.entry || entry;
  const efforts = resolveEffort(model?.provider, activeEntry?.id, activeEntry, model?.reasoningEffort);
  const levels = efforts.ids;
  const invalid = invalidSavedEffort(model?.provider, model?.reasoningEffort, efforts, service.status);
  const level = levels.indexOf(efforts.id);
  const strengthLabel = effortLabels[efforts.id] || (efforts.source === 'unrecognized' ? '暂无法识别推理档位' : '未指定推理强度');
  const chooseEffort = (reasoningEffort) => {
    if (custom && model.reasoningEffort === reasoningEffort) return;
    onChange({ provider: model.provider, model: model.model, reasoningEffort });
  };
  const modelName = activeEntry?.name || '选择模型';
  const showServiceEffort = service.loading || service.failed || service.status === 'none';

  const badge = service.loading ? '…' : service.failed ? '读取失败' : invalid ? '待重选'
    : levels.length ? effortLabels[efforts.id] || '未指定' : efforts.source === 'unrecognized' ? '未识别' : '';
  const label = modelName + (badge ? ' · ' + badge : '');
  return <>
    <button type="button" className="elr-btn elr-agent-model-trigger" popoverTarget={id} aria-haspopup="dialog" aria-expanded={open}
      title={label} aria-label={'Agent 模型：' + label}>
      {model?.provider && <ProviderIcon provider={model.provider} className="elr-agent-provider-icon" />}
      <span className="elr-agent-model-name">{modelName}</span>
      {badge && <span className="elr-agent-model-badge">· {badge}</span>}<Chevron />
    </button>
    <div id={id} ref={menu} popover="auto" role="dialog" aria-label="阅读助手模型" className="elr-agent-model-menu elr-agent-reasoning-menu"
      onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.matches(':popover-open')); }}>
      {providers?.length ? <>
        <AgentModelList providers={providers} model={model} custom={custom} label={label} open={open} onChange={onChange} />
        {showServiceEffort ? <div className="elr-agent-strength">
          <div className="elr-agent-strength-value"><span>推理强度</span>
            {service.loading ? <strong>正在读取推理档位…</strong>
              : service.failed ? <><strong>无法读取推理档位</strong>
                <button type="button" className="elr-btn elr-agent-strength-retry" onClick={service.retry}>重试</button></>
                : <strong>{service.toggleOnly ? '仅支持开关' : '无可调档位'}</strong>}</div>
        </div> : (levels.length > 0 || efforts.source === 'unrecognized') && <div className="elr-agent-strength">
          <div className="elr-agent-strength-value"><span>推理强度</span>
            {levels.length > 1 && level >= 0 && denseLabels
              ? <select className="elr-agent-strength-exact" aria-label="精确选择推理强度" value={efforts.id}
                onChange={event => chooseEffort(event.target.value)}>
                {levels.map(id => <option key={id} value={id}>{effortLabels[id]}</option>)}
              </select>
              : <strong>{strengthLabel}</strong>}</div>
          {levels.length > 1 && (level < 0
            ? <select aria-label="推理强度" value="" onChange={event => chooseEffort(event.target.value)}>
              <option value="" disabled>选择推理强度</option>
              {levels.map(id => <option key={id} value={id}>{effortLabels[id]}</option>)}
            </select>
            : <AgentStrength key={JSON.stringify([model.provider, model.model, levels])}
              levels={levels} level={level} label={strengthLabel} open={open} onChange={chooseEffort}
              onDenseLabels={setDenseLabels} />)}
        </div>}
        {invalid && <div className="elr-agent-strength">
          <span>已保存的推理强度不可用</span>
          <button type="button" className="elr-btn" onClick={() => chooseEffort('')}>清除旧档位</button>
        </div>}
      </> : providers ? (
        <EmptyState size="card" icon="sliders" title="还没有连接可用模型"
          primaryAction={{ label: '去连接', onClick: () => { menu.current.hidePopover(); onSettings(); } }} />
      ) : <EmptyState size="menu" title="正在读取可用模型…" />}
      {providers?.length > 0 && <button type="button" className="elr-btn elr-agent-model-manage" onClick={() => { menu.current.hidePopover(); onSettings(); }}>
        管理模型与账号
      </button>}
    </div>
  </>;
}

function cssPixels(style, properties) {
  return properties.reduce((total, property) => total + (parseFloat(style[property]) || 0), 0);
}

export const AgentPanel = React.memo(function AgentPanel({ active, paper, page, ready, splitSideBySide: bottomSplit, incoming, readPages, providers, defaultModel, services = api, session,
  modelPreference, onModelChange, onModelSettings, onJump, renderAnswer, visible = true, glassEnabled = true }) {
  const { turns, pending, issue, activityChoices } = useSyncExternalStore(session.subscribe, session.snapshot);
  const [retryLoad, setRetryLoad] = useState(0);
  const compose = session.compose;
  const { question, quotes, preparing, busy, recovery, issue: preparationIssue, dismissedSuggestion } = useSyncExternalStore(compose.subscribe, compose.snapshot);
  const [scope, setScope] = useState('paper');
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const ime = useRef(false);
  const suggestionId = useId();
  const { key: suggestionKey, text: suggestion } = React.useMemo(() => agentSuggestion(turns, paper), [turns, paper]);
  const showSuggestion = !question && !busy && !pending && !composing && dismissedSuggestion !== suggestionKey && !recovery.length
    && !issue && !preparationIssue && Boolean(suggestion);
  const conversation = useRef(null);
  const questionInput = useRef(null);
  const splitHandle = useRef(null);
  const splitDrag = useRef(null);
  const [measureWidth, splitSideBySide] = useWideReaderCard(bottomSplit ? 302 : 520);
  const feedId = useId();
  const follow = useRef(true);
  const landmarkPause = useRef(false);
  const findModel = (model) => providers?.find((provider) => provider.id === model?.provider)?.models
    .find((entry) => entry.id === model?.model);
  const override = findModel(modelPreference);
  const model = modelPreference || defaultModel;
  const modelEntry = findModel(model);
  const effortService = useModelEfforts(services, model?.provider, modelEntry, { active: false });
  const effortLevels = resolveEffort(model?.provider, model?.model, effortService.entry, pending?.effort).ids;
  const effortIndex = effortLevels.indexOf(pending?.effort);
  const activityStrength = effortLevels.length > 1 && effortIndex >= 0
    ? effortIndex / (effortLevels.length - 1) : 0.2;
  const routeKey = JSON.stringify([paper, model?.provider, model?.model, model?.reasoningEffort]);
  useLayoutEffect(() => {
    compose.route(routeKey);
    landmarkPause.current = false;
  }, [compose, routeKey]);
  useEffect(() => {
    const feed = conversation.current;
    if (!feed) return;
    const pause = () => {
      landmarkPause.current = true;
      follow.current = false;
    };
    const userScroll = () => { landmarkPause.current = false; };
    feed.addEventListener('co-scroll-landmark', pause);
    feed.addEventListener('co-scroll-input', userScroll);
    return () => {
      feed.removeEventListener('co-scroll-landmark', pause);
      feed.removeEventListener('co-scroll-input', userScroll);
    };
  }, []);
  const canSend = ready && turns !== null && !pending && !busy && Boolean(modelEntry);

  const splitSizes = useRef({});
  const splitMetrics = (handle) => {
    const slot = handle.parentElement;
    const form = handle.nextElementSibling;
    const axis = splitSideBySide ? 'inline' : 'block';
    const horizontal = axis === 'inline';
    const frame = getComputedStyle(slot);
    const length = element => horizontal ? element.getBoundingClientRect().width : element.getBoundingClientRect().height;
    const total = (horizontal ? slot.clientWidth : slot.clientHeight) - length(handle)
      - cssPixels(frame, horizontal ? ['paddingInlineStart', 'paddingInlineEnd'] : ['paddingBlockStart', 'paddingBlockEnd']);
    let minimum = 208;
    if (!horizontal) {
      const style = getComputedStyle(form);
      const input = form.querySelector('.elr-agent-input');
      const rows = [...form.children].filter(row => row.getClientRects().length);
      minimum = Math.ceil(rows.reduce((sum, row) => {
        const rowStyle = getComputedStyle(row);
        const height = row === input ? parseFloat(rowStyle.minBlockSize) : length(row);
        return sum + height + cssPixels(rowStyle, ['marginBlockStart', 'marginBlockEnd']);
      }, 0) + (rows.length - 1) * parseFloat(style.rowGap)
        + cssPixels(style, ['borderBlockStartWidth', 'borderBlockEndWidth', 'paddingBlockStart', 'paddingBlockEnd']));
    }
    const max = Math.max(minimum, Math.floor(total - (horizontal ? 112 : 48)));
    return { axis, size: length(form), total, min: minimum, max };
  };

  const applySplit = (handle, metrics) => {
    const { axis, min, max } = metrics;
    const style = handle.parentElement.style;
    const minValue = min + 'px';
    if (axis === 'block' && style.getPropertyValue('--elr-agent-compose-min') !== minValue) {
      style.setProperty('--elr-agent-compose-min', minValue);
    }
    const desired = splitSizes.current[axis];
    if (desired === undefined) return;
    const property = axis === 'inline' ? '--elr-agent-compose-width' : '--elr-agent-compose-height';
    const value = Math.round(Math.max(min, Math.min(max, desired))) + 'px';
    if (style.getPropertyValue(property) !== value) style.setProperty(property, value);
  };

  const setComposeSize = (handle, size, metrics) => {
    splitSizes.current[metrics.axis] = Math.max(metrics.min, Math.min(metrics.max, size));
    applySplit(handle, metrics);
  };

  useLayoutEffect(() => {
    const handle = splitHandle.current;
    if (!handle) return;
    const form = handle.nextElementSibling;
    let frame = 0;
    const sync = () => {
      frame = 0;
      if (!handle.getClientRects().length) return;
      const metrics = splitMetrics(handle);
      applySplit(handle, metrics);
      const { total, size } = metrics;
      if (total > 0) handle.setAttribute('aria-valuenow', String(Math.max(0, Math.min(100, Math.round((total - size) / total * 100)))));
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const observer = new ResizeObserver(schedule);
    const watchRows = () => {
      observer.disconnect();
      observer.observe(handle.parentElement);
      observer.observe(form);
      for (const row of form.children) observer.observe(row);
      schedule();
    };
    const rows = new MutationObserver(watchRows);
    rows.observe(form, { childList: true });
    watchRows();
    return () => {
      cancelAnimationFrame(frame);
      rows.disconnect();
      observer.disconnect();
      const pointer = splitDrag.current?.id;
      splitDrag.current = null;
      if (pointer != null && handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    };
  }, [splitSideBySide]);

  useEffect(() => {
    if (active) session.load(paper, services);
  }, [active, paper, retryLoad, services, session]);

  useEffect(() => { compose.receive(incoming, paper); }, [compose, incoming, paper]);

  useEffect(() => {
    const feed = conversation.current;
    if (feed && active && follow.current) feed.scrollTop = feed.scrollHeight;
  }, [active, turns, pending, preparing]);

  const stop = (event) => {
    event.preventDefault();
    compose.stop();
    session.stop();
  };

  async function ask(value, selectedScope) {
    if (!canSend || !value.trim() || compose.snapshot().busy || session.snapshot().pending) return;
    const submission = modelEffortSubmission(services);
    const ticket = compose.begin({ paper, value, routeKey, cancel: () => submission.cancel() });
    if (!ticket) return;
    follow.current = true;
    questionInput.current?.focus();
    let accepted;
    let problem = '';
    try {
      accepted = await submission.run(model, modelEntry, (prepared, isCurrent) => {
        const result = session.ask({ paper: ticket.paper, page, scope: selectedScope, question: ticket.question, quotes: ticket.quotes,
          model: prepared, readPages, services, isCurrent });
        compose.requested(ticket);
        return result;
      }, () => compose.current(ticket, routeKey));
    } catch (error) {
      problem = error.message;
    } finally {
      compose.settle(ticket, accepted, problem);
    }
  }

  const editQuestion = compose.edit;
  const fillQuestion = (value) => {
    editQuestion(value);
    const input = questionInput.current;
    input?.focus();
    requestAnimationFrame(() => input?.setSelectionRange(value.length, value.length));
  };
  const send = (event) => {
    event.preventDefault();
    if (!ime.current) void ask(compose.snapshot().question, scope);
  };
  const inputKey = (event) => {
    const native = event.nativeEvent;
    if (event.key === 'Enter' || event.key === 'Tab') {
      const inComposition = ime.current || native.isComposing || native.keyCode === 229;
      if (inComposition) { event.stopPropagation(); return; }
    }
    if (event.key === 'Enter') {
      event.stopPropagation();
      if (event.shiftKey) return;
      event.preventDefault();
      if (!event.repeat) send(event);
    } else if (showSuggestion && event.key === 'Escape') {
      compose.dismissSuggestion(suggestionKey);
      event.preventDefault();
      event.stopPropagation();
    } else if (showSuggestion && event.key === 'Tab' && focused
      && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      fillQuestion(suggestion);
    }
  };
  return <section className="elr-agent-slot" ref={measureWidth} hidden={!active} aria-label="阅读助手"
    data-agent-opaque={!glassEnabled || undefined} data-split={splitSideBySide ? 'inline' : undefined}>
    <div className="elr-agent-feed-frame">
      <div id={feedId} className="elr-agent-feed" ref={conversation}
        onWheel={() => { landmarkPause.current = false; }}
        onTouchMove={() => { landmarkPause.current = false; }}
        onKeyDown={() => { landmarkPause.current = false; }}
        onScroll={(event) => {
          const feed = event.currentTarget;
          follow.current = !landmarkPause.current && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 72;
        }}>
        {turns?.length === 0 && !pending && !preparing &&
          <EmptyState className="elr-agent-feed-empty" size="card" icon="chat" title="还没有对话记录" />}
        {turns === null && !issue && <EmptySkeleton variant="chat" rows={3} label="正在读取对话…" />}
        {turns?.map((turn, index) => <article className="elr-agent-turn" key={turn.id} data-scroll-turn={turn.id}>
          <div className="elr-agent-question">{turn.question}</div>
          {turn.quotes.length > 0 && <details className="elr-agent-sources elr-agent-sent-quotes">
            <summary>提问选段 · {turn.quotes.length}</summary>
            <QuoteList quotes={turn.quotes} onJump={onJump} />
          </details>}
          <AgentActivity turn={turn} visible={visible} manual={activityChoices[turn.id]}
            onToggle={open => session.toggleActivity(turn.id, open)} />
          <Answer turn={turn} onJump={onJump} renderAnswer={renderAnswer} visible={visible} />
          {!pending && index === turns.length - 1 && turn.followups?.length > 0 &&
            <div className="elr-agent-followups" role="group" aria-label="建议追问">
              {turn.followups.map((followup) => <button key={followup} type="button" className="elr-btn"
                onClick={() => fillQuestion(followup)}>{followup}</button>)}
            </div>}
        </article>)}
        {preparing && !pending && <article className="elr-agent-turn">
          <div className="elr-agent-question">{preparing}</div>
          <div className="elr-agent-meta" role="status">正在准备发送…</div>
        </article>}
        {pending && <article className="elr-agent-turn" key={pending.id} data-scroll-turn={pending.id}>
          <div className="elr-agent-question">{pending.question}</div>
          <AgentActivity turn={pending} running visible={active && visible} strength={activityStrength}
            manual={activityChoices[pending.id]} onToggle={open => session.toggleActivity(pending.id, open)} />
          {pending.text && <div className="elr-agent-stream">{pending.text}</div>}
        </article>}
        {issue && turns === null ? (
          <EmptyState size="card" icon="alert" title="无法读取对话记录"
            primaryAction={{ label: '重试', retry: true, onClick: () => setRetryLoad((attempt) => attempt + 1) }} />
        ) : <div className="elr-agent-error-slot">{issue && <div className="elr-agent-error" role="alert">{issue}</div>}</div>}
      </div>
    </div>
    <div ref={splitHandle} className="elr-agent-split" role="separator" tabIndex={0}
      aria-label="调整回答区和输入区大小" aria-controls={feedId}
      aria-orientation={splitSideBySide ? 'vertical' : 'horizontal'}
      aria-valuemin={0} aria-valuemax={100}
      onPointerDown={(event) => {
        if (event.button !== 0 || splitDrag.current) return;
        const handle = event.currentTarget;
        splitDrag.current = { ...splitMetrics(handle), id: event.pointerId,
          origin: splitSideBySide ? event.clientX : event.clientY };
        handle.focus({ preventScroll: true });
        handle.setPointerCapture(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        const drag = splitDrag.current;
        if (drag?.id !== event.pointerId) return;
        const point = splitSideBySide ? event.clientX : event.clientY;
        setComposeSize(event.currentTarget, drag.size + drag.origin - point, splitMetrics(event.currentTarget));
      }}
      onLostPointerCapture={(event) => {
        if (splitDrag.current?.id === event.pointerId) splitDrag.current = null;
      }}
      onKeyDown={(event) => {
        const [back, forward] = splitSideBySide ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
        if (splitDrag.current || ![back, forward, 'Home', 'End'].includes(event.key)) return;
        const metrics = splitMetrics(event.currentTarget);
        const delta = (event.key === back ? 1 : -1) * (event.shiftKey ? 32 : 12);
        const size = event.key === 'Home' ? metrics.max : event.key === 'End' ? metrics.min : metrics.size + delta;
        event.preventDefault();
        setComposeSize(event.currentTarget, size, metrics);
      }} />
    <form className="elr-agent-compose" onSubmit={send}>
      {quotes.length > 0 && <QuoteList quotes={quotes} onJump={onJump}
        onRemove={compose.remove} />}
      <div className="elr-agent-input">
        <textarea ref={questionInput} value={question} maxLength={readingAgentLimits.maxQuestionChars} rows={1}
          aria-label="向论文提问" placeholder={!showSuggestion && !busy && !pending ? "针对这篇论文提问…" : undefined} aria-describedby={showSuggestion ? suggestionId : undefined}
          onFocus={() => setFocused(true)}
          onBlur={() => { setFocused(false); ime.current = false; setComposing(false); }}
          onCompositionStart={() => { ime.current = true; setComposing(true); }}
          onCompositionEnd={() => { ime.current = false; setComposing(false); }}
          onChange={event => editQuestion(event.target.value)} onKeyDown={inputKey} />
        {showSuggestion && <>
          <div className="elr-agent-suggestion" aria-hidden="true"><span>{suggestion}</span><kbd data-visible={focused || undefined}>Tab</kbd></div>
          <span className="elr-agent-suggestion-description" id={suggestionId}>{suggestion}。按 Tab 采纳，按 Escape 隐藏。</span>
        </>}
      </div>
      <div className="elr-agent-actions">
        <div className="elr-agent-scope" role="group" aria-label="检索范围">
          <button type="button" aria-pressed={scope === 'paper'} onClick={() => setScope('paper')}>全文</button>
          <button type="button" aria-pressed={scope === 'page'} onClick={() => setScope('page')}>当前页</button>
        </div>
        <div className="elr-agent-send">
          <AgentModelMenu providers={providers} model={model} entry={modelEntry} custom={Boolean(override)}
            onChange={onModelChange} onSettings={onModelSettings} />
          {pending || busy ? <button key="stop" type="button" className="elr-btn elr-agent-submit" disabled={pending?.phase === 'stopping'} onClick={stop}>停止</button>
            : <button key="send" type="submit" className="elr-btn elr-agent-submit primary" disabled={!canSend || !question.trim()}>发送</button>}
        </div>
      </div>
      {(recovery.length > 0 || preparationIssue) && <div className="elr-agent-recovery">
        {preparationIssue && <div role="alert" className="elr-agent-error">{preparationIssue}</div>}
        {recovery.length > 0 && <button type="button" className="elr-btn" onClick={() => {
          const input = questionInput.current;
          const caret = compose.recover(input.selectionStart);
          if (caret === null) return;
          input.focus();
          requestAnimationFrame(() => input.setSelectionRange(caret, caret));
        }}>恢复上次提问</button>}
      </div>}
    </form>
  </section>;
});
