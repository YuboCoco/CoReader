import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLibrary } from '../src/library.mjs';
import { emptyNote, validateNoteContent } from '../src/note-content.mjs';
import { noteMarkdown } from '../src/renderer/note-markdown.mjs';
import { createVisualQueue } from '../src/renderer/visual-queue.mjs';

test('visual requests are serialized and survive a failed or cancelled predecessor', async () => {
  const queue = createVisualQueue();
  const events = [];
  const changed = () => {};
  const add = id => queue.add({ id, cancel: () => events.push(-id), async start() {
    events.push(id);
    await Promise.resolve();
    events.push(id * 10);
    if (id === 1) throw Error('model unavailable');
  } }, changed);
  const first = assert.rejects(add(1), /unavailable/);
  add(2);
  const third = add(3);
  queue.cancel(2, changed);
  await Promise.all([first, third]);
  assert.deepEqual(events, [-2, 1, 10, 3, 30]);
});

test('inline image keeps its width and exports between surrounding words', () => {
  const id = 'a'.repeat(64) + '.png';
  const image = { type: 'noteImage', attrs: { id, alt: '图', width: 210 } };
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: '前' }, image, { type: 'text', text: '后' },
  ] }] };
  const { body } = validateNoteContent(doc);
  assert.equal(body.content[0].content[1].attrs.width, 210);
  assert.ok(noteMarkdown({ title: '', body }).includes('前![图](note-assets/' + id + ')后'));
  image.attrs.width = -1;
  assert.throws(() => validateNoteContent(doc));
});

