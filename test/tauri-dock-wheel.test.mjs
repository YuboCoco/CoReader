import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FORMAL_DOCK_SELECTORS, handleDockWheel, hasVerticalScroller, shouldIgnoreWheel, wheelDistance } from '../prototypes/tauri-reader/dock-wheel.mjs';

const ELEMENT_NODE = 1;

function matchesSimple(element, selector) {
  const part = selector.trim();
  if (!part) return false;
  if (['input', 'textarea', 'select', 'option', 'dialog', 'button', 'h3', 'span'].includes(part)) return element.tag === part;
  if (part === '[contenteditable]:not([contenteditable="false"])') {
    return element.attrs.contenteditable !== undefined && element.attrs.contenteditable !== 'false';
  }
  if (part === '.preview-card-frame[data-card]') {
    return element.classes.includes('preview-card-frame') && 'data-card' in element.attrs;
  }
  if (part.startsWith('.')) return element.classes.includes(part.slice(1));
  const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
  if (attr) {
    if (!(attr[1] in element.attrs)) return false;
    return attr[2] === undefined || String(element.attrs[attr[1]]) === attr[2];
  }
  return false;
}

function makeElement(tag = 'div', options = {}) {
  const element = {
    nodeType: ELEMENT_NODE,
    tag,
    classes: options.classes || [],
    attrs: options.attrs || {},
    isContentEditable: options.isContentEditable === true,
    scrollHeight: options.scrollHeight ?? 0,
    clientHeight: options.clientHeight ?? 0,
    scrollWidth: options.scrollWidth ?? 0,
    clientWidth: options.clientWidth ?? 0,
    matches(selector) {
      return selector.split(',').some((part) => matchesSimple(element, part));
    },
  };
  if (options.dataset) element.dataset = options.dataset;
  if (options.ownerDocument) element.ownerDocument = options.ownerDocument;
  return element;
}

function makeStrip({ dock = 'side', all = true, top = 0, left = 0, ...overrides } = {}) {
  const strip = makeElement('div', {
    classes: ['preview-card-grid'],
    attrs: { 'data-all': String(all) },
    dataset: { all: String(all) },
    scrollHeight: dock === 'bottom' ? 300 : 1400,
    clientHeight: dock === 'bottom' ? 300 : 400,
    scrollWidth: dock === 'bottom' ? 1800 : 300,
    clientWidth: dock === 'bottom' ? 500 : 300,
    ...overrides,
  });
  let topValue = top;
  let leftValue = left;
  const writes = { top: 0, left: 0 };
  const maxTop = Math.max(0, strip.scrollHeight - strip.clientHeight);
  const maxLeft = Math.max(0, strip.scrollWidth - strip.clientWidth);
  Object.defineProperty(strip, 'scrollTop', {
    configurable: true,
    get: () => topValue,
    set: (value) => { writes.top += 1; topValue = Math.max(0, Math.min(value, maxTop)); },
  });
  Object.defineProperty(strip, 'scrollLeft', {
    configurable: true,
    get: () => leftValue,
    set: (value) => { writes.left += 1; leftValue = Math.max(0, Math.min(value, maxLeft)); },
  });
  strip.writes = writes;
  return strip;
}

const styleMap = (entries) => (node) => entries.get(node) || { overflowY: 'visible' };

function makeEvent(deltaY, overrides = {}) {
  let prevented = 0;
  return {
    cancelable: true,
    defaultPrevented: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    deltaX: 0,
    deltaY,
    deltaMode: 0,
    target: null,
    composedPath() { return this._path || []; },
    preventDefault() { prevented += 1; this.defaultPrevented = true; },
    get prevented() { return prevented; },
    ...overrides,
  };
}

function cardFrame(options = {}) {
  return makeElement('div', { classes: ['preview-card-frame'], attrs: { 'data-card': 'summary' }, ...options });
}

