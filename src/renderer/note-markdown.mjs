import { toMarkdown } from 'mdast-util-to-markdown';

const markTypes = { bold: 'strong', italic: 'emphasis' };
const text = (value) => ({ type: 'text', value });

function inline(nodes, heading = false) {
  const children = [];
  let open = [];
  for (const node of nodes) {
    if (node.type === 'noteImage') {
      children.push(...block(node).children);
      open = [];
      continue;
    }
    if (node.type === 'hardBreak') {
      children.push(heading ? text(' ') : { type: 'break' });
      open = [];
      continue;
    }
    const marks = node.marks ?? [];
    const href = marks.find(mark => mark.type === 'link')?.attrs?.href;
    if (href) {
      open = [];
      const previous = children.at(-1);
      const content = inline([{ ...node, marks: marks.filter(mark => mark.type !== 'link') }], heading);
      if (previous?.type === 'link' && previous.url === href) previous.children.push(...content);
      else children.push({ type: 'link', url: href, children: content });
      continue;
    }
    const types = Object.keys(markTypes).filter((name) => marks.some((mark) => mark.type === name));
    const shared = types.findIndex((type, index) => type !== open[index]?.mark);
    const prefix = shared === -1 ? types.length : shared;
    open.length = prefix;
    let target = open.at(-1)?.children ?? children;
    for (const mark of types.slice(prefix)) {
      const wrapper = { type: markTypes[mark], children: [] };
      target.push(wrapper);
      target = wrapper.children;
      open.push({ mark, children: target });
    }
    const type = marks.some((mark) => mark.type === 'code') ? 'inlineCode' : 'text';
    const previous = target.at(-1);
    if (previous?.type === type) previous.value += node.text;
    else target.push({ type, value: node.text });
  }
  return children;
}

function block(node) {
  const content = node.content ?? [];
  switch (node.type) {
    case 'heading':
      return { type: 'heading', depth: node.attrs?.level ?? 1, children: inline(content, true) };
    case 'horizontalRule':
      return { type: 'thematicBreak' };
    case 'noteImage':
      return { type: 'paragraph', children: [{ type: 'image', alt: node.attrs.alt, url: 'note-assets/' + node.attrs.id }] };
    case 'codeBlock':
      return { type: 'code', lang: node.attrs?.language ?? null, value: content.map((child) => child.text).join('') };
    case 'orderedList':
    case 'bulletList':
      return { type: 'list', ordered: node.type === 'orderedList', start: node.attrs?.start,
        children: content.map(block) };
    case 'listItem':
      return { type: 'listItem', children: content.map(block) };
    case 'paragraph':
      return { type: 'paragraph', children: inline(content) };
  }
}

export function noteMarkdown({ title, paperTitle, page, body }) {
  const children = [{ type: 'heading', depth: 1, children: [text(title.trim() || '未命名笔记')] }];
  if (paperTitle || page) {
    const source = [paperTitle, page ? '第 ' + page + ' 页' : null].filter(Boolean).join(' · ');
    children.push({ type: 'paragraph', children: [text('来源：' + source.replace(/\s+/g, ' ').trim())] });
  }
  children.push(...body.content.filter((node) => node.type !== 'paragraph' || node.content?.length).map(block));
  return toMarkdown({ type: 'root', children }, { bullet: '-', fences: true });
}
