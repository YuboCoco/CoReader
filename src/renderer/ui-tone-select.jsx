import React from 'react';
import { UI_TONES, uiToneName } from './ui-themes.mjs';

export function UiToneSelect({ value = 'default', onChange, translate, className = '', ...props }) {
  const option = (id) => (
    <option key={id} value={id} data-tone-preview={id}>{uiToneName(id, translate)}</option>
  );
  return (
    <select {...props} className={('elr-tone-select ' + className).trim()} data-tone-preview={value}
      value={value} onChange={(event) => onChange(event.target.value)}>
      {Object.entries(UI_TONES).map(([group, tones]) => group === 'system' ? tones.map(option) : (
        <optgroup key={group} label={translate('tone.' + group)}>{tones.map(option)}</optgroup>
      ))}
    </select>
  );
}
