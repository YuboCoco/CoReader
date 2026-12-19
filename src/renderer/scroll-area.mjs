/** Explicit formal-renderer ownership. Editors, feedback slots and native pickers stay native. */
export const scrollSelectors = {
  core: [
    '.elr-feature-grid', '.elr-floating-card .elr-card-content', '.elr-card-drawer',
    '.elr-recent-list', '.elr-marks-list', '.elr-out', '.elr-summary-sections',
    '.elr-summary-reading', '.elr-summary-output', '.elr-figure-list', '.elr-analysis-body',
    '.elr-figure-out', '.elr-detail-content', '.elr-visual-body', '.elr-visual-queue',
    '.elr-formula-body', '.elr-selection-content', '.elr-sel-text', '.elr-terms-rail',
    '.elr-terms-text', '.elr-notes-list', '.elr-agent-feed', '.elr-agent-activity-content',
    '.elr-agent-quotes', '.pl-folders', '.pl-results', '.pl-details-fields',
    '.pl-selected-tags', '.pl-abstract-translation', '.pl-reading-sidebar', '.pl-activity-detail ul', '.pl-calendar-memo-list', '.model-center-pane', '.elr-settings-panel',
    '.bing-wallpaper-grid', '.elr-ambient-cats', '.elr-ambient-grid', '.elr-ambient-presets',
  ],
  surfaces: [
    '.elr-popup-result-box', '.elr-note-preview-card', '.pl-dialog-body', '.connection-detail-body',
    '.update-notes-box', '.elr-album-picker-grid', '.elr-tour-card',
  ],
  menus: [
    '.elr-notes-popover', '.elr-agent-reasoning-menu', '.elr-agent-model-list',
    '.elr-translation-model-options', '.pl-tag-listbox', '.elr-card-menu', '.elr-reader-options', '.elr-zoom-menu',
  ],
  reading: [
    '.elr-pdf-container', '.elr-pdf-outline nav', '.elr-parallel-scroll', '.elr-parallel-hidden',
  ],
  wide: [
    '.elr-table-wrap', '.elr-agent-answer table', '.elr-markdown pre', '.tiptap pre',
    '.elr-math-block', '.katex-display',
  ],
};

const selectors = Object.values(scrollSelectors).flat().join(',');
const menuSelector = scrollSelectors.menus.join(',');
const wideSelector = scrollSelectors.wide.join(',');
const localSurface = 'dialog[open],:popover-open,.elr-floating-card,.elr-pdf-wrap,.elr-side-top,.elr-settings-panel,' +
  '.elr-outline-layer,.elr-popup,.elr-formula-card,.elr-note-bubble';
const nativeEditor = 'textarea,select,[contenteditable]:not([contenteditable="false"])';

const scrollable = /^(auto|scroll|overlay)$/;
const sources = new WeakMap();
const controllers = new WeakMap();
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function thumbGeometry(track, viewport, content, offset, length) {
  if (track < 14 || content - viewport <= 1) return null;
  const cap = track * .4;
  const target = clamp(track * viewport / content, Math.min(32, cap), cap);
  const size = clamp(length ?? target, 0, track - 1);
  return { target, size, offset: (track - size) * clamp(offset / (content - viewport), 0, 1) };
}

export const BAR_HOVER_WIDTH = 16;
export const LANDMARK_HOVER_WIDTH = 52;

export function isVerticalScrollHovered(bounds, point, { onMark = false, keepMarksOpen = false } = {}) {
  if (onMark) return true;
  if (!point || !bounds || bounds.right <= bounds.left || bounds.bottom <= bounds.top) return false;
  const width = keepMarksOpen ? LANDMARK_HOVER_WIDTH : BAR_HOVER_WIDTH;
  return point.y >= bounds.top && point.y <= bounds.bottom
    && point.x >= bounds.right - width && point.x <= bounds.right;
}

export function barVisible({ classic, hover, drag, paging, lastActivity }, now) {
  return classic || hover || drag || paging || now - lastActivity < 800;
}

