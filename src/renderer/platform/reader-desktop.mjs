export const paperId = /^[a-f0-9]{64}$/;

export function electronNotesDesktop(api) {
  return {
    list: (paper) => api.listNotes(paper),
    get: (id) => api.getNote(id),
    create: (paper) => api.createNote(paper),
    save: (id, input) => api.saveNote(id, input),
    setGlobal: (id, enabled) => api.setNoteGlobal(id, enabled),
    remove: (id) => api.deleteNote(id),
    exportMarkdown: (title, markdown, note) => api.exportNote(title, markdown, note),
    addImage: (note, encoded) => api.addNoteImage(note, encoded),
    imageData: (note, id) => api.noteImageData(note, id),
  };
}

export function electronReaderDesktop(api, origin) {
  return {
    library: () => api.paperLibrary(),
    recent: () => api.recent(),
    open: (id) => api.reopen(id),
    savePosition: (id, page, zoom, pageCount) => api.position(id, page, zoom, pageCount),
    pdfUrl: (id) => api.mediaUrl?.('/documents/' + id) || new URL('/documents/' + id, origin).href,
    notes: electronNotesDesktop(api),
    pdfium: api.pdfium,
  };
}

export function tauriReaderDesktop(invoke) {
  const call = (method, args) => invoke('reader_' + method, args).catch((reason) => {
    throw reason instanceof Error ? reason : new Error(String(reason));
  });
  return {
    cardCall: (action, data) => call('card_service', { input: { action, data } }),
    getModel: () => call('card_service', { input: { action: 'model-get' } }),
    saveModel: (draft) => call('card_service', { input: { action: 'model-save', data: draft } }),
    saveParallelModel: (draft) => call('card_service', { input: { action: 'model-save-parallel', data: draft } }),
    testModel: (draft) => call('card_service', { input: { action: 'model-test', data: draft } }),
    modelConnections: () => call('card_service', { input: { action: 'model-connections' } }),
    getModelConnection: (provider, refresh = false) => call('card_service', { input: { action: 'model-connection', data: { provider, refresh } } }),
    updateModelConnection: (provider, input) => call('card_service', { input: { action: 'model-connection-update', data: { provider, input } } }),
    modelUsage: (provider, refresh = false) => call('card_service', { input: { action: 'model-usage', data: { provider, refresh } } }),
    kimiCodeLogin: (action) => call('card_service', { input: { action: 'kimi-code-login', data: { action } } }),
    chatgptStatus: () => call('card_service', { input: { action: 'chatgpt-status' } }),
    chatgptLogin: (account) => call('card_service', { input: { action: 'chatgpt-login', data: { account } } }),
    chatgptSelect: (account) => call('card_service', { input: { action: 'chatgpt-select', data: { account } } }),
    chatgptCancel: () => call('card_service', { input: { action: 'chatgpt-cancel' } }),
    chatgptLogout: () => call('card_service', { input: { action: 'chatgpt-logout' } }),
    library: () => call('card_service', { input: { action: 'library-list' } }),
    chooseLibraryFolder: async (category) => {
      const folder = await invoke('reader_pick_folder');
      if (!folder) return { count: 0, papers: [], errors: [] };
      return call('card_service', { input: { action: 'library-import-folder', data: { folder, category } } });
    },
    dropLibraryPapers: (files, category) => call('card_service', {
      input: { action: 'library-import-files', data: { paths: files.map((file) => file.path).filter(Boolean), category } },
    }),
    savePaperCategory: (input) => call('card_service', { input: { action: 'library-category-save', data: input } }),
    removePaperCategory: (id) => call('card_service', { input: { action: 'library-category-remove', data: { id } } }),
    classifyPapers: (ids, target) => call('card_service', { input: { action: 'library-classify', data: { ids, target } } }),
    removePapersFromCategory: (ids, category) => call('card_service', { input: { action: 'library-category-exclude', data: { ids, category } } }),
    createPaperTag: (name) => call('card_service', { input: { action: 'library-tag-create', data: { name } } }),
    updatePaperDetails: (id, details) => call('card_service', { input: { action: 'library-details', data: { id, details } } }),
    savePaperAbstractTranslation: (id, source, translated) => call('card_service', {
      input: { action: 'library-abstract-translation', data: { id, source, translated } },
    }),
    indexPaper: (id, count, details) => call('card_service', { input: { action: 'library-index', data: { id, count, details } } }),
    savePaperPageCount: (id, count) => call('card_service', { input: { action: 'library-page-count', data: { id, count } } }),
    readPages: (id, pages) => call('card_service', { input: { action: 'library-read-pages', data: { id, pages } } }),
    checkForUpdate: (manual = false) => call('card_service', { input: { action: 'app-update-check', data: { manual } } }),
    openLink: (address) => call('card_service', { input: { action: 'open-link', data: { address } } }),
    fullscreenState: () => invoke('reader_fullscreen_state'),
    setFullscreen: (active) => invoke('reader_set_fullscreen', { active }),
    bingWallpaperList: (options = {}) => call('card_service', { input: { action: 'bing-wallpaper-list', data: options } }),
    bingWallpaperGetSaveDir: () => call('card_service', { input: { action: 'bing-wallpaper-get-save-dir' } }),
    bingWallpaperChooseSaveDir: async () => {
      const folder = await invoke('reader_pick_folder');
      if (!folder) return null;
      return call('card_service', { input: { action: 'bing-wallpaper-set-save-dir', data: { folder } } });
    },
    bingWallpaperOpenSaveDir: () => call('card_service', { input: { action: 'bing-wallpaper-open-save-dir' } }),
    bingWallpaperSaveFavorite: (input) => call('card_service', { input: { action: 'bing-wallpaper-save-favorite', data: input } }),
    bingWallpaperRemoveFavorite: (input) => call('card_service', { input: { action: 'bing-wallpaper-remove-favorite', data: input } }),
    open: (id) => invoke('reader_open', { id }),
    savePosition: (id, page, zoom, pageCount) => invoke('reader_position', { id, page, zoom, pageCount }),
    readPdfRange: (id, offset, length) => invoke('reader_pdf_range', { id, offset, length }),
    parallel: {
      cachedOnly: true,
      keepUnmatched: true,
      page: (paper, page) => call('parallel_page', { paper, page }),
      edits: (paper) => call('parallel_edits', { paper }),
      edit: (paper, action, entry) => call('parallel_edit', { paper, edit: { action, entry } }),
    },
    notes: {
      list: (paper) => call('note_list', { paper }),
      get: (id) => call('note_get', { id }),
      create: (paper) => call('note_create', { paper }),
      save: (id, input) => call('note_save', { id, input }),
      setGlobal: (id, enabled) => call('note_global', { id, enabled }),
      remove: (id) => call('note_delete', { id }),
      exportMarkdown: (title, markdown, note) => call('note_export', { title, markdown, note }),
      addImage: (note, encoded) => call('note_image_add', { note, encoded }),
      imageData: (note, id) => call('note_image_data', { note, id }),
    },
    marks: {
      list: (paper) => call('marks_list', { paper }),
      add: (paper, input) => call('marks_add', { paper, input }),
      edit: (paper, id, note) => call('marks_edit', { paper, id, note }),
      remove: (paper, id) => call('marks_remove', { paper, id }),
    },
    pdfium: {
      open: (id, workers = 1) => invoke('reader_pdfium_open', { id, workers }),
      render: async (token, requestId, bounds, slot = 0) => ({
        pixels: await invoke('reader_pdfium_render', { token, requestId, bounds, slot }),
      }),
      cancel: (token, requestId) => invoke('reader_pdfium_cancel', { token, requestId }),
      close: (token) => invoke('reader_pdfium_close', { token }),
    },
  };
}
