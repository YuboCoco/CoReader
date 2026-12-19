import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { watchFloatingSurface } from './floating-surface.js';
import { postReader, readStore, writeStore } from './desktop-runtime.js';
import { blockForAnchor, chapterRange, embeddedOutline, flattenOutline, invalidateTranslationGeometry, outlineAt, outlineFromHeadings, paragraphBlocks,
  sourceScrollOffset, translationPageIndex, translationTargetDecision } from './pdf-reading.mjs';
import { blockAtPoint, bookmarkWithNumber, insertMedia, lineInsideMedia, mediaCrop, pdfGraphics, pdfMedia, protectMath, renderMedia, textInsideClips, translationSource, viewportBounds } from './pdf-media.mjs';
import { composeMedia, formulaTextInBounds, readLayout, textOutsideMedia } from './pdf-layout.mjs';
import { EmptySkeleton, EmptyState } from './empty-state.jsx';
export { PdfOutline } from './pdf-outline.jsx';
import { createResizePreview } from './resize-preview.js';
import { useTranslationFont, translationFontMin, translationFontMax } from './translation-font.js';
import './pdf-reading.css';

const api = window.reader;
const electronParallel = {
  page: (...args) => api.parallelPage(...args),
  edits: (...args) => api.parallelEdits(...args),
  edit: (...args) => api.editParallel(...args),
  save: (...args) => api.saveParallelBlock(...args),
  layout: (pixels) => api.parallelLayout(pixels),
};
const scopes = { page: '翻译本页', chapter: '翻译本章', paper: '翻译全文' };
const minOriginalWidth = 32;
const mediaCropKey = (page, block) => [page, block.kind, ...block.bounds].join(':');
const minTranslationWidth = 28;

