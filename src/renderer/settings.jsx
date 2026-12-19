import React, { useRef, useState } from 'react';
import { StableLabel } from './stable-label.jsx';
import { connectionNames, defaultLocalTranslationModel, effortLabels, localTranslationModels, resolveEffort } from '../model-capabilities.mjs';
import { invalidSavedEffort } from './model-efforts.mjs';
import { useModelEfforts } from './model-efforts-hook.js';

const localTranslation = 'local';
const followQuestion = 'configured';
const modelKey = (selection) => selection?.model ? selection.provider + ':' + selection.model : '';
const labelOf = (item) => item.label === item.id ? item.id : item.label + ' · ' + item.id;
const localOptions = new Map(Object.keys(localTranslationModels).map((id) =>
  [id === defaultLocalTranslationModel ? localTranslation : localTranslation + ':' + id, id]));

function ConnectedOptions({ connections }) {
  return Object.entries(connectionNames).map(([provider, name]) => {
    const models = connections[provider]?.models;
    return models?.length ? <optgroup key={provider} label={name}>
      {models.map((item) => <option key={item.id} value={provider + ':' + item.id}>{labelOf(item)}</option>)}
    </optgroup> : null;
  });
}

function taskModel(connections, selection) {
  const models = connections[selection?.provider]?.models || [];
  return models.find((item) => item.id === selection?.model)
    || (selection?.provider === 'workbuddy' && selection.model === 'default' ? models.find((item) => item.isDefault) : null);
}

function fromOption(connections, key) {
  const separator = key.indexOf(':');
  if (separator === -1) return null;
  const provider = key.slice(0, separator);
  const model = key.slice(separator + 1);
  const entry = taskModel(connections, { provider, model });
  return entry ? { provider, model, contextWindow: entry.contextWindow || '', images: 'auto' } : null;
}

function EffortSelect(props) {
  const { name, selection, entry, onChange, inherited, api = window.reader } = props;
  const service = useModelEfforts(api, selection?.provider, entry, { active: Boolean(entry) && !inherited });
  const activeEntry = service.entry || entry;
  const efforts = resolveEffort(selection?.provider, activeEntry?.id, activeEntry, selection?.effort);
  const invalid = !inherited && invalidSavedEffort(selection?.provider, selection?.effort, efforts, service.status);
  return <><EffortControl {...{ name, selection, entry, onChange, inherited, service, efforts }} />
    {invalid && <span className="model-effort-status">
      已保存的推理强度不可用
      <button type="button" className="model-effort-retry" onClick={() => onChange({ ...selection, effort: '' })}>清除旧档位</button>
    </span>}
  </>;
}

function EffortControl({ name, selection, entry, onChange, inherited, service, efforts }) {
  if (inherited) return <span className="model-effort-status" aria-label={name + ' · ' + inherited}>{inherited}</span>;
  if (!entry) {
    const label = effortLabels[efforts.id] || (efforts.source === 'unrecognized' ? '暂无法识别推理档位'
      : selection?.mode === localTranslation ? '不适用' : '未选模型');
    return <span className="model-effort-status" aria-label={name + ' · ' + label}>{label}</span>;
  }
  if (service.loading) {
    return <span className="model-effort-status" aria-label={name + ' · 正在读取推理档位…'}>正在读取推理档位…</span>;
  }
  if (service.failed) {
    return <span className="model-effort-status" aria-label={name + ' · 无法读取推理档位。' + service.error}>
      无法读取推理档位
      <button type="button" className="model-effort-retry" onClick={service.retry}>重试</button>
    </span>;
  }
  if (service.status === 'none') {
    const label = service.toggleOnly ? '仅支持开关' : '无可调档位';
    return <span className="model-effort-status" aria-label={name + ' · ' + label}>{label}</span>;
  }
  if (service.status === 'unrecognized') {
    return <span className="model-effort-status" aria-label={name + ' · 暂无法识别推理档位'}>暂无法识别推理档位</span>;
  }
  if (efforts.ids.length < 2) {
    const label = effortLabels[efforts.id] || (efforts.source === 'unrecognized' ? '暂无法识别推理档位' : '不适用');
    return <span className="model-effort-status" aria-label={name + ' · ' + label}>{label}</span>;
  }
  return <select aria-label={name} value={efforts.id}
    onChange={(event) => onChange({ ...selection, effort: event.target.value })}>
    {!efforts.id && <option value="" disabled>未指定推理强度</option>}
    {efforts.ids.map((id) => <option key={id} value={id}>{effortLabels[id]}</option>)}
  </select>;
}

