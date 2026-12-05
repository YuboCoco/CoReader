import { spawn } from 'node:child_process';
import { copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { prepareProfile, project } from './prepare-profile.mjs';

const paths = process.argv.slice(2);
const layoutFlag = paths.indexOf('--layout');
const layout = layoutFlag >= 0 ? paths.splice(layoutFlag, 2)[1] : null;
if (layoutFlag >= 0 && !layout) throw new Error('请提供 --layout 的 JSON 文件路径。');
const profile = await prepareProfile(process.env.COREADER_TAURI_PROFILE, paths);
if (layout) await copyFile(resolve(layout), join(profile, 'card-layout.json'));
const windows = process.platform === 'win32';
const tools = join(project, 'node_modules', '.coreader-pdfium-tools');
const suffix = windows ? '.exe' : '';
const target = resolve(project, process.env.CARGO_TARGET_DIR || 'src-tauri/target');
const executable = join(target, 'debug', 'coreader-tauri-preview' + suffix);
const env = {
  ...process.env,
  COREADER_TAURI_PREVIEW_DIR: profile,
  COREADER_PDFIUM_WORKER: process.env.COREADER_PDFIUM_WORKER
    || join(project, 'crates/coreader-pdf/target/release', 'coreader-pdf-worker' + suffix),
  COREADER_PDFIUM_LIBRARY: process.env.COREADER_PDFIUM_LIBRARY
    || join(tools, windows ? 'bin/pdfium.dll' : 'lib/libpdfium.dylib'),
};
const app = spawn(executable, [], { cwd: project, env, stdio: 'inherit' });
app.on('error', (error) => {
  console.error('无法启动 Tauri 阅读预览。请先构建前端和 Rust 宿主。', error.message);
  process.exitCode = 1;
});
app.on('exit', (code) => { process.exitCode = code ?? 1; });
