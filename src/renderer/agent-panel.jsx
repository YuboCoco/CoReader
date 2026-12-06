import React, { useEffect, useId, useRef, useState } from 'react';
import { normalizeReadingTurn, readingAgentLimits } from '../reading-agent.mjs';
import { availableEfforts, effortLabels } from '../model-capabilities.mjs';
import { EmptySkeleton, EmptyState } from './empty-state.jsx';
import './agent-panel.css';

const api = window.reader;
const phases = {
  indexing: '正在读取 PDF 文字…',
  planning: '正在确定检索方向…',
  reading: '正在匹配原文片段…',
  answering: '正在回答…',
  stopping: '正在停止…',
};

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

function Answer({ turn, onJump, renderAnswer }) {
  const cited = turn.sources.some((source) => source.cited);
  const shown = cited ? turn.sources.filter((source) => source.cited) : turn.sources;
  const renderSource = (id, key) => {
    const source = turn.sources.find((item) => item.id === id && item.cited);
    return source ? <SourceButton key={key} source={source} onJump={onJump} inline /> : null;
  };
  return <section className="elr-agent-answer">
    <div className="elr-agent-meta">{turn.metadata?.modelName || turn.metadata?.model || 'Agent'}
      {turn.metadata?.reasoningEffort ? ' · ' + turn.metadata.reasoningEffort : ''}
      {turn.scope === 'paper' ? ' · 全文检索' : ' · 当前页'}</div>
    <div className="elr-markdown">{renderAnswer(turn.text, renderSource)}</div>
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
}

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

function AgentModelMenu({ providers, model, entry, custom, onChange, onSettings }) {
  const id = useId();
  const menu = useRef(null);
  const efforts = availableEfforts(model?.provider, entry?.id, entry);
  const levels = ['default', ...efforts.ids];
  const level = Math.max(0, levels.indexOf(model?.reasoningEffort));
  const effort = levels[level];
  const strengthLabel = effort === 'default' && efforts.defaultId
    ? '默认（' + effortLabels[efforts.defaultId] + '）' : effortLabels[effort];
  const modelName = entry?.name || '选择模型';

  return <>
    <button type="button" className="elr-btn elr-agent-model-trigger" popoverTarget={id} aria-haspopup="dialog"
      title={modelName + (entry ? ' · ' + effortLabels[effort] : '')} aria-label={'Agent 模型：' + modelName}>
      <span>{modelName}</span><i aria-hidden="true" />
    </button>
    <div id={id} ref={menu} popover="auto" role="dialog" aria-label="阅读助手模型" className="elr-agent-model-menu">
      {providers?.length ? <>
        <div className="elr-agent-model-choice">
          <span aria-hidden="true">{modelName}<i /></span>
          <select aria-label="模型" value={custom ? model.provider + ':' + model.model : ''}
            onChange={(event) => {
              const key = event.target.value;
              if (!key) { onChange(null); return; }
              const divider = key.indexOf(':');
              onChange({ provider: key.slice(0, divider), model: key.slice(divider + 1), reasoningEffort: 'default' });
            }}>
            <option value="">跟随问答设置</option>
            {providers.map(({ id, name, models }) => <optgroup key={id} label={name}>
              {models.map((item) => <option value={id + ':' + item.id} key={item.id}>{item.name || item.id}</option>)}
            </optgroup>)}
          </select>
        </div>
        {entry && <div className="elr-agent-strength">
          <div className="elr-agent-strength-value"><span>推理强度</span><strong>{strengthLabel}</strong></div>
          {efforts.ids.length > 0 && <div className="elr-agent-strength-track"
            style={{ '--elr-strength': (level * 100 / efforts.ids.length) + '%' }}>
            <div className="elr-agent-strength-marks" aria-hidden="true">{levels.map((value) => <span key={value} />)}</div>
            <input type="range" min="0" max={efforts.ids.length} step="1" value={level}
              aria-label="推理强度" aria-valuetext={strengthLabel}
              onChange={(event) => onChange({ provider: model.provider, model: model.model,
                reasoningEffort: levels[Number(event.target.value)] })} />
          </div>}
        </div>}
      </> : providers ? (
        <EmptyState size="card" icon="sliders" title="还没有连接可用模型"
          primaryAction={{ label: '去连接', onClick: () => { menu.current.hidePopover(); onSettings(); } }} />
      ) : <EmptyState size="menu" title="正在读取可用模型…" />}
      {providers?.length > 0 && <button type="button" className="elr-btn" onClick={() => { menu.current.hidePopover(); onSettings(); }}>
        管理模型与账号
      </button>}
    </div>
  </>;
}

