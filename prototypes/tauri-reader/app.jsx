import { mountScrollAreas } from '../../src/renderer/scroll-area.mjs';
import '../../src/renderer/scroll-area.css';
import { installTauriReader } from './tauri-window-reader.mjs';

const splash = document.getElementById('startup-screen');
const root = document.getElementById('root');
const loading = document.getElementById('startup-loading');
const failure = document.getElementById('startup-failure');
const retry = document.getElementById('startup-retry');
const startup = new AbortController();

if (performance.getEntriesByType('navigation')[0]?.type === 'reload') {
  splash?.remove();
  if (root) root.inert = false;
}

const loadingDelay = window.setTimeout(() => { if (loading) loading.hidden = false; }, 500);
const deadline = window.setTimeout(() => {
  showFailure(new Error('Timed out waiting for the CoReader interface'));
}, 12000);

function finishLoading() {
  clearTimeout(loadingDelay);
  clearTimeout(deadline);
  if (loading) loading.hidden = true;
}

function showFailure(error) {
  if (startup.signal.aborted) return;
  startup.abort();
  finishLoading();
  console.error('CoReader Tauri startup failed:', error);
  splash?.remove();
  if (root) root.inert = true;
  if (failure) failure.hidden = false;
  retry?.focus();
}

retry?.addEventListener('click', () => location.reload());

installTauriReader()
  .then(() => {
    const scrollAreas = mountScrollAreas(root);
    startup.signal.addEventListener('abort', () => scrollAreas.destroy(), { once: true });
    window.addEventListener('pagehide', () => scrollAreas.destroy(), { once: true });
    return import('../../src/renderer/main.jsx');
  })
  .then(({ mountApp }) => mountApp({
    root,
    signal: startup.signal,
    onReady: finishLoading,
    onError: showFailure,
  }))
  .catch(showFailure);
