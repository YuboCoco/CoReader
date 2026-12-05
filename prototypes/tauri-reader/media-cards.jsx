import React, { useEffect, useRef, useState } from 'react';
import sampleImage from '../../assets/coreader-card-preview-album.jpg';
import { pickNextAmbientIndex } from '../../src/ambient-shared.mjs';

export function useCardSetting(key, fallback) {
  const storageKey = 'coreader-preview-' + key;
  const [value, set] = useState(() => {
    try { return JSON.parse(localStorage.getItem(storageKey)) ?? fallback; } catch { return fallback; }
  });
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch { /* Session setting remains available. */ }
  }, [storageKey, value]);
  return [value, set];
}

function mediaUrl({ bytes, mime }) {
  const data = typeof Uint8Array.fromBase64 === 'function' ? Uint8Array.fromBase64(bytes)
    : Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0));
  return URL.createObjectURL(new Blob([data], { type: mime }));
}

const photoMime = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };

export function AlbumPreviewCard({ active, services }) {
  const [interval, setIntervalSeconds] = useCardSetting('album-seconds', 8);
  const [playing, setPlaying] = useState(true);
  const [images, setImages] = useState(null);
  const [current, setCurrent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active || images) return;
    let alive = true;
    services.album.list().then((stored) => { if (alive) setImages(stored); })
      .catch((error) => { if (alive) setError(error.message); });
    return () => { alive = false; };
  }, [active, images, services]);
  const entry = images?.[index];
  useEffect(() => {
    if (!active || !entry) { setCurrent(null); return; }
    let alive = true;
    let url;
    services.album.image(entry).then((data) => {
      if (!alive) return;
      url = mediaUrl(data);
      setCurrent({ name: entry.name, src: url });
    }).catch((error) => { if (alive) setError(error.message); });
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [active, entry, services]);
  useEffect(() => {
    if (!active || !playing || (images?.length ?? 0) < 2) return;
    const timer = setInterval(() => setIndex((value) => (value + 1) % images.length), Math.max(2, interval) * 1000);
    return () => clearInterval(timer);
  }, [active, playing, images, interval]);
  const image = current || { src: sampleImage, name: '示例风景' };
  const count = images?.length || 0;
  async function replace(next) {
    setError('');
    setBusy(true);
    try {
      setImages(await services.album.replace(next));
      setIndex(0);
    } catch (reason) { setError(reason.message); }
    finally { setBusy(false); }
  }
  return <div className="preview-album-card">
    <img alt={image.name} src={image.src} />
    <div className="preview-inline-controls">
      <label>导入相片 <input type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" multiple disabled={busy}
        onChange={(event) => {
          const files = [...event.target.files];
          const next = files.map((file) => ({ file, mime: photoMime[file.name.split('.').at(-1).toLowerCase()] }))
            .filter(({ file, mime }) => mime && file.size <= 20_000_000).slice(0, 40);
          if (next.length) void replace(next);
          else if (files.length) setError('请选择支持的相片格式，单张大小最多 20 MB。');
          event.target.value = '';
        }} /></label>
      <button type="button" disabled={!count || busy} onClick={() => void replace([])}>清空相册</button>
      <button type="button" disabled={count < 2} onClick={() => setIndex((index - 1 + count) % count)}>上一张</button>
      <button type="button" disabled={count < 2} onClick={() => setIndex((index + 1) % count)}>下一张</button>
      <button type="button" disabled={count < 2} onClick={() => setPlaying(!playing)}>{playing ? '暂停轮播' : '继续轮播'}</button>
      <label>间隔 <select value={interval} onChange={(event) => setIntervalSeconds(Number(event.target.value))}>
        {[3, 5, 8, 15, 30].map((seconds) => <option key={seconds} value={seconds}>{seconds} 秒</option>)}
      </select></label>
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function AmbientPreviewCard({ services, active }) {
  const [tracks, setTracks] = useState([]);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useCardSetting('ambient-tracks', []);
  const [preset, setPreset] = useCardSetting('ambient-preset', []);
  const [volume, setVolume] = useCardSetting('ambient-volume', .8);
  const [playing, setPlaying] = useState(false);
  const [problem, setProblem] = useState('');
  const players = useRef(new Map());
  useEffect(() => {
    if (!active || tracks.length) return;
    let alive = true;
    services.sounds().then(({ tracks }) => { if (alive) setTracks(tracks); }).catch((error) => { if (alive) setProblem(error.message); });
    return () => { alive = false; };
  }, [active, tracks.length, services]);
  useEffect(() => {
    const running = players.current;
    return () => {
      for (const player of running.values()) {
        player.audio.pause(); URL.revokeObjectURL(player.url);
      }
      running.clear();
    };
  }, []);
  useEffect(() => {
    const running = players.current;
    let alive = true;
    for (const [name, player] of running) {
      if (!chosen.includes(name) || !playing) {
        player.audio.pause(); URL.revokeObjectURL(player.url); running.delete(name);
      }
    }
    if (playing) for (const name of chosen) if (!running.has(name)) {
      services.sound(name).then((data) => {
        if (!alive) return;
        const url = mediaUrl(data);
        const audio = new Audio(url);
        audio.loop = true;
        audio.volume = volume;
        running.set(name, { audio, url });
        return audio.play();
      }).catch((error) => { if (alive) setProblem(error.message); });
    }
    return () => { alive = false; };
  }, [chosen, playing, services, volume]);
  useEffect(() => {
    for (const player of players.current.values()) player.audio.volume = volume;
  }, [volume]);
  function randomTracks() {
    if (!tracks.length) return;
    const first = pickNextAmbientIndex(tracks.length, -1, 'random');
    const next = pickNextAmbientIndex(tracks.length, first, 'random');
    setChosen([...new Set([tracks[first]?.name, tracks[next]?.name].filter(Boolean))]);
  }
  return <div className="preview-ambient-card">
    <label>筛选声音 <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
    <div className="preview-sounds" aria-label="白噪音列表">
      {tracks.filter((track) => `${track.title} ${track.categoryLabel}`.includes(query.trim())).map((track) =>
        <label key={track.name}><input type="checkbox" checked={chosen.includes(track.name)} onChange={(event) => {
          setChosen(event.target.checked ? [...chosen, track.name].slice(-6) : chosen.filter((name) => name !== track.name));
        }} /> {track.title}</label>)}
    </div>
    <div className="preview-inline-controls">
      <button type="button" disabled={!chosen.length && !playing} onClick={() => { setProblem(''); setPlaying(!playing); }}>{playing ? '停止混音' : '播放混音'}</button>
      <button type="button" disabled={!tracks.length} onClick={randomTracks}>随机混音</button>
      <button type="button" disabled={!chosen.length} onClick={() => setPreset([...chosen])}>收藏组合</button>
      <button type="button" disabled={!preset.length} onClick={() => setChosen([...preset])}>载入收藏</button>
      <label>音量 <input type="range" value={volume} min="0" max="1" step="0.01" onChange={(event) => setVolume(Number(event.target.value))} /></label>
    </div>
    {problem && <p role="alert">{problem}</p>}
  </div>;
}

export function ClockPreviewCard({ active }) {
  const [now, setNow] = useState(() => new Date());
  const [mode, setMode] = useCardSetting('clock-mode', 'digital');
  const [hour24, setHour24] = useCardSetting('clock-24h', true);
  const [seconds, setSeconds] = useCardSetting('clock-seconds', true);
  useEffect(() => {
    if (!active) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const time = now.toLocaleTimeString(undefined, { hour12: !hour24, hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined });
  return <div className="preview-clock-card">
    {mode === 'analog' ? <div className="preview-clock-face" role="img" aria-label={time}>
      <i style={{ '--hand': `${(now.getHours() + now.getMinutes() / 60) * 30}deg` }} />
      <i style={{ '--hand': `${now.getMinutes() * 6}deg` }} />
      {seconds && <i style={{ '--hand': `${now.getSeconds() * 6}deg` }} />}
    </div> : <time>{time}</time>}
    <small>{now.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' })}</small>
    <div className="preview-inline-controls">
      <label>样式 <select value={mode} onChange={(event) => setMode(event.target.value)}>
        <option value="digital">数字时钟</option><option value="analog">指针时钟</option>
      </select></label>
      <label><input type="checkbox" checked={hour24} onChange={(event) => setHour24(event.target.checked)} /> 24 小时</label>
      <label><input type="checkbox" checked={seconds} onChange={(event) => setSeconds(event.target.checked)} /> 显示秒</label>
    </div>
  </div>;
}
