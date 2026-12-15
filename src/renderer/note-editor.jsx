import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, Extension, Node, NodeViewWrapper, ReactNodeViewRenderer, useEditor, useEditorState } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import { BackgroundColor, Color, FontSize, TextStyle } from '@tiptap/extension-text-style';
import Subscript from '@tiptap/extension-subscript';
import Superscript from '@tiptap/extension-superscript';
import { noteAlignments, noteBackgrounds, noteColors, noteHeadingLevels, noteIndentLimit, noteLineHeights, noteLink, noteNumberingStyles, noteSizes } from '../note-content.mjs';
import { flushNote, noteDraft, restoreNote, stageNote, subscribeNotes } from './note-drafts.mjs';
import { noteMarkdown } from './note-markdown.mjs';
import { noteImages } from './note-image-cache.mjs';

const palette = ['红', '橙', '绿', '蓝', '紫'];
const backgroundNames = ['黄', '橙', '绿', '蓝', '紫'];
const alignNames = ['左对齐', '居中', '右对齐', '两端对齐'];
const noteTextBlocks = ['paragraph', 'heading'];
const noteInputSelector = '.tiptap, .elr-notes-title';
const noteSurfaceSelector = '[data-elr-docked-card="notes"], [data-elr-floating-card="notes"], .pl-notes-main';
function paletteColor(color, allowed = noteColors) {
  const rgb = color.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
  const hex = rgb ? '#' + rgb.slice(1).map((value) => Number(value).toString(16).padStart(2, '0')).join('') : color.toLowerCase();
  return allowed.includes(hex) ? hex : null;
}
const NoteColor = Color.extend({
  addGlobalAttributes() {
    const [base] = this.parent();
    const { color } = base.attributes;
    return [{ ...base, attributes: { color: {
      ...color,
      parseHTML: (element) => paletteColor(element.style.color),
      renderHTML(attributes) {
        const index = noteColors.indexOf(attributes.color);
        return index < 0 ? {} : { ...color.renderHTML(attributes), 'data-note-color': String(index) };
      },
    } } }];
  },
});
const NoteBackgroundColor = BackgroundColor.extend({
  addGlobalAttributes() {
    const [base] = this.parent();
    const { backgroundColor } = base.attributes;
    return [{ ...base, attributes: { backgroundColor: {
      ...backgroundColor,
      parseHTML: (element) => paletteColor(element.style.backgroundColor, noteBackgrounds),
      renderHTML(attributes) {
        const index = noteBackgrounds.indexOf(attributes.backgroundColor);
        return index < 0 ? {} : { ...backgroundColor.renderHTML(attributes), 'data-note-background': String(index) };
      },
    } } }];
  },
});
const NoteBlockStyle = Extension.create({
  name: 'noteBlockStyle',
  priority: 110,
  addGlobalAttributes() {
    const style = (property, cssName, allowed) => ({
      default: null,
      keepOnSplit: true,
      parseHTML: (element) => allowed.includes(element.style[property]) ? element.style[property] : null,
      renderHTML: (attrs) => allowed.includes(attrs[property]) ? { style: cssName + ': ' + attrs[property] } : {},
    });
    return [{ types: noteTextBlocks, attributes: {
      textAlign: style('textAlign', 'text-align', noteAlignments),
      lineHeight: style('lineHeight', 'line-height', noteLineHeights),
      indent: {
        default: null,
        keepOnSplit: false,
        parseHTML: (element) => {
          const value = Number(element.getAttribute('data-note-indent'));
          return Number.isInteger(value) && value > 0 && value <= noteIndentLimit ? value : null;
        },
        renderHTML: ({ indent }) => indent ? {
          'data-note-indent': indent,
          style: 'margin-inline-start: min(' + (indent * 1.5) + 'em, ' + (indent * 6) + '%)',
        } : {},
      },
    } }];
  },
  addKeyboardShortcuts() {
    const indent = (direction) => {
      if (this.editor.view.composing) return false;
      this.editor.commands.command(changeIndent(direction));
      return true;
    };
    const splitIndentedBlock = () => {
      if (this.editor.view.composing) return false;
      const { $from, $to } = this.editor.state.selection;
      if (!$from.parent.attrs.indent || !$from.sameParent($to) || enclosingList($from)) return false;
      const atStart = $from.pos === $to.pos && $from.parentOffset === 0 && $from.parent.content.size > 0;
      return this.editor.commands.command(({ tr, dispatch, commands }) => {
        if (!commands.splitBlock()) return false;
        if (!dispatch) return true;
        const current = tr.selection.$from;
        if (!noteTextBlocks.includes(current.parent.type.name)) return true;
        const pos = current.before();
        const previous = atStart ? tr.doc.resolve(pos).nodeBefore : null;
        if (atStart) {
          if (previous?.attrs.indent) tr.setNodeAttribute(pos - previous.nodeSize, 'indent', null);
        } else if (current.parent.attrs.indent) {
          tr.setNodeAttribute(pos, 'indent', null);
        }
        return true;
      });
    };
    return {
      Tab: () => indent(1),
      'Shift-Tab': () => indent(-1),
      Enter: splitIndentedBlock,
      Backspace: () => !this.editor.view.composing && this.editor.commands.command(removeIndentAtCaret),
    };
  },
});

function enclosingList(position) {
  for (let depth = position.depth; depth > 0; depth--) {
    const node = position.node(depth);
    if (node.type.name === 'orderedList' || node.type.name === 'bulletList') return { node, pos: position.before(depth) };
  }
  return null;
}