export function usePdfReading({ paper, edition, ready, page, setPage, pdfState, pdfJob, container, readText, formatLines, transition, services = electronParallel }) {
  const [mode, setMode] = useState('pdf');
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outline, setOutline] = useState({ status: 'loading', nodes: [] });
  const [embeddedLandmarks, setEmbeddedLandmarks] = useState(null);
  const [originalSection, setOriginalSection] = useState(null);
  const [target, setTarget] = useState(null);
  const [selectedParagraph, setSelectedParagraph] = useState(null);
  const [hover, setHover] = useState(null);
  const [selectedHighlight, setSelectedHighlight] = useState(null);
  const hasHover = useRef(false);
  const [ratio, setRatio] = useState(() =>
    Math.min(100 - minTranslationWidth, Math.max(minOriginalWidth, Number(readStore('pdf-compare-width', 52)) || 52)));
  const [translatedRead, setTranslatedRead] = useState(null);
  const outlineRequest = useRef(null);
  const originalSectionRef = useRef(null);
  const targetSync = useRef(null);
  const targetRef = useRef(target);
  targetRef.current = target;
  const anchor = useRef(null);
  const navigation = useRef(0);
  const owner = useRef('pdf');
  const restore = useRef(null);
  const originalScale = useRef(null);
  const currentMode = useRef(mode);
  currentMode.current = mode;

  function updateOriginalSection(section) {
    if (originalSectionRef.current === section) return;
    originalSectionRef.current = section;
    setOriginalSection(section);
  }

  useEffect(() => {
    setMode('pdf');
    setTarget(null);
    setSelectedParagraph(null);
    setHover(null);
    setTranslatedRead(null);
    setOutline({ status: 'loading', nodes: [] });
    updateOriginalSection(null);
    anchor.current = null;
    targetRef.current = null;
    restore.current = null;
    originalScale.current = null;
    owner.current = 'pdf';
    return () => {
      outlineRequest.current?.abort.abort();
      outlineRequest.current = null;
    };
  }, [paper, edition]);

  async function loadMedia(number, job = pdfJob.current) {
    if (!job || job.paper !== paper) throw new Error('PDF 尚未就绪。');
    const contents = await readText(job, number);
    if (job !== pdfJob.current) throw new Error('当前文献已切换。');
    contents.readingMedia ||= (async () => {
      const proxy = await job.pdf.getPage(number);
      const [operators, regions] = await Promise.all([
        proxy.getOperatorList().catch(() => ({ fnArray: [], argsArray: [] })),
        services.layout ? readLayout(proxy, services.layout).catch(() => []) : [],
      ]);
      if (job !== pdfJob.current) throw new Error('当前文献已切换。');
      const { view } = contents;
      const ops = pdfState.current.pdfjsLib.OPS;
      const graphics = pdfGraphics(operators, ops, view, contents.items.some((item) => item.str?.trim()));
      const items = contents.readingItems = textInsideClips(contents.items, operators, ops, graphics.textClips);
      const positioned = contents.readingLines = formatLines(items);
      contents.readingFootnoteRules = graphics.drawings.filter(([left, bottom, right, top]) => top - bottom <= 2 && right - left >= 20);
      const inlineMathBounds = positioned.flatMap((line) => line.inlineMathBounds);
      return composeMedia(regions, items, pdfMedia(positioned, items, graphics, view), view, inlineMathBounds).map((asset) => (
        asset.kind === 'formula'
          ? { ...asset, formulaText: asset.layout === 'geometry' ? asset.label : formulaTextInBounds(items, asset.bounds) }
          : asset
      ));
    })();
    return contents.readingMedia;
  }

  async function loadBlocks(number, job = pdfJob.current) {
    if (!job || job.paper !== paper) throw new Error('PDF 尚未就绪。');
    const contents = await readText(job, number);
    if (job !== pdfJob.current) throw new Error('当前文献已切换。');
    contents.readingBlocks ||= (async () => {
      const assets = await loadMedia(number, job);
      const { view, readingItems: items } = contents;
      const bodyLines = assets.length ? formatLines(textOutsideMedia(items, assets)) : contents.readingLines;
      const paragraphs = paragraphBlocks(bodyLines.filter((line, index) => !lineInsideMedia(line, assets, bodyLines[index - 1])),
        view, null, contents.readingFootnoteRules)
        .map((block) => ({ ...block, parts: protectMath(block.text, block.inlineMath) }));
      return insertMedia(paragraphs, assets);
    })();
    return contents.readingBlocks;
  }

  async function getAssets(number, blocks, signal) {
    const job = pdfJob.current;
    if (!job || job.paper !== paper) throw new Error('PDF 尚未就绪。');
    const proxy = await job.pdf.getPage(number);
    signal.throwIfAborted();
    return renderMedia(proxy, blocks, signal);
  }

  async function getRecroppedMedia(number, block, bounds, signal) {
    return (await getAssets(number, [{ ...block, bounds }], signal)).get(block.index);
  }

  function loadOutline() {
    const job = pdfJob.current;
    if (!job || job.paper !== paper) return Promise.resolve(null);
    if (outlineRequest.current?.job === job) return outlineRequest.current.result;
    const abort = new AbortController();
    setOutline({ status: 'loading', nodes: [] });
    const result = (async () => {
      const signal = abort.signal;
      let nodes = await embeddedOutline(job.pdf, signal).catch((error) => {
        signal.throwIfAborted();
        return [];
      });
      if (nodes.length) {
        const addNumbers = (entries) => Promise.all(entries.map(async (entry) => {
          signal.throwIfAborted();
          const contents = await readText(job, entry.page).catch(() => null);
          const titled = contents ? bookmarkWithNumber(entry, contents.positioned) : entry;
          return { ...titled, children: await addNumbers(entry.children) };
        }));
        nodes = await addNumbers(nodes);
      } else {
        nodes = await outlineFromHeadings(job.pdf.numPages, (number) => readText(job, number), signal);
      }
      signal.throwIfAborted();
      if (job !== pdfJob.current) return null;
      const entries = flattenOutline(nodes);
      const value = { status: 'ready', entries,
        nodes: nodes.length ? nodes : Array.from({ length: job.pdf.numPages }, (_, index) => ({
          title: '第 ' + (index + 1) + ' 页', id: 'page-' + (index + 1), page: index + 1, children: [],
        })) };
      setOutline(value);
      return value;
    })().catch(() => {
      if (abort.signal.aborted || job !== pdfJob.current) return null;
      outlineRequest.current = null;
      setOutline({ status: 'error', nodes: [] });
      return null;
    });
    outlineRequest.current = { job, abort, result };
    return result;
  }

  useEffect(() => {
    if (ready && outlineOpen) loadOutline();
  }, [ready, outlineOpen, paper, edition]);

  useEffect(() => {
    const job = pdfJob.current;
    if (!ready || !job || job.paper !== paper) return;
    const abort = new AbortController();
    embeddedOutline(job.pdf, abort.signal).then(nodes => {
      if (!abort.signal.aborted && pdfJob.current === job) {
        setEmbeddedLandmarks({ job, entries: flattenOutline(nodes) });
      }
    }).catch(() => {});
    return () => abort.abort();
  }, [ready, paper, edition]);

  function originalLocation() {
    const viewer = pdfState.current?.viewer;
    const page = viewer?.currentPageNumber;
    const frame = container.current;
    const view = page && viewer.getPageView(page - 1);
    if (!view?.div || !frame || !view.viewport) return { page: page || 1 };
    const box = view.div.getBoundingClientRect();
    const bounds = frame.getBoundingClientRect();
    const px = Math.min(view.viewport.width, Math.max(0, bounds.left + bounds.width * .22 - box.left));
    const py = Math.min(view.viewport.height, Math.max(0, bounds.top + 24 - box.top));
    const [x, y] = view.viewport.convertToPdfPoint(px, py);
    return { page, x, y };
  }

  function setAnchor(next) {
    anchor.current = next;
    targetRef.current = next;
    setTarget(next);
    setTranslatedRead(null);
    if (currentMode.current === 'pdf') updateOriginalSection(null);
  }

  function highlightOutlineTarget(location) {
    const frame = container.current;
    const state = pdfState.current;
    const viewer = state?.viewer;
    if (!frame || !viewer || !location?.page) return;
    const paint = () => {
      if (container.current !== frame || pdfState.current !== state) return;
      frame.querySelectorAll('.elr-outline-target').forEach((node) => node.remove());
      const view = viewer.getPageView(location.page - 1);
      const pageNode = view?.div;
      if (!pageNode) return;
      const box = pageNode.getBoundingClientRect();
      if (!box.width || !box.height) return;
      const spans = [...pageNode.querySelectorAll('.textLayer span:not(.markedContent)')];
      const norm = (value) => String(value || '').replace(/\s+/g, '').toLowerCase();
      const titleNeedle = norm(location.title);
      let rects = [];
      if (spans.length && titleNeedle.length >= 2) {
        let joined = '';
        const ranges = [];
        for (const span of spans) {
          const text = norm(span.textContent);
          if (!text) continue;
          const start = joined.length;
          joined += text;
          ranges.push({ span, start, end: joined.length });
        }
        const at = joined.indexOf(titleNeedle);
        if (at >= 0) {
          const hitEnd = at + titleNeedle.length;
          const hitSpans = ranges.filter((r) => r.end > at && r.start < hitEnd).map((r) => r.span);
          rects = hitSpans.map((span) => span.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
        }
      }
      if (!rects.length && Number.isFinite(location.y) && view?.viewport) {
        const x = Number.isFinite(location.x) ? location.x : view.viewport.viewBox[0];
        const [, py] = view.viewport.convertToViewportPoint(x, location.y);
        if (spans.length) {
          const targetY = box.top + py;
          let bestRow = [];
          let bestDist = Infinity;
          for (const span of spans) {
            if (!span.textContent?.trim()) continue;
            const r = span.getBoundingClientRect();
            if (!r.width || !r.height) continue;
            const dist = Math.abs((r.top + r.bottom) / 2 - targetY);
            if (dist <= Math.max(12, r.height * 0.9)) {
              if (dist < bestDist - 4) {
                bestDist = dist;
                bestRow = [r];
              } else if (Math.abs(dist - bestDist) <= 6) {
                bestRow.push(r);
              }
            }
          }
          if (bestRow.length) rects = bestRow;
        }
        if (!rects.length) {
          const bandHeight = Math.max(18, box.height * 0.024);
          rects = [new DOMRect(box.left + box.width * 0.06, box.top + Math.max(0, py - bandHeight * 0.5), box.width * 0.88, bandHeight)];
        }
      }
      if (!rects.length) return;
      const topMin = Math.min(...rects.map((r) => r.top));
      const bottomMax = Math.max(...rects.map((r) => r.bottom));
      const leftMin = Math.min(...rects.map((r) => r.left));
      const rightMax = Math.max(...rects.map((r) => r.right));
      const padX = 6;
      const padY = 3;
      const layer = document.createElement('div');
      layer.className = 'elr-outline-target';
      layer.setAttribute('aria-hidden', 'true');
      const highlight = document.createElement('span');
      Object.assign(highlight.style, {
        left: Math.max(0, (leftMin - padX - box.left - pageNode.clientLeft) / pageNode.clientWidth * 100) + '%',
        top: Math.max(0, (topMin - padY - box.top - pageNode.clientTop) / pageNode.clientHeight * 100) + '%',
        width: Math.min(100, (rightMax - leftMin + padX * 2) / pageNode.clientWidth * 100) + '%',
        height: Math.min(100, (bottomMax - topMin + padY * 2) / pageNode.clientHeight * 100) + '%',
      });
      layer.append(highlight);
      pageNode.append(layer);
      setTimeout(() => layer.remove(), 1850);
    };

    const viewNow = viewer.getPageView(location.page - 1);
    const hasSpans = Boolean(viewNow?.div?.querySelector('.textLayer span:not(.markedContent)'));
    if (hasSpans || !state.eventBus) {
      requestAnimationFrame(paint);
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      state.eventBus.off('textlayerrendered', onRendered);
      requestAnimationFrame(paint);
    };
    const onRendered = (event) => {
      if (event?.pageNumber === location.page) finish();
    };
    state.eventBus.on('textlayerrendered', onRendered);
    setTimeout(finish, 750);
  }

  function goOriginal(location, center = false) {
    const viewer = pdfState.current?.viewer;
    if (!viewer || !location?.page || location.page > viewer.pagesCount) return;
    if (location.track && viewer.currentPageNumber !== location.page) viewer.currentPageNumber = location.page;
    if (location.track) {
      const frame = container.current;
      const view = viewer.getPageView(location.page - 1);
      if (frame && view?.div) {
        const localY = Number.isFinite(location.y)
          ? view.viewport.convertToViewportPoint(location.x ?? view.viewport.viewBox[0], location.y)[1] : 0;
        frame.scrollTop += view.div.getBoundingClientRect().top - frame.getBoundingClientRect().top + localY - 24;
      }
      return;
    }
    if (!center) {
      if (Number.isFinite(location.y)) {
        viewer.scrollPageIntoView({
          pageNumber: location.page, ignoreDestinationZoom: true,
          destArray: [null, { name: 'XYZ' }, Number.isFinite(location.x) ? location.x : null, location.y, null],
        });
      } else {
        viewer.currentPageNumber = location.page;
        const frame = container.current;
        const pageView = viewer.getPageView(location.page - 1)?.div;
        if (frame && pageView) {
          // Keep the page's leading edge inside the viewport so PDF.js's
          // visibility check cannot displace it because of subpixel clipping.
          const pageTop = frame.scrollTop + pageView.getBoundingClientRect().top
            - frame.getBoundingClientRect().top - frame.clientTop;
          frame.scrollTop = Math.max(0, pageTop - 2);
        }
      }
      return;
    }
    if (viewer.currentPageNumber !== location.page) viewer.currentPageNumber = location.page;
    const alignCenter = () => {
      const frame = container.current;
      const view = viewer.getPageView(location.page - 1);
      if (!frame || !view?.div) return;
      const paper = view.div.getBoundingClientRect();
      const viewport = frame.getBoundingClientRect();
      const pageTop = frame.scrollTop + paper.top + view.div.clientTop - viewport.top - frame.clientTop;
      const pageLeft = frame.scrollLeft + paper.left + view.div.clientLeft - viewport.left - frame.clientLeft;
      const height = frame.clientHeight;
      let focusY = 0;
      let focusX = null;
      if (Number.isFinite(location.y) && view.viewport) {
        const x = Number.isFinite(location.x) ? location.x : view.viewport.viewBox[0];
        const [px, py] = view.viewport.convertToViewportPoint(x, location.y);
        focusY = py;
        if (Number.isFinite(location.x)) focusX = px;
      }
      const targetTop = Math.max(0, Math.min(frame.scrollHeight - height, pageTop + focusY - height / 2));
      if (Math.abs(frame.scrollTop - targetTop) > 0.5) frame.scrollTop = targetTop;
      if (focusX !== null && view.div.clientWidth > frame.clientWidth) {
        const targetLeft = Math.max(0, Math.min(frame.scrollWidth - frame.clientWidth, pageLeft + focusX - frame.clientWidth / 3));
        if (Math.abs(frame.scrollLeft - targetLeft) > 0.5) frame.scrollLeft = targetLeft;
      }
    };
    requestAnimationFrame(() => {
      alignCenter();
      requestAnimationFrame(alignCenter);
    });
  }

  function keepOriginalInView(location, align = false, fitParagraph = false, turn = false) {
    const frame = container.current;
    const viewer = pdfState.current?.viewer;
    const view = viewer?.getPageView(location.page - 1);
    if (!frame || !view?.viewport || !frame.clientHeight) {
      goOriginal(location);
      return;
    }
    const paper = view.div.getBoundingClientRect();
    const viewport = frame.getBoundingClientRect();
    const pageTop = frame.scrollTop + paper.top + view.div.clientTop - viewport.top - frame.clientTop;
    const pageLeft = frame.scrollLeft + paper.left + view.div.clientLeft - viewport.left - frame.clientLeft;
    const height = frame.clientHeight;
    const capsule = frame.closest('.elr-reading-space')?.querySelector('.elr-reader-capsule');
    const inset = Math.min((capsule?.offsetHeight || 32) + 16, height * .18);
    const hasPosition = Number.isFinite(location.y);
    const x = Number.isFinite(location.x) ? location.x : view.viewport.viewBox[0];
    const bounds = hasPosition
      ? viewportBounds(view.viewport, [x, location.bottom ?? location.y, location.right ?? x, location.y])
      : null;
    const focusTop = bounds ? pageTop + Math.min(bounds[1], bounds[3]) : undefined;
    const focusBottom = bounds ? pageTop + Math.max(bounds[1], bounds[3]) : undefined;
    if (fitParagraph && bounds) {
      const factor = Math.min(1, (height - 2 * inset) / Math.max(1, Math.abs(bounds[3] - bounds[1])),
        (frame.clientWidth - 28) / Math.max(1, Math.abs(bounds[2] - bounds[0])));
      if (factor < .995) {
        viewer.currentScale *= Math.max(.05 / viewer.currentScale, factor);
        keepOriginalInView(location, align);
        return;
      }
    }
    const desiredTop = align && bounds ? (focusTop + focusBottom - height) / 2 : frame.scrollTop;
    const top = view.div.clientHeight < height
      ? Math.max(0, pageTop - (height - view.div.clientHeight) / 2)
      : sourceScrollOffset(desiredTop,
          pageTop, pageTop + view.div.clientHeight, height, focusTop, focusBottom, inset);
    if (Math.abs(frame.scrollTop - top) > .5) {
      const smooth = turn && Math.abs(frame.scrollTop - top) < 2 * height
        && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      frame.scrollTo({ top, behavior: smooth ? 'smooth' : 'instant' });
    }
    if (bounds && Number.isFinite(location.x) && view.div.clientWidth > frame.clientWidth) {
      const left = sourceScrollOffset(frame.scrollLeft, pageLeft, pageLeft + view.div.clientWidth, frame.clientWidth,
        pageLeft + Math.min(bounds[0], bounds[2]), pageLeft + Math.max(bounds[0], bounds[2]), 14);
      if (Math.abs(frame.scrollLeft - left) > .5) frame.scrollLeft = left;
    }
  }

  function jump(location) {
    owner.current = 'navigation';
    setAnchor({ ...location, navigation: ++navigation.current });
    setPage(location.page);
    const center = Boolean(location?.center);
    if (currentMode.current === 'compare') keepOriginalInView(location, true);
    else if (currentMode.current === 'pdf') goOriginal(location, center);
    if (center) highlightOutlineTarget(location);
  }

  function changeMode(next) {
    if (next === mode) return;
    setHover(null);
    setSelectedParagraph(null);
    setSelectedHighlight(null);
    let location = anchor.current?.page === page ? anchor.current : { page };
    if (['pdf', 'compare'].includes(mode) && owner.current === 'pdf') location = originalLocation();
    restore.current = location;
    owner.current = 'navigation';
    setAnchor(location);
    setPage(location.page);
    setMode(next);
  }

  function showSource(location, keepCompare = true) {
    if (!location && ['pdf', 'compare'].includes(currentMode.current)) {
      owner.current = 'pdf';
      return;
    }
    const next = keepCompare && currentMode.current === 'compare' ? 'compare' : 'pdf';
    if (location) jump(location);
    if (next !== currentMode.current) {
      if (location) restore.current = location;
      else owner.current = 'pdf';
      setMode(next);
    }
  }

  function locateSource(location) {
    if (currentMode.current !== 'compare') {
      showSource(location);
      return;
    }
    owner.current = 'navigation';
    setSelectedHighlight([location.x, location.y, location.right, location.bottom].every(Number.isFinite) ? { page: location.page, block: location.block || {
      bounds: [location.x, location.bottom, location.right, location.y],
    } } : null);
    setSelectedParagraph(Number.isInteger(location.index) ? { page: location.page, index: location.index } : null);
    setAnchor({ ...location, navigation: ++navigation.current, preserveTranslationScroll: true });
    setPage(location.page);
    const viewer = pdfState.current?.viewer;
    if (viewer && viewer.currentPageNumber !== location.page) viewer.currentPageNumber = location.page;
    keepOriginalInView(location, true, true);
  }

  useLayoutEffect(() => {
    const viewer = pdfState.current?.viewer;
    if (!viewer || !ready) return;
    const apply = () => {
      if (mode === 'compare' && originalScale.current === null) {
        originalScale.current = viewer.currentScale;
        viewer.currentScaleValue = 'page-width';
      } else if (mode !== 'compare' && originalScale.current !== null) {
        viewer.currentScale = originalScale.current;
        originalScale.current = null;
      }
      const location = restore.current;
      restore.current = null;
      if (!location) return;
      if (mode === 'compare') keepOriginalInView(location, true);
      else if (mode === 'pdf') goOriginal(location);
    };
    const duration = transition?.current.duration || 0;
    if (!duration) { apply(); return; }
    transition.current.duration = 0;
    transition.current.prepare?.();
    apply();
    transition.current.play?.();
    const finish = () => {
      clearTimeout(timer);
      transition.current.finish = null;
      transition.current.end?.();
    };
    const timer = setTimeout(finish, duration + 80);
    transition.current.finish = finish;
    return () => {
      clearTimeout(timer);
      if (transition.current.finish === finish) finish();
    };
  }, [mode, ready, transition]);

  useEffect(() => {
    if (mode !== 'compare' || !ready) return;
    const frame = container.current;
    const bus = pdfState.current?.eventBus;
    if (!frame || !bus) return;
    let pending = 0;
    const track = () => {
      if (pending || owner.current !== 'translation') return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        if (owner.current === 'translation' && anchor.current) keepOriginalInView(anchor.current);
      });
    };
    const resize = new ResizeObserver(track);
    resize.observe(frame);
    bus.on('scalechanging', track);
    return () => {
      cancelAnimationFrame(pending);
      resize.disconnect();
      bus.off('scalechanging', track);
    };
  }, [mode, ready, edition]);

  const originalOutlineEntries = mode === 'pdf' ? outline.entries : null;
  useEffect(() => {
    if (!ready || (mode !== 'compare' && (mode !== 'pdf' || !outlineOpen))) return;
    const node = container.current;
    if (!node) return;
    let frame = 0;
    const takeControl = () => { owner.current = 'pdf'; };
    const track = () => {
      if (frame || owner.current !== 'pdf') return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (owner.current !== 'pdf') return;
        const location = originalLocation();
        if (mode === 'pdf') {
          anchor.current = location;
          const section = outlineAt(originalOutlineEntries || [], location)?.id || 'page-' + location.page;
          updateOriginalSection(section);
          return;
        }
        const prior = anchor.current;
        if (prior?.page === location.page && Math.abs(prior.y - location.y) < 10 && Math.abs(prior.x - location.x) < 12) return;
        anchor.current = location;
        const currentTarget = targetRef.current;
        const clearExplicit = Boolean(currentTarget && (currentTarget.centerTranslation || currentTarget.preserveTranslationScroll || currentTarget.navigation));
        if (!currentTarget || currentTarget.page !== location.page || clearExplicit) {
          targetRef.current = location;
          setTarget(location);
          setTranslatedRead(null);
        } else if (targetSync.current) {
          targetSync.current(location);
        } else {
          targetRef.current = location;
          setTarget(location);
        }
      });
    };
    const inputs = ['wheel', 'pointerdown', 'keydown'];
    for (const kind of inputs) node.addEventListener(kind, takeControl, { passive: true });
    node.addEventListener('scroll', track, { passive: true });
    if (mode === 'pdf') track();
    return () => {
      cancelAnimationFrame(frame);
      for (const kind of inputs) node.removeEventListener(kind, takeControl);
      node.removeEventListener('scroll', track);
    };
  }, [mode, ready, outlineOpen, edition, originalOutlineEntries]);

  useEffect(() => {
    if (mode !== 'compare' || !ready) return;
    const frame = container.current;
    const viewer = pdfState.current?.viewer;
    if (!frame || !viewer) return;
    let request;
    let pending = 0;
    let clickRequest = 0;
    let down;
    const clear = () => {
      cancelAnimationFrame(pending);
      pending = 0;
      if (hasHover.current) {
        hasHover.current = false;
        setHover(null);
      }
    };
    const hitPoint = (pageElement, page, clientX, clientY) => {
      const view = viewer.getPageView(page - 1);
      const box = pageElement.querySelector('.canvasWrapper')?.getBoundingClientRect();
      if (!view?.viewport || !box?.width || !box.height) return null;
      return view.viewport.convertToPdfPoint((clientX - box.left) * view.viewport.width / box.width,
        (clientY - box.top) * view.viewport.height / box.height);
    };
    const move = (event) => {
      if (event.buttons !== 0) return;
      cancelAnimationFrame(pending);
      const pageElement = event.target.closest('.page[data-page-number]');
      if (!pageElement) {
        clear();
        return;
      }
      const page = Number(pageElement.dataset.pageNumber);
      if (request?.page !== page) {
        const entry = { page, blocks: null };
        request = entry;
        loadBlocks(page).then((blocks) => { entry.blocks = blocks; }).catch(() => { if (request === entry) request = null; });
      }
      const { clientX, clientY } = event;
      pending = requestAnimationFrame(() => {
        const point = hitPoint(pageElement, page, clientX, clientY);
        const block = point && request?.page === page && request.blocks && blockAtPoint(request.blocks, ...point);
        hasHover.current = Boolean(block);
        setHover((previous) => block ? previous?.page === page && previous.block === block ? previous : { page, block } : null);
      });
    };
    const pointerDown = (event) => {
      clickRequest++;
      down = { x: event.clientX, y: event.clientY };
      clear();
    };
    const click = async (event) => {
      const ticket = ++clickRequest;
      if (event.button !== 0 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey
        || frame.classList.contains('elr-picking-figure') || event.target.closest('a, button, .annotationLayer')
        || (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6)) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && frame.contains(selection.anchorNode)) return;
      const pageElement = event.target.closest('.page[data-page-number]');
      if (!pageElement) return;
      const number = Number(pageElement.dataset.pageNumber);
      const point = hitPoint(pageElement, number, event.clientX, event.clientY);
      if (!point) return;
      const blocks = await loadBlocks(number).catch(() => null);
      if (!blocks || ticket !== clickRequest || currentMode.current !== 'compare'
        || frame.classList.contains('elr-picking-figure')) return;
      const block = blockAtPoint(blocks, ...point);
      if (!block || block.kind) return;
      owner.current = 'navigation';
      setSelectedHighlight({ page: number, block });
      setSelectedParagraph({ page: number, index: block.index });
      setAnchor({ page: number, index: block.index, x: block.x, y: block.y, right: block.right, bottom: block.bottom,
        centerTranslation: true, navigation: ++navigation.current });
      setPage(number);
    };
    const scrolled = () => { clickRequest++; clear(); };
    frame.addEventListener('pointermove', move, { passive: true });
    frame.addEventListener('pointerleave', clear);
    frame.addEventListener('scroll', scrolled, { passive: true });
    frame.addEventListener('pointerdown', pointerDown, { passive: true });
    frame.addEventListener('click', click);
    const bus = pdfState.current.eventBus;
    bus.on('scalechanging', clear);
    const resize = new ResizeObserver(clear);
    resize.observe(frame);
    return () => {
      clear();
      resize.disconnect();
      bus.off('scalechanging', clear);
      clickRequest++;
      frame.removeEventListener('pointermove', move);
      frame.removeEventListener('pointerleave', clear);
      frame.removeEventListener('scroll', scrolled);
      frame.removeEventListener('pointerdown', pointerDown);
      frame.removeEventListener('click', click);
    };
  }, [paper, edition, mode, ready]);

  useLayoutEffect(() => {
    const highlight = hover || selectedHighlight;
    if (mode !== 'compare' || !highlight) return;
    const state = pdfState.current;
    const view = state?.viewer.getPageView(highlight.page - 1);
    if (!view?.div || !view.viewport) return;
    const layer = document.createElement('div');
    layer.className = 'elr-pdf-hover-layer';
    layer.setAttribute('aria-hidden', 'true');
    const paint = () => {
      layer.replaceChildren();
      for (const rect of highlight.block.boxes || [highlight.block.bounds]) {
      const [x1, y1, x2, y2] = viewportBounds(view.viewport, rect);
      const marker = document.createElement('span');
      Object.assign(marker.style, {
        left: Math.min(x1, x2) + 'px', top: Math.min(y1, y2) + 'px',
        width: Math.abs(x2 - x1) + 'px', height: Math.abs(y2 - y1) + 'px',
      });
        layer.append(marker);
      }
      view.div.append(layer);
    };
    const onRendered = (event) => { if (event.pageNumber === highlight.page) paint(); };
    paint();
    state.eventBus.on('pagerendered', onRendered);
    return () => {
      state.eventBus.off('pagerendered', onRendered);
      layer.remove();
    };
  }, [mode, hover, selectedHighlight]);

  function onOriginalPage(number) {
    if (currentMode.current === 'pdf') setPage(number);
    if (currentMode.current === 'compare' && owner.current === 'pdf') {
      setPage(number);
    }
  }

  function followTranslation(location) {
    if (owner.current !== 'translation') return;
    anchor.current = location;
    if (location.page !== page) setPage(location.page);
    if (outlineOpen) setTranslatedRead(location);
    if (currentMode.current === 'compare') keepOriginalInView(location, false, false, false);
  }

  async function getChapter() {
    const currentLocation = anchor.current?.page === page ? anchor.current : { page };
    const value = await loadOutline();
    return value ? chapterRange(value.entries, currentLocation, pdfJob.current?.pdf.numPages || page) : null;
  }

  const currentLocation = translatedRead?.page === page ? translatedRead : target?.page === page ? target : { page };
  const current = (mode === 'pdf' && originalSection) ||
    (outline.entries?.length ? outlineAt(outline.entries, currentLocation)?.id : 'page-' + page);
  const scrollOutline = outline.entries || (embeddedLandmarks?.job === pdfJob.current ? embeddedLandmarks?.entries : null);
  return { mode, changeMode, showSource, locateSource, outline, scrollOutline, outlineOpen, setOutlineOpen, loadOutline, loadBlocks, getChapter,
    target, targetSync, current, ratio, jump, onOriginalPage, followTranslation, selectedParagraph, hover, setHover, getAssets, getRecroppedMedia, loadMedia,
    useTranslation: () => {
      const changed = owner.current !== 'translation';
      owner.current = 'translation';
      return changed;
    },
    setRatio: (value) => { setRatio(value); writeStore('pdf-compare-width', value); },
    originalScale: originalScale.current };
}