test('shouldIgnoreWheel ignores handled, uncancelable, modified, horizontal and empty deltas', () => {
  const base = () => makeEvent(100);
  assert.equal(shouldIgnoreWheel(null), true);
  assert.equal(shouldIgnoreWheel(makeEvent(100, { defaultPrevented: true })), true);
  assert.equal(shouldIgnoreWheel(makeEvent(100, { cancelable: false })), true);
  for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey']) {
    assert.equal(shouldIgnoreWheel(makeEvent(100, { [modifier]: true })), true, modifier);
  }
  assert.equal(shouldIgnoreWheel(makeEvent(100, { deltaX: 1 })), true);
  assert.equal(shouldIgnoreWheel(makeEvent(100, { deltaX: -3, ctrlKey: false })), true);
  for (const bad of [0, -0, NaN, Infinity, -Infinity, undefined]) {
    assert.equal(shouldIgnoreWheel(makeEvent(bad)), true, String(bad));
  }
  assert.equal(shouldIgnoreWheel(base()), false);
  assert.equal(shouldIgnoreWheel(makeEvent(-42.5)), false);
});

test('wheelDistance keeps sign and decimals for pixel, line and page modes', () => {
  assert.equal(wheelDistance(makeEvent(12.25), 500), 12.25);
  assert.equal(wheelDistance(makeEvent(-3.5), 500), -3.5);
  assert.equal(wheelDistance(makeEvent(3, { deltaMode: 1 }), 500), 48);
  assert.equal(wheelDistance(makeEvent(-0.5, { deltaMode: 1 }), 500), -8);
  assert.equal(wheelDistance(makeEvent(1.5, { deltaMode: 2 }), 320), 480);
  assert.equal(wheelDistance(makeEvent(2, { deltaMode: 2 }), 320), 640);
  assert.equal(wheelDistance(makeEvent(2, { deltaMode: 2 }), Infinity), 0);
});

test('hasVerticalScroller checks only path ancestors before strip with real vertical overflow', () => {
  const strip = makeStrip();
  const short = makeElement('span');
  const long = makeElement('div', { scrollHeight: 900, clientHeight: 300 });
  const styles = styleMap(new Map([[long, { overflowY: 'auto' }]]));
  assert.equal(hasVerticalScroller([short, long, strip], strip, styles), true);

  const siblingLong = makeElement('div', { scrollHeight: 900, clientHeight: 300 });
  assert.equal(hasVerticalScroller([short, strip], strip, styleMap(new Map([[siblingLong, { overflowY: 'auto' }]]))), false);

  for (const overflowY of ['hidden', 'clip', 'visible']) {
    const map = new Map([[long, { overflowY }]]);
    assert.equal(hasVerticalScroller([short, long, strip], strip, styleMap(map)), false, overflowY);
  }
  for (const overflowY of ['auto', 'scroll', 'overlay']) {
    const map = new Map([[long, { overflowY }]]);
    assert.equal(hasVerticalScroller([short, long, strip], strip, styleMap(map)), true, overflowY);
  }

  const onePx = makeElement('div', { scrollHeight: 301, clientHeight: 300 });
  assert.equal(hasVerticalScroller([onePx, strip], strip, styleMap(new Map([[onePx, { overflowY: 'auto' }]]))), false);
  const twoPx = makeElement('div', { scrollHeight: 302, clientHeight: 300 });
  assert.equal(hasVerticalScroller([twoPx, strip], strip, styleMap(new Map([[twoPx, { overflowY: 'auto' }]]))), true);
  const zeroHeight = makeElement('div', { scrollHeight: 100, clientHeight: 0 });
  assert.equal(hasVerticalScroller([zeroHeight, strip], strip, styleMap(new Map([[zeroHeight, { overflowY: 'auto' }]]))), false);
  const horizontalOnly = makeElement('div', { scrollHeight: 300, clientHeight: 300, scrollWidth: 900, clientWidth: 300 });
  assert.equal(hasVerticalScroller([horizontalOnly, strip], strip, styleMap(new Map([[horizontalOnly, { overflowY: 'auto' }]]))), false);

  assert.equal(hasVerticalScroller([long], strip, styles), false);
  assert.equal(hasVerticalScroller([strip], strip, styleMap(new Map([[strip, { overflowY: 'auto' }]]))), false);
  assert.equal(hasVerticalScroller([long, strip], strip, styleMap(new Map([[strip, { overflowY: 'auto' }]]))), false);
});

