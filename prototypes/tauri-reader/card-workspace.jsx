import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CARD_KEYS, CARD_TITLES, dockedWorkspaceRows, restoreCardWorkspace, saveCardWorkspace, splitWorkspaceGroup, toggleWorkspaceCard } from '../../src/renderer/card-registry.mjs';
import { placeInDock, sideCardGeometry } from '../../src/renderer/card-workspace.mjs';
import { reducedCardMotion } from '../../src/renderer/card-pointer.mjs';
import { useWorkspaceGestures, viewport } from './workspace-gestures.jsx';
import { CardFrame } from '../../src/renderer/card-frame.jsx';
import { CardPreview } from '../../src/renderer/card-preview.jsx';
import '../../src/renderer/card-workspace.css';

const storageKey = 'coreader-preview-workspace-layout';

export function useCardWorkspace(services) {
  const [initial] = useState(() => {
    try { return JSON.parse(localStorage.getItem(storageKey)); } catch { return null; }
  });
  const [layout, setLayout] = useState(() => restoreCardWorkspace(initial));
  const [ready, setReady] = useState(Boolean(initial));
  const [error, setError] = useState('');
  useEffect(() => {
    if (initial) return;
    let active = true;
    services.legacyLayout().then((snapshot) => {
      if (active && snapshot) setLayout(restoreCardWorkspace(snapshot));
    }).catch((reason) => { if (active) setError(reason.message); }).finally(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, [initial, services]);
  useEffect(() => {
    if (!ready) return;
    try { localStorage.setItem(storageKey, JSON.stringify(saveCardWorkspace(layout))); } catch { /* Keep the current session usable. */ }
  }, [layout, ready]);
  return { layout, setLayout, ready, error };
}

export function ReaderCardWorkspace({ work, selected, select, contents, onModels, onAppearance }) {
  const root = useRef(null);
  const grid = useRef(null);
  const drawer = useRef(null);
  const flipping = useRef(false);
  const [manage, setManage] = useState(false);
  const [menu, setMenu] = useState(null);
  const { layout, setLayout, ready } = work;
  const { enabled, groups, open } = layout;
  const gesture = useWorkspaceGestures(layout, setLayout, root, grid, Boolean(selected));
  const anchorOf = (key) => Object.keys(groups).find((anchor) => groups[anchor].members.includes(key)) || key;
  const chosen = anchorOf(selected);
  const bottom = layout.dock === 'bottom';
  const all = selected === 'all';
  const dockRows = dockedWorkspaceRows(layout, gesture.drag?.key);
  const hint = gesture.drag?.hint;
  const rows = hint?.kind === 'dock' ? placeInDock(dockRows, '__drop', hint) : dockRows;
  const sizes = hint?.split ? {
    ...layout.sizes,
    [hint.anchor]: { ...layout.sizes[hint.anchor], height: hint.height },
    __drop: { height: hint.height },
  } : layout.sizes;
  const positions = sideCardGeometry(rows, sizes, open);
  const order = new Map(rows.flatMap((row) => Object.values(row)).map((key, index) => [key, index + 1]));
  const placement = (key) => {
    const position = positions.slots.get(key);
    return {
      '--card-order': order.get(key),
      '--card-top': position ? position.top + 'px' : undefined,
      '--card-height': position ? position.height + 'px' : undefined,
      '--card-legacy-height': sizes[key]?.height ? sizes[key].height + 'px' : undefined,
      '--card-legacy-width': sizes[key]?.width ? sizes[key].width + 'px' : undefined,
    };
  };

  function enable(key, active) {
    gesture.measure();
    setLayout((previous) => {
      const saved = saveCardWorkspace(previous);
      return restoreCardWorkspace({ ...saved, cards: active ? [...saved.cards, key] : saved.cards.filter((id) => id !== key) });
    });
    if (!active && chosen === anchorOf(key)) select('all');
  }

  function choose(key) {
    const anchor = anchorOf(key);
    setLayout((previous) => {
      const group = previous.groups[anchor];
      return { ...previous, open: { ...previous.open, [anchor]: true },
        groups: group ? { ...previous.groups, [anchor]: { ...group, active: key } } : previous.groups };
    });
    if (!all) select(key);
    else if (layout.floating[anchor]) root.current.querySelector('[data-card-anchor="' + anchor + '"]:not([hidden])')?.focus({ preventScroll: true });
    else requestAnimationFrame(() => root.current?.querySelector('[data-card-anchor="' + anchor + '"]:not([hidden])')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }

  async function flip(key, group, button, keyboard) {
    if (flipping.current) return;
    const next = group.members[(group.members.indexOf(key) + 1) % group.members.length];
    const frame = button.closest('[data-card-anchor]');
    if (keyboard || reducedCardMotion() || !frame?.animate) {
      choose(next);
      if (keyboard) requestAnimationFrame(() => root.current?.querySelector('[data-card="' + next + '"] [aria-label="切换堆叠卡片"]')?.focus());
      return;
    }
    flipping.current = true;
    const out = frame.animate([{ transform: 'perspective(1000px) rotateY(0deg)' },
      { transform: 'perspective(1000px) rotateY(90deg)' }], { duration: 140, easing: 'cubic-bezier(.55,.1,.8,.65)', fill: 'forwards' });
    try {
      await out.finished;
      if (!frame.isConnected || frame.hidden) return;
      flushSync(() => choose(next));
      const entering = root.current.querySelector('[data-card="' + next + '"]:not([hidden])');
      entering?.animate([{ transform: 'perspective(1000px) rotateY(-90deg)' },
        { transform: 'perspective(1000px) rotateY(0deg)' }], { duration: 140, easing: 'cubic-bezier(.2,.35,.45,1)' });
    } catch { /* The card can close while it turns. */ }
    finally { out.cancel(); flipping.current = false; }
  }

  function split(anchor, node) {
    const box = node?.getBoundingClientRect();
    if (!box) return;
    const neighbors = gesture.cards().filter((item) => item.floating && item.key !== anchor).map((item) => item.rect);
    const group = groups[anchor];
    const seeds = group ? [[group.active, box], [group.members.find((key) => key !== group.active), box]] : [];
    gesture.measure(false, seeds);
    setLayout((current) => splitWorkspaceGroup(current, anchor, box, viewport(), neighbors));
  }

  function toggleFloating(key, node) {
    const rect = node?.getBoundingClientRect();
    gesture.measure();
    setLayout((previous) => {
      if (previous.floating[key]) {
        const floating = { ...previous.floating };
        delete floating[key];
        return { ...previous, floating };
      }
      const w = Math.min(390, Math.max(260, rect?.width || 360));
      return { ...previous, floating: { ...previous.floating, [key]: {
        x: Math.max(10, Math.min(rect?.left ?? window.innerWidth - w - 12, window.innerWidth - w - 12)),
        y: Math.max(10, Math.min(rect?.top || 150, window.innerHeight - 260)), w, h: Math.min(500, Math.max(rect?.height || 288, 240)),
      } } };
    });
  }

  function toggleOpen(anchor) {
    gesture.measure(true);
    setLayout((previous) => toggleWorkspaceCard(previous, anchor));
  }

  function anchorDrawer() {
    const rect = root.current.getBoundingClientRect();
    const element = drawer.current;
    element.style.setProperty('--drawer-left', (layout.side === 'left' && !bottom ? rect.right : rect.left) + 'px');
    element.style.setProperty('--drawer-right', (window.innerWidth - rect.right) + 'px');
    element.style.setProperty('--drawer-y', (bottom ? rect.top : rect.top + 12) + 'px');
  }

  function headMenu(event, anchor) {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ anchor, node: event.currentTarget.closest('[data-card-anchor]'),
      x: Math.min(window.innerWidth - 172, event.clientX || rect.left), y: Math.min(window.innerHeight - 130, event.clientY || rect.bottom) });
  }

  return <aside ref={root} className="preview-card-workspace" aria-label="功能栏" hidden={!selected} data-dock={layout.dock} data-side={layout.side}>
    <div className="preview-workspace-toolbar">
      <button type="button" aria-pressed={all} onClick={() => select('all')}>全部卡片</button>
      <button type="button" aria-expanded={manage} onClick={() => {
        if (manage) drawer.current.hidePopover();
        else { anchorDrawer(); drawer.current.showPopover(); }
      }}>管理功能卡片</button>
      <button type="button" onClick={onModels}>模型设置</button>
      <button type="button" onClick={onAppearance}>外观</button>
      <button type="button" onClick={() => select(null)}>收起功能栏</button>
    </div>
    {work.error && <p role="status">{work.error}</p>}
    <nav className="preview-card-buttons" aria-label="切换功能卡片">
      {enabled.map((key) => <button type="button" key={key} aria-pressed={selected === key} onClick={() => {
        choose(key);
        if (all) select(key);
      }}>{CARD_TITLES[key]}</button>)}
    </nav>
    <div ref={drawer} popover="auto" className="preview-manage-cards" aria-label="管理功能卡片" data-bottom={bottom} data-side={layout.side}
      onToggle={(event) => setManage(event.currentTarget.matches(':popover-open'))}>
      <label>功能栏位置 <select value={bottom ? 'bottom' : layout.side} disabled={!ready}
        onChange={(event) => {
          drawer.current.hidePopover();
          setLayout((value) => ({ ...value, dock: event.target.value === 'bottom' ? 'bottom' : 'side',
            side: event.target.value === 'left' ? 'left' : 'right' }));
        }}>
        <option value="right">右侧</option><option value="left">左侧</option><option value="bottom">底部</option>
      </select></label>
      <div className="preview-manage-groups">{[true, false].map((active) => <section key={String(active)}>
        <h3>{active ? '已启用' : '未启用'}</h3>
        <div className="preview-manage-tiles">{CARD_KEYS.filter((key) => enabled.includes(key) === active).map((key) => <div data-tile={key} key={key}>
          <button type="button" className="preview-card-thumbnail" aria-label={'拖动' + CARD_TITLES[key]} disabled={!ready}
            onPointerDown={(event) => {
              if (!all) flushSync(() => select('all'));
              gesture.capture(event, anchorOf(key), CARD_TITLES[key], true, () => drawer.current.hidePopover());
            }}><CardPreview card={key} /></button>
          <label><input type="checkbox" checked={active} disabled={!ready} onChange={(event) => enable(key, event.target.checked)} /> {CARD_TITLES[key]}</label>
        </div>)}</div>
      </section>)}</div>
    </div>
    <div ref={grid} className="preview-card-grid" data-all={all}>
      <div className="preview-card-canvas" style={all && !bottom ? { minHeight: positions.height } : undefined}>
        {hint?.kind === 'dock' && <div className="preview-drop-card" data-slot={positions.slots.get('__drop')?.slot}
          style={placement('__drop')} role="status" aria-label="放置卡片" />}
        {CARD_KEYS.map((key) => {
          const anchor = anchorOf(key);
          const group = groups[anchor];
          const position = positions.slots.get(anchor);
          const box = all ? layout.floating[anchor] : null;
          const openCard = open[anchor] !== false;
          const visible = enabled.includes(key) && gesture.drag?.key !== anchor && (all ? Boolean(position || box) : chosen === anchor)
            && (!group || group.active === key);
          const dragging = (event, onTap) => gesture.capture(event, anchor, CARD_TITLES[key], false, () => {
            if (!all) flushSync(() => select('all'));
          }, onTap);
          const grip = openCard && <button type="button" className="preview-card-grip" aria-label={'拖动' + CARD_TITLES[key]}
            onKeyDown={(event) => { if (event.shiftKey && event.key === 'F10') headMenu(event, anchor); }}
            onPointerDown={(event) => dragging(event)}>•••</button>;
          const actions = openCard && <div className="preview-card-actions">
            {group && <button type="button" aria-label="切换堆叠卡片" onClick={(event) => void flip(key, group, event.currentTarget, event.detail === 0)}>⇄</button>}
            {group && <button type="button" aria-label="拆分卡片"
              onClick={(event) => split(anchor, event.currentTarget.closest('[data-card-anchor]'))}>⇱</button>}
            {all && <button type="button" aria-label={box ? '停靠卡片' : '悬浮卡片'}
              onClick={(event) => toggleFloating(anchor, event.currentTarget.closest('[data-card-anchor]'))}>{box ? '停靠' : '悬浮'}</button>}
            <button type="button" aria-label="折叠卡片" aria-expanded onClick={() => toggleOpen(anchor)}>−</button>
          </div>;
          const edges = !all || !openCard ? [] : box ? ['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se'] : bottom ? ['e', 'w'] : ['s'];
          return <CardFrame title={CARD_TITLES[key]} grip={grip} actions={actions} collapsed={!openCard} hidden={!visible}
            key={key} tabIndex={-1} className="preview-card-frame" data-card={key} data-card-anchor={anchor} data-slot={position?.slot}
            data-floating={Boolean(box) || undefined} data-collapsed={!openCard || undefined}
            data-pressed={gesture.pressed === anchor || undefined} data-merge={hint?.kind === 'merge' && hint.anchor === anchor || undefined}
            style={all ? { ...placement(anchor), ...(box ? { '--card-float-x': box.x + 'px', '--card-float-y': box.y + 'px',
              '--card-float-w': box.w + 'px', '--card-float-h': box.h + 'px' } : {}) } : undefined}
            headerProps={{ onContextMenu: (event) => headMenu(event, anchor) }}
            capsule={<button type="button" className="preview-card-capsule" aria-label="展开卡片" title={CARD_TITLES[key]}
              onContextMenu={(event) => headMenu(event, anchor)}
              onPointerDown={(event) => dragging(event, () => toggleOpen(anchor))}
              onClick={(event) => { if (event.detail === 0) toggleOpen(anchor); }}>{CARD_TITLES[key]}</button>}
            overlays={<>{edges.map((edge) => <div key={edge} className={'preview-resize-handle is-' + edge} data-edge={edge}
                onPointerDown={(event) => gesture.resize(event, anchor, edge, event.currentTarget.closest('[data-card-anchor]'))} />)}
              {hint?.kind === 'merge' && hint.anchor === anchor && <span className="preview-card-merge-label" role="status">松手合并</span>}</>}>
            {contents(key, visible && Boolean(selected) && openCard)}
          </CardFrame>;
        })}
      </div>
    </div>
    {menu && <CardContextMenu menu={menu} dismiss={() => setMenu(null)} onToggle={() => toggleOpen(menu.anchor)}
      onFloat={() => toggleFloating(menu.anchor, menu.node)} />}
  </aside>;
}

function CardContextMenu({ menu, dismiss, onToggle, onFloat }) {
  const ref = useRef(null);
  useLayoutEffect(() => { ref.current.showPopover(); }, []);
  return <div ref={ref} popover="auto" className="preview-card-context" style={{ left: menu.x, top: menu.y }}
    onToggle={(event) => { if (!event.currentTarget.matches(':popover-open')) dismiss(); }}>
    <button type="button" onClick={() => { onToggle(); dismiss(); }}>展开或折叠</button>
    <button type="button" onClick={() => { onFloat(); dismiss(); }}>停靠或悬浮</button>
  </div>;
}
