const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function encodeBlob(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.readAsDataURL(blob);
  });
}

export function createCardServices(api) {
  const listeners = new Set();
  let config;
  let configuration;
  let layoutFailed = false;
  const call = api.cardCall;

  function configured() {
    configuration ??= call('config').then((value) => { config = value; return value; }).catch((error) => {
      configuration = undefined;
      throw error;
    });
    return configuration;
  }

  async function request(route, input, signal, progress) {
    signal?.throwIfAborted();
    const id = input.request || crypto.randomUUID();
    await call('start', { route, input, request: id });
    const cancel = () => { void call('cancel', { id }).catch(() => {}); };
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    let last;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const state = await call('poll', { id });
        signal?.throwIfAborted();
        const update = JSON.stringify(state.progress);
        if (state.progress && last !== update) {
          last = update;
          progress?.(state.progress);
          if (route === 'agent') for (const listener of listeners) listener({ request: id, ...state.progress });
        }
        if (state.error) throw new Error(state.error);
        if (state.done) return state.result;
        await sleep(140);
      }
    } catch (error) {
      cancel();
      throw error;
    } finally { signal?.removeEventListener('abort', cancel); }
  }

  return {
    configured,
    async configure(data) {
      config = await call('configure', data);
      configuration = Promise.resolve(config);
      return config;
    },
    request,
    history: (paper) => call('history', { paper }),
    recent: () => call('recent'),
    wallpapers: () => call('wallpaper-list'),
    wallpaper: (date) => call('wallpaper-image', { date }),
    album: {
      list: () => call('album-list'),
      image: ({ batch, item }) => call('album-image', { batch, item }),
      async replace(files) {
        const batch = await call('album-begin');
        try {
          for (const { file, mime } of files) await call('album-add', { batch, name: file.name, mime, bytes: await encodeBlob(file) });
          return await call('album-finish', { batch });
        } catch (error) { await call('album-discard', { batch }).catch(() => {}); throw error; }
      },
    },
    legacyLayout: () => call('legacy-layout'),
    sounds: () => call('sounds'),
    sound: (name) => call('sound', { name }),
    agent: {
      agentHistory: async (paper) => (await call('history', { paper })).agent,
      readerRequest: (path, input) => request(path.slice(1), input),
      cancelJob: (id) => call('cancel', { id }),
      onAgentProgress(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    },
    parallel: {
      ...api.parallel,
      cachedOnly: false,
      keepUnmatched: true,
      edit: (paper, action, entry) => action === 'merge' ? call('merge-translation', { paper, entry }) : api.parallel.edit(paper, action, entry),
      mergeCached: (paper, entry) => api.parallel.edit(paper, 'merge', entry),
      save: (paper, page, entry) => call('save-translation', { paper, page, entry }),
      request: (path, body, _timeout, signal) => request(path.slice(1), { ...body, parallel: true }, signal),
      async layout(pixels) {
        if (layoutFailed) return [];
        try {
          const encoded = await encodeBlob(new Blob([pixels]));
          return await call('layout', { pixels: encoded });
        } catch {
          layoutFailed = true;
          return [];
        }
      },
    },
  };
}
