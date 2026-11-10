// Photo quality from the pixels alone, so no one has to look: focus, motion blur, JPEG blockiness, exposure and native
// size, each against a threshold calibrated on real auction photos (scripts/calibrate-quality.js writes
// config/quality.json), plus a 0-100 score for choosing between a lot's photos. The metrics are pure functions on a
// greyscale array; only assessPhoto touches Chrome (to decode) and the disk (to keep its result beside the photo).
import fs from 'node:fs';
import { readConfig } from '../config.js';
import { readJson, writeJson } from '../store.js';
import { loadImage, toGray } from './pixels.js';

export const QUALITY_VERSION = 1;   // bump when a metric changes, so every kept result is measured again
export const ANALYSIS_SIDE = 640;   // metrics are taken at this longest side, so one threshold fits every photo size

export const qualityConfig = () => readConfig('quality.json');

// Variance of the Laplacian: high when there is crisp fine detail, low when the photo is out of focus.
export function laplacianVariance(gray, w, h) {
  let n = 0, sum = 0, sq = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      const v = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
      sum += v; sq += v * v; n++;
    }
  }
  return n ? sq / n - (sum / n) ** 2 : 0;
}

// Sobel gradients. tenengrad: the mean gradient energy (how strong the edges are). anisotropy: the gradient energy along
// the strongest direction over the weakest (structure tensor eigenvalues), since motion blur smears detail one way only.
export function gradients(gray, w, h) {
  let n = 0, xx = 0, yy = 0, xy = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
      const tl = gray[i - w - 1], t = gray[i - w], tr = gray[i - w + 1], l = gray[i - 1], r = gray[i + 1];
      const bl = gray[i + w - 1], b = gray[i + w], br = gray[i + w + 1];
      const gx = tr + 2 * r + br - tl - 2 * l - bl, gy = bl + 2 * b + br - tl - 2 * t - tr;
      xx += gx * gx; yy += gy * gy; xy += gx * gy; n++;
    }
  }
  const half = (xx + yy) / 2, root = Math.sqrt(((xx - yy) / 2) ** 2 + xy * xy);
  const strong = half + root, weak = half - root;
  return { tenengrad: n ? (xx + yy) / n : 0, anisotropy: strong > 0 ? strong / Math.max(weak, strong / 1000) : 1 };
}

// JPEG blockiness: the mean step across block boundaries over the mean step inside blocks, 1 when no grid shows.
// period: the 8-pixel JPEG grid as it lands at the analysis size (5 for a 1024-pixel photo analysed at 640).
export function blockiness(gray, w, h, period = 8) {
  let edge = 0, ne = 0, inner = 0, ni = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0, i = y * w; x < w; x++, i++) {
      if (x < w - 1) {
        const d = Math.abs(gray[i + 1] - gray[i]);
        if ((x + 1) % period === 0) { edge += d; ne++; } else { inner += d; ni++; }
      }
      if (y < h - 1) {
        const d = Math.abs(gray[i + w] - gray[i]);
        if ((y + 1) % period === 0) { edge += d; ne++; } else { inner += d; ni++; }
      }
    }
  }
  return ne && ni ? (edge / ne + 0.5) / (inner / ni + 0.5) : 1;   // the 0.5 keeps a flat picture at 1
}

// The JPEG grid at the analysis size when it falls on whole pixels; 0 when it cannot be measured (e.g. 800 wide at 640).
export function gridPeriod(w, naturalW) {
  const p = (8 * w) / naturalW, whole = Math.round(p);
  return whole >= 4 && Math.abs(p - whole) < 0.02 ? whole : 0;
}

// Brightness (mean luma), contrast (its standard deviation) and the share of pixels clipped to black (< 5) or white (> 250).
export function exposure(gray) {
  let sum = 0, sq = 0, dark = 0, bright = 0;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    sum += v; sq += v * v;
    if (v < 5) dark++; else if (v > 250) bright++;
  }
  const n = gray.length || 1, mean = sum / n;
  return { brightness: mean, contrast: Math.sqrt(Math.max(0, sq / n - mean * mean)), darkClip: dark / n, brightClip: bright / n };
}

const round = (v, d) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

// Every metric of one greyscale picture at the analysis size. natural: the photo's own size (its effective detail).
export function measure({ gray, w, h, natural = { w, h } }) {
  const g = gradients(gray, w, h), e = exposure(gray), period = gridPeriod(w, natural.w);
  return {
    sharpness: round(laplacianVariance(gray, w, h), 1),
    tenengrad: round(g.tenengrad, 1),
    anisotropy: round(g.anisotropy, 3),
    blockiness: period ? round(blockiness(gray, w, h, period), 3) : null,
    brightness: round(e.brightness, 1),
    contrast: round(e.contrast, 1),
    darkClip: round(e.darkClip, 4),
    brightClip: round(e.brightClip, 4),
    width: natural.w,
  };
}

