import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { effortLabels } from '../model-capabilities.mjs';

const intensity = {
  none: [0, 0], minimal: [2, 8], low: [4, 12], medium: [7, 17], high: [10, 23],
  xhigh: [13, 28], max: [16, 33], ultra: [18, 38],
};
const particles = Array.from({ length: 18 }, (_, index) => ({
  '--elr-particle-phase': -((index * .61803398875) % 1),
  '--elr-particle-y': (15 + (index * 23 % 71)) + '%',
  '--elr-particle-drift': (index % 2 ? -2 : 2) + 'px',
  '--elr-particle-size': (index % 3 === 0 ? 2.5 : index % 2 === 0 ? 1.8 : 1.3) + 'px',
}));

const thumbDiameter = 22;
const endInset = 13;
const geometry = { '--elr-thumb-size': thumbDiameter + 'px', '--elr-thumb-inset': endInset + 'px' };

export function AgentStrength({ levels, level, label, open, onChange, onDenseLabels }) {
  const track = useRef(null);
  const labels = useRef(null);
  const gesture = useRef(null);
  const pointerBounds = useRef(null);
  const [activePage, setActivePage] = useState(() => !document.hidden);
  const id = levels[level];
  const [count, speed] = intensity[id] ?? intensity.none;

  useLayoutEffect(() => {
    if (!open) return;
    const container = labels.current;
    const layout = () => {
      const width = container.clientWidth;
      if (!width) return;
      const items = Array.from(container.children, (element, index) => {
        const size = element.offsetWidth;
        const center = endInset + (width - 2 * endInset) * index / (levels.length - 1);
        return { element, left: Math.max(0, Math.min(width - size, center - size / 2)), size };
      });
      const fits = items.every((item, index) => !index || item.left >= items[index - 1].left + items[index - 1].size + 6);
      const visible = fits ? items : [items[level]];
      if (!fits) for (const item of [items[0], items.at(-1)]) {
        if (visible.every(other => item.left >= other.left + other.size + 6 || other.left >= item.left + item.size + 6)) visible.push(item);
      }
      for (const item of items) {
        item.element.style.left = item.left + 'px';
        item.element.style.visibility = visible.includes(item) ? 'visible' : 'hidden';
      }
      onDenseLabels(!fits);
    };
    const observer = new ResizeObserver(layout);
    observer.observe(container);
    for (const item of container.children) observer.observe(item);
    layout();
    return () => observer.disconnect();
  }, [level, levels.length, open, onDenseLabels]);

  useEffect(() => {
    if (!open) return;
    const update = () => setActivePage(!document.hidden);
    update();
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, [open]);

  function endGesture(event, commit = false) {
    const held = gesture.current;
    if (held?.pointer !== event.pointerId) return;
    gesture.current = null;
    if (held.dragging) track.current.dataset.motion = 'settle';
    track.current.style.removeProperty('--elr-strength-drag');
    if (commit) onChange(levels[Number(event.currentTarget.value)]);
  }

  return <><div ref={track} className="elr-agent-strength-track"
    data-flow={open && activePage && count > 0 || undefined}
    data-effort={id} style={{
      ...geometry,
      '--elr-strength': level / (levels.length - 1),
      '--elr-particle-speed': speed || 1,
      '--elr-strength-glow': count / 18,
    }}>
    <div className="elr-agent-strength-rail" aria-hidden="true">
      <div className="elr-agent-strength-well">
        <div className="elr-agent-strength-fill" />
        <div className="elr-agent-strength-flow">
          {particles.map((particle, index) => <span key={index} style={particle} data-lit={index < count || undefined} />)}
        </div>
      </div>
      <span className="elr-agent-strength-thumb" />
    </div>
    <input type="range" min="0" max={levels.length - 1} step="1" value={level} aria-label="推理强度"
      aria-valuetext={label + '，第 ' + (level + 1) + ' 档，共 ' + levels.length + ' 档'}
      title={label}
      onChange={event => onChange(levels[Number(event.currentTarget.value)])}
      onPointerEnter={event => { pointerBounds.current = event.currentTarget.getBoundingClientRect(); }}
      onPointerLeave={event => {
        pointerBounds.current = null;
        event.currentTarget.title = label;
      }}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        delete track.current.dataset.motion;
        gesture.current = { pointer: event.pointerId, start: event.clientX, left: bounds.left + endInset,
          span: Math.max(1, bounds.width - 2 * endInset), dragging: false };
      }}
      onPointerMove={event => {
        const held = gesture.current;
        if (!held || held.pointer !== event.pointerId) {
          const bounds = pointerBounds.current;
          if (bounds && event.pointerType === 'mouse') {
            const index = Math.round((event.clientX - bounds.left - endInset) / Math.max(1, bounds.width - 2 * endInset) * (levels.length - 1));
            event.currentTarget.title = effortLabels[levels[Math.max(0, Math.min(levels.length - 1, index))]];
          }
          return;
        }
        if (!held.dragging && Math.abs(event.clientX - held.start) < 3) return;
        held.dragging = true;
        track.current.dataset.motion = 'drag';
        track.current.style.setProperty('--elr-strength-drag', Math.max(0, Math.min(1, (event.clientX - held.left) / held.span)));
      }}
      onPointerUp={event => endGesture(event, true)}
      onPointerCancel={endGesture} onLostPointerCapture={endGesture}
      onKeyDown={event => {
        delete track.current.dataset.motion;
        if ((event.key === 'Home' && level === 0) || (event.key === 'End' && level === levels.length - 1)) onChange(id);
      }} />
  </div>
  <div ref={labels} className="elr-agent-strength-labels" aria-hidden="true">
    {levels.map((value, index) => <span key={value} data-current={index === level || undefined}>{effortLabels[value]}</span>)}
  </div></>;
}
