import { cpSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: { outDir: process.env.ELR_OUT_DIR || 'dist' },
  optimizeDeps: { exclude: ['pdfjs-dist/legacy/web/pdf_viewer.mjs'] },
  plugins: [{
    name: 'pdfjs-text-layer-reset',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\\/]pdfjs-dist[\\/]legacy[\\/]web[\\/]pdf_viewer\.mjs$/.test(id)) return;
      const reset = 'const reset = (end, textLayer) => {\n      textLayer.append(end);';
      if (!code.includes(reset)) this.error('PDF.js text-layer reset changed. Review the reset optimization.');
      // PDF.js listens to document-wide key and selection events. Moving an
      // already-correct endpoint dirties the PDF layout on each editor key.
      return code.replace(reset, 'const reset = (end, textLayer) => {\n      if (textLayer.lastChild !== end) textLayer.append(end);');
    },
  }, {
    name: 'local-pdf-assets',
    closeBundle() {
      for (const folder of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        cpSync(resolve('node_modules/pdfjs-dist', folder), resolve(process.env.ELR_OUT_DIR || 'dist', 'pdf-assets', folder), { recursive: true });
      }
    },
  }],
});