const int = (v) => String(Math.round(v));
const pct = (v) => `${Math.round(v * 100)}%`;

// One check per threshold in config/quality.json (a threshold set to null switches its check off). min: the metric must
// reach it; otherwise it must not exceed it. base: where the score measures the margin from (default 0; 1 for the ratios
// whose ideal is 1; 255 for brightness, measured down from white). weight: its share of the score.
const CHECKS = [
  { key: 'minWidth', metric: 'width', min: true, weight: 1.5, say: (v, t) => `Too small: ${v} px wide (needs ${t} px)` },
  { key: 'minSharpness', metric: 'sharpness', min: true, weight: 3, say: (v, t) => `Out of focus: sharpness ${int(v)} (needs ${int(t)})` },
  { key: 'minTenengrad', metric: 'tenengrad', min: true, weight: 1, say: (v, t) => `Soft edges: edge strength ${int(v)} (needs ${int(t)})` },
  { key: 'maxAnisotropy', metric: 'anisotropy', base: 1, weight: 1.5,
    say: (v, t) => `Motion blur: detail smeared in one direction, ratio ${v.toFixed(1)} (allowed up to ${t.toFixed(1)})` },
  { key: 'maxBlockiness', metric: 'blockiness', base: 1, weight: 1, say: (v, t) => `Blocky JPEG: blockiness ${v.toFixed(2)} (allowed up to ${t.toFixed(2)})` },
  { key: 'minBrightness', metric: 'brightness', min: true, weight: 1, say: (v, t) => `Too dark: brightness ${int(v)} (needs ${int(t)})` },
  { key: 'maxBrightness', metric: 'brightness', base: 255, weight: 0.5, say: (v, t) => `Too bright: brightness ${int(v)} (allowed up to ${int(t)})` },
  { key: 'maxDarkClip', metric: 'darkClip', weight: 0.5, say: (v, t) => `Crushed shadows: ${pct(v)} of the picture is black (allowed up to ${pct(t)})` },
  { key: 'maxBrightClip', metric: 'brightClip', weight: 0.5, say: (v, t) => `Blown highlights: ${pct(v)} of the picture is white (allowed up to ${pct(t)})` },
  { key: 'minContrast', metric: 'contrast', min: true, weight: 1, say: (v, t) => `Flat and washed out: contrast ${int(v)} (needs ${int(t)})` },
];

// How comfortably one metric clears its threshold, 0 to 1: exactly 0.5 at the threshold, rising smoothly beyond it.
function part(v, t, { min, base = 0 }) {
  const [num, den] = min ? [v - base, t - base] : [t - base, v - base];
  if (den <= 0) return 1;
  const r = Math.max(num / den, 0.01);
  return r / (1 + r);
}

// Metrics to { score, pass, metrics, reasons }. The score (a weighted geometric mean of the parts) ranks photos; pass is
// the gate: every check met.
export function judge(metrics, cfg = qualityConfig()) {
  const reasons = [];
  let weights = 0, logs = 0;
  for (const c of CHECKS) {
    const v = metrics[c.metric], t = cfg[c.key];
    if (typeof v !== 'number' || typeof t !== 'number') continue;
    if (c.min ? v < t : v > t) reasons.push(c.say(v, t));
    weights += c.weight;
    logs += c.weight * Math.log(part(v, t, c));
  }
  return { score: weights ? round(100 * Math.exp(logs / weights), 1) : 0, pass: !reasons.length, metrics, reasons };
}

// A greyscale picture at the analysis size (and the photo's natural size) to its assessment.
export const assessQuality = ({ natural, w, h, gray }, cfg = qualityConfig()) => judge(measure({ gray, w, h, natural }), cfg);

// Where a photo's measurements are kept: beside it, named for the metric version.
export const qualityFile = (file) => `${file.replace(/\.[^./\\]+$/, '')}.quality-v${QUALITY_VERSION}.json`;

// A photo file to its assessment. The metrics are kept beside the photo, keyed by its size and time, and judged again on
// each call, so a recalibrated config/quality.json applies at once without decoding anything.
// deps: { loadImage (the Chrome decoder), cfg (thresholds, default config/quality.json) }.
export async function assessPhoto(file, deps = {}) {
  const cfg = deps.cfg || qualityConfig();
  const { size, mtimeMs } = fs.statSync(file);
  let kept = readJson(qualityFile(file));
  if (!kept || kept.size !== size || kept.mtimeMs !== mtimeMs) {
    const img = await (deps.loadImage || loadImage)(file, { maxSide: ANALYSIS_SIDE });
    const metrics = measure({ gray: toGray(img.rgba, img.w, img.h), w: img.w, h: img.h, natural: img.natural });
    kept = { size, mtimeMs, natural: img.natural, analysed: { w: img.w, h: img.h }, metrics };
    try { writeJson(qualityFile(file), kept); } catch { /* a read-only folder only costs a decode next time */ }
  }
  return judge(kept.metrics, cfg);
}
