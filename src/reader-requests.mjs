import { analysisBudget } from './paper-analysis.js';
import { analyzeFigure, analyzePaper, resolveReferenceBatch, referenceFields, referenceWindow } from './research.mjs';
import { makeMessages } from './model.mjs';
import { localTranslationModels } from './model-capabilities.mjs';
import { parallelTranslationInstruction, parallelTranslationSource, readParallelTranslation } from './parallel-translation.mjs';

const limitByAction = { '/translate': 6000, '/term': 200, '/formula': 4000, '/summary': 12000000 };

function string(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function selectionTranslationModel(path, body) {
  if (path !== '/translate' || body.full !== false || body.translationModel == null) return null;
  const { provider, model, reasoningEffort } = body.translationModel;
  if (typeof provider !== 'string' || !provider || typeof model !== 'string' || !model
    || (reasoningEffort !== undefined && typeof reasoningEffort !== 'string')) {
    throw new Error('请重新选择可用的翻译模型。');
  }
  if (provider === 'local' && !Object.hasOwn(localTranslationModels, model)) {
    throw new Error('请选择可用的离线翻译模型。');
  }
  return { provider, model, reasoningEffort };
}

export async function runReaderRequest(path, body, signal, { modelCall, modelInfo, metadata, openAlexKey }) {
  if (path === '/references/resolve') {
    return { ok: true, results: await resolveReferenceBatch(body.entries, signal, openAlexKey, modelCall) };
  }
  if (path === '/references/fields') {
    return { ok: true, fields: await referenceFields(modelCall, body.entries, signal) };
  }
  if (path === '/references/segment') {
    return { ok: true, ...await referenceWindow(modelCall, body, signal) };
  }
  if (path === '/figure') {
    if (!Number.isSafeInteger(body.page) || body.page < 1 || body.page > 20000
      || typeof body.image !== 'string' || body.image.length > 4000000
      || !/^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+=*$/.test(body.image)) {
      return { ok: false, code: 'figure-image' };
    }
    const text = await analyzeFigure(modelCall, {
      ...body, context: [string(body.caption, 900), string(body.context, 1600)].filter(Boolean).join('\n'),
    }, signal);
    return { ok: true, text: text.text, latex: text.latex, ...metadata() };
  }
  if (path === '/summary') {
    if (typeof body.text !== 'string' || body.text.length > limitByAction[path]
      || (body.pageTextLengths && (!Array.isArray(body.pageTextLengths) || body.pageTextLengths.length > 20000))) {
      throw new Error('论文文字超出可分析的范围。');
    }
    return { ok: true, format: 'detailed-markdown',
      ...await analyzePaper(modelCall, modelInfo, body, signal, () => {}), ...metadata() };
  }

  if (path === '/translate' && body.parallelParts !== undefined) {
    const source = parallelTranslationSource(body.parallelParts);
    const text = await modelCall(parallelTranslationInstruction, source, { signal, maxTokens: 8192 });
    return { ok: true, parts: readParallelTranslation(text), ...metadata?.() };
  }

  const selected = string(body[path === '/translate' ? 'text' : path === '/term' ? 'term' : 'formula'], limitByAction[path]);
  const context = string(body.surrounding || body.context, path === '/term' ? 3600 : 2400);
  if (path === '/formula') {
    if (!selected && !context) throw new Error('请在文中选中内容。');
    const result = await analyzeFigure(modelCall, { ...body, kind: 'formula', image: undefined, formula: selected, context }, signal,
      Math.min(8192, analysisBudget(modelInfo).maxTokens));
    return { ok: true, text: result.text, latex: result.latex, ...metadata?.() };
  }
  if (!selected) throw new Error('请在文中选中内容。');
  const [system, user] = makeMessages(path === '/term' ? 'term' : 'translation', selected, context);
  const text = await modelCall(system.content, user.content, { signal, maxTokens: 8192 });
  return { ok: true, text, ...(path === '/term' ? { term: selected } : {}) };
}