test('hasVerticalScroller ignores scroll position and re-reads dynamic sizes', () => {
  const strip = makeStrip();
  const child = makeElement('div', { scrollHeight: 900, clientHeight: 300, scrollTop: 0 });
  const styles = styleMap(new Map([[child, { overflowY: 'auto' }]]));
  assert.equal(hasVerticalScroller([child, strip], strip, styles), true);
  child.scrollTop = 600;
  assert.equal(hasVerticalScroller([child, strip], strip, styles), true);
  child.scrollHeight = 300;
  assert.equal(hasVerticalScroller([child, strip], strip, styles), false);
  child.scrollHeight = 420;
  assert.equal(hasVerticalScroller([child, strip], strip, styles), true);
});

test('side dock forwards wheel from docked card content and writes strip once', () => {
  const strip = makeStrip({ dock: 'side', top: 100 });
  const card = cardFrame();
  const title = makeElement('h3');
  const event = makeEvent(60);
  event._path = [title, card, strip, makeElement('div')];
  event.target = title;
  assert.equal(handleDockWheel(event, { strip, dock: 'side' }), true);
  assert.equal(strip.scrollTop, 160);
  assert.equal(strip.writes.top, 1);
  assert.equal(event.prevented, 1);

  const lineEvent = makeEvent(2, { deltaMode: 1 });
  lineEvent._path = [title, card, strip];
  assert.equal(handleDockWheel(lineEvent, { strip, dock: 'side' }), true);
  assert.equal(strip.scrollTop, 192);
  assert.equal(strip.writes.top, 2);
});

test('side dock keeps gaps native, stops at boundaries, and ignores missing overflow', () => {
  const strip = makeStrip({ dock: 'side', top: 0 });
  const gapEvent = makeEvent(50);
  gapEvent._path = [strip, makeElement('div')];
  assert.equal(handleDockWheel(gapEvent, { strip, dock: 'side' }), false);
  assert.equal(strip.scrollTop, 0);
  assert.equal(gapEvent.prevented, 0);

  const card = cardFrame();
  const boundaryStrip = makeStrip({ dock: 'side', top: 0 });
  const up = makeEvent(-50);
  up._path = [card, boundaryStrip];
  assert.equal(handleDockWheel(up, { strip: boundaryStrip, dock: 'side' }), false);
  assert.equal(boundaryStrip.scrollTop, 0);
  assert.equal(boundaryStrip.writes.top, 1);
  assert.equal(up.prevented, 0);

  const atBottom = makeStrip({ dock: 'side', top: 1000 });
  const down = makeEvent(50);
  down._path = [card, atBottom];
  assert.equal(handleDockWheel(down, { strip: atBottom, dock: 'side' }), false);
  assert.equal(atBottom.scrollTop, 1000);
  assert.equal(down.prevented, 0);

  const noOverflow = makeStrip({ dock: 'side', scrollHeight: 400, clientHeight: 400 });
  const noOverflowEvent = makeEvent(50);
  noOverflowEvent._path = [card, noOverflow];
  assert.equal(handleDockWheel(noOverflowEvent, { strip: noOverflow, dock: 'side' }), false);
  assert.equal(noOverflow.writes.top, 0);
});

