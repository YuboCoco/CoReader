import React, { useEffect, useRef, useState } from 'react';
import { extractAccentFromUrl } from '../../src/renderer/bing-wallpaper.mjs';
import { useCardSetting } from './media-cards.jsx';

export function useWorkspaceAppearance(services) {
  const [settings, set] = useCardSetting('workspace-appearance', { scheme: 'dark', bing: false, accent: true, date: '' });
  const [items, setItems] = useState([]);
  const [image, setImage] = useState(null);
  const [error, setError] = useState('');
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const dark = settings.scheme === 'system' ? systemDark : settings.scheme === 'dark';
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystemDark(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.previewScheme = dark ? 'dark' : 'light';
  }, [dark]);
  useEffect(() => {
    if (!settings.bing || !services) return;
    let active = true;
    setError('');
    services.wallpapers().then((entries) => {
      if (!entries.length) throw new Error('暂时无法取得 Bing 壁纸。');
      if (active) setItems(entries);
    }).catch((reason) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [settings.bing, services]);
  const date = items.some((entry) => entry.date === settings.date) ? settings.date : items[0]?.date;
  useEffect(() => {
    if (!settings.bing || !date || !services) { setImage(null); return; }
    let active = true;
    services.wallpaper(date).then((data) => {
      if (active) setImage('data:image/jpeg;base64,' + data);
    }).catch((reason) => { if (active) setError(reason.message); });
    return () => { active = false; };
  }, [settings.bing, services, date]);
  useEffect(() => {
    const root = document.documentElement;
    let active = true;
    if (settings.bing && image) {
      root.dataset.previewWallpaper = '';
      root.style.setProperty('--preview-wallpaper', 'url("' + image + '")');
      if (settings.accent) extractAccentFromUrl(image, dark).then((palette) => {
        if (active && palette) root.style.setProperty('--elr-bing-brand', palette.brand);
      }).catch(() => {});
    }
    return () => {
      active = false;
      delete root.dataset.previewWallpaper;
      root.style.removeProperty('--preview-wallpaper');
      root.style.removeProperty('--elr-bing-brand');
    };
  }, [settings.bing, settings.accent, image, dark]);
  return { settings, set, items, date, error };
}

export function WorkspaceAppearance({ appearance, close }) {
  const ref = useRef(null);
  useEffect(() => { ref.current.showModal(); }, []);
  const { settings, set, items, date, error } = appearance;
  const update = (key, value) => set((previous) => ({ ...previous, [key]: value }));
  return <dialog ref={ref} className="preview-mark-dialog preview-model-form" aria-label="工作区外观"
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <h2>工作区外观</h2>
    <label>主题 <select value={settings.scheme} onChange={(event) => update('scheme', event.target.value)}>
      <option value="dark">深色</option><option value="light">浅色</option><option value="system">跟随系统</option>
    </select></label>
    <label><span><input type="checkbox" checked={settings.bing} onChange={(event) => update('bing', event.target.checked)} /> Bing 壁纸</span></label>
    {settings.bing && <>
      <label>壁纸日期 <select value={date || ''} disabled={!items.length} onChange={(event) => update('date', event.target.value)}>
        {items.map((item) => <option key={item.date} value={item.date}>{item.title || item.date}</option>)}
      </select></label>
      <label><span><input type="checkbox" checked={settings.accent} onChange={(event) => update('accent', event.target.checked)} /> 根据壁纸选取强调色</span></label>
    </>}
    {error && <p role="status">{error}</p>}
    <button type="button" onClick={close}>完成</button>
  </dialog>;
}
