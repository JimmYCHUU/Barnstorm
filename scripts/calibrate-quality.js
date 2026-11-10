// Calibrates config/quality.json on the real cached photos: node scripts/calibrate-quality.js [--dry-run]
// Measures every original in data/cache/photos (read only) and five copies of each spoiled in Chrome (blurred 2 and 4 px,
// a 15 px horizontal motion blur, re-saved as a JPEG at quality 0.05, darkened to 25%), prints a table and a summary,
// and writes thresholds that pass the originals and fail the strong degradations. --dry-run prints without writing.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir } from '../lib/store.js';
import { readConfig, writeConfig } from '../lib/config.js';
import { evaluateInPage, closeBrowser } from '../lib/render.js';
import { dataUrl, loadDataUrl, toGray } from '../lib/vision/pixels.js';
import { ANALYSIS_SIDE, measure, judge } from '../lib/vision/quality.js';

const DERIVED = /\.(gemini-|hall-|fill-|quality-|inspect-)|\.redacted/;
export const KINDS = ['original', 'blur2', 'blur4', 'motion', 'jpeg', 'dark'];
export const STRONG = ['blur4', 'motion', 'jpeg', 'dark'];

// Runs in the page: the spoiled copies, at the photo's own size, saved as JPEGs the way a real photo would arrive.
async function degradeInPage({ src }) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const w = img.naturalWidth, h = img.naturalHeight;
  const canvas = (cw = w, ch = h) => {
    const c = Object.assign(document.createElement('canvas'), { width: cw, height: ch });
    return [c, c.getContext('2d', { willReadFrequently: true })];
  };
  // A Gaussian blur with the edge pixels repeated outwards first, so the borders do not fade to black.
  const blur = (sigma) => {
    const p = Math.ceil(sigma * 3), [pad, pg] = canvas(w + 2 * p, h + 2 * p);
    pg.imageSmoothingEnabled = false;
    pg.drawImage(img, p, p);
    pg.drawImage(img, 0, 0, 1, h, 0, p, p, h); pg.drawImage(img, w - 1, 0, 1, h, w + p, p, p, h);
    pg.drawImage(pad, p, p, w, 1, p, 0, w, p); pg.drawImage(pad, p, h + p - 1, w, 1, p, h + p, w, p);
    pg.drawImage(pad, p, p, 1, 1, 0, 0, p, p); pg.drawImage(pad, w + p - 1, p, 1, 1, w + p, 0, p, p);
    pg.drawImage(pad, p, h + p - 1, 1, 1, 0, h + p, p, p); pg.drawImage(pad, w + p - 1, h + p - 1, 1, 1, w + p, h + p, p, p);
    const [c, g] = canvas();
    g.filter = `blur(${sigma}px)`;
    g.drawImage(pad, -p, -p);
    return c.toDataURL('image/jpeg', 0.92);
  };
  // The average of `length` copies shifted 1 px apart sideways (a camera moving while the shutter is open).
  const motion = (length) => {
    const [c, g] = canvas(), r = (length - 1) / 2;
    g.drawImage(img, 0, 0);
    const src = g.getImageData(0, 0, w, h).data, out = g.createImageData(w, h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        for (let ch = 0; ch < 3; ch++) {
          let s = 0;
          for (let k = -r; k <= r; k++) s += src[(y * w + Math.min(w - 1, Math.max(0, x + k))) * 4 + ch];
          out.data[(y * w + x) * 4 + ch] = s / length;
        }
        out.data[(y * w + x) * 4 + 3] = 255;
      }
    }
    g.putImageData(out, 0, 0);
    return c.toDataURL('image/jpeg', 0.92);
  };
  const plain = (filter, quality) => {
    const [c, g] = canvas();
    g.filter = filter;
    g.drawImage(img, 0, 0);
    return c.toDataURL('image/jpeg', quality);
  };
  return { blur2: blur(2), blur4: blur(4), motion: motion(15), jpeg: plain('none', 0.05), dark: plain('brightness(0.25)', 0.92) };
}

// Every original photo and its spoiled copies, measured exactly as assessPhoto measures (decoded at the analysis size).
export async function measureCorpus(dir, { log = () => {} } = {}) {
  const files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png)$/i.test(f) && !DERIVED.test(f)).sort();
  const rows = [];
  for (const f of files) {
    const src = dataUrl(path.join(dir, f));
    const variants = { original: src, ...(await evaluateInPage(degradeInPage, { src })) };
    const row = { photo: f, metrics: {} };
    for (const kind of KINDS) {
      const img = await loadDataUrl(variants[kind], { maxSide: ANALYSIS_SIDE });
      row.metrics[kind] = measure({ gray: toGray(img.rgba, img.w, img.h), w: img.w, h: img.h, natural: img.natural });
    }
    rows.push(row);
    log(f);
  }
  return rows;
}

const quantile = (list, p) => {
  const s = list.filter((v) => typeof v === 'number').sort((a, b) => a - b), i = (s.length - 1) * p, lo = Math.floor(i);
  return s.length ? s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo) : NaN;
};
const values = (rows, kind, metric) => rows.map((r) => r.metrics[kind][metric]);

