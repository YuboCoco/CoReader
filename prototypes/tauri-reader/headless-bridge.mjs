import { createServer } from 'node:http';
import { open as openFile, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright-core';
import { openLibrary } from '../../src/library.mjs';

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.icc': 'application/octet-stream',
};

/**
 * Serves dist-tauri-preview over 127.0.0.1 and bridges window.__TAURI__.core.invoke
 * to openLibrary + startCardService for headless Edge verification.
 */
export async function runHeadlessWindow({ distDir, profile, service, check }) {
  const library = openLibrary(profile);
  let fullscreen = false;
  const cardUrl = `http://127.0.0.1:${service.env.COREADER_CARD_PORT}/card`;
  const cardToken = service.env.COREADER_CARD_TOKEN;

  async function invokeCommand(cmd, args = {}) {
    if (cmd === 'reader_card_service') {
      const response = await fetch(cardUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cardToken}` },
        body: JSON.stringify(args.input),
      });
      const reply = await response.json();
      if (reply.error) throw new Error(reply.error);
      return reply.value;
    }
    if (cmd === 'reader_library') return library.paperLibrary().papers;
    if (cmd === 'reader_open') return library.reopen(args.id);
    if (cmd === 'reader_position') return library.position(args.id, args.page, args.zoom, args.page_count);
    if (cmd === 'reader_pdf_range') {
      const handle = await openFile(library.pathFor(args.id), 'r');
      try {
        const buffer = Buffer.alloc(args.length);
        const { bytesRead } = await handle.read(buffer, 0, args.length, args.offset);
        return Array.from(buffer.subarray(0, bytesRead));
      } finally {
        await handle.close();
      }
    }
    if (cmd === 'reader_fullscreen_state') return fullscreen;
    if (cmd === 'reader_set_fullscreen') {
      fullscreen = typeof args.active === 'boolean' ? args.active : !fullscreen;
      return fullscreen;
    }
    if (cmd === 'reader_note_list') return library.listNotes(args.paper ?? undefined);
    if (cmd === 'reader_note_get') return library.getNote(args.id);
    if (cmd === 'reader_note_create') return library.createNote(args.paper ?? undefined);
    if (cmd === 'reader_note_save') return library.saveNote(args.id, args.input);
    if (cmd === 'reader_note_global') return library.setNoteGlobal(args.id, args.enabled);
    if (cmd === 'reader_note_delete') return library.deleteNote(args.id);
    if (cmd === 'reader_marks_list') return library.records(args.paper).marks;
    if (cmd === 'reader_marks_add') return library.addMark(args.paper, args.input);
    if (cmd === 'reader_marks_edit') return library.editMark(args.paper, args.id, args.note);
    if (cmd === 'reader_marks_remove') return library.deleteMark(args.paper, args.id);
    if (cmd === 'reader_parallel_page') return library.parallelBlocks(args.paper, args.page);
    if (cmd === 'reader_parallel_edits') return library.parallelEdits(args.paper);
    if (cmd === 'reader_parallel_edit') return library.editParallel(args.paper, args.edit.action, args.edit.entry);
    throw new Error('Unsupported headless command: ' + cmd);
  }

  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/__tauri_invoke' && req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { cmd, args } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        try {
          const value = await invokeCommand(cmd, args);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, value }));
        } catch (error) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: error.message }));
        }
        return;
      }
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const relative = normalize(urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, ''));
      if (relative.startsWith('..')) { res.writeHead(403).end(); return; }
      const filePath = join(distDir, relative);
      const data = await readFile(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[extname(filePath).toLowerCase()] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  service.allowTestOrigin(baseUrl);
  const browser = await chromium.launch({
    channel: 'msedge',
    headless: true,
    args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error('Headless Edge:', error.message));
    await page.addInitScript(() => {
      window.__TAURI__ = {
        core: {
          async invoke(cmd, args = {}) {
            const response = await fetch('/__tauri_invoke', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ cmd, args }),
            });
            const payload = await response.json();
            if (!payload.ok) throw new Error(payload.error || 'Command failed');
            return payload.value;
          },
        },
      };
    });
    await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
    await check(page, process.pid);
  } finally {
    await browser.close().catch(() => {});
    server.close();
    server.closeAllConnections();
    library.close();
  }
}
