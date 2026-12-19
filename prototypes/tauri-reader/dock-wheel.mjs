const PREVIEW_CARD_SELECTOR = '.preview-card-frame[data-card]';
const PREVIEW_FLOATING_SELECTOR = '[data-floating="true"]';
const PREVIEW_PROTECTED_SELECTOR = [
  'input',
  'textarea',
  'select',
  'option',
  '[contenteditable]:not([contenteditable="false"])',
  '[popover]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="dialog"]',
  'dialog',
  '.preview-resize-handle',
  '.preview-annotation-popover',
  '.preview-selection-tools',
  '.preview-manage-cards',
  '.preview-card-context',
].join(',');

export const PREVIEW_DOCK_SELECTORS = Object.freeze({
  card: PREVIEW_CARD_SELECTOR,
  floating: PREVIEW_FLOATING_SELECTOR,
  protected: PREVIEW_PROTECTED_SELECTOR,
});

export const FORMAL_DOCK_SELECTORS = Object.freeze({
  card: '[data-elr-docked-card]',
  floating: '[data-elr-floating-card], .elr-floating-card',
  protected: [
    'input',
    'textarea',
    'select',
    'option',
    '[contenteditable]:not([contenteditable="false"])',
    '[popover]',
    '[role="menu"]',
    '[role="listbox"]',
    '[role="dialog"]',
    'dialog',
    '.elr-detail-navigation',
    '.elr-detail-content',
    '.elr-notes',
    '.elr-notes-title',
    '.elr-card-rz',
    '.elr-rz',
    '.elr-card-menu',
    '.elr-notes-popover',
    '.elr-notes-picker',
  ].join(','),
});

const DRAG_SELECTOR = [
  '.preview-card-ghost',
  '.preview-card-resize-box',
  '.elr-drag-ghost',
  '.elr-card-drag-shell',
  '#elr-floating-lift-layer',
  '.is-resizing-edge',
].join(',');
const VERTICAL_OVERFLOW = new Set(['auto', 'scroll', 'overlay']);

function isElement(node) {
  return Boolean(node) && node.nodeType === 1;
}

function matchesSelector(node, selector) {
  return typeof node?.matches === 'function' && node.matches(selector);
}

function defaultReadStyle(node) {
  const view = node?.ownerDocument?.defaultView
    || (typeof globalThis.getComputedStyle === 'function' ? globalThis : null);
  return view?.getComputedStyle ? view.getComputedStyle(node) : null;
}

function eventPath(event) {
  if (typeof event?.composedPath === 'function') {
    const path = event.composedPath();
    if (Array.isArray(path) && path.length) return path;
  }
  const path = [];
  let node = event?.target;
  while (node) {
    path.push(node);
    node = node.parentNode || null;
  }
  return path;
}

function isDragging(strip) {
  const doc = strip?.ownerDocument;
  if (!doc) return false;
  if (doc.body?.classList?.contains?.('elr-card-dragging')) return true;
  if (typeof doc.querySelector !== 'function') return false;
  try { return Boolean(doc.querySelector(DRAG_SELECTOR)); }
  catch { return false; }
}

export function shouldIgnoreWheel(event) {
  if (!event) return true;
  if (event.defaultPrevented || event.cancelable === false) return true;
  if (event.ctrlKey || event.metaKey || event.shiftKey) return true;
  if ((event.deltaX ?? 0) !== 0) return true;
  const deltaY = event.deltaY;
  return !Number.isFinite(deltaY) || deltaY === 0;
}

export function hasVerticalScroller(path, strip, readStyle = defaultReadStyle) {
  if (!Array.isArray(path) || !strip) return false;
  const stripIndex = path.indexOf(strip);
  if (stripIndex < 0) return false;
  for (let index = 0; index < stripIndex; index += 1) {
    const node = path[index];
    if (!isElement(node)) continue;
    if (!(Number(node.scrollHeight) > Number(node.clientHeight) + 1)) continue;
    if (!(Number(node.clientHeight) > 0)) continue;
    const overflowY = readStyle(node)?.overflowY;
    if (VERTICAL_OVERFLOW.has(overflowY)) return true;
  }
  return false;
}

export function wheelDistance(event, viewport) {
  const deltaY = Number(event?.deltaY);
  if (!Number.isFinite(deltaY)) return 0;
  const mode = event?.deltaMode;
  const unit = mode === 1 ? 16 : mode === 2 ? (Number.isFinite(viewport) ? viewport : 0) : 1;
  return deltaY * unit;
}

export function handleDockWheel(event, { strip, dock = 'side', all, readStyle, selectors = PREVIEW_DOCK_SELECTORS } = {}) {
  if (!strip || shouldIgnoreWheel(event)) return false;
  const path = eventPath(event);
  if (!path.length) return false;
  const stripIndex = path.indexOf(strip);
  if (stripIndex < 0) return false;
  if (isDragging(strip)) return false;

  const cardSelector = selectors?.card || PREVIEW_CARD_SELECTOR;
  const floatingSelector = selectors?.floating || PREVIEW_FLOATING_SELECTOR;
  const protectedSelector = selectors?.protected || PREVIEW_PROTECTED_SELECTOR;
  const beforeStrip = path.slice(0, stripIndex);
  for (const node of beforeStrip) {
    if (!isElement(node)) continue;
    if (matchesSelector(node, floatingSelector)) return false;
    if (node.isContentEditable === true || matchesSelector(node, protectedSelector)) return false;
  }

  const bottom = dock === 'bottom';
  const allCards = typeof all === 'boolean' ? all : strip.dataset?.all === 'true';
  const hasCard = beforeStrip.some((node) => isElement(node) && matchesSelector(node, cardSelector));
  if (!bottom && !hasCard) return false;
  if (bottom && !allCards) {
    const verticalOverflow = Number(strip.scrollHeight) - Number(strip.clientHeight);
    if (verticalOverflow > 0) return false;
  }
  if (hasVerticalScroller(path, strip, readStyle)) return false;

  const horizontal = bottom;
  const property = horizontal ? 'scrollLeft' : 'scrollTop';
  const viewport = horizontal ? Number(strip.clientWidth) : Number(strip.clientHeight);
  const range = horizontal
    ? Number(strip.scrollWidth) - Number(strip.clientWidth)
    : Number(strip.scrollHeight) - Number(strip.clientHeight);
  if (!(range > 0)) return false;
  const distance = wheelDistance(event, viewport);
  if (!Number.isFinite(distance) || distance === 0) return false;
  const before = Number(strip[property]) || 0;
  strip[property] = before + distance;
  const after = Number(strip[property]) || 0;
  if (after === before) return false;
  if (typeof event.preventDefault === 'function') event.preventDefault();
  return true;
}
