import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('..', import.meta.url);

test('default dev and build commands resolve to the Tauri preview chain without Electron packages', () => {
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  assert.equal(manifest.main, undefined);
  assert.equal(manifest.devDependencies.electron, undefined);
  assert.equal(manifest.devDependencies['@electron/packager'], undefined);
  assert.equal(manifest.scripts.dev, 'npm run dev:tauri-preview');
  assert.equal(manifest.scripts.build, 'npm run build:tauri-preview');
  assert.match(manifest.scripts['dev:tauri-preview'], /prototypes\/tauri-reader\/launch\.mjs/);
  assert.match(manifest.scripts['build:tauri-preview'], /prototypes\/tauri-reader\/vite\.config\.mjs/);
  for (const [name, command] of Object.entries(manifest.scripts)) {
    assert.doesNotMatch(command, /\belectron\b|package:win|package:mac|installer:win|dev:pdfium/, name);
  }
  const lock = JSON.parse(readFileSync(new URL('package-lock.json', root), 'utf8'));
  assert.equal(Boolean(lock.packages?.['node_modules/electron']), false);
  assert.equal(Boolean(lock.packages?.['node_modules/@electron/packager']), false);
});

test('retired Electron entry and runtime files stay removed', () => {
  for (const file of [
    'index.html',
    'vite.config.mjs',
    'src/main.mjs',
    'src/preload.cjs',
    'src/renderer/startup.js',
    'prototypes/pdfium/main.mjs',
    'prototypes/pdfium/preload.cjs',
    'scripts/package-win.mjs',
    'scripts/package-mac.mjs',
    'scripts/sync-plugin-view.mjs',
  ]) {
    assert.equal(existsSync(new URL(file, root)), false, file);
  }
});

test('Tauri app mounts the official Reader without Electron', () => {
  for (const file of [
    'assets/coreader-startup-light.webm',
    'assets/coreader-startup-dark.webm',
    'src/renderer/main.jsx',
    'src/renderer/reader-view.js',
    'src/renderer/desktop-runtime.js',
    'src/renderer/platform/reader-desktop.mjs',
  ]) {
    assert.equal(existsSync(new URL(file, root)), true, file);
  }
  const app = readFileSync(new URL('prototypes/tauri-reader/app.jsx', root), 'utf8');
  assert.match(app, /import\('\.\.\/\.\.\/src\/renderer\/main\.jsx'\)/);
  assert.match(app, /\.then\(\(\{ mountApp \}\) => mountApp\(\{/);
  assert.match(app, /onReady: finishLoading/);
  assert.match(app, /onError: showFailure/);
  assert.doesNotMatch(app, /\.\/preview\.jsx/);
  const main = readFileSync(new URL('src/renderer/main.jsx', root), 'utf8');
  assert.ok(main.includes("from './reader-view.js'"));
  assert.match(main, /export?.*function mountApp|function mountApp/);
  assert.ok(main.includes('React.memo(Reader)'));
  const runtime = readFileSync(new URL('src/renderer/platform/reader-desktop.mjs', root), 'utf8');
  assert.match(runtime, /export function tauriReaderDesktop\(/);
});

function productionFiles(dir, out = []) {
  const full = new URL(dir, root);
  for (const entry of readdirSync(full)) {
    const rel = join(dir, entry);
    const target = new URL(rel, root);
    if (statSync(target).isDirectory()) productionFiles(rel, out);
    else if (/\.(js|mjs|jsx|cjs)$/.test(entry)) out.push(rel.split('\\').join('/'));
  }
  return out;
}

test('production source never imports Electron or retired entry modules', () => {
  const files = [...productionFiles('src'), ...productionFiles('prototypes/tauri-reader'), ...productionFiles('scripts')];
  assert.ok(files.length > 0);
  for (const file of files) {
    if (file.startsWith('prototypes/tauri-reader/verify') || file === 'prototypes/tauri-reader/headless-bridge.mjs') continue;
    const source = readFileSync(new URL(file, root), 'utf8');
    assert.doesNotMatch(source, /(?:from\s+|require\s*\(\s*|import\s*\(\s*)['"](?:electron|@electron\/packager)['"]/, file);
    assert.doesNotMatch(source, /from\s+['"][^'"]*(?:main\.mjs|preload\.cjs)['"]/, file);
  }
});
