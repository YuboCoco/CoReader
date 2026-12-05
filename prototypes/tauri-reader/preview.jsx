import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getDocument, GlobalWorkerOptions, OPS, PDFDataRangeTransport, RenderingCancelledException } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerSrc from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { EventBus, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import 'pdfjs-dist/legacy/web/pdf_viewer.css';
import { tauriReaderDesktop } from '../../src/renderer/platform/reader-desktop.mjs';
import { createPdfiumRaster } from '../../src/renderer/pdfium-raster.mjs';
import { NotesPanel } from '../../src/renderer/notes-panel.jsx';
import { PaperLibrary } from '../../src/renderer/paper-library.jsx';
import { extractPaperMetadata } from '../../src/renderer/pdf-metadata.mjs';
import { createReaderNavigation, ReaderOutline, ReaderSearch } from './reader-navigation.jsx';
import { ReaderMarks } from './reader-marks.jsx';
import { OriginalPdfMediaAction, PdfSplitHandle, PdfTranslations, useOriginalPdfMedia, usePdfReading } from '../../src/renderer/pdf-reading.jsx';
import { readingLines } from '../../src/renderer/pdf-reading.mjs';
import { readPdfPageText, referenceReadingOrder } from '../../src/renderer/pdf-page-text.mjs';
import { createCardServices } from './card-services.mjs';
import { ReaderCardWorkspace, useCardWorkspace } from './card-workspace.jsx';
import { restoreCardWorkspace, saveCardWorkspace } from '../../src/renderer/card-registry.mjs';
import { ParallelModelSettings, PreviewCardContent, PreviewModelDialog } from './reader-cards.jsx';
import { ModelCenter } from '../../src/renderer/model-center.jsx';
import { installCss, setHostScheme, readReaderSettings, subscribeReaderSettings } from '../../src/renderer/reader-view.js';
import { installCustomCursors } from '../../src/renderer/cursors.mjs';
import { installBingWallpaper } from '../../src/renderer/bing-wallpaper.mjs';
import { installAuroraIdle } from '../../src/renderer/aurora-idle.mjs';
import { WorkspaceAppearance, useWorkspaceAppearance } from './workspace-appearance.jsx';
import '../../src/renderer/reader.css';
import '../../src/renderer/liquid-glass.css';
import '../../src/renderer/cursors.css';
import './preview.css';
import './workspace.css';

const fonts = import.meta.glob('../../assets/fonts/MiSansVF.ttf', { eager: true, query: '?url', import: 'default' });
const miSans = fonts['../../assets/fonts/MiSansVF.ttf'];
if (miSans) document.fonts.add(new FontFace('MiSans', 'url("' + miSans + '")', { weight: '100 900', display: 'swap' }));

GlobalWorkerOptions.workerSrc = workerSrc;
const api = window.__TAURI__?.core && tauriReaderDesktop(window.__TAURI__.core.invoke);
const cardServices = api && createCardServices(api);
const chunkSize = 64 * 1024;
const rangeLimit = 512 * 1024;
const asset = (folder) => new URL('pdf-assets/' + folder + '/', document.baseURI).href;
const errorText = (error) => error instanceof Error ? error.message : String(error);
const formatLines = (items) => referenceReadingOrder(readingLines(items));
const skipResize = () => {};

class PdfRanges extends PDFDataRangeTransport {
  constructor(paper, initialData, onError) {
    super(paper.size, initialData, true, paper.name);
    this.paper = paper;
    this.onError = onError;
  }

  requestDataRange(start, end) {
    this.load(start, end).catch((error) => {
      if (!this.stopped) this.onError(error);
    });
  }

  async load(start, end) {
    const bytes = new Uint8Array(end - start);
    for (let offset = start; offset < end && !this.stopped; offset += rangeLimit) {
      const length = Math.min(rangeLimit, end - offset);
      const chunk = new Uint8Array(await api.readPdfRange(this.paper.id, offset, length));
      if (chunk.length !== length) throw new Error('PDF 读取长度不匹配。');
      bytes.set(chunk, offset - start);
    }
    if (!this.stopped) this.onDataRange(start, bytes);
  }

  abort() {
    this.stopped = true;
  }
}

function Reader({ paper, engine, onBack, onOpen, onAppearance }) {
  const container = useRef(null);
  const view = useRef(null);
  const session = useRef(null);
  const pdfJob = useRef(null);
  const stage = useRef(null);
  const translation = useRef(null);
  const readingRef = useRef(null);
  const engineRef = useRef(engine);
  engineRef.current = engine;
  const [status, setStatus] = useState('正在加载 PDF…');
  const [location, setLocation] = useState({ page: paper.page, total: 0, zoom: paper.zoom });
  const [draft, setDraft] = useState('');
  const [panel, setPanel] = useState(null);
  const [card, setCard] = useState('all');
  const [markHost, setMarkHost] = useState(null);
  const [modelSettings, showModelSettings] = useState(false);
  const [config, setConfig] = useState(null);
  const [cardsError, setCardsError] = useState('');
  const [history, setHistory] = useState(null);
  const [selection, setSelection] = useState(null);
  const [incomingMedia, setIncomingMedia] = useState(null);
  const [toolsSession, setToolsSession] = useState(null);
  const [search, setSearch] = useState(null);
  const findButton = useRef(null);
  const workspace = useCardWorkspace(cardServices);
  const pageInput = draft || String(location.page);
  const reading = usePdfReading({ paper: paper.id, ready: Boolean(location.total), page: location.page,
    setPage: (page) => setLocation((previous) => previous.page === page ? previous : { ...previous, page }),
    pdfState: session, pdfJob, container, readText: readPdfPageText, formatLines, services: cardServices.parallel });
  readingRef.current = reading;
  const comparing = reading.mode === 'compare';
  const originalMedia = useOriginalPdfMedia({ enabled: Boolean(location.total) && panel === 'cards' && card === 'figure' && !comparing,
    paper: paper.id, container, pdfState: session, loadMedia: reading.loadMedia });
  const comparePreference = 'coreader-preview-compare.' + paper.id;

  async function refreshHistory() { setHistory(await cardServices.history(paper.id)); }
  useEffect(() => {
    cardServices.configured().then(setConfig).catch((error) => setCardsError(error.message));
    refreshHistory().catch((error) => setCardsError(error.message));
  }, [paper.id]);

  async function saveConfig(value) { setConfig(await cardServices.configure(value)); }
  const showModels = () => cardServices.configured().then((value) => {
    setConfig(value); showModelSettings(true);
  }).catch((error) => setCardsError(error.message));

  function selectCard(key) {
    if (!key) { setPanel(null); return; }
    if (key !== 'all') workspace.setLayout((previous) => {
      if (!previous.enabled.includes(key)) {
        const saved = saveCardWorkspace(previous);
        return restoreCardWorkspace({ ...saved, cards: [...saved.cards, key] });
      }
      const match = Object.entries(previous.groups).find(([, group]) => group.members.includes(key));
      const anchor = match?.[0] || key;
      return { ...previous, open: { ...previous.open, [anchor]: true },
        groups: match ? { ...previous.groups, [anchor]: { ...match[1], active: key } } : previous.groups };
    });
    setCard(key); setPanel('cards');
  }

  function jump(target) {
    if (comparing) reading.jump(target);
    if (!comparing || target.rect) session.current?.navigation.jump(target);
  }

  function explainMedia(page, block) {
    setIncomingMedia({ page, block });
    selectCard('figure');
  }

  useEffect(() => {
    if (!location.total || paper.openAt) return;
    try {
      if (localStorage.getItem(comparePreference) === 'yes') readingRef.current.changeMode('compare');
    } catch { /* The current PDF remains readable if preferences are unavailable. */ }
  }, [Boolean(location.total), comparePreference]);

  function toggleCompare() {
    if (!location.total) return;
    if (!comparing && panel === 'outline') setPanel(null);
    try { localStorage.setItem(comparePreference, comparing ? 'no' : 'yes'); } catch { /* Session-only setting. */ }
    reading.changeMode(comparing ? 'pdf' : 'compare');
  }

  useEffect(() => {
    const eventBus = new EventBus();
    const links = new PDFLinkService({ eventBus });
    links.externalLinkEnabled = false;
    const findController = new PDFFindController({ eventBus, linkService: links });
    const viewer = new PDFViewer({ container: container.current, viewer: view.current, eventBus, linkService: links, findController });
    links.setViewer(viewer);
    const navigation = createReaderNavigation(viewer, eventBus);
    let lastWidth = 0;
    const observer = new ResizeObserver(() => {
      const width = container.current?.clientWidth;
      if (width !== lastWidth && readingRef.current.mode === 'compare' && viewer.pdfDocument) viewer.currentScaleValue = 'page-width';
      lastWidth = width;
      viewer.update();
    });
    observer.observe(container.current);
    let disposed = false;
    let restored = false;
    let password = false;
    let failed = false;
    let task;
    let native;
    let rangeFailed = false;
    let saved;
    let originalZoom = paper.zoom;
    let writing = Promise.resolve();
    const record = () => {
      if (!restored || disposed) return writing;
      const current = readingRef.current;
      if (current.mode === 'pdf') originalZoom = viewer.currentScale;
      const next = { page: viewer.currentPageNumber, total: viewer.pagesCount, zoom: originalZoom };
      current.onOriginalPage(next.page);
      setLocation((old) => old.total === next.total && old.zoom === next.zoom ? old : { ...old, total: next.total, zoom: next.zoom });
      const key = next.page + '/' + next.zoom;
      if (key === saved) return writing;
      saved = key;
      writing = writing.catch(() => {}).then(() => api.savePosition(paper.id, next.page, next.zoom, next.total)).catch((error) => {
        if (saved === key) saved = undefined;
        if (!disposed) setStatus(errorText(error));
      });
      return writing;
    };
    const usable = {
      viewer,
      eventBus,
      pdfjsLib: { OPS },
      navigation,
      record,
      setEngine(next) {
        failed = false;
        native?.setEnabled(next === 'pdfium');
        if (restored) setStatus(next === 'pdfium' && native ? 'PDFium 单 worker（实验）' : 'PDF.js');
      },
    };
    session.current = usable;
    setToolsSession(usable);
    eventBus.on('pagechanging', record);
    eventBus.on('scalechanging', record);
    eventBus.on('pagesinit', () => {
      if (!password && !viewer.pdfDocument.isPureXfa) {
        native = createPdfiumRaster({ api: api.pdfium, viewer, paperId: paper.id,
          RenderingCancelledException,
          onFailure() { failed = true; setStatus('PDFium 绘制失败，已切回 PDF.js。'); },
        });
        native.setEnabled(engineRef.current === 'pdfium', false);
      }
      viewer.currentScale = Number.isFinite(paper.zoom) ? Math.max(0.25, Math.min(6, paper.zoom)) : 1;
      viewer.currentPageNumber = Math.min(viewer.pagesCount, Math.max(1, paper.openAt ?? paper.page));
      restored = true;
      setLocation({ page: viewer.currentPageNumber, total: viewer.pagesCount, zoom: viewer.currentScale });
      navigation.ready();
      void record();
    });
    eventBus.on('pagerendered', (event) => {
      if (!disposed && !failed && !event.cssTransform && event.pageNumber === viewer.currentPageNumber) {
        setStatus(event.source.canvas?.dataset.pdfRaster === 'pdfium' ? 'PDFium 单 worker（实验）' : 'PDF.js');
      }
    });

    void (async () => {
      if (!Number.isSafeInteger(paper.size) || paper.size <= 0) throw new Error('PDF 文件为空或大小无效。');
      const initial = new Uint8Array(await api.readPdfRange(paper.id, 0, Math.min(chunkSize, paper.size)));
      if (disposed) return;
      const range = new PdfRanges(paper, initial, (error) => {
        rangeFailed = true;
        if (!disposed) setStatus(errorText(error));
        void task?.destroy().catch(() => {});
      });
      task = getDocument({ range, length: paper.size, disableAutoFetch: true, disableStream: true,
        cMapUrl: asset('cmaps'), cMapPacked: true, standardFontDataUrl: asset('standard_fonts'),
        wasmUrl: asset('wasm'), iccUrl: asset('iccs'), isEvalSupported: false,
      });
      task.onPassword = (update) => {
        password = true;
        const value = window.prompt('请输入 PDF 密码。');
        if (value) update(value);
        else {
          setStatus('已取消输入密码。');
          void task.destroy().catch(() => {});
        }
      };
      const pdf = await task.promise;
      if (!disposed) {
        pdfJob.current = { paper: paper.id, pdf };
        links.setDocument(pdf);
        viewer.setDocument(pdf);
      }
    })().catch((error) => {
      if (!disposed && !password && !rangeFailed) setStatus(errorText(error));
    });
    return () => {
      disposed = true;
      observer.disconnect();
      native?.dispose();
      viewer.setDocument(null);
      pdfJob.current = null;
      void task?.destroy().catch(() => {});
      session.current = null;
    };
  }, [paper]);

  useEffect(() => {
    session.current?.setEngine(engine);
  }, [engine]);

  useEffect(() => {
    function keyboard(event) {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f'
        && !event.target.closest('input:not([type="search"]),textarea,[contenteditable="true"],dialog')) {
        event.preventDefault();
        setSearch({});
      } else if (event.key === 'Escape' && search && !event.target.closest('dialog') && !event.defaultPrevented) {
        event.preventDefault();
        setSearch(null);
        findButton.current?.focus();
      }
    }
    window.addEventListener('keydown', keyboard);
    return () => window.removeEventListener('keydown', keyboard);
  }, [search]);

  const go = (page) => {
    if (Number.isInteger(page) && page >= 1 && (!location.total || page <= location.total)) {
      if (comparing) reading.jump({ page });
      else session.current?.navigation.jump({ page });
    }
    setDraft('');
  };
  const togglePanel = (name) => setPanel((current) => current === name ? null : name);
  const toggleCard = (key) => panel === 'cards' && card === key ? selectCard(null) : selectCard(key);
  const dockClass = panel === 'cards' ? ` preview-dock-${workspace.layout.dock === 'bottom' ? 'bottom' : workspace.layout.side}` : '';
  return <>
    <div className="reader-controls">
      <button type="button" onClick={async () => { await session.current?.record(); onBack(); }}>返回论文库</button>
      <button type="button" onClick={() => go(location.page - 1)} disabled={location.page <= 1}>上一页</button>
      <form onSubmit={(event) => { event.preventDefault(); go(Number(pageInput)); }}>
        <input aria-label="页码" value={pageInput} onChange={(event) => setDraft(event.target.value)} inputMode="numeric" />
        <span> / {location.total || '—'}</span>
      </form>
      <button type="button" onClick={() => go(location.page + 1)} disabled={location.page >= location.total}>下一页</button>
      <label>缩放 <select aria-label="缩放" disabled={comparing} value={String(location.zoom)} onChange={(event) => {
        if (location.total) session.current.viewer.currentScale = Number(event.target.value);
      }}>
        {[...new Set([.75, 1, 1.15, 1.25, 1.5, 2, location.zoom])].sort((a, b) => a - b).map(value =>
          <option key={value} value={value}>{Math.round(value * 100)}%</option>)}
      </select></label>
      <button type="button" aria-pressed={comparing} disabled={!location.total} onClick={toggleCompare}>对照阅读</button>
      <button type="button" aria-pressed={panel === 'outline'} onClick={() => togglePanel('outline')}>目录</button>
      <button type="button" ref={findButton} aria-expanded={Boolean(search)} onClick={() => setSearch(search ? null : {})}>搜索</button>
      <button type="button" aria-pressed={panel === 'cards'} onClick={() => toggleCard('all')}>功能卡片</button>
      <button type="button" aria-pressed={panel === 'cards' && card === 'marks'} onClick={() => toggleCard('marks')}>高亮与批注</button>
      <button type="button" aria-pressed={panel === 'cards' && card === 'notes'} onClick={() => toggleCard('notes')}>笔记</button>
      <button type="button" onClick={() => onAppearance('models')}>模型中心</button>
      <output role="status">{status}</output>
    </div>
    {search && <ReaderSearch session={session} request={search} ready={Boolean(location.total)} onFind={() => reading.showSource()}
      onClose={() => { setSearch(null); findButton.current?.focus(); }} />}
    {cardsError && <div role="alert" className="preview-mark-error">{cardsError}
      <button type="button" onClick={() => setCardsError('')}>关闭</button></div>}
    {modelSettings && <PreviewModelDialog config={config} onSave={saveConfig} onClose={() => showModelSettings(false)} />}
    <div className={'preview-workspace' + (panel ? ` has-panel panel-${panel}` : '') + dockClass}>
      <div className="reader-surface elr-pdf-wrap" ref={stage} data-reading-mode={reading.mode}
        style={{ '--elr-original-width': `${reading.ratio}%` }}>
        <div ref={container} className="reader-container elr-pdf-container" aria-label="PDF 原文"><div ref={view} className="pdfViewer" />
          {originalMedia.hover && <OriginalPdfMediaAction hit={originalMedia.hover} container={container.current}
            label="解释原文中的图表或公式" onExplain={(hit) => explainMedia(hit.page, hit.block)} />}
        </div>
        {comparing && <>
          <PdfTranslations paper={paper.id} page={location.page} pageCount={location.total} mode={reading.mode}
            target={reading.target} selectedParagraph={reading.selectedParagraph} surfaceRef={translation}
            loadBlocks={reading.loadBlocks} getAssets={reading.getAssets} hover={reading.hover} onHover={reading.setHover}
            onRead={reading.followTranslation} onUserInput={reading.useTranslation} onOriginal={reading.locateSource}
            onPage={(page) => reading.jump({ page })} services={cardServices.parallel}
            getChapter={reading.getChapter}
            getModel={async () => ({ paper: paper.id })}
            onExplainMedia={explainMedia}
            renderModelMenu={() => <ParallelModelSettings config={config} save={saveConfig} onSettings={showModels} />} />
          <PdfSplitHandle stage={stage} ratio={reading.ratio} onChange={reading.setRatio} previewHost={stage.current} tone=""
            onResizeStart={skipResize} onResizeEnd={skipResize} />
        </>}
      </div>
      {panel === 'outline' && <ReaderOutline pdf={toolsSession?.viewer.pdfDocument} location={location}
        onJump={(target) => comparing ? reading.jump(target) : session.current?.navigation.jump(target)} />}
      <ReaderMarks paper={paper.id} api={api.marks} session={toolsSession} listHost={markHost}
        onJump={jump} onLookup={(query) => setSearch({ query })}
        onSelectionAction={(kind, text) => {
          setSelection({ kind, text, page: location.page });
          selectCard({ translate: 'selection', term: 'terms', agent: 'agent' }[kind]);
        }} />
      <ReaderCardWorkspace work={workspace} selected={panel === 'cards' ? card : null} select={selectCard} onModels={showModels} onAppearance={onAppearance}
        contents={(type, active) => {
          if (type === 'marks') return <div ref={setMarkHost} />;
          if (type === 'notes') return <aside className="preview-notes" aria-label="论文笔记">
            <NotesPanel notes={api.notes} paper={paper.id} page={location.total ? location.page : null} visible={active}
              onSource={async (note) => {
                if (note.paper === paper.id) { if (note.page) go(note.page); setPanel(null); }
                else { await session.current?.record(); await onOpen(note.paper, note.page); }
              }} />
          </aside>;
          return <PreviewCardContent {...{ type, active, api, paper: paper.id, page: location.page,
            total: location.total, pdfJob, reading, selection, incoming: incomingMedia, config, history }}
            services={cardServices} refresh={refreshHistory} onJump={jump} onSettings={showModels}
            onOpen={async (id) => { await session.current?.record(); await onOpen(id); }} />;
        }} />
    </div>
  </>;
}

