import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { uiToneClass } from './ui-themes.mjs';
import { UiToneSelect } from './ui-tone-select.jsx';
import { connectionNames } from '../model-capabilities.mjs';
import { AccountConnections, prepareAccountFaces, preloadAccountIcons } from './account-connections.jsx';
import { settingsData } from './settings-data.mjs';
import { modelEffortsStore } from './model-efforts.mjs';
import { ModelSettings } from './settings.jsx';
import { glassTintPreference, primeGlassSurface } from './liquid-glass.mjs';
import {
  chooseBingSaveDir,
  getBingWallpaperState,
  isBingFavorited,
  loadBingSaveDir,
  openBingSaveDir,
  prepareWallpaperGallery,
  refreshBingWallpapers,
  subscribeBingWallpaper,
  toggleBingFavorite,
} from './bing-wallpaper.mjs';
import {
  ALBUM_INTERVAL_MAX,
  ALBUM_INTERVAL_MIN,
  ALBUM_INTERVAL_OPTIONS,
  ALBUM_ORDER_OPTIONS,
  ALBUM_TRANSITION_OPTIONS,
  normalizeAlbumInterval,
  normalizeAlbumOrder,
  normalizeAlbumTransition,
  readReaderSettings,
  translate,
  writeReaderSettings,
} from './reader-view.js';
import { reduceMotion } from './surface-motion.js';
import { useOfflineModels } from './offline-models.js';
import { StableLabel } from './stable-label.jsx';

function knownConnections(entries = []) {
  const byProvider = new Map(entries.map((item) => [item.provider, item]));
  return Object.fromEntries(Object.keys(connectionNames).filter((key) => byProvider.has(key))
    .map((key) => [key, byProvider.get(key)]));
}

export function prepareSettings(api) {
  const data = settingsData(api);
  const icons = preloadAccountIcons();
  if (window.requestIdleCallback) {
    Promise.all(icons).then(() => window.requestIdleCallback(() => prepareAccountFaces(data.connections.peek()))).catch(() => {});
  }
  prepareWallpaperGallery();
  void loadBingSaveDir().catch(() => {});
  for (const resource of [data.config, data.connections, data.account]) {
    if (!resource.peek()) void resource.read().catch(() => {});
  }
}

