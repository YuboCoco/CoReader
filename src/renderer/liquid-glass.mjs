import { createGlassLens, supportsGlassLens } from './glass-lens.mjs';

const surfaces = {
  '.elr-reader-capsule': .12,
  '.elr-parallel-actions': .10,
  '.elr-reading-round, .elr-find, .elr-zoom-menu, .elr-reader-options, .elr-settings-panel, .elr-pdf-outline': 0,
  '.elr-selection-tools, .elr-popup, .elr-note-bubble, .elr-formula-card': 0,
  '.elr-sec[data-elr-docked-card], .elr-sec[data-elr-floating-card], .elr-card-menu, .elr-menu, .elr-agent-model-menu': 0,
  '.elr-pdf-translations.is-parallel, .elr-parallel-status, .elr-workspace-tab, .desktop-update': 0,
  '.pl-dialog, .settings.model-center, .settings.connection-detail, .settings.pdf-password, .report-dialog': 0,
};
const modalDialogSelector = '.pl-dialog, .settings.model-center, .settings.connection-detail, .settings.pdf-password, .report-dialog';
const cardSelector = '.elr-sec:is([data-elr-docked-card], [data-elr-floating-card])';
const cardWithoutEdgeLens = '.is-collapsed, .is-held-card, .dragging, .is-merge-target, .is-compare-hidden, '
  + '.is-resizing-edge, [data-elr-folding], [data-elr-fold-preview], [data-elr-split-target]';
const fixedInkSelector = modalDialogSelector + ', .elr-pdf-outline, ' + cardSelector + ', .elr-pdf-translations.is-parallel';
const surfaceSelector = Object.keys(surfaces).join(', ');

function createCardEdgeLens(card) {
  const edges = ['top', 'left', 'right'].map((side) => {
    const element = document.createElement('span');
    element.className = 'elr-card-edge-lens is-' + side;
    element.setAttribute('aria-hidden', 'true');
    return { element, lens: createGlassLens(element, .12, { rimSize: 14, edge: side }) };
  });
  card.append(...edges.map(({ element }) => element));
  const canShow = () => card.isConnected && !card.matches(cardWithoutEdgeLens)
    && !card.querySelector('.elr-clock-card.is-chrome-hidden');
  const hasFilter = ({ element }) => element.style.getPropertyValue('--elr-liquid-lens') !== '';
  let preparing = false;
  let disposed = false;
  let size;
  let requestedSize;
  const markReady = (ready) => card.toggleAttribute('data-elr-card-edge-ready', ready);

  function prepare() {
    if (disposed || preparing || !requestedSize || !canShow()) return;
    if (size === requestedSize && edges.every(hasFilter)) {
      markReady(true);
      return;
    }
    const preparingSize = requestedSize;
    preparing = true;
    for (const edge of edges) if (!hasFilter(edge)) edge.lens.clear();
    void Promise.all(edges.map(({ lens }) => lens.update(true))).finally(() => {
      preparing = false;
      if (disposed || !card.isConnected) return;
      const ready = canShow() && requestedSize === preparingSize && edges.every(hasFilter);
      size = ready ? preparingSize : undefined;
      markReady(ready);
      if (requestedSize !== preparingSize) prepare();
    });
  }

  return {
    update(rect) {
      const orientation = card.hasAttribute('data-elr-docked-card') && card.closest('.elr-body.dock-bottom');
      requestedSize = rect.width && rect.height && canShow()
        ? [Math.round(rect.width), Math.round(rect.height), Boolean(orientation)].join('/') : undefined;
      if (!requestedSize) markReady(false);
      prepare();
    },
    clear() {
      disposed = true;
      markReady(false);
      for (const { element, lens } of edges) {
        lens.clear();
        element.remove();
      }
    },
  };
}
const uninitializedReaderSurface = ':is(:is(.elr-view:not(.elr-library-view), .elr-floating-host) :is(' +
  surfaceSelector + '), :is(' + modalDialogSelector + ')[open]):not([data-elr-liquid], [data-elr-motion-copy] *)';
