import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareProfile } from '../prototypes/tauri-reader/prepare-profile.mjs';
import { openLibrary } from '../src/library.mjs';

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const packages = resolve(process.env.COREADER_RUST_OUT || 'release');
const parent = await mkdtemp(join(packages, '.accept-'));
const profile = await prepareProfile('package-' + randomUUID());
const isolatedRegistry = process.env.COREADER_INSTALLER_TEST_KEY || 'CoReader-Test-' + randomUUID();
const testEnv = { ...process.env, COREADER_INSTALLER_TEST_KEY: isolatedRegistry };
if (!/^CoReader-Test-[a-f0-9-]+$/i.test(isolatedRegistry)) throw new Error('Invalid isolated registry namespace');

const exec = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', env: testEnv, timeout: 120_000 });
const uninstaller = 'Uninstall.exe';
const exists = (file) => access(file).then(() => true, () => false);

async function verifyPdf(executable, portable = false, expectedVersion = version) {
  const receipt = join(parent, randomUUID() + '.ready');
  const env = { ...testEnv,
    COREADER_TRANSITION_READY: receipt, COREADER_VERIFY_PDF: '1',
    COREADER_TAURI_PREVIEW_DIR: portable ? undefined : profile, COREADER_DATA_DIR: undefined,
    WEBVIEW2_USER_DATA_FOLDER: undefined, COREADER_PDFIUM_LIBRARY: undefined, COREADER_PDFIUM_WORKER: undefined,
  };
  const child = spawn(executable, [], { cwd: parent, stdio: 'inherit', env });
  const exited = once(child, 'exit');
  try {
    for (let tries = 0; tries < 240; tries++) {
      if (await exists(receipt)) {
        assert.equal(await readFile(receipt, 'utf8'), expectedVersion);
        console.log('Packaged reader opened and rendered the sample PDF:', executable);
        return;
      }
      assert.equal(child.exitCode, null, 'The packaged window exited before rendering a PDF');
      await delay(250);
    }
    throw new Error('No rendering receipt from ' + executable);
  } finally {
    if (child.exitCode === null) child.kill();
    await exited;
  }
}

async function upgradeFixture() {
  const library = openLibrary(profile);
  try {
    const { id: paper } = await library.seedSamplePaper(join('assets', 'samples', 'Attention Is All You Need.pdf'));
    const note = library.createNote(paper);
    const saved = library.saveNote(note.id, {
      ...note, title: 'Note before upgrade', page: 1,
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Keep this note.' }] }] },
    });
    const [mark] = library.addMark(paper, {
      page: 1, kind: 'note', quote: 'Attention Is All You Need', note: 'Annotation before upgrade',
      rects: [{ x: 0.2, y: 0.2, w: 0.2, h: 0.02 }],
    });
    return { paper, saved, mark };
  } finally {
    library.close();
  }
}

if (process.platform === 'win32' && !process.argv.includes('--portable-only')) {
  const setup = join(packages, `CoReader-${version}-Setup-win-x64.exe`);
  const installed = join(parent, 'installed');
  const reg = `HKCU\\Software\\${isolatedRegistry}\\Uninstall\\CoReader`;
  const installedExe = join(installed, 'CoReader-Rust-Test.exe');
  const previousSetup = process.env.COREADER_RUST_PREVIOUS_SETUP;
  const previousVersion = process.env.COREADER_RUST_PREVIOUS_VERSION;
  let fixture;
  if (previousSetup || previousVersion) {
    assert.ok(previousSetup && previousVersion && previousVersion !== version, 'Specify a distinct previous installer version');
    fixture = await upgradeFixture();
    exec(previousSetup, ['--silent', '--dir', installed]);
    await verifyPdf(installedExe, false, previousVersion);
  }
  exec(setup, ['--silent', '--dir', installed]);
  exec('reg.exe', ['query', reg, '/v', 'DisplayVersion']);
  await verifyPdf(installedExe);
  if (fixture) {
    const library = openLibrary(profile);
    try {
      assert.ok(library.find(fixture.paper));
      assert.deepEqual(library.getNote(fixture.saved.id), fixture.saved);
      assert.deepEqual(library.records(fixture.paper).marks, [fixture.mark]);
    } finally {
      library.close();
    }
    console.log(`Verified ${previousVersion} to ${version} overwrite with the existing PDF, note, and annotation.`);
  }

  // A normal overwrite must preserve an unrelated user file in the target.
  const preserved = join(installed, 'keep.txt');
  await writeFile(preserved, 'keep');
  exec(setup, ['--silent', '--dir', installed]);
  assert.equal(await readFile(preserved, 'utf8'), 'keep');
  exec(join(installed, uninstaller), ['--silent']);
  assert.equal(await readFile(preserved, 'utf8'), 'keep');
  assert.equal(await exists(join(installed, 'CoReader-Rust-Test.exe')), false);
  assert.equal(await exists(join(installed, 'install-manifest.txt')), false);
  assert.equal(await exists(join(profile, 'library.sqlite')), true);
  assert.throws(() => execFileSync('reg.exe', ['query', reg], { stdio: 'ignore', env: testEnv }),
    (error) => error.status === 1);
  console.log('Verified overwrite, uninstall, and preservation of user data.');
}

if (process.platform === 'win32') {
  exec('tar.exe', ['-xf', join(packages, `CoReader-${version}-win-x64.zip`), '-C', parent]);
  const portable = join(parent, 'CoReader');
  await mkdir(join(portable, 'data'), { recursive: true });
  await cp(profile, join(portable, 'data'), { recursive: true });
  await verifyPdf(join(portable, 'CoReader.exe'), true);
} else if (process.platform === 'darwin') {
  const zip = join(packages, `CoReader-${version}-mac-${process.arch}.zip`);
  exec('ditto', ['-x', '-k', zip, parent]);
  const app = join(parent, 'CoReader.app');
  exec('codesign', ['--verify', '--deep', '--strict', app]);
  await verifyPdf(join(app, 'Contents', 'MacOS', 'CoReader'));
} else {
  throw new Error('Run acceptance on the Windows or macOS package target.');
}