export function ModelCenter({ api = window.reader, version, availableUpdate, initialTab = 'models', initialSection = '', navigationKey = 0, onUpdateFound, onOpenUpdate, onClose, onSave, onConnectionsChange, onReplayTour }) {
  const data = settingsData(api);
  const dialog = useRef(null);
  const mounted = useRef(false);
  const connectionUpdates = useRef({});
  const [value, setValue] = useState(data.config.peek);
  const [problem, setProblem] = useState('');
  const [connections, setConnections] = useState(() => knownConnections(data.connections.peek()));
  const [account, setAccount] = useState(data.account.peek);
  const effortStore = modelEffortsStore(api);
  const effortVersion = useSyncExternalStore(effortStore.subscribe, effortStore.getVersion);
  const [accountPending, setAccountPending] = useState('');
  const [accountProblem, setAccountProblem] = useState(null);
  const [updating, setUpdating] = useState(0);
  const [tab, setTab] = useState(() => (['models', 'display', 'reading'].includes(initialTab) ? initialTab : 'models'));
  const [visitedTabs, setVisitedTabs] = useState([]);
  const [highlightedSection, setHighlightedSection] = useState('');
  const [display, setDisplay] = useState(() => readReaderSettings());
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMessage, setUpdateMessage] = useState('');
  const tabMounted = (id) => tab === id || visitedTabs.includes(id);
  const modelsMounted = tabMounted('models');
  const offline = useOfflineModels(modelsMounted ? api?.offlineModels : null);

  async function checkUpdateNow() {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    setUpdateMessage('');
    try {
      const next = await api.checkForUpdate(true);
      if (!mounted.current) return;
      onUpdateFound?.(next);
      setUpdateMessage(next ? '' : '已是最新版本');
    } catch (error) {
      if (mounted.current) setUpdateMessage(error?.message || '检查更新失败');
    } finally {
      if (mounted.current) setCheckingUpdate(false);
    }
  }

  function updateDisplay(patch) {
    writeReaderSettings(patch);
    setDisplay((previous) => ({ ...previous, ...patch }));
  }

  function applyConnection(connection) {
    const entries = data.connections.peek();
    if (entries) data.connections.write([...entries.filter((item) => item.provider !== connection.provider), connection]);
    if (mounted.current) setConnections((previous) => ({ ...previous, [connection.provider]: connection }));
  }

  useLayoutEffect(() => {
    const node = dialog.current;
    mounted.current = true;
    node.showModal();
    primeGlassSurface(node);
    return () => {
      mounted.current = false;
      if (node.open) node.close();
    };
  }, []);

  useEffect(() => {
    setVisitedTabs((previous) => previous.includes(tab) ? previous : [...previous, tab]);
  }, [tab]);

  useEffect(() => {
    if (!modelsMounted) return;
    data.config.read().then((config) => {
      if (mounted.current) setValue((previous) => JSON.stringify(previous) === JSON.stringify(config) ? previous : config);
    }).catch((error) => {
      if (mounted.current) setProblem(error.message);
    });
    data.account.read().then((info) => {
      if (mounted.current) setAccount(info);
    }).catch((error) => {
      if (mounted.current) setAccountProblem({ error: true, text: error.message });
    });
    data.connections.read().then((entries) => {
      if (!mounted.current) return;
      const next = knownConnections(entries);
      setConnections((previous) => {
        for (const key of Object.keys(connectionUpdates.current)) {
          if (previous[key]) next[key] = previous[key];
        }
        return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
      });
    }).catch((error) => {
      if (mounted.current) setProblem(error.message);
    });
  }, [data, modelsMounted]);

  // Per-model effort probes patch the shared connections snapshot. Merge only
  // those capability fields so pending local connection edits survive.
  useEffect(() => {
    if (!effortVersion) return;
    const entries = data.connections.peek();
    if (!Array.isArray(entries)) return;
    const patched = knownConnections(entries).workbuddy;
    if (!patched) return;
    setConnections((previous) => {
      const current = previous.workbuddy;
      if (!current) return previous;
      const keys = ['efforts', 'defaultEffort', 'unrecognizedEfforts', 'toggleOnly'];
      let changed = false;
      const models = (current.models || []).map((oldModel) => {
        const nextModel = (patched.models || []).find((item) => item.id === oldModel.id);
        if (!nextModel) return oldModel;
        const merged = { ...oldModel };
        let local = false;
        for (const key of keys) {
          const hasNext = Object.hasOwn(nextModel, key);
          const hasOld = Object.hasOwn(merged, key);
          if (!hasNext && !hasOld) continue;
          if ((hasNext && !hasOld) || JSON.stringify(merged[key]) !== JSON.stringify(nextModel[key])) {
            if (hasNext) merged[key] = nextModel[key];
            else delete merged[key];
            local = true;
          }
        }
        if (!local) return oldModel;
        changed = true;
        return merged;
      });
      if (!changed) return previous;
      return { ...previous, workbuddy: { ...current, models } };
    });
  }, [effortVersion, data]);

  useEffect(() => {
    const nextTab = ['models', 'display', 'reading'].includes(initialTab) ? initialTab : 'models';
    setTab(nextTab);
  }, [initialTab, navigationKey]);

  useEffect(() => {
    if (!initialSection) {
      setHighlightedSection('');
      return undefined;
    }
    let timer = null;
    const raf = window.requestAnimationFrame(() => {
      const target = dialog.current?.querySelector(`[data-setting-section="${initialSection}"]`);
      if (target) {
        target.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' });
        setHighlightedSection(initialSection);
        timer = window.setTimeout(() => {
          if (mounted.current) setHighlightedSection('');
        }, 1600);
      }
    });
    return () => {
      window.cancelAnimationFrame(raf);
      if (timer) window.clearTimeout(timer);
    };
  }, [initialTab, initialSection, navigationKey]);

  async function refresh(provider, force = true) {
    connectionUpdates.current[provider] = true;
    const finish = provider === 'workbuddy' && force ? effortStore.beginConnectionChange() : null;
    setUpdating((count) => count + 1);
    try {
      const connection = await api.getModelConnection(provider, force);
      applyConnection(connection);
      onConnectionsChange();
      return connection;
    } finally {
      finish?.();
      if (mounted.current) setUpdating((count) => count - 1);
    }
  }

  async function update(provider, input) {
    connectionUpdates.current[provider] = true;
    const finish = provider === 'workbuddy' ? effortStore.beginConnectionChange() : null;
    setUpdating((count) => count + 1);
    try {
      applyConnection(await api.updateModelConnection(provider, input));
      onConnectionsChange();
    } finally {
      finish?.();
      if (mounted.current) setUpdating((count) => count - 1);
    }
  }

  async function useAccount(action, operation) {
    setAccountPending(operation);
    setAccountProblem(null);
    try {
      const info = await action();
      data.account.write(info);
      if (!mounted.current) {
        onConnectionsChange();
        return;
      }
      connectionUpdates.current.chatgpt = true;
      setAccount(info);
      applyConnection({ provider: 'chatgpt', connected: info.connected, models: [] });
      if (info.revocationFailed) setAccountProblem({ error: true, text: '本地账号已退出。可在 ChatGPT 设置中撤销远程授权。' });
      else if (operation === 'login' && !info.connected) setAccountProblem({ text: '账号已登录，请允许阅读器使用订阅额度。' });
      await refresh('chatgpt');
    } catch (error) {
      if (mounted.current) setAccountProblem({ error: true, text: error.message });
    } finally {
      if (mounted.current) setAccountPending('');
    }
  }

  function close() {
    api.chatgptCancel().catch(() => {});
    onClose();
  }

  const tabs = [
    { id: 'models', label: '模型与账号', panelId: 'model-center-panel-models' },
    { id: 'display', label: '显示设置', panelId: 'model-center-panel-display' },
    { id: 'reading', label: '阅读设置', panelId: 'model-center-panel-reading' },
  ];

  function onTabKeyDown(event, index) {
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    setTab(tabs[next].id);
    event.currentTarget.parentElement?.children[next]?.focus();
  }

  const tone = uiToneClass(display.uiTone);
  return <dialog className={'settings model-center' + tone} ref={dialog} aria-labelledby="model-center-title"
    data-settings-glass={display.glassEnabled !== false ? '' : undefined}
    onCancel={(event) => { event.preventDefault(); close(); }}>
    <div className="model-center-chrome">
      <header className="model-center-header">
        <h2 id="model-center-title">模型设置</h2>
        <div className="model-center-version">
          {version && <span>CoReader {version}</span>}
          {api?.checkForUpdate && (availableUpdate ? (
            <button type="button" className="model-center-update-check" onClick={onOpenUpdate}>
              查看新版 {availableUpdate.version}
            </button>
          ) : (
            <button type="button" className="model-center-update-check" disabled={checkingUpdate} onClick={checkUpdateNow}>
              {checkingUpdate ? '检查中…' : '检查更新'}
            </button>
          ))}
          {!availableUpdate && updateMessage && (
            <span className="model-center-update-status" role="status">{updateMessage}</span>
          )}
          <button type="button" className="quiet" aria-label="关闭设置" onClick={close}>×</button>
        </div>
      </header>
      <div className="model-center-tabs" data-active-tab={tab} role="tablist" aria-label="设置分类">
        {tabs.map((item, index) => {
          const selected = tab === item.id;
          return <button key={item.id} id={'model-center-tab-' + item.id} type="button" role="tab"
            aria-selected={selected} aria-controls={item.panelId} tabIndex={selected ? 0 : -1}
            onClick={() => setTab(item.id)} onKeyDown={(event) => onTabKeyDown(event, index)}>{item.label}</button>;
        })}
      </div>
    </div>
    <section id="model-center-panel-models" role="tabpanel" aria-labelledby="model-center-tab-models" className="model-center-pane" hidden={tab !== 'models'}>
      {modelsMounted && <>
      {problem && <p className="model-center-error" role="alert">{problem}</p>}
      <AccountConnections api={api} connections={connections} glassEnabled={display.glassEnabled !== false} tone={tone} onUpdate={update} onRefresh={(provider, force) => provider === 'chatgpt'
        ? useAccount(() => api.chatgptStatus(), 'refresh') : refresh(provider, force)}
        chatgpt={{ account, pending: accountPending, problem: accountProblem,
          onLogin: (id) => useAccount(() => api.chatgptLogin(id), 'login'),
          onCancel: () => api.chatgptCancel().catch(() => {}),
          onSelect: (id) => useAccount(() => api.chatgptSelect(id), 'select'),
          onSignOut: () => useAccount(() => api.chatgptLogout(), 'logout') }} />
      {value ? <ModelSettings api={api} value={value} connections={connections} offlineModels={api?.offlineModels ? offline.data?.models ?? [] : undefined}
        updating={Boolean(updating || accountPending)} onSave={(config) => { data.config.write(config); onSave(config); }} />
        : !problem && <div className="model-center-loading" role="status" aria-label="正在读取模型配置">
          {[0, 1, 2].map((row) => <div key={row} aria-hidden="true"><span /><span /><span /></div>)}
        </div>}
      {api?.offlineModels && <OfflineModelDownloads service={api.offlineModels} offline={offline} />}
      </>}
    </section>
    <section id="model-center-panel-display" role="tabpanel" aria-labelledby="model-center-tab-display" className="model-center-pane" hidden={tab !== 'display'}>
      {tabMounted('display') && <DisplaySettings api={api} value={display} onChange={updateDisplay} highlightedSection={highlightedSection} />}
    </section>
    <section id="model-center-panel-reading" role="tabpanel" aria-labelledby="model-center-tab-reading" className="model-center-pane" hidden={tab !== 'reading'}>
      {tabMounted('reading') && <ReadingSettings value={display} onChange={updateDisplay} onReplayTour={onReplayTour} />}
    </section>
  </dialog>;
}

