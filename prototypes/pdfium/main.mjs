import { app, BrowserWindow, ipcMain, net, protocol } from 'electron';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PdfiumPool } from '../../src/pdfium-worker-pool.mjs';

const root = resolve(import.meta.dirname, '../..');
const pdfjs = join(root, 'node_modules', 'pdfjs-dist');
const sample = join(root, 'assets', 'samples', 'Attention Is All You Need.pdf');
const scheme = 'coreader-pdfium';
const origin = `${scheme}://viewer`;
const binary = process.platform === 'win32' ? 'coreader-pdf-worker.exe' : 'coreader-pdf-worker';
const library = { win32: 'pdfium.dll', darwin: 'libpdfium.dylib', linux: 'libpdfium.so' }[process.platform];
const poolOptions = {
  executable: process.env.COREADER_PDFIUM_WORKER
    || join(root, 'crates', 'coreader-pdf', 'target', 'release', binary),
  library: process.env.COREADER_PDFIUM_LIBRARY
    || join(root, 'node_modules', '.coreader-pdfium-tools', process.platform === 'win32' ? 'bin' : 'lib', library),
  document: sample,
};
const data = mkdtempSync(join(root, 'node_modules', 'coreader-pdfium-'));
app.setPath('userData', data);
app.setPath('sessionData', data);
protocol.registerSchemesAsPrivileged([{ scheme, privileges: {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  codeCache: true,
} }]);

const resources = new Map([
  ['/index.html', join(import.meta.dirname, 'index.html')],
  ['/viewer.mjs', join(import.meta.dirname, 'viewer.mjs')],
  ['/viewer.css', join(import.meta.dirname, 'viewer.css')],
  ['/pdf.mjs', join(pdfjs, 'build', 'pdf.mjs')],
  ['/pdf.worker.mjs', join(pdfjs, 'build', 'pdf.worker.mjs')],
  ['/text-layer.css', join(pdfjs, 'web', 'pdf_viewer.css')],
  ['/sample.pdf', sample],
]);

void app.whenReady().then(async () => {
  let pool;
  let mode = 0;
  let revision = 0;
  const window = new BrowserWindow({
    title: 'CoReader PDFium 原型',
    width: 1380,
    height: 960,
    backgroundColor: '#24272d',
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: 'pdfium-prototype',
    },
  });
  window.webContents.session.protocol.handle(scheme, request => {
    const url = new URL(request.url);
    if (url.host !== 'viewer' || request.method !== 'GET') return new Response(null, { status: 404 });
    const path = resources.get(url.pathname);
    if (path) return net.fetch(pathToFileURL(path).href);
    const asset = /^\/(cmaps|standard_fonts|wasm)\/([\w.-]+)$/.exec(url.pathname);
    if (asset && asset[2] !== '.' && asset[2] !== '..') {
      return net.fetch(pathToFileURL(join(pdfjs, asset[1], asset[2])).href);
    }
    return new Response(null, { status: 404 });
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('did-start-navigation', details => {
    if (!details?.isMainFrame || details.isSameDocument) return;
    pool?.close();
    pool = undefined;
    mode = 0;
    revision = 0;
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));

  function handle(channel, action) {
    ipcMain.handle(channel, (event, argument) => {
      if (event.sender !== window.webContents || event.senderFrame?.url !== `${origin}/index.html`) {
        throw new Error('Unauthorized prototype request');
      }
      return action(argument);
    });
  }

  handle('prototype:mode', ({ slots, generation }) => {
    if (![0, 1, 2].includes(slots) || !Number.isSafeInteger(generation) || generation <= revision) {
      return false;
    }
    revision = generation;
    if (mode !== slots) {
      pool?.close();
      pool = slots ? new PdfiumPool({ ...poolOptions, slots }) : undefined;
      mode = slots;
    }
    pool?.discardQueued();
    return true;
  });
  handle('prototype:render', ({ bounds, generation }) => {
    if (!pool || generation !== revision) throw new Error('Stale PDFium request');
    return pool.render(bounds);
  });
  handle('prototype:interrupt', () => pool?.interrupt() ?? false);

  app.on('before-quit', () => pool?.close());
  app.on('window-all-closed', () => app.quit());
  app.on('quit', () => {
    try {
      rmSync(data, { recursive: true, force: true });
    } catch (error) {
      console.warn('Prototype temporary directory could not be removed:', error.code);
    }
  });
  await window.loadURL(`${origin}/index.html`);
}).catch(error => {
  console.error('PDFium prototype startup failed:', error.message);
  app.quit();
});
