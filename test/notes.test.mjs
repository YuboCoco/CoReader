import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openLibrary } from '../src/library.mjs';
import { emptyNote, validateNoteContent } from '../src/note-content.mjs';
import { noteMarkdown } from '../src/renderer/note-markdown.mjs';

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
