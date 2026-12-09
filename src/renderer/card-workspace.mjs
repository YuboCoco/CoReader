export const CARD_CAPSULE_WIDTH = 184;
export const CARD_CAPSULE_HEIGHT = 42;
export const CARD_MERGE_DELAY = 350;
export const CARD_HOLD_DELAY = 220;
export const CARD_MIN_HEIGHT = 155;
export const CARD_GAP = 8;

const dockPairHoldMs = 180;

export function trackDockPair(onReady) {
  let candidate;
  let ready = false;
  let shown = false;
  let timer;

  const needsHold = (target) => target && !target.origin && (target.split || target.fillsSlot);
  const sameSlot = (target) => candidate && target.row === candidate.row && target.anchor === candidate.anchor
    && target.slot === candidate.slot;
  const clear = () => {
    clearTimeout(timer);
    candidate = null;
    ready = false;
    shown = false;
  };

  return {
    preview(target) {
      if (!needsHold(target)) {
        if (candidate) clear();
        return target;
      }
      if (sameSlot(target)) {
        shown = ready;
        return shown ? target : null;
      }
      clear();
      candidate = target;
      timer = setTimeout(() => {
        ready = true;
        onReady();
      }, dockPairHoldMs);
      return null;
    },
    drop(target) {
      return !needsHold(target) || (shown && sameSlot(target)) ? target : null;
    },
    clear,
  };
}

export function isOverBottomDock(rect, x, y, wasVertical) {
  if (!rect) return false;
  const edge = wasVertical ? -4 : 4;
  return x >= rect.left + edge && x <= rect.right - edge
    && y >= rect.top + edge && y <= rect.bottom - edge;
}

export function mergeCardGroups(groups, key, anchor) {
  const members = groups[anchor]?.members ?? [anchor];
  if (anchor === key || groups[key] || members.includes(key) || members.length >= 3) return null;
  return { ...groups, [anchor]: { members: [...members, key], active: key } };
}

export function detachCardGroup(groups, key) {
  const entry = Object.entries(groups).find(([, group]) => group.members.includes(key));
  if (!entry) return null;
  const [anchor, group] = entry;
  const members = group.members.filter((member) => member !== key);
  const nextAnchor = members[0];
  const next = { ...groups };
  delete next[anchor];
  if (members.length > 1) next[nextAnchor] = { members, active: members.includes(group.active) ? group.active : nextAnchor };
  return { anchor, nextAnchor, groups: next };
}

export function linkedDockKeys(rows, key) {
  const index = rows.findIndex((row) => row.left === key || row.right === key);
  const pair = rows[index];
  return pair?.left && pair?.right && rows[index + 1]?.wide ? [pair.left, pair.right] : [key];
}

export function sideCardGeometry(rows, sizes, open) {
  const slots = new Map();
  const ends = { left: 0, right: 0 };
  function add(key, slot, top, height) { slots.set(key, { slot, top, height }); }
  for (const row of rows) {
    const heightFor = (key) => open[key] === false ? CARD_CAPSULE_HEIGHT : sizes[key]?.height || 252;
    if (row.wide) {
      const top = Math.max(ends.left, ends.right);
      const height = heightFor(row.wide);
      add(row.wide, 'wide', top, height);
      ends.left = ends.right = top + height + CARD_GAP;
      continue;
    }
    for (const slot of ['left', 'right']) if (row[slot]) {
      const height = heightFor(row[slot]);
      add(row[slot], slot, ends[slot], height);
      ends[slot] += height + CARD_GAP;
    }
  }
  return { slots, height: Math.max(ends.left, ends.right) };
}

export function planCardDrop(bounds, cards, source, x, y, bottom = false) {
  const inside = (rect) => rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  const hit = cards.find((item) => item.key !== source && inside(item.rect));
  if (hit?.floating) return { kind: 'hover', anchor: hit.key, floating: true };
  if (!inside(bounds)) return { kind: 'float' };
  const card = hit || cards.find((item) => item.key !== source && !item.floating && (bottom
    ? x < item.rect.right : y < item.rect.bottom));
  if (!card) return { kind: 'dock', slot: 'wide', after: true };
  const { key, rect, slot } = card;
  const fx = (x - rect.left) / Math.max(1, rect.width);
  const fy = (y - rect.top) / Math.max(1, rect.height);
  if (!hit || (bottom ? fx < .24 || fx > .76 : fy < .2 || fy > .8)) {
    return { kind: 'dock', anchor: key, slot: 'wide', after: bottom ? fx > .5 : fy > .5 };
  }
  if (!bottom && (fx < .24 || fx > .76)) {
    const side = fx < .5 ? 'left' : 'right';
    if (slot === 'wide') return { kind: 'dock', anchor: key, slot: side, split: true };
    if (card.peer === source && slot === side) return { kind: 'dock', anchor: key, slot: side, split: true };
  }
  return { kind: 'hover', anchor: key, slot: 'wide', after: bottom ? fx > .5 : fy > .5 };
}