function setNumbering(type) {
  return ({ tr, dispatch }) => {
    const list = enclosingList(tr.selection.$from);
    if (list?.node.type.name !== 'orderedList') return false;
    if (dispatch) tr.setNodeAttribute(list.pos, 'type', type === '1' ? null : type);
    return true;
  };
}

function changeCodeIndent(tr, dispatch, direction) {
  const { $from, from, to } = tr.selection;
  const text = $from.parent.textContent;
  const start = $from.start();
  const offset = from - start;
  const firstLine = offset === 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1;
  const end = to - start;
  const lastOffset = end > offset && text[end - 1] === '\n' ? end - 1 : end;
  const edits = [];
  for (let line = firstLine; line <= lastOffset;) {
    const remove = direction < 0 ? (/^(?:\t| {1,4})/.exec(text.slice(line, line + 4))?.[0].length ?? 0) : 0;
    if (direction > 0 || remove) edits.push({ pos: start + line, remove });
    const next = text.indexOf('\n', line);
    if (next < 0) break;
    line = next + 1;
  }
  if (dispatch) {
    for (const { pos, remove } of edits.reverse()) {
      if (remove) tr.delete(pos, pos + remove);
      else tr.insert(pos, tr.doc.type.schema.text('    '));
    }
  }
  return edits.length > 0;
}

function removeIndentAtCaret({ tr, dispatch, commands }) {
  const { $from, empty } = tr.selection;
  if (!empty) return false;
  if ($from.parent.type.name === 'codeBlock') {
    const offset = $from.parentOffset;
    if (offset === 0) return false;
    const text = $from.parent.textContent;
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    const beforeCaret = text.slice(lineStart, offset);
    if (!/^[ \t]+$/.test(beforeCaret)) return false;
    const spaces = / +$/.exec(beforeCaret)?.[0].length ?? 0;
    const remove = spaces ? (spaces - 1) % 4 + 1 : 1;
    if (dispatch) tr.delete($from.pos - remove, $from.pos);
    return true;
  }
  if ($from.parentOffset !== 0 || !noteTextBlocks.includes($from.parent.type.name)) return false;
  const indent = $from.parent.attrs.indent;
  if (indent) {
    if (dispatch) tr.setNodeAttribute($from.before(), 'indent', indent - 1 || null);
    return true;
  }
  const list = enclosingList($from);
  if (!list || $from.node(-1).type.name !== 'listItem' || $from.index(-1) !== 0) return false;
  if (!enclosingList(tr.doc.resolve(list.pos))) return false;
  return commands.liftListItem('listItem');
}

function changeIndent(direction) {
  return ({ tr, dispatch, commands }) => {
    const selection = tr.selection;
    const { from, to, $from, $to } = selection;
    if ($from.parent.type.name === 'codeBlock' && $from.sameParent($to)) return changeCodeIndent(tr, dispatch, direction);
    const endsAtBlockStart = from < to && $to.parentOffset === 0;
    const end = endsAtBlockStart ? TextSelection.between($from, tr.doc.resolve(to - 1), -1).$head : $to;
    const list = enclosingList($from);
    if (list && list.pos === enclosingList(end)?.pos) {
      if (endsAtBlockStart) {
        const forward = selection.anchor <= selection.head;
        tr.setSelection(TextSelection.create(tr.doc, forward ? from : end.pos, forward ? end.pos : from));
      }
      const changed = direction > 0 ? commands.sinkListItem('listItem') : commands.liftListItem('listItem');
      if (!changed && endsAtBlockStart) tr.setSelection(selection);
      return changed;
    }
    let changed = false;
    const adjust = (node, pos) => {
      const old = node.attrs.indent ?? 0;
      const next = Math.max(0, Math.min(noteIndentLimit, old + direction));
      if (old !== next) {
        if (dispatch) tr.setNodeAttribute(pos, 'indent', next || null);
        changed = true;
      }
    };
    if (from === to && noteTextBlocks.includes($from.parent.type.name)) adjust($from.parent, $from.before());
    else {
      tr.doc.nodesBetween(from, end.pos, (node, pos) => {
        if (node.type.name === 'orderedList' || node.type.name === 'bulletList') return false;
        if (!noteTextBlocks.includes(node.type.name)) return;
        adjust(node, pos);
        return false;
      });
    }
    return changed;
  };
}

function setBlockStyle(property, value) {
  return ({ tr, dispatch }) => {
    const { from, to } = tr.selection;
    let found = false;
    tr.doc.nodesBetween(from, to, (node, pos) => {
      if (!noteTextBlocks.includes(node.type.name)) return;
      found = true;
      if (dispatch && node.attrs[property] !== value) tr.setNodeAttribute(pos, property, value);
      return false;
    });
    return found;
  };
}

const extensions = [
  StarterKit.configure({ heading: { levels: noteHeadingLevels }, blockquote: false, strike: false,
    link: { openOnClick: false, autolink: false, linkOnPaste: false, isAllowedUri: (uri) => Boolean(noteLink(uri)) } }),
  TextStyle, NoteColor, NoteBackgroundColor, FontSize, NoteBlockStyle, Subscript, Superscript,
];

function inlineNoteImages(node) {
  if (!node?.content) return node;
  const block = ['doc', 'listItem'].includes(node.type);
  return { ...node, content: node.content.map(child => block && child.type === 'noteImage'
    ? { type: 'paragraph', content: [child] } : inlineNoteImages(child)) };
}

function NoteImageView({ node, extension, updateAttributes, selected, editor }) {
  const id = node.attrs.id;
  return <NoteImageContent key={extension.options.noteId + ':' + id} id={id} alt={node.attrs.alt} options={extension.options}
    width={node.attrs.width} update={updateAttributes} selected={selected} editor={editor} />;
}