function OfflineModelDownloads({ service, offline }) {
  const { data, progress, refresh } = offline;
  const [pending, setPending] = useState('');
  const [problem, setProblem] = useState('');
  async function run(action, call) {
    setProblem('');
    setPending(action);
    try { await call(); }
    catch (error) {
      const message = error?.message || String(error);
      if (message !== 'CANCELED') setProblem(message);
    } finally {
      await refresh();
      setPending('');
    }
  }
  const busy = Boolean(pending || data?.active);
  const displayDir = data?.dir?.replace(/^\\\\\?\\UNC\\/i, () => '\\\\').replace(/^\\\\\?\\([A-Za-z]:\\)/, '$1');
  return <div className="display-setting-group offline-model-downloads">
    <h3>离线翻译模型</h3>
    {displayDir && <div className="bing-wallpaper-dir-setting offline-model-directory">
      <div className="bing-wallpaper-dir-head">
        <span>模型保存目录</span>
        <div className="offline-model-actions">
          <button type="button" disabled={busy} onClick={() => void run('choose', service.chooseDir)}>更改目录</button>
          <button type="button" disabled={Boolean(pending)} onClick={() => void run('open', service.openDir)}>打开目录</button>
          <button type="button" disabled={busy || data.isDefault} onClick={() => void run('reset', service.resetDir)}>恢复默认</button>
        </div>
      </div>
      <div className="bing-wallpaper-dir-path" title={displayDir}>{displayDir}</div>
    </div>}
    {data?.models.map((model) => {
      const running = data.active === model.id || pending === model.id;
      const bundled = model.installed && (model.source === 'bundled' || model.removable === false);
      const downloaded = model.installed && !bundled;
      return <div className="display-setting-row" key={model.id}>
        <span>{model.name}{downloaded && <span className="offline-model-installed">已安装 · 用户下载</span>}
          {bundled && <span className="setting-current-value">随应用提供</span>}<span className="setting-current-value">
          {Math.round(model.bytes / 1048576).toLocaleString('zh-CN')} MiB
          {running ? <> · 下载 <span className="stable-percent">{progress?.id === model.id ? progress.percent : 0}%</span></> : !model.installed && ' · 未安装'}
        </span></span>
        <div className="offline-model-actions">
          <button type="button" className={running ? undefined : downloaded ? 'is-destructive' : 'primary'} disabled={!running && busy}
            onClick={() => running ? service.cancel().catch(() => setProblem('无法取消下载。'))
              : downloaded ? void run('remove', () => service.remove(model.id)) : void run(model.id, () => service.download(model.id))}>
            <StableLabel busy={running}>{running ? '取消下载' : downloaded ? '卸载' : bundled ? '下载到模型目录' : '下载'}</StableLabel>
          </button>
        </div>
      </div>;
    })}
    <div className="form-feedback-slot">{(problem || offline.problem) && <p role="alert" className="model-center-error">{problem || offline.problem}</p>}</div>
  </div>;
}

