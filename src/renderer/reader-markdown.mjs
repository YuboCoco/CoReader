import React from 'react';
import katex from 'katex';

const h = React.createElement;
const environments = 'equation|align|alignat|eqnarray|gather|multline';
const standaloneEnvironment = new RegExp(`^\\\\begin\\{((?:${environments})\\*?)\\}`);
const delimiters = { '$$': '$$', '\\[': '\\]', '\\(': '\\)', '$': '$' };

export function normalizeTex(source) {
  return String(source ?? '')
    .replace(/[\u200b-\u200d\ufeff]/g, '').replace(/[\u3000\u00a0]/g, ' ')
    .replace(/\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g, (_, body) =>
      body.includes('\\\\') && !body.includes('\\begin{') ? `\\begin{aligned}${body}\\end{aligned}` : body)
    .replace(/\\(begin|end)\{(?:align|eqnarray)\*?\}/g, '\\$1{aligned}')
    .replace(/\\(begin|end)\{alignat\*?\}/g, '\\$1{alignedat}')
    .replace(/\\(begin|end)\{(?:gather|multline)\*?\}/g, '\\$1{gathered}')
    .replace(/\\mathbbm(?![a-z])/gi, '\\mathbb')
    .replace(/\\bm\s*\{/g, '\\boldsymbol{')
    .replace(/\\operatorname\*\s*\{/g, '\\operatorname{')
    .replace(/\\(?:label|eqref)\s*\{[^{}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)(?![a-z])/gi, '')
    .replace(/\\(?:mbox|textnormal)\s*\{/g, '\\text{').replace(/\\\*/g, '*')
    .replace(/[（）［］｛｝＋＝，：；]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
}

const katexOptions = { strict: 'ignore', trust: false, output: 'html', throwOnError: true };
const mathCache = new Map();
const MATH_CACHE_LIMIT = 512;

export function mathHtml(tex, display) {
  const cleaned = normalizeTex(tex).trim();
  if (!cleaned) return '';
  const key = (display ? '1:' : '0:') + cleaned;
  if (mathCache.has(key)) return mathCache.get(key);
  const html = renderTex(cleaned, display);
  if (mathCache.size >= MATH_CACHE_LIMIT) mathCache.delete(mathCache.keys().next().value);
  mathCache.set(key, html);
  return html;
}

function renderTex(cleaned, display) {
  try { return katex.renderToString(cleaned, { ...katexOptions, displayMode: display }); }
  catch {
    // Tags are valid on standalone equations but can be rejected when nested.
    if (!cleaned.includes('\\tag')) return '';
    try { return katex.renderToString(cleaned.replace(/\\tag\*?\{[^{}]*\}/g, ''), { ...katexOptions, displayMode: display }); }
    catch { return ''; }
  }
}

export function renderMath(tex, display) {
  const html = mathHtml(tex, display);
  return html ? h('span', { className: 'elr-katex', dangerouslySetInnerHTML: { __html: html } })
    : h('code', { className: 'elr-math-source' }, tex);
}

function escaped(text, index) {
  let backslashes = 0;
  while (index > 0 && text[--index] === '\\') backslashes++;
  return backslashes % 2 === 1;
}

function closingIndex(text, delimiter, from) {
  for (let index = text.indexOf(delimiter, from); index !== -1; index = text.indexOf(delimiter, index + delimiter.length)) {
    if (!escaped(text, index)) return index;
  }
  return -1;
}

function readMath(text, at, open) {
  const from = at + open.length;
  const close = delimiters[open];
  const end = closingIndex(text, close, from);
  if (end < 0) return null;
  const tex = text.slice(from, end);
  if (!tex.trim()) return null;
  if (open === '$') {
    const outsideText = tex.replace(/\\text\{[^{}]*\}/g, 'x');
    if (/^\s|\s$|\n|`/.test(tex) || text[end + 1] === '$' || /\d/.test(text[end + 1] || '')
      || /\p{Script=Han}/u.test(outsideText) || !/[\p{L}\p{N}\p{Sm}]/u.test(outsideText)
      || /^[\d.,]+[\s.,;:!?]+\p{L}/u.test(outsideText)) return null;
  }
  return { type: open === '$$' || open === '\\[' ? 'display' : 'math', value: tex.trim(), end: end + close.length };
}

const SUP_MAP = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁺': '+', '⁻': '-', '⁼': '=', '⁽': '(', '⁾': ')', 'ⁿ': 'n', 'ⁱ': 'i', 'ᵀ': 'T',
};
const SUB_MAP = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4', '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
  '₊': '+', '₋': '-', '₌': '=', '₍': '(', '₎': ')', 'ₐ': 'a', 'ₑ': 'e', 'ₒ': 'o', 'ₓ': 'x',
  'ₕ': 'h', 'ₖ': 'k', 'ₗ': 'l', 'ₘ': 'm', 'ₙ': 'n', 'ₚ': 'p', 'ₛ': 's', 'ₜ': 't', 'ᵢ': 'i', 'ⱼ': 'j',
};
const SYMBOL_MAP = {
  '·': ' \\cdot ', '•': ' \\cdot ', '×': ' \\times ', '÷': ' \\div ', '±': ' \\pm ',
  '≤': ' \\le ', '≥': ' \\ge ', '≠': ' \\ne ', '≈': ' \\approx ', '∈': ' \\in ', '∉': ' \\notin ',
  '∑': '\\sum ', '∏': '\\prod ', '∫': '\\int ', '∂': '\\partial ', '∇': '\\nabla ', '∞': '\\infty ',
  '→': ' \\to ', '←': ' \\leftarrow ', '↔': ' \\leftrightarrow ', '⇒': ' \\Rightarrow ', '⇔': ' \\Leftrightarrow ',
  '⊤': '\\top', '⊥': '\\perp', 'ℝ': '\\mathbb{R}', 'ℤ': '\\mathbb{Z}', 'ℕ': '\\mathbb{N}', 'ℂ': '\\mathbb{C}', '𝔼': '\\mathbb{E}',
  'α': '\\alpha ', 'β': '\\beta ', 'γ': '\\gamma ', 'δ': '\\delta ', 'ε': '\\varepsilon ', 'ϵ': '\\epsilon ',
  'ζ': '\\zeta ', 'η': '\\eta ', 'θ': '\\theta ', 'λ': '\\lambda ', 'μ': '\\mu ', 'ν': '\\nu ',
  'ξ': '\\xi ', 'π': '\\pi ', 'ρ': '\\rho ', 'σ': '\\sigma ', 'τ': '\\tau ', 'φ': '\\phi ',
  'ϕ': '\\varphi ', 'χ': '\\chi ', 'ψ': '\\psi ', 'ω': '\\omega ',
  'Γ': '\\Gamma ', 'Δ': '\\Delta ', 'Θ': '\\Theta ', 'Λ': '\\Lambda ', 'Ξ': '\\Xi ', 'Π': '\\Pi ',
  'Σ': '\\Sigma ', 'Φ': '\\Phi ', 'Ψ': '\\Psi ', 'Ω': '\\Omega ',
};
const UNICODE_MATH_SIGNAL = /[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱᵀ₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜᵢⱼ√·•×÷±≤≥≠≈∈∉∑∏∫∂∇∞→←↔⇒⇔⊤⊥ℝℤℕℂ𝔼α-ωΑ-Ω]/;
const CODE_LIKE = /\p{Script=Han}|:\/\/|;|=>|\b(?:const|let|var|function|return|import|export|class|npm|node|cargo|git)\b|^--?[a-z]|\.(?:js|ts|jsx|tsx|mjs|cjs|rs|py|json|css|html|md|pdf|exe)$/iu;

function unicodeMathToTex(text) {
  const value = text.trim();
  if (!value || value.length > 120 || value.includes('\n') || CODE_LIKE.test(value)) return null;
  if (!UNICODE_MATH_SIGNAL.test(value)) return null;
  let tex = value
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱᵀ]+/g, (run) => '^{' + [...run].map((c) => SUP_MAP[c] || c).join('') + '}')
    .replace(/[₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓₕₖₗₘₙₚₛₜᵢⱼ]+/g, (run) => '_{' + [...run].map((c) => SUB_MAP[c] || c).join('') + '}')
    .replace(/√\s*\(([^()]+)\)/g, '\\sqrt{$1}')
    .replace(/√\s*([A-Za-z0-9]+(?:_\{[^{}]+\}|\^\{[^{}]+\})*)/g, '\\sqrt{$1}')
    .replace(/[·•×÷±≤≥≠≈∈∉∑∏∫∂∇∞→←↔⇒⇔⊤⊥ℝℤℕℂ𝔼α-ωΑ-Ω]/g, (ch) => SYMBOL_MAP[ch] || ch)
    .replace(/(?<![\\A-Za-z])(tanh|sinh|cosh|sin|cos|tan|exp|log|ln|min|max)(?=\s*\()/g, '\\$1')
    .replace(/(?<![\\A-Za-z])(softmax|argmax|argmin)(?=\s*\()/g, '\\operatorname{$1}')
    .trim();
  return tex && mathHtml(tex, false) ? { type: 'math', value: tex } : null;
}

function wrappedMath(text) {
  const value = text.trim();
  const open = ['$$', '\\[', '\\(', '$'].find((delimiter) => value.startsWith(delimiter));
  const math = open && readMath(value, 0, open);
  if (math?.end === value.length) return math;
  return unicodeMathToTex(value);
}

export function inlineTokens(text, citations = false) {
  const input = String(text ?? '');
  const tokens = [];
  const openers = /`+|\$\$|\$|\\[[(]|\*\*|\[(?:S|p\.)\d+\]/g;
  let cursor = 0;
  const plain = (end) => {
    if (cursor < end) tokens.push({ type: 'text', value: input.slice(cursor, end) });
  };
  for (let match; (match = openers.exec(input));) {
    const [open] = match;
    const at = match.index;
    if (escaped(input, at)) continue;
    let token;
    if (Object.hasOwn(delimiters, open)) {
      token = readMath(input, at, open);
    } else if (open[0] === '`' || open === '**') {
      const end = closingIndex(input, open, at + open.length);
      if (end < 0) continue;
      const value = input.slice(at + open.length, end);
      if (!value) continue;
      token = { ...(open[0] === '`' ? wrappedMath(value) || { type: 'code', value } : { type: 'bold', value }), end: end + open.length };
    } else if (citations) {
      token = { type: 'citation', value: open, end: at + open.length };
    }
    if (!token) continue;
    plain(at);
    tokens.push({ ...token, raw: input.slice(at, token.end) });
    cursor = openers.lastIndex = token.end;
  }
  plain(input.length);
  return tokens;
}

export function renderInline(text, source) {
  return inlineTokens(text, Boolean(source)).map(({ type, value }, key) => {
    if (type === 'math' || type === 'display') {
      const display = type === 'display';
      return h('span', { key, className: display ? 'elr-math-block' : 'elr-math-inline' }, renderMath(value, display));
    }
    if (type === 'bold') return h('strong', { key }, renderInline(value, source));
    if (type === 'code') return h('code', { key }, value);
    if (type === 'citation') return source(value.slice(1, -1), 'cite' + key) || value;
    return value.replace(/\\([$|])/g, '$1');
  });
}

function splitTableRow(line) {
  const input = line.trim().replace(/^\||(?<!\\)\|$/g, '');
  const cells = [];
  let cell = '';
  for (const token of inlineTokens(input)) {
    if (token.type !== 'text') {
      cell += token.raw;
      continue;
    }
    let start = 0;
    for (const match of token.value.matchAll(/\|/g)) {
      if (escaped(token.value, match.index)) continue;
      cell += token.value.slice(start, match.index);
      cells.push(cell.trim());
      cell = '';
      start = match.index + 1;
    }
    cell += token.value.slice(start);
  }
  cells.push(cell.trim());
  return cells;
}

const tableSeparator = (line) => /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(line ?? '');
const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w-]*)[^\n]*$/;
const texCommand = /\\(?:frac|sqrt|sum|prod|int|mathbf|mathbb|mathrm|cdot|times|alpha|beta|theta)(?![a-z])/i;
function fencedEnd(marker, line) {
  return new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$').test(line);
}

function displayContinuation(line, lines, start) {
  const delimiters = /\$\$|\\\[|\\\]/g;
  const leading = inlineTokens(line);
  const suffix = leading.at(-1);
  if (suffix?.type !== 'text') return null;
  let open;
  for (const candidate of suffix.value.matchAll(delimiters)) {
    if (escaped(suffix.value, candidate.index)) continue;
    if (candidate[0] === (open === '\\[' ? '\\]' : open)) open = null;
    else if (!open && candidate[0] !== '\\]') open = candidate[0];
  }
  const close = open === '\\[' ? '\\]' : open;
  if (!close) return null;
  for (let i = start + 1; i < lines.length && !fence.test(lines[i]); i++) {
    if (closingIndex(lines[i], close, 0) !== -1) return { text: lines.slice(start, i + 1).join('\n'), end: i };
  }
  return null;
}

export function leadingLatex(text) {
  const source = String(text ?? '').trimStart();
  const open = source.startsWith('$$') ? '$$' : source.startsWith('\\[') ? '\\[' : null;
  const match = open && readMath(source, 0, open);
  return match && mathHtml(match.value, true) ? { latex: match.value, body: source.slice(match.end).trim() } : null;
}

export function renderFormulaHeader(entry) {
  // Older records may have only PDF text. Treat it as TeX only when explicit
  // math markup survives and KaTeX confirms it is valid.
  const saved = String(entry.latex || '').trim();
  const original = String(entry.formula || '').trim();
  const historical = !entry.preview && !saved ? leadingLatex(original)?.latex
    || (/\\[a-z]|[_^]\{/.test(original) && !/\p{Script=Han}/u.test(original) ? original : '') : '';
  const html = !entry.busy && mathHtml(saved || historical, true);
  const image = entry.preview && h('img', { className: 'elr-analysis-preview-image', src: entry.preview, alt: '原 PDF 公式' });
  if (html) return h('div', { className: 'elr-formula-preview' },
    h('div', { className: 'elr-math-block' }, h('span', { className: 'elr-katex', dangerouslySetInnerHTML: { __html: html } })),
    image && h('details', null, h('summary', null, '查看原文截图'), image));
  if (image) return h('div', { className: 'elr-formula-preview' }, image);
  return !entry.busy && original ? h('details', { className: 'elr-formula-preview' },
    h('summary', null, '查看文字提取结果'), h('code', null, original)) : null;
}

export function renderMarkdown(text, inline = renderInline, onHeading) {
  const lines = String(text ?? '').split(/\r?\n/);
  const nodes = [];
  let list;
  const flush = () => {
    if (list) nodes.push(h(list.tag, { key: list.tag + nodes.length, start: list.start }, list.items));
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const key = 'line' + i;
    const opening = fence.exec(line);
    if (opening) {
      flush();
      let end = i + 1;
      while (end < lines.length && !fencedEnd(opening[1], lines[end])) end++;
      const value = lines.slice(i + 1, end).join('\n');
      const math = wrappedMath(value);
      const latex = /^(?:tex|latex|math)$/i.test(opening[2]) || (!opening[2] && (math
        || standaloneEnvironment.test(value.trim()) || (texCommand.test(value) && mathHtml(value, true))));
      nodes.push(latex ? h('div', { key, className: 'elr-math-block' }, renderMath(math?.value ?? value, true))
        : h('pre', { key }, h('code', null, value)));
      i = end;
      continue;
    }
    const environment = standaloneEnvironment.exec(line.trimStart());
    if (environment) {
      const closer = '\\end{' + environment[1] + '}';
      const start = line.indexOf(environment[0]) + environment[0].length;
      for (let end = i; end < lines.length; end++) {
        const location = lines[end].indexOf(closer, end === i ? start : 0);
        if (location < 0) continue;
        flush();
        const block = lines.slice(i, end).concat(lines[end].slice(0, location + closer.length)).join('\n');
        nodes.push(h('div', { key: key + '-environment', className: 'elr-math-block' }, renderMath(block, true)));
        line = lines[end].slice(location + closer.length);
        i = end;
        break;
      }
      if (!line.trim()) continue;
    }
    // Table structure is identified before evaluating delimiters inside cells.
    if (line.includes('|') && tableSeparator(lines[i + 1])) {
      flush();
      const head = splitTableRow(line);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].includes('|') && !fence.test(lines[i]); i++) rows.push(splitTableRow(lines[i]));
      i--;
      const row = (cells, tag, rowKey) => h('tr', { key: rowKey }, cells.map((cell, index) => h(tag, { key: index }, inline(cell))));
      nodes.push(h('div', { key, className: 'elr-table-wrap' }, h('table', { className: 'elr-md-table' },
        h('thead', null, row(head, 'th', 'head')), h('tbody', null, rows.map((cells, index) => row(cells, 'td', index))))));
      continue;
    }
    if (/\$\$|\\\[/.test(line)) {
      const continuation = displayContinuation(line, lines, i);
      if (continuation) { line = continuation.text; i = continuation.end; }
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const title = heading[2].replace(/[ \t]+#+$/, '');
      onHeading?.({ index: nodes.length, level: heading[1].length, title });
      nodes.push(h('h' + Math.max(2, heading[1].length), { key }, inline(title)));
      continue;
    }
    const bullet = /^\s*[-*]\s+([\s\S]*)$/.exec(line);
    const numbered = /^\s*(\d+)[.)]\s+([\s\S]*)$/.exec(line);
    if (bullet || numbered) {
      const tag = bullet ? 'ul' : 'ol';
      if (list?.tag !== tag) { flush(); list = { tag, start: numbered ? Number(numbered[1]) : undefined, items: [] }; }
      list.items.push(h('li', { key }, inline(bullet ? bullet[1] : numbered[2])));
      continue;
    }
    flush();
    const block = wrappedMath(line);
    if (block?.type === 'display') nodes.push(h('div', { key, className: 'elr-math-block' }, renderMath(block.value, true)));
    else if (line.trim()) nodes.push(h('p', { key, style: { margin: '4px 0' } }, inline(line)));
    else nodes.push(h('div', { key, style: { height: '6px' } }));
  }
  flush();
  return nodes;
}

export function renderReportMarkdown(text) {
  const headings = [];
  const nodes = renderMarkdown(text, renderInline, (heading) => headings.push(heading));
  const hasContent = (node) => node.type !== 'div' || node.props.children != null;
  let candidates = headings;
  if (headings.length) {
    let level = Math.min(...headings.map(heading => heading.level));
    const top = headings.filter(heading => heading.level === level);
    const lower = headings.filter(heading => heading.level > level);
    if (top.length === 1 && top[0] === headings[0] && lower.length) {
      const nextLevel = Math.min(...lower.map(heading => heading.level));
      if (lower.filter(heading => heading.level === nextLevel).length >= 2) level = nextLevel;
    }
    candidates = headings.filter(heading => heading.level === level);
  }
  if (candidates.length < 2) {
    candidates = nodes.flatMap((node, index) => {
      const strong = node.type === 'p' && Array.isArray(node.props.children) && node.props.children.length === 1
        ? node.props.children[0] : null;
      const title = strong?.type === 'strong' && strong.props.children.every(child => typeof child === 'string')
        ? strong.props.children.join('').trim() : '';
      return title && title.length <= 80 ? [{ index, title }] : [];
    });
  }
  const sections = [];
  const duplicates = new Map();
  let start = 0;
  for (const [index, heading] of candidates.entries()) {
    const end = candidates[index + 1]?.index ?? nodes.length;
    const body = nodes.slice(heading.index + 1, end);
    if (!body.some(hasContent)) continue;
    const title = inlineTokens(heading.title).map(token => token.value).join('');
    const count = duplicates.get(title) ?? 0;
    duplicates.set(title, count + 1);
    if (!sections.length && nodes.slice(0, heading.index).some(hasContent)) {
      sections.push({ id: 'intro', title: '', nodes: nodes.slice(0, heading.index) });
    } else if (sections.length && start < heading.index) {
      sections.at(-1).nodes.push(...nodes.slice(start, heading.index));
    }
    sections.push({ id: JSON.stringify([title, count]), title, nodes: nodes.slice(heading.index, end) });
    start = end;
  }
  if (sections.length && start < nodes.length) sections.at(-1).nodes.push(...nodes.slice(start));
  return { nodes, sections: sections.filter(section => section.title).length >= 2 ? sections : [] };
}

export function renderFigureMarkdown(text) {
  const source = String(text ?? '').trim();
  const fenced = /^(`{3,}|~{3,})(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n\1$/i.exec(source);
  return renderMarkdown(fenced ? fenced[2] : source);
}