const originalPageSelector = '.pdfViewer .page[data-page-number]';

function mediaHit(page, view, assets, x, y) {
  const { viewport, div } = view;
  const canvas = div.querySelector('.canvasWrapper')?.getBoundingClientRect();
  if (!canvas?.width || !canvas.height) return null;
  const point = viewport.convertToPdfPoint((x - canvas.left) * viewport.width / canvas.width,
    (y - canvas.top) * viewport.height / canvas.height);
  const block = blockAtPoint(assets, ...point);
  if (!block) return null;
  const crop = mediaCrop(viewport, block.bounds);
  const rect = { left: canvas.left + crop.x * canvas.width, top: canvas.top + crop.y * canvas.height };
  rect.right = rect.left + crop.w * canvas.width;
  rect.bottom = rect.top + crop.h * canvas.height;
  return { page, node: div, block, rect, crop, rotation: viewport.rotation };
}

export function useOriginalPdfMedia({ enabled, paper, edition, container, pdfState, loadMedia }) {
  const [hover, setHover] = useState(null);
  const hasHover = useRef(false);
  const pageAt = (target) => {
    const node = target?.closest?.(originalPageSelector);
    const page = Number(node?.dataset.pageNumber);
    const view = node && container.current?.contains(node) && pdfState.current?.viewer.getPageView(page - 1);
    return view?.viewport ? { page, view } : null;
  };
  const find = async (event) => {
    const location = enabled && pageAt(event.target);
    if (!location) return null;
    const { clientX, clientY } = event;
    const { viewport } = location.view;
    const assets = await loadMedia(location.page).catch(() => []);
    if (!container.current?.contains(location.view.div) || location.view.viewport !== viewport) return null;
    return mediaHit(location.page, location.view, assets, clientX, clientY);
  };

  useEffect(() => {
    const frame = container.current;
    const bus = pdfState.current?.eventBus;
    if (!enabled || !frame || !bus) return;
    let latest = null;
    let pending = 0;
    let request = null;
    const clear = () => {
      latest = null;
      cancelAnimationFrame(pending);
      pending = 0;
      if (hasHover.current) {
        hasHover.current = false;
        setHover(null);
      }
    };
    const paint = () => {
      pending = 0;
      if (!latest) return;
      const { page, view, viewport, x, y } = latest;
      if (view.viewport !== viewport || !frame.contains(view.div)) { clear(); return; }
      if (request?.page !== page) {
        const task = { page, assets: null };
        request = task;
        loadMedia(page).catch(() => []).then((assets) => {
          if (request !== task) return;
          task.assets = assets;
          if (latest?.page === page && !pending) pending = requestAnimationFrame(paint);
        });
      }
      const hit = request.assets && mediaHit(page, view, request.assets, x, y);
      if (!hit && !hasHover.current) return;
      hasHover.current = Boolean(hit);
      setHover((previous) => hit?.block === previous?.block && hit?.node === previous?.node ? previous : (hit || null));
    };
    const overAction = (event) => event.target?.closest?.('.elr-pdf-media-action');
    const move = (event) => {
      if (event.buttons !== 0 || overAction(event)) return;
      const location = !event.ctrlKey && event.pointerType !== 'touch' && pageAt(event.target);
      if (!location) { clear(); return; }
      latest = { ...location, viewport: location.view.viewport, x: event.clientX, y: event.clientY };
      if (!pending) pending = requestAnimationFrame(paint);
    };
    const down = (event) => { if (!overAction(event)) clear(); };
    const resize = new ResizeObserver(clear);
    resize.observe(frame);
    frame.addEventListener('pointermove', move, { passive: true });
    frame.addEventListener('pointerdown', down, { passive: true });
    frame.addEventListener('pointerleave', clear);
    frame.addEventListener('scroll', clear, { passive: true });
    bus.on('scalechanging', clear);
    return () => {
      request = null;
      clear();
      resize.disconnect();
      frame.removeEventListener('pointermove', move);
      frame.removeEventListener('pointerdown', down);
      frame.removeEventListener('pointerleave', clear);
      frame.removeEventListener('scroll', clear);
      bus.off('scalechanging', clear);
    };
  }, [enabled, paper, edition]);
  return { hover: enabled ? hover : null, find };
}

