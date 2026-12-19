// Only public desktop responses live here. Never persist credentials or form drafts.
const clients = new WeakMap();

export function settingsResource(load) {
  let current;
  let pending;
  const listeners = new Set();
  function notify() {
    for (const listener of [...listeners]) {
      try { listener(); } catch {}
    }
  }
  function write(value) {
    pending = undefined;
    current = value;
    notify();
    return current;
  }
  function read() {
    if (pending) return pending;
    const request = Promise.resolve().then(load).then((value) => {
      if (request !== pending) return current;
      return write(value);
    }, (error) => {
      if (request !== pending) return current;
      pending = undefined;
      throw error;
    });
    pending = request;
    return request;
  }
  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  return { peek: () => current, read, write, subscribe };
}

export function settingsData(api) {
  if (!clients.has(api)) {
    clients.set(api, {
      config: settingsResource(() => api.getModel()),
      connections: settingsResource(() => api.modelConnections()),
      account: settingsResource(() => api.chatgptStatus()),
    });
  }
  return clients.get(api);
}
