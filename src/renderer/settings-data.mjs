// Only public desktop responses live here. Never persist credentials or form drafts.
const clients = new WeakMap();

export function settingsResource(load) {
  let current;
  let pending;
  function write(value) {
    pending = undefined;
    current = value;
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
  return { peek: () => current, read, write };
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