function DisplaySettings({ api = window.reader, value, onChange, highlightedSection = '' }) {
  const glassEnabled = value.glassEnabled !== false;
  const albumInterval = normalizeAlbumInterval(value.albumInterval);
  const isPresetInterval = ALBUM_INTERVAL_OPTIONS.some((item) => item.value === albumInterval);
  const [customIntervalMode, setCustomIntervalMode] = useState(() => !isPresetInterval);
  const [customDraft, setCustomDraft] = useState(() => String(albumInterval));
  const customInputRef = useRef(null);
  const albumOrder = normalizeAlbumOrder(value.albumOrder);
  const albumTransition = normalizeAlbumTransition(value.albumTransition);

  useEffect(() => {
    if (!isPresetInterval) setCustomIntervalMode(true);
    setCustomDraft(String(albumInterval));
  }, [albumInterval, isPresetInterval]);

  const handleIntervalSelect = (event) => {
    const raw = event.target.value;
    if (raw === 'custom') {
      setCustomIntervalMode(true);
      setCustomDraft(String(albumInterval));
      window.requestAnimationFrame(() => {
        customInputRef.current?.focus();
        customInputRef.current?.select();
      });
      return;
    }
    setCustomIntervalMode(false);
    onChange({ albumInterval: normalizeAlbumInterval(raw) });
  };

  const commitCustomInterval = (rawText) => {
    const parsed = Math.round(Number(rawText));
    if (Number.isFinite(parsed) && parsed >= ALBUM_INTERVAL_MIN) {
      const clamped = Math.min(ALBUM_INTERVAL_MAX, parsed);
      onChange({ albumInterval: clamped });
      setCustomDraft(String(clamped));
    } else {
      setCustomDraft(String(albumInterval));
    }
  };

  return <div className="display-settings">
    <div className="display-setting-group">
      <h3>界面主题</h3>
      <label>主题
        <UiToneSelect aria-label="界面主题" value={value.uiTone || 'default'} translate={translate}
          onChange={(uiTone) => onChange({ uiTone })} />
      </label>
      <label>PDF 页面配色
        <select value={value.theme || 'default'} onChange={(event) => onChange({ theme: event.target.value })}>
          <optgroup label="浅色纸张">
            <option value="default">默认</option><option value="paper">纸张纹理</option><option value="eye">护眼黄</option>
            <option value="ivory">柔白</option><option value="mist">雾蓝</option><option value="sage">浅青绿</option><option value="linen">细麻纹</option>
          </optgroup>
          <optgroup label="深色纸张">
            <option value="dark-slate">玄夜深灰</option><option value="dark-midnight">深夜靛蓝</option>
            <option value="dark-sepia">暖墨褐纸</option><option value="dark-forest">墨绿夜读</option><option value="dark-oled">极夜纯黑</option>
          </optgroup>
        </select>
      </label>
      {api?.pdfium && <>
        <label>首选 PDF 渲染引擎
          <select aria-label="PDF 渲染引擎" value={value.pdfRendererPreference === 'pdfjs' ? 'pdfjs' : 'pdfium'}
            onChange={(event) => onChange({ pdfRendererPreference: event.target.value })}>
            <option value="pdfium">{api.pdfium.advancedSettings ? 'PDFium' : 'PDFium 单 worker（默认）'}</option>
            <option value="pdfjs">PDF.js</option>
          </select>
        </label>
        {api.pdfium.advancedSettings && value.pdfRendererPreference !== 'pdfjs' && <label>PDFium 工作进程数
          <select value={value.pdfiumWorkerCount === 2 ? '2' : '1'}
            onChange={(event) => onChange({ pdfiumWorkerCount: Number(event.target.value) })}>
            <option value="1">单 worker</option>
            <option value="2">双 worker</option>
          </select>
        </label>}
        {api.pdfium.advancedSettings && value.pdfRendererPreference !== 'pdfjs' && <label>PDFium 高清预渲染
          <input className="elr-glass-switch" type="checkbox" role="switch" checked={value.pdfiumPrefetch === true}
            onChange={(event) => onChange({ pdfiumPrefetch: event.target.checked })} />
        </label>}
      </>}
      {(value.uiTone === 'prism-light' || value.uiTone === 'prism-dark') && (
        <div className="display-setting-row">
          <span id="setting-aurora-mode-label">流光动画</span>
          <div className="elr-segmented-control" role="group" aria-labelledby="setting-aurora-mode-label">
            <button type="button" aria-pressed={(value.auroraMode || 'smooth') === 'smooth'} onClick={() => onChange({ auroraMode: 'smooth' })}>流畅优先</button>
            <button type="button" aria-pressed={value.auroraMode === 'quality'} onClick={() => onChange({ auroraMode: 'quality' })}>效果优先</button>
            <button type="button" aria-pressed={value.auroraMode === 'off'} onClick={() => onChange({ auroraMode: 'off' })}>关闭</button>
          </div>
        </div>
      )}
    </div>
    <BingWallpaperSettings value={value} onChange={onChange} highlighted={highlightedSection === 'bing-wallpaper'} />
    <div className="display-setting-group">
      <h3>液态玻璃</h3>
      <label>启用液态玻璃
        <input className="elr-glass-switch" type="checkbox" role="switch" checked={glassEnabled}
          onChange={(event) => onChange({ glassEnabled: event.target.checked })} />
      </label>
      <label>选词区域卡片透明
        <input className="elr-glass-switch" type="checkbox" role="switch" checked={value.selectionPopupTransparent !== false}
          onChange={(event) => onChange({ selectionPopupTransparent: event.target.checked })} />
      </label>
      {[['glassTintLight', '浅色玻璃着色强度'], ['glassTintDark', '深色玻璃着色强度']].map(([key, label]) => {
        const tint = glassTintPreference(value[key]);
        const percent = Math.round(tint * 100) + '%';
        return <label key={key}>{label}
          <span className="elr-glass-slider">
            <input type="range" min="0" max="1.5" step="0.05" value={tint} disabled={!glassEnabled} aria-label={label} aria-valuetext={percent}
              onChange={(event) => onChange({ [key]: event.target.valueAsNumber })} />
            <output aria-hidden="true">{percent}</output>
          </span>
        </label>;
      })}
    </div>
    <div className="display-setting-group">
      <h3>功能栏布局</h3>
      <div className="display-setting-row">
        <span id="setting-dock-label">停靠位置</span>
        <div className="elr-segmented-control" role="group" aria-labelledby="setting-dock-label">
          <button type="button" aria-pressed={(value.dock || 'right') !== 'bottom'} onClick={() => onChange({ dock: 'right' })}>侧边</button>
          <button type="button" aria-pressed={value.dock === 'bottom'} onClick={() => onChange({ dock: 'bottom' })}>下方</button>
        </div>
      </div>
      <div className="display-setting-row">
        <span id="setting-side-dock-label">常驻位置（含目录与工具按钮）</span>
        <div className="elr-segmented-control" role="group" aria-labelledby="setting-side-dock-label">
          <button type="button" aria-pressed={value.sideDock === 'left'} onClick={() => onChange({ sideDock: 'left', ...(value.dock === 'bottom' ? { dock: 'right' } : {}) })}>常驻左侧</button>
          <button type="button" aria-pressed={(value.sideDock || 'right') !== 'left'} onClick={() => onChange({ sideDock: 'right', ...(value.dock === 'bottom' ? { dock: 'right' } : {}) })}>常驻右侧</button>
        </div>
      </div>
      {(value.dock || 'right') === 'right' ? <div className="display-setting-row">
        <span id="setting-columns-label">侧边功能栏列数</span>
        <div className="elr-segmented-control" role="group" aria-labelledby="setting-columns-label">
          <button type="button" aria-pressed={Number(value.featureColumns) !== 2} onClick={() => onChange({ featureColumns: 1 })}>一列</button>
          <button type="button" aria-pressed={Number(value.featureColumns) === 2} onClick={() => onChange({ featureColumns: 2 })}>两列</button>
        </div>
      </div> : null}
    </div>
    <div className={'display-setting-group' + (highlightedSection === 'album' ? ' is-highlighted' : '')}
      id="setting-section-album" data-setting-section="album">
      <h3>相册卡片</h3>
      <div className="display-setting-row">
        <label htmlFor="setting-album-interval">相册轮播时长</label>
        <div className="settings-album-interval">
          <select id="setting-album-interval" aria-label="相册轮播时长"
            value={customIntervalMode || !isPresetInterval ? 'custom' : String(albumInterval)}
            onChange={handleIntervalSelect}>
            {ALBUM_INTERVAL_OPTIONS.map((item) => <option key={item.value} value={String(item.value)}>{item.label}</option>)}
            <option value="custom">自定义…</option>
          </select>
          {(customIntervalMode || !isPresetInterval) && (
            <div className="settings-custom-interval">
              <input ref={customInputRef} type="number" min={ALBUM_INTERVAL_MIN} max={ALBUM_INTERVAL_MAX} step="1"
                aria-label="自定义轮播时长（秒）" value={customDraft}
                onChange={(event) => {
                  const nextText = event.target.value;
                  setCustomDraft(nextText);
                  const parsed = Math.round(Number(nextText));
                  if (Number.isFinite(parsed) && parsed >= ALBUM_INTERVAL_MIN && parsed <= ALBUM_INTERVAL_MAX) {
                    onChange({ albumInterval: parsed });
                  }
                }}
                onBlur={(event) => commitCustomInterval(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitCustomInterval(event.currentTarget.value);
                  }
                }} />
              <span className="settings-input-unit">秒</span>
            </div>
          )}
        </div>
      </div>
      <div className="display-setting-row">
        <span id="setting-album-order-label">轮播顺序</span>
        <div className="elr-segmented-control" role="group" aria-labelledby="setting-album-order-label">
          {ALBUM_ORDER_OPTIONS.map((item) => (
            <button key={item.value} type="button" aria-pressed={albumOrder === item.value}
              onClick={() => onChange({ albumOrder: item.value })}>{item.label}</button>
          ))}
        </div>
      </div>
      <label>照片切换方式
        <select aria-label="照片切换方式" value={albumTransition}
          onChange={(event) => onChange({ albumTransition: normalizeAlbumTransition(event.target.value) })}>
          {ALBUM_TRANSITION_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>
    </div>
  </div>;
}