function NoteImageContent({ id, alt, options, width, update, selected, editor }) {
  const key = options.noteId + ':' + id;
  const [source, setSource] = useState(() => noteImages.get(key));
  const [state, setState] = useState('loading');
  const image = useRef(null);
  const load = useRef(options.load);
  load.current = options.load;
  useEffect(() => {
    if (noteImages.get(key) && source) return;
    let closed = false;
    noteImages.load(key, () => load.current(id)).then(
      (url) => { if (!closed) url ? setSource(url) : setState('failed'); },
      () => { if (!closed) setState('failed'); },
    );
    return () => { closed = true; };
  }, [key, id, source]);
  useLayoutEffect(() => {
    if (image.current?.complete && image.current.naturalWidth > 0) setState('loaded');
  }, [source]);
  function resize(event) {
    if (event.button !== 0 || !image.current || !editor.isEditable) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    const frame = handle.parentElement;
    const start = event.clientX;
    const initial = image.current.getBoundingClientRect().width;
    const previous = frame.style.width;
    const limit = Math.min(4096, editor.view.dom.clientWidth);
    let next = null;
    handle.setPointerCapture(event.pointerId);
    handle.onpointermove = e => {
      next = Math.round(Math.max(32, Math.min(limit, initial + e.clientX - start)));
      frame.style.width = next + 'px';
    };
    const finish = e => {
      handle.onpointermove = handle.onpointerup = handle.onlostpointercapture = handle.onpointercancel = null;
      frame.style.width = previous;
      if (e.type === 'pointerup' && next !== null) update({ width: next });
    };
    handle.onpointerup = handle.onlostpointercapture = handle.onpointercancel = finish;
  }
  return <NodeViewWrapper as="span" className="elr-note-image" contentEditable={false}
    style={{ width: width || undefined }} data-selected={selected || undefined}>
    {source && state !== 'failed' ? <img ref={image} src={source} alt={alt || '笔记图片'}
      data-loaded={state === 'loaded' ? '' : undefined} onLoad={() => setState('loaded')} onError={() => setState('failed')} />
      : <span role="status">{state === 'failed' ? '图片无法加载' : '正在加载图片…'}</span>}
    {state === 'loaded' && <span className="elr-note-size" title="拖动调整图片大小"
      onPointerDown={resize} onDragStart={event => event.preventDefault()} />}
  </NodeViewWrapper>;
}

const NoteImage = Node.create({
  name: 'noteImage', group: 'inline', inline: true, atom: true, draggable: true,
  addAttributes() { return { id: { default: null }, alt: { default: '' }, width: { default: null } }; },
  renderHTML() { return ['span', { 'data-note-image': '' }]; },
  addNodeView() { return ReactNodeViewRenderer(NoteImageView); },
});

function sanitizePaste(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const list of doc.body.querySelectorAll('ol[type]')) {
    if (!noteNumberingStyles.includes(list.getAttribute('type'))) list.removeAttribute('type');
  }
  for (const mark of doc.body.querySelectorAll('mark')) {
    const span = doc.createElement('span');
    span.style.cssText = mark.style.cssText;
    span.style.backgroundColor = paletteColor(mark.style.backgroundColor, noteBackgrounds) ?? noteBackgrounds[0];
    span.append(...mark.childNodes);
    mark.replaceWith(span);
  }
  for (const element of doc.body.querySelectorAll('[style]')) {
    const { color, backgroundColor, fontSize, fontStyle, fontWeight, textDecoration, verticalAlign, textAlign, lineHeight } = element.style;
    const hex = paletteColor(color);
    const background = paletteColor(backgroundColor, noteBackgrounds);
    element.removeAttribute('style');
    if (hex) element.style.color = hex;
    if (background) element.style.backgroundColor = background;
    if (noteSizes.includes(fontSize)) element.style.fontSize = fontSize;
    if (fontStyle === 'italic') element.style.fontStyle = fontStyle;
    if (/^(bold|[6-9]00)$/.test(fontWeight)) element.style.fontWeight = 'bold';
    if (textDecoration.includes('underline')) element.style.textDecoration = 'underline';
    if (['sub', 'super'].includes(verticalAlign)) element.style.verticalAlign = verticalAlign;
    if (noteAlignments.includes(textAlign)) element.style.textAlign = textAlign;
    if (noteLineHeights.includes(lineHeight)) element.style.lineHeight = lineHeight;
  }
  return doc.body.innerHTML;
}

function NoteFormatPicker({ label, current, choices, onChange, kind, trigger, active }) {
  const id = useId();
  const panel = useRef(null);
  const choice = choices.find((item) => item.value === current);
  return <>
    <button type="button" className="elr-notes-picker-trigger" data-format-active={active || undefined} aria-label={label} title={label}
      aria-description={choice?.label}
      popoverTarget={id} aria-haspopup="dialog" onMouseDown={(event) => event.preventDefault()}>
      {trigger ?? choice?.trigger ?? choice?.label ?? label}
      <span className="elr-notes-picker-chevron" aria-hidden="true">
        <svg viewBox="0 0 12 12" width="12" height="12" fill="currentColor"><path d="M3 4.5h6L6 7.5z" /></svg>
      </span>
    </button>
    <div ref={panel} id={id} className="elr-notes-popover elr-notes-picker" role="dialog" aria-label={label} popover="auto">
      {choices.map((item) => <button type="button" key={item.value} aria-pressed={item.value === current}
        onMouseDown={(event) => event.preventDefault()} onClick={() => {
          panel.current?.hidePopover();
          onChange(item.value);
        }}>
        <span aria-hidden="true">{item.value === current ? '✓' : ''}</span>
        {kind === 'background' && item.value && <span className="elr-notes-palette-swatch"
          data-note-background={noteBackgrounds.indexOf(item.value)} aria-hidden="true" />}
        {kind === 'color' && <FontColorSample value={item.value} />}
        <span className="elr-notes-choice-label" data-level={kind === 'heading' ? item.value : undefined}>{item.label}</span>
        {item.shortcut && <kbd>{item.shortcut}</kbd>}
      </button>)}
    </div>
  </>;
}

