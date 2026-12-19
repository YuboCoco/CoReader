export const readingIdleMs = 5 * 60_000;

// Serialize native messages across Reader mounts so a tab change cannot reorder
// the previous stop and the new start.
let queue = Promise.resolve();
const PULSE = 5_000;
export const settledReadingActivity = () => queue;

export function trackForegroundReading(paper, submit, win = window) {
  const doc = win.document;
  const listeners = new AbortController();
  const { signal } = listeners;
  let timeout;
  let identity;
  let sequence = 0;
  let lastInput = win.performance.now();
  let lastPulse = lastInput;
  let lastReaderAction = -Infinity;

  function send(action) {
    const input = { paper, session: identity, sequence: ++sequence, action,
      offsetMinutes: -new Date().getTimezoneOffset() };
    queue = queue.then(() => submit(input)).then(active => {
      if (action === 'pulse' && active === false && identity === input.session) {
        identity = undefined;
        inspect();
      }
    }).catch(error => {
      console.debug('Reading activity could not be recorded', error?.message);
    });
  }

  function stop() {
    clearTimeout(timeout);
    if (identity) send('stop');
    identity = undefined;
  }

  function inspect() {
    clearTimeout(timeout);
    const now = win.performance.now();
    const idle = now - lastInput;
    if (!doc.hasFocus() || doc.visibilityState !== 'visible' || idle >= readingIdleMs) {
      stop();
      return;
    }
    if (!identity) {
      identity = win.crypto.randomUUID();
      sequence = 0;
      lastPulse = now;
      send('start');
    } else if (now - lastPulse >= PULSE - 20) {
      lastPulse = now;
      send('pulse');
    }
    timeout = win.setTimeout(inspect, Math.max(10, Math.min(PULSE - (now - lastPulse), readingIdleMs - idle)));
  }

  function resume() {
    lastInput = win.performance.now();
    if (!identity) inspect();
  }

  function input(event) {
    if (!event.isTrusted) return;
    const target = event.target;
    // DOM scroll also fires for app-driven jumps and translation synchronization.
    if (event.type === 'scroll' && win.performance.now() - lastReaderAction > 1500) return;
    if (event.type === 'keydown') {
      if (target.closest?.('input,textarea,[contenteditable],dialog,[role="dialog"]')) return;
    } else if (!target.closest?.('.elr-reading-space,.elr-pdf-wrap,.elr-selection-tools')) {
      return;
    }
    if (event.type !== 'scroll') lastReaderAction = win.performance.now();
    resume();
  }

  for (const type of ['scroll', 'wheel', 'pointerup', 'keydown']) {
    doc.addEventListener(type, input, { capture: true, passive: true, signal });
  }
  function reactivate() {
    stop();
    resume();
  }
  doc.addEventListener('visibilitychange', () => doc.visibilityState === 'visible' ? reactivate() : stop(), { signal });
  win.addEventListener('focus', reactivate, { signal });
  win.addEventListener('blur', stop, { signal });
  win.addEventListener('pagehide', stop, { signal });
  inspect();
  return () => { stop(); listeners.abort(); };
}

export function civilDate(date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part, i) => String(part).padStart(i ? 2 : 4, '0')).join('-');
}

function addDays(date, amount) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + amount, 12);
}

export function activityCalendar(weeks, today = new Date(), activity = []) {
  const todayKey = civilDate(today);
  const values = new Map(activity.map(({ date, millis }) => [date, millis]));
  const monday = addDays(today, -((today.getDay() + 6) % 7) - (weeks - 1) * 7);
  return Array.from({ length: weeks }, (_, week) => {
    const days = Array.from({ length: 7 }, (_, weekday) => {
      const date = addDays(monday, week * 7 + weekday);
      const key = civilDate(date);
      return { date, key, millis: values.get(key) || 0, future: key > todayKey };
    });
    const available = days.filter(day => !day.future);
    return { days, first: days[0].key, last: available.at(-1).key,
      millis: available.reduce((total, day) => total + day.millis, 0) };
  });
}

export function continueReading(papers, progress) {
  let opened;
  let unread;
  let reviewed;
  for (const paper of papers) {
    const status = progress(paper).status;
    if (status === 'reading' && paper.opened && (!opened || opened.opened < paper.opened)) opened = paper;
    if (status === 'unread' && (!unread || unread.touched < paper.touched)) unread = paper;
    if (!reviewed || (reviewed.opened || reviewed.touched) < (paper.opened || paper.touched)) reviewed = paper;
  }
  return opened ? { paper: opened, label: '继续阅读' } : unread
    ? { paper: unread, label: '开始阅读' } : reviewed ? { paper: reviewed, label: '回顾论文' } : null;
}

export function activityDuration(millis) {
  const minutes = Math.round(millis / 60_000);
  if (millis > 0 && minutes === 0) return '不足 1 分钟';
  return minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分钟' : minutes + ' 分钟';
}