test('Markdown export preserves structure, escapes literal syntax and includes the paper and page', () => {
  const text = (value, ...marks) => ({ type: 'text', text: value, marks: marks.map((type) => ({ type })) });
  const paragraph = (...content) => ({ type: 'paragraph', content });
  const item = (...content) => ({ type: 'listItem', content });
  const markdown = noteMarkdown({
    title: '读书笔记 #', paperTitle: '[Paper](unexpected)', page: 4,
    body: { type: 'doc', content: [
      { type: 'heading', attrs: { level: 3 }, content: [text('子标题')] },
      paragraph(text('重点', 'bold'), text('内容', 'bold', 'textStyle'), text(' / '), text('示例', 'italic')),
      { type: 'orderedList', attrs: { start: 3, type: 'I' }, content: [item(paragraph(text('首项')), {
        type: 'bulletList', content: [item(paragraph(text('嵌套项')))],
      })] },
      { type: 'horizontalRule' },
      paragraph(text('x`y', 'code')),
      { type: 'codeBlock', attrs: { language: 'js' }, content: [text('run();\n```')] },
    ] },
  });
  assert.match(markdown, /^# 读书笔记/);
  assert.ok(markdown.includes('来源：\\[Paper]\\(unexpected) · 第 4 页'));
  assert.match(markdown, /### 子标题\n\n\*\*重点内容\*\* \/ \*示例\*/);
  assert.match(markdown, /3\. 首项\n\n {3}- 嵌套项/);
  assert.match(markdown, /\n\n\*\*\*\n\n``x`y``/);
  assert.match(markdown, /````js\nrun\(\);\n```\n````\n$/);
  assert.equal(noteMarkdown({ title: '', body: emptyNote }), '# 未命名笔记\n');
});

test('note images are scoped to their record and exported alongside safe hyperlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coreader-note-media-'));
  const library = openLibrary(root);
  try {
    const note = library.createNote();
    const unrelated = library.createNote();
    const encoded = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jz1sAAAAASUVORK5CYII=';
    const id = library.addNoteImage(note.id, encoded);
    const body = { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: '来源', marks: [{ type: 'link', attrs: { href: 'https://example.com/paper' } }] }] },
      { type: 'noteImage', attrs: { id, alt: '图一' } },
    ] };
    const saved = library.saveNote(note.id, { title: '带附件的笔记', revision: 0, body });
    assert.throws(() => library.saveNote(unrelated.id, { revision: 0, body }), /找不到笔记图片/);
    assert.throws(() => library.noteImageData(unrelated.id, id), /找不到笔记图片/);
    assert.equal(library.noteImageData(note.id, id), 'data:image/png;base64,' + encoded);
    const markdown = noteMarkdown(saved);
    assert.ok(markdown.includes('[来源](https://example.com/paper)'));
    assert.ok(markdown.includes('![图一](note-assets/' + id + ')'));
    assert.deepEqual(library.noteExportImages(note.id), [{ id, bytes: Buffer.from(encoded, 'base64') }]);
    const unsafe = structuredClone(body);
    unsafe.content[0].content[0].marks[0].attrs.href = 'javascript:alert(1)';
    assert.throws(() => validateNoteContent(unsafe), /格式无效/);
  } finally {
    library.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('paper and global notes share one persistent editable record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coreader-notes-'));
  let library = openLibrary(root);
  try {
    const file = join(root, 'paper.pdf');
    await writeFile(file, '%PDF-1.7\nexample');
    const paper = await library.importFile(file);
    const note = library.createNote(paper.id);
    assert.equal(library.paperLibrary().papers.find(({ id }) => id === paper.id).noteCount, 1);
    const body = { type: 'doc', content: [{ type: 'orderedList', attrs: { start: 1, type: 'A' }, content: [
      { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '变量 x²', marks: [
        { type: 'bold' }, { type: 'superscript' }, { type: 'textStyle', attrs: { color: '#2568b9', fontSize: '18px' } },
      ] }] }] },
    ] }] };
    assert.deepEqual(library.listNotes(), []);
    assert.equal(library.saveNote(note.id, { revision: 0, title: '第一条', body, page: 2 }).revision, 1);
    library.setNoteGlobal(note.id, true);
    library.setNoteGlobal(note.id, true);
    assert.equal(library.paperLibrary().papers.find(({ id }) => id === paper.id).noteCount, 1);
    assert.deepEqual(library.listNotes().map((item) => item.id), [note.id]);
    assert.equal(library.listNotes(paper.id)[0].id, note.id);
    assert.throws(() => library.saveNote(note.id, { revision: 0, body: emptyNote }), /已有更新/);
    assert.throws(() => library.saveNote(note.id, { revision: 1, body: { type: 'script' } }), /格式无效/);
    library.close();
    library = openLibrary(root);
    assert.deepEqual(library.getNote(note.id).body, body);
    assert.equal(library.getNote(note.id).page, 2);
    library.saveNote(note.id, { revision: 1, title: '全局修改', body, page: 2 });
    library.setNoteGlobal(note.id, false);
    assert.deepEqual(library.listNotes(), []);
    assert.equal(library.listNotes(paper.id)[0].title, '全局修改');
    const independent = library.createNote();
    assert.throws(() => library.setNoteGlobal(independent.id, false), /只有本文笔记/);
    library.deleteNote(note.id);
    assert.equal(library.paperLibrary().papers.find(({ id }) => id === paper.id).noteCount, 0);
    assert.deepEqual(library.listNotes(paper.id), []);
    assert.equal(library.listNotes()[0].id, independent.id);
  } finally {
    library.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('notes retain headings, block formats, dividers and code after reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'coreader-note-format-'));
  let library = openLibrary(root);
  try {
    const note = library.createNote();
    const headings = Array.from({ length: 6 }, (_, i) => ({
      type: 'heading', attrs: { level: i + 1, textAlign: 'center', lineHeight: '1.15' },
      content: [{ type: 'text', text: '标题 ' + (i + 1) }],
    }));
    const body = { type: 'doc', content: [
      ...headings,
      { type: 'paragraph', attrs: { textAlign: 'justify', lineHeight: '2.5', indent: 2 }, content: [
        { type: 'text', text: '高亮', marks: [{ type: 'textStyle', attrs: {
          color: '#2568b9', fontSize: null, backgroundColor: '#fff1a8',
        } }] },
        { type: 'text', text: ' const x ', marks: [{ type: 'code' }] },
      ] },
      { type: 'horizontalRule' },
      { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'if (x) {\n    run();\n}' }] },
    ] };
    const pasted = structuredClone(body);
    const highlight = pasted.content[headings.length].content[0].marks[0].attrs;
    highlight.fontSize = '';
    library.saveNote(note.id, { revision: 0, title: '格式组合', body: pasted });
    library.close();
    library = openLibrary(root);
    assert.deepEqual(library.getNote(note.id).body, body);
    assert.match(library.listNotes()[0].preview, /标题 6 高亮 const x if \(x\)/);
    for (const node of [
      { type: 'heading', attrs: { level: 7 } },
      { type: 'paragraph', attrs: { textAlign: 'start' } },
      { type: 'paragraph', attrs: { lineHeight: '15px' } },
      { type: 'paragraph', attrs: { indent: 7 } },
      { type: 'paragraph', attrs: { indent: '2' } },
      { type: 'orderedList', attrs: { type: 'other' }, content: [
        { type: 'listItem', content: [{ type: 'paragraph' }] },
      ] },
      { type: 'paragraph', content: [{ type: 'text', text: 'X', marks: [
        { type: 'textStyle', attrs: { backgroundColor: 'url(test)' } },
      ] }] },
      { type: 'codeBlock', content: [{ type: 'text', text: 'X', marks: [{ type: 'bold' }] }] },
    ]) {
      assert.throws(() => validateNoteContent({ type: 'doc', content: [node] }), /格式无效/);
    }
  } finally {
    library.close();
    await rm(root, { recursive: true, force: true });
  }
});
