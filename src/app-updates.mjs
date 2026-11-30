const repo = 'YuboCoco/CoReader';
const releaseBase = `https://github.com/${repo}/releases/`;
const tagBase = releaseBase + 'tag/';
const downloadBase = releaseBase + 'download/';
const latestApiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
const latestReleaseUrl = releaseBase + 'latest';
const stableVersionPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function versionParts(version) {
  if (typeof version !== 'string') return null;
  const match = stableVersionPattern.exec(version);
  return match && match[0] === version ? match.slice(1).map(BigInt) : null;
}

function isNewerVersion(candidateParts, currentParts) {
  if (!candidateParts || !currentParts) return false;
  const changed = candidateParts.findIndex((part, index) => part !== currentParts[index]);
  return changed !== -1 && candidateParts[changed] > currentParts[changed];
}

async function updateStep(parent, timeout, operation) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Update request timed out', 'TimeoutError')), timeout);
  const signal = AbortSignal.any([parent, controller.signal]);
  let onAbort;
  try {
    signal.throwIfAborted();
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([aborted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation(signal);
    })]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function httpError(status) {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

function readReleaseRedirect(request, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // ClientRequest exposes the redirect directly, before Chromium follows it.
    const client = request({ url: latestReleaseUrl, method: 'GET', cache: 'no-cache', redirect: 'manual', credentials: 'omit' });
    const onAbort = () => {
      reject(signal.reason);
      client.abort();
    };
    const finish = (callback) => (value) => {
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    client.once('redirect', (_status, _method, url) => finish(resolve)(url));
    client.once('error', finish(reject));
    client.once('response', (response) => {
      finish(reject)(httpError(response.statusCode));
      client.abort();
    });
    client.end();
  });
}

export function standardReleaseAssets(version) {
  const parts = versionParts(version);
  if (!parts) return [];
  const normalized = parts.join('.');
  const base = `${downloadBase}v${normalized}/`;
  return [
    `CoReader-${normalized}-Setup-win-x64.exe`,
    `CoReader-${normalized}-win-x64.zip`,
    `CoReader-${normalized}-mac-arm64.zip`,
    `CoReader-${normalized}-mac-x64.zip`,
  ].map((name) => ({ name, url: base + name, size: 0 }));
}

export async function findAppUpdateDetails(currentVersion, { fetcher, request, signal, timeout = 10000 }) {
  const current = versionParts(currentVersion);
  if (!current) return null;

  let apiError;
  try {
    const data = await updateStep(signal, timeout, async (requestSignal) => {
      const response = await fetcher(latestApiUrl, {
        cache: 'no-cache', credentials: 'omit', redirect: 'error',
        headers: { Accept: 'application/vnd.github+json' },
        signal: requestSignal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw httpError(response.status);
      }
      return response.json();
    });
    const latest = versionParts(data?.tag_name);
    if (!latest || data.draft || data.prerelease) throw new Error('Unexpected GitHub release data');
    if (!isNewerVersion(latest, current)) return null;
    const assets = Array.isArray(data.assets)
      ? data.assets
        .filter((asset) => asset && typeof asset.name === 'string' &&
          typeof asset.browser_download_url === 'string' && asset.browser_download_url.startsWith(downloadBase))
        .map((asset) => ({ name: asset.name, url: asset.browser_download_url,
          size: Number.isFinite(Number(asset.size)) ? Number(asset.size) : 0 }))
      : [];
    return { version: latest.join('.'), url: tagBase + data.tag_name,
      notes: typeof data.body === 'string' ? data.body.trim() : '', assets };
  } catch (error) {
    signal.throwIfAborted();
    apiError = error;
  }

  try {
    const url = await updateStep(signal, timeout, (requestSignal) => readReleaseRedirect(request, requestSignal));
    const latest = typeof url === 'string' && url.startsWith(tagBase) ? versionParts(url.slice(tagBase.length)) : null;
    if (!latest) throw new Error('Unexpected GitHub release redirect');
    const version = latest.join('.');
    return isNewerVersion(latest, current) ? { version, url, notes: '', assets: standardReleaseAssets(version) } : null;
  } catch (error) {
    signal.throwIfAborted();
    throw new AggregateError([apiError, error], 'GitHub release check failed');
  }
}

export function updateCheckMessage(error) {
  const errors = error instanceof AggregateError ? error.errors : [error];
  if (errors.some((cause) => cause?.status === 407 || /ERR_\w*(?:PROXY|TUNNEL)\w*/i.test(cause?.message))) {
    return '检查更新失败：无法通过系统代理连接 GitHub。';
  }
  if (errors.some((cause) => cause?.name === 'TimeoutError' || /ERR_(?:CONNECTION_)?TIMED_OUT/i.test(cause?.message))) {
    return '检查更新超时：GitHub 未及时响应，请稍后重试。';
  }
  const status = errors.findLast((cause) => cause?.status >= 400)?.status;
  if (status) return `检查更新失败：GitHub 返回 HTTP ${status}。`;
  return '检查更新失败：无法连接 GitHub 或收到的响应格式不正确。';
}

export function createUpdateChecker(currentVersion, { reloadProxy, fetcher, request, signal, timeout }) {
  let cached;
  let active;
  return async (force = false) => {
    if (!force && cached !== undefined) return cached;
    if (!active || (force && !active.force)) {
      active?.controller.abort();
      cached = undefined;
      const controller = new AbortController();
      const checkSignal = AbortSignal.any([signal, controller.signal]);
      const task = { controller, force };
      active = task;
      task.pending = (async () => {
        if (force) await updateStep(checkSignal, 2000, reloadProxy).catch(() => checkSignal.throwIfAborted());
        const update = await findAppUpdateDetails(currentVersion, { fetcher, request, signal: checkSignal, timeout });
        if (active === task) cached = update;
        return update;
      })().finally(() => { if (active === task) active = undefined; });
    }
    try {
      return await active.pending;
    } catch (error) {
      if (force) throw new Error(updateCheckMessage(error));
      return null;
    }
  };
}

export function selectUpdateAsset(assets, { platform = process.platform, arch = process.arch, isInstaller = false, version = '' } = {}) {
  const list = Array.isArray(assets) && assets.length ? assets : standardReleaseAssets(version);
  if (!list.length) return null;
  if (platform === 'win32') {
    if (isInstaller) {
      const exe = list.find((a) => /-Setup-win-x64\.exe$/i.test(a.name));
      if (exe) return { ...exe, kind: 'win-installer' };
    }
    const zip = list.find((a) => /-win-x64\.zip$/i.test(a.name));
    if (zip) return { ...zip, kind: 'win-zip' };
    if (!isInstaller) {
      const exe = list.find((a) => /-Setup-win-x64\.exe$/i.test(a.name));
      if (exe) return { ...exe, kind: 'win-installer' };
    }
    return null;
  }
  if (platform === 'darwin') {
    const pattern = arch === 'arm64' ? /-mac-arm64\.zip$/i : /-mac-x64\.zip$/i;
    const zip = list.find((a) => pattern.test(a.name));
    return zip ? { ...zip, kind: 'mac-zip' } : null;
  }
  return null;
}