// What each calibrated threshold must catch. optional: gates only when it separates the originals from the copies
// cleanly, so a weaker second measure never costs a good photo. The other keys are guards against extremes that no copy
// here imitates (tiny photos, overexposure, crushed blacks, fog): they keep their values, set by judgement.
export const TARGETS = [
  { key: 'minSharpness', metric: 'sharpness', min: true, catches: ['blur4'] },
  { key: 'minTenengrad', metric: 'tenengrad', min: true, catches: ['blur4'], optional: true },
  { key: 'maxAnisotropy', metric: 'anisotropy', catches: ['motion'] },
  { key: 'maxBlockiness', metric: 'blockiness', catches: ['jpeg'] },
  { key: 'minBrightness', metric: 'brightness', min: true, catches: ['dark'] },
];
export const GUARDS = { minWidth: 640, maxBrightness: 235, maxDarkClip: 0.25, maxBrightClip: 0.3, minContrast: 20 };

// Halfway (on a log scale) between the worst original and the best spoiled copy, so both keep a margin. Where those
// overlap, the same between the originals' 2nd and the copies' 98th percentile, then the 5th and 95th; where even those
// overlap, the originals win: the threshold sits at their 2nd percentile.
export function chooseThreshold(t, rows) {
  const orig = values(rows, 'original', t.metric), bad = t.catches.flatMap((k) => values(rows, k, t.metric));
  for (const p of t.optional ? [0] : [0, 0.02, 0.05]) {
    const good = quantile(orig, t.min ? p : 1 - p), worst = quantile(bad, t.min ? 1 - p : p);
    if (t.min ? good > worst : good < worst) return { value: Number(Math.sqrt(good * worst).toPrecision(3)), p, good, worst };
  }
  return { value: t.optional ? null : Number(quantile(orig, t.min ? 0.02 : 0.98).toPrecision(3)), overlap: true };
}

// In words, for the report and _calibration.
function basisOf(t, c) {
  const copies = t.catches.join('/');
  if (c.overlap) return c.value == null ? `off: the originals and ${copies} overlap` : `the originals' ${t.min ? '2nd' : '98th'} percentile (they overlap ${copies})`;
  const [o, b] = c.p ? [`originals' p${Math.round(100 * (t.min ? c.p : 1 - c.p))}`, `${copies} p${Math.round(100 * (t.min ? 1 - c.p : c.p))}`]
    : [`the ${t.min ? 'lowest' : 'highest'} original`, `the ${t.min ? 'highest' : 'lowest'} ${copies}`];
  return `midway between ${o} (${fmt(c.good)}) and ${b} (${fmt(c.worst)})`;
}

// Pass rate, reasons and score range (min / median / max) for each kind of copy under one config.
export function evaluate(rows, cfg) {
  return Object.fromEntries(KINDS.map((kind) => {
    const judged = rows.map((r) => judge(r.metrics[kind], cfg)), why = {};
    for (const j of judged) for (const r of j.reasons) why[r.split(':')[0]] = (why[r.split(':')[0]] || 0) + 1;
    const scores = judged.map((j) => j.score);
    return [kind, { pass: judged.filter((j) => j.pass).length / rows.length, why, score: [quantile(scores, 0), quantile(scores, 0.5), quantile(scores, 1)] }];
  }));
}

const ABOUT = 'Photo quality gate (lib/vision/quality.js), calibrated by node scripts/calibrate-quality.js on the cached auction photos; ' +
  '_calibration records on what and how the originals and spoiled copies landed. Every metric is taken with the photo scaled to 640 px on ' +
  'its longest side, so one threshold fits every photo size. A photo passes only when every check holds; a threshold set to null switches ' +
  'its check off. minWidth: the photo\'s own width in px, its effective detail (auction photos are 640 or 1024 wide). minSharpness: ' +
  'variance of the Laplacian, the fine detail; an out-of-focus photo scores low. minTenengrad: Sobel edge energy, a second focus measure; ' +
  'it gates only when it separates blurred copies from the originals cleanly and is null when it does not (it is still measured). ' +
  'maxAnisotropy: gradient energy along the strongest direction over the weakest; motion blur smears detail one way and raises it, while ' +
  'real photos have some of their own from straight lines. maxBlockiness: the step across JPEG 8x8 block edges over the step inside ' +
  'blocks; 1 is no visible grid. minBrightness, maxBrightness: mean luma, 0 to 255. maxDarkClip, maxBrightClip: share of pixels below 5 ' +
  '(black) or above 250 (white). minContrast: standard deviation of luma; fog and flat light score low. minSharpness, minTenengrad, ' +
  'maxAnisotropy, maxBlockiness and minBrightness are calibrated; minWidth, maxBrightness, maxDarkClip, maxBrightClip and minContrast are ' +
  'guards set by judgement, since no spoiled copy imitates them.';

