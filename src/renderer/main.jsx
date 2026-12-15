import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Reader, installCss, installReaderTheme, translate, readReaderSettings, subscribeReaderSettings } from './reader-view.js';
import { installLiquidGlass } from './liquid-glass.mjs';
import { installCustomCursors } from './cursors.mjs';
import { installBingWallpaper } from './bing-wallpaper.mjs';
import { installAuroraIdle } from './aurora-idle.mjs';
import { loadLibrary } from './desktop-runtime.js';
import { ModelCenter, prepareSettings } from './model-center.jsx';
import { OnboardingTour, WelcomeDialog, shouldStartOnboarding } from './onboarding-tour.jsx';
import startupLight from '../../assets/coreader-startup-light.webm?url';
import startupDark from '../../assets/coreader-startup-dark.webm?url';
import { installFloatingSurfaces } from './floating-surface.js';
import './reader.css';
import './liquid-glass.css';
import './cursors.css';
import { motionTiming, reduceMotion } from './surface-motion.js';

const api = window.reader;
const isMac = api.platform === 'darwin';
if (isMac) document.documentElement.dataset.desktopPlatform = 'darwin';
const fonts = import.meta.glob('../../assets/fonts/MiSansVF.ttf', { eager: true, query: '?url', import: 'default' });
const miSans = fonts['../../assets/fonts/MiSansVF.ttf'];
if (miSans) document.fonts.add(new FontFace('MiSans', 'url("' + miSans + '")', { weight: '100 900', display: 'swap' }));

const STARTUP_HOLD_MS = 1400;
const STARTUP_STATIC_HOLD_MS = 180;
const STARTUP_PLAYBACK_LIMIT_MS = 4200;

function playStartupClip(video) {
  return new Promise((resolve) => {
    const playback = new AbortController();
    const { signal } = playback;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const finish = (played) => {
      if (signal.aborted) return;
      playback.abort();
      clearTimeout(timeout);
      if (!played) video.pause();
      resolve(played);
    };
    const timeout = window.setTimeout(() => finish(false), STARTUP_PLAYBACK_LIMIT_MS);
    video.addEventListener('ended', () => finish(true), { signal });
    video.addEventListener('error', () => finish(false), { signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) finish(false);
    }, { signal });
    motion.addEventListener('change', () => {
      if (motion.matches) finish(false);
    }, { signal });
    video.muted = true;
    video.src = document.documentElement.dataset.desktopScheme === 'dark' ? startupDark : startupLight;
    video.play().catch(() => finish(false));
  });
}

async function finishStartup() {
  const splash = document.getElementById('startup-screen');
  if (!splash) return;
  const dismiss = () => {
    splash.remove();
    const root = document.getElementById('root');
    if (root) root.inert = false;
  };
  try {
    if (document.hidden) return;
    const video = splash.querySelector('video');
    const played = !reduceMotion() && video && await playStartupClip(video);
    if (!splash.isConnected || document.hidden) return;
    if (!played) splash.classList.add('is-static');
    const hold = played ? STARTUP_HOLD_MS : STARTUP_STATIC_HOLD_MS;
    await new Promise((resolve) => window.setTimeout(resolve, hold));
    if (splash.isConnected && !document.hidden && !reduceMotion()) {
      splash.style.pointerEvents = 'none';
      const root = document.getElementById('root');
      if (root) root.inert = false;
      await splash.animate([{ opacity: 1 }, { opacity: 0 }], { ...motionTiming('sm', 'exit'), fill: 'forwards' }).finished;
    }
  } finally {
    dismiss();
  }
}

function PdfPassword({ request, onClose }) {
  const modal = useRef(null);
  const input = useRef(null);
  useEffect(() => { modal.current.showModal(); input.current.focus(); }, []);
  const cancel = () => { onClose(); request.cancel(); };
  return <dialog className="settings pdf-password" ref={modal} onCancel={(event) => { event.preventDefault(); cancel(); }}>
    <form onSubmit={(event) => {
      event.preventDefault();
      const value = input.current.value;
      onClose();
      request.submit(value);
    }}>
      <header className="dialog-head"><h2>解锁 PDF</h2></header>
      <p className="settings-note">{request.text}</p>
      <label>PDF 密码<input type="password" ref={input} required autoComplete="off" /></label>
      <footer className="dialog-actions">
        <button type="button" onClick={cancel}>取消</button>
        <button type="submit" className="primary">打开 PDF</button>
      </footer>
    </form>
  </dialog>;
}