const headingChoices = [0, ...noteHeadingLevels].map((level) => ({
  value: level, label: level ? '标题 ' + level : '正文',
  shortcut: (/Mac/.test(navigator.platform) ? '⌘⌥' : 'Ctrl+Alt+') + level,
}));
const alignChoices = noteAlignments.map((value, i) => ({ value, label: alignNames[i], trigger: i ? alignNames[i] : '对齐' }));
const lineChoices = [{ value: '', label: '默认', trigger: '行高' }, ...noteLineHeights.map((value) => ({ value, label: value }))];
const backgroundChoices = [{ value: '', label: '清除背景色', trigger: '底色' },
  ...noteBackgrounds.map((value, i) => ({ value, label: backgroundNames[i], trigger: '底色' }))];
const colorChoices = [{ value: '', label: '跟随主题' },
  ...noteColors.map((value, i) => ({ value, label: palette[i] }))];
const numberingChoices = noteNumberingStyles.map((value, index) => ({
  value,
  label: ['1. 2. 3.', 'a. b. c.', 'A. B. C.', 'i. ii. iii.', 'I. II. III.'][index],
}));

function FontColorSample({ value }) {
  return <span className="elr-notes-color-sample" data-note-color={value ? noteColors.indexOf(value) : undefined}
    aria-hidden="true">A</span>;
}

function NoteListIcon({ ordered = false }) {
  return <svg className="elr-notes-format-icon" viewBox="0 0 20 20" aria-hidden="true" fill="none">
    <path d="M9 5h8M9 10h8M9 15h8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    {ordered
      ? <path d="M3 5l1-1v4m-1 0h2m-2 4a1.2 1.2 0 0 1 2.2.6c0 .7-.5 1.1-1.2 1.6l-1 1V16h2.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      : <path d="M4 5h.01M4 10h.01M4 15h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />}
  </svg>;
}

function NoteCodeBlockIcon() {
  return <svg className="elr-notes-format-icon" viewBox="0 0 20 20" aria-hidden="true" fill="none"
    stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2.5" y="3.5" width="15" height="13" rx="2.5" />
    <path d="m7.5 8-2 2 2 2m3.5-4.5-2 5m3.5-4.5 2 2-2 2" />
  </svg>;
}

function NoteImageIcon() {
  return <svg className="elr-notes-format-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="2.5" y="3" width="15" height="14" rx="2" /><circle cx="7" cy="7.5" r="1.25" />
    <path d="m3 14 3.5-3 2.5 2 3.5-4 4.5 4.5" />
  </svg>;
}

function NoteLinkIcon() {
  return <svg className="elr-notes-format-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m8.25 6.75 2.25-2.25a3.54 3.54 0 0 1 5 5l-2.25 2.25m-1.5 1.5L9.5 15.5a3.54 3.54 0 0 1-5-5l2.25-2.25m1 4 4.5-4.5" />
  </svg>;
}

const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

function pastedImages(clipboard) {
  const items = Array.from(clipboard?.items ?? []).filter((item) => item.kind === 'file' && imageTypes.includes(item.type))
    .map((item) => item.getAsFile()).filter(Boolean);
  return items.length ? items : Array.from(clipboard?.files ?? []).filter((file) => imageTypes.includes(file.type));
}

