export const HIGHLIGHT_COLORS = {
  yellow: { dot: '#e5b84c', ink: 'rgba(255, 222, 74, .9)' },
  green: { dot: '#5dbb87', ink: 'rgba(125, 223, 154, .78)' },
  blue: { dot: '#5899de', ink: 'rgba(118, 189, 255, .76)' },
  red: { dot: '#e57670', ink: 'rgba(255, 141, 139, .76)' },
};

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

export function captureHighlightAnchors(container, ranges) {
  if (!container || !ranges.length) return [];
  const anchors = [];
  for (const layer of container.querySelectorAll('.pdfViewer .page[data-page-number] .textLayer')) {
    const covering = ranges.filter((range) => range.intersectsNode(layer));
    if (!covering.length) continue;
    const page = layer.closest('.page[data-page-number]');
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
