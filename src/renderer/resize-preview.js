import './resize-preview.css';

function buildResizeBadge(kind, titleText) {
  const badge = document.createElement('div');
  badge.className = 'elr-resize-pane-badge';
  const iconBox = document.createElement('div');
  iconBox.className = 'elr-resize-pane-icon';
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const addNode = (tag, attrs) => {
    const node = document.createElementNS(svgNs, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  };
  if (kind === 'reader') {
    addNode('rect', { x: '4', y: '3', width: '16', height: '18', rx: '2.5', stroke: 'currentColor', 'stroke-width': '1.7' });
    addNode('path', { d: 'M8 8h8M8 12h8M8 16h5', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round' });
  } else {
    addNode('rect', { x: '3', y: '4', width: '8', height: '7', rx: '2', fill: 'currentColor', 'fill-opacity': '.18', stroke: 'currentColor', 'stroke-width': '1.6' });
    addNode('rect', { x: '13', y: '4', width: '8', height: '7', rx: '2', stroke: 'currentColor', 'stroke-width': '1.6' });
    addNode('rect', { x: '3', y: '13', width: '18', height: '7', rx: '2', stroke: 'currentColor', 'stroke-width': '1.6' });
  }
  iconBox.appendChild(svg);
  const title = document.createElement('span');
  title.className = 'elr-resize-pane-title';
  title.textContent = titleText;
  const sub = document.createElement('span');
  sub.className = 'elr-resize-pane-sub';
  badge.append(iconBox, title, sub);
  return { badge, sub };
}

export function createResizePreview(host, rect, {
  direction, tone, divider, readerTitle, sideTitle, readerLabel, sideLabel, sideIcon = 'reader', staged = false,
}) {
  const vertical = direction === 'bottom';
  const dimension = vertical ? 'height' : 'width';
  let span;
  let previousPercent;
  const clip = document.createElement('div');
  clip.className = 'elr-resize-curtain-clip is-' + direction + tone;
  clip.setAttribute('aria-hidden', 'true');
  if (staged) {
    clip.classList.add('is-workspace-preview');
    clip.hidden = true;
  }

  const reader = document.createElement('div');
  reader.className = 'elr-resize-pane is-reader';
  const readerBadge = buildResizeBadge('reader', readerTitle);
  reader.appendChild(readerBadge.badge);
  const edge = document.createElement('div');
  edge.className = 'elr-resize-curtain-edge';
  const side = document.createElement('div');
  side.className = 'elr-resize-pane is-side';
  const sideBadge = buildResizeBadge(sideIcon, sideTitle);
  side.appendChild(sideBadge.badge);
  clip.append(reader, edge, side);
  const place = (box, dividerSize) => {
    span = Math.max(1, box[dimension] - dividerSize);
    Object.assign(clip.style, { left: box.left + 'px', top: box.top + 'px', width: box.width + 'px', height: box.height + 'px' });
    edge.style[dimension] = dividerSize + 'px';
  };
  place(rect, divider);
  host.appendChild(clip);

  return {
    place,
    show() { clip.hidden = false; },
    hide() { clip.hidden = true; },
    update(size) {
      side.style[dimension] = Math.max(24, size - 8) + 'px';
      const sidePercent = Math.round(size / span * 100);
      if (sidePercent === previousPercent) return;
      previousPercent = sidePercent;
      const readerPercent = Math.max(0, 100 - sidePercent);
      readerBadge.sub.textContent = (readerLabel ? readerLabel + ' · ' : '') + readerPercent + '%';
      sideBadge.sub.textContent = (sideLabel ? sideLabel + ' · ' : '') + sidePercent + '%';
    },
    remove() { clip.remove(); },
  };
}
