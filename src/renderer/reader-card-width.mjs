import { useCallback, useRef, useState } from 'react';

export function wideReaderCard(previous, width, height, usableWidth, minimum = 520) {
  if (![width, height, usableWidth].every(value => Number.isFinite(value) && value > 0)) return previous;
  if (height >= width || usableWidth < minimum) return false;
  return previous ? width / height > 1.05 : width / height >= 1.15;
}

export function useWideReaderCard(minimum = 520) {
  const current = useRef(false);
  const [wide, setWide] = useState(false);
  const ref = useCallback((element) => {
    if (!element) return;
    const frame = element.closest('.elr-sec');
    if (!frame) return;
    let width, height, usableWidth;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === frame) {
          const box = entry.borderBoxSize[0];
          width = box.inlineSize;
          height = box.blockSize;
        }
        if (entry.target === element) usableWidth = entry.contentRect.width;
      }
      if (frame.matches('.is-collapsed, .is-held-card, [data-elr-floating-lift], [data-elr-fold-preview]')) return;
      const next = wideReaderCard(current.current, width, height, usableWidth, minimum);
      if (next !== current.current) {
        current.current = next;
        setWide(next);
      }
    });
    observer.observe(element);
    observer.observe(frame, { box: 'border-box' });
    return () => observer.disconnect();
  }, [minimum]);
  return [ref, wide];
}