export function normalizeDockRows(rows, keys, previousColumns, columnByKey) {
  if (!Array.isArray(rows)) {
    if (Number(previousColumns) !== 2) return keys.map((key) => ({ wide: key }));
    const columns = [[], []];
    keys.forEach((key, index) => {
      const saved = columnByKey?.[key];
      columns[saved === 0 || saved === 1 ? saved : index % 2].push(key);
    });
    return Array.from({ length: Math.max(...columns.map((column) => column.length)) }, (_, index) => {
      const [left, right] = columns.map((column) => column[index]);
      return left && right ? { left, right } : { wide: left || right };
    });
  }
  const remaining = new Set(keys);
  const visible = rows.flatMap((row) => {
    const clean = {};
    for (const slot of row?.wide ? ['wide'] : ['left', 'right']) {
      if (remaining.delete(row?.[slot])) clean[slot] = row[slot];
    }
    if (row?.left && row?.right && Object.keys(clean).length === 1) return [{ wide: Object.values(clean)[0] }];
    return Object.keys(clean).length ? [clean] : [];
  });
  return [...visible, ...[...remaining].map((key) => ({ wide: key }))];
}

export function placeInDock(rows, key, target = {}) {
  const { anchor, slot = 'wide', after = true, split = false, fillsSlot = false } = target;
  if (key === anchor) return rows;
  const trimmed = rows.flatMap((row) => {
    const rest = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== key));
    if (Object.keys(rest).length === 1 && (Object.values(row).includes(key))) {
      return [{ wide: Object.values(rest)[0] }];
    }
    return Object.keys(rest).length ? [rest] : [];
  });
  const index = trimmed.findIndex((row) => Object.values(row).includes(anchor));
  if (index < 0) return [...trimmed, { wide: key }];
  const row = trimmed[index];
  if (slot !== 'wide' && ((fillsSlot && !row.wide && !row[slot]) || (split && row.wide))) {
    const opposite = slot === 'left' ? 'right' : 'left';
    trimmed[index] = { [opposite]: row.wide ?? row[opposite], [slot]: key };
  } else trimmed.splice(index + Number(after), 0, { wide: key });
  return trimmed;
}

export function planDockedSplit(rows, anchor, key, canPair, preferredSide) {
  const index = rows.findIndex((row) => Object.values(row).includes(anchor));
  if (index < 0) return { rows: [...rows, { wide: key }], direction: preferredSide };
  const row = rows[index];
  if (canPair && (row.wide || !row.left || !row.right)) {
    const direction = row.wide ? preferredSide : row.left ? 'right' : 'left';
    return { direction, rows: placeInDock(rows, key, {
      anchor, slot: direction, split: Boolean(row.wide), fillsSlot: !row.wide,
    }) };
  }
  const preservesPair = row.left && row.right && rows[index + 1]?.wide;
  const after = index + (preservesPair ? 2 : 1);
  return { direction: preferredSide, rows: [...rows.slice(0, after), { wide: key }, ...rows.slice(after)] };
}

export function planFloatingSplit(source, bounds, neighbors, size) {
  const gap = 12;
  const w = Math.min(size.w, bounds.right - bounds.left);
  const h = Math.min(size.h, bounds.bottom - bounds.top);
  const clamp = (value, first, last) => Math.max(first, Math.min(last, value));
  const row = neighbors.filter((box) => box.top < source.top + h && box.bottom > source.top);
  const leftWall = Math.max(bounds.left, ...row.filter((box) => box.right <= source.left).map((box) => box.right));
  const rightWall = Math.min(bounds.right, ...row.filter((box) => box.left >= source.right).map((box) => box.left));
  const side = source.left - leftWall > rightWall - source.right ? 'left' : 'right';
  const sides = side === 'left' ? ['left', 'right'] : ['right', 'left'];
  const yOptions = [source.top, source.bottom + gap, source.top - h - gap];
  const candidate = (direction, top) => ({
    direction, w, h,
    x: clamp(direction === 'left' ? source.left - gap - w : source.right + gap, bounds.left, bounds.right - w),
    y: clamp(top, bounds.top, bounds.bottom - h),
  });
  const occupied = [source, ...neighbors];
  for (const y of yOptions) {
    for (const direction of sides) {
      const box = candidate(direction, y);
      if (!occupied.some((other) => box.x < other.right + gap && box.x + w > other.left - gap
        && box.y < other.bottom + gap && box.y + h > other.top - gap)) return box;
    }
  }
  return candidate(side, source.top + 28);
}

export function normalizeCardGroups(groups, keys) {
  const available = new Set(keys);
  return Object.fromEntries(Object.entries(groups ?? {}).flatMap(([anchor, group]) => {
    if (!Array.isArray(group?.members) || !available.delete(anchor)) return [];
    const members = [anchor];
    for (const key of group.members) {
      if (members.length === 3) break;
      if (available.delete(key)) members.push(key);
    }
    return members.length > 1 ? [[anchor, { members, active: members.includes(group.active) ? group.active : anchor }]] : [];
  }));
}