function Toolbar({ editor, onImage, onLink }) {
  const menuId = useId();
  const menu = useRef(null);
  const sizeProbe = useRef(null);
  const [defaultSize, setDefaultSize] = useState('');
  const state = useEditorState({ editor, selector: ({ editor: value }) => {
    if (!value) return null;
    const style = value.getAttributes('textStyle');
    const block = value.state.selection.$from.parent;
    const list = enclosingList(value.state.selection.$from)?.node;
    return {
      size: style.fontSize || '', color: style.color || '',
      background: style.backgroundColor || '',
      heading: block.type.name === 'heading' ? block.attrs.level : 0,
      align: block.attrs.textAlign || 'left', leading: block.attrs.lineHeight || '',
      bold: value.isActive('bold'), italic: value.isActive('italic'), underline: value.isActive('underline'),
      code: value.isActive('code'), codeBlock: value.isActive('codeBlock'),
      sub: value.isActive('subscript'), sup: value.isActive('superscript'),
      bullet: list?.type.name === 'bulletList',
      numbering: list?.type.name === 'orderedList' ? (list.attrs.type || '1') : '',
      undo: value.can().undo(), redo: value.can().redo(),
      indent: value.can().command(changeIndent(1)), outdent: value.can().command(changeIndent(-1)),
    };
  }});
  useLayoutEffect(() => {
    const probe = sizeProbe.current;
    if (!probe) return;
    const syncSize = () => setDefaultSize(getComputedStyle(probe).fontSize);
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(probe);
    return () => observer.disconnect();
  }, [editor]);
  if (!state) return null;
  const apply = (action) => action(editor.chain().focus()).run();
  const applyMore = (action) => { menu.current?.hidePopover(); apply(action); };
  const button = (label, title, action, pressed, disabled, fromMenu = false) => <button type="button" title={title} aria-label={title}
    aria-pressed={pressed} disabled={disabled} onMouseDown={(event) => event.preventDefault()}
    onClick={() => (fromMenu ? applyMore : apply)(action)}>{label}</button>;
  const listLabel = (ordered, fromMenu) => <span className="elr-notes-list-label">
    <NoteListIcon ordered={ordered} />{fromMenu && (ordered ? '有序列表' : '无序列表')}
  </span>;
  const lists = (fromMenu) => <>
    {button(listLabel(false, fromMenu), '无序列表', (chain) => chain.toggleBulletList(), state.bullet, undefined, fromMenu)}
    <NoteFormatPicker label="有序列表" current={state.numbering} active={Boolean(state.numbering)}
      trigger={listLabel(true, fromMenu)}
      choices={state.numbering ? [...numberingChoices, { value: '', label: '取消有序列表' }] : numberingChoices}
      onChange={(type) => (fromMenu ? applyMore : apply)((chain) => {
        if (!type) return chain.toggleOrderedList();
        if (!state.numbering) chain.toggleOrderedList();
        return chain.command(setNumbering(type));
      })} />
  </>;
  const fontSize = (fromMenu) => <NoteFormatPicker label="笔记字号" current={state.size}
    trigger={state.size || defaultSize}
    choices={[{ value: '', label: defaultSize + '（默认）' }, ...noteSizes.map((value) => ({ value, label: value }))]}
    onChange={(value) => (fromMenu ? applyMore : apply)((chain) => value ? chain.setFontSize(value) : chain.unsetFontSize())} />;
  const fontColor = (fromMenu) => <NoteFormatPicker label="字体颜色" current={state.color} choices={colorChoices}
    kind="color" trigger={<FontColorSample value={state.color} />}
    onChange={(value) => (fromMenu ? applyMore : apply)((chain) => value ? chain.setColor(value) : chain.unsetColor())} />;
  const heading = (fromMenu) => <NoteFormatPicker label="标题格式" current={state.heading} choices={headingChoices} kind="heading"
    onChange={(level) => (fromMenu ? applyMore : apply)((chain) => level ? chain.setHeading({ level }) : chain.setParagraph())} />;
  const background = (fromMenu) => <NoteFormatPicker label="背景颜色" current={state.background} choices={backgroundChoices} kind="background"
    onChange={(value) => (fromMenu ? applyMore : apply)((chain) => value ? chain.setBackgroundColor(value) : chain.unsetBackgroundColor())} />;
  const align = (fromMenu) => <NoteFormatPicker label="对齐方式" current={state.align} choices={alignChoices}
    onChange={(value) => (fromMenu ? applyMore : apply)((chain) => chain.command(setBlockStyle('textAlign', value === 'left' ? null : value)))} />;
  const leading = (fromMenu) => <NoteFormatPicker label="行高" current={state.leading} choices={lineChoices}
    onChange={(value) => (fromMenu ? applyMore : apply)((chain) => chain.command(setBlockStyle('lineHeight', value || null)))} />;
  const insert = (fromMenu) => <>
    {button(fromMenu ? '行内代码' : '</>', '行内代码', (chain) => chain.toggleCode(), state.code, undefined, fromMenu)}
    {button(fromMenu ? '代码段' : <NoteCodeBlockIcon />, '代码段', (chain) => chain.toggleCodeBlock(), state.codeBlock, undefined, fromMenu)}
    {button(fromMenu ? '插入分割线' : '―', '插入分割线', (chain) => chain.setHorizontalRule(), undefined, undefined, fromMenu)}
    <button type="button" aria-label="插入图片" title="插入图片" onMouseDown={(event) => event.preventDefault()}
      onClick={() => { if (fromMenu) menu.current?.hidePopover(); onImage(); }}>{fromMenu
        ? <span className="elr-notes-list-label"><NoteImageIcon />插入图片</span> : <NoteImageIcon />}</button>
    <button type="button" aria-label="插入链接" title="插入或编辑链接" onMouseDown={(event) => event.preventDefault()}
      onClick={() => { if (fromMenu) menu.current?.hidePopover(); onLink(); }}>{fromMenu
        ? <span className="elr-notes-list-label"><NoteLinkIcon />插入链接</span> : <NoteLinkIcon />}</button>
  </>;
  const textExtras = (fromMenu) => <>
    {button(fromMenu ? 'x² 上标' : 'x²', '上标', (chain) => state.sup ? chain.unsetSuperscript() : chain.unsetSubscript().setSuperscript(), state.sup, undefined, fromMenu)}
    {button(fromMenu ? 'x₂ 下标' : 'x₂', '下标', (chain) => state.sub ? chain.unsetSubscript() : chain.unsetSuperscript().setSubscript(), state.sub, undefined, fromMenu)}
    {button(fromMenu ? '清除格式' : 'Tx', '清除文字格式', (chain) => chain.unsetAllMarks(), undefined, undefined, fromMenu)}
  </>;
  const indentTools = (fromMenu) => <>
    {button(fromMenu ? '增加缩进' : '⇥', '增加缩进', (chain) => chain.command(changeIndent(1)), undefined, !state.indent, fromMenu)}
    {button(fromMenu ? '减少缩进' : '⇤', '减少缩进', (chain) => chain.command(changeIndent(-1)), undefined, !state.outdent, fromMenu)}
  </>;
  const history = (fromMenu) => <>
    {button(fromMenu ? '撤销' : '↶', '撤销', (chain) => chain.undo(), undefined, !state.undo, fromMenu)}
    {button(fromMenu ? '重做' : '↷', '重做', (chain) => chain.redo(), undefined, !state.redo, fromMenu)}
  </>;
  const textStyle = (fromMenu) => <>{fontSize(fromMenu)}{fontColor(fromMenu)}{background(fromMenu)}</>;
  const paragraph = (fromMenu) => <>{heading(fromMenu)}{align(fromMenu)}{leading(fromMenu)}</>;
  return <div className="elr-notes-format" role="group" aria-label="笔记格式">
    <div className="elr-notes-format-group elr-notes-format-history" role="group" aria-label="撤销与重做">{history(false)}</div>
    <div className="elr-notes-format-group elr-notes-format-text" role="group" aria-label="文字格式">
      {button(<b>B</b>, '加粗', (chain) => chain.toggleBold(), state.bold)}
      {button(<i>I</i>, '斜体', (chain) => chain.toggleItalic(), state.italic)}
      {button(<u>U</u>, '下划线', (chain) => chain.toggleUnderline(), state.underline)}
      <div className="elr-notes-format-text-style">{textStyle(false)}</div>
      <div className="elr-notes-format-extra">{textExtras(false)}</div>
    </div>
    <div className="elr-notes-format-group elr-notes-format-paragraph" role="group" aria-label="段落与缩进">
      {paragraph(false)}
      <div className="elr-notes-format-extra">{indentTools(false)}</div>
    </div>
    <div className="elr-notes-format-group elr-notes-format-lists" role="group" aria-label="列表">{lists(false)}</div>
    <div className="elr-notes-format-group elr-notes-format-insert" role="group" aria-label="插入">{insert(false)}</div>
    <button type="button" className="elr-notes-more" popoverTarget={menuId} aria-haspopup="dialog"
      onMouseDown={(event) => event.preventDefault()}>更多格式</button>
    <div className="elr-notes-popover elr-notes-more-formats" id={menuId} ref={menu} popover="auto" role="dialog" aria-label="更多格式">
      <div className="elr-notes-format-options elr-notes-menu-history" role="group" aria-label="撤销与重做">{history(true)}</div>
      <div className="elr-notes-format-options" role="group" aria-label="文字格式">
        <div className="elr-notes-menu-text-style">{textStyle(true)}</div>
        {textExtras(true)}
      </div>
      <div className="elr-notes-format-options" role="group" aria-label="段落与缩进">
        <div className="elr-notes-menu-paragraph">{paragraph(true)}</div>
        {indentTools(true)}
      </div>
      <div className="elr-notes-format-options elr-notes-menu-lists" role="group" aria-label="列表">{lists(true)}</div>
      <div className="elr-notes-format-options elr-notes-menu-insert" role="group" aria-label="插入">{insert(true)}</div>
    </div>
    <span className="elr-notes-size-probe" ref={sizeProbe} aria-hidden="true" />
  </div>;
}

