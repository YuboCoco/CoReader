export function createNoteImageCache(maxBytes = 32 * 1024 * 1024, maxEntries = 24) {
  const images = new Map();
  const pending = new Map();
  let bytes = 0;
  function get(key) {
    const source = images.get(key);
    if (source) {
      images.delete(key);
      images.set(key, source);
    }
    return source;
  }
  function put(key, source) {
    bytes -= (images.get(key)?.length ?? 0) * 2;
    images.delete(key);
    if (!source || source.length * 2 > maxBytes) return;
    images.set(key, source);
    bytes += source.length * 2;
    while (bytes > maxBytes || images.size > maxEntries) {
      const oldest = images.keys().next().value;
      bytes -= images.get(oldest).length * 2;
      images.delete(oldest);
    }
  }
  function load(key, fetch) {
    const source = get(key);
    if (source) return Promise.resolve(source);
    if (!pending.has(key)) {
      pending.set(key, Promise.resolve().then(fetch).then((value) => {
        const latest = get(key);
        if (latest) return latest;
        put(key, value);
        return value;
      }).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  }
  return { get, put, load };
}

export const noteImages = createNoteImageCache();
