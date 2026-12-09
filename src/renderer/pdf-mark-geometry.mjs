export const HIGHLIGHT_COLORS = {
  yellow: { dot: '#e5b84c', ink: 'rgba(255, 222, 74, .9)' },
  green: { dot: '#5dbb87', ink: 'rgba(125, 223, 154, .78)' },
  blue: { dot: '#5899de', ink: 'rgba(118, 189, 255, .76)' },
  red: { dot: '#e57670', ink: 'rgba(255, 141, 139, .76)' },
};

export const UNDERLINE_COLOR = '#dc3838';

export function pdfMarkKind(mark) {
  if (mark?.kind === 'underline' || mark?.kind === 'hl' || mark?.kind === 'note') return mark.kind;
  return String(mark?.note || '').trim() ? 'note' : 'hl';
}

export function highlightAnchors(mark) {
  if (mark.anchors?.length) return mark.anchors;
  return mark.page && mark.rects?.length ? [{ page: mark.page, rects: mark.rects, legacy: true }] : [];
}

export function highlightSurface(page, legacy) {
  return legacy ? page : page?.querySelector('.canvasWrapper') || page;
}

export function normalizedRect(rect, bounds) {
  const left = Math.max(rect.left, bounds.left);
  const top = Math.max(rect.top, bounds.top);
  const right = Math.min(rect.right, bounds.right);
  const bottom = Math.min(rect.bottom, bounds.bottom);
  if (right <= left || bottom <= top) return null;
  return { x: (left - bounds.left) / bounds.width, y: (top - bounds.top) / bounds.height,
    w: (right - left) / bounds.width, h: (bottom - top) / bounds.height };
}

export function markAnchorGroups(mark) {
  return highlightAnchors(mark).flatMap(({ page, legacy, rects }) => {
    const lines = mergeSelectionLineRects(rects);
    if (!lines.length) return [];
    const ordered = rects.filter((rect) => rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.w > 0 && rect.h > 0);
    return [{ page, legacy, lines, start: ordered[0], end: ordered.at(-1) }];
  }).sort((a, b) => a.page - b.page);
}

export function markFrame(lines) {
  const x = Math.min(...lines.map((line) => line.x));
  const y = Math.min(...lines.map((line) => line.y));
  const right = Math.max(...lines.map((line) => line.x + line.w));
  const bottom = Math.max(...lines.map((line) => line.y + line.h));
  return { x, y, w: right - x, h: bottom - y };
}

export function overlapsPdfRect(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function mergeSelectionLineRects(rects) {
  if (!Array.isArray(rects) || !rects.length) return [];
  const valid = rects
    .filter((r) => r && Number.isFinite(r.x) && Number.isFinite(r.y) && r.w > 0 && r.h > 0)
    .map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h, midY: r.y + r.h / 2 }))
    .sort((a, b) => (a.midY - b.midY) || (a.x - b.x));
  if (!valid.length) return [];

  // 1. Group rects into horizontal visual bands (tolerating subscripts/superscripts).
  const bands = [];
  for (const rect of valid) {
    let target = null;
    for (let i = bands.length - 1; i >= 0; i--) {
      const band = bands[i];
      const maxH = Math.max(band.h, rect.h);
      const minH = Math.min(band.h, rect.h);
      const overlapY = Math.min(band.bottom, rect.y + rect.h) - Math.max(band.top, rect.y);
      if (Math.abs(rect.midY - band.midY) <= maxH * 0.6 || overlapY >= minH * 0.45) {
        target = band;
        break;
      }
    }
    if (target) {
      target.items.push(rect);
      target.top = Math.min(target.top, rect.y);
      target.bottom = Math.max(target.bottom, rect.y + rect.h);
      target.h = target.bottom - target.top;
      target.midY = (target.top + target.bottom) / 2;
    } else {
      bands.push({
        top: rect.y,
        bottom: rect.y + rect.h,
        h: rect.h,
        midY: rect.midY,
        items: [rect],
      });
    }
  }

  // 2. Within each band, sort by X and merge contiguous runs (without bridging across wide column gutters).
  const lines = [];
  for (const band of bands) {
    band.items.sort((a, b) => a.x - b.x);
    let cur = null;
    for (const r of band.items) {
      if (!cur) {
        cur = { x: r.x, y: r.y, right: r.x + r.w, bottom: r.y + r.h };
        continue;
      }
      const curH = cur.bottom - cur.y;
      const gapX = r.x - cur.right;
      if (gapX <= Math.max(curH, r.h) * 4.0) {
        cur.x = Math.min(cur.x, r.x);
        cur.right = Math.max(cur.right, r.x + r.w);
        cur.y = Math.min(cur.y, r.y);
        cur.bottom = Math.max(cur.bottom, r.y + r.h);
      } else {
        lines.push({ x: cur.x, y: cur.y, w: cur.right - cur.x, h: cur.bottom - cur.y });
        cur = { x: r.x, y: r.y, right: r.x + r.w, bottom: r.y + r.h };
      }
    }
    if (cur) lines.push({ x: cur.x, y: cur.y, w: cur.right - cur.x, h: cur.bottom - cur.y });
  }

  // 3. Trim slight vertical overlaps between consecutive lines in the same column so alpha never doubles at seams.
  lines.sort((a, b) => (a.y - b.y) || (a.x - b.x));
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const next = lines[i];
    const overlapsX = prev.x < next.x + next.w && next.x < prev.x + prev.w;
    if (!overlapsX) continue;
    const prevBottom = prev.y + prev.h;
    if (prevBottom > next.y) {
      const mid = (prevBottom + next.y) / 2;
      const nextBottom = next.y + next.h;
      if (mid > prev.y && mid < nextBottom) {
        prev.h = mid - prev.y;
        next.y = mid;
        next.h = nextBottom - mid;
      }
    }
  }
  return lines;
}