export default function NoteEditor({ notes, record, page, canLocate, onSource, global, onMembership, onDelete, onBack,
  resumeRef, initialEditing = false, focusTitle, onTitleFocus }) {
  const [initial] = useState(() => {
    const restored = restoreNote(record);
    return { ...restored, body: inlineNoteImages(restored.body) };
  });
  const bodyRef = useRef(initial.body);
  const [title, setTitle] = useState(initial.title);
  const [linkedPage, setLinkedPage] = useState(initial.page);
  const [isEditing, setIsEditing] = useState(initialEditing);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [exported, setExported] = useState(false);
  const [linkAddress, setLinkAddress] = useState(null);
  const fileInput = useRef(null);
  const actionId = useId();
  const actionMenu = useRef(null);
  const cancelDelete = useRef(null);
  const titleRef = useRef(null);
  const contentRef = useRef(null);
  const inputSurface = useRef(null);
  const [, redraw] = useState(0);
  const composing = useRef(false);
  const insertingImages = useRef(false);
  const updateBody = (body) => {
    bodyRef.current = body;
    stageNote(notes, record, { body });
  };
  const noteExtensions = useMemo(() => [...extensions,
    NoteImage.configure({ noteId: record.id, load: (id) => notes.imageData(record.id, id) })], [notes, record.id]);
  const editor = useEditor({
    extensions: noteExtensions,
    content: initial.body, editable: isEditing, shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { role: 'textbox', 'aria-label': '笔记正文', 'aria-multiline': 'true',
        'data-placeholder': '在这里写下笔记…', spellcheck: 'false' },
      transformPastedHTML: sanitizePaste,
      handlePaste(view, event) {
        if (!view.editable) return false;
        const files = pastedImages(event.clipboardData);
        if (!files.length) return false;
        event.preventDefault();
        insertImages(files);
        return true;
      },
      handleTextInput(view, _from, _to, text) {
        if (!view.editable) return false;
        const { selection } = view.state;
        if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'noteImage') return false;
        const insertAt = selection.to;
        const tr = view.state.tr.insertText(text, insertAt, insertAt);
        tr.setSelection(TextSelection.create(tr.doc, insertAt + text.length));
        view.dispatch(tr.scrollIntoView());
        return true;
      },
      handleKeyDown(view, event) {
        if (!view.editable || event.isComposing || event.keyCode === 229) return false;
        const { selection } = view.state;
        if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'noteImage') return false;
        if (event.key !== 'Enter') return false;
        event.preventDefault();
        const insertAt = event.shiftKey ? selection.from : selection.to;
        const tr = view.state.tr.split(insertAt);
        tr.setSelection(TextSelection.create(tr.doc, insertAt + 2));
        view.dispatch(tr.scrollIntoView());
        return true;
      },
      handleDOMEvents: {
        click(view, event) {
          const link = event.target.closest?.('a');
          if (!link) return false;
          event.preventDefault();
          const href = noteLink(link.getAttribute('href'));
          if (href && (!view.editable || event.ctrlKey || event.metaKey)) {
            window.reader.openLink(href).catch(() => setIssue('无法打开链接。'));
          }
          return true;
        },
        compositionstart: () => { composing.current = true; return false; },
        compositionend: (view) => {
          composing.current = false;
          queueMicrotask(() => { if (!view.isDestroyed) updateBody(view.state.doc.toJSON()); });
          return false;
        },
      },
    },
    onUpdate: ({ editor: value, transaction }) => {
      if (!composing.current && transaction.docChanged) updateBody(value.getJSON());
    },
  });
  useLayoutEffect(() => {
    if (editor && editor.isEditable !== isEditing) editor.setEditable(isEditing, false);
  }, [editor, isEditing]);
  useEffect(() => subscribeNotes(() => redraw((value) => value + 1)), []);
  useEffect(() => () => { void flushNote(notes, record.id).catch(() => {}); }, [notes, record.id]);
  useEffect(() => { if (confirming) cancelDelete.current?.focus(); }, [confirming]);
  const clearInputSurface = () => {
    inputSurface.current?.removeAttribute('data-elr-note-input');
    inputSurface.current = null;
  };
  useLayoutEffect(() => () => inputSurface.current?.removeAttribute('data-elr-note-input'), []);
  useLayoutEffect(() => {
    if (!focusTitle || !isEditing) return;
    titleRef.current?.focus({ preventScroll: true });
    onTitleFocus(false);
  }, [focusTitle, isEditing, onTitleFocus]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!editor || !content) return;
    const resume = resumeRef.current;
    if (resume?.id === record.id) {
      try {
        const selection = Selection.fromJSON(editor.state.doc, resume.selection);
        editor.view.dispatch(editor.state.tr.setSelection(selection).setMeta('skipTrailingNode', true));
      } catch {
        // The note may have been edited elsewhere while its view was closed.
      }
      content.scrollTop = resume.scrollTop;
    }
    let scrollTop = content.scrollTop;
    const rememberScroll = () => { scrollTop = content.scrollTop; };
    content.addEventListener('scroll', rememberScroll, { passive: true });
    return () => {
      content.removeEventListener('scroll', rememberScroll);
      if (!editor.isDestroyed) resumeRef.current = { id: record.id, scrollTop, selection: editor.state.selection.toJSON() };
    };
  }, [editor, record.id, resumeRef]);
  const draft = noteDraft(record.id);
  async function perform(action) {
    setBusy(true);
    setIssue('');
    try { await action(); } catch (error) { setIssue(error.message); } finally { setBusy(false); }
  }
  const flush = () => flushNote(notes, record.id);
  async function insertImageFile(file) {
    if (!imageTypes.includes(file.type)) throw new Error('请选择 PNG、JPEG、GIF 或 WebP 图片。');
    if (file.size > 8 * 1024 * 1024) throw new Error('图片不能超过 8 MiB。');
    const encoded = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('无法读取图片。'));
      reader.readAsDataURL(file);
    });
    if (editor.isDestroyed || !editor.isEditable) return;
    const id = await notes.addImage(record.id, encoded);
    noteImages.put(record.id + ':' + id, 'data:' + file.type + ';base64,' + encoded);
    if (!editor.isDestroyed && editor.isEditable) {
      editor.chain().focus().insertContent({ type: 'noteImage', attrs: { id, alt: file.name || '粘贴的图片' } }).run();
    }
  }
  function insertImages(files) {
    if (!editor?.isEditable || insertingImages.current) return;
    insertingImages.current = true;
    void perform(async () => {
      try { for (const file of files) await insertImageFile(file); }
      finally { insertingImages.current = false; }
    });
  }
  return <section className={'elr-notes-detail' + (isEditing ? '' : ' is-reading')}
    onFocusCapture={(event) => {
      if (!event.target.matches(noteInputSelector)) return;
      const surface = event.currentTarget.closest(noteSurfaceSelector);
      if (surface && inputSurface.current !== surface) {
        clearInputSurface();
        inputSurface.current = surface;
        surface.setAttribute('data-elr-note-input', '');
      }
    }}
    onBlurCapture={(event) => {
      if (event.relatedTarget?.matches?.(noteInputSelector) && event.currentTarget.contains(event.relatedTarget)) return;
      clearInputSurface();
    }}
    onKeyDownCapture={(event) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    const openMenu = Array.from(event.currentTarget.querySelectorAll('.elr-notes-popover:popover-open')).at(-1);
    if (!openMenu && (!isEditing || !event.target.closest('.tiptap'))) return;
    event.preventDefault();
    event.stopPropagation();
    if (openMenu) openMenu.hidePopover();
    else titleRef.current?.focus({ preventScroll: true });
  }}>
    <header className="elr-notes-header">
      <div className="elr-notes-actions">
        <button type="button" className="elr-notes-back elr-notes-back-icon" aria-label="返回列表" title="返回列表" onClick={onBack}>‹</button>
        <div className="elr-notes-context">
          <span className="elr-notes-context-title" title={title || '未命名笔记'}>{title || '未命名笔记'}</span>
          <span className="elr-notes-status" role="status" title={issue || draft?.error || undefined}>
            {draft?.error ? '保存失败' : draft ? '保存中…' : exported ? 'Markdown 已导出' : '已保存'}
          </span>
        </div>
        {record.paper && (record.inGlobal
          ? (!global && <span className="elr-notes-membership">已加入全局</span>)
          : <button type="button" className="elr-notes-accent" disabled={busy}
            onClick={() => perform(async () => { await flush(); await onMembership(record.id, true); })}>加入全局</button>)}
        <button type="button" className="elr-notes-accent" disabled={busy || !editor} onClick={() => {
          if (!isEditing) { setIsEditing(true); return; }
          void perform(async () => {
            await flush();
            setLinkAddress(null);
            setIsEditing(false);
            clearInputSurface();
          });
        }}>{isEditing ? '完成' : '编辑'}</button>
        <button type="button" className="elr-notes-actions-trigger" aria-label="笔记操作" title="笔记操作"
          popoverTarget={actionId} aria-haspopup="dialog" onClick={() => { setConfirming(false); setExported(false); }}>⋯</button>
        <div id={actionId} ref={actionMenu} className="elr-notes-popover elr-notes-action-menu"
          popover="auto" role="dialog" aria-label="笔记操作">
          {confirming ? <>
            <p>{record.paper && record.inGlobal ? '这条笔记会从本文和全局同时删除。' : '删除这条笔记？'}</p>
            <div className="elr-notes-confirm">
              <button type="button" ref={cancelDelete} onClick={() => setConfirming(false)}>取消</button>
              <button type="button" className="elr-notes-danger" disabled={busy} onClick={() => perform(() => onDelete(record.id))}>确认删除</button>
            </div>
          </> : <>
            <button type="button" disabled={busy || !editor} onClick={() => {
              actionMenu.current?.hidePopover();
              void perform(async () => {
                await flush();
                const markdown = noteMarkdown({ title, paperTitle: record.paperTitle, page: linkedPage, body: bodyRef.current });
                setExported(await notes.exportMarkdown(title, markdown, record.id));
              });
            }}>导出 Markdown</button>
            {record.paper && Boolean(record.inGlobal) && <button type="button" disabled={busy} onClick={() => perform(async () => {
              await flush();
              await onMembership(record.id, false);
              actionMenu.current?.hidePopover();
            })}>移出全局</button>}
            <button type="button" className="elr-notes-danger" disabled={busy} onClick={() => setConfirming(true)}>删除笔记</button>
          </>}
        </div>
      </div>
      <div className="elr-notes-editor-issue-slot">{(issue || draft?.error) && <div className="elr-notes-editor-issue" role="alert">
        <span>{issue || draft.error}</span>
        {draft?.error && <button type="button" disabled={busy} onClick={() => perform(flush)}>重试</button>}
      </div>}</div>
    </header>
    {isEditing && <Toolbar editor={editor} onImage={() => fileInput.current?.click()}
      onLink={() => setLinkAddress(editor.getAttributes('link').href || '')} />}
    {isEditing && <input ref={fileInput} type="file" accept={imageTypes.join(',')} hidden
      onChange={(event) => {
        const file = event.target.files[0];
        event.target.value = '';
        if (file) insertImages([file]);
      }} />}
    {isEditing && linkAddress !== null && <form className="elr-note-link-form" aria-label="笔记链接" onSubmit={(event) => {
      event.preventDefault();
      const href = noteLink(linkAddress.trim());
      if (!href) { setIssue('请输入有效的 HTTP 或 HTTPS 链接。'); return; }
      const selection = editor.state.selection;
      const link = { type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] };
      const chain = editor.chain().focus();
      if (editor.isActive('link')) chain.extendMarkRange('link').setLink({ href }).run();
      else if (selection instanceof NodeSelection) {
        chain.insertContentAt(selection.to, selection.node.isInline ? link : { type: 'paragraph', content: [link] }).run();
      } else if (!selection.empty) chain.setLink({ href }).run();
      else chain.insertContent(link).run();
      setIssue('');
      setLinkAddress(null);
    }}>
      <input autoFocus aria-label="链接地址" value={linkAddress} onChange={(event) => setLinkAddress(event.target.value)} />
      <button type="submit">保存链接</button>
      {editor.isActive('link') && <button type="button" onClick={() => {
        editor.chain().focus().extendMarkRange('link').unsetLink().run();
        setIssue('');
        setLinkAddress(null);
      }}>移除链接</button>}
      <button type="button" onClick={() => { setLinkAddress(null); editor.commands.focus(); }}>取消</button>
    </form>}
    <div className="elr-notes-content" ref={contentRef}>
      <div className="elr-notes-document">
        {isEditing ? <textarea ref={titleRef} className="elr-notes-title" rows={1} maxLength={200} aria-label="笔记标题" placeholder="输入笔记标题" value={title}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            editor?.commands.focus('start');
          }}
          onChange={(event) => {
            const next = event.target.value.replace(/[\r\n]+/g, ' ');
            setTitle(next);
            stageNote(notes, record, { title: next });
          }} /> : <h2 className="elr-notes-title">{title.trim() || '未命名笔记'}</h2>}
        {record.paper && <div className="elr-notes-source">
          <button type="button" className="elr-notes-source-link" disabled={busy} title={record.paperTitle}
            onClick={() => perform(async () => { await flush(); await onSource({ ...record, page: linkedPage }); })}>
            <span>{record.paperTitle}</span>{linkedPage && <span className="elr-notes-page">第 {linkedPage} 页</span>}
          </button>
          {isEditing && canLocate && <button type="button" className="elr-notes-link-page" onClick={() => {
            const next = linkedPage === page ? null : page;
            setLinkedPage(next);
            stageNote(notes, record, { page: next });
          }}>{linkedPage === page ? '取消关联' : '关联当前页'}</button>}
        </div>}
        <EditorContent editor={editor} className="elr-notes-body-editor" />
      </div>
    </div>
  </section>;
}
