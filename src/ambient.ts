/**
 * Ambient tint.
 *
 * The window background glows with the dominant colour of whatever artwork is
 * on screen — the playing album, or the album being inspected. Covers are
 * sampled on a tiny canvas, so the cost per cover is a single 32×32 draw, and
 * the result is cached for the session.
 */

import { api } from './api';

interface AmbientPair {
  primary: string;
  accent: string;
}

const cache = new Map<string, AmbientPair | null>();
let generation = 0;
let pendingCover: string | null = null;
let activeColor: string | null = null;
let activeAccent: string | null = null;
let changeListener: ((color: string | null) => void) | null = null;

export function currentAmbientColor(): string | null {
  return activeColor;
}

export function currentAmbientAccent(): string | null {
  return activeAccent;
}

export function onAmbientChange(cb: (color: string | null) => void): void {
  changeListener = cb;
}

/**
 * Point the ambience at `cover` (a cached cover path), or turn it off with
 * `null`. Unknown covers are sampled asynchronously; the tint fades in as soon
 * as the sample is ready, and stale samples are dropped.
 */
export function setAmbient(cover: string | null): void {
  const root = document.documentElement;

  if (!cover) {
    ++generation;
    pendingCover = null;
    root.classList.remove('ambient-on');
    if (activeColor !== null || activeAccent !== null) {
      activeColor = null;
      activeAccent = null;
      changeListener?.(null);
    }
    return;
  }

  const known = cache.get(cover);
  if (known !== undefined) {
    ++generation;
    pendingCover = null;
    paint(known);
    return;
  }

  if (cover === pendingCover) return;

  pendingCover = cover;
  const mine = ++generation;
  void extract(cover).then((pair) => {
    cache.set(cover, pair);
    if (mine === generation) {
      pendingCover = null;
      paint(pair);
    }
  });
}

function paint(pair: AmbientPair | null): void {
  const root = document.documentElement;
  const color = pair?.primary ?? null;
  const accent = pair?.accent ?? null;
  if (!color) {
    root.classList.remove('ambient-on');
  } else {
    root.style.setProperty('--ambient-color', color);
    root.classList.add('ambient-on');
  }
  if (color !== activeColor || accent !== activeAccent) {
    activeColor = color;
    activeAccent = accent;
    changeListener?.(color);
  }
}

async function extract(cover: string): Promise<AmbientPair | null> {
  const image = new Image();
  image.crossOrigin = 'anonymous';
  const loaded = new Promise<HTMLImageElement | null>((resolve) => {
    image.addEventListener('load', () => resolve(image), { once: true });
    image.addEventListener('error', () => resolve(null), { once: true });
  });
  image.src = api.fileUrl(cover);
  const ready = await loaded;
  if (!ready) return null;

  const size = 40;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;

  // Match the square center crop displayed in the UI so 16:9 YouTube letterbox
  // bars or thin outer borders never pollute the extracted artwork colour.
  const natW = ready.naturalWidth || size;
  const natH = ready.naturalHeight || size;
  const minSide = Math.min(natW, natH);
  const inset = minSide * 0.06;
  const side = Math.max(1, minSide - inset * 2);
  const sx = (natW - side) * 0.5;
  const sy = (natH - side) * 0.5;
  context.drawImage(ready, sx, sy, side, side, 0, 0, size, size);

  let pixels: Uint8ClampedArray;
  try {
    pixels = context.getImageData(0, 0, size, size).data;
  } catch {
    return null;
  }

  return pickDominantPair(pixels);
}

const HUE_BINS = 24;

