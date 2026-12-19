import lunarCalendar from 'lunar-javascript';
import { mainlandDayStatus } from './calendar-holidays.mjs';

const solarFestivals = { '01-01': '元旦', '05-01': '劳动节', '10-01': '国庆节' };
const months = new Map();

function calculate(day) {
  const [year, month, date] = day.split('-').map(Number);
  const solar = lunarCalendar.Solar.fromYmd(year, month, date);
  const lunar = solar.getLunar();
  const term = lunar.getJieQi();
  const festival = solarFestivals[day.slice(5)] || lunar.getFestivals()[0] || '';
  const lunarMonth = lunar.getMonthInChinese() + '月';
  const lunarDay = lunar.getDayInChinese();
  const status = mainlandDayStatus(day);
  return {
    label: festival || term || (lunar.getDay() === 1 ? lunarMonth : lunarDay),
    kind: festival ? 'festival' : term ? 'term' : undefined,
    status,
    lunarDate: '农历' + lunarMonth + lunarDay,
    occasions: [...new Set([festival, ...solar.getFestivals(), ...lunar.getFestivals(), term,
      ...solar.getOtherFestivals(), ...lunar.getOtherFestivals()].filter(Boolean))],
    full: [...new Set(['农历' + lunarMonth + lunarDay, festival, term,
      status === 'off' ? '放假' : status === 'work' ? '补班' : ''].filter(Boolean))].join(' · '),
  };
}

export function calendarDayDetails(day) {
  const month = day.slice(0, 7);
  if (!months.has(month)) {
    if (months.size >= 16) months.delete(months.keys().next().value);
    months.set(month, new Map());
  }
  const dates = months.get(month);
  if (!dates.has(day)) dates.set(day, calculate(day));
  return dates.get(day);
}
