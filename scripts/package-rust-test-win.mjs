import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const outDir = resolve(process.env.COREADER_RUST_OUT || join(root, 'release', 'rust-test-installers'));
const stubExe = resolve(process.env.COREADER_SFX_STUB || join(root, 'src-tauri', 'target', 'sfx-stub.exe'));
const appExeA = resolve(process.env.COREADER_RUST_APP_EXE_A || join(root, 'src-tauri', 'target', 'dist-a', 'CoReader-Rust-Test.exe'));
const appExeB = resolve(process.env.COREADER_RUST_APP_EXE_B || join(root, 'src-tauri', 'target', 'dist-b', 'CoReader-Rust-Test.exe'));
const pdfWorkerExe = resolve(process.env.COREADER_PDFIUM_WORKER_EXE || join(root, 'src-tauri', 'target', 'release', 'coreader-pdf-worker.exe'));
const MAGIC = Buffer.from('COREADER_SFX_V1\0', 'ascii');

function sha256File(filePath) {
  return new Promise((res, rej) => {
    const hash = createHash('sha256');
    const rs = createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', rej);
    rs.on('end', () => res(hash.digest('hex')));
  });
}

function collectFiles(baseDir, prefix, list, filterFn = null) {
  if (!existsSync(baseDir)) return;
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const full = join(baseDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) collectFiles(full, rel, list, filterFn);
    else if (entry.isFile() && (!filterFn || filterFn(entry.name))) {
      list.push({ rel, full, size: statSync(full).size });
    }
  }
}

function locatePdfiumDll() {
  for (const cand of [
    join(root, 'node_modules', '.coreader-pdfium-tools', 'bin', 'pdfium.dll'),
    join(root, 'node_modules', '.coreader-pdfium-tools', 'pdfium', 'bin', 'pdfium.dll'),
  ]) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

async function buildInstaller(version, label, appExe, portable = false) {
  if (!existsSync(stubExe)) throw new Error('Missing SFX stub exe: ' + stubExe);
  if (!existsSync(appExe)) throw new Error(`Missing Rust app exe (${label}): ` + appExe);

  const appExeSha256 = await sha256File(appExe);
  const files = [];
  files.push({ rel: 'CoReader-Rust-Test.exe', full: appExe, size: statSync(appExe).size });

  const versionJsonPath = join(outDir, `.version-${version}.json`);
  const versionMeta = JSON.stringify({
    productName: 'CoReader Rust Test',
    identifier: 'com.coreader.rust-test',
    version,
    channel: label,
    backend: 'rust-standalone',
    appExeSha256,
    builtAt: new Date().toISOString(),
  }, null, 2);
  writeFileSync(versionJsonPath, versionMeta, 'utf8');
  files.push({ rel: 'version.json', full: versionJsonPath, size: statSync(versionJsonPath).size });

  // Bundle assets (icons, sounds, photo)
  collectFiles(join(root, 'assets'), 'assets', files);

  // Bundle PDFium worker + DLL (from .coreader-pdfium-tools/bin/pdfium.dll)
  if (existsSync(pdfWorkerExe)) {
    files.push({ rel: 'runtime/pdfium/coreader-pdf.exe', full: pdfWorkerExe, size: statSync(pdfWorkerExe).size });
  } else if (portable) {
    throw new Error('Missing PDFium worker: ' + pdfWorkerExe);
  }
  const pdfiumDll = locatePdfiumDll();
  if (!pdfiumDll) throw new Error('Missing pdfium.dll in node_modules/.coreader-pdfium-tools/bin/pdfium.dll');
  files.push({ rel: 'runtime/pdfium/pdfium.dll', full: pdfiumDll, size: statSync(pdfiumDll).size });
  const pdfiumRoot = dirname(dirname(pdfiumDll));
  collectFiles(join(pdfiumRoot, 'licenses'), 'runtime/pdfium/licenses', files);
  const pdfiumLicense = join(pdfiumRoot, 'LICENSE');
  if (existsSync(pdfiumLicense)) files.push({ rel: 'runtime/pdfium/LICENSE', full: pdfiumLicense, size: statSync(pdfiumLicense).size });

  // Bundle ONNX layout model + onnxruntime.dll + sibling provider DLLs
  const layoutModel = join(root, 'release', 'runtime', 'layout', 'PP-DocLayoutV3-fp16.onnx');
  if (existsSync(layoutModel)) {
    files.push({ rel: 'runtime/layout/PP-DocLayoutV3-fp16.onnx', full: layoutModel, size: statSync(layoutModel).size });
  }
  const ortDir = join(root, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6', 'win32', 'x64');
  collectFiles(ortDir, 'runtime/layout', files, (name) => name.toLowerCase().endsWith('.dll'));

  // Bundle the offline engine. GGUF weights are versioned release assets.
  const translationRuntime = join(root, 'release', 'runtime');
  const translationDir = [join(translationRuntime, 'translation'), join(translationRuntime, 'haidass')]
    .find((candidate) => existsSync(join(candidate, 'engine', 'llama-server.exe')));
  if (!translationDir) throw new Error('Missing offline translation engine in release/runtime/translation or release/runtime/haidass');
  for (const lic of ['Haidass-LICENSE.txt', 'Hy-MT2-LICENSE.txt']) {
    const p = join(translationDir, lic);
    if (existsSync(p)) files.push({ rel: `runtime/translation/${lic}`, full: p, size: statSync(p).size });
  }
  collectFiles(join(translationDir, 'engine'), 'runtime/translation/engine', files, (name) => {
    const lower = name.toLowerCase();
    return lower === 'llama-server.exe' || lower.endsWith('.dll') || lower.startsWith('license');
  });

  const product = label === 'electron-transition' ? 'CoReader' : label === 'release-candidate' ? 'CoReader-Rust' : 'CoReader-Rust-Test';
  const outFile = join(outDir, `${product}-${version}-Setup-win-x64.exe`);
  const stubBytes = readFileSync(stubExe);
  const ws = createWriteStream(outFile);

  const writeBuf = (buf) => new Promise((res, rej) => ws.write(buf, (e) => (e ? rej(e) : res())));
  await writeBuf(stubBytes);
  const payloadOffset = BigInt(stubBytes.length);

  const verBuf = Buffer.from(version, 'utf8');
  const verLen = Buffer.alloc(4);
  verLen.writeUInt32LE(verBuf.length, 0);
  await writeBuf(verLen);
  await writeBuf(verBuf);

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(files.length, 0);
  await writeBuf(countBuf);

  for (const f of files) {
    const relBuf = Buffer.from(f.rel, 'utf8');
    const relLen = Buffer.alloc(4);
    relLen.writeUInt32LE(relBuf.length, 0);
    const sizeBuf = Buffer.alloc(8);
    sizeBuf.writeBigUInt64LE(BigInt(f.size), 0);
    await writeBuf(relLen);
    await writeBuf(relBuf);
    await writeBuf(sizeBuf);
    await new Promise((res, rej) => {
      const rs = createReadStream(f.full);
      rs.on('error', rej);
      rs.on('end', res);
      rs.pipe(ws, { end: false });
    });
  }

  const offsetBuf = Buffer.alloc(8);
  offsetBuf.writeBigUInt64LE(payloadOffset, 0);
  await writeBuf(offsetBuf);
  await writeBuf(MAGIC);
  await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));

  const sha256 = await sha256File(outFile);
  const zip = portable ? await buildPortable(version, files) : undefined;
  return {
    version,
    label,
    file: outFile,
    size: statSync(outFile).size,
    fileCount: files.length,
    appExeSha256,
    sha256,
    ...(zip && { portable: zip }),
  };
}

