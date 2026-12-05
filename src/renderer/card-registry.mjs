import { detachCardGroup, linkedDockKeys, mergeCardGroups, normalizeCardGroups, normalizeDockRows, placeInDock, planDockedSplit, planFloatingSplit } from './card-workspace.mjs';

export const ANALYSIS_CARD_KEYS = ['summary', 'references', 'figure', 'agent'];
export const CARD_OPEN_FIELDS = {
  selection: 'selectionCardOpen', recent: 'recentOpen', terms: 'termsOpen', marks: 'marksOpen',
  notes: 'notesOpen', album: 'albumOpen', ambient: 'ambientOpen', clock: 'clockOpen',
};
export const CARD_TITLES = {
  selection: '划词翻译', recent: '最近阅读', terms: '术语解释', marks: '高亮与批注', notes: '笔记',
  summary: '论文分析', references: '参考文献', figure: '内容解析', agent: '阅读助手',
  album: '相册', ambient: '白噪音', clock: '时钟',
};
export const CARD_KEYS = Object.keys(CARD_TITLES);
export const CARD_LAYOUT_FIELDS = [
  'dock', 'sideDock', 'sectionOrder', 'cards', 'floatingCards', 'cardWidths', 'cardHeights', 'featureColumns', 'featureCardColumns',
  'dockRows', 'cardGroups', 'sideWidth', 'dualSideWidth', 'sideHeight', 'sideTopWidth', 'sideTopHeight', 'selectionSplit', 'selectionWidthSplit',
  ...Object.values(CARD_OPEN_FIELDS), 'analysisOpen',
];

export function restoreCardWorkspace(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) value = {};
  const cards = Array.isArray(value.cards) ? value.cards : CARD_KEYS;
  const enabled = Array.isArray(value.sectionOrder)
    ? [...new Set([...value.sectionOrder.filter((key) => cards.includes(key)), ...cards])]
    : [...new Set(cards)];
  const valid = enabled.filter((key) => CARD_KEYS.includes(key));
  const groups = normalizeCardGroups(value.cardGroups, valid);
  const members = new Set(Object.values(groups).flatMap((group) => group.members.slice(1)));
  const anchors = valid.filter((key) => !members.has(key));
  const open = Object.fromEntries(CARD_KEYS.map((key) => [key,
    (CARD_OPEN_FIELDS[key] ? value[CARD_OPEN_FIELDS[key]] : value.analysisOpen?.[key]) !== false,
  ]));
  const sizes = Object.fromEntries(anchors.flatMap((key) => {
    const height = value.cardHeights?.[key];
    const width = value.cardWidths?.[key];
    return Number.isFinite(height) || Number.isFinite(width) ? [[key, {
      height: Number.isFinite(height) ? Math.max(155, Math.min(1200, height)) : undefined,
      width: Number.isFinite(width) ? Math.max(140, Math.min(800, width)) : undefined,
    }]] : [];
  }));
  const floating = Object.fromEntries(anchors.flatMap((key) => {
    const box = value.floatingCards?.[key];
    return box && ['x', 'y', 'w', 'h'].every((part) => Number.isFinite(box[part])) && box.w > 0 && box.h > 0
      ? [[key, { x: box.x, y: box.y, w: box.w, h: box.h }]] : [];
  }));
  return { enabled: valid, groups, open, rows: normalizeDockRows(value.dockRows, anchors, value.featureColumns, value.featureCardColumns),
    dock: value.dock === 'bottom' ? 'bottom' : 'side',
    side: value.sideDock === 'left' ? 'left' : 'right', sizes, floating };
}

export function saveCardWorkspace(layout) {
  return {
    cards: layout.enabled, dockRows: layout.rows, cardGroups: layout.groups,
    floatingCards: layout.floating,
    dock: layout.dock, sideDock: layout.side,
    cardHeights: Object.fromEntries(Object.entries(layout.sizes).map(([key, value]) => [key, value.height])),
    cardWidths: Object.fromEntries(Object.entries(layout.sizes).map(([key, value]) => [key, value.width])),
    ...Object.fromEntries(Object.entries(CARD_OPEN_FIELDS).map(([key, field]) => [field, layout.open[key]])),
    analysisOpen: Object.fromEntries(ANALYSIS_CARD_KEYS.map((key) => [key, layout.open[key]])),
  };
}

export function moveWorkspaceCard(layout, key, target) {
  return { ...layout, rows: placeInDock(layout.rows, key, target) };
}

export function dockedWorkspaceRows(layout, omit) {
  const members = new Set(Object.values(layout.groups).flatMap(({ members }) => members.slice(1)));
  const keys = layout.enabled.filter((key) => key !== omit && !members.has(key) && !layout.floating[key]);
  return normalizeDockRows(layout.rows, keys);
}

export function applyWorkspaceDrop(layout, key, target, geometry) {
  const enabled = layout.enabled.includes(key) ? layout.enabled : [...layout.enabled, key];
  const floating = { ...layout.floating };
  delete floating[key];
  const open = { ...layout.open, [key]: true };
  if (target.kind === 'merge') {
    const groups = mergeCardGroups(layout.groups, key, target.anchor);
    return groups ? { ...layout, enabled, floating, groups, open: { ...open, [target.anchor]: true } } : layout;
  }
  if (target.kind === 'float') {
    floating[key] = geometry;
    return { ...layout, enabled, floating, open };
  }
  const rows = placeInDock(dockedWorkspaceRows(layout, key), key, target);
  const sizes = { ...layout.sizes };
  if (target.split && target.anchor) {
    const height = Math.max(155, geometry?.height || sizes[target.anchor]?.height || 252);
    sizes[key] = { ...sizes[key], height };
    sizes[target.anchor] = { ...sizes[target.anchor], height };
  }
  return { ...layout, enabled, floating, open, rows, sizes };
}

export function splitWorkspaceGroup(layout, anchor, source, bounds, neighbors) {
  const group = layout.groups[anchor];
  if (!group) return layout;
  const key = group.active;
  const { nextAnchor, groups } = detachCardGroup(layout.groups, key);
  const open = { ...layout.open, [key]: true, [nextAnchor]: true };
  const sizes = { ...layout.sizes, [key]: { ...layout.sizes[anchor] }, [nextAnchor]: { ...layout.sizes[anchor] } };
  if (layout.floating[anchor]) {
    const box = planFloatingSplit(source, bounds, neighbors, { w: source.width, h: source.height });
    return { ...layout, groups, floating: { ...layout.floating, [nextAnchor]: layout.floating[anchor], [key]: box }, open, sizes };
  }
  const current = dockedWorkspaceRows(layout).map((row) => Object.fromEntries(Object.entries(row)
    .map(([slot, member]) => [slot, member === anchor ? nextAnchor : member])));
  const rows = planDockedSplit(current, nextAnchor, key, layout.dock !== 'bottom', layout.side === 'left' ? 'right' : 'left').rows;
  return { ...layout, groups, rows, open, sizes };
}

export function toggleWorkspaceCard(layout, key) {
  const value = layout.open[key] === false;
  const peers = layout.dock === 'bottom' ? [key] : linkedDockKeys(dockedWorkspaceRows(layout), key);
  return { ...layout, open: { ...layout.open, ...Object.fromEntries(peers.map((peer) => [peer, value])) } };
}
