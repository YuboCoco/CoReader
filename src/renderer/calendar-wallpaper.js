import { useEffect, useState } from 'react';
import { addCalendarDays, latestBingItems, wallpaperRequestMode } from './library-calendar.mjs';

const markets = new Map();
const storageKey = (market) => 'elr.calendar-last-bing.' + market;

function marketState(market) {
  if (!markets.has(market)) markets.set(market, { listeners: new Set() });
  return markets.get(market);
}

async function decode(item, url, quality) {
  if (!url) return null;
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { ...item, url, quality };
  } catch {
    return null;
  }
}

async function refresh(desktop, market, day, reconnect = false) {
  const state = marketState(market);
  if (state.request && state.day === day) {
    if (reconnect && !state.request.reconnect) state.request.retryOnline = true;
    return;
  }
  const now = Date.now();
  let mode = wallpaperRequestMode(state, day, now, state.offline);
  const retryOnline = reconnect && state.offline && now - (state.onlineAt ?? -Infinity) >= 15_000;
  if (retryOnline && mode === 'skip') mode = 'normal';
  if (mode === 'skip') return;
  if (retryOnline) state.onlineAt = now;
  if (state.day !== day || mode === 'force') state.checkedAt = now;
  state.day = day;
  state.at = now;
  const request = { reconnect };
  const cutoff = addCalendarDays(day, -29).replaceAll('-', '');
  state.request = request;
  const current = () => state.request === request;
  function show(item, cached) {
    if (!current()) return;
    request.displayed = true;
    state.snapshot = { market, item, cached, items: state.items };
    if (item) {
      try { localStorage.setItem(storageKey(market), item.date); } catch {}
    }
    for (const notify of state.listeners) notify(state.snapshot);
  }

  try {
    const result = await desktop.bingWallpaperList({ market, force: mode === 'force' });
    if (!current()) return;
    const items = latestBingItems(result).filter(item => item.date >= cutoff);
    state.items = items;
    const latest = items[0];
    state.stale = !latest || latest.date < day.replaceAll('-', '');
    let previous;
    try { previous = localStorage.getItem(storageKey(market)); } catch {}
    const candidates = new Set([latest, items.find(item => item.date === previous), items[1]].filter(Boolean));
    for (const item of candidates) {
      const cached = Boolean(result.cached || result.offline || item !== latest);
      const existing = state.snapshot?.item;
      if (existing?.date === item.date && existing.quality === 'full' && existing.url === item.fullUrl) {
        state.offline = Boolean(result.offline) || item !== latest;
        show(existing, cached);
        return;
      }
      const full = decode(item, item.fullUrl, 'full');
      const thumb = decode(item, item.thumbUrl, 'thumb').then(decoded => {
        if (decoded && !state.snapshot?.item) show(decoded, cached);
        return decoded;
      });
      const decodedFull = await full;
      if (!current()) return;
      const decoded = decodedFull || await thumb;
      if (!current()) return;
      if (!decoded) continue;
      if (!decodedFull && existing?.quality === 'full' && existing.date >= cutoff) {
        state.offline = true;
        show(existing, true);
        return;
      }
      state.offline = Boolean(result.offline) || item !== latest || Boolean(item.fullUrl && !decodedFull);
      show(decoded, cached);
      return;
    }
  } catch {
    // A catalogue or image failure leaves the last successfully decoded image available.
  } finally {
    if (current()) {
      if (!request.displayed) {
        state.offline = true;
        const item = state.snapshot?.item;
        show(item?.date >= cutoff ? item : null, true);
      }
      state.request = null;
      if (request.retryOnline && state.offline) void refresh(desktop, market, day, true);
    }
  }
}

export function useCalendarWallpaper(desktop, market, today, selected, active) {
  const [wallpaper, setWallpaper] = useState(null);
  const [historical, setHistorical] = useState(null);
  useEffect(() => {
    if (!active) return;
    const state = marketState(market);
    const update = (event) => {
      if (!document.hidden) void refresh(desktop, market, today, event?.type === 'online');
    };
    state.listeners.add(setWallpaper);
    if (state.snapshot) setWallpaper(state.snapshot);
    const events = new AbortController();
    update();
    const timer = window.setInterval(update, 60_000);
    for (const event of ['focus', 'online']) window.addEventListener(event, update, { signal: events.signal });
    document.addEventListener('visibilitychange', update, { signal: events.signal });
    return () => {
      state.listeners.delete(setWallpaper);
      clearInterval(timer);
      events.abort();
    };
  }, [desktop, market, today, active]);

  const daily = wallpaper?.market === market ? wallpaper : null;
  const localDay = selected.replaceAll('-', '');
  const previous = selected < today && selected >= addCalendarDays(today, -29)
    ? daily?.items?.find(item => item.date === localDay) : null;
  const dailyItem = daily?.item;
  useEffect(() => {
    if (!active || !previous || dailyItem?.date === previous.date) return;
    let live = true;
    let fullReady = false;
    const show = (item) => { if (live && item) setHistorical({ market, source: previous, item }); };
    void decode(previous, previous.thumbUrl, 'thumb').then(item => { if (!fullReady) show(item); });
    void decode(previous, previous.fullUrl, 'full').then(item => {
      if (!item) return;
      fullReady = true;
      show(item);
    });
    return () => { live = false; };
  }, [active, dailyItem, market, previous]);

  if (selected === today) return daily;
  if (!previous) return null;
  if (dailyItem?.date === previous.date) return daily;
  return historical?.market === market && historical.source === previous ? historical : null;
}
