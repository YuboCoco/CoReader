export function parseGeneratedTime(value) {
  const time = typeof value === 'number' ? value : typeof value === 'string'
    ? (/^\d{10,16}$/.test(value.trim()) ? Number(value) : /^(?:\d{4}|[+-]\d{6})-\d\d-\d\d(?:T|$)/.test(value) ? Date.parse(value) : NaN)
    : NaN;
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : null;
}

export function generationTime(record = {}) {
  const options = [record.generatedAt, record.finishedAt, record.metadata?.generatedAt, record.metadata?.finishedAt];
  return options.map(parseGeneratedTime).find((time) => time !== null) ?? null;
}
