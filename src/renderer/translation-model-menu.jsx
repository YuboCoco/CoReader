import React, { useEffect, useId } from 'react';
import { resolveEffort, effortLabels } from '../model-capabilities.mjs';
import { invalidSavedEffort } from './model-efforts.mjs';
import { useModelEfforts } from './model-efforts-hook.js';
import './translation-model-menu.css';

export function TranslationModelMenu({ providers, model, entry, onChange, t, embedded = false, disabled = false,
  title = t('popup.model'), followLabel = t('popup.followModel'), effectiveLabel, onOpen }) {
  const id = useId();
  useEffect(() => { if (embedded) void onOpen?.(); }, [embedded, onOpen]);
  const selectionLabel = entry?.name || followLabel;
  const service = useModelEfforts(typeof window !== 'undefined' ? window.reader : null, model?.provider, entry,
    { active: Boolean(entry) });
  const activeEntry = service.entry || entry;
  const efforts = resolveEffort(model?.provider, activeEntry?.id, activeEntry, model?.reasoningEffort);
  const showEffort = service.loading || service.failed || service.status === 'none'
    || efforts.ids.length > 0 || efforts.source === 'unrecognized';

  const modelOption = (label, provider, option) => {
    const checked = option ? model?.provider === provider && model?.model === option.id : !model;
    return <label className="elr-translation-model-option" key={option?.id || id}>
      <input type="radio" name={id} checked={checked} disabled={disabled} onChange={() => onChange(option ? {
        provider, model: option.id,
      } : null)} />
      <span>{label}</span>
      <span className="elr-translation-model-check" aria-hidden="true">✓</span>
    </label>;
  };

  return <>
    {!embedded && <button type="button" className="elr-card-control elr-inline-control elr-agent-model-trigger elr-popup-model-trigger"
      popoverTarget={id} aria-haspopup="dialog"
      aria-label={title + ' · ' + selectionLabel} title={selectionLabel}>
      <span>{selectionLabel}</span><i aria-hidden="true" />
    </button>}
    <div id={id} popover={embedded ? undefined : 'auto'} role={embedded ? undefined : 'dialog'} aria-label={embedded ? undefined : title}
      onToggle={embedded ? undefined : (event) => { if (event.newState === 'open') void onOpen?.(); }}
      className={embedded ? 'elr-parallel-model-options' : 'elr-agent-model-menu elr-translation-model-menu'}>
      <div className="elr-translation-model-options" role="radiogroup" aria-label={title}>
        {effectiveLabel && <div className="elr-translation-model-group">后续翻译模型 · {effectiveLabel}</div>}
        {modelOption(followLabel)}
        {providers.map(({ id: provider, name, models }) => <div key={provider} role="group" aria-label={name}>
          <div className="elr-translation-model-group" aria-hidden="true">{name}</div>
          {models.map((option) => modelOption(option.name || option.id, provider, option))}
        </div>)}
      </div>
      {showEffort && <label className="elr-translation-model-effort">
        <span>{t('effort.label')}</span>
        {service.loading ? <strong>正在读取推理档位…</strong>
          : service.failed ? <span className="elr-translation-model-effort-failed">
            <strong>无法读取推理档位</strong>
            <button type="button" className="elr-btn" onClick={service.retry}>{t('retry')}</button>
          </span>
            : service.status === 'none' ? <strong>{service.toggleOnly ? '仅支持开关' : '无可调档位'}</strong>
              : efforts.ids.length < 2 ? <strong>{effortLabels[efforts.id] || t('effort.unrecognized')}</strong>
                : <select value={efforts.id} disabled={disabled} onChange={(event) => onChange({ ...model, reasoningEffort: event.target.value })}>
                  {!efforts.id && <option value="" disabled>{t('effort.unspecified')}</option>}
                  {efforts.ids.map((value) => <option value={value} key={value}>{effortLabels[value]}</option>)}
                </select>}
      </label>}
      {invalidSavedEffort(model?.provider, model?.reasoningEffort, efforts, service.status) && <div className="elr-translation-model-effort">
        <span>已保存的推理强度不可用</span>
        <button type="button" className="elr-btn" disabled={disabled} onClick={() => onChange({ ...model, reasoningEffort: '' })}>清除旧档位</button>
      </div>}
    </div>
  </>;
}