export function stickyTableEdge(top, bottom, viewportTop, viewportBottom) {
  const edge = viewportBottom - 2;
  return bottom - top > viewportBottom - viewportTop && top + 11 < edge &&
    bottom > viewportBottom && bottom > viewportTop ? edge : null;
}

export function findPreview(raw, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  let from = Math.max(0, start - 30);
  let to = Math.min(raw.length, end + 44);
  if (from && /\w/.test(raw[from - 1]) && /\w/.test(raw[from])) {
    const gap = raw.slice(from, start).search(/\s/);
    if (gap >= 0) from += gap + 1;
  }
  if (to < raw.length && /\w/.test(raw[to - 1]) && /\w/.test(raw[to])) {
    const gap = raw.slice(end, to).search(/\s\S*$/);
    if (gap >= 0) to = end + gap;
  }
  return { before: (from ? '…' : '') + raw.slice(from, start),
    text: raw.slice(start, end), after: raw.slice(end, to) + (to < raw.length ? '…' : '') };
}

export function groupAt(groups, position) {
  return (groups.findLast(group => group.offset <= position) || groups[0])?.label || '';
}

/** Registers real landmarks on the retained scrolling node. Reads run inside the shared frame. */
export function setScrollMarkers(node, source) {
  if (!node) return () => {};
  sources.set(node, source);
  controllers.get(node)?.invalidate(true);
  return () => {
    if (sources.get(node) !== source) return;
    sources.delete(node);
    controllers.get(node)?.invalidate(true);
  };
}

function measureClassic(doc) {
  const probe = doc.createElement('div');
  probe.className = 'co-scroll-probe';
  doc.body.append(probe);
  const width = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return width;
}

function createNode(doc, name, parent) {
  const node = doc.createElement('div');
  node.className = name;
  node.setAttribute('aria-hidden', 'true');
  parent?.append(node);
  return node;
}

function intersects(rect, clip) {
  return { left: Math.max(rect.left, clip.left), right: Math.min(rect.right, clip.right),
    top: Math.max(rect.top, clip.top), bottom: Math.min(rect.bottom, clip.bottom) };
}

function visibleBox(node, bounds, win, includeSelf = false) {
  let clip = intersects(bounds, { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight });
  for (let parent = includeSelf ? node : node.parentElement; parent && parent !== node.ownerDocument.body; parent = parent.parentElement) {
    if (parent.matches(':popover-open,dialog[open]')) return clip;
    const style = win.getComputedStyle(parent);
    const x = style.overflowX !== 'visible';
    const y = style.overflowY !== 'visible';
    if (!x && !y) continue;
    const b = parent.getBoundingClientRect();
    clip = intersects(clip, { left: x ? b.left + parent.clientLeft : -Infinity,
      right: x ? b.left + parent.clientLeft + parent.clientWidth : Infinity,
      top: y ? b.top + parent.clientTop : -Infinity,
      bottom: y ? b.top + parent.clientTop + parent.clientHeight : Infinity });
  }
  return clip;
}

function readLandmarks(state, box) {
  const { node } = state;
  const source = sources.get(node);
  if (source) return source.read(node, box);
  if (!node.matches('.elr-agent-feed,.elr-summary-output,.elr-summary-reading')) return null;
  const agent = node.matches('.elr-agent-feed');
  const targets = node.querySelectorAll(agent ? '[data-scroll-turn]' : 'h2,h3,h4,h5,h6');
  const entries = [...targets].filter(target => target.getClientRects().length).map(target => {
    const title = agent ? target.querySelector('.elr-agent-question')?.textContent : target.textContent;
    const answer = agent ? target.querySelector('.elr-agent-answer .elr-markdown,.elr-agent-stream') : target.nextElementSibling;
    const text = answer?.textContent?.trim() || '';
    const sentence = text.slice(0, 145).match(/^.{40,}?[。！？.!?](?:\s|$|(?<=[。！？]))/u)?.[0];
    const rows = agent && answer?.querySelector('table')?.tBodies[0]?.rows.length;
    return { offset: target.getBoundingClientRect().top - box.top + node.scrollTop,
      title, preview: sentence || text.slice(0, 125), detail: rows ? rows + ' 行表格' : '' };
  });
  return { entries, activate(entry) {
    node.dispatchEvent(new Event('co-scroll-landmark'));
    node.scrollTop = entry.offset - 24;
  } };
}