test('side dock skips protected controls, floating cards, drag state and inner scrollers', () => {
  const strip = makeStrip({ dock: 'side', top: 20 });
  const card = cardFrame();
  for (const target of [
    makeElement('input'),
    makeElement('textarea'),
    makeElement('select'),
    makeElement('div', { attrs: { contenteditable: 'true' } }),
    makeElement('div', { attrs: { contenteditable: '' } }),
    makeElement('span', { isContentEditable: true }),
    makeElement('div', { attrs: { popover: 'auto' } }),
    makeElement('div', { attrs: { role: 'menu' } }),
    makeElement('div', { classes: ['preview-resize-handle'] }),
  ]) {
    const event = makeEvent(50);
    event._path = [target, card, strip];
    assert.equal(handleDockWheel(event, { strip, dock: 'side' }), false, target.tag + JSON.stringify(target.attrs) + target.classes.join(','));
  }
  assert.equal(strip.writes.top, 0);

  const floating = makeElement('div', { classes: ['preview-card-frame'], attrs: { 'data-card': 'notes', 'data-floating': 'true' } });
  const floatingEvent = makeEvent(50);
  floatingEvent._path = [makeElement('span'), floating, strip];
  assert.equal(handleDockWheel(floatingEvent, { strip, dock: 'side' }), false);

  const draggingDoc = { querySelector: () => ({ className: 'preview-card-ghost' }) };
  const draggingStrip = makeStrip({ dock: 'side', top: 20, ownerDocument: draggingDoc });
  const dragEvent = makeEvent(50);
  dragEvent._path = [card, draggingStrip];
  assert.equal(handleDockWheel(dragEvent, { strip: draggingStrip, dock: 'side' }), false);

  const inner = makeElement('div', { scrollHeight: 900, clientHeight: 300 });
  const styles = styleMap(new Map([[inner, { overflowY: 'auto' }]]));
  const innerEvent = makeEvent(50);
  innerEvent._path = [makeElement('span'), inner, card, strip];
  assert.equal(handleDockWheel(innerEvent, { strip, dock: 'side', readStyle: styles }), false);
  assert.equal(strip.writes.top, 0);
  assert.equal(innerEvent.prevented, 0);
});

test('buttons and a non-dragging grip still forward from docked cards', () => {
  const strip = makeStrip({ dock: 'side', top: 0 });
  const card = cardFrame();
  const button = makeElement('button', { attrs: { 'aria-label': '折叠卡片' } });
  const grip = makeElement('button', { classes: ['preview-card-grip'] });
  const buttonEvent = makeEvent(30);
  buttonEvent._path = [button, card, strip];
  assert.equal(handleDockWheel(buttonEvent, { strip, dock: 'side' }), true);
  assert.equal(strip.scrollTop, 30);
  const gripEvent = makeEvent(30);
  gripEvent._path = [grip, card, strip];
  assert.equal(handleDockWheel(gripEvent, { strip, dock: 'side' }), true);
  assert.equal(strip.scrollTop, 60);
});

test('bottom all-cards dock converts vertical wheel to horizontal scroll for cards, gaps and canvas', () => {
  const strip = makeStrip({ dock: 'bottom', all: true, left: 100 });
  const card = cardFrame();
  const title = makeElement('h3');
  const cardEvent = makeEvent(80);
  cardEvent._path = [title, card, makeElement('div', { classes: ['preview-card-canvas'] }), strip];
  assert.equal(handleDockWheel(cardEvent, { strip, dock: 'bottom', all: true }), true);
  assert.equal(strip.scrollLeft, 180);
  assert.equal(strip.scrollTop, 0);
  assert.equal(strip.writes.left, 1);
  assert.equal(cardEvent.prevented, 1);

  const gapEvent = makeEvent(-40);
  gapEvent._path = [strip];
  assert.equal(handleDockWheel(gapEvent, { strip, dock: 'bottom', all: true }), true);
  assert.equal(strip.scrollLeft, 140);

  const canvasEvent = makeEvent(1, { deltaMode: 2 });
  canvasEvent._path = [makeElement('div', { classes: ['preview-card-canvas'] }), strip];
  assert.equal(handleDockWheel(canvasEvent, { strip, dock: 'bottom', all: true }), true);
  assert.equal(strip.scrollLeft, 640);
});