const materialProperties = ['density', 'brightness', 'saturation', 'protection'];
const sceneSelector = '.elr-view, .elr-reading-space, .elr-pdf-container, .elr-pdf-wrap, .pl-home, .pdfViewer .page';
const inkKey = 'coreader:liquid-glass-ink';
const paperSelector = '.pdfViewer .page[data-page-number]';
const originalPdfSelector = '.elr-reading-space:is([data-reading-mode="pdf"], [data-reading-mode="compare"]) .elr-pdf-container, .elr-parallel-scroll';
const originalPdfChromeSelector = '.elr-reading-space[data-reading-mode="pdf"] :is(.elr-reader-capsule, .elr-reading-round, .elr-find)';
const glassSampleGrid = Array.from({ length: 15 }, (_, index) => index);
// In the fixed PDF controls, use a staggered grid across the same backdrop.
const pdfChromeSampleGrid = [1, 3, 5, 7, 9, 11, 13];
const pdfScrollIdleMs = 180;
const pdfSampleFrameMs = 4;
const black = [0, 0, 0];
const white = [255, 255, 255];
const softBlack = [60, 60, 67];
const softWhite = [235, 235, 245];
const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const mix = (a, b, amount) => a + (b - a) * amount;
const luminance = ([red, green, blue]) => (.299 * red + .587 * green + .114 * blue) / 255;
const relativeGray = ([red, green, blue]) => .213 * red + .715 * green + .072 * blue;
let primeInstalledSurface;
let primeDropSurface;

export function primeGlassSurface(node) {
  primeInstalledSurface?.(node);
}

export function glassTintPreference(value) {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, 0, 1.5) : 1;
}

function readGlassMaterial(source) {
  const { elrLiquid, elrLiquidInk } = source.dataset;
  if (!elrLiquid || !elrLiquidInk) return null;
  return {
    liquid: elrLiquid,
    ink: elrLiquidInk,
    strongLabels: source.hasAttribute('data-elr-liquid-strong-labels'),
    textured: source.hasAttribute('data-elr-liquid-textured'),
    tokens: materialProperties.map((name) => source.style.getPropertyValue('--elr-liquid-' + name)),
  };
}

function applyGlassMaterial(target, material) {
  target.dataset.elrLiquid = material.liquid;
  target.dataset.elrLiquidInk = material.ink;
  target.toggleAttribute('data-elr-liquid-strong-labels', material.strongLabels);
  if (target.matches(cardSelector)) {
    target.toggleAttribute('data-elr-liquid-textured', material.textured);
  }
  materialProperties.forEach((name, index) => target.style.setProperty('--elr-liquid-' + name, material.tokens[index]));
}

export function transferGlassMaterial(source, target) {
  if (!target || source === target) return;
  if (target.matches(cardSelector) && primeDropSurface?.(target)) return;
  const material = readGlassMaterial(source);
  if (material) applyGlassMaterial(target, material);
}

const relativeLuminance = (color) => color.reduce((sum, value, i) => {
  const channel = value / 255;
  const linear = channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
  return sum + linear * [.2126, .7152, .0722][i];
}, 0);

function inkContrast(background, ink, opacity) {
  const blended = background.map((value, i) => mix(value, ink[i], opacity));
  const tones = [relativeLuminance(background), relativeLuminance(blended)].sort((a, b) => a - b);
  return (tones[1] + .05) / (tones[0] + .05);
}

export function describeGlassScene(samples) {
  const ranked = samples.map((rgb) => ({ rgb, light: luminance(rgb) })).sort((a, b) => a.light - b.light);
  const kept = ranked.length > 4 ? ranked.slice(2, -2) : ranked;
  const light = kept.reduce((sum, pixel) => sum + pixel.light, 0) / kept.length;
  const chroma = kept.reduce((sum, { rgb }) => sum + (Math.max(...rgb) - Math.min(...rgb)) / 255, 0) / kept.length;
  return { light, chroma, texture: kept.at(-1).light - kept[0].light, samples: kept.map(({ rgb }) => rgb) };
}

