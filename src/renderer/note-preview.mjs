import './note-preview.css';

const OPEN_DELAY = 250;
const LEAVE_DELAY = 160;
const ANCHOR_GAP = 8;
const ANNOTATED_SPAN = '.textLayer span.elr-hl-note[data-elr-mark]';

export function installNotePreview(container, { host, findNote, canOpen, viewport, toneClass = '' }) {
  const controller = new AbortController();
  const passive = { passive: true, signal: controller.signal };
  let anchor;
  let preview;
  let openTimer;
  let leaveTimer;
  let positionFrame;
  let pointerX = 0;
  let layout;

  function close() {
    clearTimeout(openTimer);
    clearTimeout(leaveTimer);
    cancelAnimationFrame(positionFrame);
    openTimer = leaveTimer = positionFrame = undefined;
    preview?.remove();
    preview = anchor = layout = undefined;
  }

  function keepOpen() {
    clearTimeout(leaveTimer);
    leaveTimer = undefined;
  }

  function leave(event) {
    if (!anchor) return;
    if (event?.relatedTarget instanceof Node &&
      (preview?.contains(event.relatedTarget) || anchor?.span.contains(event.relatedTarget))) return;
    clearTimeout(openTimer);
    openTimer = undefined;
    // Allow the pointer to cross the gap into the preview without closing it.
    if (preview) leaveTimer ??= setTimeout(close, LEAVE_DELAY);
    else anchor = undefined;
  }

  function position() {
    positionFrame = undefined;
    if (!preview || !anchor?.span.isConnected) { close(); return; }
    if (layout?.span !== anchor.span) {
      const rect = anchor.span.getBoundingClientRect();
      const bounds = viewport();
      const width = Math.min(310, bounds.right - bounds.left);
      const above = rect.top - bounds.top - ANCHOR_GAP;
      const below = bounds.bottom - rect.bottom - ANCHOR_GAP;
      preview.style.width = width + 'px';
      const card = preview.firstElementChild;
      card.style.maxHeight = Math.max(0, Math.min(210, Math.max(above, below))) + 'px';
      const height = card.offsetHeight;
      const placeBelow = above < height && below > above;
      preview.dataset.side = placeBelow ? 'below' : 'above';
      const y = placeBelow ? rect.bottom + ANCHOR_GAP : rect.top - height - ANCHOR_GAP;
      layout = {
        span: anchor.span, width, left: bounds.left, right: bounds.right,
        y: Math.max(bounds.top, Math.min(y, bounds.bottom - height)),
      };
    }
    const x = Math.max(layout.left, Math.min(pointerX - layout.width / 2, layout.right - layout.width));
    preview.style.translate = x + 'px ' + layout.y + 'px';
  }

  function open() {
    openTimer = undefined;
    if (!anchor?.span.isConnected || !canOpen() || !window.getSelection()?.isCollapsed) {
      close();
      return;
    }
    preview = document.createElement('div');
    preview.className = 'elr-note-preview' + toneClass;
    const card = document.createElement('div');
    card.className = 'elr-note-preview-card';
    card.setAttribute('role', 'tooltip');
    card.textContent = anchor.text;
    preview.append(card);
    preview.addEventListener('pointerenter', keepOpen, passive);
    preview.addEventListener('pointerleave', leave, passive);
    host.append(preview);
    position();
  }

  function onMove(event) {
    if (event.pointerType !== 'mouse' || event.buttons) return;
    const span = event.target instanceof Element ? event.target.closest(ANNOTATED_SPAN) : null;
    if (!span) { leave(); return; }
    if (!canOpen()) { close(); return; }
    pointerX = event.clientX;
    if (anchor?.span !== span) {
      const note = findNote(span);
      const text = String(note?.note || '').trim();
      if (!text) { leave(); return; }
      if (anchor?.id !== note.id) {
        close();
        openTimer = setTimeout(open, OPEN_DELAY);
      }
      anchor = { span, id: note.id, text };
    }
    keepOpen();
    if (preview && !positionFrame) positionFrame = requestAnimationFrame(position);
  }

  function closeOutside(event) {
    if (anchor && !preview?.contains(event.target)) close();
  }

  container.addEventListener('pointermove', onMove, passive);
  container.addEventListener('pointerleave', leave, passive);
  document.addEventListener('pointerdown', closeOutside, { ...passive, capture: true });
  document.addEventListener('scroll', closeOutside, { ...passive, capture: true });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') close(); }, passive);
  window.addEventListener('blur', close, passive);
  window.addEventListener('resize', close, passive);
  return () => { close(); controller.abort(); };
}
