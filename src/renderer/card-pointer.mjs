import { motionTiming } from './surface-motion.js';
import { CARD_CAPSULE_HEIGHT, CARD_CAPSULE_WIDTH, CARD_HOLD_DELAY } from './card-workspace.mjs';

export const cardMotion = () => motionTiming('sm', 'response');
export const reducedCardMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function trackCardPointer(event, { start, move, finish, cancel, hold = false, captureNode }) {
  if (event.button !== 0 || event.isPrimary === false) return null;
  const origin = { x: event.clientX, y: event.clientY };
  const id = event.pointerId;
  const controller = new AbortController();
  const { signal } = controller;
  const options = { signal, capture: true };
  let frame = 0;
  let timer;
  let active = false;
  let point = origin;
  const begin = () => {
    if (signal.aborted) return;
    active = true;
    if (captureNode?.isConnected) captureNode.setPointerCapture?.(id);
    start(origin);
    move(point, origin);
  };
  function complete(commit) {
    if (signal.aborted) return;
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    controller.abort();
    if (captureNode?.hasPointerCapture?.(id)) captureNode.releasePointerCapture(id);
    if (commit && active) { move(point, origin); finish(point, origin); }
    else cancel(active, commit);
  }
  window.addEventListener('pointermove', (next) => {
    if (next.pointerId !== id) return;
    point = { x: next.clientX, y: next.clientY };
    if (!active) return;
    next.preventDefault();
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; move(point, origin); });
  }, { ...options, passive: false });
  window.addEventListener('pointerup', (next) => {
    if (next.pointerId !== id) return;
    point = { x: next.clientX, y: next.clientY };
    complete(true);
  }, options);
  window.addEventListener('pointercancel', (next) => { if (next.pointerId === id) complete(false); }, options);
  captureNode?.addEventListener('lostpointercapture', (next) => { if (next.pointerId === id) complete(false); }, options);
  window.addEventListener('keydown', (next) => {
    if (next.key === 'Escape') { next.preventDefault(); next.stopPropagation(); complete(false); }
  }, options);
  window.addEventListener('blur', () => complete(false), options);
  window.addEventListener('resize', () => complete(false), options);
  event.preventDefault();
  if (hold) timer = setTimeout(begin, CARD_HOLD_DELAY);
  else begin();
  return () => complete(false);
}

export function mountCardCapsule(rect, title, vertical, point) {
  const node = document.createElement('div');
  node.className = 'preview-card-ghost';
  node.setAttribute('aria-hidden', 'true');
  const shell = document.createElement('div');
  shell.className = 'preview-card-ghost-shape';
  const label = document.createElement('span');
  label.textContent = title;
  node.append(shell, label);
  document.body.append(node);
  const width = Math.max(CARD_CAPSULE_WIDTH, rect.width);
  const height = Math.max(CARD_CAPSULE_WIDTH, rect.height);
  shell.style.width = `${width}px`;
  shell.style.height = `${height}px`;
  const clip = (w, h, radius) => `inset(${(height - h) / 2}px ${(width - w) / 2}px round ${radius}px)`;
  let last;
  let animation;
  function place(next, upright) {
    node.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
    if (last === upright) return;
    const w = upright ? CARD_CAPSULE_HEIGHT : CARD_CAPSULE_WIDTH;
    const h = upright ? CARD_CAPSULE_WIDTH : CARD_CAPSULE_HEIGHT;
    const from = last === undefined ? clip(rect.width, rect.height, 12) : getComputedStyle(shell).clipPath;
    const to = clip(w, h, 14);
    animation?.cancel();
    shell.style.clipPath = to;
    node.dataset.vertical = String(upright);
    if (!reducedCardMotion()) animation = shell.animate([{ clipPath: from }, { clipPath: to }], cardMotion());
    last = upright;
  }
  place(point, vertical);
  return { place, remove() { animation?.cancel(); node.remove(); } };
}

export function animateCardPosition(node, rect, { size = true, bottom = false } = {}) {
  if (!rect || reducedCardMotion()) return;
  const next = node.getBoundingClientRect();
  if (!next.width || !next.height) return;
  const dx = rect.left - next.left;
  const dy = bottom ? rect.bottom - next.bottom : rect.top - next.top;
  const sy = size ? rect.height / next.height : 1;
  // Let the card reflow to its target width before moving it into place.
  if (Math.abs(dx) + Math.abs(dy) + Math.abs(sy - 1) < .5) return;
  node.animate([{ transform: `translate(${dx}px, ${dy}px) scaleY(${sy})`, transformOrigin: bottom ? 'bottom left' : 'top left' },
    { transform: 'none', transformOrigin: bottom ? 'bottom left' : 'top left' }], cardMotion());
}

export function rectContains(rect, x, y) {
  return Boolean(rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom);
}

export function cardMergeHit(cards, x, y, dragged, ownStack) {
  for (const { anchor, rect, clip } of cards) {
    if (anchor === dragged || anchor === ownStack || (clip && !rectContains(clip, x, y))
      || !rectContains(rect, x, y)) continue;
    const edge = Math.min(22, rect.height * .24);
    if (y >= rect.top + edge && y <= rect.bottom - edge) return anchor;
  }
  return null;
}
