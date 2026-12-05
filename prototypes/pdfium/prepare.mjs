import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const release = 'chromium%2F8193';
const assets = {
  'win32-x64': ['win-x64', 'bin/pdfium.dll', '7af887b8d1644395b5b2f536c67e58c8901e6cd5d3ae78b6d1aa94e6cb92017f'],
  'darwin-x64': ['mac-x64', 'lib/libpdfium.dylib', '01d8ffa1fb48a26ce0a397a10f2e2190be2dafeac66342521e57c9752a4e7cf0'],
  'darwin-arm64': ['mac-arm64', 'lib/libpdfium.dylib', 'c300f2e27aa33b08d68ca0170491a0d99197eea932f63b817d57745d0ab22ca0'],
};
const asset = assets[`${process.platform}-${process.arch}`];
if (!asset) throw new Error('PDFium prototype supports Windows x64 and macOS x64/arm64');
const [platform, library, expectedHash] = asset;
const dir = resolve(import.meta.dirname, '../../node_modules/.coreader-pdfium-tools');
await mkdir(dir, { recursive: true });
const staging = await mkdtemp(join(dir, 'download-'));

function run(program, args) {
  const child = spawnSync(program, args, { stdio: 'inherit', windowsHide: true });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${program} failed with status ${child.status}`);
}

try {
  const archive = join(staging, 'pdfium.tgz');
  const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${release}/pdfium-${platform}.tgz`;
  run('curl', ['--fail', '--silent', '--show-error', '--location', '--max-time', '90', '--output', archive, url]);
  const digest = createHash('sha256').update(await readFile(archive)).digest('hex');
  if (digest !== expectedHash) throw new Error('PDFium archive SHA-256 mismatch');
  run('tar', ['-xf', archive, '-C', dir, library, 'LICENSE', 'VERSION']);
  console.log(`PDFium 160.0.8193.0 · ${join(dir, library)}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
