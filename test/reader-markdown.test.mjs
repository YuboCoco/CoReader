import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { inlineTokens, leadingLatex, renderFormulaHeader, renderMarkdown } from '../src/renderer/reader-markdown.mjs';
import { createNoteImageCache } from '../src/renderer/note-image-cache.mjs';
import { normalizeReadingTurn } from '../src/reading-agent.mjs';

const html = (value) => renderToStaticMarkup(React.createElement(React.Fragment, null, value));

test('answer renders inline and backtick-wrapped math without treating prices as math', () => {
  const source = '从 $100 到 $200，每次付 \\$25。$x_i$、`$d_{model}$`、`\\(Q K^T\\)`、`$$a+b$$`、`\\[a-b\\]` 和 $a**b$。';
  const tokens = inlineTokens(source);
  assert.deepEqual(tokens.filter((token) => ['math', 'display'].includes(token.type)).map((token) => token.value),
    ['x_i', 'd_{model}', 'Q K^T', 'a+b', 'a-b', 'a**b']);
  const output = html(renderMarkdown(source));
  assert.match(output, /从 \$100 到 \$200，每次付 \$25/);
  assert.equal((output.match(/class="katex"/g) || []).length, 6);
  assert.doesNotMatch(output, /katex-error|elr-math-source/);
});

test('backtick-wrapped Unicode math renders via KaTeX while regular code stays code', () => {
  const source = '点积 `QKᵀ`、加性 `vᵀtanh(W₁q+W₂k)`、缩放 `√dₖ`、`dₖ`、`q · k`，代码 `npm run build` 与 `src-tauri/src/main.rs`。';
  const output = html(renderMarkdown(source));
  assert.equal((output.match(/class="katex"/g) || []).length, 5);
  assert.match(output, /<code>npm run build<\/code>/);
  assert.match(output, /<code>src-tauri\/src\/main\.rs<\/code>/);
  assert.doesNotMatch(output, /katex-error|elr-math-source/);
});

test('answer handles display math inside a list, tables, fenced code and standalone TeX', () => {
  const source = [
    '- 说明 $$', 'x^2 + y^2', '$$ 继续。',
    '| 式子 | 数值 |', '|---|---|', '| $\\left|x\\right|$ | $z_i$ |',
    '```latex', '\\begin{equation}a = \\frac{1}{2}\\end{equation}', '```',
    '```js', 'const price = "$100";', '```',
    '\\begin{align*}', 'a &= b + c \\\\', 'b &= c', '\\end{align*}',
    '$x$ 是正文开头，不是块级公式。', '\\[m+1\\]',
  ].join('\n');
  const output = html(renderMarkdown(source));
  assert.match(output, /<li>说明 <span class="elr-math-block">/);
  assert.match(output, /继续。/);
  assert.equal((output.match(/<td>/g) || []).length, 2);
  assert.match(output, /<pre><code>const price = &quot;\$100&quot;;<\/code><\/pre>/);
  assert.match(output, /是正文开头，不是块级公式/);
  assert.equal((output.match(/class="katex-display"/g) || []).length, 4);
  assert.doesNotMatch(output, /katex-error|elr-math-source/);
});

test('only verified formula markup replaces the original screenshot', () => {
  const answer = String.raw`$$10000^{2i/d_{model}}$$` + '\n\n公式含义';
  const { latex, body } = leadingLatex(answer);
  assert.equal(body, '公式含义');
  assert.equal(leadingLatex('$$\\unsupportedmacro{x}$$'), null);
  const preview = 'data:image/jpeg;base64,YQ==';
  assert.match(html(renderFormulaHeader({ latex, preview })), /katex-display.*查看原文截图/s);
  assert.doesNotMatch(html(renderFormulaHeader({ latex, preview, busy: true })), /katex-display/);
  assert.doesNotMatch(html(renderFormulaHeader({ formula: '100002i/dmodel' })), /katex-display/);
});

test('saved Rust answers and their page citations use the same renderer as Electron answers', () => {
  const turn = normalizeReadingTurn({ answer: '$x_i$ [p.5]', mode: 'page', citations: [{ page: 5 }], followUps: ['再问'] });
  assert.equal(turn.scope, 'page');
  assert.deepEqual(turn.quotes, []);
  assert.deepEqual(turn.followups, ['再问']);
  const output = html(renderMarkdown(turn.text, (text) => inlineTokens(text, true).map((token) => token.type === 'citation'
    ? '第 ' + turn.sources.find((source) => source.id === token.value.slice(1, -1)).page + ' 页' : token.value)));
  assert.match(output, /第 5 页/);
  assert.match(html(renderMarkdown(turn.text)), /class="katex"/);
});

test('note attachment cache primes inserted images, deduplicates loads and evicts oldest entries', async () => {
  const cache = createNoteImageCache(12, 2);
  cache.put('n:old', 'abc');
  let loads = 0;
  const fetch = async () => { loads++; return 'abcd'; };
  assert.deepEqual(await Promise.all([cache.load('n:new', fetch), cache.load('n:new', fetch)]), ['abcd', 'abcd']);
  assert.equal(loads, 1);
  assert.equal(cache.get('n:old'), undefined);
  cache.put('p:inserted', '12');
  assert.equal(await cache.load('p:inserted', fetch), '12');
  assert.equal(loads, 1);
  cache.put('p:big', '1234567');
  assert.equal(cache.get('p:big'), undefined);
});
import { renderReportMarkdown } from '../src/renderer/reader-markdown.mjs';

test('report navigation keeps the original rendered content in order', () => {
  for (const count of [4, 5, 6]) {
    const titles = ['概要', '方法', '结果', '局限', '可借鉴/改进的方向', '局限'].slice(0, count);
    const source = ['# 论文报告', '导语', ...titles.flatMap(title => [
      '## ' + title, '正文及引用 [p.2]', '### 细节', '$$x^2$$',
      '\x60\x60\x60text', '## 不是章节', '\x60\x60\x60',
    ])].join('\n');
    const report = renderReportMarkdown(source);
    assert.deepEqual(report.sections.map(section => section.title), ['', ...titles]);
    assert.equal(new Set(report.sections.map(section => section.id)).size, count + 1);
    assert.deepEqual(report.sections.flatMap(section => section.nodes), report.nodes);
  }
  for (const source of ['无标题\n\n正文', '## 单节\n\n正文', '## 空节\n## 正文\n内容']) {
    assert.deepEqual(renderReportMarkdown(source).sections, []);
  }
  assert.deepEqual(renderReportMarkdown('**方法**\n正文\n\n**结果**\n正文').sections.map(section => section.title), ['方法', '结果']);
});