export function OriginalPdfMediaAction({ hit, container, label, onExplain }) {
  if (!hit || !container?.contains(hit.node)) return null;
  const bounds = container.getBoundingClientRect();
  const page = hit.node.getBoundingClientRect();
  const clientX = bounds.left + container.clientLeft;
  const clientY = bounds.top + container.clientTop;
  const size = 26;
  const top = Math.max(clientY, page.top + hit.node.clientTop);
  const bottom = Math.min(clientY + container.clientHeight, page.bottom);
  const left = Math.max(clientX, page.left + hit.node.clientLeft);
  const right = Math.min(clientX + container.clientWidth, page.right);
  if (right - left < size || bottom - top < size) return null;
  const anchorY = hit.rect.top - size + 5 >= top ? hit.rect.top - size + 5 : hit.rect.bottom - 5;
  const x = Math.max(left, Math.min(right - size, hit.rect.right - size));
  const y = Math.max(top, Math.min(bottom - size, anchorY));
  // This layer is a sibling of .pdfViewer. PDF.js can clear the contents
  // of a page without removing any React-owned nodes.
  return <div className="elr-pdf-hover-layer elr-pdf-media-layer" data-kind={hit.block.kind}
    style={{
      left: container.scrollLeft + left - clientX, top: container.scrollTop + top - clientY,
      width: right - left, height: bottom - top,
    }}>
    <span aria-hidden="true" style={{
      left: hit.rect.left - left, top: hit.rect.top - top,
      width: hit.rect.right - hit.rect.left, height: hit.rect.bottom - hit.rect.top,
    }} />
    <button type="button" className="elr-pdf-media-action" title={label} aria-label={label}
      style={{ left: x - left, top: y - top }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => onExplain(hit)}>
      {hit.block.kind === 'formula' ? <i aria-hidden="true">ƒ</i> : (
        <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <rect x="3" y="3" width="14" height="14" rx="2" />
          {hit.block.kind === 'table' ? <path d="M3 8h14M3 12h14M9 3v14" /> : <path d="M3 14l5-5 4 4 2-2 3 3" />}
        </svg>
      )}
    </button>
  </div>;
}

