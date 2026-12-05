import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, safeStorage, session, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { defaultModel, openLibrary, readerSnapshot } from './library.mjs';
import { albumMimeType, listAlbumImages, resolveAlbumImageFile } from './album.mjs';
import { ambientMimeType, listAmbientAudio, resolveAmbientAudioFile } from './ambient.mjs';
import { createBingWallpaper } from './bing-wallpaper.mjs';
import { modelSelection } from './model.mjs';
import { connectionNames, defaultLocalTranslationModel, localTranslationModels } from './model-capabilities.mjs';
import { createModelCenterService, signalMessage } from './model-center-service.mjs';
import { analyzeFigure, analyzePaper, organizeReferences } from './research.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { runReaderRequest, selectionTranslationModel } from './reader-requests.mjs';
import { parallelTranslationSource, readParallelTranslation } from './parallel-translation.mjs';
import { runReadingAgent } from './reading-agent.mjs';
import { createLocalTranslator } from './local-translation.mjs';
import { detectPdfLayout } from './layout-model.mjs';
import { createUpdateChecker, selectUpdateAsset } from './app-updates.mjs';
import { PdfiumPool } from './pdfium-worker-pool.mjs';

const origin = 'litreader://app';
const isMac = process.platform === 'darwin';
const pdfiumDev = !app.isPackaged && ((process.platform === 'win32' && process.arch === 'x64') || isMac);
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const preload = fileURLToPath(new URL('./preload.cjs', import.meta.url));
const appIcon = fileURLToPath(new URL('../assets/coreader-cr.png', import.meta.url));
const samplePaperPath = fileURLToPath(new URL('../assets/samples/Attention Is All You Need.pdf', import.meta.url));
const builtinSoundsDir = fileURLToPath(new URL('../assets/sounds/', import.meta.url));
// Bundled starter photos live outside app.asar (resources/photo) so nativeImage
// can read them directly for thumbnails; in development they come from assets/photo.
const defaultAlbumDir = app.isPackaged
  ? join(process.resourcesPath, 'photo')
  : fileURLToPath(new URL('../assets/photo/', import.meta.url));
const requestIdPattern = /^[a-f0-9-]{36}$/i;
let mainWindow;
let library;
let modelCenter;
let bingWallpaper;
const jobs = new Map();
const appLifetime = new AbortController();
const execFileAsync = promisify(execFile);
let updateDownloadController = null;
let pdfiumSession;

function closePdfium(token = pdfiumSession?.token) {
  if (!pdfiumSession || pdfiumSession.token !== token) return;
  pdfiumSession.pool.close();
  pdfiumSession = undefined;
}

function openPdfium(paperId) {
  if (!pdfiumDev || typeof paperId !== 'string' || !library.find(paperId)) {
    throw new Error('PDFium 无法打开此论文');
  }
  closePdfium();
  const binary = isMac ? 'coreader-pdf-worker' : 'coreader-pdf-worker.exe';
  const nativeLibrary = isMac ? 'lib/libpdfium.dylib' : 'bin/pdfium.dll';
  const token = randomUUID();
  const pool = new PdfiumPool({
    slots: 1,
    executable: process.env.COREADER_PDFIUM_WORKER
      || fileURLToPath(new URL('../crates/coreader-pdf/target/release/' + binary, import.meta.url)),
    library: process.env.COREADER_PDFIUM_LIBRARY
      || fileURLToPath(new URL('../node_modules/.coreader-pdfium-tools/' + nativeLibrary, import.meta.url)),
    document: library.pathFor(paperId),
  });
  pdfiumSession = { token, pool, requests: new Map() };
  return token;
}
const translationBundle = app.isPackaged ? join(process.resourcesPath, 'haidass')
  : fileURLToPath(new URL('../release/runtime/haidass/', import.meta.url));
const offlineTranslators = new Map(Object.keys(localTranslationModels).map((id) =>
  [id, createLocalTranslator(translationBundle, appLifetime.signal, id,
    !app.isPackaged && isMac ? 'engine-darwin-' + process.arch : 'engine')]));
const activeResearch = new Set();
const activeAgentPapers = new Set();
const connectionProviders = Object.keys(connectionNames);
const startupStatus = process.env.ENGLISH_LIT_READER_STARTUP_STATUS;

function reportStartup(status) {
  if (!startupStatus) return;
  try { writeFileSync(startupStatus, status, 'utf8'); }
  catch (error) { console.error('Could not write startup status:', error.message); }
}

protocol.registerSchemesAsPrivileged([{
  scheme: 'litreader',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
}]);

// Use CoReader as the userData directory, migrating legacy English Lit Reader data seamlessly.
const dataOverride = process.env.COREADER_DATA || process.env.ENGLISH_LIT_READER_DATA;
const profile = dataOverride && isAbsolute(dataOverride)
  ? dataOverride : join(app.getPath('appData'), 'CoReader');
if (!dataOverride && !existsSync(profile)) {
  const legacyProfile = join(app.getPath('appData'), 'English Lit Reader');
  if (existsSync(legacyProfile)) {
    try {
      renameSync(legacyProfile, profile);
    } catch {
      try {
        cpSync(legacyProfile, profile, { recursive: true });
      } catch (error) {
        console.error('Could not migrate legacy userData:', error?.message || error);
      }
    }
  }
}
mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setName('CoReader');
const ownsApp = app.requestSingleInstanceLock();
if (!ownsApp) {
  reportStartup('READY');
  app.quit();
}

function registerHandler(name, action) {
  ipcMain.handle(name, async (event, ...args) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame
      || !event.senderFrame?.url.startsWith(origin + '/')) {
      return { ok: false, error: '应用窗口已失效。' };
    }
    try {
      return { ok: true, value: await action(event, ...args) };
    } catch (error) {
      return { ok: false, error: error?.message || '操作失败。' };
    }
  });
}

function softwareRendering() {
  return app.commandLine.hasSwitch('disable-gpu')
    || /software/.test(app.getGPUFeatureStatus().gpu_compositing ?? '');
}

async function translateOffline(text, selection, signal, parallel = false) {
  const model = selection.model;
  const translated = await offlineTranslators.get(model)(text, signal, parallel);
  return { text: translated, model: localTranslationModels[model].label, provider: 'local' };
}

function protect(value) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 密钥保护服务当前不可用。');
  return safeStorage.encryptString(value).toString('base64');
}

