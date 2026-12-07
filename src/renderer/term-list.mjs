export function adjacentTerm(terms, id, step) {
  const index = terms.findIndex((term) => term.id === id);
  return index < 0 ? null : terms[index + step] || null;
}

export function termPreview(body) {
  return String(body || '')
    .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]/g, ' ')
    .replace(/(?<!\\)\$([^$\n]+)\$|\\\((.*?)\\\)/g, (_, dollar, escaped) => (dollar ?? escaped).replace(/\\[A-Za-z]+|[{}_^]/g, ' '))
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:[-+>]\s+|#{1,6}\s+|\d+\.\s+)/gm, '')
    .replace(/[*`~]/g, '')
    .replace(/\s+/g, ' ').trim();
}
