import React, { useState } from 'react';
import chatgptIcon from '../../assets/providers/chatgpt.png';
import deepseekIcon from '../../assets/providers/deepseek.ico';
import kimiIcon from '../../assets/providers/kimi.png';
import workbuddyIcon from '../../assets/providers/workbuddy.svg';
import glmIcon from '../../assets/providers/glm.png';
import claudeIcon from '../../assets/providers/claude.png';
import arkIcon from '../../assets/providers/volcengine-ark.svg';

export const providerIcons = { chatgpt: chatgptIcon, deepseek: deepseekIcon, kimi: kimiIcon, glm: glmIcon, claude: claudeIcon, workbuddy: workbuddyIcon, doubao: arkIcon };

export function ProviderIcon({ provider, className }) {
  const icon = provider === 'kimi-code' ? 'kimi' : provider;
  const src = Object.hasOwn(providerIcons, icon) ? providerIcons[icon] : undefined;
  const [failed, setFailed] = useState('');
  if (src && failed !== src) {
    return <img className={className} src={src} alt="" draggable={false} onError={() => setFailed(src)} />;
  }
  return <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {provider === 'compatible'
      ? <path d="M5 5 2 8l3 3m6-6 3 3-3 3M9 4 7 12" />
      : <path d="M3 4h10v3H3zM3 9h10v3H3zM5 5.5h.1M5 10.5h.1" />}
  </svg>;
}