test('bottom dock keeps floating cards, inner scroll priority and no-overflow boundaries native', () => {
  const strip = makeStrip({ dock: 'bottom', all: true, left: 200 });
  const floating = makeElement('div', { classes: ['preview-card-frame'], attrs: { 'data-card': 'clock', 'data-floating': 'true' } });
  const floatingEvent = makeEvent(50);
  floatingEvent._path = [makeElement('span'), floating, strip];
  assert.equal(handleDockWheel(floatingEvent, { strip, dock: 'bottom', all: true }), false);

  const card = cardFrame();
  const inner = makeElement('div', { scrollHeight: 800, clientHeight: 200 });
  const styles = styleMap(new Map([[inner, { overflowY: 'auto' }]]));
  const innerEvent = makeEvent(50);
  innerEvent._path = [inner, card, strip];
  assert.equal(handleDockWheel(innerEvent, { strip, dock: 'bottom', all: true, readStyle: styles }), false);
  assert.equal(strip.writes.left, 0);
  assert.equal(innerEvent.prevented, 0);

  const boundary = makeStrip({ dock: 'bottom', all: true, left: 1300 });
  const cardEvent = makeEvent(50);
  cardEvent._path = [card, boundary];
  assert.equal(handleDockWheel(cardEvent, { strip: boundary, dock: 'bottom', all: true }), false);
  assert.equal(boundary.scrollLeft, 1300);
  assert.equal(cardEvent.prevented, 0);

  const noOverflow = makeStrip({ dock: 'bottom', all: true, scrollWidth: 500, clientWidth: 500 });
  const noOverflowEvent = makeEvent(50);
  noOverflowEvent._path = [strip];
  assert.equal(handleDockWheel(noOverflowEvent, { strip: noOverflow, dock: 'bottom', all: true }), false);
  assert.equal(noOverflow.writes.left, 0);
});

test('bottom single-card mode preserves vertical overflow and only moves horizontally when needed', () => {
  const verticalStrip = makeStrip({ dock: 'bottom', all: false, scrollWidth: 500, clientWidth: 500, scrollHeight: 900, clientHeight: 300 });
  const card = cardFrame();
  const event = makeEvent(50);
  event._path = [card, verticalStrip];
  assert.equal(handleDockWheel(event, { strip: verticalStrip, dock: 'bottom', all: false }), false);
  assert.equal(verticalStrip.writes.left, 0);
  assert.equal(verticalStrip.writes.top, 0);
  assert.equal(event.prevented, 0);

  const horizontalStrip = makeStrip({ dock: 'bottom', all: false, scrollWidth: 900, clientWidth: 300, scrollHeight: 300, clientHeight: 300 });
  const horizontalEvent = makeEvent(50);
  horizontalEvent._path = [card, horizontalStrip];
  assert.equal(handleDockWheel(horizontalEvent, { strip: horizontalStrip, dock: 'bottom', all: false }), true);
  assert.equal(horizontalStrip.scrollLeft, 50);

  const noOverflow = makeStrip({ dock: 'bottom', all: false, scrollWidth: 300, clientWidth: 300, scrollHeight: 300, clientHeight: 300 });
  const noEvent = makeEvent(50);
  noEvent._path = [card, noOverflow];
  assert.equal(handleDockWheel(noEvent, { strip: noOverflow, dock: 'bottom', all: false }), false);
  assert.equal(noOverflow.writes.left, 0);
});

test('already canceled, missing strip, dynamic layout and invalid events do not write strip', () => {
  const strip = makeStrip({ dock: 'side', top: 0 });
  const card = cardFrame();
  const canceled = makeEvent(50, { defaultPrevented: true });
  canceled._path = [card, strip];
  assert.equal(handleDockWheel(canceled, { strip, dock: 'side' }), false);
  assert.equal(strip.writes.top, 0);

  const elsewhere = makeEvent(50);
  elsewhere._path = [card];
  assert.equal(handleDockWheel(elsewhere, { strip, dock: 'side' }), false);

  const dynamic = makeStrip({ dock: 'side', top: 20 });
  const first = makeEvent(40);
  first._path = [card, dynamic];
  assert.equal(handleDockWheel(first, { strip: dynamic, dock: 'side' }), true);
  assert.equal(dynamic.scrollTop, 60);
  dynamic.scrollHeight = dynamic.clientHeight;
  const second = makeEvent(40);
  second._path = [card, dynamic];
  assert.equal(handleDockWheel(second, { strip: dynamic, dock: 'side' }), false);
  assert.equal(dynamic.scrollTop, 60);
  assert.equal(dynamic.writes.top, 1);
});

