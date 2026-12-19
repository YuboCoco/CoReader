import { civilDate } from './reading-activity.mjs';

export const memoLimit = 2000;

export function dateOf(day) {
  const [year, month, date] = day.split('-').map(Number);
  const result = new Date(2000, 0, 1, 12);
  result.setFullYear(year, month - 1, date);
  return result;
}

export function addCalendarDays(day, days) {
  const date = dateOf(day);
  date.setDate(date.getDate() + days);
  return civilDate(date);
}

export function moveCalendarMonth(day, months) {
  const date = dateOf(day);
  const number = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() + months + 1, 0);
  if (date.getFullYear() < 2 || date.getFullYear() > 9998) return day;
  date.setDate(Math.min(number, date.getDate()));
  return civilDate(date);
}

export function visibleCalendarDays(day) {
  const first = day.slice(0, 7) + '-01';
  const start = addCalendarDays(first, -((dateOf(first).getDay() + 6) % 7));
  const last = addCalendarDays(moveCalendarMonth(first, 1), -1);
  const end = addCalendarDays(last, 7 - ((dateOf(last).getDay() + 6) % 7));
  const days = [];
  for (let date = start; date < end; date = addCalendarDays(date, 1)) days.push(date);
  return { start, end, days };
}

export const followCalendarToday = (selected, previous, today, editing) =>
  selected === previous && !editing ? today : selected;

export function latestBingItems(result) {
  return (result?.items || []).filter(item => /^\d{8}$/.test(item.date) && (item.thumbUrl || item.fullUrl))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export function wallpaperRequestMode(state, day, now, offline) {
  if (state.day !== day) return 'normal';
  if (state.stale && now - state.checkedAt >= 60 * 60_000) return 'force';
  if (offline && now - state.at >= 60_000) return 'normal';
  return 'skip';
}