export function glassMaterial(scene, scheme, previousInk, preference, readable, allowAdaptiveInk = true) {
  const dark = scheme === 'dark';
  const threshold = previousInk === 'light' ? .55 : previousInk === 'dark' ? .45 : .50;
  const darkInk = dark || (allowAdaptiveInk && readable && scene.light < threshold);
  const ink = darkInk ? 'light' : 'dark';
  const tint = dark ? [20, 20, 24] : darkInk ? [16, 18, 22] : white;
  const [thin, dense, saturation, bright] = dark ? [.16, .38, 1.60, .8]
    : darkInk ? [.10, .30, 1.70, .85] : [.06, .22, 1.80, 1.06];
  const strength = readable ? clamp(.55 * (darkInk ? scene.light : 1 - scene.light) + .7 * scene.texture + .3 * scene.chroma) : 1;
  const keptSaturation = Math.max(.45, 1 - .75 * scene.chroma);
  const colorSaturation = mix(1, saturation * keptSaturation, Math.min(preference, 1));
  let density = darkInk ? strength : Math.round(strength * 4) / 4;
  let brightness = bright;
  let protection = 0;
  const passes = (color, opacity) => scene.samples.every((sample) => {
    const light = relativeGray(sample);
    const alpha = clamp((mix(thin, dense, density) + protection) * preference);
    const filter = mix(1, brightness, Math.min(preference, 1));
    const backdrop = sample.map((value, i) => mix(clamp(mix(light, value, colorSaturation) * filter, 0, 255), tint[i], alpha));
    return inkContrast(backdrop, color, opacity) >= 4.5;
  });
  const primary = darkInk ? white : black;
  const primaryOpacity = darkInk ? .94 : .86;
  const secondary = darkInk ? softWhite : softBlack;
  const secondaryOpacity = darkInk ? .64 : .70;
  if (preference >= .5 && !passes(primary, primaryOpacity)) {
    density = 1;
    // Keep the PDF visible. Strengthen the tint when the darkest or brightest part
    // of a mixed background would make the primary ink fail at the normal density.
    if (darkInk) {
      while (brightness > .60 && !passes(primary, primaryOpacity)) brightness = Math.max(.60, brightness - .025);
    }
    while (protection < .65 && !passes(primary, primaryOpacity)) protection += .04;
  }
  return {
    ink, density, protection,
    strongLabels: preference >= .5 && !passes(secondary, secondaryOpacity),
    brightness: mix(1, brightness, Math.min(preference, 1)),
    saturation: colorSaturation,
  };
}

function backgroundSampler() {
  let bitmaps = new WeakMap();
  let dirtyPages = new WeakSet();
  const thumbnail = document.createElement('canvas');
  const context = thumbnail.getContext('2d', { willReadFrequently: true });
  const colors = new Map();

  function rgbaColor(value) {
    if (!value) return null;
    if (colors.has(value)) return colors.get(value);
    thumbnail.width = 1;
    thumbnail.height = 1;
    context.fillStyle = 'transparent';
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const rgba = [...context.getImageData(0, 0, 1, 1).data];
    if (colors.size >= 96) colors.clear();
    colors.set(value, rgba);
    return rgba;
  }

  function cssColor(value) {
    const rgba = rgbaColor(value);
    return rgba?.[3] > 250 ? rgba.slice(0, 3) : null;
  }

  function pdfPixel(page, x, y) {
    const wrapper = page.querySelector('.canvasWrapper');
    if (!wrapper) return null;
    if (dirtyPages.delete(page)) {
      wrapper.querySelectorAll('canvas').forEach((canvas) => bitmaps.delete(canvas));
    }
    const darkPage = Boolean(wrapper.closest('[data-elr-page-dark]'));
    const paper = cssColor(getComputedStyle(wrapper, '::before').backgroundColor) || (darkPage ? [27, 32, 40] : white);
    for (const canvas of wrapper.querySelectorAll('canvas:not(.elr-hl-overlay):not(.elr-find-overlay)')) {
      const rect = canvas.getBoundingClientRect();
      if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom || !canvas.width || !canvas.height) continue;
      try {
        let preview = bitmaps.get(canvas);
        if (!preview) {
          const scale = Math.min(1, 150 / Math.max(canvas.width, canvas.height));
          thumbnail.width = Math.max(1, Math.round(canvas.width * scale));
          thumbnail.height = Math.max(1, Math.round(canvas.height * scale));
          context.drawImage(canvas, 0, 0, thumbnail.width, thumbnail.height);
          preview = context.getImageData(0, 0, thumbnail.width, thumbnail.height);
          bitmaps.set(canvas, preview);
        }
        const px = Math.floor((x - rect.left) * preview.width / rect.width);
        const py = Math.floor((y - rect.top) * preview.height / rect.height);
        const index = (py * preview.width + px) * 4;
        const alpha = preview.data[index + 3] / 255;
        return darkPage
          ? paper.map((channel, i) => Math.max(channel, mix(0, 255 - preview.data[index + i], alpha) * .9))
          : paper.map((channel, i) => Math.min(channel, mix(255, preview.data[index + i], alpha)));
      } catch {
        // PDF.js normally owns a readable canvas. A protected canvas uses the theme fallback.
        thumbnail.width = 1;
        return null;
      }
    }
    return null;
  }

  function point(surface, x, y, fallback) {
    const stack = document.elementsFromPoint(x, y);
    for (const node of stack) {
      if (surface.contains(node) || node.closest('[data-elr-motion-copy], #elr-card-drag-shield, #elr-floating-lift-layer, .elr-drag-ghost')) continue;
      const page = node.closest(paperSelector);
      if (page && page.closest('.elr-pdf-container')) {
        const pixel = pdfPixel(page, x, y);
        if (pixel) return { pixel, readable: true };
      }
      if (node.matches('video, img, canvas') || (node.matches('[data-elr-liquid]') && !node.contains(surface))) break;
      const style = getComputedStyle(node);
      if (style.backgroundImage !== 'none') break;
      const pixel = cssColor(style.backgroundColor);
      if (pixel) return { pixel, readable: false };
    }
    return { pixel: fallback, readable: false };
  }

  function* scene(surface, rect, scheme) {
    const tone = surface.closest('[class*="elr-tone-"]') || document.documentElement;
    const fallback = cssColor(getComputedStyle(tone).getPropertyValue('--dsw-alias-bg-base').trim())
      || (scheme === 'dark' ? [48, 49, 53] : [236, 239, 242]);
    // Top-layer dialogs intercept hit-testing. Read the visible PDF underneath
    // them directly, including the tint of the modal backdrop.
    const modal = surface.matches('dialog:modal');
    const scrim = modal ? rgbaColor(getComputedStyle(surface, '::backdrop').backgroundColor) : null;
    const pages = modal ? [...document.querySelectorAll(paperSelector)].flatMap((page) => {
      const scroll = page.closest('.elr-pdf-container');
      return scroll && getComputedStyle(scroll).visibility === 'visible'
        ? [{ page, box: scroll.getBoundingClientRect(), rect: page.getBoundingClientRect() }] : [];
    }) : [];
    const within = (box, x, y) => x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    const points = [];
    const grid = surface.matches(originalPdfChromeSelector) ? pdfChromeSampleGrid : glassSampleGrid;
    for (const index of grid) {
      const x = clamp(rect.left + ((index % 5) + .5) * rect.width / 5, 0, Math.max(0, innerWidth - 1));
      const y = clamp(rect.top + (Math.floor(index / 5) + .5) * rect.height / 3, 0, Math.max(0, innerHeight - 1));
      const underDialog = pages.find(({ rect, box }) => within(rect, x, y) && within(box, x, y));
      const pdf = underDialog && pdfPixel(underDialog.page, x, y);
      if (pdf) {
        const pixel = scrim ? pdf.map((color, i) => mix(color, scrim[i], scrim[3] / 255)) : pdf;
        points.push({ pixel, readable: true });
      } else {
        points.push(point(surface, x, y, fallback));
      }
      yield;
    }
    return { ...describeGlassScene(points.map(({ pixel }) => pixel)), readable: points.some(({ readable }) => readable) };
  }

  function refresh(page) {
    if (page) dirtyPages.add(page);
    else {
      bitmaps = new WeakMap();
      dirtyPages = new WeakSet();
    }
  }
  return { scene, refresh };
}