function fetchThroughSystem(address, options) {
  return net.fetch(address, { ...options, credentials: 'omit' });
}

function rangeFor(value, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}

async function streamRangeFile(request, path, contentType, extraHeaders = {}) {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) return new Response(null, { status: 404 });
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(info.size),
    ...extraHeaders,
  };
  const rangeHeader = request.headers.get('range');
  const range = rangeHeader ? rangeFor(rangeHeader, info.size) : null;
  if (rangeHeader && !range) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + info.size } });
  }
  if (range) {
    headers['Content-Length'] = String(range.end - range.start + 1);
    headers['Content-Range'] = 'bytes ' + range.start + '-' + range.end + '/' + info.size;
  }
  const body = request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path, range || undefined));
  return new Response(body, { status: range ? 206 : 200, headers });
}

async function pdfResponse(request, id) {
  const paper = library.find(id);
  if (!paper) return new Response(null, { status: 404 });
  return streamRangeFile(request, library.pathFor(id), 'application/pdf');
}

function authorizedAmbientSet() {
  const saved = library?.getSetting?.('ambient-folders-v1', []);
  const set = new Set();
  if (Array.isArray(saved)) {
    for (const item of saved) {
      if (typeof item === 'string' && item.trim()) set.add(resolve(item));
    }
  }
  return set;
}

function authorizeAmbientFolder(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return '';
  const resolved = resolve(folderPath);
  const set = authorizedAmbientSet();
  set.add(resolved);
  library?.setSetting?.('ambient-folders-v1', [...set]);
  return resolved;
}

function isAuthorizedAmbientFolder(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return false;
  return authorizedAmbientSet().has(resolve(folderPath));
}

async function ambientResponse(request, url) {
  const source = url.searchParams.get('source') || 'builtin';
  const folder = url.searchParams.get('folder') || '';
  const name = url.searchParams.get('name') || '';
  let targetDir = '';
  if (source === 'builtin') {
    targetDir = builtinSoundsDir;
  } else if (isAuthorizedAmbientFolder(folder)) {
    targetDir = folder;
  } else {
    return new Response(null, { status: 403 });
  }
  const target = resolveAmbientAudioFile(targetDir, name);
  const mime = ambientMimeType(name);
  if (!target || !mime) return new Response(null, { status: 404 });
  return streamRangeFile(request, target, mime, { 'Cache-Control': 'public, max-age=300' });
}

function authorizedAlbumSet() {
  const saved = library?.getSetting?.('album-folders-v1', []);
  const set = new Set();
  if (Array.isArray(saved)) {
    for (const item of saved) {
      if (typeof item === 'string' && item.trim()) set.add(resolve(item));
    }
  }
  return set;
}

function authorizeAlbumFolder(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return '';
  const resolved = resolve(folderPath);
  const set = authorizedAlbumSet();
  set.add(resolved);
  library?.setSetting?.('album-folders-v1', [...set]);
  return resolved;
}

function isAuthorizedAlbumFolder(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return false;
  const resolved = resolve(folderPath);
  if (resolved === resolve(defaultAlbumDir)) return true;
  return authorizedAlbumSet().has(resolved);
}

async function existingDirectory(folderPath) {
  if (typeof folderPath !== 'string' || !folderPath.trim()) return undefined;
  const resolved = resolve(folderPath);
  try {
    const info = await stat(resolved);
    return info.isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

const albumImageCache = new Map();
const ALBUM_CACHE_MAX = 64;

function getCachedAlbumThumb(key) {
  if (!albumImageCache.has(key)) return null;
  const hit = albumImageCache.get(key);
  albumImageCache.delete(key);
  albumImageCache.set(key, hit);
  return hit;
}

function setCachedAlbumThumb(key, entry) {
  if (albumImageCache.has(key)) albumImageCache.delete(key);
  albumImageCache.set(key, entry);
  while (albumImageCache.size > ALBUM_CACHE_MAX) {
    const oldest = albumImageCache.keys().next().value;
    albumImageCache.delete(oldest);
  }
}

async function albumResponse(request, url) {
  const folder = url.searchParams.get('folder') || '';
  const name = url.searchParams.get('name') || '';
  const rawMaxWidth = Number(url.searchParams.get('w'));
  const maxWidth = Number.isFinite(rawMaxWidth) && rawMaxWidth > 0 ? Math.min(2000, Math.max(80, Math.round(rawMaxWidth))) : 0;
  if (!isAuthorizedAlbumFolder(folder)) return new Response(null, { status: 403 });
  const target = resolveAlbumImageFile(folder, name);
  const mime = albumMimeType(name);
  if (!target || !mime) return new Response(null, { status: 404 });
  try {
    const info = await stat(target);
    if (!info.isFile()) return new Response(null, { status: 404 });
    if (maxWidth > 0 && request.method === 'GET' && mime !== 'image/gif') {
      const cacheKey = `${target}|${info.mtimeMs}|${maxWidth}`;
      let cached = getCachedAlbumThumb(cacheKey);
      if (!cached) {
        const img = nativeImage.createFromPath(target);
        if (!img.isEmpty()) {
          const { width, height } = img.getSize();
          if (width > maxWidth || height > maxWidth) {
            const resized = width >= height
              ? img.resize({ width: maxWidth, quality: 'good' })
              : img.resize({ height: maxWidth, quality: 'good' });
            const isPng = mime === 'image/png';
            const buffer = isPng ? resized.toPNG() : resized.toJPEG(84);
            cached = { buffer, contentType: isPng ? 'image/png' : 'image/jpeg' };
            setCachedAlbumThumb(cacheKey, cached);
          }
        }
      }
      if (cached) {
        return new Response(cached.buffer, {
          status: 200,
          headers: {
            'Content-Type': cached.contentType,
            'Content-Length': String(cached.buffer.length),
            'Cache-Control': 'public, max-age=300',
          },
        });
      }
    }
    const headers = {
      'Content-Type': mime,
      'Content-Length': String(info.size),
      'Cache-Control': 'public, max-age=300',
    };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(createReadStream(target)), { status: 200, headers });
  } catch {
    return new Response(null, { status: 404 });
  }
}

async function bingWallpaperResponse(request, url) {
  if (!bingWallpaper) return new Response(null, { status: 404 });
  try {
    const date = url.searchParams.get('date') || '';
    const market = url.searchParams.get('market') || 'zh-CN';
    const kind = url.searchParams.get('kind') || 'full';
    const { filePath, mime } = await bingWallpaper.getImageFile({ market, date, kind });
    const info = await stat(filePath);
    if (!info.isFile()) return new Response(null, { status: 404 });
    const headers = {
      'Content-Type': mime,
      'Content-Length': String(info.size),
      'Cache-Control': 'public, max-age=86400',
    };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(createReadStream(filePath)), { status: 200, headers });
  } catch {
    return new Response(null, { status: 404 });
  }
}