function formalStrip({ dock = 'side', top = 0, left = 0, ...overrides } = {}) {
  const strip = makeElement('div', {
    classes: ['elr-side-body', 'elr-feature-grid'],
    attrs: { 'data-columns': '2' },
    dataset: {},
    scrollHeight: dock === 'bottom' ? 420 : 1300,
    clientHeight: dock === 'bottom' ? 420 : 480,
    scrollWidth: dock === 'bottom' ? 1900 : 440,
    clientWidth: dock === 'bottom' ? 900 : 440,
    ...overrides,
  });
  let topValue = top;
  let leftValue = left;
  const writes = { top: 0, left: 0 };
  const maxTop = Math.max(0, strip.scrollHeight - strip.clientHeight);
  const maxLeft = Math.max(0, strip.scrollWidth - strip.clientWidth);
  Object.defineProperty(strip, 'scrollTop', {
    configurable: true,
    get: () => topValue,
    set: (value) => { writes.top += 1; topValue = Math.max(0, Math.min(value, maxTop)); },
  });
  Object.defineProperty(strip, 'scrollLeft', {
    configurable: true,
    get: () => leftValue,
    set: (value) => { writes.left += 1; leftValue = Math.max(0, Math.min(value, maxLeft)); },
  });
  strip.writes = writes;
  return strip;
}

function formalCard(key, options = {}) {
  return makeElement('div', {
    classes: ['elr-sec'],
    attrs: { 'data-elr-docked-card': key },
    ...options,
  });
}

function formalFloating(key) {
  return makeElement('div', {
    classes: ['elr-sec', 'elr-floating-card'],
    attrs: { 'data-elr-floating-card': key },
  });
}

function formalPath(target, card, strip, extra = []) {
  const slot = makeElement('div', { classes: ['elr-dock-slot', 'is-wide'] });
  const row = makeElement('div', { classes: ['elr-dock-row'] });
  const panel = makeElement('div', { classes: ['elr-side-top', 'elr-feature-workspace'] });
  return [target, ...extra, card, slot, row, strip, panel];
}

test('formal side dock scrolls from official docked card titles, buttons and short content', () => {
  const strip = formalStrip({ dock: 'side', top: 80 });
  const card = formalCard('clock');
  const title = makeElement('button', { classes: ['elr-card-drag-grip'], attrs: { 'aria-label': '拖动时钟' } });
  const short = makeElement('div', { classes: ['elr-out', 'elr-summary-output'], scrollHeight: 120, clientHeight: 300 });
  const styles = styleMap(new Map([[short, { overflowY: 'auto' }]]));

  const titleEvent = makeEvent(45);
  titleEvent._path = formalPath(title, card, strip);
  assert.equal(handleDockWheel(titleEvent, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS }), true);
  assert.equal(strip.scrollTop, 125);
  assert.equal(strip.writes.top, 1);
  assert.equal(titleEvent.prevented, 1);

  const shortEvent = makeEvent(2, { deltaMode: 1 });
  shortEvent._path = formalPath(makeElement('span'), card, strip, [short]);
  assert.equal(handleDockWheel(shortEvent, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS, readStyle: styles }), true);
  assert.equal(strip.scrollTop, 157);
  assert.equal(strip.writes.top, 2);

  const gap = makeEvent(30);
  gap._path = [makeElement('div', { classes: ['elr-feature-column'] }), strip, makeElement('div')];
  assert.equal(handleDockWheel(gap, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS }), false);
  assert.equal(strip.scrollTop, 157);
});

