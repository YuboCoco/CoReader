import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CARD_MERGE_DELAY, CARD_MIN_HEIGHT, isOverBottomDock, linkedDockKeys, mergeCardGroups, planCardDrop } from '../../src/renderer/card-workspace.mjs';
import { animateCardPosition, mountCardCapsule, trackCardPointer } from '../../src/renderer/card-pointer.mjs';
import { applyWorkspaceDrop, dockedWorkspaceRows } from '../../src/renderer/card-registry.mjs';

export const viewport = () => ({ left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
const clamp = (number, low, high) => Math.min(Math.max(number, low), Math.max(low, high));

export function useWorkspaceGestures(layout, setLayout, root, grid, visible) {
  const [drag, setDrag] = useState(null);
  const [pressed, setPressed] = useState(null);
  const cancel = useRef(null);
  const initial = useRef(null);
  const cards = () => [...(grid.current?.querySelectorAll('[data-card-anchor]:not([hidden])') || [])].map((node) => ({
    key: node.dataset.cardAnchor, slot: node.dataset.slot, floating: node.dataset.floating === 'true',
    rect: node.getBoundingClientRect(), node,
  }));
  const measure = (bottom = false, seeds = []) => {
    initial.current = { bottom, boxes: new Map([...cards().map(({ key, rect }) => [key, rect]), ...seeds]) };
  };
  useLayoutEffect(() => {
    const previous = initial.current;
    initial.current = null;
    if (!previous) return;
    for (const { node, key } of cards()) {
      const saved = previous.boxes.get(key);
      const next = node.getBoundingClientRect();
      animateCardPosition(node, saved, { bottom: previous.bottom && saved && Math.abs(saved.bottom - next.bottom) < 4 });
    }
  });
  useEffect(() => () => cancel.current?.(), []);
  useEffect(() => { if (!visible) cancel.current?.(); }, [visible]);

  function capture(event, key, title, fromDrawer = false, onLift, onTap) {
    if (cancel.current || event.button !== 0 || event.isPrimary === false) return;
    const origin = event.currentTarget.closest('[data-card-anchor], [data-tile]')?.getBoundingClientRect();
    if (!origin) return;
    const bottom = layout.dock === 'bottom';
    const box = layout.floating[key];
    let snapshot;
    let scroll;
    let ghost;
    let hover;
    let mergeTimer;
    let hint;
    let position = { x: event.clientX, y: event.clientY };
    let vertical = bottom && !box && !fromDrawer;
    let moved = false;
    let scrollFrame = 0;
    let startPoint;
    setPressed(key);

    function publish(next) {
      if (JSON.stringify(next) === JSON.stringify(hint)) return;
      hint = next;
      measure(true);
      setDrag({ key, hint });
    }
    function update(point, start) {
      position = point;
      if (!moved && Math.hypot(point.x - start.x, point.y - start.y) < 4) return;
      moved = true;
      const bounds = grid.current.getBoundingClientRect();
      if (!scrollFrame) scrollFrame = requestAnimationFrame(scrollNearEdge);
      vertical = bottom && isOverBottomDock(root.current.getBoundingClientRect(), point.x, point.y, vertical);
      ghost.place(point, vertical);
      const dx = scroll.left - grid.current.scrollLeft;
      const dy = scroll.top - grid.current.scrollTop;
      const translated = snapshot.map((item) => ({ ...item, rect: item.floating ? item.rect : new DOMRect(item.rect.x + dx, item.rect.y + dy, item.rect.width, item.rect.height) }));
      let next = planCardDrop(bounds, translated, key, point.x, point.y, bottom);
      const rect = translated.find((item) => item.key === next.anchor)?.rect;
      if (rect) next.height = rect.height;
      if (next.kind === 'hover' && !mergeCardGroups(layout.groups, key, next.anchor)) {
        next = next.floating ? { kind: 'float' } : { ...next, kind: 'dock' };
      }
      if (next.kind === 'hover') {
        if (hover === next.anchor) return;
        clearTimeout(mergeTimer);
        hover = next.anchor;
        publish(next);
        mergeTimer = setTimeout(() => publish({ ...next, kind: 'merge' }), CARD_MERGE_DELAY);
      } else {
        clearTimeout(mergeTimer);
        hover = null;
        publish(next);
      }
    }
    function scrollNearEdge() {
      scrollFrame = 0;
      const node = grid.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      if (position.x < rect.left || position.x > rect.right || position.y < rect.top || position.y > rect.bottom) return;
      const offset = bottom ? position.x - rect.left : position.y - rect.top;
      const span = bottom ? rect.width : rect.height;
      const delta = offset < 28 ? -Math.ceil((28 - offset) / 2) : offset > span - 28 ? Math.ceil((offset - span + 28) / 2) : 0;
      if (!delta) return;
      const property = bottom ? 'scrollLeft' : 'scrollTop';
      const previous = node[property];
      node[property] += delta;
      if (node[property] !== previous) update(position, startPoint);
    }
    function cleanup() {
      clearTimeout(mergeTimer);
      cancelAnimationFrame(scrollFrame);
      ghost?.remove();
      cancel.current = null;
      setPressed(null);
      if (ghost) { measure(); setDrag(null); }
    }
    cancel.current = trackCardPointer(event, {
      hold: true,
      captureNode: root.current,
      start(point) {
        onLift?.();
        startPoint = point;
        snapshot = cards().map((item) => {
          const peer = layout.rows.find((row) => row.left === item.key || row.right === item.key);
          return { ...item, peer: peer?.left === item.key ? peer.right : peer?.left };
        });
        scroll = { left: grid.current.scrollLeft, top: grid.current.scrollTop };
        ghost = mountCardCapsule(origin, title, vertical, point);
        measure(true);
        setDrag({ key, hint: null });
      },
      move: update,
      finish() {
        const target = hint?.kind === 'hover' ? { ...hint, kind: hint.floating ? 'float' : 'dock' } : hint;
        cleanup();
        if (!moved || !target) return;
        if (target.kind === 'float') {
          const w = clamp(box?.w || origin.width, 260, window.innerWidth - 20);
          const h = clamp(box?.h || origin.height, 240, window.innerHeight - 20);
          setLayout((previous) => applyWorkspaceDrop(previous, key, target, {
            x: clamp(position.x - w / 2, 10, window.innerWidth - w - 10), y: clamp(position.y - 21, 10, window.innerHeight - h - 10), w, h,
          }));
        } else setLayout((previous) => applyWorkspaceDrop(previous, key, target, { height: target.height }));
      },
      cancel(active, released) {
        cleanup();
        if (!active && released && onTap) onTap();
      },
    });
  }

  function resize(event, key, edge, node) {
    if (cancel.current || event.button !== 0 || event.isPrimary === false) return;
    const initialBox = node.getBoundingClientRect();
    const floating = layout.floating[key];
    const peers = floating || layout.dock === 'bottom' ? [key] : linkedDockKeys(dockedWorkspaceRows(layout), key);
    let frames = [];
    let patch = {};
    cancel.current = trackCardPointer(event, {
      captureNode: root.current,
      start() {
        const originals = cards().filter((item) => peers.includes(item.key));
        frames = originals.map(({ rect }) => {
          const overlay = document.createElement('div');
          overlay.className = 'preview-card-resize-box';
          document.body.append(overlay);
          return { rect, overlay };
        });
      },
      move(point, start) {
        const dx = point.x - start.x;
        const dy = point.y - start.y;
        const left = edge.includes('w');
        const top = edge.includes('n');
        const fitWidth = clamp(initialBox.width + (left ? -dx : dx), 140, floating ? window.innerWidth - 12 : 800);
        const fitHeight = clamp(initialBox.height + (top ? -dy : dy), CARD_MIN_HEIGHT, floating ? window.innerHeight - 12 : 1200);
        let x = initialBox.x, y = initialBox.y;
        if (left) x = clamp(initialBox.right - fitWidth, 8, initialBox.right - 140);
        if (top) y = clamp(initialBox.bottom - fitHeight, 8, initialBox.bottom - CARD_MIN_HEIGHT);
        const width = /[ew]/.test(edge) ? (left ? initialBox.right - x : Math.min(fitWidth, floating ? window.innerWidth - x - 8 : 800)) : initialBox.width;
        const height = /[ns]/.test(edge) ? (top ? initialBox.bottom - y : Math.min(fitHeight, floating ? window.innerHeight - y - 8 : 1200)) : initialBox.height;
        patch = floating ? { x, y, w: width, h: height } : layout.dock === 'bottom' ? { width } : { height };
        for (const { overlay, rect } of frames) Object.assign(overlay.style, {
          left: `${floating ? x : rect.left}px`, top: `${floating ? y : rect.top}px`,
          width: `${floating || layout.dock === 'bottom' ? width : rect.width}px`, height: `${layout.dock === 'bottom' && !floating ? rect.height : height}px`,
        });
      },
      finish() {
        frames.forEach(({ overlay }) => overlay.remove());
        cancel.current = null;
        measure();
        setLayout((previous) => floating
          ? { ...previous, floating: { ...previous.floating, [key]: patch } }
          : { ...previous, sizes: { ...previous.sizes, ...Object.fromEntries(peers.map((peer) => [peer, { ...previous.sizes[peer], ...patch }])) } });
      },
      cancel() { frames.forEach(({ overlay }) => overlay.remove()); cancel.current = null; },
    });
  }
  return { drag, pressed, capture, resize, measure, cards };
}
