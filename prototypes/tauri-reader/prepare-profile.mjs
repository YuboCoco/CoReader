import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openLibrary } from '../../src/library.mjs';

export const project = resolve(import.meta.dirname, '../..');
const root = join(project, 'node_modules', '.coreader-tauri-preview');
const marker = 'coreader-tauri-preview-v1\n';

export async function prepareProfile(name = 'default', documents = []) {
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/i.test(name)) throw new Error('Invalid isolated profile name');
  const profile = join(root, name);
  await mkdir(profile, { recursive: true });
  const entries = await readdir(profile);
  const signature = join(profile, '.coreader-tauri-preview');
  if (entries.length && (!entries.includes('.coreader-tauri-preview')
    || await readFile(signature, 'utf8') !== marker)) {
    throw new Error('The preview directory is not an initialized isolated test profile');
  }
  if (!entries.length) await writeFile(signature, marker, { flag: 'wx' });
  const library = openLibrary(profile);
  try {
    const sample = join(project, 'assets', 'samples', 'Attention Is All You Need.pdf');
    await library.seedSamplePaper(sample, { title: 'Attention Is All You Need', year: 2017 });
    for (const path of documents) await library.importFile(resolve(path), null);
  } finally {
    library.close();
  }
  return profile;
}