export function PdfSplitHandle({ stage, ratio, onChange, onInteraction, previewHost, tone, onResizeStart, onResizeEnd }) {
  const drag = useRef(null);
  const staged = useRef(null);
  const clampRatio = (value) => Math.max(minOriginalWidth, Math.min(100 - minTranslationWidth, Math.round(value)));
  const ratioAt = (event, pointer) => clampRatio(pointer.ratio + (event.clientX - pointer.startX) * 100 / pointer.width);
  const clearDrag = () => {
    const pointer = drag.current;
    if (!pointer) return;
    drag.current = null;
    cancelAnimationFrame(pointer.frame);
    pointer.preview.hide();
    pointer.wrap.classList.remove('is-resizing-compare');
    if (pointer.handle.hasPointerCapture(pointer.id)) pointer.handle.releasePointerCapture(pointer.id);
    onResizeEnd();
  };
  useEffect(() => {
    window.addEventListener('blur', clearDrag);
    window.addEventListener('resize', clearDrag);
    return () => {
      window.removeEventListener('blur', clearDrag);
      window.removeEventListener('resize', clearDrag);
      clearDrag();
      staged.current?.remove();
      staged.current = null;
    };
  }, [onResizeEnd, previewHost, tone]);
  const move = (event) => {
    const pointer = drag.current;
    if (pointer?.id !== event.pointerId) return;
    pointer.pending = ratioAt(event, pointer);
    if (!pointer.visible) {
      pointer.preview.update(pointer.span * (100 - pointer.pending) / 100);
      pointer.preview.show();
      pointer.visible = true;
      pointer.wrap.classList.add('is-resizing-compare');
      return;
    }
    if (!pointer.frame) pointer.frame = requestAnimationFrame(() => {
      pointer.frame = 0;
      pointer.preview.update(pointer.span * (100 - pointer.pending) / 100);
    });
  };
  const end = (event) => {
    const pointer = drag.current;
    if (pointer?.id !== event.pointerId) return;
    const next = ratioAt(event, pointer);
    clearDrag();
    if (next !== pointer.ratio) onChange(next);
  };
  const prepare = (handle) => {
    if (drag.current || !previewHost) return;
    const divider = handle.offsetWidth;
    const rect = handle.parentElement.getBoundingClientRect();
    if (staged.current) staged.current.place(rect, divider);
    else staged.current = createResizePreview(previewHost, rect, {
      direction: 'right', tone, divider, readerTitle: '原文', sideTitle: '译文', staged: true,
    });
  };
  return <div className="elr-pdf-parallel-divider"
    onPointerEnter={(event) => prepare(event.currentTarget)} onFocus={(event) => prepare(event.currentTarget)} role="separator" aria-label="调整原文和译文宽度"
    aria-orientation="vertical" aria-valuemin={minOriginalWidth} aria-valuemax={100 - minTranslationWidth}
    aria-valuenow={ratio} tabIndex={0}
    onPointerDown={(event) => {
      const box = stage.current?.getBoundingClientRect();
      if (event.button !== 0 || event.isPrimary === false || drag.current || !box?.width) return;
      onInteraction?.();
      const handle = event.currentTarget;
      const wrap = handle.parentElement;
      const divider = handle.offsetWidth;
      const span = Math.max(1, box.width - divider);
      if (!staged.current) prepare(handle);
      const preview = staged.current;
      if (!preview) return;
      preview.place(box, divider);
      handle.setPointerCapture(event.pointerId);
      drag.current = { id: event.pointerId, startX: event.clientX, width: box.width, span, ratio, pending: ratio, frame: 0, preview, handle, wrap };
      handle.focus({ preventScroll: true });
      onResizeStart();
      event.preventDefault();
    }} onPointerMove={move} onPointerUp={end}
    onPointerCancel={(event) => { if (drag.current?.id === event.pointerId) clearDrag(); }}
    onLostPointerCapture={(event) => { if (drag.current?.id === event.pointerId) clearDrag(); }}
    onKeyDown={(event) => {
      if (drag.current) {
        if (event.key === 'Escape') { event.preventDefault(); clearDrag(); }
        return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      onInteraction?.();
      onChange(clampRatio(ratio + (event.key === 'ArrowLeft' ? -3 : 3)));
    }} />;
}

function translationIndex(block) {
  return 30001 + block.index;
}

function paragraphEntry(page, block) {
  return { page, index: translationIndex(block), source: translationSource(block) };
}

function paragraphKey({ page, index, source }) {
  return page + ':' + index + ':' + source;
}

function protectParallelBlock(block, slot) {
  const markers = new Map();
  const source = (block.parts || [{ text: block.text }]).map((part) => {
    if (!part.math) return part.text;
    const marker = '[[CR_MATH_' + slot + markers.size + ']]';
    markers.set(marker, part.text);
    return marker;
  }).join('');
  return { source, restore(translation) {
    const missing = new Set(markers.keys());
    const result = translation.replace(/\[\[CR_MATH_\d+\]\]/g, (marker) => {
      if (!missing.delete(marker)) throw new Error('模型改变了公式与段落的对应位置，已保留原译文。');
      return markers.get(marker);
    });
    if (missing.size) throw new Error('合并译文缺少原有公式，已保留原译文。');
    return result;
  } };
}

function savedTranslation(page, block) {
  const source = translationSource(block);
  const record = page.translations.get(translationIndex(block));
  return record?.source === source ? record : page.bySource.get(source);
}

export const PdfTranslations = React.memo(function PdfTranslations({ paper, page, pageCount, mode, autoTranslatePaper = false, target, targetSync, selectedParagraph, surfaceRef, loadBlocks, getChapter, getModel,
  onRead, onUserInput, onOriginal, onPage, getAssets, hover, onHover, onExplainMedia, onRecaptureMedia, renderModelMenu, services = electronParallel }) {
  const scroll = useRef(null);
  const sheetDrag = useRef(null);
  const [sheetWidth, setSheetWidth] = useState(() => Number(readStore('pdf-compare-sheet-width', 0)) || 0);
  const [translationFont, changeTranslationFont] = useTranslationFont('compare-translation-font', 14);
  const actions = useRef(null);
  const latest = useRef(null);
  const pendingFrame = useRef(0);
  const scrollGeometry = useRef(null);
  const cache = useRef(new Map());
  const operation = useRef(null);
  const paragraphOperation = useRef(null);
  const paragraphWrites = useRef(Promise.resolve());
  const editingParagraphs = useRef(false);
  const mounted = useRef(false);
  const autoStarted = useRef(false);
  const pendingTarget = useRef(target);
  const explicitTarget = useRef(target);
  const lastAppliedTarget = useRef({ key: '', top: null, navigation: null });
  const targetBlockCache = useRef({ view: null, block: null, byIndex: null });
  const applyPendingRef = useRef(null);
  const sheetHeights = useRef(new Map());
  const centeredLayout = useRef(null);
  const [results, setResults] = useState({});
  const cropStore = 'parallel-media-crops.' + paper;
  const [crops, setCrops] = useState(() => readStore(cropStore, {}));
  const cropsRef = useRef(crops);
  const mediaCache = useRef(new Map());
  const manualImages = useRef(new Map());
  const recapture = useMemo(() => (number, block) => {
    onRecaptureMedia(number, block, (bounds, image) => {
      if (!mounted.current) return;
      const key = mediaCropKey(number, block);
      const next = { ...cropsRef.current, [key]: bounds };
      if (!writeStore(cropStore, next)) throw new Error('无法保存截取区域。');
      cropsRef.current = next;
      manualImages.current.set(key, image);
      if (manualImages.current.size > 8) manualImages.current.delete(manualImages.current.keys().next().value);
      setCrops(next);
    });
  }, [cropStore, onRecaptureMedia]);
  const [task, setTask] = useState(null);
  const [paragraphTask, setParagraphTask] = useState(null);
  const [paragraphNotice, setParagraphNotice] = useState('');
  const [problem, setProblem] = useState('');
  const [failure, setFailure] = useState(null);
  const [edits, setEdits] = useState(null);
  const [editsError, setEditsError] = useState('');
  const [editRetry, setEditRetry] = useState(0);
  const [editBusy, setEditBusy] = useState(false);
  const [undoEntry, setUndoEntry] = useState(null);
  const [showHidden, setShowHidden] = useState(false);
  const [paragraphMenu, setParagraphMenu] = useState(null);
  const [mergeSource, setMergeSource] = useState(null);
  const editsReady = edits !== null;
  const hidden = useMemo(() => new Set(edits?.hidden.map(paragraphKey)), [edits]);
  const merged = useMemo(() => new Map(edits?.merged.map((entry) => [paragraphKey(entry), entry])), [edits]);
  const editState = useRef({ hidden, merged });
  const hasParagraphs = results[page]?.data?.blocks.some((block) => !block.kind && !hidden.has(paragraphKey(paragraphEntry(page, block))));
  const targetPage = target?.page || page;
  const centerTranslation = mode === 'compare' && Boolean(target?.centerTranslation);
  const targetView = results[targetPage]?.data;
  const currentBlock = useMemo(() => targetView && blockForAnchor(targetView.blocks, target), [targetView, target]);

  function targetBlock(view, location) {
    if (!view) return null;
    const cache = targetBlockCache.current;
    if (cache.view === view) {
      if (Number.isInteger(location?.index) && cache.byIndex?.has(location.index)) return cache.byIndex.get(location.index);
      if (cache.block && Number.isFinite(location?.y)
        && location.y <= cache.block.y && location.y >= cache.block.bottom
        && (!Number.isFinite(location?.x)
          || (location.x >= (cache.block.x ?? -Infinity) - 4 && location.x <= (cache.block.right ?? Infinity) + 4))) return cache.block;
    }
    const byIndex = new Map(view.blocks.map((item) => [item.index, item]));
    const block = (Number.isInteger(location?.index) ? byIndex.get(location.index) : null) || blockForAnchor(view.blocks, location);
    targetBlockCache.current = { view, block, byIndex };
    return block;
  }

  function applyPendingTarget(force = false) {
    const node = scroll.current;
    const location = pendingTarget.current;
    if (!node || mode === 'pdf' || !location || location.preserveTranslationScroll) return;
    const pageNumber = location.page || page;
    const view = results[pageNumber]?.data;
    const block = targetBlock(view, location);
    const center = mode === 'compare' && Boolean(location.centerTranslation);
    const sheet = node.children[pageNumber - 1];
    if (!sheet) return;
    const row = block ? sheet.querySelector('[data-pdf-paragraph="' + block.index + '"]') : null;
    const hasPosition = Number.isFinite(location.y) || Number.isInteger(location.index);
    const destination = hasPosition ? row || sheet : sheet;
    let top = null;
    if (destination === row && !center) {
      const controls = actions.current?.getBoundingClientRect();
      const inset = controls ? Math.min(controls.bottom - node.getBoundingClientRect().top + 8, node.clientHeight * .38) : 10;
      const rowTop = row.offsetTop + (row.offsetParent === sheet ? sheet.offsetTop : 0);
      top = Math.max(sheet.offsetTop - 4, rowTop - inset);
    } else if (destination === sheet) {
      top = sheet.offsetTop - 4;
    }
    const key = [pageNumber, block?.index ?? '', location.navigation ?? '', center ? 1 : 0, row ? 1 : 0, view ? 1 : 0].join(':');
    const decision = translationTargetDecision(lastAppliedTarget.current, { key, top, navigation: location.navigation, force });
    if (!decision.apply) return;
    lastAppliedTarget.current = { key: decision.key, top: decision.top, navigation: decision.navigation };
    if (decision.write) node.scrollTop = top;
    latest.current = pageNumber + ':' + (block?.index ?? '');
  }
  applyPendingRef.current = applyPendingTarget;

  useLayoutEffect(() => {
    if (!targetSync) return undefined;
    const handler = (location) => {
      pendingTarget.current = location;
      applyPendingRef.current?.(false);
    };
    targetSync.current = handler;
    return () => { if (targetSync.current === handler) targetSync.current = null; };
  });

  function availableSheetWidth() {
    const node = scroll.current;
    const style = getComputedStyle(node);
    return Math.max(0, node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
  }

  function clampSheetWidth(width, available) {
    return Math.round(Math.max(Math.min(200, available), Math.min(available, width)));
  }

  function saveSheetWidth(width) {
    setSheetWidth(width);
    scroll.current.style.setProperty('--elr-translation-sheet-width', width + 'px');
    writeStore('pdf-compare-sheet-width', width);
  }

  function endSheetDrag(event, commit = false) {
    const drag = sheetDrag.current;
    if (!drag || (event?.pointerId !== undefined && drag.id !== event.pointerId)) return;
    sheetDrag.current = null;
    cancelAnimationFrame(drag.frame);
    drag.handle.classList.remove('is-resizing');
    if (drag.handle.hasPointerCapture(drag.id)) drag.handle.releasePointerCapture(drag.id);
    if (commit && event.clientX !== drag.x) {
      saveSheetWidth(clampSheetWidth(drag.width + 2 * drag.direction * (event.clientX - drag.x), drag.available));
    } else if (drag.initial) {
      drag.scroll.style.setProperty('--elr-translation-sheet-width', drag.initial);
    } else {
      drag.scroll.style.removeProperty('--elr-translation-sheet-width');
    }
  }

  useLayoutEffect(() => {
    const cancel = () => endSheetDrag();
    window.addEventListener('blur', cancel);
    window.addEventListener('resize', cancel);
    return () => {
      window.removeEventListener('blur', cancel);
      window.removeEventListener('resize', cancel);
      cancel();
    };
  }, [mode]);

  const sheetGrip = (direction, number) => <div key={direction}
    className={'elr-parallel-sheet-grip elr-rz ' + (direction < 0 ? 'elr-rz-w' : 'elr-rz-e')}
    role="separator" aria-orientation="vertical" aria-label={direction < 0 ? '调整译文板块宽度（左侧）' : '调整译文板块宽度（右侧）'}
    tabIndex={number === page ? 0 : -1}
    onPointerDown={(event) => {
      if (event.button !== 0 || event.isPrimary === false || sheetDrag.current) return;
      const handle = event.currentTarget;
      const node = scroll.current;
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      handle.classList.add('is-resizing');
      sheetDrag.current = {
        id: event.pointerId, x: event.clientX, direction, width: handle.parentElement.offsetWidth, handle, scroll: node,
        available: availableSheetWidth(), initial: node.style.getPropertyValue('--elr-translation-sheet-width'), frame: 0,
      };
      event.preventDefault();
    }}
    onPointerMove={(event) => {
      const drag = sheetDrag.current;
      if (drag?.id !== event.pointerId) return;
      drag.pending = drag.width + 2 * drag.direction * (event.clientX - drag.x);
      if (!drag.frame) drag.frame = requestAnimationFrame(() => {
        drag.frame = 0;
        drag.scroll.style.setProperty('--elr-translation-sheet-width', clampSheetWidth(drag.pending, drag.available) + 'px');
      });
    }}
    onPointerUp={(event) => endSheetDrag(event, true)}
    onPointerCancel={endSheetDrag} onLostPointerCapture={endSheetDrag}
    onKeyDown={(event) => {
      if (event.key === 'Escape' && sheetDrag.current) {
        event.preventDefault();
        endSheetDrag();
      } else if (!sheetDrag.current && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        const width = event.currentTarget.parentElement.offsetWidth;
        event.preventDefault();
        saveSheetWidth(clampSheetWidth(width + direction * (event.key === 'ArrowLeft' ? -16 : 16), availableSheetWidth()));
      }
    }} />;

  function load(pageNumber) {
    const pages = cache.current;
    if (pages.has(pageNumber)) return pages.get(pageNumber);
    const request = Promise.all([loadBlocks(pageNumber), services.page(paper, pageNumber)]).then(([blocks, stored]) => {
      const bySource = new Map();
      for (const item of stored) bySource.set(item.source, services.keepUnmatched && bySource.has(item.source) ? null : item);
      if (services.keepUnmatched) {
        const seen = new Set();
        for (const block of blocks) {
          if (block.kind) continue;
          const source = translationSource(block);
          if (seen.has(source)) bySource.delete(source);
          seen.add(source);
        }
      }
      return { blocks, translations: new Map(stored.map((item) => [item.index, item])), bySource };
    });
    pages.set(pageNumber, request);
    if (pages.size > 32) pages.delete(pages.keys().next().value);
    request.catch(() => { if (pages.get(pageNumber) === request) pages.delete(pageNumber); });
    return request;
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      operation.current?.abort();
      paragraphOperation.current?.abort();
      cancelAnimationFrame(pendingFrame.current);
    };
  }, []);

  useEffect(() => {
    if (mode === 'pdf' || editsReady) return;
    let active = true;
    setEditsError('');
    Promise.resolve().then(() => services.edits(paper)).then((changes) => {
      if (active) applyEdits(changes);
    }).catch((error) => {
      if (active) setEditsError(error.message);
    });
    return () => { active = false; };
  }, [mode === 'pdf', editRetry, paper, editsReady]);

  useEffect(() => {
    if (mode === 'compare') return;
    setParagraphMenu(null);
    setMergeSource(null);
  }, [mode]);

  useEffect(() => {
    if (!paragraphNotice) return;
    const timer = setTimeout(() => setParagraphNotice(''), 4500);
    return () => clearTimeout(timer);
  }, [paragraphNotice]);

  useEffect(() => {
    if (task || paragraphTask || failure || !problem) return;
    const timer = setTimeout(() => setProblem(''), 4500);
    return () => clearTimeout(timer);
  }, [task, paragraphTask, failure, problem]);

  useEffect(() => {
    if (mode === 'pdf') {
      pendingTarget.current = null;
      latest.current = null;
      return;
    }
    let active = true;
    const nearby = [page, page + 1, page - 1].filter((number) => number >= 1 && number <= pageCount);
    // Avoid a separate sheet eviction render before the new page is ready.
    // The active page remains urgent, adjacent sheets can yield to scrolling.
    async function prepare() {
      for (const number of nearby) {
        if (!active) break;
        const result = await load(number).then((data) => ({ data }), (error) => ({ error: error.message }));
        if (!active) break;
        const commit = () => setResults((previous) => {
          const prune = number === page && Object.keys(previous).some((key) => !nearby.includes(Number(key)));
          const same = result.data && previous[number]?.data === result.data;
          if (!prune && same) return previous;
          const next = { ...previous, [number]: same ? previous[number] : result };
          if (prune) for (const key of Object.keys(next)) {
            if (!nearby.includes(Number(key))) delete next[key];
          }
          return next;
        });
        if (number === page) commit();
        else React.startTransition(commit);
      }
    }
    prepare();
    return () => { active = false; };
  }, [mode === 'pdf', page, pageCount]);

  useLayoutEffect(() => {
    if (mode === 'pdf') {
      pendingTarget.current = null;
      explicitTarget.current = target;
      lastAppliedTarget.current = { key: '', top: null, navigation: null };
      targetBlockCache.current = { view: null, block: null, byIndex: null };
      return;
    }
    if (target !== explicitTarget.current) {
      explicitTarget.current = target;
      pendingTarget.current = target;
      targetBlockCache.current = { view: null, block: null, byIndex: null };
    }
    applyPendingTarget(false);
  }, [mode, target]);

  useLayoutEffect(() => {
    if (mode === 'pdf' || !pendingTarget.current) return;
    applyPendingTarget(false);
  }, [mode, results, edits, editsReady, centerTranslation, sheetWidth, translationFont, showHidden]);

  useLayoutEffect(() => {
    const node = scroll.current;
    const sheet = node?.children[targetPage - 1];
    if (!editsReady || !centerTranslation || !currentBlock) return;
    const row = sheet?.querySelector('[data-pdf-paragraph="' + currentBlock.index + '"]');
    if (!row) return;
    const align = () => {
      const pane = node.getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      const delta = bounds.top + bounds.height / 2 - (pane.top + node.clientTop + node.clientHeight / 2);
      if (Math.abs(delta) > 1) node.scrollTop += delta;
    };
    align();
    const resize = new ResizeObserver(align);
    resize.observe(node);
    resize.observe(sheet);
    resize.observe(row);
    if (sheet.previousElementSibling) resize.observe(sheet.previousElementSibling);
    centeredLayout.current = resize;
    return () => {
      resize.disconnect();
      centeredLayout.current = null;
    };
  }, [centerTranslation, targetPage, currentBlock, target?.navigation, editsReady]);

  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || mode === 'pdf') return;
    const resize = new ResizeObserver((entries) => {
      const geometry = scrollGeometry.current;
      if (!geometry) return;
      let full = false;
      for (const entry of entries) {
        const target = entry.target;
        if (target === node) { full = true; break; }
        const sheet = target.closest?.('.elr-parallel-sheet') || target;
        const number = Number(sheet.dataset?.pdfSheet);
        if (!Number.isInteger(number) || number < 1) { full = true; break; }
        invalidateTranslationGeometry(geometry, number);
      }
      if (full) { scrollGeometry.current = null; return; }
      geometry.height = node.clientHeight;
      geometry.extent = node.scrollHeight;
      geometry.extentStale = false;
    });
    resize.observe(node);
    for (const sheet of node.children) resize.observe(sheet);
    scrollGeometry.current = null;
    return () => {
      resize.disconnect();
      scrollGeometry.current = null;
    };
  }, [mode === 'pdf' ? 'pdf' : 'compare', pageCount]);

  const previousResults = useRef(results);
  useLayoutEffect(() => {
    const previous = previousResults.current;
    previousResults.current = results;
    if (mode === 'pdf') return;
    const geometry = scrollGeometry.current;
    if (!geometry) return;
    let changed = false;
    for (const key of Object.keys(results)) {
      if (results[key] === previous[key]) continue;
      const number = Number(key);
      if (!Number.isInteger(number) || number < 1) continue;
      invalidateTranslationGeometry(geometry, number);
      changed = true;
    }
  }, [results]);

  useLayoutEffect(() => {
    if (mode === 'pdf') return;
    scrollGeometry.current = invalidateTranslationGeometry(scrollGeometry.current);
  }, [mode, sheetWidth, translationFont, showHidden, edits]);

  function scrollChanged() {
    const currentSheet = page;
    if (pendingFrame.current) return;
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = 0;
      const node = scroll.current;
      if (!node) return;
      if (!scrollGeometry.current) {
        scrollGeometry.current = {
          height: node.clientHeight, extent: node.scrollHeight, extentStale: false, rows: new Map(),
          pages: new Map(),
        };
      }
      const geometry = scrollGeometry.current;
      if (geometry.extentStale) {
        geometry.height = node.clientHeight;
        geometry.extent = node.scrollHeight;
        geometry.extentStale = false;
      }
      const top = node.scrollTop;
      const line = top + Math.min(56, geometry.height * .15);
      const start = (index) => {
        if (!geometry.pages.has(index)) geometry.pages.set(index, node.children[index].offsetTop);
        return geometry.pages.get(index);
      };
      const sheetIndex = translationPageIndex(node.children.length, start, currentSheet - 1, top, geometry.height, geometry.extent);
      const sheet = node.children[sheetIndex];
      if (!sheet) return;
      const page = Number(sheet.dataset.pdfSheet);
      let rows = geometry.rows.get(page);
      if (!rows) {
        rows = { nodes: sheet.querySelectorAll('[data-pdf-paragraph]'), bottoms: [] };
        geometry.rows.set(page, rows);
      }
      const sheetTop = start(sheetIndex);
      // Paragraphs are in visual order. Measure only the binary search path
      // on first entry, relative to the sheet so earlier sheet edits remain valid.
      let sheetViewportTop;
      let low = 0;
      let high = rows.nodes.length - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (rows.bottoms[mid] === undefined) {
          sheetViewportTop ??= sheet.getBoundingClientRect().top;
          rows.bottoms[mid] = rows.nodes[mid].getBoundingClientRect().bottom - sheetViewportTop;
        }
        if (sheetTop + rows.bottoms[mid] <= line) low = mid + 1;
        else high = mid;
      }
      const index = rows.nodes.length ? Number(rows.nodes[low].dataset.pdfParagraph) : undefined;
      const key = page + ':' + (index ?? '');
      if (latest.current === key) return;
      latest.current = key;
      const block = results[page]?.data?.blocks[index];
      onRead(block ? { page, x: block.x, y: block.y, right: block.right, bottom: block.bottom, index } : { page });
    });
  }

  function takeTranslationControl() {
    centeredLayout.current?.disconnect();
    if (onUserInput()) {
      latest.current = null;
      pendingTarget.current = null;
      lastAppliedTarget.current = { key: '', top: null, navigation: null };
    }
  }

  function openParagraphMenu(event, paragraph, anchored = false) {
    event.preventDefault();
    event.stopPropagation();
    if (!edits || mergeSource) return;
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    setParagraphMenu({
      ...paragraph, trigger,
      x: anchored ? rect.left : event.clientX, y: anchored ? rect.bottom : event.clientY,
    });
  }

  function applyEdits(next) {
    editState.current = {
      hidden: new Set(next.hidden.map(paragraphKey)),
      merged: new Map(next.merged.map((entry) => [paragraphKey(entry), entry])),
    };
    if (mounted.current) setEdits(next);
  }

  function queueParagraphWrite(write) {
    const pending = paragraphWrites.current.then(write);
    paragraphWrites.current = pending.catch(() => {});
    return pending;
  }

  async function editParagraph(action, entry) {
    if (!edits || editingParagraphs.current) return;
    editingParagraphs.current = true;
    setEditBusy(true);
    setFailure(null);
    try {
      await queueParagraphWrite(async () => {
        const next = action === 'merge' && services.mergeCached
          ? await services.mergeCached(paper, entry) : await services.edit(paper, action, entry);
        applyEdits(next);
      });
      if (!mounted.current) return;
      if (action === 'hide') {
        onHover(null);
        setUndoEntry(entry);
        setMergeSource((previous) => previous && paragraphKey(previous.entry) === paragraphKey(entry) ? null : previous);
      } else if (action === 'restore') {
        setUndoEntry((previous) => previous && paragraphKey(previous) === paragraphKey(entry) ? null : previous);
      }
      setProblem({ hide: '已删除此段。', restore: '已恢复此段。', unmerge: '已恢复两段原有译文。', merge: '已合并已有译文，两段保留在原位。' }[action]);
    } catch (error) {
      if (mounted.current) setProblem(error.message);
    } finally {
      editingParagraphs.current = false;
      if (mounted.current) setEditBusy(false);
    }
  }

  async function mergeParagraphs(target) {
    if (!mergeSource || paragraphOperation.current || editingParagraphs.current) return;
    const entries = [mergeSource, target].sort((first, second) => first.entry.page - second.entry.page);
    if (entries[1].entry.page - entries[0].entry.page !== 1) return;
    if (services.cachedOnly || mergeSource.useCached) {
      setMergeSource(null);
      await editParagraph('merge', entries.map(({ entry }) => entry));
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    paragraphOperation.current = controller;
    setMergeSource(null);
    setParagraphNotice('');
    setParagraphTask({ merging: true, page: entries[0].entry.page });
    try {
      const selectedModel = await getModel();
      signal.throwIfAborted();
      const parts = entries.map(({ block }, index) => protectParallelBlock(block, index));
      const result = await (services.request || postReader)('/translate', {
        ...selectedModel, paper, parallelParagraph: true, parallelParts: parts.map(({ source }) => source),
      }, 300000, signal);
      signal.throwIfAborted();
      if (!result?.ok || !Array.isArray(result.parts) || result.parts.length !== 2
        || result.parts.some((part) => typeof part !== 'string' || !part.trim())) {
        throw new Error(result?.error || '无法确认两段译文的分界，已保留原译文。');
      }
      const model = result.modelName || result.model || '';
      const changes = entries.map(({ entry }, index) => ({ ...entry, model, text: parts[index].restore(result.parts[index]) }));
      await queueParagraphWrite(async () => {
        signal.throwIfAborted();
        applyEdits(await services.edit(paper, 'merge', changes));
      });
      if (mounted.current) setParagraphNotice('已合并翻译，译文保留在原段落位置。');
    } catch (error) {
      if (mounted.current) setParagraphNotice(signal.aborted ? '已取消合并翻译，原译文已保留。' : error.message);
    } finally {
      paragraphOperation.current = null;
      if (mounted.current) setParagraphTask(null);
    }
  }

  async function translateBlock(block, selectedModel, signal) {
    const parts = block.parts || [{ text: block.text }];
    let model = '';
    let text = '';
    for (const part of parts) {
      signal.throwIfAborted();
      if (part.math || !/\p{L}{2}/u.test(part.text)) {
        text += part.text;
        continue;
      }
      const translated = await (services.request || postReader)('/translate', {
        ...selectedModel, text: part.text.trim(),
      }, 300000, signal);
      if (!translated?.ok || typeof translated.text !== 'string' || !translated.text.trim()) {
        throw new Error(translated?.error || '翻译未返回正文。');
      }
      model = translated.modelName || translated.model || model;
      text += (part.text.match(/^\s+/)?.[0] || '') + translated.text.trim() + (part.text.match(/\s+$/)?.[0] || '');
    }
    return { text: text.trim(), model };
  }

  async function translate(scope, only, startPage = page, { auto = false } = {}) {
    const channel = only ? paragraphOperation : operation;
    const setProgress = only ? setParagraphTask : setTask;
    const setNotice = only ? setParagraphNotice : setProblem;
    if (channel.current || !edits) return;
    const controller = new AbortController();
    const { signal } = controller;
    channel.current = controller;
    setNotice('');
    if (!only) setFailure(null);
    setProgress({ page: startPage, index: only?.index, done: 0 });
    let total = 0;
    let location = { page: startPage, index: only?.index };
    try {
      const selectedModel = { ...await getModel(), paper, parallelParagraph: Boolean(only) };
      signal.throwIfAborted();
      const range = scope === 'paper' ? { firstPage: 1, lastPage: pageCount }
        : scope === 'chapter' ? await getChapter() : { firstPage: startPage, lastPage: startPage };
      signal.throwIfAborted();
      if (!range) throw new Error('此 PDF 没有可用章节，可选择翻译本页或全文。');
      for (let number = range.firstPage; number <= range.lastPage; number++) {
        signal.throwIfAborted();
        location = { page: number };
        const data = await load(number);
        const start = range.start?.page === number ? blockForAnchor(data.blocks, range.start)?.index : undefined;
        const end = range.end?.page === number ? blockForAnchor(data.blocks, range.end)?.index : undefined;
        const blocks = only ? [only] : data.blocks.slice(start ?? 0, end ?? data.blocks.length).filter((block) => !block.kind);
        for (const block of blocks) {
          signal.throwIfAborted();
          const key = paragraphKey(paragraphEntry(number, block));
          const unavailable = () => editState.current.hidden.has(key) || editState.current.merged.has(key);
          if (unavailable()) continue;
          if (!only && savedTranslation(data, block)) continue;
          location = { page: number, index: block.index };
          setProgress({ ...location, done: total, last: range.lastPage });
          const translated = await translateBlock(block, selectedModel, signal);
          signal.throwIfAborted();
          await queueParagraphWrite(async () => {
            signal.throwIfAborted();
            if (unavailable() || (!only && savedTranslation(data, block))) return;
            const record = await services.save(paper, number, {
              index: translationIndex(block), source: translationSource(block), ...translated,
            });
            data.translations.set(record.index, record);
            data.bySource.set(record.source, record);
            total++;
            if (mounted.current) setResults((previous) => previous[number]?.data === data
              ? { ...previous, [number]: { data } } : previous);
          });
        }
      }
      if (mounted.current && (total || !auto)) {
        setNotice(total ? '已保存 ' + total + ' 段译文。' : '所选范围没有待翻译的段落。');
      }
    } catch (error) {
      if (mounted.current) {
        if (only) setNotice(signal.aborted ? '已取消段落翻译。' : error.message);
        else if (signal.aborted) setProblem('已暂停，可以继续翻译剩余段落。');
        else {
          setFailure({ ...location, text: error.message });
          setProblem('第 ' + location.page + ' 页未完成。已保留成功的译文。');
        }
      }
    } finally {
      channel.current = null;
      if (mounted.current) setProgress(null);
    }
  }

  useEffect(() => {
    if (!autoTranslatePaper) {
      autoStarted.current = false;
      return;
    }
    if (autoStarted.current || !pageCount || !edits || operation.current) return;
    autoStarted.current = true;
    void translate('paper', null, page, { auto: true });
  }, [autoTranslatePaper, pageCount, edits]);

  // Keep memoized sheets independent of reader scroll and hover renders.
  // Dispatch through the latest committed callbacks so edits never use stale data.
  const sheetHandlers = useRef(null);
  useLayoutEffect(() => {
    sheetHandlers.current = { getAssets, onOriginal, translate, onHover, onExplainMedia,
      recapture, onMerge: mergeParagraphs, onParagraphMenu: openParagraphMenu };
  });
  const actionsForSheet = useMemo(() => {
    const forward = (name) => (...args) => sheetHandlers.current[name]?.(...args);
    return {
      getAssets: forward('getAssets'), onOriginal: forward('onOriginal'), translate: forward('translate'),
      onHover: forward('onHover'), onMerge: forward('onMerge'), onParagraphMenu: forward('onParagraphMenu'),
      onExplainMedia: onExplainMedia ? forward('onExplainMedia') : undefined,
      recapture: onRecaptureMedia ? forward('recapture') : undefined,
    };
  }, [Boolean(onExplainMedia), Boolean(onRecaptureMedia)]);

  if (mode === 'pdf') return null;
  const loading = !results[page] || !edits;
  const dismissParagraphMenu = (entry) => setParagraphMenu((previous) => previous === entry ? null : previous);
  return <section ref={surfaceRef} className={'elr-pdf-translations' + (mode === 'compare' ? ' is-parallel' : '')} aria-label="PDF 对照译文"
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || !mergeSource || event.target.closest('.elr-translation-model-menu')) return;
      event.preventDefault();
      event.stopPropagation();
      setMergeSource(null);
    }}>
    <div ref={actions} className="elr-parallel-actions" role="group" aria-label={mode === 'compare' ? '译文工具' : '翻译范围'}>
      {task ? <button type="button" className="elr-btn" aria-label="暂停翻译" title="暂停翻译" onClick={() => operation.current?.abort()}>
        <span className="elr-parallel-label">暂停翻译</span><span className="elr-parallel-short" aria-hidden="true">暂停</span>
      </button> : !services.cachedOnly && Object.entries(scopes).map(([scope, label]) => <button type="button" className={'elr-btn' + (scope === 'page' ? ' primary' : '')}
        key={scope} aria-label={label} title={label} disabled={loading || editBusy || Boolean(mergeSource) || (scope === 'page' && !hasParagraphs)} onClick={() => translate(scope)}>
        <span className="elr-parallel-label">{label}</span><span className="elr-parallel-short" aria-hidden="true">{label.slice(2)}</span>
      </button>)}
      {mode === 'compare' && [-1, 1].map((delta) => {
        const label = delta < 0 ? '缩小译文字号' : '放大译文字号';
        return <button key={delta} type="button" className="elr-btn elr-parallel-font-btn" title={label} aria-label={label}
          disabled={delta < 0 ? translationFont <= translationFontMin : translationFont >= translationFontMax}
          onClick={() => changeTranslationFont(delta)}>{delta < 0 ? 'A−' : 'A+'}</button>;
      })}
      {mode === 'compare' && Boolean(edits?.hidden.length) && <button type="button" className="elr-btn elr-parallel-font-btn"
        aria-label="恢复已删除的段落" title="恢复已删除的段落" aria-expanded={showHidden} onClick={() => setShowHidden((previous) => !previous)}>恢复</button>}
    </div>
    {(task || paragraphTask || paragraphNotice || problem || mergeSource || editsError) && <div className="elr-parallel-status" role="status">
      {editsError ? '无法读取段落编辑记录。' : mergeSource ? '已选第 ' + mergeSource.entry.page + ' 页的段落，请选择相邻页的续段。'
        : task?.merging ? '正在合并翻译两段原文…'
          : task ? '正在翻译第 ' + task.page + ' 页' + (task.last > task.page ? ' / ' + task.last : '') + ' · 已完成 ' + task.done + ' 段' : paragraphTask ? (paragraphTask.merging ? '正在合并翻译两段原文…' : '正在翻译所选段落…') : problem}
      {paragraphNotice && <span>{paragraphNotice}</span>}
      {task && paragraphTask && <span>{paragraphTask.merging ? ' · 正在合并译文' : ' · 正在翻译所选段落'}</span>}
      {mergeSource && <button type="button" className="elr-btn" onClick={() => setMergeSource(null)}>取消选择</button>}
      {editsError && <button type="button" className="elr-btn" onClick={() => setEditRetry((value) => value + 1)}>重试</button>}
      {!task && !mergeSource && undoEntry && problem === '已删除此段。' &&
        <button type="button" className="elr-btn" disabled={editBusy} onClick={() => editParagraph('restore', undoEntry)}>撤销删除</button>}
      {failure && failure.page !== page && <button type="button" className="elr-btn" onClick={() => onPage(failure.page)}>查看</button>}
    </div>}
    {mode === 'compare' && showHidden && Boolean(edits?.hidden.length) &&
      <section className="elr-parallel-hidden" aria-label="已删除的段落">
        {edits.hidden.map((entry) => <div key={paragraphKey(entry)}>
          <span>第 {entry.page} 页</span><p>{entry.source.replace(/^math\/v1:/, '')}</p>
          <button type="button" className="elr-btn" disabled={editBusy} onClick={() => editParagraph('restore', entry)}>恢复此段</button>
        </div>)}
      </section>}
    <div className="elr-parallel-scroll" data-center-target={centerTranslation || undefined}
      style={mode === 'compare' ? {
        '--elr-compare-translation-font': translationFont + 'px',
        '--elr-translation-sheet-width': sheetWidth ? sheetWidth + 'px' : undefined,
      } : undefined}
      ref={scroll} onScroll={scrollChanged} onWheel={takeTranslationControl}
      onPointerDown={takeTranslationControl} onKeyDown={takeTranslationControl} onPointerLeave={() => onHover(null)} tabIndex={0} aria-label="译文段落">
      {Array.from({ length: pageCount }, (_, i) => {
        const number = i + 1;
        const result = results[number];
        return <section className="elr-parallel-sheet" key={number} data-pdf-sheet={number} aria-label={'第 ' + number + ' 页'}
          style={result ? undefined : { minHeight: sheetHeights.current.get(number) || 'max(280px, 68cqh)' }}>
          <h3 className="elr-parallel-sheet-label">第 {number} 页</h3>
          {result && edits ? <TranslationSheet page={number} result={result} mode={mode} {...actionsForSheet}
            sheetHeights={sheetHeights} selectedIndex={selectedParagraph?.page === number ? selectedParagraph.index : undefined}
            task={paragraphTask?.page === number ? paragraphTask : task?.page === number ? task : null}
            failure={failure?.page === number ? failure : null} hover={hover?.page === number ? hover : null}
            hidden={hidden} merged={merged} editBusy={editBusy} mergeSource={mergeSource}
            crops={crops} mediaCache={mediaCache} manualImages={manualImages} cachedOnly={services.cachedOnly} keepUnmatched={services.keepUnmatched} />
            : !editsError && Math.abs(page - number) <= 1 && <EmptySkeleton variant="sheet" rows={3} label="正在提取段落…" />}
          {mode === 'compare' && [sheetGrip(-1, number), sheetGrip(1, number)]}
        </section>;
      })}
    </div>
    {mode === 'compare' && paragraphMenu && <ParallelParagraphMenu entry={paragraphMenu} dismiss={dismissParagraphMenu}
      actionsDisabled={editBusy} paragraphBusy={Boolean(paragraphTask)} bulkActive={Boolean(task)}
      renderModelMenu={renderModelMenu} cachedOnly={services.cachedOnly} allowCachedMerge={Boolean(services.mergeCached)}
      onTranslate={() => translate('page', paragraphMenu.block, paragraphMenu.entry.page)}
      onHide={() => editParagraph('hide', paragraphMenu.entry)}
      onMerge={(useCached = false) => {
        setProblem('');
        setFailure(null);
        setMergeSource({ entry: paragraphMenu.entry, block: paragraphMenu.block, useCached });
      }}
      onUnmerge={() => editParagraph('unmerge', paragraphMenu.entry)} />}
  </section>;
});