function serveApp() {
  protocol.handle('litreader', async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app' || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });
    if (url.pathname.startsWith('/documents/')) return pdfResponse(request, url.pathname.slice('/documents/'.length));
    if (url.pathname === '/album-file') return albumResponse(request, url);
    if (url.pathname === '/ambient-file') return ambientResponse(request, url);
    if (url.pathname === '/bing-wallpaper-file') return bingWallpaperResponse(request, url);
    try {
      const path = resolve(dist, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      const child = relative(dist, path);
      if (!child || child.startsWith('..') || isAbsolute(child)) return new Response(null, { status: 404 });
      return await net.fetch(pathToFileURL(path).href);
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

function publicResearch(snapshot) {
  if (!snapshot.summary) return snapshot;
  const { summaryDraft, ...summary } = snapshot.summary;
  return { ...snapshot, summary: { ...summary, canRetry: Boolean(summaryDraft) } };
}

async function runResearch(event, input) {
  const { paper, request, operation } = input || {};
  if (typeof request !== 'string' || !requestIdPattern.test(request) || jobs.has(request)
    || !['summary', 'references', 'figure'].includes(operation) || !library.find(paper)) {
    throw new Error('无效的论文任务。');
  }
  const task = paper + ':' + operation;
  if (activeResearch.has(task)) throw new Error('这项任务仍在运行。');
  if (operation !== 'figure' && !input.retry && (typeof input.text !== 'string' || input.text.length > 12000000
    || !Array.isArray(input.pageTextLengths) || input.pageTextLengths.length > 20000)) {
    throw new Error('论文文字超出可处理的范围。');
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(operation === 'figure' ? 150000 : 900000)]);
  jobs.set(request, controller);
  activeResearch.add(task);
  const progress = (message, references) => {
    if (!event.sender.isDestroyed()) event.sender.send('research:progress', { paper, request, operation, message, references });
  };
  try {
    const config = modelSelection(modelCenter.currentConfig());
    const sourceKey = modelCenter.savedKey();
    // Reuse the same credential identity for all calls in this task.
    const key = await modelCenter.getCredential(config, sourceKey);
    let actual = '';
    const modelCall = (system, user, options) => {
      signal.throwIfAborted();
      return modelCenter.completeModel(config, key, [{ role: 'system', content: system }, { role: 'user', content: user }], {
        ...options, onModel: (value) => { if (typeof value === 'string') actual = value.slice(0, 150); },
      });
    };
    const metadata = () => ({ provider: config.provider, model: config.label, modelId: config.model,
      actualModel: actual, effort: config.effort, finishedAt: new Date().toISOString() });
    const current = library.research(paper);
    if (operation === 'summary') {
      if (typeof input.text !== 'string' || input.text.length > 12000000) throw new Error('需要重新提取论文文字。');
      if (input.retry && !current.summary?.summaryDraft) throw new Error('没有可重试的分段笔记。');
      const outcome = await analyzePaper(modelCall, { context: { contextWindow: config.contextWindow },
        defaultMaxTokens: ['deepseek', 'openai', 'chatgpt'].includes(config.provider) ? 24576 : 8192 },
      { ...input, summaryDraft: input.retry ? current.summary?.summaryDraft : undefined }, signal, progress);
      library.saveResearch(paper, 'summary', '', { ...outcome, metadata: metadata() });
    }
    if (operation === 'references') {
      const persist = (result) => {
        library.saveResearch(paper, 'references', '', { ...result, metadata: metadata() });
        progress(undefined, result);
      };
      const storedOpenAlex = library.getSetting('openalex', '');
      let openAlexKey = '';
      try { if (storedOpenAlex) openAlexKey = safeStorage.decryptString(Buffer.from(storedOpenAlex, 'base64')); }
      catch { progress('OpenAlex 密钥无法读取，将使用 Crossref'); }
      const outcome = await organizeReferences(modelCall, input, current.references, signal, persist, progress, { openAlexKey });
      persist(outcome);
    }
    if (operation === 'figure') {
      const position = input.position;
      if (!Number.isSafeInteger(input.page) || input.page < 1 || input.page > 20000 || !position
        || ![position.x, position.y, position.w, position.h].every(Number.isFinite)
        || position.x < 0 || position.y < 0 || position.w <= 0 || position.h <= 0
        || position.x + position.w > 1.001 || position.y + position.h > 1.001
        || typeof input.image !== 'string' || input.image.length > 4000000
        || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(input.image)) throw new Error('插图选区无效，请重新框选。');
      if (config.images === 'no') throw new Error('当前配置关闭了视觉输入，请在模型设置中选择支持图像的模型。');
      if (config.provider === 'deepseek' && config.images === 'auto' && !/^deepseek-(?:flash|v4(?:\\.1)?-flash)/.test(config.model)) {
        throw new Error('请选择 DeepSeek Flash 等支持图像输入的模型。');
      }
      const converted = nativeImage.createFromDataURL(input.image);
      if (converted.isEmpty() || Math.max(...Object.values(converted.getSize())) > 2000) throw new Error('无法读取所选插图。');
      progress('正在解读所选插图');
      const outcome = await analyzeFigure(modelCall, input, signal);
      const preview = 'data:image/jpeg;base64,' + converted.resize({ width: 380 }).toJPEG(78).toString('base64');
      const id = randomUUID();
      library.saveResearch(paper, 'figure', id, { ...outcome, id, preview, metadata: metadata() });
    }
    return publicResearch(library.research(paper));
  } catch (error) {
    throw new Error(signalMessage(signal, error));
  } finally {
    activeResearch.delete(task);
    jobs.delete(request);
  }
}

function lookupKey() {
  try {
    const encrypted = library.getSetting('openalex', '');
    return encrypted ? safeStorage.decryptString(Buffer.from(encrypted, 'base64')) : '';
  } catch { return ''; }
}

async function readerRequest(event, path, body) {
  if (!['/translate', '/term', '/formula', '/summary', '/figure', '/agent',
    '/references/segment', '/references/fields', '/references/resolve'].includes(path)
    || typeof body?.request !== 'string' || !requestIdPattern.test(body.request) || jobs.has(body.request)) {
    throw new Error('无效的阅读任务。');
  }
  const controller = new AbortController();
  jobs.set(body.request, controller);
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(path === '/summary' ? 790000 : path === '/agent' ? 490000 : 290000)]);
  try {
    const override = selectionTranslationModel(path, body);
    const translation = override?.provider === 'local'
      ? { mode: 'local', model: override.model }
      : path === '/translate' && !override ? modelCenter.translationPreference() : null;
    if (translation?.mode === 'local') {
      if (body.parallelParts !== undefined) {
        const { text, ...info } = await translateOffline(parallelTranslationSource(body.parallelParts), translation, signal, true);
        return { ok: true, parts: readParallelTranslation(text), ...info };
      }
      return { ok: true, ...await translateOffline(body.text, translation, signal) };
    }
    const separate = translation?.mode === 'separate';
    const requested = override || body;
    if (!separate && requested.provider && !connectionProviders.includes(requested.provider)) throw new Error('请重新选择可用模型。');
    const provider = requested.provider || modelCenter.currentConfig().provider;
    const stored = separate ? modelCenter.translateWithConfiguredProfile() : modelCenter.providerConfig(provider);
    const chosenModel = separate ? stored.model : requested.model || stored.model;
    const sameModel = chosenModel === stored.model;
    const config = await modelCenter.configuredSelection({ provider: stored.provider, model: chosenModel,
      ...(sameModel ? { contextWindow: stored.contextWindow } : {}),
      effort: separate ? stored.effort : requested.reasoningEffort ?? (sameModel ? stored.effort : 'default') });
    const credential = await modelCenter.getCredential(config, modelCenter.savedKey(stored));
    if (path === '/figure' && (config.images === 'no'
      || (config.provider === 'deepseek' && config.images === 'auto' && !/^deepseek-(?:flash|v4(?:\.1)?-flash)/.test(config.model)))) {
      return { ok: false, code: 'figure-model' };
    }
    let actual = '';
    const modelCall = (system, user, options) => modelCenter.completeModel(config, credential,
      [{ role: 'system', content: system }, { role: 'user', content: user }], {
        ...options, signal: options?.signal || signal,
        onModel: (model) => { if (typeof model === 'string') actual = model.slice(0, 200); },
      });
    const metadata = () => ({
      provider: config.provider, model: config.model,
      modelName: config.provider === 'workbuddy' && actual ? actual : config.label || config.model, actualModel: actual,
      reasoningEffort: config.effort === 'default' ? '' : config.effort,
      generatedAt: new Date().toISOString(),
    });
    if (path === '/agent') {
      const paper = library.find(body.paper);
      if (!paper) throw new Error('请先打开一篇 PDF 文献。');
      if (activeAgentPapers.has(paper.id)) throw new Error('这篇文献已有问题正在处理。');
      activeAgentPapers.add(paper.id);
      try {
        const turn = await runReadingAgent(body, {
          modelCall, signal, contextWindow: config.contextWindow, documentName: paper.name,
          history: library.agentHistory(paper.id),
          progress: (phase, text) => {
            if (!signal.aborted && !event.sender.isDestroyed()) {
              event.sender.send('agent:progress', { request: body.request, phase, text });
            }
          },
        });
        signal.throwIfAborted();
        return { ok: true, turn: library.appendAgentTurn(paper.id, {
          ...turn, id: body.request, metadata: metadata(),
        }) };
      } finally {
        activeAgentPapers.delete(paper.id);
      }
    }
    const result = await runReaderRequest(path, body, signal, {
      modelCall, metadata, openAlexKey: path === '/references/resolve' ? lookupKey() : undefined,
      modelInfo: {
        context: { contextWindow: config.contextWindow },
        defaultMaxTokens: config.provider === 'workbuddy' ? 8192 : 24576,
      },
    });
    return (translation || override) && result.ok ? { ...result, ...metadata() } : result;
  } catch (error) {
    return { ok: false, error: signalMessage(signal, error) };
  } finally {
    jobs.delete(body.request);
  }
}

async function* pdfsInFolder(root, errors) {
  const pending = [root];
  while (pending.length) {
    const folder = pending.pop();
    let entries;
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      errors.push(basename(folder) + '：' + error.message);
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) pending.push(join(folder, entry.name));
      else if (entry.isFile() && /\.pdf$/i.test(entry.name)) yield join(folder, entry.name);
    }
  }
}

