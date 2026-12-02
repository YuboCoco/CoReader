export const CARD_CAPSULE_WIDTH = 184;
export const CARD_CAPSULE_HEIGHT = 42;
export const CARD_MERGE_DELAY = 350;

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