test('formal dock ignores floating cards, protected controls, editors and drag state', () => {
  const strip = formalStrip({ dock: 'side', top: 40 });
  const card = formalCard('notes');
  const targets = [
    makeElement('input'),
    makeElement('textarea', { classes: ['elr-sel-edit'] }),
    makeElement('select'),
    makeElement('div', { attrs: { contenteditable: 'true' } }),
    makeElement('div', { classes: ['elr-notes'] }),
    makeElement('textarea', { classes: ['elr-notes-title'] }),
    makeElement('div', { classes: ['elr-detail-content'] }),
    makeElement('div', { classes: ['elr-detail-navigation'] }),
    makeElement('div', { classes: ['elr-card-rz', 'is-right'] }),
    makeElement('div', { classes: ['elr-card-menu'] }),
    makeElement('div', { attrs: { role: 'dialog' } }),
  ];
  for (const target of targets) {
    const event = makeEvent(50);
    event._path = formalPath(target, card, strip);
    assert.equal(handleDockWheel(event, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS }), false,
      target.tag + target.classes.join('.') + JSON.stringify(target.attrs));
  }
  assert.equal(strip.writes.top, 0);

  const floating = formalFloating('summary');
  const floatingEvent = makeEvent(50);
  floatingEvent._path = [makeElement('span'), floating, strip];
  assert.equal(handleDockWheel(floatingEvent, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS }), false);

  const draggingDoc = { querySelector: (selector) => selector.includes('.elr-drag-ghost') ? { className: 'elr-drag-ghost' } : null };
  const draggingStrip = formalStrip({ dock: 'side', top: 40, ownerDocument: draggingDoc });
  const dragEvent = makeEvent(50);
  dragEvent._path = formalPath(makeElement('span'), card, draggingStrip);
  assert.equal(handleDockWheel(dragEvent, { strip: draggingStrip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS }), false);

  const bodyDraggingDoc = { body: { classList: { contains: (name) => name === 'elr-card-dragging' } }, querySelector: () => null };
  const bodyDraggingStrip = formalStrip({ dock: 'side', top: 40, ownerDocument: bodyDraggingDoc });
  const bodyDragEvent = makeEvent(50);
  bodyDragEvent._path = formalPath(makeElement('span'), card, bodyDraggingStrip);
  assert.equal(handleDockWheel(bodyDragEvent, { strip: bodyDraggingStrip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS }), false);
});

test('formal long card scrollers keep wheel priority even at boundaries', () => {
  const strip = formalStrip({ dock: 'side', top: 60 });
  const card = formalCard('ambient');
  const feed = makeElement('div', { classes: ['elr-out', 'elr-agent-feed'], scrollHeight: 1800, clientHeight: 300 });
  const styles = styleMap(new Map([[feed, { overflowY: 'auto' }]]));
  const inner = makeElement('span');
  for (const scrollTop of [0, 700, 1500]) {
    feed.scrollTop = scrollTop;
    const event = makeEvent(90);
    event._path = formalPath(inner, card, strip, [feed]);
    assert.equal(handleDockWheel(event, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS, readStyle: styles }), false);
    assert.equal(strip.scrollTop, 60);
    assert.equal(event.prevented, 0);
  }

  // A long sibling does not affect a title outside the scroller, and a short
  // child inside the same card still forwards.
  const titleEvent = makeEvent(30);
  titleEvent._path = formalPath(makeElement('span'), card, strip);
  assert.equal(handleDockWheel(titleEvent, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS, readStyle: styles }), true);
  assert.equal(strip.scrollTop, 90);

  feed.scrollHeight = feed.clientHeight;
  const shortInner = makeEvent(30);
  shortInner._path = formalPath(inner, card, strip, [feed]);
  assert.equal(handleDockWheel(shortInner, { strip, dock: 'side', selectors: FORMAL_DOCK_SELECTORS, readStyle: styles }), true);
  assert.equal(strip.scrollTop, 120);
  assert.equal(strip.writes.top, 2);
});