const IGNORED_UPDATE_KEY = 'coreader.ignored-update-version';

function readIgnoredUpdateVersion() {
  try { return localStorage.getItem(IGNORED_UPDATE_KEY) || ''; } catch { return ''; }
}

function writeIgnoredUpdateVersion(version) {
  try {
    if (version) localStorage.setItem(IGNORED_UPDATE_KEY, version);
    else localStorage.removeItem(IGNORED_UPDATE_KEY);
  } catch {}
}

function formatMegabytes(bytes) {
  return (Math.max(0, Number(bytes) || 0) / (1024 * 1024)).toFixed(1);
}

function ReleaseNotesLink({ href, baseUrl, children }) {
  let url;
  try { url = href ? new URL(href, baseUrl) : null; } catch { return children; }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return children;
  return <a href={url.href} onClick={(event) => {
    event.preventDefault();
    void api.openLink(url.href).catch(() => {});
  }}>{children}</a>;
}

function ReleaseNotes({ notes, url }) {
  if (notes?.trim()) {
    return <div className="update-notes-body">
      <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{
        a: ({ href, children }) => <ReleaseNotesLink href={href} baseUrl={url}>{children}</ReleaseNotesLink>,
        img: () => null,
      }}>{notes}</ReactMarkdown>
    </div>;
  }
  return <p className="update-notes-empty">暂时无法读取更新说明，可点击下方「前往 Release 页面」查看。</p>;
}

function UpdateDialog({ update, currentVersion, state, onStart, onCancelDownload, onIgnore, onClose }) {
  const modal = useRef(null);
  const { stage, progress, errorText } = state;
  const [releaseLinkError, setReleaseLinkError] = useState('');

  useEffect(() => {
    modal.current?.showModal();
  }, []);

  function handleIgnore() {
    if (stage === 'downloading') {
      onCancelDownload();
    }
    onIgnore();
  }

  async function openReleasePage() {
    setReleaseLinkError('');
    try {
      await api.openLink(update.url);
      onClose();
    } catch (error) {
      setReleaseLinkError(error?.message || '无法打开发布页，请检查系统默认浏览器设置。');
    }
  }

  const busy = stage === 'downloading' || stage === 'installing';

  return <dialog className="settings update-dialog" ref={modal} aria-labelledby="update-dialog-title"
    onCancel={(event) => {
      event.preventDefault();
      if (busy) onClose();
      else handleIgnore();
    }}>
    <header className="dialog-head">
      <div className="update-dialog-heading">
        <h2 id="update-dialog-title">检测到新版本 v{update.version}</h2>
        <p className="update-version-meta">
          {currentVersion ? `当前版本 v${currentVersion} → 最新版本 v${update.version}` : `最新版本 v${update.version}`}
        </p>
      </div>
      <button type="button" className="quiet" aria-label={busy ? '后台下载' : '忽略此版本'}
        onClick={busy ? onClose : handleIgnore}>×</button>
    </header>
    <div className="update-notes-box">
      <ReleaseNotes notes={update.notes} url={update.url} />
    </div>
    {busy && (
      <div className="update-progress-box" role="status">
        <div className="update-progress-label">
          <span>{stage === 'installing' ? '正在安装更新并准备重启…' : '正在后台下载安装包…'}</span>
          <span>
            {progress.total > 0
              ? `${formatMegabytes(progress.received)} / ${formatMegabytes(progress.total)} MB (${progress.percent}%)`
              : `${formatMegabytes(progress.received)} MB`}
          </span>
        </div>
        <progress className="update-progress-bar" max={100} value={progress.percent} />
      </div>
    )}
    {errorText && <p className="form-error" role="alert">{errorText}</p>}
    {releaseLinkError && <p className="form-error" role="alert">{releaseLinkError}</p>}
    <footer className="update-dialog-footer">
      {update.url && <button type="button" className="quiet update-release-link" onClick={openReleasePage}>
        前往 Release 页面
      </button>}
      <div className="dialog-actions">
        {stage === 'downloading' ? (
          <>
            <button type="button" onClick={onCancelDownload}>取消下载</button>
            <button type="button" onClick={onClose}>后台下载</button>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={handleIgnore}>忽略</button>
        )}
        <button type="button" className="primary" disabled={busy} onClick={onStart}>
          {stage === 'installing' ? '正在安装…' : stage === 'downloading' ? '下载中…' : '更新'}
        </button>
      </div>
    </footer>
  </dialog>;
}

const MemoReader = React.memo(Reader);

