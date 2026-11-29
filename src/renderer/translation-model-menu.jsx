import React, { useId } from 'react';
import { availableEfforts, effortLabels } from '../model-capabilities.mjs';
import './translation-model-menu.css';

export function TranslationModelMenu({ providers, model, entry, onChange, t }) {
  const id = useId();
  const title = t('popup.model');
  const selectionLabel = entry?.name || t('popup.followModel');
  const efforts = entry && model.provider !== 'local' ? availableEfforts(model.provider, entry.id, entry) : null;
  const effort = efforts?.ids.includes(model.reasoningEffort) ? model.reasoningEffort : 'default';
  const defaultLabel = efforts?.defaultId
    ? t('effort.followNamed', { effort: effortLabels[efforts.defaultId] })
    : t('effort.follow');

  const modelOption = (label, provider, option) => {
    const checked = option ? model?.provider === provider && model?.model === option.id : !model;
    return <label className="elr-translation-model-option" key={option?.id || id}>
      <input type="radio" name={id} checked={checked} onChange={() => onChange(option ? {
        provider, model: option.id, ...(provider === 'local' ? {} : { reasoningEffort: 'default' }),
      } : null)} />
      <span>{label}</span>
      <span className="elr-translation-model-check" aria-hidden="true">✓</span>
    </label>;
  };

  return <>
    <button type="button" className="elr-card-control elr-inline-control elr-agent-model-trigger elr-popup-model-trigger"
      popoverTarget={id} aria-haspopup="dialog"
      aria-label={title + ' · ' + selectionLabel} title={selectionLabel}>
      <span>{selectionLabel}</span><i aria-hidden="true" />
    </button>
    <div id={id} popover="auto" role="dialog" aria-label={title}
      className="elr-agent-model-menu elr-translation-model-menu">
      <div className="elr-translation-model-options" role="radiogroup" aria-label={title}>
        {modelOption(t('popup.followModel'))}
        {providers.map(({ id: provider, name, models }) => <div key={provider} role="group" aria-label={name}>
          <div className="elr-translation-model-group" aria-hidden="true">{name}</div>
          {models.map((option) => modelOption(option.name || option.id, provider, option))}
        </div>)}
      </div>
      {efforts?.ids.length > 0 && <label className="elr-translation-model-effort">
        <span>{t('effort.label')}</span>
        <select value={effort} onChange={(event) => onChange({ ...model, reasoningEffort: event.target.value })}>
          <option value="default">{defaultLabel}</option>
          {efforts.ids.map((value) => <option value={value} key={value}>{effortLabels[value]}</option>)}
        </select>
      </label>}
    </div>
  </>;
}
