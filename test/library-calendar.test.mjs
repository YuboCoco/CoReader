import assert from 'node:assert/strict';
import test from 'node:test';
import { addCalendarDays, followCalendarToday, latestBingItems, moveCalendarMonth, visibleCalendarDays, wallpaperRequestMode } from '../src/renderer/library-calendar.mjs';
import { calendarDayDetails } from '../src/renderer/calendar-lunar.mjs';
import { mainlandSchedules } from '../src/renderer/calendar-holidays.mjs';

test('visible months are Monday-first with real four to six week ranges', () => {
  assert.equal(visibleCalendarDays('2021-02-12').days.length, 28);
  const leap = visibleCalendarDays('2028-02-12');
  assert.deepEqual([leap.start, leap.end], ['2028-01-31', '2028-03-06']);
  assert.ok(leap.days.includes('2028-02-29'));
  assert.equal(visibleCalendarDays('2020-08-01').days.length, 42);
  assert.equal(addCalendarDays('2028-12-31', 1), '2029-01-01');
  assert.equal(moveCalendarMonth('2028-01-31', 1), '2028-02-29');
});

test('a local midnight follows only today and does not move an active memo draft', () => {
  assert.equal(followCalendarToday('2028-02-29', '2028-02-29', '2028-03-01', false), '2028-03-01');
  assert.equal(followCalendarToday('2028-02-29', '2028-02-29', '2028-03-01', true), '2028-02-29');
  assert.equal(followCalendarToday('2028-02-24', '2028-02-29', '2028-03-01', false), '2028-02-24');
});

test('daily Bing choices use the published catalog and stale refreshes are limited', () => {
  const items = latestBingItems({ items: [{ date: '20280227', title: 'older', thumbUrl: '/old' },
    { date: '20280228', title: 'published', thumbUrl: '/current' }],
    favorites: [{ date: '20280301', title: 'manual', thumbUrl: '/manual' }] });
  assert.equal(items[0].date, '20280228');
  const state = { day: '2028-02-29', at: 0, checkedAt: 0, stale: true };
  assert.equal(wallpaperRequestMode(state, '2028-02-29', 59 * 60_000, false), 'skip');
  assert.equal(wallpaperRequestMode(state, '2028-02-29', 60 * 60_000, false), 'force');
  assert.equal(wallpaperRequestMode(state, '2028-03-01', 100, false), 'normal');
  assert.equal(wallpaperRequestMode(state, '2028-02-29', 60_000, true), 'normal');
  assert.equal(wallpaperRequestMode({ ...state, at: 59 * 60_000 }, '2028-02-29', 60 * 60_000, true), 'force');
});

test('calendar labels prioritize festivals, then solar terms, then the lunar date', () => {
  assert.equal(calendarDayDetails('2025-07-25').label, '闰六月');
  assert.equal(calendarDayDetails('2026-02-16').label, '除夕');
  assert.equal(calendarDayDetails('2026-02-17').label, '春节');
  assert.equal(calendarDayDetails('2026-12-22').label, '冬至');
  assert.equal(calendarDayDetails('2027-01-01').label, '元旦');
  assert.equal(calendarDayDetails('2027-01-01').status, '');
  assert.match(calendarDayDetails('2026-10-01').full, /农历.*国庆节.*放假/);
});

test('annual mainland exceptions have valid unique dates and retain their source', () => {
  for (const [year, schedule] of Object.entries(mainlandSchedules)) {
    assert.match(schedule.published, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(schedule.source, /^https:\/\//);
    const all = [...schedule.off, ...schedule.work];
    assert.equal(new Set(all).size, all.length);
    for (const day of all) {
      const key = year + '-' + day;
      assert.equal(addCalendarDays(key, 0), key);
    }
  }
  for (const day of ['2026-02-14', '2026-09-20', '2026-10-10']) assert.equal(calendarDayDetails(day).status, 'work');
  for (const day of ['2026-02-17', '2026-10-01']) assert.equal(calendarDayDetails(day).status, 'off');
});