async function buildPortable(version, files) {
  const staged = mkdtempSync(join(outDir, '.portable-'));
  const folder = join(staged, 'CoReader');
  const zip = join(outDir, `CoReader-${version}-win-x64.zip`);
  try {
    mkdirSync(folder);
    for (const file of files) {
      const dest = join(folder, file.rel === 'CoReader-Rust-Test.exe' ? 'CoReader.exe' : file.rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(file.full, dest);
    }
    writeFileSync(join(folder, 'portable-mode'), '');
    const result = spawnSync('tar.exe', ['-a', '-cf', zip, '-C', staged, 'CoReader'], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Failed to archive the Windows portable edition.');
    return { file: zip, sha256: await sha256File(zip) };
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}

mkdirSync(outDir, { recursive: true });
const rcVersion = process.env.COREADER_RUST_RC_VERSION;
const transitionVersion = process.env.COREADER_RUST_TRANSITION_VERSION;
if (rcVersion || transitionVersion) {
  if (rcVersion && transitionVersion) throw new Error('Select either the release candidate or Electron transition package.');
  if (rcVersion && !/^\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(rcVersion)) throw new Error('Expected a Rust release candidate version.');
  if (transitionVersion && !/^\d+\.\d+\.\d*$/.test(transitionVersion)) throw new Error('Expected a stable version number for the Electron updater.');
  if (!process.env.COREADER_RUST_APP_EXE_A) throw new Error('Set COREADER_RUST_APP_EXE_A to the Rust application binary.');
  const installer = await buildInstaller(rcVersion || transitionVersion, rcVersion ? 'release-candidate' : 'electron-transition',
    appExeA, Boolean(transitionVersion && process.env.COREADER_RUST_PORTABLE === '1'));
  const artifacts = [installer, installer.portable].filter(Boolean);
  writeFileSync(join(outDir, 'SHA256SUMS.txt'), artifacts.map(({ file, sha256 }) => `${sha256}  ${relative(outDir, file)}\n`).join(''), 'utf8');
  console.log(JSON.stringify({ installers: [installer] }, null, 2));
} else {
  const a = await buildInstaller('0.2.5-test.1', 'A', appExeA);
  const b = await buildInstaller('0.2.5-test.2', 'B', appExeB);
  if (a.appExeSha256 === b.appExeSha256) {
    throw new Error('Version A and B application binaries MUST have different SHA-256 hashes!');
  }
  const sums = `${a.sha256}  ${relative(outDir, a.file)}\n${b.sha256}  ${relative(outDir, b.file)}\n`;
  writeFileSync(join(outDir, 'SHA256SUMS.txt'), sums, 'utf8');
  console.log(JSON.stringify({ installers: [a, b] }, null, 2));
}
