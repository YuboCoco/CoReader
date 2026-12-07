import { motionTiming } from './surface-motion.js';
const margin = 16;
const gap = 8;
const viewportChrome = '.elr-reader-capsule, .pl-masthead, .model-center-chrome, [data-elr-fixed-bar]';
const managedNative = '.elr-agent-model-menu, .elr-notes-popover, .elr-reader-options, .elr-zoom-menu, .elr-analysis-info';

function viewportBounds(anchor, inset) {
  const viewport = window.visualViewport;
  const x = viewport?.offsetLeft || 0;
  const y = viewport?.offsetTop || 0;
  const width = viewport?.width || window.innerWidth;
  const height = viewport?.height || window.innerHeight;
  const frame = getComputedStyle(document.documentElement);
  const titlebar = document.fullscreenElement ? 0 : parseFloat(frame.getPropertyValue('--dsh-frame-chrome-top'))
    || parseFloat(frame.getPropertyValue('--dsh-frame-top-clearance')) || 0;
  const left = x + Math.min(inset, width / 4);
  const right = x + width - Math.min(inset, width / 4);
  const frameTop = Math.max(y, titlebar);
  const frameBottom = y + height;
  let top = frameTop + Math.min(inset, height / 4);
  let bottom = frameBottom - Math.min(inset, height / 4);
  const target = anchor instanceof Element ? anchor.getBoundingClientRect() : null;
  for (const node of document.querySelectorAll(viewportChrome)) {
    if (target && node.contains(anchor)) continue;
    const box = node.getBoundingClientRect();
    if (!box.width || !box.height || getComputedStyle(node).visibility === 'hidden') continue;
    if (target && (target.right <= box.left || target.left >= box.right)) continue;
    if (box.top <= frameTop + margin + 35 && box.bottom > top) top = box.bottom + inset;
    else if (box.bottom >= frameBottom - margin - 35 && box.top < bottom) bottom = box.top - inset;
  }
  return { left, right, top: Math.min(top, bottom - 1), bottom };
}

export function floatingViewport(anchor) {
  return viewportBounds(anchor, margin);
}

const clamp = (value, min, max) => Math.max(min, Math.min(value, Math.max(min, max)));

function anchorIsVisible(anchor, rect, bounds) {
  let { left, top, right, bottom } = bounds;
  for (let parent = anchor.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const clip = parent.getBoundingClientRect();
    if (overflowX !== 'visible') { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
    if (overflowY !== 'visible') { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
  }
  return rect.bottom > top && rect.top < bottom && rect.right > left && rect.left < right;
}

export function watchFloatingSurface(node, anchor, { point, matchWidth = false, layout, dismiss } = {}) {
  let frame = 0;
  let fading;
  const position = () => {
    frame = 0;
    if (!node.isConnected || !anchor?.isConnected || !node.getClientRects().length) return;
    const bounds = floatingViewport(anchor);
    const target = anchor.getBoundingClientRect();
    if (!anchorIsVisible(anchor, target, viewportBounds(anchor, 0))) {
      dismiss?.();
      return;
    }
    if (layout) layout(bounds, target);
    const effective = point ? { left: point.x, right: point.x, top: point.y, bottom: point.y } : target;
    const width = bounds.right - bounds.left;
    const height = bounds.bottom - bounds.top;
    node.style.maxWidth = width + 'px';
    if (matchWidth) node.style.width = Math.min(target.width, width) + 'px';
    const below = Math.min(height, bounds.bottom - effective.bottom - gap);
    const above = Math.min(height, effective.top - gap - bounds.top);
    const natural = Math.min(height, node.scrollHeight + Math.max(0, node.offsetHeight - node.clientHeight));
    const down = below >= natural || below >= above;
    const available = Math.max(1, down ? below : above);
    const size = Math.min(natural, available);
    node.style.maxHeight = available + 'px';
    node.style.left = clamp(effective.left, bounds.left, bounds.right - node.offsetWidth) + 'px';
    node.style.top = clamp(down ? effective.bottom + gap : effective.top - gap - size, bounds.top, bounds.bottom - size) + 'px';
  };
  const schedule = () => { if (!frame) frame = requestAnimationFrame(position); };
  const outside = (event) => {
    if (!(event.target instanceof Node) || node.contains(event.target) || fading || !dismiss) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || typeof node.animate !== 'function') {
      dismiss();
      return;
    }
    fading = node.animate([{ opacity: getComputedStyle(node).opacity }, { opacity: 0 }], { ...motionTiming('sm', 'exit'), fill: 'forwards' });
    fading.finished.then(dismiss, () => {});
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
  observer?.observe(node);
  observer?.observe(anchor);
  node.dataset.elrManagedFloat = '';
  position();
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule, true);
  window.addEventListener('wheel', outside, { capture: true, passive: true });
  window.visualViewport?.addEventListener('resize', schedule);
  return () => {
    cancelAnimationFrame(frame);
    fading?.cancel();
    observer?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule, true);
    window.removeEventListener('wheel', outside, true);
    window.visualViewport?.removeEventListener('resize', schedule);
  };
}

export function installFloatingSurfaces() {
  const active = new Map();
  let trigger;
  function remember(event) {
    const source = event.target.closest?.('button, [role="button"]');
    if (source) trigger = source;
  }
  function toggle(event) {
    const node = event.target;
    if (!node.matches?.(managedNative)) return;
    active.get(node)?.();
    active.delete(node);
    delete node.dataset.elrPositioning;
    if (event.newState !== 'open') return;
    const selector = node.id && `[popovertarget="${CSS.escape(node.id)}"], [aria-controls="${CSS.escape(node.id)}"]`;
    const anchor = event.source || (selector && document.querySelector(selector)) || trigger;
    if (!(anchor instanceof Element)) return;
    active.set(node, watchFloatingSurface(node, anchor, { dismiss() {
      if (node.matches(':popover-open')) node.hidePopover();
    } }));
  }
  function prepare(event) {
    if (event.newState === 'open' && event.target.matches?.(managedNative)) event.target.dataset.elrPositioning = '';
  }
  const removed = new MutationObserver(() => {
    for (const [node, stop] of active) if (!node.isConnected) { stop(); active.delete(node); }
  });
  removed.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('click', remember, true);
  document.addEventListener('beforetoggle', prepare, true);
  document.addEventListener('toggle', toggle, true);
  return () => {
    document.removeEventListener('click', remember, true);
    document.removeEventListener('beforetoggle', prepare, true);
    document.removeEventListener('toggle', toggle, true);
    removed.disconnect();
    active.forEach((stop) => stop());
  };
}