function BingWallpaperSettings({ value, onChange, highlighted = false }) {
  const [wallpaper, setWallpaper] = useState(() => getBingWallpaperState());
  const [galleryMode, setGalleryMode] = useState('recent');
  const [savingFav, setSavingFav] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(false);
  const [favStatus, setFavStatus] = useState('');
  const galleryRef = useRef(null);
  useEffect(() => {
    const unsub = subscribeBingWallpaper(setWallpaper);
    if (!getBingWallpaperState().saveDir) void loadBingSaveDir().catch(() => {});
    return unsub;
  }, []);

  const enabled = Boolean(value.bingWallpaperEnabled);
  const market = value.bingWallpaperMarket === 'en-US' ? 'en-US' : 'zh-CN';
  const blur = Number.isFinite(Number(value.bingWallpaperBlur)) ? Math.max(0, Math.min(16, Number(value.bingWallpaperBlur))) : 0;
  const dim = Number.isFinite(Number(value.bingWallpaperDim)) ? Math.max(0, Math.min(75, Number(value.bingWallpaperDim))) : 28;
  const dynamicColor = value.bingWallpaperDynamicColor !== false;
  const selectedDate = value.bingWallpaperDate || '';
  const active = wallpaper.activeItem;
  const favorited = isBingFavorited(active, wallpaper.favorites);
  const showingFavorites = galleryMode === 'favorites' && wallpaper.favorites.length > 0;
  const galleryItems = [...(showingFavorites ? wallpaper.favorites : wallpaper.items)].reverse();

  useEffect(() => {
    const el = galleryRef.current;
    if (el && enabled) el.scrollTop = el.scrollHeight;
  }, [enabled, galleryMode, galleryItems.length]);

  const formatShortDate = (raw) => (/^\d{8}$/.test(raw) ? raw.slice(4, 6) + '-' + raw.slice(6, 8) : raw);

  const handleToggleFavorite = async () => {
    if (!active || savingFav) return;
    setSavingFav(true);
    setFavStatus('');
    try {
      const res = await toggleBingFavorite(active);
      if (res?.favorited) {
        setFavStatus(res.savedPath ? '已收藏并保存到：' + res.savedPath : '已收藏当前壁纸');
      } else {
        setFavStatus('已取消收藏（本地已下载文件保留）');
      }
    } catch (error) {
      setFavStatus(error?.message || '收藏失败');
    } finally {
      setSavingFav(false);
    }
  };

  const handleChooseSaveDir = async () => {
    setFavStatus('');
    try {
      await chooseBingSaveDir();
    } catch (error) {
      setFavStatus(error?.message || '设置目录失败');
    }
  };

  const handleOpenSaveDir = async () => {
    setFavStatus('');
    try {
      await openBingSaveDir();
    } catch (error) {
      setFavStatus(error?.message || '打开目录失败');
    }
  };

  return <div className={'display-setting-group' + (highlighted ? ' is-highlighted' : '')}
    id="setting-section-bing-wallpaper" data-setting-section="bing-wallpaper">
    <h3>Bing 每日壁纸</h3>
    <label>启用 Bing 每日壁纸
      <input className="elr-glass-switch" type="checkbox" role="switch" checked={enabled}
        onChange={(event) => onChange({ bingWallpaperEnabled: event.target.checked })} />
    </label>
    <div className="display-setting-row">
      <span id="setting-bing-market-label">
        壁纸来源
        <span className="setting-current-value">当前：{market === 'en-US' ? '国际区' : '中国区'}</span>
      </span>
      <div className="elr-segmented-control" role="group" aria-labelledby="setting-bing-market-label">
        <button type="button" aria-pressed={market === 'zh-CN'} onClick={() => onChange({ bingWallpaperMarket: 'zh-CN' })}>中国区</button>
        <button type="button" aria-pressed={market === 'en-US'} onClick={() => onChange({ bingWallpaperMarket: 'en-US' })}>国际区</button>
      </div>
    </div>
    <div className="bing-wallpaper-dir-setting">
      <div className="bing-wallpaper-dir-head">
        <span>壁纸保存目录</span>
        <div className="bing-wallpaper-dir-actions">
          <button type="button" onClick={handleChooseSaveDir}>选择目录</button>
          <button type="button" onClick={handleOpenSaveDir}>打开目录</button>
        </div>
      </div>
      <div className="bing-wallpaper-dir-path" title={wallpaper.saveDir || '默认图片目录'}>
        {wallpaper.saveDir || '默认图片目录'}
      </div>
    </div>
    <label>跟随壁纸提取主题强调色
      <input className="elr-glass-switch" type="checkbox" role="switch" checked={dynamicColor} disabled={!enabled}
        onChange={(event) => onChange({ bingWallpaperDynamicColor: event.target.checked })} />
    </label>
    <label>背景模糊
      <span className="elr-glass-slider">
        <input type="range" min="0" max="16" step="1" value={blur} disabled={!enabled} aria-label="背景模糊" aria-valuetext={blur + 'px'}
          onChange={(event) => onChange({ bingWallpaperBlur: event.target.valueAsNumber })} />
        <output aria-hidden="true">{blur}px</output>
      </span>
    </label>
    <label>可读性遮罩
      <span className="elr-glass-slider">
        <input type="range" min="0" max="75" step="1" value={dim} disabled={!enabled} aria-label="可读性遮罩" aria-valuetext={dim + '%'}
          onChange={(event) => onChange({ bingWallpaperDim: event.target.valueAsNumber })} />
        <output aria-hidden="true">{dim}%</output>
      </span>
    </label>
    {enabled && (
      <>
        <div className="bing-wallpaper-meta">
          <div className="bing-wallpaper-caption">
            <strong>{active?.title || (wallpaper.loading ? '正在获取 Bing 今日壁纸…' : '暂无壁纸信息')}</strong>
            <span>{active?.copyright || (wallpaper.offline ? '当前处于离线缓存模式' : wallpaper.error || '')}</span>
          </div>
          <div className="bing-wallpaper-actions">
            <button type="button" aria-pressed={favorited} disabled={!active || savingFav} onClick={handleToggleFavorite}>
              <StableLabel busy={savingFav}>{savingFav ? '保存中…' : favorited ? '★ 已收藏' : '☆ 收藏并下载'}</StableLabel>
            </button>
            {selectedDate && (
              <button type="button" onClick={() => onChange({ bingWallpaperDate: '' })}>跟随今日</button>
            )}
            <button type="button" disabled={wallpaper.loading} onClick={async () => {
              setManualRefresh(true);
              try { await refreshBingWallpapers(true); } finally { setManualRefresh(false); }
            }}>
              {manualRefresh ? '刷新中…' : '刷新'}
            </button>
          </div>
        </div>
        <div className="form-feedback-slot">{favStatus && <p className="bing-wallpaper-status" role="status">{favStatus}</p>}</div>
        {wallpaper.favorites.length > 0 && (
          <div className="elr-segmented-control" role="group" aria-label="壁纸列表切换">
            <button type="button" aria-pressed={!showingFavorites} onClick={() => setGalleryMode('recent')}>
              近期壁纸
            </button>
            <button type="button" aria-pressed={showingFavorites} onClick={() => setGalleryMode('favorites')}>
              已收藏 ({wallpaper.favorites.length})
            </button>
          </div>
        )}
        {galleryItems.length > 0 && (
          <div ref={galleryRef} className="bing-wallpaper-grid" role="group" aria-label={showingFavorites ? '已收藏壁纸' : '近期 Bing 壁纸'}>
            {galleryItems.map((item) => {
              const itemMarket = item.market || market;
              const isSelected = active?.date === item.date && (active?.market || market) === itemMarket;
              const isItemFav = isBingFavorited(item, wallpaper.favorites);
              return <button key={itemMarket + '-' + item.date} type="button" className="bing-wallpaper-card"
                aria-pressed={isSelected} title={`${item.date} ${item.title || ''}`.trim()}
                onClick={() => onChange({
                  bingWallpaperEnabled: true,
                  bingWallpaperMarket: itemMarket,
                  bingWallpaperDate: !showingFavorites && item.date === wallpaper.items[0]?.date && !selectedDate ? '' : item.date,
                })}>
                <span className="bing-wallpaper-card-face">
                  <img src={item.thumbUrl} alt={item.title || item.date} loading="lazy" />
                  {isItemFav && <span className="bing-wallpaper-star" aria-hidden="true">★</span>}
                  <span className="bing-wallpaper-date">{formatShortDate(item.date)}</span>
                </span>
              </button>;
            })}
          </div>
        )}
      </>
    )}
  </div>;
}