function groupMarkers(entries, scale, track, current) {
  const clusters = [];
  for (const [index, entry] of entries.entries()) {
    const y = clamp(entry.offset / scale, 0, 1) * Math.max(0, track - 4);
    const previous = clusters.at(-1);
    if (previous && y - previous.y < 6) {
      if (current === index) Object.assign(previous, { entry, index });
    } else clusters.push({ y, entry, index });
  }
  return clusters;
}

function applyPopup(popup, title, preview, match, detail) {
  popup.replaceChildren();
  if (title) {
    const label = popup.ownerDocument.createElement('strong');
    label.textContent = title;
    popup.append(label);
  }
  if (!match) {
    if (detail) {
      const label = popup.ownerDocument.createElement('small');
      label.textContent = detail;
      popup.append(label);
    }
    if (preview) popup.append(preview);
    return;
  }
  popup.append(match.before);
  const mark = popup.ownerDocument.createElement('mark');
  mark.textContent = match.text;
  popup.append(mark, match.after);
}

/** One on-demand scheduler per window. Only the listed scrollers can hide a native bar. */
export function mountScrollAreas(root, { measure = measureClassic } = {}) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const media = {
    forced: win.matchMedia('(forced-colors: active)'),
    touch: win.matchMedia('(hover: none) and (pointer: coarse)'),
    reduced: win.matchMedia('(prefers-reduced-motion: reduce)'),
  };
  const abort = new AbortController();
  const { signal } = abort;
  const states = new Map();
  const layers = new Map();
  const dirty = new Set();
  const observed = new Map();
  let frame = 0;
  let timer = 0;
  let expiry = Infinity;
  let classic = false;
  let drag = null;
  let paging = null;
  let previous = 0;
  let pointer = null;
  const now = () => win.performance.now();
  const available = () => !media.forced.matches && !media.touch.matches;
  const request = () => { if (!frame) frame = win.requestAnimationFrame(render); };
  const invalidate = (state, content = false) => {
    if (!states.has(state.node)) return;
    if (content) state.contentDirty = true;
    dirty.add(state);
    request();
  };
  const all = (content = false) => states.forEach(state => invalidate(state, content));
  const mode = () => {
    classic = measure(doc) > 0;
    all();
  };

  const size = new win.ResizeObserver(entries => {
    for (const { target } of entries) {
      for (const state of observed.get(target) || []) invalidate(state, true);
    }
  });
  function observe(state, target) {
    let owners = observed.get(target);
    if (!owners) {
      observed.set(target, owners = new Set());
      size.observe(target);
    }
    owners.add(state);
  }
  function unobserve(state, target) {
    const owners = observed.get(target);
    owners?.delete(state);
    if (!owners?.size) {
      observed.delete(target);
      size.unobserve(target);
    }
  }
  function observeContent(state) {
    const children = [...state.node.children].filter(child => !child.matches('.co-scroll-layer'));
    const targets = new Set(children.length > 24 ? [children[0], children.at(-1)] : children);
    for (const target of state.children) if (!targets.has(target)) unobserve(state, target);
    for (const target of targets) if (!state.children.has(target)) observe(state, target);
    state.children = targets;
  }
  function mount(node) {
    if (states.has(node) || node.closest(nativeEditor) ||
      (node.matches('.elr-agent-answer table,.katex-display') && node.parentElement?.closest('.elr-table-wrap,.elr-math-block'))) return;
    const state = { node, children: new Set(), bars: {}, lastActivity: -Infinity, contentDirty: true,
      menu: node.matches(menuSelector), wide: node.matches(wideSelector), grouped: node.matches('.elr-agent-model-list'),
      table: node.matches('.elr-table-wrap, .elr-agent-answer table') };
    states.set(node, state);
    controllers.set(node, { invalidate: content => invalidate(state, content) });
    observe(state, node);
    observeContent(state);
    invalidate(state, true);
  }
  function cancelDrag() {
    if (!drag) return;
    const { bar, id, state } = drag;
    drag = null;
    if (bar.area.hasPointerCapture(id)) bar.area.releasePointerCapture(id);
    state.lastActivity = now();
    invalidate(state);
  }
  function cancelPaging() {
    if (!paging) return;
    const { state } = paging;
    paging = null;
    invalidate(state);
  }
  function detachLayer(state) {
    if (!state.layer) return;
    for (const bar of Object.values(state.bars)) bar.area.remove();
    state.bars = {};
    state.layer.count--;
    if (!state.layer.count) {
      state.layer.node.remove();
      layers.delete(state.layer.host);
    }
    state.layer = null;
  }
  function uncover(state) {
    if (drag?.state === state) cancelDrag();
    if (paging?.state === state) cancelPaging();
    state.node.removeAttribute('data-co-scroll');
    detachLayer(state);
  }
  function remove(state) {
    uncover(state);
    unobserve(state, state.node);
    for (const child of state.children) unobserve(state, child);
    dirty.delete(state);
    controllers.delete(state.node);
    states.delete(state.node);
  }
  function scan(node) {
    if (node.nodeType !== 1 || node.closest('.co-scroll-layer,.co-scroll-probe')) return;
    if (node.matches(selectors)) mount(node);
    node.querySelectorAll(selectors).forEach(mount);
  }

  function moved(event) {
    if (drag && drag.id === event.pointerId) {
      const { state, key, position, scroll, travel, range } = drag;
      state.node[key === 'x' ? 'scrollLeft' : 'scrollTop'] = scroll +
        ((key === 'x' ? event.clientX : event.clientY) - position) / travel * range;
      invalidate(state);
    }
    pointer = event.pointerType === 'touch' ? null : { x: event.clientX, y: event.clientY };
    for (const state of states.values()) {
      const b = state.bounds;
      if (!b || b.right <= b.left || b.bottom <= b.top) continue;
      const { x, y } = pointer || {};
      const bottom = state.sticky ?? b.bottom;
      const hoverX = x >= b.left && x <= b.right && y >= bottom - 16 && y <= bottom;
      const onMark = Boolean(pointer && state.bars.y?.ticks.contains(event.target));
      const hasLandmarks = Boolean(state.landmarks?.entries?.length);
      const keepMarksOpen = hasLandmarks && Boolean(state.hoverY || state.bars.y?.marks?.length);
      const hoverY = isVerticalScrollHovered(b, pointer, { onMark, keepMarksOpen });
      if (state.hoverX !== hoverX || state.hoverY !== hoverY || hoverX || hoverY)
        invalidate(state);
      if ((state.hoverX && !hoverX) || (state.hoverY && !hoverY)) state.lastActivity = now();
      state.hoverX = hoverX;
      state.hoverY = hoverY;
    }
  }

  function press(event, state, key, bar) {
    if (event.button !== 0 || event.pointerType === 'touch' || !bar.metrics) return;
    const { start, geometry, track, viewport, range, offset } = bar.metrics;
    const point = key === 'x' ? event.clientX : event.clientY;
    const offsetKey = key === 'x' ? 'scrollLeft' : 'scrollTop';
    const tick = event.target.closest('.co-scroll-tick');
    if (tick) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    state.node.dispatchEvent(new Event('co-scroll-input'));
    cancelPaging();
    if (event.target === bar.thumb) {
      drag = { state, key, bar, id: event.pointerId, position: point, scroll: offset,
        travel: Math.max(1, track - geometry.size), range };
      bar.area.setPointerCapture(event.pointerId);
    } else {
      const end = clamp(offset + (point - start < geometry.offset ? -1 : 1) * viewport * .9, 0, range);
      if (media.reduced.matches) state.node[offsetKey] = end;
      else paging = { state, key: offsetKey, from: offset, to: end, start: now() };
    }
    state.lastActivity = now();
    invalidate(state);
  }

  function ensureBar(state, key) {
    if (state.bars[key]) return state.bars[key];
    const area = createNode(doc, 'co-scroll-bar', state.layer.node);
    area.dataset.axis = key;
    const lane = createNode(doc, 'co-scroll-lane', area);
    const thumb = createNode(doc, 'co-scroll-thumb', lane);
    const ticks = createNode(doc, 'co-scroll-ticks', area);
    const popup = createNode(doc, 'co-scroll-preview', area);
    popup.hidden = true;
    const bubble = createNode(doc, 'co-scroll-group', area);
    const bar = { area, lane, thumb, ticks, popup, bubble, length: null, marks: [] };
    area.addEventListener('pointerdown', event => press(event, state, key, bar));
    area.addEventListener('lostpointercapture', () => { if (drag?.bar === bar) cancelDrag(); });
    area.addEventListener('pointerup', event => { if (drag?.id === event.pointerId) cancelDrag(); });
    area.addEventListener('pointercancel', event => { if (drag?.id === event.pointerId) cancelDrag(); });
    area.addEventListener('wheel', event => {
      const { node } = state;
      if (event.ctrlKey || node.contains(area)) return;
      // The real event targets a sibling. Give existing dock handling the
      // same logical target; only supply the ordinary scroll if it declines.
      event.stopPropagation();
      event.preventDefault();
      const redirected = new WheelEvent('wheel', { bubbles: true, cancelable: true,
        deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode,
        clientX: event.clientX, clientY: event.clientY, shiftKey: event.shiftKey });
      if (!node.dispatchEvent(redirected)) return;
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1;
      const x = (event.deltaX || (event.shiftKey ? event.deltaY : 0)) * factor;
      const y = (event.shiftKey ? 0 : event.deltaY) * factor;
      for (let target = node; target && target !== doc.body; target = target.parentElement) {
        const style = win.getComputedStyle(target);
        const left = target.scrollLeft, top = target.scrollTop;
        target.scrollBy({ left: scrollable.test(style.overflowX) ? x : 0,
          top: scrollable.test(style.overflowY) ? y : 0, behavior: 'instant' });
        if (target.scrollLeft !== left || target.scrollTop !== top ||
          style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') break;
      }
    }, { passive: false });
    ticks.addEventListener('pointerover', event => {
      const tick = event.target.closest('.co-scroll-tick');
      if (!tick || drag || !bar.metrics) return;
      const entry = bar.marks[Number(tick.dataset.index)]?.entry;
      if (!entry) return;
      applyPopup(popup, entry.title, entry.preview, entry.match, entry.detail);
      const { end, start } = bar.metrics;
      const width = Math.min(330, win.innerWidth - 24);
      const right = end - 44;
      const x = right > width + 12 ? right - width : Math.min(win.innerWidth - width - 12, end + 12);
      const center = start + Number(tick.dataset.y);
      Object.assign(popup.style, { left: (x - end + 16) + 'px', width: width + 'px',
        top: (clamp(center, 64, win.innerHeight - 64) - start + 3) + 'px' });
      popup.hidden = false;
    });
    ticks.addEventListener('pointerout', () => { popup.hidden = true; });
    ticks.addEventListener('click', event => {
      const tick = event.target.closest('.co-scroll-tick');
      if (!tick || drag) return;
      const entry = bar.marks[Number(tick.dataset.index)]?.entry;
      if (entry) state.landmarks?.activate(entry);
    });
    return state.bars[key] = bar;
  }

  function read(state) {
    const { node } = state;
    if (!available() || !node.isConnected || node.closest('[inert],[hidden]') || !node.getClientRects().length)
      return null;
    const style = win.getComputedStyle(node);
    if (style.visibility !== 'visible') return null;
    const r = node.getBoundingClientRect();
    const box = { left: r.left + node.clientLeft, top: r.top + node.clientTop,
      right: r.left + node.clientLeft + node.clientWidth, bottom: r.top + node.clientTop + node.clientHeight };
    if (box.right - box.left < 16 || box.bottom - box.top < 16) return null;
    const width = node.clientWidth, height = node.clientHeight;
    const contentW = node.scrollWidth, contentH = node.scrollHeight;
    const x = contentW - width > 1 && scrollable.test(style.overflowX);
    const y = contentH - height > 1 && scrollable.test(style.overflowY);
    if (state.wide && y) return null;
    // Keep the corrected width if a stable native gutter had been the sole
    // cause of overflow. Clear the bar and hit targets whenever content fits.
    if (state.layer && width > state.coverWidth + 1 && !x && !y) state.gutterRecovered = true;
    if ((!x && !y || (x ? width : height) < 20) && !state.gutterRecovered) return null;
    const topLayer = node.closest(':popover-open,dialog[open]');
    const host = topLayer || node.parentElement?.closest(localSurface) || doc.body;
    const clip = visibleBox(node, box, win, node === topLayer);
    let sticky = null;
    if (x && state.table) {
      const nearest = node.parentElement?.closest('.elr-agent-feed,.elr-out,.elr-detail-content,.elr-card-content,.pl-dialog-body');
      if (nearest) {
        const view = visibleBox(nearest, nearest.getBoundingClientRect(), win);
        sticky = stickyTableEdge(box.top, box.bottom, view.top, view.bottom);
      }
    }
    const origin = layers.get(host)?.node.getBoundingClientRect();
    const lex = state.contentDirty;
    if (lex) {
      state.landmarks = y ? readLandmarks(state, box) : null;
      state.groups = state.grouped ? [...node.querySelectorAll(':scope > [role="group"][aria-label]')].map(group => ({
        offset: group.getBoundingClientRect().top - box.top + node.scrollTop, label: group.getAttribute('aria-label'),
      })) : [];
      state.contentDirty = false;
    }
    return { host, box, clip, origin, width, height, contentW, contentH, x, y, sticky,
      left: node.scrollLeft, top: node.scrollTop, ink: style.getPropertyValue('--dsw-alias-label-secondary').trim() || style.color,
      surface: style.getPropertyValue('--dsw-alias-bg-layer-1').trim(),
      brand: style.getPropertyValue('--dsw-alias-brand-primary').trim(),
      dark: node.closest('[data-elr-page-dark],[data-theme="dark"],[data-elr-card-dark="true"],.elr-theme-dark') !== null
        || style.colorScheme.includes('dark'),
    };
  }

  function writeMarks(state, bar, metrics, hover, top, content) {
    const { landmarks } = state;
    const entries = landmarks?.entries || [];
    const search = Boolean(landmarks?.search);
    const current = search ? landmarks.current : entries.findLastIndex(entry => entry.offset <= top + metrics.viewport * .3);
    const showing = entries.length && (search || hover || drag?.state === state);
    const marks = showing ? groupMarkers(entries, content, metrics.track, current) : [];
    bar.ticks.dataset.kind = search ? 'search' : 'landmark';
    for (let i = bar.ticks.children.length - 1; i >= marks.length; i--) bar.ticks.children[i].remove();
    for (const [index, tick] of marks.entries()) {
      const existing = bar.ticks.children[index];
      const el = existing || createNode(doc, 'co-scroll-tick', bar.ticks);
      if (!existing && !search && !media.reduced.matches) {
        el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, delay: Math.min(240, index * 30), fill: 'backwards' });
      }
      if (el.dataset.current !== String(current === tick.index)) el.dataset.current = current === tick.index;
      const distance = pointer ? Math.abs(pointer.y - metrics.start - tick.y) : 100;
      const width = search ? 12 : 8 + 18 * Math.max(0, 1 - distance / 100) ** 1.6;
      el.dataset.index = index;
      el.dataset.y = tick.y;
      el.style.setProperty('--co-tick-y', tick.y + 'px');
      el.style.setProperty('--co-tick-width', width + 'px');
    }
    if (drag || !marks.length) bar.popup.hidden = true;
    bar.marks = marks;
  }

  function write(state, view, time, dt) {
    if (!view) {
      uncover(state);
      state.bounds = null;
      return;
    }
    if (state.layer?.host !== view.host) {
      detachLayer(state);
      let layer = layers.get(view.host);
      if (!layer) {
        const node = createNode(doc, 'co-scroll-layer', view.host);
        layer = { host: view.host, node, count: 0 };
        layers.set(view.host, layer);
      }
      state.layer = layer;
      layer.count++;
      invalidate(state);
    }
    if (!state.node.hasAttribute('data-co-scroll')) {
      state.coverWidth = view.width;
      state.node.setAttribute('data-co-scroll', state.menu ? 'menu' : '');
      invalidate(state, true);
    }
    const { box, clip, origin, sticky } = view;
    state.bounds = clip;
    state.sticky = sticky;
    for (const key of ['x', 'y']) {
      const horizontal = key === 'x';
      const viewport = horizontal ? view.width : view.height;
      const content = horizontal ? view.contentW : view.contentH;
      const offset = horizontal ? view.left : view.top;
      const edge = horizontal ? (sticky ?? box.bottom) : box.right;
      const start = (horizontal ? clip.left : clip.top) + 3;
      const track = (horizontal ? clip.right : clip.bottom) - start - 3 -
        (horizontal ? view.y : view.x && sticky == null ? 10 : 0);
      const onEdge = horizontal ? edge <= clip.bottom + 1 || sticky != null : edge <= clip.right + 1;
      const active = drag?.state === state && drag.key === key;
      const existing = state.bars[key];
      const target = view[key] && onEdge ? thumbGeometry(track, viewport, content, offset) : null;
      if (!target || !origin || clip.right - clip.left < 12 || clip.bottom - clip.top < 12) {
        if (existing) existing.area.hidden = true;
        continue;
      }
      const bar = ensureBar(state, key);
      const previousLength = bar.length ?? target.target;
      bar.length = active || media.reduced.matches || Math.abs(previousLength - target.target) < .2
        ? target.target : previousLength + (target.target - previousLength) * (1 - Math.exp(-14 * dt));
      if (bar.length !== target.target) invalidate(state);
      const geometry = thumbGeometry(track, viewport, content, offset, bar.length);
      const highlight = (horizontal ? state.hoverX || Boolean(sticky && pointer && pointer.y >= edge - 16 && pointer.y <= edge &&
        pointer.x >= clip.left && pointer.x <= clip.right) : state.hoverY) || active;
      const show = barVisible({ classic, hover: highlight, drag: active, paging: paging?.state === state,
        lastActivity: state.lastActivity }, time);
      if (show && !classic && !highlight && paging?.state !== state) expiry = Math.min(expiry, state.lastActivity + 800);
      bar.area.hidden = false;
      bar.area.dataset.show = String(show);
      bar.area.dataset.classic = String(classic);
      bar.area.dataset.hot = String(Boolean(highlight));
      bar.area.dataset.drag = String(active);
      bar.area.dataset.stuck = String(horizontal && sticky != null);
      bar.area.dataset.dark = String(view.dark);
      bar.area.dataset.menu = String(state.menu);
      bar.area.style.cssText = `--co-ink:${view.ink};--co-surface:${view.surface || 'Canvas'};--co-accent:${view.brand || 'Highlight'};
        left:${(horizontal ? start - 3 : edge - 16) - origin.left}px;
        top:${(horizontal ? edge - 16 : start - 3) - origin.top}px;--co-track:${track}px;
        --co-size:${geometry.size}px;--co-offset:${geometry.offset}px`;
      bar.metrics = { start, end: edge, viewport, track, range: content - viewport, offset, geometry };
      if (!horizontal) {
        writeMarks(state, bar, bar.metrics, highlight, view.top, content);
        if (active && state.groups?.length > 1) {
          bar.bubble.textContent = groupAt(state.groups, offset + (geometry.offset + geometry.size / 2) / track * viewport);
        }
        bar.bubble.dataset.show = String(active && state.groups?.length > 1 && Boolean(bar.bubble.textContent));
        bar.bubble.style.top = (3 + geometry.offset + geometry.size / 2) + 'px';
      }
    }
  }

  function render(time) {
    frame = 0;
    const dt = Math.min(.05, Math.max(.012, (time - previous) / 1000));
    previous = time;
    const work = [...dirty];
    dirty.clear();
    const views = work.map(state => [state, read(state)]);
    expiry = Infinity;
    views.forEach(([state, view]) => write(state, view, time, dt));
    if (paging) {
      const { state, key, from, to, start } = paging;
      const progress = clamp((time - start) / 260, 0, 1);
      state.node[key] = from + (to - from) * (1 - (1 - progress) ** 3);
      if (progress >= 1) paging = null;
      invalidate(state);
    }
    if (Number.isFinite(expiry)) {
      const deadline = now() + Math.max(0, expiry - time);
      if (deadline < scheduled) {
        clearTimeout(timer);
        scheduled = deadline;
        timer = win.setTimeout(() => {
          scheduled = Infinity;
          for (const state of states.values()) {
            if (Object.values(state.bars).some(bar => bar.area.dataset.show === 'true')) invalidate(state);
          }
        }, Math.max(0, deadline - now()));
      }
    }
  }

  let scheduled = Infinity;
  const mutations = new win.MutationObserver(records => {
    let removed = false;
    for (const change of records) {
      const target = change.target.nodeType === 1 ? change.target : change.target.parentElement;
      if (!target || target.closest('.co-scroll-layer,.co-scroll-probe')) continue;
      if (change.type === 'childList') {
        const relevant = node => node.nodeType !== 1 || !node.matches('.co-scroll-layer,.co-scroll-probe');
        if (![...change.addedNodes, ...change.removedNodes].some(relevant)) continue;
        change.addedNodes.forEach(scan);
        removed ||= [...change.removedNodes].some(node => node.nodeType === 1 && relevant(node));
        const state = states.get(target);
        if (state) observeContent(state);
      } else if (change.attributeName === 'class' && target.matches(selectors)) mount(target);
      if (target.matches('.elr-find')) {
        for (const state of states.values()) if (state.node.matches('.elr-pdf-container')) invalidate(state, true);
      }
      const owner = states.get(target.closest(selectors));
      if (owner) invalidate(owner, true);
      for (const state of states.values()) {
        if (state !== owner && target.contains(state.node)) invalidate(state, true);
      }
    }
    if (removed) for (const state of states.values()) if (!state.node.isConnected) remove(state);
  });
  mutations.observe(doc.body, { subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'inert', 'open', 'data-theme', 'data-elr-page-dark'] });
  doc.addEventListener('scroll', event => {
    const state = states.get(event.target);
    if (state) {
      state.lastActivity = now();
      invalidate(state);
    }
    for (const state of states.values()) {
      if (state.node !== event.target && event.target.contains?.(state.node)) invalidate(state);
    }
  }, { capture: true, passive: true, signal });
  doc.addEventListener('toggle', event => {
    const surface = event.target;
    for (const state of states.values()) {
      if (surface.contains?.(state.node)) invalidate(state, true);
    }
  }, { capture: true, signal });
  doc.addEventListener('load', event => {
    const state = states.get(event.target.closest?.(selectors));
    if (state) invalidate(state, true);
  }, { capture: true, signal });
  doc.addEventListener('pointermove', moved, { capture: true, passive: true, signal });
  doc.addEventListener('pointerdown', cancelPaging, { capture: true, signal });
  doc.addEventListener('wheel', cancelPaging, { capture: true, passive: true, signal });
  doc.addEventListener('keydown', cancelPaging, { capture: true, signal });
  doc.addEventListener('pointerleave', () => {
    pointer = null;
    for (const state of states.values()) {
      if (state.hoverX || state.hoverY) state.lastActivity = now();
      state.hoverX = state.hoverY = false;
      invalidate(state);
    }
  }, { signal });
  win.addEventListener('blur', cancelDrag, { signal });
  win.addEventListener('focus', mode, { signal });
  win.addEventListener('resize', mode, { signal });
  for (const query of Object.values(media)) query.addEventListener('change', () => {
    if (!available()) states.forEach(uncover);
    all(true);
  }, { signal });
  scan(doc.body);
  mode();
  return {
    refresh: () => all(true),
    destroy() {
      abort.abort();
      mutations.disconnect();
      size.disconnect();
      for (const state of states.values()) remove(state);
      clearTimeout(timer);
      win.cancelAnimationFrame(frame);
    },
  };
}