class ReaderRecovery extends React.Component {
  state = { failed: false, retried: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error, info) {
    console.error('CoReader reading surface failed:', error, info.componentStack);
    try {
      sessionStorage.setItem('coreader:last-reader-error', JSON.stringify({
        at: new Date().toISOString(),
        message: error?.message || String(error),
        stack: error?.stack,
        componentStack: info.componentStack,
      }));
    } catch {}
  }

  render() {
    if (!this.state.failed) return React.cloneElement(this.props.children, { recovering: this.state.retried });
    return <section className="desktop-reader-recovery" role="alert">
      <h2>阅读器暂时无法显示</h2>
      <button type="button" className="elr-btn" onClick={() => {
        this.props.onRetry();
        this.setState({ failed: false, retried: true });
      }}>重新打开阅读器</button>
    </section>;
  }
}

function App({ issue: startupIssue, onReady }) {
  const [modelCenter, setModelCenter] = useState(null);
  const [tourStage, setTourStage] = useState(''); // '' | 'welcome' | 'tour'
  const [password, setPassword] = useState(null);
  const [revision, setRevision] = useState(0);
  const [issue, setIssue] = useState(startupIssue);
  const [version, setVersion] = useState('');
  const [update, setUpdate] = useState(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateState, setUpdateState] = useState({
    stage: 'idle',
    progress: { received: 0, total: 0, percent: 0 },
    errorText: '',
  });
  const [startupDone, setStartupDone] = useState(false);
  const [nativeFullscreen, setNativeFullscreen] = useState(false);

  useEffect(() => {
    if (!startupDone) return;
    const warm = () => prepareSettings(api);
    if (window.requestIdleCallback) {
      const task = window.requestIdleCallback(warm, { timeout: 1500 });
      return () => window.cancelIdleCallback(task);
    }
    const timer = setTimeout(warm, 300);
    return () => clearTimeout(timer);
  }, [startupDone]);

  const openModelCenter = React.useCallback((target) => {
    const opts = target && typeof target === 'object' && ('tab' in target || 'section' in target) ? target : {};
    setModelCenter({ tab: opts.tab || 'models', section: opts.section || '', nonce: Date.now() });
  }, []);
  const openUpdateDetails = React.useCallback(() => {
    setModelCenter(null);
    setUpdateModalOpen(true);
  }, []);

  useEffect(() => {
    let mounted = true;
    let receivedEvent = false;
    const applyFullscreen = (active) => {
      document.documentElement.toggleAttribute('data-native-fullscreen', active);
      setNativeFullscreen(active);
    };
    const unsubscribe = api.onWindowFullscreen((active) => {
      receivedEvent = true;
      applyFullscreen(active);
    });
    api.windowFullscreen?.().then((active) => {
      if (mounted && !receivedEvent) applyFullscreen(active);
    }).catch(() => {});
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    let active = true;
    const removeFloatingSurfaces = installFloatingSurfaces();
    const applyRenderingMode = (software) => {
      if (active) document.documentElement.toggleAttribute('data-elr-software-rendering', software === true);
    };
    const unsubscribeRendering = api.onSoftwareRendering?.(applyRenderingMode);
    api.softwareRendering?.().then(applyRenderingMode).catch(() => {});
    onReady();
    api.windowReady().catch(() => {});
    finishStartup().catch(() => {}).finally(() => {
      if (!active) return;
      installLiquidGlass(readReaderSettings, subscribeReaderSettings);
      setStartupDone(true);
      if (shouldStartOnboarding()) setTourStage('welcome');
      api.checkForUpdate().then((value) => { if (active) setUpdate(value); }).catch(() => {});
    });
    api.appVersion().then((value) => { if (active) setVersion(value); }).catch(() => {});
    const unsubscribeUpdate = api.onUpdateProgress((payload) => {
      if (!active || !payload) return;
      if (payload.stage === 'downloading') {
        setUpdateState((prev) => ({
          ...prev,
          stage: 'downloading',
          progress: {
            received: payload.received || 0,
            total: payload.total || 0,
            percent: payload.percent || 0,
          },
        }));
      } else if (payload.stage === 'installing') {
        setUpdateState((prev) => ({
          ...prev,
          stage: 'installing',
          progress: { ...prev.progress, percent: 100 },
        }));
      }
    });
    const showError = (event) => setIssue(event.detail);
    const linkClick = (event) => {
      const link = event.target.closest?.('a[href]');
      if (!link || link.closest('.elr-notes-body-editor') || !/^https?:\/\//i.test(link.href)) return;
      event.preventDefault();
      api.openLink(link.href).catch((error) => setIssue(error.message));
    };
    window.addEventListener('reader-storage-error', showError);
    document.addEventListener('click', linkClick, true);
    return () => {
      active = false;
      removeFloatingSurfaces();
      unsubscribeRendering?.();
      unsubscribeUpdate();
      window.removeEventListener('reader-storage-error', showError);
      document.removeEventListener('click', linkClick, true);
    };
  }, [onReady]);

  async function startUpdateDownload() {
    if (!update || updateState.stage === 'downloading' || updateState.stage === 'installing') return;
    setUpdateState({
      stage: 'downloading',
      progress: { received: 0, total: 0, percent: 0 },
      errorText: '',
    });
    try {
      const result = await api.installUpdate(update);
      if (result?.started) return;
      if (result?.reason === 'canceled') {
        setUpdateState((prev) => ({ ...prev, stage: 'idle' }));
        return;
      }
      setUpdateState((prev) => ({
        ...prev,
        stage: 'error',
        errorText: result?.message || '当前环境不支持自动更新，请前往 Release 页面手动下载。',
      }));
    } catch (error) {
      setUpdateState((prev) => ({
        ...prev,
        stage: 'error',
        errorText: error?.message || '更新下载失败，请重试或前往 Release 页面下载。',
      }));
    }
  }

  function cancelUpdateDownload() {
    api.cancelUpdateDownload().catch(() => {});
  }

  useEffect(() => {
    if (!startupDone || tourStage || !update?.version) return;
    if (readIgnoredUpdateVersion() === update.version) return;
    setUpdateModalOpen(true);
  }, [startupDone, tourStage, update?.version]);

  return <div className="desktop-app">
    {isMac && !nativeFullscreen && <div className="desktop-mac-toolbar" aria-hidden="true">CoReader</div>}
    {issue && <aside className="desktop-error" role="alert">
      <span>{issue}</span><button className="quiet" aria-label="关闭提示" onClick={() => setIssue('')}>×</button>
    </aside>}
    <ReaderRecovery onRetry={() => setPassword(null)}>
      <MemoReader t={translate} version={version} availableUpdate={update} updateState={updateState} onOpenUpdate={openUpdateDetails} nativeFullscreen={nativeFullscreen} modelRevision={revision} onModelSettings={openModelCenter} onPdfPassword={setPassword} />
    </ReaderRecovery>
    {password && <PdfPassword request={password} onClose={() => setPassword(null)} />}
    {update && updateModalOpen && <UpdateDialog
      update={update}
      currentVersion={version}
      state={updateState}
      onStart={startUpdateDownload}
      onCancelDownload={cancelUpdateDownload}
      onIgnore={() => {
        writeIgnoredUpdateVersion(update.version);
        setUpdateModalOpen(false);
      }}
      onClose={() => setUpdateModalOpen(false)}
    />}
    {modelCenter && <ModelCenter version={version} availableUpdate={update}
      initialTab={modelCenter.tab} initialSection={modelCenter.section} navigationKey={modelCenter.nonce}
      onOpenUpdate={openUpdateDetails}
      onUpdateFound={(next) => {
        setUpdate(next);
        if (next) {
          writeIgnoredUpdateVersion('');
          openUpdateDetails();
        }
      }}
      onClose={() => setModelCenter(null)}
      onReplayTour={() => { setModelCenter(null); setTourStage('tour'); }}
      onConnectionsChange={() => setRevision((previous) => previous + 1)} onSave={() => {
      setModelCenter(null);
      setRevision((previous) => previous + 1);
    }} />}
    <WelcomeDialog
      active={tourStage === 'welcome'}
      onStart={() => setTourStage('tour')}
      onSkip={() => setTourStage('')}
    />
    <OnboardingTour active={tourStage === 'tour'} onFinish={() => setTourStage('')} />
  </div>;
}

export async function mountApp({ root, signal, onReady, onError }) {
  if (signal.aborted) return;
  installReaderTheme(signal);
  installCss();
  signal.addEventListener('abort', installCustomCursors(), { once: true });
  installBingWallpaper(readReaderSettings, subscribeReaderSettings);
  installAuroraIdle(readReaderSettings, subscribeReaderSettings);

  const issue = await loadLibrary().then(() => '', (error) => error?.message || '无法读取最近阅读记录。');
  if (signal.aborted) return;
  createRoot(root, { onUncaughtError: onError }).render(<App issue={issue} onReady={onReady} />);
}
