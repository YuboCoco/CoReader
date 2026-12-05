import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { albumMimeType, listAlbumImages, resolveAlbumImageFile } from '../../src/album.mjs';
import { ambientMimeType, listAmbientAudio, resolveAmbientAudioFile } from '../../src/ambient.mjs';
import { createUpdateChecker } from '../../src/app-updates.mjs';
import { openLibrary, readerSnapshot } from '../../src/library.mjs';
import { closePdfLayoutWorker, detectPdfLayout } from '../../src/layout-model.mjs';
import { createLocalTranslator } from '../../src/local-translation.mjs';
import { complete, modelSelection } from '../../src/model.mjs';
import { defaultLocalTranslationModel, localTranslationModels } from '../../src/model-capabilities.mjs';
import { createModelCenterService } from '../../src/model-center-service.mjs';
import { parallelTranslationSource, readParallelTranslation } from '../../src/parallel-translation.mjs';
import { runReaderRequest, selectionTranslationModel } from '../../src/reader-requests.mjs';
import { runReadingAgent } from '../../src/reading-agent.mjs';
import { analyzePaper, organizeReferences } from '../../src/research.mjs';
import { project } from './prepare-profile.mjs';
import { openAlbumStore } from './album-store.mjs';
import { createBingWallpaper } from '../../src/bing-wallpaper.mjs';

const routes = new Set(['translate', 'agent', 'summary', 'references', 'figure', 'formula', 'term',
  'references/segment', 'references/fields', 'references/resolve']);
const maxBody = 32 * 1024 * 1024;
const settingsKey = 'tauri-preview-models';