function ParallelParagraphMenu({ entry, dismiss, actionsDisabled, paragraphBusy, bulkActive, onTranslate, onHide, onMerge, onUnmerge, renderModelMenu, cachedOnly, allowCachedMerge }) {
  const menu = useRef(null);
  const actions = useRef(null);
  const configure = useRef(null);
  const models = useRef(null);
  const [configuring, setConfiguring] = useState(false);
  const modelPanelId = React.useId();
  useLayoutEffect(() => {
    const node = menu.current;
    node.showPopover({ source: entry.trigger });
    return () => { if (node.matches(':popover-open')) node.hidePopover(); };
  }, [entry]);
  useLayoutEffect(() => {
    const node = menu.current;
    const unwatch = watchFloatingSurface(node, entry.trigger, { point: entry, dismiss: () => {
      if (node.matches(':popover-open')) node.hidePopover();
    } });
    const focus = actions.current?.querySelector('button:not(:disabled)');
    focus?.focus({ preventScroll: true });
    return unwatch;
  }, [entry]);
  useLayoutEffect(() => {
    const node = menu.current;
    const sub = models.current;
    const parent = actions.current;
    if (!configuring || !sub || !parent || !node) {
      if (node) delete node.dataset.direction;
      return;
    }
    const parentRect = parent.getBoundingClientRect();
    const subW = sub.offsetWidth;
    const subH = sub.offsetHeight;
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const margin = 8;
    const gap = 6;
    let left;
    if (vw - parentRect.right - gap - margin >= subW) {
      left = parentRect.right + gap;
    } else if (parentRect.left - gap - margin >= subW) {
      left = parentRect.left - gap - subW;
    } else {
      left = Math.max(margin, vw - margin - subW);
    }
    const top = Math.max(margin, Math.min(parentRect.top, vh - margin - subH));
    if (left < parentRect.right && left + subW > parentRect.left) node.dataset.direction = 'page';
    else delete node.dataset.direction;
    sub.style.left = left + 'px';
    sub.style.top = top + 'px';
    sub.querySelector('button')?.focus({ preventScroll: true });
  }, [entry, configuring]);
  function close(action) {
    menu.current.hidePopover();
    entry.trigger.focus({ preventScroll: true });
    dismiss(entry);
    action?.();
  }
  function backToActions() {
    setConfiguring(false);
    requestAnimationFrame(() => configure.current?.focus({ preventScroll: true }));
  }
  return <div ref={menu} popover="auto" className="elr-parallel-paragraph-popover"
    onToggle={(event) => { if (!event.currentTarget.matches(':popover-open')) dismiss(entry); }}
    onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (configuring) backToActions();
        else close();
        return;
      }
      if (!actions.current.contains(event.target)) return;
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const buttons = [...actions.current.querySelectorAll('button:not(:disabled)')];
      const current = buttons.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (current + buttons.length + (event.key === 'ArrowDown' ? 1 : -1)) % buttons.length;
      buttons[next].focus({ preventScroll: true });
    }}>
    <div ref={actions} role="menu" aria-label="译文段落操作" className="elr-parallel-paragraph-menu">
    {!cachedOnly && !entry.merged && (!bulkActive || entry.translated) && <button type="button" role="menuitem" disabled={actionsDisabled || paragraphBusy} onClick={() => close(onTranslate)}>
      {entry.translated ? '重译此段' : '翻译此段'}
    </button>}
    <button type="button" role="menuitem" disabled={actionsDisabled || paragraphBusy || (cachedOnly && !entry.translated)} onClick={() => close(entry.merged ? onUnmerge : onMerge)}>
      {entry.merged ? '取消合并翻译' : cachedOnly ? '与另一段合并已有译文' : '与另一段合并翻译'}
    </button>
    {allowCachedMerge && !entry.merged && entry.translated && <button type="button" role="menuitem" disabled={actionsDisabled || paragraphBusy}
      onClick={() => close(() => onMerge(true))}>与另一段合并已有译文</button>}
    {renderModelMenu && <button ref={configure} type="button" role="menuitem" className="elr-parallel-configure-model"
      aria-haspopup="dialog" aria-expanded={configuring} aria-controls={configuring ? modelPanelId : undefined}
      onClick={() => configuring ? backToActions() : setConfiguring(true)}>配置翻译模型 <span aria-hidden="true">›</span></button>}
    <button type="button" role="menuitem" disabled={actionsDisabled} onClick={() => close(onHide)}>删除此段</button>
    </div>
    {configuring && <section ref={models} id={modelPanelId} role="dialog" aria-label="对照翻译模型"
      className="elr-parallel-paragraph-model">
      <div className="elr-parallel-model-heading">
        <button type="button" onClick={backToActions}>‹ 返回</button>
        <strong>对照翻译模型</strong>
      </div>
      {renderModelMenu()}
    </section>}
  </div>;
}

