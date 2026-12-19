import { cpSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

const project = resolve(import.meta.dirname, '../..');
const output = resolve(project, 'dist-tauri-preview');
export default defineConfig({
  root: import.meta.dirname,
  base: './',
  build: { outDir: output, emptyOutDir: true },
  plugins: [{
    name: 'preview-pdf-assets',
    closeBundle() {
      for (const folder of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        cpSync(resolve(project, 'node_modules/pdfjs-dist', folder), resolve(output, 'pdf-assets', folder), { recursive: true });
      }
      cpSync(resolve(project, 'third-party/lunar-javascript-LICENSE.txt'), resolve(output, 'third-party/lunar-javascript-LICENSE.txt'));
    },
  }],
});