function createProfileCipher(profile) {
  const keyFile = join(profile, '.coreader-key');
  let key;
  const loadKey = () => {
    if (key) return key;
    try {
      key = Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex');
      if (key.length === 32) return key;
    } catch {}
    key = randomBytes(32);
    writeFileSync(keyFile, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    try { chmodSync(keyFile, 0o600); } catch {}
    return key;
  };
  return {
    protect(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', loadKey(), iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    unprotect(encoded) {
      const raw = Buffer.from(encoded, 'base64');
      if (raw.length < 28) throw new Error('Invalid encrypted secret');
      const decipher = createDecipheriv('aes-256-gcm', loadKey(), raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

function openExternalBrowser(address) {
  if (typeof address !== 'string' || !/^https?:\/\//i.test(address)) throw new Error('无效的授权地址。');
  const link = new URL(address);
  if (link.username || link.password) throw new Error('无效的授权地址。');
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', link.href], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  } else {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(cmd, [link.href], { detached: true, stdio: 'ignore' }).unref();
  }
}

export async function startCardService(profile) {
  const library = openLibrary(profile);
  let album;
  try { album = openAlbumStore(profile); }
  catch (error) { library.close(); throw error; }
  const token = randomBytes(24).toString('hex');
  const mediaKey = randomBytes(24);
  const mediaOrigins = new Set(['http://tauri.localhost', 'https://tauri.localhost', 'tauri://localhost']);
  const lifetime = new AbortController();
  const sounds = join(project, 'assets', 'sounds');
  const defaultAlbumDir = join(project, 'assets', 'photo');
  const bing = createBingWallpaper({ cacheDir: join(profile, 'bing-wallpapers') });
  const appVersion = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).version || '0.2.4';
  const checkUpdate = createUpdateChecker(appVersion, { signal: lifetime.signal });
  const defaultBingSaveDir = join(profile, 'bing-saved');
  const currentBingSaveDir = () => library.getSetting('bing-wallpaper-save-dir', '') || defaultBingSaveDir;
  const offline = new Map(Object.keys(localTranslationModels).map((id) => [id, createLocalTranslator(
    join(project, 'release/runtime/haidass'), lifetime.signal, id,
    process.platform === 'darwin' ? 'engine-darwin-' + process.arch : 'engine',
  )]));
  const { protect, unprotect } = createProfileCipher(profile);
  const modelCenter = createModelCenterService({
    library,
    dataDir: profile,
    signal: lifetime.signal,
    offlineTranslators: offline,
    protect,
    unprotect,
    openBrowser: openExternalBrowser,
  });
  let settings = library.getSetting(settingsKey, { online: null, selection: defaultLocalTranslationModel, parallel: '' });
  let credential = process.env.COREADER_TAURI_API_KEY || '';
  const jobs = new Map();
  const status = () => ({ ...settings, offline: Object.entries(localTranslationModels).map(([id, model]) => ({ id, label: model.label })) });
  const mediaBase = () => `http://127.0.0.1:${server.address().port}`;
  const makeMediaUrl = (path, query) => `${mediaBase()}${path}?${new URLSearchParams({ ...query, access: mediaKey.toString('hex') })}`;
  const mediaFolderKey = (kind) => `tauri-media-folder-${kind}`;

  function mediaFolder(kind, folder) {
    const builtin = kind === 'album' ? defaultAlbumDir : sounds;
    if (!folder || resolve(folder) === builtin) return builtin;
    const authorized = library.getSetting(mediaFolderKey(kind), '');
    if (!authorized || resolve(folder) !== authorized) throw new Error('请通过文件夹选择器授权此目录。');
    return authorized;
  }

  async function containedMediaFile(folder, file) {
    if (!file) return null;
    const [root, target] = await Promise.all([realpath(folder), realpath(file)]);
    if (relative(folder, root)) return null;
    const inside = relative(root, target);
    return inside && inside !== '..' && !inside.startsWith('..' + sep) && !isAbsolute(inside) ? target : null;
  }

  function configure(data) {
    const choices = new Set([...offline.keys(), 'online']);
    if (!choices.has(data.selection) || (data.parallel && !choices.has(data.parallel))) throw new Error('请选择有效的翻译模型。');
    const online = data.online?.model || data.online?.endpoint ? modelSelection({ ...data.online, provider: 'compatible' }) : null;
    if ((data.parallel === 'online' || data.selection === 'online') && !online) throw new Error('请先填写在线模型和接口地址。');
    const next = { online, selection: data.selection, parallel: data.parallel || '' };
    library.setSetting(settingsKey, next);
    if (typeof data.key === 'string' && data.key.trim() && online) credential = data.key.trim().slice(0, 4096);
    else if (online?.endpoint !== settings.online?.endpoint || !online) credential = '';
    settings = next;
    return status();
  }

  function translationRoute(input) {
    return input.parallel ? modelCenter.parallelTranslationPreference() || modelCenter.translationPreference()
      : modelCenter.translationPreference();
  }

  async function resolveRunner(route, input, signal, config, key, override, preference) {
    const centerCurrent = modelCenter.currentConfig();
    const requested = override || (preference?.mode === 'separate'
      ? { ...preference, reasoningEffort: preference.effort } : input);
    const explicit = Boolean(override || preference?.mode === 'separate' || requested.provider);
    const useCenter = explicit || Boolean(centerCurrent.model && modelCenter.hasConnection(centerCurrent.provider));
    if (!useCenter && config.online) {
      const online = route === 'agent' && input.reasoningEffort
        ? modelSelection({ ...config.online, effort: input.reasoningEffort }) : config.online;
      let actual = '';
      const modelCall = (system, user, options = {}) => complete(online, key,
        [{ role: 'system', content: system }, { role: 'user', content: user }], {
          ...options, signal: options.signal || signal, onModel: (value) => { actual = value; },
        });
      const metadata = () => ({ provider: 'compatible', model: actual || online.model, modelId: online.model,
        modelName: actual || online.model, effort: online.effort, finishedAt: new Date().toISOString() });
      const modelInfo = { context: { contextWindow: online.contextWindow }, defaultMaxTokens: 8192 };
      return { modelCall, metadata, modelInfo };
    }
    if (!useCenter) throw new Error('请先在模型设置中配置在线模型。');
    const provider = requested.provider || centerCurrent.provider;
    const stored = modelCenter.providerConfig(provider);
    const chosenModel = requested.model === 'online' ? stored.model : requested.model || stored.model;
    const sameModel = chosenModel === stored.model;
    const selected = await modelCenter.configuredSelection({
      provider: stored.provider,
      model: chosenModel,
      contextWindow: requested.contextWindow || (sameModel ? stored.contextWindow : undefined),
      ...(sameModel ? { images: stored.images } : {}),
      effort: requested.reasoningEffort ?? (sameModel ? stored.effort : 'default'),
    }, route !== 'translate');
    const resolvedKey = await modelCenter.getCredential(selected, modelCenter.savedKey(stored));
    let actual = '';
    const modelCall = (system, user, options = {}) => modelCenter.completeModel(selected, resolvedKey,
      [{ role: 'system', content: system }, { role: 'user', content: user }], {
        ...options, signal: options.signal || signal, onModel: (value) => { actual = value; },
      });
    const metadata = () => ({
      provider: selected.provider,
      model: selected.model,
      modelId: selected.model,
      modelName: actual || selected.label || selected.model,
      actualModel: actual,
      effort: selected.effort,
      reasoningEffort: selected.effort === 'default' ? '' : selected.effort,
      generatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    });
    const modelInfo = {
      context: { contextWindow: selected.contextWindow },
      defaultMaxTokens: ['deepseek', 'openai', 'chatgpt'].includes(selected.provider) ? 24576 : 8192,
    };
    return { modelCall, metadata, modelInfo };
  }

  async function run(route, input, signal, job, config, key) {
    const override = route === 'translate' ? selectionTranslationModel('/translate', input) : null;
    const centerPref = route === 'translate' && !override ? translationRoute(input) : null;
    const translation = override ? (override.provider === 'local' ? override.model : 'online')
      : centerPref?.mode === 'local' ? centerPref.model : 'online';
    if (route === 'translate' && translation !== 'online') {
      if (!offline.has(translation)) throw new Error('请选择可用的离线翻译模型。');
      const isMerge = input.parallelParts !== undefined;
      const source = isMerge ? parallelTranslationSource(input.parallelParts) : input.text;
      if (typeof source !== 'string' || !source.trim() || source.length > 16000) throw new Error('翻译文本为空或超出长度限制。');
      const text = await offline.get(translation)(source, signal, isMerge);
      const model = localTranslationModels[translation].label;
      return isMerge ? { ok: true, parts: readParallelTranslation(text), model } : { ok: true, text, model };
    }
    const { modelCall, metadata, modelInfo } = await resolveRunner(route, input, signal, config, key, override, centerPref);
    let openAlexKey = '';
    if (route === 'references' || route === 'references/resolve') {
      try {
        const stored = library.getSetting('openalex', '');
        if (stored) openAlexKey = unprotect(stored);
      } catch {}
    }
    const progress = (phase, text) => { if (!signal.aborted) job.progress = { phase, text }; };
    if (route === 'agent') {
      const turn = await runReadingAgent(input, { modelCall, signal, contextWindow: modelInfo.context.contextWindow,
        documentName: library.find(input.paper).name, history: library.agentHistory(input.paper), progress });
      signal.throwIfAborted();
      return { ok: true, turn: library.appendAgentTurn(input.paper, { ...turn, id: job.id, metadata: metadata() }) };
    }
    if (route === 'summary' || route === 'references') {
      if (typeof input.text !== 'string' || input.text.length > 12000000) throw new Error('论文文字超出可处理的范围。');
      const previous = library.research(input.paper)[route];
      const result = route === 'summary'
        ? await analyzePaper(modelCall, modelInfo, { ...input, summaryDraft: input.retry ? previous?.summaryDraft : undefined }, signal, progress)
        : await organizeReferences(modelCall, input, previous, signal, () => {}, progress, { openAlexKey });
      signal.throwIfAborted();
      const record = { ...result, metadata: metadata() };
      library.saveResearch(input.paper, route, '', record);
      return { ok: true, ...record };
    }
    const result = await runReaderRequest('/' + route, input, signal, { modelCall, metadata, modelInfo, openAlexKey });
    signal.throwIfAborted();
    if (!result.ok) return result;
    if (route === 'term') {
      library.beginTerm(input.paper, result.term, job.id, String(input.surrounding || '').slice(0, 3600));
      library.finishTerm(input.paper, result.term, job.id, result.text);
    }
    if (route === 'figure' || route === 'formula') {
      const record = { id: job.id, page: input.page, kind: route, text: result.text,
        title: String(input.formula || input.caption || '').slice(0, 300), position: input.position,
        preview: input.image || '', metadata: metadata() };
      library.saveResearch(input.paper, 'figure', job.id, record);
    }
    return { ...result, ...metadata() };
  }

  function start({ route, input, request }) {
    if (!routes.has(route) || typeof request !== 'string' || !/^[a-f0-9-]{36}$/.test(request) || !input
      || ((route !== 'translate' || input.paper != null)
        && (typeof input.paper !== 'string' || !/^[a-f0-9]{64}$/.test(input.paper) || !library.find(input.paper)))) {
      throw new Error('无效的文献任务。');
    }
    if (jobs.has(request)) return { id: request };
    if (jobs.size >= 24) throw new Error('后台任务过多，请稍后重试。');
    if ([...jobs.values()].some((job) => !job.done && job.paper === input.paper && job.route === route)) {
      throw new Error('当前文献已有同类任务在运行。');
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(850000)]);
    const job = { id: request, route, paper: input.paper, controller, done: false };
    jobs.set(request, job);
    run(route, input, signal, job, settings, credential).then((result) => { job.result = result; }, (error) => {
      job.error = signal.aborted ? '任务已取消或超时。' : error.message;
    }).finally(() => {
      job.done = true;
      setTimeout(() => jobs.delete(request), 120000).unref();
    });
    return { id: request };
  }

  async function dispatch({ action, data = {} }) {
    if (action === 'config') return status();
    if (action === 'configure') return configure(data);
    if (action === 'model-get') return modelCenter.publicConfig();
    if (action === 'model-save') return modelCenter.saveModel(data);
    if (action === 'model-save-parallel') return modelCenter.saveParallelModel(data);
    if (action === 'model-test') return modelCenter.testModel(data);
    if (action === 'model-connections') return modelCenter.allConnections();
    if (action === 'model-connection') return modelCenter.modelConnection(data.provider, data.refresh === true);
    if (action === 'model-connection-update') return modelCenter.updateConnection(data.provider, data.input);
    if (action === 'model-usage') return modelCenter.connectionUsage(data.provider, data.refresh === true);
    if (action === 'kimi-code-login') return modelCenter.kimiCodeLogin(data.action);
    if (action === 'chatgpt-status') return modelCenter.chatgpt.status();
    if (action === 'chatgpt-login') return modelCenter.chatgpt.signIn(data.account);
    if (action === 'chatgpt-select') return modelCenter.chatgpt.select(data.account);
    if (action === 'chatgpt-cancel') return modelCenter.chatgpt.cancel();
    if (action === 'chatgpt-logout') return modelCenter.chatgpt.signOut();
    if (action === 'start') return start(data);
    if (action === 'poll' || action === 'cancel') {
      const job = jobs.get(data.id);
      if (!job) throw new Error('任务已结束。');
      if (action === 'cancel') { job.controller.abort(); return true; }
      if (job.done) jobs.delete(data.id);
      return { done: job.done, progress: job.progress, result: job.result, error: job.error };
    }
    if (action === 'history') return {
      ...library.research(data.paper), terms: library.records(data.paper).terms, agent: library.agentHistory(data.paper),
    };
    if (action === 'recent') return library.recent();
    if (action === 'wallpaper-list') {
      const result = await bing.list({ market: 'zh-CN' });
      return result.items.map(({ date, title }) => ({ date, title }));
    }
    if (action === 'wallpaper-image') {
      const { filePath } = await bing.getImageFile({ date: data.date, market: 'zh-CN' });
      return (await readFile(filePath)).toString('base64');
    }
    if (action === 'album-list') return album.list();
    if (action === 'album-image') return album.image(data);
    if (action === 'album-begin') return album.begin();
    if (action === 'album-add') return album.add(data);
    if (action === 'album-finish') return album.finish(data.batch);
    if (action === 'album-discard') return album.discard(data.batch);
    if (action === 'save-translation') return library.saveParallelBlock(data.paper, data.page, data.entry);
    if (action === 'merge-translation') return library.editParallel(data.paper, 'merge', data.entry);
    if (action === 'layout') {
      const bytes = Uint8Array.from(Buffer.from(data.pixels, 'base64'));
      return detectPdfLayout(bytes.buffer, false);
    }
    if (action === 'sounds') return listAmbientAudio(sounds, true);
    if (action === 'sound') {
      const path = resolveAmbientAudioFile(sounds, data.name);
      if (!path) throw new Error('找不到白噪音文件。');
      return { mime: ambientMimeType(path), bytes: (await readFile(path)).toString('base64') };
    }
    if (action === 'legacy-layout') {
      try { return JSON.parse(await readFile(join(profile, 'card-layout.json'), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw new Error('隔离库的旧卡片布局无法读取。'); }
    }
    if (action === 'library-list') return library.paperLibrary();
    if (action === 'library-import-files') {
      const errors = [];
      const papers = [];
      for (const path of Array.isArray(data.paths) ? data.paths : []) {
        try { papers.push((await library.importFile(path, data.category ?? null)).id); }
        catch (error) { errors.push(basename(String(path)) + '：' + error.message); }
      }
      return { count: papers.length, papers, errors };
    }
    if (action === 'library-import-folder') {
      const errors = [];
      const papers = new Set();
      let found = 0;
      const pending = data.folder ? [String(data.folder)] : [];
      while (pending.length) {
        const folder = pending.pop();
        let entries;
        try { entries = await readdir(folder, { withFileTypes: true }); }
        catch (error) { errors.push(basename(folder) + '：' + error.message); continue; }
        for (const entry of entries) {
          if (entry.isDirectory()) pending.push(join(folder, entry.name));
          else if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
            found++;
            const path = join(folder, entry.name);
            try { papers.add((await library.importFile(path, data.category ?? null)).id); }
            catch (error) { errors.push(basename(path) + '：' + error.message); }
          }
        }
      }
      return { count: papers.size, empty: !found && !errors.length, papers: [...papers], errors };
    }
    if (action === 'library-category-save') return library.savePaperCategory(data);
    if (action === 'library-category-remove') return library.removePaperCategory(data.id);
    if (action === 'library-classify') return library.classifyPapers(data.ids, data.target);
    if (action === 'library-category-exclude') return library.removePapersFromCategory(data.ids, data.category);
    if (action === 'library-tag-create') return library.createPaperTag(data.name);
    if (action === 'library-details') return library.updatePaperDetails(data.id, data.details);
    if (action === 'library-abstract-translation') return library.savePaperAbstractTranslation(data.id, data.source, data.translated);
    if (action === 'library-index') return library.indexPaper(data.id, data.count, data.details);
    if (action === 'library-page-count') return library.savePaperPageCount(data.id, data.count);
    if (action === 'library-read-pages') return library.markPagesRead(data.id, data.pages);
    if (action === 'app-update-check') return checkUpdate(Boolean(data.manual));
    if (action === 'open-link') { openExternalBrowser(data.address); return true; }
    if (action === 'bing-wallpaper-list') {
      const result = await bing.list({ market: data.market, force: Boolean(data.force) });
      const decorate = (item, market) => ({
        date: item.date, title: item.title, copyright: item.copyright, market,
        ...(item.savedPath ? { savedPath: item.savedPath } : {}),
        fullUrl: makeMediaUrl('/bing-wallpaper-file', { date: item.date, market, kind: 'full' }),
        thumbUrl: makeMediaUrl('/bing-wallpaper-file', { date: item.date, market, kind: 'thumb' }),
      });
      const items = result.items.map((item) => decorate(item, result.market));
      const favorites = Array.isArray(result.favorites)
        ? result.favorites.map((item) => decorate(item, item.market || result.market))
        : [];
      return { ...result, items, favorites };
    }
    if (action === 'bing-wallpaper-get-save-dir') {
      return { path: currentBingSaveDir(), isDefault: !library.getSetting('bing-wallpaper-save-dir', '') };
    }
    if (action === 'bing-wallpaper-set-save-dir') {
      if (!data.folder) return null;
      library.setSetting('bing-wallpaper-save-dir', String(data.folder));
      return { path: String(data.folder), isDefault: false };
    }
    if (action === 'bing-wallpaper-open-save-dir') {
      const dir = currentBingSaveDir();
      await mkdir(dir, { recursive: true });
      if (process.platform === 'win32') spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref();
      else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [dir], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    if (action === 'bing-wallpaper-save-favorite') {
      return bing.saveFavorite({ market: data.market, date: data.date, saveDir: currentBingSaveDir() });
    }
    if (action === 'bing-wallpaper-remove-favorite') {
      return bing.removeFavorite({ market: data.market, date: data.date });
    }
    if (action === 'runtime-info') {
      return { version: appVersion, platform: process.platform, mediaOrigin: mediaBase(), mediaAccess: mediaKey.toString('hex') };
    }
    if (action === 'library-records') return library.records(data.id);
    if (action === 'reader-data-get') return readerSnapshot(library, data.id);
    if (action === 'reader-data-save') return library.saveReaderData(data.id, data.kind, data.data);
    if (action === 'term-delete') return library.deleteTerm(data.id, data.key);
    if (action === 'research-get') return library.research(data.id);
    if (action === 'research-delete-figure') {
      library.removeFigure(data.paper, data.figure);
      return library.research(data.paper).figures;
    }
    if (action === 'media-folder-authorize') {
      if (!['album', 'ambient'].includes(data.kind) || typeof data.folder !== 'string') throw new Error('无效的媒体目录。');
      const folder = await realpath(data.folder);
      if (!(await stat(folder)).isDirectory()) throw new Error('请选择媒体文件夹。');
      library.setSetting(mediaFolderKey(data.kind), folder);
      return data.kind === 'album' ? listAlbumImages(folder) : listAmbientAudio(folder);
    }
    if (action === 'album-folder-list') return listAlbumImages(mediaFolder('album', data.folder));
    if (action === 'ambient-tracks-list') return listAmbientAudio(mediaFolder('ambient', data.folder), !data.folder);
    throw new Error('未知的卡片服务操作。');
  }

  async function serveMedia(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (!/^\/(?:documents\/|album-file$|ambient-file$|bing-wallpaper-file$)/.test(url.pathname)) return false;
    const origin = req.headers.origin;
    const access = url.searchParams.get('access');
    if ((origin && !mediaOrigins.has(origin)) || !/^[a-f0-9]{48}$/.test(access || '')
      || !timingSafeEqual(Buffer.from(access, 'hex'), mediaKey)) {
      res.writeHead(403, { 'Cache-Control': 'no-store' }).end();
      return true;
    }
    const cors = {
      ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      Vary: 'Origin',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return true; }
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;
    const docMatch = /^\/documents\/([a-f0-9]{64})$/.exec(url.pathname);
    if (docMatch) {
      const id = docMatch[1];
      if (!library.find(id)) { res.writeHead(404, cors).end(); return true; }
      const filePath = library.pathFor(id);
      const { size } = await stat(filePath);
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
        const start = m?.[1] ? Number(m[1]) : Math.max(0, size - Number(m?.[2]));
        const end = m?.[1] && m?.[2] ? Math.min(size - 1, Number(m[2])) : size - 1;
        if (!m || (!m[1] && !m[2]) || start > end || start >= size) {
          res.writeHead(416, { ...cors, 'Content-Range': `bytes */${size}` }).end();
          return true;
        }
        res.writeHead(206, {
          ...cors, 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1,
        });
        if (req.method === 'HEAD') res.end();
        else createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
      } else {
        res.writeHead(200, { ...cors, 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes', 'Content-Length': size });
        if (req.method === 'HEAD') res.end();
        else createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
      }
      return true;
    }
    if (url.pathname === '/album-file') {
      const folder = mediaFolder('album', url.searchParams.get('folder'));
      const name = url.searchParams.get('name') || '';
      const filePath = await containedMediaFile(folder, resolveAlbumImageFile(folder, name));
      if (!filePath) { res.writeHead(404, cors).end(); return true; }
      const data = await readFile(filePath);
      res.writeHead(200, { ...cors, 'Content-Type': albumMimeType(filePath), 'Content-Length': data.length }).end(data);
      return true;
    }
    if (url.pathname === '/ambient-file') {
      const source = url.searchParams.get('source');
      const folder = source === 'custom' ? mediaFolder('ambient', url.searchParams.get('folder')) : sounds;
      const name = url.searchParams.get('name') || '';
      const filePath = await containedMediaFile(folder, resolveAmbientAudioFile(folder, name));
      if (!filePath) { res.writeHead(404, cors).end(); return true; }
      const data = await readFile(filePath);
      res.writeHead(200, { ...cors, 'Content-Type': ambientMimeType(filePath), 'Content-Length': data.length }).end(data);
      return true;
    }
    if (url.pathname === '/bing-wallpaper-file') {
      const date = url.searchParams.get('date') || '';
      const market = url.searchParams.get('market') || 'zh-CN';
      const kind = url.searchParams.get('kind') === 'thumb' ? 'thumb' : 'full';
      const { filePath } = await bing.getImageFile({ date, market, kind });
      const data = await readFile(filePath);
      res.writeHead(200, { ...cors, 'Content-Type': 'image/jpeg', 'Content-Length': data.length }).end(data);
      return true;
    }
    return false;
  }

  const server = createServer(async (req, res) => {
    try {
      if (await serveMedia(req, res)) return;
    } catch {
      if (!res.headersSent) res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      else res.destroy();
      return;
    }
    if (req.url !== '/card' || req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(403).end();
      return;
    }
    let reply;
    try {
      const size = Number(req.headers['content-length']);
      if (!(size > 0 && size <= maxBody)) throw new Error('卡片请求超出大小限制。');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      reply = { value: await dispatch(JSON.parse(Buffer.concat(chunks))) };
    } catch (error) { reply = { error: error.message }; }
    const body = Buffer.from(JSON.stringify(reply));
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': body.length, Connection: 'close' }).end(body);
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  } catch (error) { album.close(); library.close(); throw error; }
  return {
    env: { COREADER_CARD_PORT: String(server.address().port), COREADER_CARD_TOKEN: token },
    allowTestOrigin(origin) { mediaOrigins.add(origin); },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort(); modelCenter.dispose(); closePdfLayoutWorker(); server.close(); server.closeAllConnections(); album.close(); library.close();
    },
  };
}