function attachActions() {
  const importLibraryPapers = async (paths, category, errors = []) => {
    const papers = new Set();
    for await (const path of paths) {
      try {
        papers.add((await library.importFile(path, category ?? null)).id);
      } catch (error) {
        errors.push(basename(String(path)) + '：' + error.message);
      }
    }
    return { count: papers.size, errors };
  };
  registerHandler('paper:library', () => library.paperLibrary());
  registerHandler('paper:library-folder', async (_event, category) => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择包含 PDF 的文件夹', properties: ['openDirectory', 'dontAddToRecent'],
    });
    if (result.canceled || !result.filePaths[0]) return { count: 0, errors: [] };
    const errors = [];
    const imported = await importLibraryPapers(pdfsInFolder(result.filePaths[0], errors), category, errors);
    return { ...imported, empty: !imported.count && !errors.length };
  });
  registerHandler('paper:library-drop', (_event, paths, category) => {
    if (!Array.isArray(paths) || paths.length > 2000) throw new Error('一次最多导入 2000 份 PDF。');
    return importLibraryPapers(paths, category);
  });
  registerHandler('paper:category-save', (_event, input) => library.savePaperCategory(input));
  registerHandler('paper:category-remove', (_event, id) => library.removePaperCategory(id));
  registerHandler('paper:classify', (_event, ids, target) => library.classifyPapers(ids, target));
  registerHandler('paper:category-exclude', (_event, ids, category) => library.removePapersFromCategory(ids, category));
  registerHandler('paper:tag-create', (_event, name) => library.createPaperTag(name));
  registerHandler('paper:details', (_event, id, details) => library.updatePaperDetails(id, details));
  registerHandler('paper:abstract-translation', (_event, id, source, translated) =>
    library.savePaperAbstractTranslation(id, source, translated));
  registerHandler('paper:choose', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'], filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    return result.canceled ? null : library.importFile(result.filePaths[0]);
  });
  registerHandler('paper:drop', (_event, file) => library.importFile(file));
  registerHandler('paper:recent', () => library.recent());
  registerHandler('paper:reopen', (_event, id) => library.reopen(id));
  registerHandler('pdfium:open', (_event, id) => openPdfium(id));
  registerHandler('pdfium:render', async (_event, token, requestId, bounds) => {
    if (!pdfiumSession || token !== pdfiumSession.token) throw new Error('PDFium 会话已关闭');
    const { pool, requests } = pdfiumSession;
    if (!Number.isSafeInteger(requestId) || requestId < 1 || requests.has(requestId)) {
      throw new Error('PDFium 请求编号无效');
    }
    const controller = new AbortController();
    requests.set(requestId, controller);
    try {
      return await pool.render(bounds, { signal: controller.signal });
    } finally {
      requests.delete(requestId);
    }
  });
  registerHandler('pdfium:cancel', (_event, token, requestId) => {
    if (pdfiumSession && pdfiumSession.token === token) pdfiumSession.requests.get(requestId)?.abort();
  });
  registerHandler('pdfium:close', (_event, token) => {
    if (typeof token === 'string') closePdfium(token);
  });
  registerHandler('paper:position', (_event, id, page, zoom, pageCount) => library.position(id, page, zoom, pageCount));
  registerHandler('paper:readPages', (_event, id, pages) => library.markPagesRead(id, pages));
  registerHandler('paper:page-count', (_event, id, count) => library.savePaperPageCount(id, count));
  registerHandler('paper:index', (_event, id, count, details) => library.indexPaper(id, count, details));
  registerHandler('paper:records', (_event, id) => library.records(id));
  registerHandler('reader:data', (_event, id) => readerSnapshot(library, id));
  registerHandler('reader:save', (_event, id, kind, value) => library.saveReaderData(id, kind, value));
  registerHandler('reader:request', readerRequest);
  registerHandler('parallel:layout', (_event, pixels) => detectPdfLayout(pixels, app.isPackaged));
  registerHandler('parallel:page', (_event, paper, page) => library.parallelPage(paper, page));
  registerHandler('parallel:save', (_event, paper, page, entry) => library.saveParallelBlock(paper, page, entry));
  registerHandler('parallel:edits', (_event, paper) => library.parallelEdits(paper));
  registerHandler('parallel:edit', (_event, paper, action, entry) => library.editParallel(paper, action, entry));
  registerHandler('agent:history', (_event, paper) => library.agentHistory(paper));
  registerHandler('note:list', (_event, paper) => library.listNotes(paper));
  registerHandler('note:get', (_event, id) => library.getNote(id));
  registerHandler('note:create', (_event, paper) => library.createNote(paper));
  registerHandler('note:save', (_event, id, input) => library.saveNote(id, input));
  registerHandler('note:image-add', (_event, note, encoded) => library.addNoteImage(note, encoded));
  registerHandler('note:image-data', (_event, note, id) => library.noteImageData(note, id));
  registerHandler('note:export', async (_event, title, markdown, note) => {
    if (typeof title !== 'string' || title.length > 200
      || typeof markdown !== 'string' || !markdown || Buffer.byteLength(markdown) > 8_000_000) {
      throw new Error('无法导出这条笔记。');
    }
    const cleanedName = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().replace(/[. ]+$/, '');
    const safeName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(cleanedName) ? '' : cleanedName;
    const name = Array.from(safeName).slice(0, 60).join('').replace(/[. ]+$/, '') || '未命名笔记';
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出 Markdown',
      defaultPath: /\.md$/i.test(name) ? name : name + '.md',
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (result.canceled || !result.filePath) return false;
    const images = note ? library.noteExportImages(note) : [];
    if (images.length) {
      const parent = await realpath(dirname(result.filePath));
      const assets = join(parent, 'note-assets');
      await mkdir(assets, { recursive: true });
      if (await realpath(assets) !== assets) throw new Error('笔记图片导出目录无效。');
      for (const { id, bytes } of images) {
        const destination = join(assets, id);
        try { await writeFile(destination, bytes, { flag: 'wx' }); }
        catch (error) {
          if (error.code !== 'EEXIST' || !(await readFile(destination)).equals(bytes)) throw error;
        }
      }
    }
    await writeFile(result.filePath, markdown, 'utf8');
    return true;
  });
  registerHandler('note:global', (_event, id, enabled) => library.setNoteGlobal(id, enabled));
  registerHandler('note:delete', (_event, id) => library.deleteNote(id));
  registerHandler('mark:add', (_event, id, record) => library.addMark(id, record));
  registerHandler('mark:edit', (_event, id, key, body) => library.updateMark(id, key, body));
  registerHandler('mark:delete', (_event, id, key) => library.deleteMark(id, key));
  registerHandler('term:delete', (_event, id, key) => library.deleteTerm(id, key));
  registerHandler('model:get', () => modelCenter.publicConfig());
  registerHandler('model:save-parallel', (_event, input) => modelCenter.saveParallelModel(input));
  registerHandler('model:connections', () => modelCenter.allConnections());
  registerHandler('model:connection', (_event, provider, refresh) => modelCenter.modelConnection(provider, refresh === true));
  registerHandler('model:connection-update', (_event, provider, input) => modelCenter.updateConnection(provider, input));
  registerHandler('model:usage', (_event, provider, refresh) => modelCenter.connectionUsage(provider, refresh === true));
  registerHandler('kimi-code:login', (_event, action) => modelCenter.kimiCodeLogin(action));
  registerHandler('chatgpt:status', () => modelCenter.chatgpt.status());
  registerHandler('chatgpt:login', (_event, account) => modelCenter.chatgpt.signIn(account));
  registerHandler('chatgpt:select', (_event, account) => modelCenter.chatgpt.select(account));
  registerHandler('chatgpt:cancel', () => modelCenter.chatgpt.cancel());
  registerHandler('chatgpt:logout', () => modelCenter.chatgpt.signOut());
  registerHandler('link:open', (_event, address) => {
    if (typeof address !== 'string' || !/^https?:\/\//i.test(address)) throw new Error('无效的文献地址。');
    const link = new URL(address);
    if (link.username || link.password) throw new Error('无效的文献地址。');
    return shell.openExternal(link.href);
  });
  registerHandler('research:get', (_event, id) => publicResearch(library.research(id)));
  registerHandler('research:delete-figure', (_event, paper, figure) => {
    library.removeFigure(paper, figure);
    return library.research(paper).figures;
  });
  registerHandler('research:run', runResearch);
  registerHandler('model:save', (_event, input) => modelCenter.saveModel(input));
  registerHandler('model:test', (_event, input) => modelCenter.testModel(input));
  registerHandler('job:start', async (event, input) => {
    const { paper, request, operation } = input ?? {};
    if (!requestIdPattern.test(request) || jobs.has(request) || !library.find(paper)
      || !['term', 'translation'].includes(operation)) throw new Error('无效的模型任务。');
    const source = typeof input.source === 'string' ? input.source.trim() : '';
    const maxLength = operation === 'term' ? 200 : 6000;
    if (!source || source.length > maxLength) throw new Error('请缩短原文选区后再试。');
    const context = typeof input.context === 'string' ? input.context.slice(0, 2400) : '';
    const isTerm = operation === 'term';
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]);
    if (isTerm) library.beginTerm(paper, source, request, context);
    jobs.set(request, controller);
    let body = '';
    let error = '';
    let lastProgress = 0;
    try {
      const translation = isTerm ? null : modelCenter.translationPreference();
      if (translation?.mode === 'local') {
        const { text } = await translateOffline(source, translation, signal);
        return { body: text };
      }
      const profile = isTerm ? modelCenter.currentConfig() : modelCenter.translateWithConfiguredProfile();
      const config = modelSelection(profile);
      const key = await modelCenter.getCredential(config, modelCenter.savedKey(profile));
      body = await modelCenter.completeModel(config, key, makeMessages(operation, source, context), {
        signal,
        onText: isTerm ? undefined : (output) => {
          const now = Date.now();
          if (now - lastProgress < 80 || event.sender.isDestroyed()) return;
          lastProgress = now;
          event.sender.send('job:progress', { paper, request, output });
        },
      });
    } catch (failure) {
      error = signalMessage(signal, failure);
    } finally {
      jobs.delete(request);
    }
    if (isTerm) return { terms: library.finishTerm(paper, source, request, body, error) };
    if (error) throw new Error(error);
    return { body };
  });
  registerHandler('job:cancel', (_event, request) => jobs.get(request)?.abort());
  registerHandler('app:version', () => app.getVersion());
  registerHandler('app:software-rendering', () => softwareRendering());
  const updateSession = session.fromPartition('coreader-update-check');
  const checkUpdate = createUpdateChecker(app.getVersion(), {
    signal: appLifetime.signal,
    fetcher: (url, options) => updateSession.fetch(url, options),
    request: (options) => net.request({ ...options, session: updateSession }),
    reloadProxy: async (signal) => {
      await updateSession.forceReloadProxyConfig();
      signal.throwIfAborted();
      await updateSession.closeAllConnections();
    },
  });
  registerHandler('app:check-update', (_event, force) => checkUpdate(force));
  registerHandler('app:cancel-update', () => {
    updateDownloadController?.abort();
    updateDownloadController = null;
    return true;
  });
  registerHandler('app:install-update', async (event, updateInfo) => {
    if (!app.isPackaged) {
      return { started: false, reason: 'dev', message: '当前为开发模式，无法自动覆盖，请前往 Release 页面下载。' };
    }
    const exePath = app.getPath('exe');
    const exeDir = dirname(exePath);
    const isInstaller = process.platform === 'win32'
      && (existsSync(join(exeDir, 'unins000.exe'))
        || (await readdir(exeDir).catch(() => [])).some((name) => /^unins\d+\.exe$/i.test(name)));
    const asset = selectUpdateAsset(updateInfo?.assets, {
      platform: process.platform,
      arch: process.arch,
      isInstaller,
      version: updateInfo?.version,
    });
    if (!asset) {
      return { started: false, reason: 'no-asset', message: '未找到适配当前系统的安装包，请前往 Release 页面手动下载。' };
    }
    if (updateDownloadController) {
      throw new Error('正在下载更新，请稍候。');
    }

    const controller = new AbortController();
    updateDownloadController = controller;
    const signal = AbortSignal.any([appLifetime.signal, controller.signal]);
    const updatesDir = join(app.getPath('userData'), 'updates');
    await mkdir(updatesDir, { recursive: true });
    const targetFile = join(updatesDir, basename(asset.name));
    const partFile = targetFile + '.part';
    const sendProgress = (payload) => {
      if (!event.sender.isDestroyed()) event.sender.send('app:update-progress', payload);
    };

    try {
      let skipDownload = false;
      if (asset.size > 0 && existsSync(targetFile)) {
        try {
          const existing = await stat(targetFile);
          if (existing.isFile() && existing.size === asset.size) skipDownload = true;
        } catch {}
      }

      if (!skipDownload) {
        sendProgress({ stage: 'downloading', received: 0, total: asset.size || 0, percent: 0 });
        const res = await fetchThroughSystem(asset.url, { signal });
        if (!res.ok || !res.body) throw new Error(`下载更新失败（HTTP ${res.status}）。`);
        const total = Number(res.headers.get('content-length')) || asset.size || 0;
        let received = 0;
        let lastSent = 0;
        const reader = res.body.getReader();
        const stream = new Readable({
          async read() {
            try {
              const { done, value } = await reader.read();
              if (done) {
                this.push(null);
                return;
              }
              received += value.byteLength;
              const now = Date.now();
              if (now - lastSent >= 100 || (total && received >= total)) {
                lastSent = now;
                const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
                sendProgress({ stage: 'downloading', received, total, percent });
              }
              this.push(Buffer.from(value));
            } catch (err) {
              this.destroy(err);
            }
          },
        });
        await pipeline(stream, createWriteStream(partFile), { signal });
        if (asset.size > 0) {
          const info = await stat(partFile);
          if (info.size !== asset.size) {
            await rm(partFile, { force: true }).catch(() => {});
            throw new Error('下载文件不完整，请重试。');
          }
        }
        await rm(targetFile, { force: true }).catch(() => {});
        await rename(partFile, targetFile);
      }

      sendProgress({ stage: 'installing', received: asset.size || 0, total: asset.size || 0, percent: 100 });

      if (asset.kind === 'win-installer') {
        const child = spawn(targetFile, ['/SILENT', '/CLOSEAPPLICATIONS', '/RESTARTAPPLICATIONS'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        setTimeout(() => app.quit(), 250);
        return { started: true, kind: asset.kind };
      }

      if (asset.kind === 'win-zip') {
        const extractDir = join(updatesDir, 'extract-' + Date.now());
        await mkdir(extractDir, { recursive: true });
        await execFileAsync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          `Expand-Archive -LiteralPath '${targetFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ], { signal });
        let sourceDir = extractDir;
        if (!existsSync(join(sourceDir, 'CoReader.exe'))) {
          const entries = await readdir(extractDir, { withFileTypes: true });
          const sub = entries.find((entry) => entry.isDirectory() && existsSync(join(extractDir, entry.name, 'CoReader.exe')));
          if (sub) sourceDir = join(extractDir, sub.name);
        }
        if (!existsSync(join(sourceDir, 'CoReader.exe'))) {
          throw new Error('更新包内容异常，未找到 CoReader.exe。');
        }
        const psScript = join(tmpdir(), `coreader-update-${process.pid}-${Date.now()}.ps1`);
        const esc = (s) => s.replace(/'/g, "''");
        await writeFile(psScript, [
          `Wait-Process -Id ${process.pid} -Timeout 30 -ErrorAction SilentlyContinue`,
          'Start-Sleep -Milliseconds 600',
          `Copy-Item -Path '${esc(sourceDir)}\\*' -Destination '${esc(exeDir)}' -Recurse -Force`,
          `Start-Process -FilePath '${esc(exePath)}'`,
          `Remove-Item -LiteralPath '${esc(extractDir)}' -Recurse -Force -ErrorAction SilentlyContinue`,
          `Remove-Item -LiteralPath '${esc(psScript)}' -Force -ErrorAction SilentlyContinue`,
        ].join('\r\n'), 'utf8');
        const child = spawn('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', psScript,
        ], { detached: true, stdio: 'ignore' });
        child.unref();
        setTimeout(() => app.quit(), 250);
        return { started: true, kind: asset.kind };
      }

      if (asset.kind === 'mac-zip') {
        const appBundle = resolve(exeDir, '../..');
        if (!appBundle.endsWith('.app')) {
          return { started: false, reason: 'no-bundle', message: '无法定位当前应用包，请前往 Release 页面手动更新。' };
        }
        const extractDir = join(updatesDir, 'extract-' + Date.now());
        await mkdir(extractDir, { recursive: true });
        await execFileAsync('ditto', ['-x', '-k', targetFile, extractDir], { signal });
        const newApp = join(extractDir, 'CoReader.app');
        if (!existsSync(newApp)) throw new Error('更新包内未找到 CoReader.app。');
        const shScript = join(tmpdir(), `coreader-update-${process.pid}-${Date.now()}.sh`);
        const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
        await writeFile(shScript, [
          '#!/bin/sh',
          `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done`,
          `rm -rf ${q(appBundle)} && ditto ${q(newApp)} ${q(appBundle)} && open -n ${q(appBundle)}`,
          `rm -rf ${q(extractDir)} ${q(shScript)}`,
        ].join('\n'), { mode: 0o755 });
        const child = spawn('/bin/sh', [shScript], { detached: true, stdio: 'ignore' });
        child.unref();
        setTimeout(() => app.quit(), 250);
        return { started: true, kind: asset.kind };
      }

      return { started: false, reason: 'unsupported' };
    } catch (error) {
      await rm(partFile, { force: true }).catch(() => {});
      if (controller.signal.aborted) {
        return { started: false, reason: 'canceled' };
      }
      throw error;
    } finally {
      if (updateDownloadController === controller) updateDownloadController = null;
    }
  });
  registerHandler('window:ready', () => reportStartup('READY'));
  registerHandler('album:choose-folder', async (_event, currentFolder = '') => {
    const defaultPath = await existingDirectory(currentFolder || defaultAlbumDir);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择照片文件夹',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const folder = authorizeAlbumFolder(result.filePaths[0]);
    return listAlbumImages(folder);
  });
  registerHandler('album:list-folder', async (_event, folder = '') => {
    if (!folder) {
      const listed = await listAlbumImages(defaultAlbumDir);
      if (listed.missing || !listed.images.length) return { path: '', images: [], missing: false };
      return { ...listed, isDefault: true };
    }
    if (!isAuthorizedAlbumFolder(folder)) return { path: '', images: [], unauthorized: true };
    return listAlbumImages(folder);
  });
  registerHandler('ambient:choose-folder', async (_event, currentFolder = '') => {
    const defaultPath = await existingDirectory(currentFolder || builtinSoundsDir);
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择白噪音音频文件夹',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const folder = authorizeAmbientFolder(result.filePaths[0]);
    return listAmbientAudio(folder, false);
  });
  registerHandler('ambient:list-tracks', async (_event, folder = '') => {
    if (!folder) return listAmbientAudio(builtinSoundsDir, true);
    if (!isAuthorizedAmbientFolder(folder)) return { path: '', tracks: [], unauthorized: true };
    return listAmbientAudio(folder, false);
  });
  registerHandler('bing-wallpaper:list', async (_event, options = {}) => {
    const result = await bingWallpaper.list({ market: options?.market, force: Boolean(options?.force) });
    const decorate = (item, market) => ({
      date: item.date,
      title: item.title,
      copyright: item.copyright,
      market,
      ...(item.savedPath ? { savedPath: item.savedPath } : {}),
      fullUrl: `${origin}/bing-wallpaper-file?date=${encodeURIComponent(item.date)}&market=${encodeURIComponent(market)}&kind=full`,
      thumbUrl: `${origin}/bing-wallpaper-file?date=${encodeURIComponent(item.date)}&market=${encodeURIComponent(market)}&kind=thumb`,
    });
    const items = result.items.map((item) => decorate(item, result.market));
    const favorites = Array.isArray(result.favorites)
      ? result.favorites.map((item) => decorate(item, item.market || result.market))
      : [];
    return { ...result, items, favorites };
  });
  const currentBingSaveDir = () => library.getSetting('bing-wallpaper-save-dir', '')
    || join(app.getPath('pictures'), 'CoReader Bing Wallpapers');
  const decorateBingItem = (item, market) => ({
    date: item.date,
    title: item.title,
    copyright: item.copyright,
    market,
    ...(item.savedPath ? { savedPath: item.savedPath } : {}),
    fullUrl: `${origin}/bing-wallpaper-file?date=${encodeURIComponent(item.date)}&market=${encodeURIComponent(market)}&kind=full`,
    thumbUrl: `${origin}/bing-wallpaper-file?date=${encodeURIComponent(item.date)}&market=${encodeURIComponent(market)}&kind=thumb`,
  });
  registerHandler('bing-wallpaper:get-save-dir', () => ({
    path: currentBingSaveDir(),
    isDefault: !library.getSetting('bing-wallpaper-save-dir', ''),
  }));
  registerHandler('bing-wallpaper:choose-save-dir', async () => {
    const current = currentBingSaveDir();
    const defaultPath = await existingDirectory(current) || app.getPath('pictures');
    const result = await dialog.showOpenDialog(mainWindow, {
      title: '选择壁纸保存目录',
      ...(defaultPath ? { defaultPath } : {}),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const folder = result.filePaths[0];
    library.setSetting('bing-wallpaper-save-dir', folder);
    return { path: folder, isDefault: false };
  });
  registerHandler('bing-wallpaper:open-save-dir', async () => {
    const dir = currentBingSaveDir();
    await mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
    return true;
  });
  registerHandler('bing-wallpaper:save-favorite', async (_event, input = {}) => {
    const res = await bingWallpaper.saveFavorite({
      market: input?.market,
      date: input?.date,
      saveDir: currentBingSaveDir(),
    });
    return {
      savedPath: res.savedPath,
      favorite: decorateBingItem(res.favorite, res.favorite.market),
      favorites: res.favorites.map((item) => decorateBingItem(item, item.market)),
    };
  });
  registerHandler('bing-wallpaper:remove-favorite', async (_event, input = {}) => {
    const res = await bingWallpaper.removeFavorite({
      market: input?.market,
      date: input?.date,
    });
    return {
      favorites: res.favorites.map((item) => decorateBingItem(item, item.market)),
    };
  });
  registerHandler('window:fullscreen-state', () => mainWindow.isFullScreen());
  registerHandler('window:fullscreen', (_event, active) => {
    const next = typeof active === 'boolean' ? active : !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'CoReader', icon: appIcon, width: 1360, height: 880, minWidth: 760, minHeight: 550,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b2028' : '#f4f6f9',
    ...(isMac ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 14 } } : { autoHideMenuBar: true }),
    show: process.env.ENGLISH_LIT_READER_HIDDEN !== '1',
    webPreferences: {
      preload, nodeIntegration: false, contextIsolation: true, sandbox: true,
      additionalArguments: pdfiumDev ? ['--coreader-dev-pdfium'] : [],
    },
  });
  const window = mainWindow;
  window.on('enter-full-screen', () => window.webContents.send('window:fullscreen-changed', true));
  window.on('leave-full-screen', () => window.webContents.send('window:fullscreen-changed', false));
  if (!isMac) window.removeMenu();
  if (!app.isPackaged) {
    const { webContents } = mainWindow;
    webContents.on('before-input-event', (event, input) => {
      const reloadModifier = isMac ? input.meta && !input.control : input.control && !input.meta;
      if (input.type !== 'keyDown' || input.isComposing || !reloadModifier ||
          input.alt || input.shift || input.key.toLowerCase() !== 'r') return;
      event.preventDefault();
      if (!input.isAutoRepeat) webContents.reloadIgnoringCache();
    });
  }
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) closePdfium();
  });
  mainWindow.on('closed', () => { closePdfium(); mainWindow = undefined; });
  return mainWindow.loadURL(origin + '/');
}

function installMacMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: '文件', submenu: [
      { id: 'open-pdf', label: '打开 PDF…', accelerator: 'Command+O', click: () => mainWindow?.webContents.send('window:open-paper') },
      { type: 'separator' },
      { role: 'close' },
    ] },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]));
}

function startupFailure(error) {
  const message = '初始化阅读器失败。' + (error?.message || '');
  if (startupStatus) reportStartup('ERROR ' + message);
  else dialog.showErrorBox('CoReader 启动失败', message);
  app.exit(1);
}

async function ensureSamplePaper() {
  if (library.getSetting('sample-paper-seeded-v1', false)) return;
  try {
    const seeded = await library.seedSamplePaper(samplePaperPath, {
      title: 'Attention Is All You Need',
      authors: 'Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit, Llion Jones, Aidan N. Gomez, Łukasz Kaiser, Illia Polosukhin',
      year: '2017',
      venue: 'NeurIPS',
      arxiv: '1706.03762',
      tags: ['示例论文', 'transformer'],
      status: 'unread',
    });
    if (seeded) library.setSetting('sample-paper-seeded-v1', true);
  } catch (error) {
    console.error('Could not seed sample paper:', error?.message || error);
  }
}

if (ownsApp) {
  app.on('gpu-info-update', () => {
    const web = mainWindow?.webContents;
    if (web && !web.isDestroyed()) web.send('app:software-rendering', softwareRendering());
  });
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(async () => {
    library = openLibrary(app.getPath('userData'));
    await ensureSamplePaper();
    modelCenter = createModelCenterService({
      library,
      dataDir: app.getPath('userData'),
      signal: appLifetime.signal,
      offlineTranslators,
      protect,
      unprotect: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
      openBrowser: (url) => shell.openExternal(url),
      fetcher: fetchThroughSystem,
    });
    bingWallpaper = createBingWallpaper({
      cacheDir: join(app.getPath('userData'), 'bing-wallpaper'),
      fetcher: fetchThroughSystem,
    });
    serveApp();
    attachActions();
    if (isMac) installMacMenu();
    return createWindow();
  }).catch(startupFailure);
  app.on('activate', () => {
    if (isMac && library && !mainWindow) createWindow().catch(startupFailure);
  });
  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });
  app.on('before-quit', () => {
    closePdfium();
    appLifetime.abort();
    modelCenter?.dispose();
    for (const controller of jobs.values()) controller.abort();
  });
}