export function installLiquidGlass(readSettings, subscribe) {
  const root = document.documentElement;
  const noGlass = matchMedia('(prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)');
  const lensSupported = supportsGlassLens();
  const sampler = backgroundSampler();
  const active = new Map();
  let remembered = {};
  try { remembered = JSON.parse(localStorage.getItem(inkKey)) || {}; } catch {}
  let timer;
  let scrollTimer;
  let viewportResizeTimer;
  let scrollWindowStart = 0;
  let scrollingPdf;
  let pdfScrollUntil = 0;
  let cardDropUntil = 0;
  let frame;
  let sampling;
  let sampleAgain = false;
  let dirtyInk = false;
  let enabled = false;
  let prefs;
  let tone;
  const movedCardMaterials = new Map();

  function initializeReaderMaterials(surfaces = document.querySelectorAll(uninitializedReaderSurface)) {
    // Seed the same material used by sampling. Read the theme before writing
    // any tokens, and leave hit-testing and canvas reads to the frame budget.
    const initial = [...surfaces].map((surface) => ({
      surface, dark: getComputedStyle(surface).colorScheme === 'dark',
    }));
    for (const { surface, dark } of initial) {
      surface.setAttribute('data-elr-liquid-initial', '');
      surface.dataset.elrLiquid = dark ? 'dark' : 'light';
      surface.dataset.elrLiquidInk = dark ? 'light' : 'dark';
      if (!noGlass.matches) {
        const scheme = dark ? 'dark' : 'light';
        const neutral = { light: dark ? 0 : 1, texture: 0, chroma: 0, samples: [] };
        const material = glassMaterial(neutral, scheme, undefined, prefs[scheme], false, false);
        for (const name of materialProperties) {
          surface.style.setProperty('--elr-liquid-' + name, material[name].toFixed(4));
        }
      }
    }
  }

  primeInstalledSurface = (node) => {
    if (!enabled || !node?.matches(modalDialogSelector) || !node.open || noGlass.matches) return;
    initializeReaderMaterials([node]);
    schedule();
  };

  function pdfScrollRemaining() {
    return scrollingPdf?.isConnected && scrollingPdf.matches(originalPdfSelector)
      ? pdfScrollUntil - performance.now() : 0;
  }

  function gestureActive() {
    return document.getElementById('elr-card-drag-shield')
      || document.getElementById('elr-floating-lift-layer')
      || document.querySelector('[data-elr-fold-preview]')
      || document.querySelector('[data-elr-pdf-selecting]')
      || document.body.hasAttribute('data-elr-card-holding')
      || document.body.hasAttribute('data-elr-pane-resizing')
      || document.body.hasAttribute('data-elr-compare-motion')
      || document.body.classList.contains('elr-card-dragging')
      || document.body.classList.contains('elr-gesturing');
  }

  const samplingDelay = () => Math.max(pdfScrollRemaining(), cardDropUntil - performance.now());

  function updateSoon() {
    clearTimeout(timer);
    clearTimeout(scrollTimer);
    timer = scrollTimer = null;
    const remaining = samplingDelay();
    if (remaining > 0) {
      scrollTimer = setTimeout(updateSoon, remaining);
      return;
    }
    scrollWindowStart = 0;
    if (sampling) sampleAgain = true;
    if (enabled && !frame) frame = requestAnimationFrame(() => update());
  }
  function schedule() {
    if (!enabled || timer || gestureActive()) return;
    if (sampling) sampleAgain = true;
    if (frame) return;
    timer = setTimeout(updateSoon, 80);
  }

  function postponePdfSampling(pdf) {
    scrollingPdf = pdf;
    pdfScrollUntil = performance.now() + pdfScrollIdleMs;
    cancelAnimationFrame(frame);
    frame = sampling = null;
    sampleAgain = false;
    if (!scrollTimer) scrollTimer = setTimeout(updateSoon, pdfScrollIdleMs);
  }

  function scheduleScroll(event) {
    if (!enabled || gestureActive()) return;
    if (event.target instanceof Element && event.target.matches(originalPdfSelector)) {
      postponePdfSampling(event.target);
      return;
    }
    const now = Date.now();
    if (!scrollWindowStart) scrollWindowStart = now;
    clearTimeout(scrollTimer);
    if (now - scrollWindowStart >= 360) {
      updateSoon();
      return;
    }
    scrollTimer = setTimeout(updateSoon, 150);
  }
  const resize = new ResizeObserver(schedule);

  function clearMaterial(surface) {
    surface.removeAttribute('data-elr-liquid-initial');
    surface.removeAttribute('data-elr-liquid');
    surface.removeAttribute('data-elr-liquid-ink');
    surface.removeAttribute('data-elr-liquid-strong-labels');
    surface.removeAttribute('data-elr-liquid-textured');
    surface.style.removeProperty('--elr-liquid-lens');
    for (const name of materialProperties) surface.style.removeProperty('--elr-liquid-' + name);
  }

  function restoreFrostedSurfaces() {
    clearTimeout(timer);
    clearTimeout(scrollTimer);
    cancelAnimationFrame(frame);
    timer = scrollTimer = frame = sampling = null;
    scrollWindowStart = 0;
    scrollingPdf = null;
    pdfScrollUntil = 0;
    sampleAgain = false;
    for (const { lens, edgeLens } of active.values()) {
      lens?.clear();
      edgeLens?.clear();
    }
    active.clear();
    resize.disconnect();
    // Exit animation copies can still carry the liquid styles of their source.
    for (const surface of document.querySelectorAll('[data-elr-liquid]')) clearMaterial(surface);
    sampler.refresh();
  }

  function register(surface) {
    const [name, split] = Object.entries(surfaces).find(([selector]) => surface.matches(selector));
    const key = name.split(', ').find((selector) => surface.matches(selector));
    const state = { key, lens: split && lensSupported ? createGlassLens(surface, split) : null,
      edgeLens: lensSupported && surface.matches('.elr-sec[data-elr-docked-card], .elr-pdf-outline')
        ? createCardEdgeLens(surface) : null };
    active.set(surface, state);
    resize.observe(surface);
    return state;
  }

  // Resolve only the destination before the size/FLIP animation starts.
  // The rest of the workspace stays on the deferred sampling schedule.
  primeDropSurface = (surface) => {
    if (!enabled || noGlass.matches || !surface.isConnected) return;
    const rect = surface.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const state = active.get(surface) ?? register(surface);
    const scheme = getComputedStyle(surface).colorScheme === 'dark' ? 'dark' : 'light';
    const samples = sampler.scene(surface, rect, scheme);
    let step;
    do { step = samples.next(); } while (!step.done);
    applyMeasurements([{ surface, state, scheme, scene: step.value, rect }]);
    return true;
  };

  function update(sync = false) {
    frame = null;
    if (!enabled || viewportResizeTimer || gestureActive()) {
      sampling = null;
      sampleAgain = false;
      return;
    }
    if (samplingDelay() > 0) { updateSoon(); return; }

    // Keep all reads ahead of the material writes, but only do a small amount
    // of hit-testing and PDF pixel sampling per frame in the original reader.
    const batched = !sync && (sampling || document.querySelector(originalPdfSelector));
    const pass = sampling || measureSurfaces();
    const deadline = performance.now() + pdfSampleFrameMs;
    let step;
    do { step = pass.next(); }
    while (!step.done && (!batched || performance.now() < deadline));
    if (!step.done) {
      sampling = pass;
      frame = requestAnimationFrame(() => update());
      return;
    }
    sampling = null;
    applyMeasurements(step.value);
    if (sampleAgain) {
      sampleAgain = false;
      updateSoon();
    }
  }

  function* measureSurfaces() {
    for (const [surface, state] of active) {
      if (!surface.isConnected || !surface.matches(surfaceSelector) || surface.closest('[data-elr-motion-copy]')) {
        state.lens?.clear();
        state.edgeLens?.clear();
        clearMaterial(surface);
        resize.unobserve(surface);
        active.delete(surface);
      }
    }
    const measured = [];
    for (const surface of document.querySelectorAll(surfaceSelector)) {
      if (!surface.isConnected || !surface.matches(surfaceSelector) || surface.closest('[data-elr-motion-copy]')) continue;
      const state = active.get(surface) || register(surface);
      // Sample the settled card, keeping its material stable during a fold.
      if (surface.matches('[data-elr-folding][data-elr-liquid], [data-elr-fold-preview]')) continue;
      if (surface.matches(cardSelector)) {
        const settling = surface.getAnimations().find((animation) => animation.id === 'elr-card-settle');
        if (settling) {
          settling.finished.then(schedule, schedule);
          continue;
        }
      }
      const rect = surface.getBoundingClientRect();
      if (surface.classList.contains('is-closed')) {
        if (surface.classList.contains('elr-pdf-outline') && !surface.hasAttribute('data-elr-liquid')) {
          const scheme = getComputedStyle(surface).colorScheme === 'dark' ? 'dark' : 'light';
          const ink = scheme === 'dark' ? 'light' : 'dark';
          surface.dataset.elrLiquid = scheme;
          surface.dataset.elrLiquidInk = ink;
          surface.style.setProperty('--elr-liquid-density', '0.7500');
          surface.style.setProperty('--elr-liquid-brightness', scheme === 'dark' ? '0.8000' : '1.0600');
          surface.style.setProperty('--elr-liquid-saturation', '1.4500');
          surface.style.setProperty('--elr-liquid-protection', '0.0000');
        }
        if (getComputedStyle(surface).visibility === 'hidden' || rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) {
          state.lens?.clear();
        }
        continue;
      }
      if (!rect.width || !rect.height || rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) {
        state.lens?.clear();
        continue;
      }
      if (surface.classList.contains('elr-pdf-outline') && surface.hasAttribute('data-elr-liquid') && getComputedStyle(surface).translate !== 'none') {
        continue;
      }
      const scheme = getComputedStyle(surface).colorScheme === 'dark' ? 'dark' : 'light';
      const scene = noGlass.matches ? null : yield* sampler.scene(surface, rect, scheme);
      const preferenceKey = scheme + ':' + state.key;
      measured.push({ surface, state, scheme, scene, rect, preferenceKey, previousInk: remembered[preferenceKey] });
    }
    return measured;
  }

  function applyMeasurements(measurements) {
    const measured = measurements.filter(({ surface }) => surface.isConnected && surface.matches(surfaceSelector));
    // The tools use one ink whenever the responsive layout puts them on the same row.
    const rows = new Map();
    for (const item of measured) {
      if (!item.scene || !item.surface.closest('.elr-reading-tools') || !item.surface.matches('.elr-reading-round, .elr-find')) continue;
      const key = item.scheme + ':' + Math.round(item.rect.top / 8);
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(item);
    }
    for (const items of rows.values()) {
      if (items.length < 2) continue;
      const scene = describeGlassScene(items.flatMap(({ scene }) => scene.samples));
      scene.readable = items.some(({ scene }) => scene.readable);
      for (const item of items) {
        item.scene = scene;
        item.rowInk = items[0].previousInk;
      }
    }

    for (const { surface, state, scheme, scene, rect, rowInk, previousInk, preferenceKey } of measured) {
      const fixedInk = surface.matches(fixedInkSelector);
      if (surface.dataset.elrLiquid !== scheme) surface.dataset.elrLiquid = scheme;
      const material = scene ? glassMaterial(scene, scheme, fixedInk ? undefined : (rowInk || previousInk), prefs[scheme], scene.readable, !fixedInk) : null;
      const ink = fixedInk ? (scheme === 'dark' ? 'light' : 'dark') : (material?.ink ?? (scheme === 'dark' ? 'light' : 'dark'));
      if (surface.dataset.elrLiquidInk !== ink) surface.dataset.elrLiquidInk = ink;
      if (!fixedInk && scene?.readable && remembered[preferenceKey] !== ink) {
        remembered[preferenceKey] = ink;
        dirtyInk = true;
      }
      surface.toggleAttribute('data-elr-liquid-strong-labels', Boolean(material?.strongLabels));
      if (surface.matches(cardSelector)) {
        surface.toggleAttribute('data-elr-liquid-textured', Boolean(scene?.readable && scene.texture >= .08));
      }
      if (material) {
        for (const name of materialProperties) {
          const property = '--elr-liquid-' + name;
          const value = material[name].toFixed(4);
          if (surface.style.getPropertyValue(property) !== value) surface.style.setProperty(property, value);
        }
      }
      state.lens?.update(Boolean(material));
      if (material && !noGlass.matches) state.edgeLens?.update(rect);
      surface.removeAttribute('data-elr-liquid-initial');
    }
    if (dirtyInk) {
      dirtyInk = false;
      try { localStorage.setItem(inkKey, JSON.stringify(remembered)); } catch {}
    }
  }

  function settingsChanged() {
    const settings = readSettings();
    const nextEnabled = settings.glassEnabled !== false;
    const light = glassTintPreference(settings.glassTintLight);
    const dark = glassTintPreference(settings.glassTintDark);
    if (enabled === nextEnabled && prefs?.light === light && prefs?.dark === dark && tone === settings.uiTone) return;
    const wasEnabled = enabled;
    movedCardMaterials.clear();
    enabled = nextEnabled;
    prefs = { light, dark };
    tone = settings.uiTone;
    root.style.setProperty('--elr-liquid-preference-light', light);
    root.style.setProperty('--elr-liquid-preference-dark', dark);
    if (enabled) {
      initializeReaderMaterials();
      updateSoon();
    }
    else if (wasEnabled) restoreFrostedSurfaces();
  }

  const relevance = surfaceSelector + ', ' + sceneSelector + ', .canvasWrapper canvas';
  const cardHostSelector = '.elr-feature-workspace, .elr-feature-grid, .elr-dock-columns, .elr-dock-lane, .elr-dock-row, .elr-dock-slot, .elr-feature-column, .elr-floating-host';
  const cardKey = (node) => node.dataset.elrDockedCard ?? node.dataset.elrFloatingCard;
  const collectCards = (from, into) => {
    for (const node of from) {
      if (!(node instanceof Element)) continue;
      if (node.matches(cardSelector)) into.push(node);
      else into.push(...node.querySelectorAll(cardSelector));
    }
  };
  const postponeCardSampling = () => {
    cardDropUntil = performance.now() + 240;
    cancelAnimationFrame(frame);
    frame = sampling = null;
    sampleAgain = false;
    updateSoon();
  };
  const changes = new MutationObserver((records) => {
    if (!enabled) return;
    const removedCards = [];
    const addedCards = [];
    for (const record of records) {
      if (record.type !== 'childList' || !record.target.matches?.(cardHostSelector)) continue;
      collectCards(record.removedNodes, removedCards);
      collectCards(record.addedNodes, addedCards);
    }
    if (removedCards.length || addedCards.length) {
      const now = performance.now();
      for (const [key, previous] of movedCardMaterials) {
        if (previous.expires < now) movedCardMaterials.delete(key);
      }
      for (const card of removedCards) {
        const material = readGlassMaterial(card);
        if (material) movedCardMaterials.set(cardKey(card), { material, expires: now + 800 });
      }
      const uninitialized = [];
      for (const card of addedCards) {
        if (!card.isConnected) continue;
        const key = cardKey(card);
        const previous = movedCardMaterials.get(key);
        movedCardMaterials.delete(key);
        if (card.hasAttribute('data-elr-liquid')) continue;
        if (previous) applyGlassMaterial(card, previous.material);
        else uninitialized.push(card);
      }
      if (uninitialized.length) initializeReaderMaterials(uninitialized);
      postponeCardSampling();
    }
    if (document.getElementById('elr-card-drag-shield') || document.getElementById('elr-floating-lift-layer')
      || document.body.hasAttribute('data-elr-card-holding')
      || document.querySelector('[data-elr-pdf-selecting]')) return;
    if (cardDropUntil > performance.now()) { updateSoon(); return; }
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.attributeName === 'class' && record.target.matches('.elr-pdf-container')) {
          const withoutSelection = (value) => (value || '').split(/\s+/)
            .filter((name) => name && name !== 'has-selection-overlay').sort().join(' ');
          if (withoutSelection(record.oldValue) === withoutSelection(record.target.className)) continue;
        }
        if (record.target === root || record.target.matches(surfaceSelector)) {
          initializeReaderMaterials();
          updateSoon();
          break;
        }
        if (record.target.matches(relevance)) schedule();
      } else {
        const inPdfPage = record.target instanceof Element && record.target.closest(paperSelector);
        if (inPdfPage) {
          if (!record.target.closest('.textLayer, .annotationLayer')
            && [...record.addedNodes, ...record.removedNodes].some((node) => node.matches?.('.canvasWrapper, canvas'))) schedule();
          continue;
        }
        const changed = [...record.addedNodes, ...record.removedNodes].filter((node) => node instanceof Element);
        if (changed.some((node) => node.matches(surfaceSelector) || node.querySelector(surfaceSelector))) {
          initializeReaderMaterials();
          updateSoon();
          break;
        }
        if (changed.some((node) => node.matches(relevance) || node.querySelector(relevance))) schedule();
      }
    }
  });
  changes.observe(root, {
    subtree: true, childList: true, attributes: true, attributeOldValue: true,
    attributeFilter: ['class', 'open', 'hidden', 'data-desktop-scheme', 'data-elr-page-theme', 'data-reading-mode', 'data-capsule-position', 'data-elr-folding', 'data-elr-fold-preview'],
  });
  settingsChanged();
  subscribe(settingsChanged);
  document.addEventListener('wheel', (event) => {
    if (!enabled || !(event.target instanceof Element)) return;
    const pdf = event.target.closest(originalPdfSelector);
    if (pdf) postponePdfSampling(pdf);
  }, { capture: true, passive: true });
  document.addEventListener('scroll', scheduleScroll, { capture: true, passive: true });
  document.addEventListener('toggle', updateSoon, true);
  function onSurfaceTransition(event) {
    // Button feedback does not move any glass surface. Avoid resampling the
    // whole workspace each time the pointer crosses a toolbar button.
    if (event.target instanceof Element && event.target.closest('.elr-workspace-head > button.elr-card-control')) return;
    schedule();
  }
  document.addEventListener('transitionend', onSurfaceTransition, true);
  document.addEventListener('transitioncancel', onSurfaceTransition, true);
  document.addEventListener('pointermove', (event) => {
    if (gestureActive()) return;
    if (event.buttons && event.target.closest?.('[data-elr-liquid], .elr-split-handle')) schedule();
  }, { passive: true });
  document.addEventListener('reader-glass-sync', ({ detail }) => {
    if (!enabled) return;
    if (detail instanceof Element && detail.matches(surfaceSelector) && !detail.hasAttribute('data-elr-liquid')) {
      initializeReaderMaterials([detail]);
    }
    if (!gestureActive() && cardDropUntil <= performance.now()) schedule();
  });
  document.addEventListener('reader-gesture-end', schedule);
  document.addEventListener('reader-card-drop', () => {
    if (enabled) postponeCardSampling();
  });
  document.addEventListener('reader-glass-backdrop', ({ detail }) => {
    if (!enabled) return;
    sampler.refresh(detail);
    schedule();
  });
  window.addEventListener('resize', () => {
    if (!enabled) return;
    // Keep the current material while the viewport and PDF layers reflow.
    clearTimeout(viewportResizeTimer);
    viewportResizeTimer = setTimeout(() => {
      viewportResizeTimer = null;
      updateSoon();
    }, 150);
  }, { passive: true });
  noGlass.addEventListener('change', schedule);
}