test('formal bottom dock converts vertical wheel to horizontal across cards and gaps', () => {
  const strip = formalStrip({ dock: 'bottom', all: true, left: 120 });
  const card = formalCard('summary');
  const title = makeElement('span', { classes: ['elr-card-label'] });
  const cardEvent = makeEvent(70);
  cardEvent._path = formalPath(title, card, strip);
  assert.equal(handleDockWheel(cardEvent, { strip, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS }), true);
  assert.equal(strip.scrollLeft, 190);
  assert.equal(strip.scrollTop, 0);
  assert.equal(strip.writes.left, 1);
  assert.equal(strip.writes.top, 0);
  assert.equal(cardEvent.prevented, 1);

  const gap = makeEvent(-50);
  gap._path = [strip, makeElement('div', { classes: ['elr-side-top'] })];
  assert.equal(handleDockWheel(gap, { strip, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS }), true);
  assert.equal(strip.scrollLeft, 140);

  const canvas = makeEvent(1, { deltaMode: 2 });
  canvas._path = [makeElement('div', { classes: ['elr-feature-column'] }), strip, makeElement('div')];
  assert.equal(handleDockWheel(canvas, { strip, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS }), true);
  assert.equal(strip.scrollLeft, 1000);

  const ambientGrid = makeElement('div', { classes: ['elr-ambient-grid'], scrollHeight: 900, clientHeight: 260 });
  const innerStyles = styleMap(new Map([[ambientGrid, { overflowY: 'auto' }]]));
  const innerEvent = makeEvent(80);
  innerEvent._path = formalPath(makeElement('button'), formalCard('ambient'), strip, [ambientGrid]);
  assert.equal(handleDockWheel(innerEvent, { strip, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS, readStyle: innerStyles }), false);
  assert.equal(strip.scrollLeft, 1000);

  const floatingEvent = makeEvent(80);
  floatingEvent._path = [makeElement('span'), formalFloating('summary'), strip];
  assert.equal(handleDockWheel(floatingEvent, { strip, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS }), false);

  const atEnd = formalStrip({ dock: 'bottom', all: true, left: 1000 });
  const boundary = makeEvent(60);
  boundary._path = formalPath(makeElement('span'), card, atEnd);
  assert.equal(handleDockWheel(boundary, { strip: atEnd, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS }), false);
  assert.equal(atEnd.scrollLeft, 1000);
  assert.equal(boundary.prevented, 0);

  const noOverflow = formalStrip({ dock: 'bottom', all: true, scrollWidth: 900, clientWidth: 900 });
  const none = makeEvent(60);
  none._path = formalPath(makeElement('span'), card, noOverflow);
  assert.equal(handleDockWheel(none, { strip: noOverflow, dock: 'bottom', all: true, selectors: FORMAL_DOCK_SELECTORS }), false);
  assert.equal(noOverflow.writes.left, 0);
});

test('formal reader effect uses dock-wheel selectors once and keeps showScrollbar cleanup', () => {
  const source = readFileSync(new URL('../src/renderer/reader-view.js', import.meta.url), 'utf8');
  assert.match(source, /import \{ FORMAL_DOCK_SELECTORS, handleDockWheel \} from '\.\.\/\.\.\/prototypes\/tauri-reader\/dock-wheel\.mjs'/);
  const start = source.indexOf('const scrollAcross = (event) => handleDockWheel(event, {');
  assert.ok(start > 0);
  const block = source.slice(start, source.indexOf('}, [dock, hasPaper]);', start));
  assert.match(block, /dock: dock === 'bottom' \? 'bottom' : 'side'/);
  assert.match(block, /selectors: FORMAL_DOCK_SELECTORS/);
  assert.match(block, /strip\.addEventListener\('scroll', showScrollbar, \{ capture: true, passive: true \}\)/);
  assert.match(block, /return \(\) => \{/);
  assert.equal((block.match(/panel\.addEventListener\('wheel', scrollAcross, \{ passive: false \}\)/g) || []).length, 1);
  assert.equal((block.match(/panel\.removeEventListener\('wheel', scrollAcross\)/g) || []).length, 1);
  assert.doesNotMatch(block, /preview-card-grid|data-all|\.preview-card-frame/);
});
