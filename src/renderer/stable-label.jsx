import React, { useLayoutEffect, useRef, useState } from 'react';

export function StableLabel({ children, busy = false }) {
  const measure = useRef(null);
  const [width, setWidth] = useState(null);
  useLayoutEffect(() => {
    if (busy && width !== null) return;
    const next = Math.ceil(measure.current?.getBoundingClientRect().width || 0);
    if (next && next !== width) setWidth(next);
  }, [busy, children, width]);
  return <span className="stable-action-label" style={width === null ? undefined : { inlineSize: width }}>
    <span ref={measure} className="stable-action-measure" aria-hidden="true">{children}</span>
    <span className="stable-action-text" key={String(children)}>{children}</span>
  </span>;
}