function pickDominantPair(pixels: Uint8ClampedArray): AmbientPair | null {
  const binWeight = new Float64Array(HUE_BINS);
  const binR = new Float64Array(HUE_BINS);
  const binG = new Float64Array(HUE_BINS);
  const binB = new Float64Array(HUE_BINS);
  let totalPixels = 0;
  let totalColorWeight = 0;
  let neutralWeight = 0;
  let neutralR = 0;
  let neutralG = 0;
  let neutralB = 0;

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 200) continue;
    totalPixels += 1;
    const r = pixels[i];
    const g = pixels[i + 1];
    const b = pixels[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);

    if (l > 0.06 && l < 0.94) {
      const midWeight = 0.45 + 0.55 * (1 - Math.abs(l - 0.5));
      neutralWeight += midWeight;
      neutralR += r * midWeight;
      neutralG += g * midWeight;
      neutralB += b * midWeight;
    }

    if (s < 0.11 || l < 0.05 || l > 0.95) continue;
    // Perceptual chroma-weighted vote so vivid accents stand out cleanly while
    // keeping dark or pastel covers true to their hue instead of fading to mud.
    const chroma = Math.pow(s, 1.35) * (0.45 + 0.55 * Math.max(0, 1 - Math.abs(l - 0.5) * 1.3));
    if (chroma <= 0.015) continue;

    const bin = Math.floor(((h % 360) + 360) % 360 / (360 / HUE_BINS)) % HUE_BINS;
    binWeight[bin] += chroma;
    binR[bin] += r * chroma;
    binG[bin] += g * chroma;
    binB[bin] += b * chroma;
    totalColorWeight += chroma;
  }

  if (totalPixels === 0) return null;

  // Smooth neighbouring hue buckets so colours straddling a boundary reinforce cleanly.
  const smooth = new Float64Array(HUE_BINS);
  let bestBin = 0;
  for (let i = 0; i < HUE_BINS; i++) {
    const prev = (i - 1 + HUE_BINS) % HUE_BINS;
    const next = (i + 1) % HUE_BINS;
    smooth[i] = binWeight[i] + 0.45 * (binWeight[prev] + binWeight[next]);
    if (smooth[i] > smooth[bestBin]) bestBin = i;
  }

  // Monochrome / B&W artwork: keep a clean subtle neutral tint instead of
  // over-saturating JPEG noise into murky brown/orange.
  const avgColorShare = totalColorWeight / totalPixels;
  if (smooth[bestBin] <= 0.35 || avgColorShare < 0.018) {
    const nw = Math.max(1, neutralWeight);
    const [nh, ns, nl] = rgbToHsl(neutralR / nw, neutralG / nw, neutralB / nw);
    const subtleSat = Math.min(0.14, ns * 0.9);
    const primary = hslToHex(nh, subtleSat, Math.min(0.58, Math.max(0.42, nl || 0.5)));
    const accent = hslToHex((nh + 24) % 360, Math.min(0.18, subtleSat + 0.04), 0.56);
    return { primary, accent };
  }

  const peakColor = averageCluster(bestBin, binWeight, binR, binG, binB);
  const [ph, ps, pl] = rgbToHsl(peakColor[0], peakColor[1], peakColor[2]);
  const primarySat = Math.min(0.88, ps < 0.24 ? ps * 1.15 + 0.08 : Math.max(0.32, ps));
  const primary = hslToHex(ph, primarySat, Math.min(0.62, Math.max(0.42, pl)));

  // Pick a distinct secondary peak (>= 45 deg away) when the cover is multi-toned.
  let secondBin = -1;
  for (let i = 0; i < HUE_BINS; i++) {
    const dist = Math.min(Math.abs(i - bestBin), HUE_BINS - Math.abs(i - bestBin));
    if (dist < 3) continue;
    if (smooth[i] >= smooth[bestBin] * 0.16 && (secondBin < 0 || smooth[i] > smooth[secondBin])) {
      secondBin = i;
    }
  }

  let accent: string;
  if (secondBin >= 0) {
    const secColor = averageCluster(secondBin, binWeight, binR, binG, binB);
    const [ah, as, al] = rgbToHsl(secColor[0], secColor[1], secColor[2]);
    accent = hslToHex(
      ah,
      Math.min(0.88, Math.max(0.32, as)),
      Math.min(0.66, Math.max(0.44, al)),
    );
  } else {
    accent = hslToHex(
      (ph + 28) % 360,
      Math.min(0.9, Math.max(0.34, ps * 0.95)),
      Math.min(0.66, pl + 0.08),
    );
  }

  return { primary, accent };
}

function averageCluster(
  center: number,
  w: Float64Array,
  r: Float64Array,
  g: Float64Array,
  b: Float64Array,
): [number, number, number] {
  const prev = (center - 1 + HUE_BINS) % HUE_BINS;
  const next = (center + 1) % HUE_BINS;
  let tw = w[center];
  let tr = r[center];
  let tg = g[center];
  let tb = b[center];
  for (const nb of [prev, next]) {
    tw += w[nb] * 0.55;
    tr += r[nb] * 0.55;
    tg += g[nb] * 0.55;
    tb += b[nb] * 0.55;
  }
  if (tw <= 0) return [128, 128, 128];
  return [tr / tw, tg / tw, tb / tw];
}

function rgbToHsl(red: number, green: number, blue: number): [number, number, number] {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;

  if (delta === 0) return [0, 0, lightness];

  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue: number;
  if (max === r) hue = ((g - b) / delta + (g < b ? 6 : 0)) * 60;
  else if (max === g) hue = ((b - r) / delta + 2) * 60;
  else hue = ((r - g) / delta + 4) * 60;

  return [hue, saturation, lightness];
}

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const sector = ((hue % 360) + 360) % 360 / 60;
  const second = chroma * (1 - Math.abs((sector % 2) - 1));
  const offset = lightness - chroma / 2;

  const [r, g, b] =
    sector < 1
      ? [chroma, second, 0]
      : sector < 2
        ? [second, chroma, 0]
        : sector < 3
          ? [0, chroma, second]
          : sector < 4
            ? [0, second, chroma]
            : sector < 5
              ? [second, 0, chroma]
              : [chroma, 0, second];

  const channel = (value: number) =>
    Math.round((value + offset) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${channel(r)}${channel(g)}${channel(b)}`;
}
