const light = ['blue', 'green', 'amber', 'pink'];
const duo = ['duo-blue', 'duo-orange', 'duo-green', 'duo-purple'];
const dark = ['slate', 'navy', 'ink', 'forest', 'plum', 'ember'];
const lightScenes = ['ivory', ...light, ...duo, 'prism'];
const sceneId = (id) => 'scene-' + id;

export const UI_TONES = {
  system: ['default'],
  lightSolid: [...light, ...duo],
  darkSolid: dark,
  lightPattern: lightScenes.map(sceneId),
  darkPattern: dark.map(sceneId),
  motion: ['prism-light', 'prism-dark'],
};

const toneIds = new Set(Object.values(UI_TONES).flat());
const darkPalettes = new Set([...dark, 'prism-dark']);
const scenePalettes = new Map([...lightScenes, ...dark].map((scene) => [sceneId(scene), scene]));
scenePalettes.set('scene-ivory', 'default');
scenePalettes.set('scene-prism', 'prism-light');

export const validUiTone = (tone) => toneIds.has(tone);
export const isSceneTone = (tone) => scenePalettes.has(tone);
export const uiTonePalette = (tone) => scenePalettes.get(tone) ?? (validUiTone(tone) ? tone : 'default');
export const isDarkUiTone = (tone) => darkPalettes.has(uiTonePalette(tone));

export function uiToneClass(tone) {
  const palette = uiTonePalette(tone);
  return palette === 'default' ? '' : ' elr-tone-' + palette;
}

export function uiToneName(tone, translate) {
  return translate('tone.' + (validUiTone(tone) ? tone : 'default'));
}