const pct = (x) => `${(x * 100).toFixed(1)}%`;
const fmt = (v) => (typeof v !== 'number' ? '-' : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
const pad = (s, n) => String(s).padStart(n);

function printTable(rows, cfg) {
  const head = ['size', 'sharp', 'teneng', 'aniso', 'block', 'bright', 'contr', 'score'].map((h, i) => pad(h, i < 3 ? 8 : 7)).join('');
  console.log(`\n${'photo'.padEnd(10)}${head}  ${KINDS.map((k) => k.padEnd(9)).join('')}`);
  for (const r of rows) {
    const m = r.metrics.original, cells = KINDS.map((k) => (judge(r.metrics[k], cfg).pass ? 'pass' : 'FAIL').padEnd(9)).join('');
    const nums = [m.sharpness, m.tenengrad].map((v) => pad(fmt(v), 8)).join('') +
      [m.anisotropy, m.blockiness, m.brightness, m.contrast, judge(m, cfg).score].map((v) => pad(fmt(v), 7)).join('');
    console.log(`${r.photo.slice(0, 8).padEnd(10)}${pad(`${m.width}w`, 8)}${nums}  ${cells}`);
  }
  console.log('(metrics are the original\'s; pass/FAIL for the original and each spoiled copy)');
}

function printSpread(rows) {
  console.log(`\n${'metric'.padEnd(12)}${'copy'.padEnd(10)}${['min', 'p2', 'median', 'p98', 'max'].map((h) => pad(h, 9)).join('')}`);
  for (const metric of ['sharpness', 'tenengrad', 'anisotropy', 'blockiness', 'brightness', 'contrast', 'darkClip', 'brightClip']) {
    for (const kind of KINDS) {
      const v = values(rows, kind, metric);
      console.log(`${metric.padEnd(12)}${kind.padEnd(10)}${[0, 0.02, 0.5, 0.98, 1].map((p) => pad(fmt(quantile(v, p)), 9)).join('')}`);
    }
  }
}

// Guards keep their current values; the targets are chosen afresh from the measurements.
export function calibrate(rows, current = {}) {
  const cfg = { _about: ABOUT }, basis = {};
  for (const [key, value] of Object.entries(GUARDS)) cfg[key] = typeof current[key] === 'number' ? current[key] : value;
  for (const t of TARGETS) {
    const c = chooseThreshold(t, rows);
    cfg[t.key] = c.value;
    basis[t.key] = basisOf(t, c);
  }
  return { cfg, basis };
}

async function main() {
  const args = process.argv.slice(2), dry = args.includes('--dry-run');
  const dir = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : path.join(dataDir(), 'cache', 'photos');
  console.log(`Measuring the photos in ${dir} and five spoiled copies of each (about 3 s a photo)...`);
  const rows = await measureCorpus(dir, { log: () => process.stdout.write('.') });
  await closeBrowser();
  if (!rows.length) { console.log('\nNo photos found.'); process.exitCode = 1; return; }

  let current = {};
  try { current = readConfig('quality.json'); } catch { /* the first calibration */ }
  const { cfg, basis } = calibrate(rows, current);
  printTable(rows, cfg);
  printSpread(rows);
  console.log('\nThresholds:');
  for (const key of [...Object.keys(GUARDS), ...TARGETS.map((t) => t.key)]) console.log(`  ${key.padEnd(14)}${pad(cfg[key] ?? 'null', 7)}  ${basis[key] || 'guard, set by judgement'}`);

  const widths = {};
  for (const r of rows) widths[r.metrics.original.width] = (widths[r.metrics.original.width] || 0) + 1;
  console.log(`\nSummary over ${rows.length} photos (${Object.entries(widths).map(([w, n]) => `${n} at ${w} px wide`).join(', ')}):`);
  const result = evaluate(rows, cfg), misses = [];
  for (const kind of KINDS) {
    const { pass, why, score } = result[kind], strong = STRONG.includes(kind);
    const goal = kind === 'original' ? '>= 95% pass' : strong ? '>= 95% fail' : 'either way';
    const met = kind === 'original' ? pass >= 0.95 : strong ? 1 - pass >= 0.95 : true;
    if (!met) misses.push(kind);
    console.log(`  ${kind.padEnd(9)} pass ${pad(pct(pass), 6)}  fail ${pad(pct(1 - pass), 6)}  goal ${goal.padEnd(11)}${met ? '' : ' MISSED'}  score ${score.map(fmt).join('/')}  ${JSON.stringify(why)}`);
  }

  cfg._calibration = { on: new Date().toISOString().slice(0, 10), photos: rows.length, widths, basis,
    pass: Object.fromEntries(KINDS.map((k) => [k, Number(result[k].pass.toFixed(3))])) };
  if (misses.length) { console.log(`\nNot written: the goal was missed for ${misses.join(', ')}.`); process.exitCode = 1; return; }
  if (dry) { console.log('\n--dry-run: config/quality.json not written.'); return; }
  writeConfig('quality.json', cfg);
  console.log('\nWritten to config/quality.json.');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
