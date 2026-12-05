const { contextBridge, ipcRenderer, webUtils } = require('electron');

async function call(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('reader', {
  platform: process.platform,
  ...(process.argv.includes('--coreader-dev-pdfium') ? {
    pdfium: {
      open: (paperId) => call('pdfium:open', paperId),
      render: (token, requestId, bounds) => call('pdfium:render', token, requestId, bounds),
      cancel: (token, requestId) => call('pdfium:cancel', token, requestId),
      close: (token) => call('pdfium:close', token),
    },
  } : {}),
  onOpenPaper: (callback) => subscribe('window:open-paper', callback),
  onWindowFullscreen: (callback) => subscribe('window:fullscreen-changed', callback),
  choosePaper: () => call('paper:choose'),
  dropPaper: (file) => call('paper:drop', webUtils.getPathForFile(file)),
  recent: () => call('paper:recent'),
  paperLibrary: () => call('paper:library'),
  chooseLibraryFolder: (category) => call('paper:library-folder', category),
  dropLibraryPapers: (files, category) => call('paper:library-drop', files.map((file) => webUtils.getPathForFile(file)), category),
  savePaperCategory: (input) => call('paper:category-save', input),
  removePaperCategory: (id) => call('paper:category-remove', id),
  classifyPapers: (ids, target) => call('paper:classify', ids, target),
  removePapersFromCategory: (ids, category) => call('paper:category-exclude', ids, category),
  createPaperTag: (name) => call('paper:tag-create', name),
  updatePaperDetails: (id, details) => call('paper:details', id, details),
  savePaperAbstractTranslation: (id, source, translated) => call('paper:abstract-translation', id, source, translated),
  reopen: (id) => call('paper:reopen', id),
  position: (id, page, zoom, pageCount) => call('paper:position', id, page, zoom, pageCount),
  readPages: (id, pages) => call('paper:readPages', id, pages),
  savePaperPageCount: (id, count) => call('paper:page-count', id, count),
  indexPaper: (id, count, details) => call('paper:index', id, count, details),
  records: (id) => call('paper:records', id),
  readerData: (id) => call('reader:data', id),
  saveReaderData: (id, kind, data) => call('reader:save', id, kind, data),
  readerRequest: (path, body) => call('reader:request', path, body),
  parallelLayout: (pixels) => call('parallel:layout', pixels),
  parallelPage: (paper, page) => call('parallel:page', paper, page),
  saveParallelBlock: (paper, page, entry) => call('parallel:save', paper, page, entry),
  parallelEdits: (paper) => call('parallel:edits', paper),
  editParallel: (paper, action, entry) => call('parallel:edit', paper, action, entry),
  agentHistory: (paper) => call('agent:history', paper),
  onAgentProgress: (callback) => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('agent:progress', listener);
    return () => ipcRenderer.removeListener('agent:progress', listener);
  },
  listNotes: (paper) => call('note:list', paper),
  getNote: (id) => call('note:get', id),
  createNote: (paper) => call('note:create', paper),
  saveNote: (id, input) => call('note:save', id, input),
  exportNote: (title, markdown, note) => call('note:export', title, markdown, note),
  addNoteImage: (note, encoded) => call('note:image-add', note, encoded),
  noteImageData: (note, id) => call('note:image-data', note, id),
  setNoteGlobal: (id, enabled) => call('note:global', id, enabled),
  deleteNote: (id) => call('note:delete', id),
  addMark: (id, mark) => call('mark:add', id, mark),
  editMark: (id, key, body) => call('mark:edit', id, key, body),
  deleteMark: (id, key) => call('mark:delete', id, key),
  deleteTerm: (id, key) => call('term:delete', id, key),
  getModel: () => call('model:get'),
  saveParallelModel: (draft) => call('model:save-parallel', draft),
  modelConnections: () => call('model:connections'),
  getModelConnection: (provider, refresh = false) => call('model:connection', provider, refresh),
  updateModelConnection: (provider, draft) => call('model:connection-update', provider, draft),
  modelUsage: (provider, refresh = false) => call('model:usage', provider, refresh),
  saveModel: (draft) => call('model:save', draft),
  testModel: (draft) => call('model:test', draft),
  startJob: (job) => call('job:start', job),
  cancelJob: (id) => call('job:cancel', id),
  appVersion: () => call('app:version'),
  softwareRendering: () => call('app:software-rendering'),
  onSoftwareRendering: (callback) => subscribe('app:software-rendering', callback),
  checkForUpdate: (force = false) => call('app:check-update', Boolean(force)),
  installUpdate: (update) => call('app:install-update', update),
  cancelUpdateDownload: () => call('app:cancel-update'),
  onUpdateProgress: (callback) => subscribe('app:update-progress', callback),
  windowReady: () => call('window:ready'),
  chooseAlbumFolder: (currentFolder = '') => call('album:choose-folder', currentFolder),
  listAlbumFolder: (folder = '') => call('album:list-folder', folder),
  chooseAmbientFolder: (currentFolder = '') => call('ambient:choose-folder', currentFolder),
  listAmbientTracks: (folder = '') => call('ambient:list-tracks', folder),
  bingWallpaperList: (options = {}) => call('bing-wallpaper:list', options),
  bingWallpaperGetSaveDir: () => call('bing-wallpaper:get-save-dir'),
  bingWallpaperChooseSaveDir: () => call('bing-wallpaper:choose-save-dir'),
  bingWallpaperOpenSaveDir: () => call('bing-wallpaper:open-save-dir'),
  bingWallpaperSaveFavorite: (input) => call('bing-wallpaper:save-favorite', input),
  bingWallpaperRemoveFavorite: (input) => call('bing-wallpaper:remove-favorite', input),
  kimiCodeLogin: (action) => call('kimi-code:login', action),
  chatgptStatus: () => call('chatgpt:status'),
  chatgptLogin: (id) => call('chatgpt:login', id),
  chatgptSelect: (id) => call('chatgpt:select', id),
  chatgptCancel: () => call('chatgpt:cancel'),
  chatgptLogout: () => call('chatgpt:logout'),
  research: (id) => call('research:get', id),
  runResearch: (input) => call('research:run', input),
  removeFigure: (paper, id) => call('research:delete-figure', paper, id),
  openLink: (url) => call('link:open', url),
  onResearchProgress: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('research:progress', listener);
    return () => ipcRenderer.removeListener('research:progress', listener);
  },
  windowFullscreen: () => call('window:fullscreen-state'),
  toggleFullscreen: (active) => call('window:fullscreen', active),
  onProgress: (listener) => {
    const onMessage = (_event, delta) => listener(delta);
    ipcRenderer.on('job:progress', onMessage);
    return () => ipcRenderer.removeListener('job:progress', onMessage);
  },
});
