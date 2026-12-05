const pageBreak = '[[COREADER_PAGE_BREAK]]';

export const parallelTranslationInstruction = '将提供的两个英文片段当作同一个连续段落翻译为简体中文。结合前后文统一措辞，保留跨页处未结束的句子。按原片段的位置输出对应的两部分，只用 ' + pageBreak + ' 分隔两部分。原样保留 [[CR_MATH_数字]] 公式标记，并留在所属片段内。只输出译文和分隔符。';

export function parallelTranslationSource(parts) {
  if (!Array.isArray(parts) || parts.length !== 2 || parts.some((part) =>
    typeof part !== 'string' || !part.trim() || part.includes(pageBreak))
    || parts[0].length + parts[1].length > 6000) {
    throw new Error('请选择合计不超过 6000 字符的两个正文片段。');
  }
  return parts.map((part) => part.trim()).join('\n' + pageBreak + '\n');
}

export function readParallelTranslation(text) {
  const parts = typeof text === 'string' ? text.split(pageBreak).map((part) => part.trim()) : [];
  if (parts.length !== 2 || parts.some((part) => !/[\p{L}\p{N}]/u.test(part) || part.length > 100000)) {
    throw new Error('模型未返回两个可对应的译文片段，已保留原译文。');
  }
  return parts;
}
