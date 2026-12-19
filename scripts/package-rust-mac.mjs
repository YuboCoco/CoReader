import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function writeMacIcon(destination) {
  const png = readFileSync('assets/coreader-cr.png');
  if (png.readUInt32BE(16) !== 1024 || png.readUInt32BE(20) !== 1024) throw new Error('Expected a 1024 × 1024 app icon.');
  const header = Buffer.alloc(16);
  header.write('icns', 0);
  header.writeUInt32BE(png.length + 16, 4);
  header.write('ic10', 8);
  header.writeUInt32BE(png.length + 8, 12);
  writeFileSync(destination, Buffer.concat([header, png]));
}

const arch = process.arch;
if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) {
  throw new Error('Build this package on a native Apple Silicon or Intel macOS runner.');
}
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const exe = resolve(process.env.COREADER_RUST_APP_EXE_A || 'src-tauri/target/release/coreader-tauri-preview');
const nativeArch = arch === 'x64' ? 'x86_64' : 'arm64';
if (execFileSync('lipo', ['-archs', exe], { encoding: 'utf8' }).trim() !== nativeArch) {
  throw new Error('Unexpected Mach-O architecture for ' + exe);
}
const output = resolve(process.env.COREADER_RUST_OUT || 'release');
const engine = resolve('release/runtime/haidass');
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(output, '.rust-mac-'));
try {
  const app = join(stage, 'CoReader.app');
  const contents = join(app, 'Contents');
  const programs = join(contents, 'MacOS');
  const resources = join(contents, 'Resources');
  const translation = join(programs, 'runtime', 'translation');
  mkdirSync(resources, { recursive: true });
  mkdirSync(translation, { recursive: true });
  copyFileSync(exe, join(programs, 'CoReader'));
  chmodSync(join(programs, 'CoReader'), 0o755);
  cpSync(join(engine, 'engine-darwin-' + arch), join(translation, 'engine'), { recursive: true, verbatimSymlinks: true });
  for (const license of ['Haidass-LICENSE.txt', 'Hy-MT2-LICENSE.txt']) {
    copyFileSync(join(engine, license), join(translation, license));
  }
  writeMacIcon(join(resources, 'CoReader.icns'));
  writeFileSync(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>CoReader</string>
<key>CFBundleDisplayName</key><string>CoReader</string>
<key>CFBundleExecutable</key><string>CoReader</string>
<key>CFBundleIdentifier</key><string>com.coreader.rust</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleVersion</key><string>${version}</string>
<key>CFBundleIconFile</key><string>CoReader.icns</string>
<key>LSMinimumSystemVersion</key><string>13.3</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`);
  execFileSync('plutil', ['-lint', join(contents, 'Info.plist')], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', '--timestamp=none', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  const zip = join(output, 'CoReader-' + version + '-mac-' + arch + '.zip');
  execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip], { stdio: 'inherit' });
  console.log(zip);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