export function AgentPanel({ active, paper, page, ready, splitSideBySide, incoming, readPages, providers, defaultModel, services = api,
  modelPreference, onModelChange, onModelSettings, onJump, renderAnswer }) {
  const [turns, setTurns] = useState(null);
  const [retryLoad, setRetryLoad] = useState(0);
  const [question, setQuestion] = useState('');
  const [scope, setScope] = useState('paper');
  const [quotes, setQuotes] = useState([]);
  const [pending, setPending] = useState(null);
  const [issue, setIssue] = useState('');
  const conversation = useRef(null);
  const questionInput = useRef(null);
  const splitHandle = useRef(null);
  const splitDrag = useRef(null);
  const feedId = useId();
  const follow = useRef(true);
  const running = useRef(null);
  const lastIncoming = useRef(null);
  const findModel = (model) => providers?.find((provider) => provider.id === model?.provider)?.models
    .find((entry) => entry.id === model?.model);
  const override = findModel(modelPreference);
  const model = override ? modelPreference : defaultModel;
  const modelEntry = override || findModel(defaultModel);
  const canSend = ready && turns !== null && !pending && Boolean(modelEntry);

  const splitMetrics = (handle) => {
    const dimension = splitSideBySide ? 'offsetWidth' : 'offsetHeight';
    const compose = handle.nextElementSibling;
    const size = compose[dimension];
    const total = size + handle.previousElementSibling[dimension];
    const minimum = splitSideBySide ? 180
      : compose.querySelector('.elr-agent-actions').offsetHeight + 42 + compose.offsetHeight - compose.clientHeight
        + parseFloat(getComputedStyle(compose).paddingBottom) + 6;
    const max = Math.max(0, total - (splitSideBySide ? 112 : 48));
    return { size, total, min: Math.min(minimum, max), max };
  };

  const setComposeSize = (handle, size, { min, max }) => {
    const pixels = Math.round(Math.max(min, Math.min(max, size)));
    handle.parentElement.style.setProperty(splitSideBySide ? '--elr-agent-compose-width' : '--elr-agent-compose-height',
      `min(${pixels}px, max(0px, calc(100% - ${splitSideBySide ? 122 : 58}px)))`);
  };

  useEffect(() => {
    const handle = splitHandle.current;
    if (!handle) return;
    const sync = () => {
      const feed = handle.previousElementSibling;
      const compose = handle.nextElementSibling;
      const dimension = splitSideBySide ? 'offsetWidth' : 'offsetHeight';
      const total = feed[dimension] + compose[dimension];
      if (total) handle.setAttribute('aria-valuenow', String(Math.round(feed[dimension] / total * 100)));
    };
    const observer = new ResizeObserver(sync);
    observer.observe(handle.previousElementSibling);
    observer.observe(handle.nextElementSibling);
    sync();
    return () => { observer.disconnect(); splitDrag.current = null; };
  }, [splitSideBySide]);

  useEffect(() => {
    if (!active || turns !== null) return;
    let alive = true;
    services.agentHistory(paper).then((history) => {
      if (alive) setTurns(history.filter((turn) => turn && typeof turn === 'object').map(normalizeReadingTurn));
    }).catch((error) => {
      if (alive) setIssue(error.message || '读取 Agent 对话失败。');
    });
    return () => { alive = false; };
  }, [active, paper, retryLoad, turns, services]);

  useEffect(() => {
    if (!incoming || incoming.paper !== paper || lastIncoming.current === incoming) return;
    lastIncoming.current = incoming;
    setQuotes((previous) => {
      const next = [...previous];
      for (const quote of incoming.quotes) {
        if (next.length >= readingAgentLimits.maxQuotes) break;
        if (!next.some((item) => item.text === quote.text && item.page === quote.page && item.end === quote.end)) next.push(quote);
      }
      return next;
    });
  }, [incoming, paper]);

  useEffect(() => {
    const unsubscribe = services.onAgentProgress(({ request, phase, text }) => {
      if (running.current?.id !== request || running.current.controller.signal.aborted) return;
      setPending((previous) => previous?.id === request ? { ...previous, phase, text: text || previous.text } : previous);
    });
    return () => {
      unsubscribe();
      const job = running.current;
      running.current = null;
      if (job) {
        job.controller.abort();
        services.cancelJob(job.id).catch(() => {});
      }
    };
  }, [paper, services]);

  useEffect(() => {
    const feed = conversation.current;
    if (feed && active && follow.current) feed.scrollTop = feed.scrollHeight;
  }, [active, turns, pending]);

  const stop = () => {
    const job = running.current;
    if (!job) return;
    job.controller.abort();
    setPending((previous) => ({ ...previous, phase: 'stopping' }));
    services.cancelJob(job.id).catch(() => {});
  };

  async function ask(value, selectedScope) {
    const command = value.trim();
    if (!canSend || !command || running.current) return;
    const controller = new AbortController();
    const job = { id: crypto.randomUUID(), controller };
    running.current = job;
    const attached = [...quotes];
    setQuestion('');
    setQuotes([]);
    setIssue('');
    follow.current = true;
    setPending({ id: job.id, phase: 'indexing', question: command, text: '' });
    try {
      const source = await readPages(selectedScope, page, controller.signal);
      controller.signal.throwIfAborted();
      const response = await services.readerRequest('/agent', {
        ...model, ...source, paper, request: job.id, page, scope: selectedScope, question: command, quotes: attached,
      });
      controller.signal.throwIfAborted();
      if (!response.ok) throw new Error(response.error || 'Agent 问答失败。');
      if (running.current !== job) return;
      if (!response.turn) throw new Error('阅读助手未返回可展示的回答。');
      setTurns((previous) => [...previous, normalizeReadingTurn(response.turn)]);
    } catch (error) {
      if (running.current === job && !controller.signal.aborted) setIssue(error.message || 'Agent 问答失败。');
    } finally {
      if (running.current === job) {
        running.current = null;
        setPending(null);
      }
    }
  }

  const send = (event) => { event.preventDefault(); ask(question, scope); };
  return <section className="elr-agent-slot" hidden={!active} aria-label="阅读助手">
    <div className="elr-agent-feed-frame">
      <div id={feedId} className="elr-agent-feed" ref={conversation}
        onScroll={(event) => {
          const feed = event.currentTarget;
          follow.current = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 72;
        }}>
        {turns?.length === 0 && !pending &&
          <EmptyState className="elr-agent-feed-empty" size="card" icon="chat" title="还没有对话记录" />}
        {turns === null && !issue && <EmptySkeleton variant="chat" rows={3} label="正在读取对话…" />}
        {turns?.map((turn, index) => <article className="elr-agent-turn" key={turn.id}>
          <div className="elr-agent-question">{turn.question}</div>
          {turn.quotes.length > 0 && <details className="elr-agent-sources elr-agent-sent-quotes">
            <summary>提问选段 · {turn.quotes.length}</summary>
            <QuoteList quotes={turn.quotes} onJump={onJump} />
          </details>}
          <Answer turn={turn} onJump={onJump} renderAnswer={renderAnswer} />
          {!pending && index === turns.length - 1 && turn.followups?.length > 0 &&
            <div className="elr-agent-followups" role="group" aria-label="建议追问">
              {turn.followups.map((followup) => <button key={followup} type="button" className="elr-btn"
                onClick={() => { setQuestion(followup); questionInput.current?.focus(); }}>{followup}</button>)}
            </div>}
        </article>)}
        {pending && <article className="elr-agent-turn" aria-busy="true">
          <div className="elr-agent-question">{pending.question}</div>
          <div className="elr-agent-meta" role="status">{phases[pending.phase]}</div>
          {pending.text && <div className="elr-agent-stream">{pending.text}</div>}
        </article>}
        {issue && turns === null ? (
          <EmptyState size="card" icon="alert" title="无法读取对话记录"
            primaryAction={{ label: '重试', retry: true, onClick: () => { setIssue(''); setRetryLoad((attempt) => attempt + 1); } }} />
        ) : <div className="elr-agent-error-slot">{issue && <div className="elr-agent-error" role="alert">{issue}</div>}</div>}
      </div>
      {pending && pending.phase !== 'stopping' && <span className="elr-card-beam" aria-hidden="true" />}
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
        setComposeSize(event.currentTarget, drag.size + drag.origin - point, drag);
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
        onRemove={(index) => setQuotes((previous) => previous.filter((_, i) => i !== index))} />}
      <textarea ref={questionInput} value={question} maxLength={readingAgentLimits.maxQuestionChars} rows={2}
        aria-label="向论文提问" placeholder="例如，这篇论文怎样验证方法有效？"
        onChange={(event) => setQuestion(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault();
            ask(question, scope);
          }
        }} />
      <div className="elr-agent-actions">
        <div className="elr-agent-scope" role="group" aria-label="检索范围">
          <button type="button" aria-pressed={scope === 'paper'} onClick={() => setScope('paper')}>全文</button>
          <button type="button" aria-pressed={scope === 'page'} onClick={() => setScope('page')}>当前页</button>
        </div>
        <button type="button" className="elr-btn elr-agent-summarize" disabled={!canSend}
          onClick={() => ask('请总结当前页的主要内容，并保留关键术语和数据。', 'page')}>总结本页</button>
        <div className="elr-agent-send">
          <AgentModelMenu providers={providers} model={model} entry={modelEntry} custom={Boolean(override)}
            onChange={onModelChange} onSettings={onModelSettings} />
          {pending ? <button type="button" className="elr-btn" disabled={pending.phase === 'stopping'} onClick={stop}>停止</button>
            : <button type="submit" className="elr-btn primary" disabled={!canSend || !question.trim()}>发送</button>}
        </div>
      </div>
    </form>
  </section>;
}
