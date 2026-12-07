import React, { useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { createAgentSession } from '../../src/renderer/agent-session.mjs';
import { AgentPanel } from '../../src/renderer/agent-panel.jsx';
import { readingAgentLimits } from '../../src/reading-agent.mjs';
import { mediaCrop } from '../../src/renderer/pdf-media.mjs';
import { readPdfPageText } from '../../src/renderer/pdf-page-text.mjs';
import { useTranslationFont, translationFontMin, translationFontMax } from '../../src/renderer/translation-font.js';
import { AlbumPreviewCard, AmbientPreviewCard, ClockPreviewCard } from './media-cards.jsx';

const checked = (result) => {
  if (result?.ok === false) throw new Error(result.error || '无法使用当前模型完成这项任务。');
  return result;
};

function useCardJob() {
  const controller = useRef(null);
  const [state, setState] = useState({ busy: false, status: '', error: '' });
  useEffect(() => () => controller.current?.abort(), []);
  async function run(work) {
    if (controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    setState({ busy: true, status: '正在准备…', error: '' });
    try {
      await work(abort.signal, ({ phase }) => {
        if (!abort.signal.aborted && phase) setState({ busy: true, status: phase, error: '' });
      });
      if (!abort.signal.aborted) setState({ busy: false, status: '', error: '' });
    } catch (error) {
      if (!abort.signal.aborted) setState({ busy: false, status: '', error: error.message });
    } finally {
      if (controller.current === abort) {
        controller.current = null;
        if (abort.signal.aborted) setState({ busy: false, status: '任务已取消。', error: '' });
      }
    }
  }
  return { ...state, run, stop: () => controller.current?.abort() };
}

function TaskStatus({ job }) {
  return <>{job.status && <p role="status" aria-live="polite">{job.status}</p>}
    {job.error && <p role="alert">{job.error}</p>}
    {job.busy && <button type="button" onClick={job.stop}>停止任务</button>}
  </>;
}

function ModelChoice({ config, value, onChange, follow }) {
  return <select aria-label="翻译模型" value={value} onChange={(event) => onChange(event.target.value)}>
    {follow && <option value="">跟随通用翻译</option>}
    {config?.offline.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    {config?.online && <option value="online">{config.online.label}</option>}
  </select>;
}

export function ParallelModelSettings({ config, save, onSettings }) {
  const [problem, setProblem] = useState('');
  return <div className="preview-inline-controls">
    <ModelChoice config={config} value={config?.parallel || ''} follow onChange={async (parallel) => {
      if (!config) return;
      try { await save({ ...config, parallel }); setProblem(''); }
      catch (error) { setProblem(error.message); }
    }} />
    <button type="button" onClick={onSettings}>模型设置</button>
    {problem && <p role="alert">{problem}</p>}
  </div>;
}

export function PreviewModelDialog({ config, onSave, onClose }) {
  const dialog = useRef(null);
  const [selection, select] = useState(config?.selection || '');
  const [parallel, setParallel] = useState(config?.parallel || '');
  const [endpoint, setEndpoint] = useState(config?.online?.endpoint || '');
  const [model, setModel] = useState(config?.online?.model || '');
  const [effort, setEffort] = useState(config?.online?.effort || 'default');
  const [key, setKey] = useState('');
  const [problem, setProblem] = useState('');
  const [saving, setSaving] = useState(false);
  const enabled = endpoint.trim() && model.trim();
  useEffect(() => { dialog.current.showModal(); }, []);
  return <dialog ref={dialog} className="preview-mark-dialog" aria-label="模型设置" onCancel={(event) => {
    event.preventDefault(); if (!saving) onClose();
  }}>
    <h2>模型设置</h2>
    <form className="preview-model-form" onSubmit={async (event) => {
      event.preventDefault();
      setSaving(true);
      try { await onSave({ selection, parallel, online: { endpoint, model, effort }, key }); onClose(); }
      catch (error) { setProblem(error.message); setSaving(false); }
    }}>
      <label>兼容 API 地址<input placeholder="https://…/v1" value={endpoint} onChange={(event) => setEndpoint(event.target.value)} /></label>
      <label>在线模型 ID<input value={model} onChange={(event) => setModel(event.target.value)} /></label>
      <label>API Key<input type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} /></label>
      <p>密钥在本次预览进程中使用。</p>
      <label>在线模型思考强度<select value={effort} onChange={(event) => setEffort(event.target.value)}>
        {['default', 'low', 'medium', 'high'].map((value, index) => <option value={value} key={value}>{['服务商默认', '低', '中', '高'][index]}</option>)}
      </select></label>
      <label>通用翻译<ModelChoice config={{ ...config, online: enabled && { label: model } }} value={selection} onChange={select} /></label>
      <label>对照翻译<ModelChoice config={{ ...config, online: enabled && { label: model } }} value={parallel} onChange={setParallel} follow /></label>
      {problem && <p role="alert">{problem}</p>}
      <div className="preview-mark-actions"><button type="button" onClick={onClose} disabled={saving}>取消</button>
        <button type="submit" disabled={saving || !selection}>保存设置</button></div>
    </form>
  </dialog>;
}

function SelectionCard({ services, paper, config, selection }) {
  const [text, setText] = useState('');
  const [model, setModel] = useState('');
  const [result, setResult] = useState(null);
  const [font, changeFont] = useTranslationFont('tauri-selection-font', 14);
  const job = useCardJob();
  useEffect(() => {
    if (selection?.kind === 'translate') setText(selection.text.slice(0, 6000));
  }, [selection]);
  return <form className="preview-card-form" onSubmit={(event) => {
    event.preventDefault();
    void job.run(async (signal, progress) => setResult(checked(await services.request('translate', { paper, text,
      model: model || config?.selection }, signal, progress))));
  }}>
    <label>原文<textarea value={text} maxLength={6000} onChange={(event) => setText(event.target.value)} /></label>
    <div className="preview-inline-controls">
      {config && <ModelChoice config={config} value={model || config.selection} onChange={setModel} />}
      <button type="submit" disabled={job.busy || !text.trim()}>翻译选段</button>
      <button type="button" aria-label="缩小划词译文字号" disabled={font <= translationFontMin} onClick={() => changeFont(-1)}>A−</button>
      <button type="button" aria-label="放大划词译文字号" disabled={font >= translationFontMax} onClick={() => changeFont(1)}>A+</button>
    </div>
    <TaskStatus job={job} />
    {result && <section aria-label="划词译文" style={{ fontSize: `${font}px` }}><p>{result.text}</p><small>{result.modelName || result.model}</small></section>}
  </form>;
}

function TermsCard({ services, paper, selection, history, refresh }) {
  const [term, setTerm] = useState('');
  const job = useCardJob();
  useEffect(() => { if (selection?.kind === 'term') setTerm(selection.text.slice(0, 200)); }, [selection]);
  return <form className="preview-card-form" onSubmit={(event) => {
    event.preventDefault();
    void job.run(async (signal, progress) => {
      checked(await services.request('term', { paper, term }, signal, progress));
      await refresh();
    });
  }}>
    <label>术语<input value={term} maxLength={200} onChange={(event) => setTerm(event.target.value)} /></label>
    <button type="submit" disabled={job.busy || !term.trim()}>解释术语</button>
    <TaskStatus job={job} />
    {history?.terms?.filter((entry) => entry.body).map((entry) => <details key={entry.key || entry.term}>
      <summary>{entry.term}</summary><Markdown>{entry.body}</Markdown>
    </details>)}
  </form>;
}

async function readPages(job, numbers, signal, limit) {
  if (!job) throw new Error('PDF 尚未就绪。');
  const pages = [];
  let count = 0;
  for (const number of numbers) {
    signal.throwIfAborted();
    const content = await readPdfPageText(job, number).catch(() => null);
    const text = content?.text || '';
    const referenceText = content?.referenceText || '';
    pages.push({ page: number, text, referenceText });
    count += Math.max(text.length, referenceText.length);
    if (count >= limit) break;
    if (number % 6 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return pages;
}

const allPages = (total) => Array.from({ length: total }, (_, index) => index + 1);

function ResearchCard({ route, services, paper, pdfJob, total, history, refresh, onJump }) {
  const job = useCardJob();
  const [pageLines, setPageLines] = useState([]);
  const record = history?.[route];
  const references = route === 'references';
  function analyze(retry = false) {
    void job.run(async (signal, progress) => {
      const pages = await readPages(pdfJob.current, allPages(total), signal, 11_500_000);
      const values = pages.map((item) => references ? item.referenceText : item.text);
      const pageLineCounts = values.map((text) => text.split('\n').length);
      setPageLines(pageLineCounts);
      const text = values.join(references ? '\n' : '\n\n');
      if (!text.trim()) throw new Error('此 PDF 没有可提取的文字。');
      checked(await services.request(route, { paper, retry, text, pageLineCounts,
        pageTextLengths: values.map((text) => text.length) }, signal, progress));
      await refresh();
    });
  }
  function jump(entry) {
    if (Number.isInteger(entry.page)) return onJump({ page: entry.page });
    const index = entry.startLine;
    if (!Number.isFinite(index)) return;
    void (async () => {
      const controller = new AbortController();
      const counts = pageLines.length ? pageLines : (await readPages(pdfJob.current, allPages(total), controller.signal, 11_500_000))
        .map(({ referenceText }) => referenceText.split('\n').length);
      let tally = 0;
      const page = counts.findIndex((length) => { tally += length; return tally >= index; });
      if (page >= 0) onJump({ page: page + 1 });
    })().catch(() => {});
  }
  return <section className="preview-card-prose">
    <button type="button" disabled={!total || job.busy} onClick={() => analyze()}>{references ? '整理参考文献' : '分析论文'}</button>
    {(references ? record?.skipped > 0 : Boolean(record?.summaryDraft)) &&
      <button type="button" disabled={job.busy} onClick={() => analyze(true)}>重试剩余内容</button>}
    <TaskStatus job={job} />
    {record?.metadata?.model && <p><small>{record.metadata.actualModel || record.metadata.model}</small></p>}
    {references ? <ol>{record?.entries?.map((entry, index) => <li key={entry.startLine ?? index}>
      <p>{entry.title || entry.raw || entry.text}</p>
      <small>{[entry.year, entry.venue, entry.doi].filter(Boolean).join(' · ')}</small>
      {(entry.page || Number.isFinite(entry.startLine)) && <button type="button" onClick={() => jump(entry)}>定位原文</button>}
      {/^https:\/\//.test(entry.url || '') && <button type="button" onClick={() => void navigator.clipboard.writeText(entry.url)}>复制来源链接</button>}
    </li>)}</ol> : <Markdown>{record?.text || ''}</Markdown>}
  </section>;
}

function ContentCard({ services, paper, page, pdfJob, reading, active, incoming, history, refresh, onJump }) {
  const [assets, setAssets] = useState([]);
  const [selected, setSelected] = useState('');
  const [formula, setFormula] = useState('');
  const [messages, setMessages] = useState('');
  const job = useCardJob();
  const used = useRef(null);
  useEffect(() => {
    if (!active || !pdfJob.current) return;
    let alive = true;
    setAssets([]);
    setSelected('');
    setMessages('');
    reading.loadMedia(page).then((value) => {
      if (alive) setAssets(value);
    }).catch((error) => { if (alive) setMessages(error.message); });
    return () => { alive = false; };
  }, [active, page, pdfJob]);
  function explain(number, block, raw = '') {
    void job.run(async (signal, progress) => {
      const text = raw.trim() || block?.formulaText?.trim();
      if (text && (raw || block?.kind === 'formula')) {
        checked(await services.request('formula', { paper, page: number, formula: text }, signal, progress));
      } else if (block) {
        const proxy = await pdfJob.current.pdf.getPage(number);
        const image = (await reading.getAssets(number, [block], signal)).get(block.index)?.url;
        const position = mediaCrop(proxy.getViewport({ scale: 1 }), block.bounds);
        checked(await services.request('figure', { paper, page: number, image, position, kind: block.kind,
          caption: block.label || '' }, signal, progress));
      }
      await refresh();
    });
  }
  useEffect(() => {
    if (!incoming || incoming === used.current || !active || job.busy) return;
    used.current = incoming;
    explain(incoming.page, incoming.block);
  }, [incoming, active, job.busy]);
  return <div className="preview-card-form">
    <div className="preview-inline-controls">
      <label>当前页内容 <select value={selected} onChange={(event) => setSelected(event.target.value)}>
        <option value="">请选择图表或公式</option>{assets.map((block, index) => <option key={index} value={index}>
          {block.label || ({ figure: '插图', table: '表格', formula: '公式' })[block.kind]} · {index + 1}</option>)}
      </select></label>
      <button type="button" disabled={job.busy || selected === ''} onClick={() => explain(page, assets[Number(selected)])}>解释所选内容</button>
    </div>
    <label>公式<textarea value={formula} maxLength={4000} onChange={(event) => setFormula(event.target.value)} /></label>
    <button type="button" disabled={job.busy || !formula.trim()} onClick={() => explain(page, null, formula)}>解释输入的公式</button>
    {(job.status || job.error || job.busy) && <TaskStatus job={job} />}
    {messages && <p role="alert">{messages}</p>}
    {history?.figures?.map((entry) => <details key={entry.id}>
      <summary>{entry.title || (entry.kind === 'formula' ? '公式' : '图表')} · 第 {entry.page} 页</summary>
      <button type="button" onClick={() => onJump({ page: entry.page, rect: entry.position })}>定位原文</button>
      {entry.preview && <img alt="原文内容预览" src={entry.preview} />}
      <Markdown>{entry.text || entry.analysis || ''}</Markdown>
    </details>)}
  </div>;
}

function RecentCard({ services, active, paper, onOpen, onJump }) {
  const [list, setList] = useState([]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active) return;
    let alive = true;
    services.recent().then((papers) => { if (alive) setList(papers); })
      .catch((error) => { if (alive) setError(error.message); });
    return () => { alive = false; };
  }, [active, services]);
  return <div className="preview-recent-list">
    {list.map((item) => <button type="button" key={item.id}
      onClick={() => item.id === paper ? onJump({ page: item.page }) : void onOpen(item.id)}>
      <span>{item.name}</span><small>第 {item.page} 页</small>
    </button>)}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function PreviewCardContent({ type, active, services, paper, page, total, pdfJob, reading,
  selection, incoming, config, history, refresh, onJump, onOpen, onSettings }) {
  const agentSession = useMemo(createAgentSession, [paper]);
  useEffect(() => () => agentSession.close(), [agentSession]);
  const agentQuote = useMemo(() => selection?.kind === 'agent' ? { paper, quotes: [{ page: selection.page, text: selection.text }] } : null,
    [paper, selection]);
  const [agentModel, setAgentModel] = useState(null);
  if (type === 'selection') return <SelectionCard {...{ services, paper, config, selection }} />;
  if (type === 'terms') return <TermsCard {...{ services, paper, selection, history, refresh }} />;
  if (type === 'summary' || type === 'references') return <ResearchCard route={type} {...{ services, paper, pdfJob, total, history, refresh, onJump }} />;
  if (type === 'figure') return <ContentCard {...{ services, paper, page, pdfJob, reading, active, incoming, history, refresh, onJump }} />;
  if (type === 'recent') return <RecentCard {...{ services, active, paper, onOpen, onJump }} />;
  if (type === 'album') return <AlbumPreviewCard active={active} services={services} />;
  if (type === 'ambient') return <AmbientPreviewCard active={active} services={services} />;
  if (type === 'clock') return <ClockPreviewCard active={active} />;
  if (type === 'agent') {
    const online = config?.online;
    return <AgentPanel session={agentSession} active={active} paper={paper} page={page} ready={Boolean(total)} services={services.agent}
      providers={online ? [{ id: 'compatible', name: '兼容 API', models: [{ id: online.model, name: online.label }] }] : []}
      defaultModel={online ? { provider: 'compatible', model: online.model, reasoningEffort: online.effort } : null}
      modelPreference={agentModel}
      incoming={agentQuote}
      onModelSettings={onSettings} onModelChange={setAgentModel} onJump={onJump}
      readPages={async (scope, current, signal) => ({ pageCount: total, pages: await readPages(pdfJob.current,
        scope === 'paper' ? allPages(total) : [current], signal, readingAgentLimits.maxIndexChars) })}
      renderAnswer={(answer, citation) => <>{answer.split(/(\[S\d+\])/g).map((part, index) => /^\[S\d+\]$/.test(part)
        ? citation(part.slice(1, -1), index) : <Markdown key={index}>{part}</Markdown>)}</>} />;
  }
  return null;
}
