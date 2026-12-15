const blocks = ['paragraph', 'heading', 'horizontalRule', 'codeBlock', 'bulletList', 'orderedList', 'noteImage'];
const children = {
  doc: blocks,
  paragraph: ['text', 'hardBreak', 'noteImage'],
  heading: ['text', 'hardBreak', 'noteImage'],
  codeBlock: ['text'],
  bulletList: ['listItem'],
  orderedList: ['listItem'],
  listItem: blocks,
};
const marks = ['bold', 'italic', 'underline', 'subscript', 'superscript', 'textStyle', 'code', 'link'];
export const noteImageId = /^[a-f0-9]{64}\.(png|jpg|webp|gif)$/;
export function noteLink(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return '';
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

export function noteImageIds(body) {
  const ids = new Set();
  const visit = (node) => {
    if (node.type === 'noteImage' && noteImageId.test(node.attrs?.id)) ids.add(node.attrs.id);
    node.content?.forEach(visit);
  };
  visit(body);
  return [...ids];
}
export const noteColors = ['#b43b43', '#965019', '#167747', '#2568b9', '#7752ab'];
export const noteBackgrounds = ['#fff1a8', '#ffdcb8', '#ccefd6', '#d3e8ff', '#eadcff'];
export const noteSizes = ['12px', '14px', '16px', '18px', '20px', '24px', '28px'];
export const noteAlignments = ['left', 'center', 'right', 'justify'];
export const noteLineHeights = ['1', '1.15', '1.5', '2', '2.5', '3'];
export const noteHeadingLevels = [1, 2, 3, 4, 5, 6];
export const noteIndentLimit = 6;
export const noteNumberingStyles = ['1', 'a', 'A', 'i', 'I'];
export const emptyNote = { type: 'doc', content: [{ type: 'paragraph' }] };

export function validateNoteContent(document) {
  const invalid = () => { throw new Error('笔记内容或格式无效。'); };
  if (!document || JSON.stringify(document).length > 512_000) invalid();
  const preview = [];
  let count = 0;
  function visit(node, allowed, depth, parent) {
    if (!node || !allowed.includes(node.type) || depth > 16 || ++count > 8_000) invalid();
    const clean = { type: node.type };
    if (node.type === 'text') {
      if (typeof node.text !== 'string' || !node.text.length) invalid();
      clean.text = node.text;
      preview.push(node.text);
      if (node.marks !== undefined) {
        if (!Array.isArray(node.marks) || node.marks.length > marks.length) invalid();
        if (parent === 'codeBlock' && node.marks.length) invalid();
        const seen = new Set();
        clean.marks = node.marks.map((mark) => {
          if (!mark || !marks.includes(mark.type) || seen.has(mark.type)) invalid();
          seen.add(mark.type);
          if (mark.type === 'link') {
            const href = noteLink(mark.attrs?.href);
            if (!href) invalid();
            return { type: 'link', attrs: { href } };
          }
          if (mark.type !== 'textStyle') return { type: mark.type };
          const { color, fontSize, backgroundColor } = mark.attrs ?? {};
          const size = fontSize === '' ? null : fontSize;
          if (color != null && !noteColors.includes(color)) invalid();
          if (size != null && !noteSizes.includes(size)) invalid();
          if (backgroundColor != null && !noteBackgrounds.includes(backgroundColor)) invalid();
          const attrs = { color: color ?? null, fontSize: size ?? null };
          if (backgroundColor != null) attrs.backgroundColor = backgroundColor;
          return { type: mark.type, attrs };
        });
        if (seen.has('subscript') && seen.has('superscript')) invalid();
      }
      return clean;
    }
    if (node.type === 'noteImage') {
      const { id, alt } = node.attrs ?? {};
      if (typeof id !== 'string' || !noteImageId.test(id) || (alt != null && typeof alt !== 'string')) invalid();
      clean.attrs = { id, alt: (alt || '').slice(0, 200) };
      const width = node.attrs.width;
      if (width != null) {
        if (!Number.isInteger(width) || width < 32 || width > 4096) invalid();
        clean.attrs.width = width;
      }
      preview.push(' ' + (clean.attrs.alt || '图片') + ' ');
    }
    if (node.type === 'paragraph' || node.type === 'heading') {
      const { textAlign, lineHeight, indent } = node.attrs ?? {};
      const attrs = {};
      if (node.type === 'heading') {
        const level = node.attrs?.level ?? 1;
        if (!noteHeadingLevels.includes(level)) invalid();
        attrs.level = level;
      }
      if (textAlign != null) {
        if (!noteAlignments.includes(textAlign)) invalid();
        attrs.textAlign = textAlign;
      }
      if (lineHeight != null) {
        if (!noteLineHeights.includes(lineHeight)) invalid();
        attrs.lineHeight = lineHeight;
      }
      if (indent != null) {
        if (!Number.isInteger(indent) || indent < 0 || indent > noteIndentLimit) invalid();
        if (indent > 0) attrs.indent = indent;
      }
      if (Object.keys(attrs).length) clean.attrs = attrs;
    }
    if (node.type === 'codeBlock' && node.attrs?.language != null) {
      const { language } = node.attrs;
      if (typeof language === 'string' && /^[a-z0-9_+.#-]{1,40}$/i.test(language)) clean.attrs = { language };
    }
    if (node.type === 'orderedList') {
      const start = node.attrs?.start ?? 1;
      const type = node.attrs?.type;
      if (!Number.isSafeInteger(start) || start < 1 || start > 100000) invalid();
      if (type != null && !noteNumberingStyles.includes(type)) invalid();
      clean.attrs = { start };
      if (type && type !== '1') clean.attrs.type = type;
    }
    if (node.content !== undefined) {
      if (!Array.isArray(node.content) || !children[node.type]) invalid();
      clean.content = node.content.map((child) => visit(child, children[node.type], depth + 1, node.type));
    }
    if (['doc', 'bulletList', 'orderedList', 'listItem'].includes(node.type) && !clean.content?.length) invalid();
    if (node.type === 'listItem' && clean.content[0].type !== 'paragraph') invalid();
    if (['paragraph', 'heading', 'horizontalRule', 'codeBlock', 'hardBreak'].includes(node.type)) preview.push(' ');
    return clean;
  }
  return { body: visit(document, ['doc'], 0), preview: preview.join('').replace(/\s+/g, ' ').trim().slice(0, 160) };
}