function effortForSave(selection, entry) {
  if (!selection || !entry) return selection;
  if (selection.provider === 'workbuddy') return selection;
  const effort = resolveEffort(selection.provider, entry.id, entry, selection.effort);
  return { ...selection, effort: effort.send ? effort.id : '' };
}

export function ModelSettings({ value, connections, offlineModels, updating, onSave, api = window.reader }) {
  // An untouched field follows a refreshed snapshot. Explicit null is a user choice.
  const [question = value.model ? value : null, setQuestion] = useState();
  const [translation = value.translation, setTranslation] = useState();
  const [parallel = value.parallelTranslation ?? null, setParallel] = useState();
  const effortDrafts = useRef(new Map());
  const chooseModel = (task, previous, next) => {
    if (previous?.provider === 'workbuddy') {
      effortDrafts.current.set(task + modelKey(previous), previous.effort || '');
    }
    return next?.provider === 'workbuddy'
      ? { ...next, effort: effortDrafts.current.get(task + modelKey(next)) || '' } : next;
  };
  const [openAlexKey, setOpenAlexKey] = useState('');
  const [clearOpenAlex, setClearOpenAlex] = useState(false);
  const [status, setStatus] = useState(null);
  const [pending, setPending] = useState('');
  const hasModels = Object.values(connections).some((item) => item.models.length > 0);
  const installed = new Set(offlineModels?.filter((item) => item.installed).map((item) => item.id));
  const availableLocalOptions = new Map([...localOptions].filter(([, id]) => offlineModels === undefined || installed.has(id)));
  const selectedLocal = (selection) => [...availableLocalOptions].find(([, id]) => id === (selection?.model || defaultLocalTranslationModel));
  const loading = Object.keys(connections).length < Object.keys(connectionNames).length;
  const questionEntry = taskModel(connections, question);
  const translationEntry = translation.mode === 'separate' ? taskModel(connections, translation) : null;
  const parallelEntry = parallel?.mode === 'separate' ? taskModel(connections, parallel) : null;
  const questionChoice = questionEntry ? { ...question, model: questionEntry.id } : null;
  const translationLocal = translation.mode === localTranslation ? selectedLocal(translation) : null;
  const fallbackLocal = availableLocalOptions.values().next().value;
  const translationChoice = translationEntry ? { ...translation, model: translationEntry.id }
    : translationLocal ? { mode: localTranslation, model: translationLocal[1] }
      : questionEntry && (offlineModels !== undefined || translation.mode === followQuestion) ? { mode: followQuestion }
        : fallbackLocal ? { mode: localTranslation, model: fallbackLocal } : null;
  const translationOption = translationChoice?.mode === localTranslation
    ? selectedLocal(translationChoice)?.[0] ?? ''
    : modelKey(translationChoice) || translationChoice?.mode || '';
  const parallelOption = parallel?.mode === localTranslation
    ? selectedLocal(parallel)?.[0] ?? ''
    : parallelEntry ? modelKey(parallel) : '';

  async function submit(action) {
    setPending(action);
    setStatus(null);
    try {
      if (action === 'save') {
        const config = await api.saveModel({ question: effortForSave(questionChoice, questionEntry),
          translation: effortForSave(translationChoice, translationEntry),
          parallelTranslation: parallelOption ? effortForSave(parallel, parallelEntry) : null, openAlexKey, clearOpenAlex });
        onSave(config);
      } else {
        await api.testModel(effortForSave(questionChoice, questionEntry));
        setStatus({ text: '连接成功，模型已返回结果。' });
      }
    } catch (error) {
      setStatus({ error: true, text: error.message });
    } finally {
      setPending('');
    }
  }

  return <form className="model-settings-form" onSubmit={(event) => { event.preventDefault(); submit('save'); }}>
    <div className="model-section-title"><h3>任务模型</h3></div>
    <fieldset disabled={Boolean(pending || updating)}>
      <div className="model-task-grid">
        <div className="model-task model-task-columns" aria-hidden="true">
          <span>任务</span><div className="model-picker"><span>模型</span><span>推理强度</span></div>
        </div>
        <div className="model-task">
          <label className="model-task-title" htmlFor="question-model">问答</label>
          <div className="model-picker">
            <select id="question-model" disabled={!hasModels} value={modelKey(questionChoice)}
              onChange={(event) => { setStatus(null); setQuestion(chooseModel("question", questionChoice, fromOption(connections, event.target.value))); }}>
              <option value="">{hasModels ? '选择问答模型' : loading ? '正在检测已连接账号…' : '先在上方连接账号'}</option>
              <ConnectedOptions connections={connections} />
            </select>
            <EffortSelect name="问答推理强度" selection={questionChoice} entry={questionEntry} onChange={setQuestion} api={api} />
          </div>
        </div>
        <div className="model-task">
          <label className="model-task-title" htmlFor="translation-model">翻译</label>
          <div className="model-picker">
            <select id="translation-model" value={translationOption} onChange={(event) => {
              const selected = event.target.value;
              const localModel = availableLocalOptions.get(selected);
              const model = chooseModel("translation", translationChoice, fromOption(connections, selected));
              setTranslation(localModel ? { mode: localTranslation, model: localModel }
                : model ? { ...model, mode: 'separate' } : { mode: followQuestion });
              setStatus(null);
            }}>
              <option value="" disabled>{hasModels ? '选择翻译模型' : '请下载离线模型或连接在线账号'}</option>
              {[...availableLocalOptions].map(([option, id]) => <option key={id} value={option}>{localTranslationModels[id].label}（离线）</option>)}
              {questionEntry && <option value={followQuestion}>跟随问答模型</option>}
              <ConnectedOptions connections={connections} />
            </select>
            <EffortSelect name="翻译推理强度" selection={translationChoice} entry={translationEntry} onChange={setTranslation} api={api}
              inherited={translationChoice?.mode === followQuestion ? '随问答模型' : undefined} />
          </div>
        </div>
        <div className="model-task">
          <label className="model-task-title" htmlFor="parallel-translation-model">对照翻译</label>
          <div className="model-picker">
            <select id="parallel-translation-model" value={parallelOption} onChange={(event) => {
              const selected = event.target.value;
              const localModel = availableLocalOptions.get(selected);
              const model = chooseModel("parallel", parallel, fromOption(connections, selected));
              setParallel(localModel ? { mode: localTranslation, model: localModel }
                : model ? { ...model, mode: 'separate' } : null);
              setStatus(null);
            }}>
              <option value="">跟随通用翻译</option>
              {[...availableLocalOptions].map(([option, id]) => <option key={id} value={option}>{localTranslationModels[id].label}（离线）</option>)}
              <ConnectedOptions connections={connections} />
            </select>
            <EffortSelect name="对照翻译推理强度" selection={parallel} entry={parallelEntry} onChange={setParallel} api={api}
              inherited={parallelOption ? undefined : '随通用翻译'} />
          </div>
        </div>
      </div>
      <details className="advanced-config"><summary>高级设置</summary>
        <div className="advanced-config-content">
        <div className="model-advanced-conditional" data-visible={Boolean(questionChoice)} inert={!questionChoice}>
        <div>
          <label>上下文窗口（tokens）
            <input type="number" min="4096" max="4000000" value={questionChoice?.contextWindow ?? ''}
              placeholder="留空自动设置" onChange={(event) => setQuestion({ ...questionChoice, contextWindow: event.target.value })} />
          </label>
          <div className="setting-field-group">
            <span id="model-images-label" className="setting-field-label">图像输入</span>
            <div className="elr-segmented-control" role="group" aria-labelledby="model-images-label">
              {[['auto', '自动'], ['yes', '开启'], ['no', '关闭']].map(([id, text]) => (
                <button key={id} type="button" aria-pressed={(questionChoice?.images || 'auto') === id}
                  onClick={() => setQuestion({ ...questionChoice, images: id })}>{text}</button>
              ))}
            </div>
          </div>
        </div></div>
        <label>OpenAlex API Key（可选）
          <input type="password" autoComplete="off" value={openAlexKey} onChange={(event) => setOpenAlexKey(event.target.value)}
            placeholder={value.hasOpenAlexKey ? '已保存，留空继续使用' : '用于整理参考文献'} />
        </label>
        {value.hasOpenAlexKey && <label className="check-label">
          <input type="checkbox" checked={clearOpenAlex} onChange={(event) => setClearOpenAlex(event.target.checked)} />清除 OpenAlex 密钥
        </label>}
        </div>
      </details>
    </fieldset>
    <footer className="dialog-actions">
      <div className="form-feedback-slot">{status && <p role={status.error ? 'alert' : 'status'} className={status.error ? 'form-error' : 'form-ok'}>{status.text}</p>}</div>
      <div className="model-settings-actions">
        <button className="model-test-action" type="button" disabled={Boolean(!questionEntry || pending || updating)} onClick={() => submit('test')}>
          <StableLabel busy={pending === 'test'}>{pending === 'test' ? '测试中…' : '测试问答模型'}</StableLabel>
        </button>
        <button className="primary" type="submit" disabled={Boolean(pending || updating || loading)}>
          <StableLabel busy={pending === 'save'}>{pending === 'save' ? '保存中…' : '保存设置'}</StableLabel>
        </button>
      </div>
    </footer>
  </form>;
}
