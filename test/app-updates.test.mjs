import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createUpdateChecker, findAppUpdateDetails, selectUpdateAsset, standardReleaseAssets, updateCheckMessage } from '../src/app-updates.mjs';

const stableTag = 'https://github.com/YuboCoco/CoReader/releases/tag/';
const publishedRelease = stableTag + 'v0.1.10';

function replyWith(event, ...args) {
  return () => {
    const request = new EventEmitter();
    request.end = () => request.emit(event, ...args);
    request.abort = () => {};
    return request;
  };
}

const redirectTo = (url) => replyWith('redirect', 302, 'GET', url);
const signal = new AbortController().signal;
const unavailableApi = () => new Response(null, { status: 403 });

test('reads the public latest redirect without following it and compares versions numerically', async () => {
  const update = await findAppUpdateDetails('0.1.9', {
    fetcher: unavailableApi, signal,
    request(options) {
      assert.deepEqual(options, { url: 'https://github.com/YuboCoco/CoReader/releases/latest', method: 'GET',
        cache: 'no-cache', redirect: 'manual', credentials: 'omit' });
      return redirectTo(publishedRelease)();
    },
  });
  assert.deepEqual(update, { version: '0.1.10', url: publishedRelease, notes: '', assets: standardReleaseAssets('0.1.10') });
  assert.equal(selectUpdateAsset([], { platform: 'win32', isInstaller: true, version: '0.1.10' }).kind, 'win-installer');
});

test('ignores equal and older versions and rejects redirects outside this repository’s stable tags', async () => {
  const options = { fetcher: unavailableApi, request: redirectTo(publishedRelease), signal };
  assert.equal(await findAppUpdateDetails('0.1.10', options), null);
  assert.equal(await findAppUpdateDetails('0.2.0', options), null);
  for (const url of [
    stableTag + 'v0.2.0-rc.1',
    stableTag + 'v0.2.0/path',
    stableTag + 'v0.2.0%0A',
    stableTag + 'v0.2.0\n',
    'https://github.com/other/CoReader/releases/tag/v0.2.0',
    'https://example.com/YuboCoco/CoReader/releases/tag/v0.2.0',
    'https://github.com/YuboCoco/CoReader/releases',
    null,
  ]) {
    await assert.rejects(findAppUpdateDetails('0.1.9', { ...options, request: redirectTo(url) }), (error) => {
      assert.match(error.errors[1].message, /Unexpected GitHub release redirect/);
      return true;
    });
  }
});

test('findAppUpdateDetails parses release notes and assets from GitHub API and falls back on error', async () => {
  const details = await findAppUpdateDetails('0.1.6', { signal, fetcher: async (url) => {
    assert.equal(url, 'https://api.github.com/repos/YuboCoco/CoReader/releases/latest');
    return new Response(JSON.stringify({
      tag_name: 'v0.1.7',
      html_url: stableTag + 'v0.1.7',
      body: '## Highlights\n- Faster startup',
      assets: [
        {
          name: 'CoReader-0.1.7-Setup-win-x64.exe',
          browser_download_url: 'https://github.com/YuboCoco/CoReader/releases/download/v0.1.7/CoReader-0.1.7-Setup-win-x64.exe',
          size: 123456,
        },
        {
          name: 'CoReader-0.1.7-win-x64.zip',
          browser_download_url: 'https://github.com/YuboCoco/CoReader/releases/download/v0.1.7/CoReader-0.1.7-win-x64.zip',
          size: 98765,
        },
        {
          name: 'evil.exe',
          browser_download_url: 'https://evil.example.com/evil.exe',
          size: 100,
        },
      ],
    }), { status: 200 });
  } });
  assert.equal(details.version, '0.1.7');
  assert.equal(details.notes, '## Highlights\n- Faster startup');
  assert.equal(details.assets.length, 2);
  assert.equal(selectUpdateAsset(details.assets, { platform: 'win32', isInstaller: true }).kind, 'win-installer');
  assert.equal(selectUpdateAsset(details.assets, { platform: 'win32', isInstaller: false }).kind, 'win-zip');

  const fallback = await findAppUpdateDetails('0.1.6', {
    signal, fetcher: unavailableApi, request: redirectTo(stableTag + 'v0.1.7'),
  });
  assert.deepEqual(fallback, { version: '0.1.7', url: stableTag + 'v0.1.7', notes: '', assets: standardReleaseAssets('0.1.7') });
  assert.equal(selectUpdateAsset(fallback.assets, { platform: 'darwin', arch: 'arm64' }).name, 'CoReader-0.1.7-mac-arm64.zip');
});

test('a stalled API leaves a fresh budget for the release redirect', async () => {
  let apiSignal;
  const release = await findAppUpdateDetails('0.1.9', {
    signal, timeout: 30,
    fetcher: async (_url, { signal }) => {
      apiSignal = signal;
      return { ok: true, json: () => new Promise(() => {}) };
    },
    request() {
      assert.equal(apiSignal.reason.name, 'TimeoutError');
      const client = new EventEmitter();
      client.end = () => setImmediate(() => client.emit('redirect', 302, 'GET', publishedRelease));
      client.abort = () => assert.fail('fresh release request should not time out');
      return client;
    },
  });
  assert.equal(release.version, '0.1.10');
});

test('manual checks reload the proxy and replace a pending automatic check', async () => {
  const calls = [];
  let automaticSignal;
  const check = createUpdateChecker('0.1.9', {
    signal, timeout: 250,
    reloadProxy: async () => { calls.push('reload'); },
    fetcher: async (_url, { signal }) => {
      calls.push('api');
      if (!automaticSignal) {
        automaticSignal = signal;
        return new Promise(() => {});
      }
      return Response.json({ tag_name: 'v0.1.10' });
    },
  });
  const automatic = check();
  await new Promise(setImmediate);
  const [manual, duplicate] = await Promise.all([check(true), check(true)]);
  assert.equal(automaticSignal.aborted, true);
  assert.equal(await automatic, null);
  assert.equal(manual.version, '0.1.10');
  assert.equal(duplicate, manual);
  assert.equal(await check(), manual);
  assert.deepEqual(calls, ['api', 'reload', 'api']);
});

test('reports proxy, timeout and HTTP failures without treating errors as an up-to-date release', async () => {
  const check = createUpdateChecker('0.1.9', { signal, reloadProxy: async () => {}, fetcher: unavailableApi,
    request: replyWith('response', { statusCode: 407 }) });
  assert.equal(await check(), null);
  await assert.rejects(check(true), /系统代理连接 GitHub/);

  await assert.rejects(findAppUpdateDetails('0.1.9', { signal, fetcher: unavailableApi,
    request: replyWith('response', { statusCode: 503 }) }), (error) => /HTTP 503/.test(updateCheckMessage(error)));

  let aborted = false;
  const timedOut = createUpdateChecker('0.1.9', { signal, timeout: 30, reloadProxy: async () => {}, fetcher: unavailableApi,
    request() {
      const client = new EventEmitter();
      client.end = () => {};
      client.abort = () => { aborted = true; };
      return client;
    } });
  await assert.rejects(timedOut(true), /检查更新超时/);
  assert.equal(aborted, true);
});