function App() {
  const appearance = useWorkspaceAppearance(cardServices);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [modelCenterOpen, setModelCenterOpen] = useState(false);
  const [paper, setPaper] = useState(null);
  const [engine, setEngine] = useState('pdfjs');
  const [problem, setProblem] = useState('');
  const [opening, setOpening] = useState(false);
  const [libraryVersion, setLibraryVersion] = useState(0);
  const paperSizes = useRef(new Map());

  const libraryDesktop = React.useMemo(() => api && ({
    ...api,
    library: async () => {
      const result = await api.library();
      for (const item of result.papers || []) paperSizes.current.set(item.id, item);
      return result;
    },
  }), []);

  async function withTauriPdf(id, signal, read) {
    const info = paperSizes.current.get(id);
    if (!info?.size || !api) return null;
    signal.throwIfAborted();
    let task;
    const range = new PdfRanges(info, undefined, () => {});
    task = getDocument({
      range,
      rangeChunkSize: chunkSize,
      cMapUrl: asset('cmaps'),
      cMapPacked: true,
      standardFontDataUrl: asset('standard_fonts'),
      wasmUrl: asset('wasm'),
      iccUrl: asset('iccs'),
      disableAutoFetch: true,
      disableStream: true,
      isEvalSupported: false,
    });
    const dispose = () => { range.abort(); return task?.destroy().catch(() => {}); };
    signal.addEventListener('abort', dispose, { once: true });
    try {
      return await read(await task.promise);
    } finally {
      signal.removeEventListener('abort', dispose);
      await dispose();
    }
  }

  const renderCover = (id, signal) => withTauriPdf(id, signal, async (pdf) => {
    const page = await pdf.getPage(1);
    signal.throwIfAborted();
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 560 / Math.max(base.width, base.height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const task = page.render({ canvas, viewport, background: '#fff' });
    const cancel = () => task.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await task.promise;
      signal.throwIfAborted();
      return canvas.toDataURL('image/webp', 0.85);
    } finally {
      signal.removeEventListener('abort', cancel);
      canvas.width = canvas.height = 0;
    }
  });

  const indexMetadata = (id, signal) => withTauriPdf(id, signal, async (pdf) => {
    signal.throwIfAborted();
    const details = await extractPaperMetadata(pdf);
    signal.throwIfAborted();
    return api.indexPaper(id, pdf.numPages, details);
  });

  const open = async (id, openAt) => {
    if (opening) return;
    setOpening(true);
    setProblem('');
    try {
      setPaper({ ...await api.open(id), openAt });
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setOpening(false);
    }
  };

  const [availableUpdate, setAvailableUpdate] = useState(null);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    if (!api) return;
    api.fullscreenState().then(setFullscreen).catch(() => {});
    api.checkForUpdate(false).then((next) => { if (next) setAvailableUpdate(next); }).catch(() => {});
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      api.fullscreenState().then((active) => {
        if (active) return api.setFullscreen(false).then(setFullscreen);
      }).catch(() => {});
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const toggleFullscreen = () => {
    api?.setFullscreen(!fullscreen).then(setFullscreen).catch(() => {});
  };

  return <>
    <header>
      <div><h1>CoReader</h1><span>Rust 阅读预览</span></div>
      {api && <button type="button" onClick={() => setModelCenterOpen(true)}>模型中心</button>}
      {api && <button type="button" aria-pressed={fullscreen} onClick={toggleFullscreen}>{fullscreen ? '退出全屏' : '全屏'}</button>}
      <label>PDF 渲染引擎 <select value={engine} onChange={(event) => setEngine(event.target.value)}>
        <option value="pdfjs">PDF.js（默认）</option>
        <option value="pdfium">PDFium 单 worker（实验）</option>
      </select></label>
    </header>
    {appearanceOpen && <WorkspaceAppearance appearance={appearance} close={() => setAppearanceOpen(false)} />}
    {modelCenterOpen && <ModelCenter api={api} version="0.2.4" availableUpdate={availableUpdate}
      onUpdateFound={setAvailableUpdate} onClose={() => setModelCenterOpen(false)} onSave={() => setModelCenterOpen(false)} />}
    {paper ? <Reader key={paper.id} paper={paper} engine={engine} onOpen={open} onAppearance={(target) => target === 'models' ? setModelCenterOpen(true) : setAppearanceOpen(true)}
      onBack={() => { setPaper(null); setLibraryVersion((v) => v + 1); }} />
      : !api ? <main className="preview-library"><p role="alert">请通过 Tauri 阅读预览启动。</p></main>
        : <PaperLibrary
            key={libraryVersion}
            desktop={libraryDesktop}
            api={api}
            notesApi={api.notes}
            translateText={(part, signal) => cardServices.request('translate', { text: part }, signal)}
            renderCover={renderCover}
            indexMetadata={indexMetadata}
            onOpen={(item) => { void open(item.id); }}
            onNoteSource={(note) => { void open(note.paper, note.page); }}
            onSettings={() => setModelCenterOpen(true)}
            version="0.2.4"
            availableUpdate={availableUpdate}
            readerError={problem}
          />}
  </>;
}

const systemScheme = matchMedia('(prefers-color-scheme: dark)');
const updateHostScheme = () => {
  const scheme = systemScheme.matches ? 'dark' : 'light';
  document.documentElement.dataset.desktopScheme = scheme;
  setHostScheme(scheme);
};
systemScheme.addEventListener('change', updateHostScheme);
updateHostScheme();
installCss();
installCustomCursors(readReaderSettings, subscribeReaderSettings);
installBingWallpaper(readReaderSettings, subscribeReaderSettings, api);
installAuroraIdle(readReaderSettings, subscribeReaderSettings);

createRoot(document.getElementById('root')).render(<App />);