const TranslationSheet = React.memo(function TranslationSheet({ page, result, mode, getAssets, sheetHeights, selectedIndex, task, failure,
  onOriginal, translate, hover, onHover, hidden, merged, editBusy, mergeSource, onMerge, onParagraphMenu,
  onExplainMedia, recapture, crops, mediaCache, manualImages, cachedOnly, keepUnmatched }) {
  const label = useRef(null);
  const [media, setMedia] = useState(null);
  const view = result.data;
  const visible = view?.blocks.filter((block) => block.kind || !hidden.has(paragraphKey(paragraphEntry(page, block))));
  const unmatched = useMemo(() => {
    if (!keepUnmatched || !view) return [];
    const matched = new Set(view.blocks.filter((block) => !block.kind).map((block) => savedTranslation(view, block)));
    return [...view.translations.values()].filter((record) => !matched.has(record));
  }, [keepUnmatched, view]);
  useLayoutEffect(() => {
    const sheet = label.current?.closest('[data-pdf-sheet]');
    if (!sheet) return;
    const measure = () => sheetHeights.current.set(page, sheet.offsetHeight);
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(sheet);
    return () => resize.disconnect();
  }, [page, result]);
  useEffect(() => {
    const blocks = view?.blocks.filter((block) => block.kind).map((block) => {
      const bounds = crops[mediaCropKey(page, block)];
      return bounds ? { ...block, bounds } : block;
    });
    if (!blocks?.length) return;
    const request = new AbortController();
    const { signal } = request;
    const cropSignature = JSON.stringify(blocks.map(({ bounds }) => bounds));
    const cached = mediaCache.current.get(page);
    if (cached?.view === view && cached.cropSignature === cropSignature) {
      setMedia(cached);
      return;
    }
    const timer = setTimeout(() => {
      getAssets(page, blocks, signal).then((images) => {
        if (signal.aborted) return;
        const asset = { view, cropSignature, images };
        mediaCache.current.delete(page);
        mediaCache.current.set(page, asset);
        if (mediaCache.current.size > 8) mediaCache.current.delete(mediaCache.current.keys().next().value);
        setMedia(asset);
      }).catch(() => {
        if (!signal.aborted) setMedia({ view, error: true });
      });
    }, 110);
    return () => { clearTimeout(timer); request.abort(); };
  }, [page, view, crops, getAssets, mediaCache, manualImages]);
  return <>
    <span ref={label} hidden />
    {result.error ? <EmptyState size="card" icon="alert" title="此页暂时无法解析"
        primaryAction={{ label: '查看原文', onClick: () => onOriginal({ page }) }} />
      : !view?.blocks.length ? <EmptyState size="card" icon="pageImage" title="本页没有可提取文字"
        primaryAction={{ label: '查看原文', onClick: () => onOriginal({ page }) }} />
      : !visible.length ? <p className="elr-paragraph-placeholder">此页的译文段落已删除。</p>
      : visible.map((block) => {
            const anchor = { page, x: block.x, y: block.y, right: block.right, bottom: block.bottom, index: block.index, block };
            const hovered = hover?.page === page && hover.block.index === block.index;
            const track = () => {
              if (mode === 'compare') onHover((previous) => previous?.page === page && previous.block === block ? previous : { page, block });
            };
            if (block.kind) {
              const asset = media?.view === view ? media : null;
              const image = manualImages.current.get(mediaCropKey(page, block)) || asset?.images?.get(block.index);
              const label = block.kind === 'formula' ? '原文公式' : block.kind === 'table' ? '原文表格' : '原文插图';
              return <figure className={'elr-paragraph elr-parallel-media is-' + block.kind} key={block.index}
                data-pdf-paragraph={block.index} data-kind={block.kind} data-layout-source={block.layout} data-hovered={hovered || undefined}
                onPointerMove={track} onPointerEnter={track} onPointerLeave={() => onHover(null)}>
                {image ? <img src={image.url} alt={(block.layout !== 'model' && block.label) || label} width={image.width} height={image.height}
                  style={{ width: image.naturalWidth + 'px' }} draggable={false} />
                  : asset?.error ? <p>{block.label || label} <button type="button" className="elr-btn" onClick={() => onOriginal(anchor)}>查看原文</button></p>
                    : <div className="elr-media-placeholder" aria-label={label} style={{ aspectRatio: (block.right - block.x) / (block.y - block.bottom) }} />}
                {mode === 'compare' && <div className="elr-parallel-media-actions">
                  {onExplainMedia && <button type="button" className="elr-btn"
                    onClick={(event) => {
                      const bounds = crops[mediaCropKey(page, block)];
                      onExplainMedia(page, bounds ? { ...block, bounds, formulaText: '' } : block, event.currentTarget.getBoundingClientRect());
                    }}>
                    {block.kind === 'formula' ? '解释公式' : block.kind === 'table' ? '解释表格' : '解释插图'}
                  </button>}
                  {recapture && <button type="button" className="elr-btn" onClick={() => recapture(page, block)}>重新截取</button>}
                </div>}
              </figure>;
            }
            const entry = paragraphEntry(page, block);
            const key = paragraphKey(entry);
            const joined = merged.get(key);
            const saved = joined || savedTranslation(view, block);
            const busy = task?.page === page && task.index === block.index;
            const error = failure?.page === page && failure.index === block.index ? failure.text : '';
            const compare = mode === 'compare';
            const selected = compare && selectedIndex === block.index;
            const paragraph = { entry, block, merged: Boolean(joined), translated: Boolean(saved) };
            const mergeCandidate = Boolean(mergeSource) && !joined && (!(cachedOnly || mergeSource.useCached) || Boolean(saved)) && Math.abs(mergeSource.entry.page - page) === 1;
            const activate = () => {
              if (mergeSource) {
                if (mergeCandidate) onMerge(paragraph);
              } else onOriginal(anchor);
            };
            const locate = (event) => {
              if (event.target.closest('button, a')) return;
              const selection = window.getSelection();
              if (selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
              activate();
            };
            return <article className={'elr-paragraph' + (block.heading ? ' is-heading' : block.listItem ? ' is-list-item' : '')} key={block.index}
              data-pdf-paragraph={block.index} data-focused={selected || undefined} data-hovered={hovered || undefined}
              data-merge-candidate={mergeCandidate || undefined}
              data-merge-source={mergeSource && paragraphKey(mergeSource.entry) === key ? true : undefined}
              tabIndex={compare ? 0 : undefined} aria-keyshortcuts={compare ? 'Enter Space Shift+F10' : undefined}
              onContextMenu={compare ? (event) => onParagraphMenu(event, paragraph) : undefined}
              onClick={compare ? locate : undefined} onKeyDown={compare ? (event) => {
                if (event.currentTarget !== event.target) return;
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                  onParagraphMenu(event, paragraph, true);
                  return;
                }
                if (!['Enter', ' '].includes(event.key)) return;
                event.preventDefault();
                activate();
              } : undefined}
              onPointerMove={track} onPointerEnter={track} onPointerLeave={() => onHover(null)}>
              {mode === 'reflow' && <div className="elr-parallel-original" lang="en">{block.text}</div>}
              <div className="elr-paragraph-meta">
                {!compare && (joined || saved?.model) && <small title={saved?.model}>{joined ? '已合并' : saved.model}</small>}
                {!compare && <button type="button" className="elr-btn" onClick={() => onOriginal(anchor)}>定位原文</button>}
                {!compare && !joined && <button type="button" className="elr-btn" disabled={Boolean(task || editBusy || mergeSource)} onClick={() => translate('page', block, page)}>
                  {saved ? '重译此段' : '翻译此段'}
                </button>}
                {compare && keepUnmatched && joined && <small title="已合并译文">已合并</small>}
                {compare && saved && <small className="elr-parallel-model-label"
                  title={saved.model || '模型未记录'}>{saved.model || '模型未记录'}</small>}
                {compare && !mergeSource && <button type="button" className="elr-btn elr-parallel-paragraph-actions"
                  aria-haspopup="menu" aria-label="段落操作" title="段落操作"
                  onClick={(event) => onParagraphMenu(event, paragraph, true)}>⋯</button>}
              </div>
              {saved ? <div className="elr-paragraph-translation" lang="zh-CN">{saved.text}</div>
                : (busy || mode !== 'compare') && <p className="elr-paragraph-placeholder">{busy ? '翻译中…' : '待翻译'}</p>}
              {!saved && mode === 'compare' && <p className="elr-paragraph-excerpt" lang="en">{block.text}</p>}
              <div className="elr-paragraph-error-slot">{error && <p className="elr-paragraph-error" role="alert">{error}</p>}</div>
            </article>;
      })}
    {unmatched.length > 0 && <details className="preview-unmatched-translations">
      <summary>旧译文未能定位到原文（{unmatched.length}）</summary>
      <ul>{unmatched.map((record) => <li key={record.index}><p lang="zh-CN">{record.text}</p>
        {record.model && <small>{record.model}</small>}</li>)}</ul>
    </details>}
  </>;
});
