export function referenceReadingOrder(lines) {
  // Some PDFs emit the two columns one baseline at a time. Only reorder
  // when there is a clear gutter and both columns share several baselines.
  const substantial = lines.filter((line) => line.text.length >= 20 && line.right > line.left);
  if (substantial.length < 6 || lines.some((line) => !Number.isFinite(line.y))) return lines;
  let min = Infinity;
  let max = -Infinity;
  for (const line of substantial) {
    min = Math.min(min, line.left);
    max = Math.max(max, line.right);
  }
  const middle = (min + max) / 2;
  const side = (line) => {
    if (line.right <= middle - 5) return 'left';
    if (line.left >= middle + 5) return 'right';
    return 'span';
  };
  const left = substantial.filter((line) => side(line) === 'left');
  const right = substantial.filter((line) => side(line) === 'right');
  if (left.length < 3 || right.length < 3) return lines;
  const rightBaselines = new Set(right.map((line) => Math.round(line.y)));
  let paired = 0;
  for (const line of left) {
    const baseline = Math.round(line.y);
    for (let y = baseline - 3; y <= baseline + 3; y++) {
      if (rightBaselines.has(y)) { paired++; break; }
    }
    if (paired >= 3) break;
  }
  if (paired < 3) return lines;
  let changes = 0;
  let previous = '';
  for (const line of substantial) {
    const current = side(line);
    if (current === 'span') continue;
    if (previous && current !== previous) changes++;
    previous = current;
  }
  if (changes < 2) return lines;
  const ordered = [];
  let leftColumn = [];
  let rightColumn = [];
  const flush = () => {
    ordered.push(...leftColumn, ...rightColumn);
    leftColumn = [];
    rightColumn = [];
  };
  for (const line of lines.slice().sort((a, b) => b.y - a.y || a.left - b.left)) {
    const column = side(line);
    if (column === 'span') { flush(); ordered.push(line); }
    else if (column === 'left') leftColumn.push(line);
    else rightColumn.push(line);
  }
  flush();
  return ordered;
}

function formatPdfPage(items) {
  const cleanLine = (value) => value.normalize('NFC').replace(/[\ufb00-\ufb06]/g, (ligature) => ligature.normalize('NFKC')).replace(/\s+/g, ' ').trim();
  const newLine = () => ({ text: '', left: Infinity, right: -Infinity, y: NaN, size: 0 });
  let positioned = [];
  let inOrder = null;
  if (items.some((item) => item && item.hasEOL)) {
    let line = newLine();
    for (const item of items) {
      if (item && item.str) {
        line.text += item.str;
        line.size = Math.max(line.size, Math.abs(Number(item.height || item.transform?.[3])) || 0);
        const x = item.transform?.[4];
        if (Number.isFinite(x)) {
          line.left = Math.min(line.left, x);
          line.right = Math.max(line.right, x + (Number(item.width) || 0));
          if (!Number.isFinite(line.y)) line.y = item.transform[5];
        }
      }
      if (item && item.hasEOL) {
        line.text = cleanLine(line.text);
        if (line.text) positioned.push(line);
        line = newLine();
      }
    }
    line.text = cleanLine(line.text);
    if (line.text) positioned.push(line);
    inOrder = referenceReadingOrder(positioned);
  } else {
    const rows = new Map();
    let leftEdge = Infinity;
    let rightEdge = -Infinity;
    for (const item of items) {
      if (!item || !item.str) continue;
      const x = Number(item.transform?.[4]) || 0;
      const y = Math.round((Number(item.transform?.[5]) || 0) * 2) / 2;
      leftEdge = Math.min(leftEdge, x);
      rightEdge = Math.max(rightEdge, x);
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push({ str: item.str, x, width: Number(item.width) || 0,
        size: Math.abs(Number(item.height || item.transform?.[3])) || 0 });
    }
    const lineFromCells = (cells, y) => ({
      text: cleanLine(cells.map((cell) => cell.str).join('')),
      left: cells[0].x, right: cells.reduce((edge, cell) => Math.max(edge, cell.x + cell.width), -Infinity), y,
      size: cells.reduce((value, cell) => Math.max(value, cell.size), 0),
    });
    const middle = (leftEdge + rightEdge) / 2;
    const left = [];
    const right = [];
    let paired = false;
    for (const y of [...rows.keys()].sort((a, b) => b - a)) {
      const cells = rows.get(y).sort((a, b) => a.x - b.x);
      const line = lineFromCells(cells, y);
      if (!line.text) continue;
      positioned.push(line);
      const startsLeft = cells[0].x < middle - 8;
      const endsRight = cells[cells.length - 1].x > middle + 8;
      if (startsLeft) left.push(lineFromCells(cells.filter((cell) => cell.x <= middle), y));
      if (endsRight) right.push(lineFromCells(cells.filter((cell) => cell.x > middle), y));
      paired ||= startsLeft && endsRight;
    }
    if (paired && left.length >= 3 && right.length >= 3) positioned = left.concat(right).filter((line) => line.text);
    inOrder = positioned;
  }
  const text = positioned.map((line) => line.text).join('\n');
  return {
    positioned: inOrder,
    text,
    referenceText: inOrder === positioned ? text : inOrder.map((line) => line.text).join('\n'),
    // Keep the original glyph order and normalization for PDF text-layer offsets.
    searchText: items.map((item) => String(item?.str || '').replace(/[ \t\n\r\u00a0]/g, '')).join(''),
  };
}

export function readPdfPageText(job, pageNumber, proxy) {
  const cache = job.pageText || (job.pageText = new Map());
  if (!cache.has(pageNumber)) {
    const read = Promise.resolve(proxy || job.pdf.getPage(pageNumber)).then(async (page) => {
      const content = await page.getTextContent({ disableNormalization: true });
      const items = content?.items || [];
      return { ...formatPdfPage(items), view: page.view, items };
    });
    cache.set(pageNumber, read);
    read.catch(() => { if (cache.get(pageNumber) === read) cache.delete(pageNumber); });
  }
  return cache.get(pageNumber);
}
