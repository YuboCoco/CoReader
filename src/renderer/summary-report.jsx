import React, { useLayoutEffect, useRef, useState } from 'react';
import { useWideReaderCard } from './reader-card-width.mjs';

export function SummaryReport({ report, label, overview }) {
  const [measure, wide] = useWideReaderCard();
  const [selection, setSelection] = useState('');
  const reading = useRef(null);
  const current = useRef('');
  const scroller = useRef(null);
  const sections = report.sections;
  const split = wide && sections.length > 1;
  const selected = sections.find(section => section.id === selection)?.id ?? sections[0]?.id;

  useLayoutEffect(() => {
    const node = scroller.current;
    const previous = reading.current;
    reading.current = { split, sections };
    if (!previous || previous.sections !== sections) {
      current.current = selected;
      return;
    }
    if (split && !previous.split) {
      setSelection(current.current || selected);
      node.scrollTop = 0;
    } else if (!split && previous.split) {
      const section = [...node.children].find(child => child.dataset.reportSection === selected);
      if (section) node.scrollTop = section.offsetTop;
    }
  }, [split, sections, selected]);

  function trackReading() {
    if (split || !sections.length) return;
    const node = scroller.current;
    const section = Array.from(node.children).findLast(child => child.offsetTop <= node.scrollTop + 4);
    if (section) current.current = section.dataset.reportSection;
  }

  return <div className="elr-summary-report" ref={measure} data-split={split || undefined}>
    {split && <nav aria-label={label} className="elr-summary-sections">
      {sections.map(section => <button key={section.id} type="button"
        aria-current={section.id === selected ? 'true' : undefined} onClick={() => {
          if (section.id === selected) return;
          setSelection(section.id);
          current.current = section.id;
          scroller.current.scrollTop = 0;
        }}>{section.title || overview}</button>)}
    </nav>}
    <div className="elr-summary-reading" ref={scroller} onScroll={trackReading} tabIndex={0} aria-label={label}>
      {sections.length ? sections.map(section => <section key={section.id} data-report-section={section.id}
        hidden={split && selected !== section.id}>{section.nodes}</section>) : report.nodes}
    </div>
  </div>;
}
