export const mainlandSchedules = {
  2026: {
    published: '2025-11-04',
    source: 'https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html',
    off: [
      '01-01', '01-02', '01-03',
      '02-15', '02-16', '02-17', '02-18', '02-19', '02-20', '02-21', '02-22', '02-23',
      '04-04', '04-05', '04-06', '05-01', '05-02', '05-03', '05-04', '05-05',
      '06-19', '06-20', '06-21', '09-25', '09-26', '09-27',
      '10-01', '10-02', '10-03', '10-04', '10-05', '10-06', '10-07',
    ],
    work: ['01-04', '02-14', '02-28', '05-09', '09-20', '10-10'],
  },
};

export function mainlandDayStatus(day) {
  const year = mainlandSchedules[day.slice(0, 4)];
  const date = day.slice(5);
  if (year?.off.includes(date)) return 'off';
  if (year?.work.includes(date)) return 'work';
  return '';
}
