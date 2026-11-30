import { useState } from 'react';
import { readStore, writeStore } from './desktop-runtime.js';

export const translationFontMin = 10;
export const translationFontMax = 24;

const clamp = (value) => Math.max(translationFontMin, Math.min(translationFontMax, value));

export function useTranslationFont(key, defaultSize) {
  const [size, setSize] = useState(() => {
    const stored = Number(readStore(key, defaultSize));
    return Number.isFinite(stored) ? clamp(stored) : defaultSize;
  });
  const changeSize = (delta) => {
    const next = clamp(size + delta);
    if (next === size) return;
    setSize(next);
    writeStore(key, next);
  };
  return [size, changeSize];
}