export function captureHighlightAnchors(container, ranges) {
  if (!container || !ranges.length) return [];
  const anchors = [];
  const pages = new Set();
  for (const range of ranges) {
    const ancestor = range.commonAncestorContainer || container;
    const element = ancestor.nodeType === 1 ? ancestor : ancestor.parentElement;
    const page = element?.closest('.pdfViewer .page[data-page-number]');
    if (page && container.contains(page)) {
      pages.add(page);
    } else {
      for (const candidate of element?.querySelectorAll('.page[data-page-number]') || []) {
        if (container.contains(candidate) && range.intersectsNode(candidate)) pages.add(candidate);
      }
    }
  }
  for (const page of pages) {
    const layer = page.querySelector('.textLayer');
    if (!layer) continue;
    const covering = ranges.filter((range) => range.intersectsNode(layer));
    if (!covering.length) continue;
    const bounds = highlightSurface(page).getBoundingClientRect();
    const rects = [];
    for (const node of textLayerNodes(layer)) {
      for (const range of covering) {
        if (!range.intersectsNode(node)) continue;
        const from = node === range.startContainer ? range.startOffset : 0;
        const to = node === range.endContainer ? range.endOffset : node.length;
        rects.push(...textRects(node, from, to).map((rect) => normalizedRect(rect, bounds)).filter(Boolean));
      }
    }
    if (rects.length) anchors.push({ page: Number(page.dataset.pageNumber), rects });
  }
  return anchors;
}

export function cachePdfSelectionPage(page, pageCache) {
  if (!page) return null;
  const wrapper = highlightSurface(page);
  const layer = page.querySelector('.textLayer');
  const existing = pageCache?.get(page);
  if (existing?.wrapper === wrapper && existing.layer === layer) return existing;
  const wrapperRect = wrapper.getBoundingClientRect();
  const spanEntries = [];
  const indices = new Map();
  const spans = page.querySelectorAll('.textLayer span:not(.markedContent)');
  for (const span of spans) {
    const node = span.firstChild;
    if (node?.nodeType !== 3 || !node.length) continue;
    const rect = span.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    indices.set(node, spanEntries.length);
    spanEntries.push({ node, rect });
  }
  const entry = { wrapper, layer, wrapperRect, spanEntries, indices };
  pageCache?.set(page, entry);
  return entry;
}

export function captureCachedSelectionAnchors(range, pageCache, container) {
  if (!range || range.collapsed || !container) return [];
  const { startContainer, endContainer, startOffset, endOffset } = range;
  const selector = '.page[data-page-number]';
  const first = startContainer.parentElement?.closest(selector);
  const last = endContainer.parentElement?.closest(selector);
  if (!first || !last || !container.contains(first) || !container.contains(last)) return [];
  const anchors = [];
  const firstPage = Number(first.dataset.pageNumber);
  const lastPage = Number(last.dataset.pageNumber);
  for (let number = firstPage; number <= lastPage; number++) {
    const page = number === firstPage ? first : number === lastPage ? last
      : container.querySelector(`.page[data-page-number="${number}"]`);
    const cached = cachePdfSelectionPage(page, pageCache);
    if (!cached) continue;
    const { wrapperRect, spanEntries, indices } = cached;
    const start = number === firstPage ? indices.get(startContainer) : 0;
    const end = number === lastPage ? indices.get(endContainer) : spanEntries.length - 1;
    if (start === undefined || end === undefined || !wrapperRect.width || !wrapperRect.height) continue;
    const rects = [];
    for (let index = start; index <= end; index++) {
      const { node, rect } = spanEntries[index];
      const from = node === startContainer ? startOffset : 0;
      const to = node === endContainer ? endOffset : node.length;
      const boxes = from === 0 && to === node.length ? [rect] : textRects(node, from, to);
      for (const box of boxes) {
        const normalized = normalizedRect(box, wrapperRect);
        if (normalized) rects.push(normalized);
      }
    }
    if (rects.length) anchors.push({ page: number, rects, wrapperRect });
  }
  return anchors;
}

function* textLayerNodes(layer) {
  const walker = layer.ownerDocument.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement?.closest('span') && node.length) yield node;
  }
}

function textRects(node, start, end) {
  if (end <= start) return [];
  const range = node.ownerDocument.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  return [...range.getClientRects()];
}

export function indexMarkText(layer) {
  const runs = [];
  let text = '';
  for (const node of textLayerNodes(layer)) {
    const start = text.length;
    const offsets = [];
    for (let index = 0; index < node.length; index++) {
      if (/\s/u.test(node.data[index])) continue;
      text += node.data[index];
      offsets.push(index);
    }
    if (offsets.length) runs.push({ node, start, offsets });
  }
  return { text, runs };
}

export function quoteRects({ text, runs }, quote, bounds) {
  const needle = quote.replace(/\s/gu, '');
  if (!needle) return [];
  const rects = [];
  for (let start = text.indexOf(needle); start !== -1; start = text.indexOf(needle, start + needle.length)) {
    const end = start + needle.length;
    for (const run of runs) {
      const from = Math.max(start, run.start) - run.start;
      const to = Math.min(end - run.start, run.offsets.length);
      if (from >= to) continue;
      rects.push(...textRects(run.node, run.offsets[from], run.offsets[to - 1] + 1)
        .map((rect) => normalizedRect(rect, bounds)).filter(Boolean));
    }
  }
  return rects;
}
