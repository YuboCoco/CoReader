import { tauriReaderDesktop } from '../../src/renderer/platform/reader-desktop.mjs';
import { createCardServices } from './card-services.mjs';
import { CARD_LAYOUT_FIELDS } from '../../src/renderer/card-registry.mjs';

function installLegacyLayout(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
  const layout = Object.fromEntries(CARD_LAYOUT_FIELDS.filter((key) => Object.hasOwn(snapshot, key))
    .map((key) => [key, snapshot[key]]));
  if (!Object.keys(layout).length) return;
  const signature = JSON.stringify(layout);
  const marker = 'coreader.imported-layout';
  if (localStorage.getItem(marker) === signature) return;
  let current;
  try { current = JSON.parse(localStorage.getItem('elr.snapshot')); } catch {}
  localStorage.setItem('elr.snapshot', JSON.stringify({ ...current, ...layout }));
  localStorage.setItem(marker, signature);
}

function installNativeDrop() {
  window.addEventListener('coreader-native-drop', ({ detail }) => {
    const transfer = new DataTransfer();
    for (const path of detail.paths) {
      const name = path.split(/[\\/]/).at(-1);
      if (!/\.pdf$/i.test(name)) continue;
      const file = new File([], name, { type: 'application/pdf' });
      transfer.items.add(file);
      Object.defineProperty(transfer.files[transfer.files.length - 1], 'path', { value: path });
    }
    if (!transfer.files.length) return;
    const { x, y } = detail;
    const target = document.elementFromPoint(x, y);
    target?.dispatchEvent(new DragEvent('drop', {
      bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer,
    }));
  });
}

/**
 * Installs a complete Electron-compatible `window.reader` adapter backed by
 * Tauri commands (`window.__TAURI__.core.invoke`) and the local Node card service.
 */