function ReadingSettings({ value, onChange, onReplayTour }) {
  return <div className="display-settings">
    <div className="display-setting-group">
      <h3>划词翻译</h3>
      <label>划词后自动翻译
        <input className="elr-glass-switch" type="checkbox" role="switch" checked={Boolean(value.autoTranslateSelection)}
          onChange={(event) => onChange({ autoTranslateSelection: event.target.checked })} />
      </label>
      <label>选中文本时自动打开翻译浮窗
        <input className="elr-glass-switch" type="checkbox" role="switch" checked={Boolean(value.popupOn)}
          onChange={(event) => onChange({ popupOn: event.target.checked })} />
      </label>
    </div>
    <div className="display-setting-group">
      <h3>对照阅读</h3>
      <label>打开文章后自动翻译全文
        <input className="elr-glass-switch" type="checkbox" role="switch" checked={Boolean(value.autoTranslatePaper)}
          onChange={(event) => onChange({ autoTranslatePaper: event.target.checked })} />
      </label>
    </div>
    <div className="display-setting-group">
      <h3>阅读操作</h3>
      <div className="display-setting-row">
        <span id="setting-capsule-label">
          阅读工具栏位置
          <span className="setting-current-value">当前：{value.capsulePosition === 'bottom' ? '页面底部' : '页面顶部'}</span>
        </span>
        <div className="elr-segmented-control" role="group" aria-labelledby="setting-capsule-label">
          <button type="button" aria-pressed={(value.capsulePosition || 'top') === 'top'} onClick={() => onChange({ capsulePosition: 'top' })}>页面顶部</button>
          <button type="button" aria-pressed={value.capsulePosition === 'bottom'} onClick={() => onChange({ capsulePosition: 'bottom' })}>页面底部</button>
        </div>
      </div>
      {onReplayTour && <div className="display-setting-row">
        <span>新手引导</span>
        <button type="button" onClick={onReplayTour}>重新查看新手引导</button>
      </div>}
      <p className="settings-note">按住 Ctrl 并拖动鼠标左键移动 PDF 页面。</p>
    </div>
  </div>;
}