export async function installTauriReader() {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) throw new Error('请在 Tauri 桌面环境中启动 CoReader。');
  const nativeWindow = window.__TAURI__.window?.getCurrentWindow?.();
  const api = tauriReaderDesktop(invoke);
  const services = createCardServices(api);
  const info = await api.cardCall('runtime-info');
  installLegacyLayout(await services.legacyLayout().catch((error) => {
    console.error('无法导入旧功能栏布局', error);
    return null;
  }));
  installNativeDrop();

  const fullscreenListeners = new Set();
  const researchListeners = new Set();
  const progressListeners = new Set();
  const noopSubscribe = () => () => {};

  const notifyFullscreen = (active) => {
    for (const listener of fullscreenListeners) {
      try { listener(Boolean(active)); } catch {}
    }
  };

  window.reader = {
    platform: info.platform || 'win32',
    systemTheme: nativeWindow && (() => nativeWindow.theme()),
    onSystemThemeChanged: nativeWindow && ((callback) =>
      nativeWindow.onThemeChanged(({ payload }) => callback(payload))),
    mediaUrl(path) {
      const url = new URL(path, info.mediaOrigin);
      if (url.origin !== info.mediaOrigin) throw new Error('无效的本地媒体地址。');
      url.searchParams.set('access', info.mediaAccess);
      return url.href;
    },
    pdfium: info.pdfiumSupported === false ? null : { ...api.pdfium, workerExperiment: info.pdfiumWorkerExperiment === true,
      advancedSettings: info.pdfiumAdvancedSettings === true || info.pdfiumWorkerExperiment === true },
    offlineModels: {
      list: () => invoke('reader_offline_models'),
      download: (id) => invoke('reader_offline_model_download', { id }),
      cancel: () => invoke('reader_offline_model_cancel'),
      chooseDir: () => invoke('reader_offline_model_choose_dir'),
      resetDir: () => invoke('reader_offline_model_reset_dir'),
      openDir: () => invoke('reader_offline_model_open_dir'),
      remove: (id) => invoke('reader_offline_model_delete', { id }),
      subscribe(callback) {
        let disposed = false;
        let unlisten;
        window.__TAURI__.event.listen('coreader-offline-model-progress', (event) => {
          if (!disposed) callback(event.payload);
        }).then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
        return () => { disposed = true; unlisten?.(); };
      },
    },
    onOpenPaper: noopSubscribe,
    onWindowFullscreen(callback) {
      fullscreenListeners.add(callback);
      return () => fullscreenListeners.delete(callback);
    },
    choosePaper: async () => {
      const path = await invoke('reader_pick_pdf');
      if (!path) return null;
      const result = await api.cardCall('library-import-files', { paths: [path], category: null });
      if (result.errors?.length && !result.papers?.length) throw new Error(result.errors[0]);
      const id = result.papers?.[0];
      return id ? api.open(id) : null;
    },
    dropPaper: async (file) => {
      if (!file?.path) throw new Error('请使用“选择 PDF”或“从文件夹导入”添加论文。');
      const result = await api.cardCall('library-import-files', { paths: [file.path], category: null });
      if (result.errors?.length && !result.papers?.length) throw new Error(result.errors[0]);
      const id = result.papers?.[0];
      return id ? api.open(id) : null;
    },
    recent: () => api.cardCall('recent'),
    paperLibrary: (onFirstPage, signal) => api.library(onFirstPage, signal),
    calendarMemos: (first, end) => api.calendarMemos(first, end),
    createCalendarMemo: (input) => api.createCalendarMemo(input),
    updateCalendarMemo: (input) => api.updateCalendarMemo(input),
    deleteCalendarMemo: (input) => api.deleteCalendarMemo(input),
    readingActivity: (first, last) => api.readingActivity(first, last),
    readingActivityDetails: (first, last) => api.readingActivityDetails(first, last),
    readingTick: (input) => api.readingTick(input),
    chooseLibraryFolder: (category) => api.chooseLibraryFolder(category),
    dropLibraryPapers: (files, category) => api.dropLibraryPapers(files, category),
    savePaperCategory: (input) => api.savePaperCategory(input),
    removePaperCategory: (id) => api.removePaperCategory(id),
    classifyPapers: (ids, target) => api.classifyPapers(ids, target),
    removePapersFromCategory: (ids, category) => api.removePapersFromCategory(ids, category),
    createPaperTag: (name) => api.createPaperTag(name),
    updatePaperDetails: (id, details) => api.updatePaperDetails(id, details),
    savePaperAbstractTranslation: (id, source, translated) => api.savePaperAbstractTranslation(id, source, translated),
    reopen: (id) => api.open(id),
    position: (id, page, zoom, pageCount) => api.savePosition(id, page, zoom, pageCount),
    readPages: (id, pages) => api.readPages(id, pages),
    savePaperPageCount: (id, count) => api.savePaperPageCount(id, count),
    indexPaper: (id, count, details) => api.indexPaper(id, count, details),
    records: (id) => api.cardCall('library-records', { id }),
    readerData: (id) => api.cardCall('reader-data-get', { id }),
    saveReaderData: (id, kind, data) => api.cardCall('reader-data-save', { id, kind, data }),
    readerRequest: (path, body) => services.request(path.replace(/^\//, ''), body),
    readerRequestWithProgress: (path, body, signal, progress) =>
      services.request(path.replace(/^\//, ''), body, signal, progress),
    parallelLayout: (pixels) => services.parallel.layout(pixels),
    parallelPage: (paper, page) => api.parallel.page(paper, page),
    saveParallelBlock: (paper, page, entry) => services.parallel.save(paper, page, entry),
    parallelEdits: (paper) => api.parallel.edits(paper),
    editParallel: (paper, action, entry) => services.parallel.edit(paper, action, entry),
    agentHistory: (paper) => services.agent.agentHistory(paper),
    onAgentProgress: (callback) => services.agent.onAgentProgress(callback),
    listNotes: (paper) => api.notes.list(paper),
    getNote: (id) => api.notes.get(id),
    createNote: (paper) => api.notes.create(paper),
    saveNote: (id, input) => api.notes.save(id, input),
    exportNote: (title, markdown, note) => api.notes.exportMarkdown(title, markdown, note),
    addNoteImage: (note, encoded) => api.notes.addImage(note, encoded),
    noteImageData: (note, id) => api.notes.imageData(note, id),
    setNoteGlobal: (id, enabled) => api.notes.setGlobal(id, enabled),
    deleteNote: (id) => api.notes.remove(id),
    addMark: (id, mark) => api.marks.add(id, mark),
    editMark: (id, key, body) => api.marks.edit(id, key, body),
    deleteMark: (id, key) => api.marks.remove(id, key),
    deleteTerm: (id, key) => api.cardCall('term-delete', { id, key }),
    getModel: () => api.getModel(),
    saveParallelModel: (draft) => api.saveParallelModel(draft),
    modelConnections: () => api.modelConnections(),
    modelEfforts: (provider, model) => api.modelEfforts(provider, model),
    getModelConnection: (provider, refresh = false) => api.getModelConnection(provider, refresh),
    updateModelConnection: (provider, draft) => api.updateModelConnection(provider, draft),
    modelUsage: (provider, refresh = false) => api.modelUsage(provider, refresh),
    saveModel: (draft) => api.saveModel(draft),
    testModel: (draft) => api.testModel(draft),
    startJob: async (job) => {
      const route = job.operation === 'term' ? 'term' : 'translate';
      const result = await services.request(route, {
        paper: job.paper,
        request: job.request,
        text: job.source,
        term: job.source,
        surrounding: job.context,
      });
      if (route === 'term') return { terms: (await api.cardCall('library-records', { id: job.paper })).terms };
      if (!result?.ok) throw new Error(result?.error || '翻译失败。');
      return { body: result.text };
    },
    cancelJob: (id) => api.cardCall('cancel', { id }).catch(() => false),
    appVersion: async () => info.version || '0.2.4',
    softwareRendering: async () => false,
    onSoftwareRendering: noopSubscribe,
    async checkForUpdate(force = false) {
      const result = await api.checkForUpdate(Boolean(force));
      if (result?.reason === 'no-compatible-verified-asset') {
        throw new Error(`发现新版 v${result.latest}，但未找到可验证的 Windows x64 安装包。`);
      }
      return result?.available ? result : null;
    },
    installUpdate: async (update) => {
      if (info.platform === 'win32' && update?.downloadUrl) {
        return invoke('reader_install_update', { input: update });
      }
      if (update?.url) {
        await api.openLink(update.url);
        return { started: false, message: '已在浏览器打开下载页面。' };
      }
      return { started: false, message: '更新清单缺少可用安装包。' };
    },
    cancelUpdateDownload: () => api.cardCall('app-update-cancel').catch(() => false),
    onUpdateProgress: (callback) => {
      const listen = window.__TAURI__?.event?.listen;
      if (typeof listen !== 'function') return () => {};
      let disposed = false;
      let unlisten = null;
      listen('coreader-update-progress', (event) => {
        if (!disposed) {
          try { callback(event.payload); } catch {}
        }
      }).then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      }).catch(() => {});
      return () => {
        disposed = true;
        if (unlisten) unlisten();
      };
    },
    migrateElectronData: (sourceDir) => api.cardCall('migrate-electron-data', { sourceDir }),
    windowReady: () => invoke('reader_window_ready'),
    chooseAlbumFolder: () => invoke('reader_pick_media_folder', { kind: 'album' }),
    listAlbumFolder: (folder = '') => api.cardCall('album-folder-list', { folder }),
    chooseAmbientFolder: () => invoke('reader_pick_media_folder', { kind: 'ambient' }),
    listAmbientTracks: (folder = '') => api.cardCall('ambient-tracks-list', { folder }),
    bingWallpaperList: (options = {}) => api.bingWallpaperList(options),
    bingWallpaperGetSaveDir: () => api.bingWallpaperGetSaveDir(),
    bingWallpaperChooseSaveDir: () => api.bingWallpaperChooseSaveDir(),
    bingWallpaperOpenSaveDir: () => api.bingWallpaperOpenSaveDir(),
    bingWallpaperSaveFavorite: (input) => api.bingWallpaperSaveFavorite(input),
    bingWallpaperRemoveFavorite: (input) => api.bingWallpaperRemoveFavorite(input),
    kimiCodeLogin: (action) => api.kimiCodeLogin(action),
    chatgptStatus: () => api.chatgptStatus(),
    chatgptLogin: (id) => api.chatgptLogin(id),
    chatgptSelect: (id) => api.chatgptSelect(id),
    chatgptCancel: () => api.chatgptCancel(),
    chatgptLogout: () => api.chatgptLogout(),
    research: (id) => api.cardCall('research-get', { id }),
    summaryDraft: (id) => api.cardCall('research-summary-draft', { id }),
    runResearch: async (input) => {
      const route = input.operation;
      const result = await services.request(route, input, undefined, (progress) => {
        for (const listener of researchListeners) {
          try { listener({ paper: input.paper, request: input.request, operation: route, message: progress.text }); } catch {}
        }
      });
      return result;
    },
    removeFigure: (paper, id) => api.cardCall('research-delete-figure', { paper, figure: id }),
    openLink: (url) => api.openLink(url),
    onResearchProgress(callback) {
      researchListeners.add(callback);
      return () => researchListeners.delete(callback);
    },
    windowFullscreen: () => api.fullscreenState(),
    toggleFullscreen: async (active) => {
      const next = await api.setFullscreen(active);
      notifyFullscreen(next);
      return next;
    },
    onProgress(callback) {
      progressListeners.add(callback);
      return () => progressListeners.delete(callback);
    },
  };

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
    api.fullscreenState().then((active) => {
      if (active) return api.setFullscreen(false).then(notifyFullscreen);
    }).catch(() => {});
  });

  return window.reader;
}
