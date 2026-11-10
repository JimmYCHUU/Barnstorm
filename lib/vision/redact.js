// Number plates and VIN plates come out of a photo before anything else uses it. Both detectors' boxes (the local model
// and Gemini), padded and merged, are pixelated and blurred into a new file, and both detectors check that file again.
// Any error, any character still readable, or any disagreement that more redaction cannot settle: the photo is not used.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { evaluateInPage } from '../render.js';
import { imageSize } from '../photos.js';
import { detectPlates, privacySettings } from './plates.js';
import { inspectPhoto, verifyRedaction } from './inspect.js';

// ---- geometry: boxes are [x1, y1, x2, y2] in photo pixels

// Grow a box by a share of its own size on each side (at least minPad pixels), in whole pixels, inside the photo.
export function expandBox([x1, y1, x2, y2], { w, h }, { padX = 0.2, padY = 0.35, minPad = 6 } = {}) {
  const px = Math.max(minPad, (x2 - x1) * padX), py = Math.max(minPad, (y2 - y1) * padY);
  return [Math.max(0, Math.floor(x1 - px)), Math.max(0, Math.floor(y1 - py)), Math.min(w, Math.ceil(x2 + px)), Math.min(h, Math.ceil(y2 + py))];
}

const touches = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const hull = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

// Overlapping or touching boxes become one box around both, until no two touch.
export function mergeRegions(boxes) {
  const out = [];
  for (const b of boxes) {
    let cur = [...b];
    for (let i = 0; i < out.length;) {
      if (touches(cur, out[i])) { cur = hull(cur, out.splice(i, 1)[0]); i = 0; } else i++;
    }
    out.push(cur);
  }
  return out.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

// The share of a box covered by the union of regions (overlapping regions are counted once).
export function coverage(box, regions) {
  const [bx1, by1, bx2, by2] = box, area = (bx2 - bx1) * (by2 - by1);
  if (!(area > 0)) return 0;
  const parts = regions.map(([x1, y1, x2, y2]) => [Math.max(x1, bx1), Math.max(y1, by1), Math.min(x2, bx2), Math.min(y2, by2)])
    .filter(([x1, y1, x2, y2]) => x2 > x1 && y2 > y1);
  const edges = (i, j) => [...new Set(parts.flatMap((p) => [p[i], p[j]]))].sort((a, b) => a - b);
  const xs = edges(0, 2), ys = edges(1, 3);
  let covered = 0;
  for (let i = 0; i + 1 < xs.length; i++) {
    for (let j = 0; j + 1 < ys.length; j++) {
      const cx = (xs[i] + xs[i + 1]) / 2, cy = (ys[j] + ys[j + 1]) / 2;
      if (parts.some(([x1, y1, x2, y2]) => cx > x1 && cx < x2 && cy > y1 && cy < y2)) covered += (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
    }
  }
  return covered / area;
}

// A point or a line is still a place where something was seen: padding gives it an area.
const isBox = (b) => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] >= b[0] && b[3] >= b[1];

// ---- pixels

// Each region is averaged into blocks (about a third of its shorter side, at least 8 px), then blurred, so no character
// survives but the photo still looks clean. The blocks are computed by hand, not by scaling, so every block is a true
// average. The edge fades in over a couple of pixels inside the region (never on a side that is the photo's own edge);
// pixels outside the regions are not touched. A .png outFile is written losslessly, anything else as JPEG.
export async function redactPhoto(file, regions, outFile) {
  const { quality, blurPx, featherPx } = privacySettings().redact;
  const buf = fs.readFileSync(file), size = imageSize(buf);
  if (!size) throw new Error(`${path.basename(file)} is not a JPEG or PNG photo.`);
  const png = /\.png$/i.test(outFile);
  const r = await evaluateInPage(async ({ src, size, regions, type, quality, blurPx, featherPx }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight;
    if (w !== size.w || h !== size.h) throw new Error(`the browser sees the photo as ${w}x${h}, not ${size.w}x${size.h}`);
    const canvas = (cw, ch) => { const c = Object.assign(document.createElement('canvas'), { width: cw, height: ch }); return [c, c.getContext('2d', { willReadFrequently: true })]; };
    const [out, g] = canvas(w, h);
    g.drawImage(img, 0, 0);
    for (const reg of regions) {
      const x1 = Math.max(0, Math.floor(reg[0])), y1 = Math.max(0, Math.floor(reg[1])), x2 = Math.min(w, Math.ceil(reg[2])), y2 = Math.min(h, Math.ceil(reg[3]));
      const rw = x2 - x1, rh = y2 - y1;
      if (rw < 1 || rh < 1) continue;
      const block = Math.max(8, Math.round(Math.min(rw, rh) / 3));
      // Blocks over the region and a margin round it, so the blur near the region's edge mixes in blocks, not the plate.
      const m = Math.ceil(blurPx * 3), ex1 = Math.max(0, x1 - m), ey1 = Math.max(0, y1 - m), ew = Math.min(w, x2 + m) - ex1, eh = Math.min(h, y2 + m) - ey1;
      const px = g.getImageData(ex1, ey1, ew, eh), d = px.data;
      for (let by = 0; by < eh; by += block) {
        for (let bx = 0; bx < ew; bx += block) {
          const bw = Math.min(block, ew - bx), bh = Math.min(block, eh - by), sum = [0, 0, 0];
          for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) { const i = (y * ew + x) * 4; sum[0] += d[i]; sum[1] += d[i + 1]; sum[2] += d[i + 2]; }
          const avg = sum.map((s) => Math.round(s / (bw * bh)));
          for (let y = by; y < by + bh; y++) for (let x = bx; x < bx + bw; x++) { const i = (y * ew + x) * 4; d[i] = avg[0]; d[i + 1] = avg[1]; d[i + 2] = avg[2]; d[i + 3] = 255; }
        }
      }
      const [tile, tg] = canvas(ew, eh);
      tg.putImageData(px, 0, 0);
      // The blur fades towards the tile's own edges; the sharp blocks underneath keep it opaque there.
      const [soft, sg] = canvas(ew, eh);
      sg.drawImage(tile, 0, 0);
      sg.filter = `blur(${blurPx}px)`;
      sg.drawImage(tile, 0, 0);
      // The region's shape with a feathered edge, except on sides that lie on the photo's edge.
      const [mask, mg] = canvas(rw, rh), f = featherPx, inset = (onEdge) => (onEdge || f <= 0 ? -4 * f - 2 : f);
      const [l, t, rr, b] = [inset(x1 === 0), inset(y1 === 0), inset(x2 === w), inset(y2 === h)];
      if (f > 0) mg.filter = `blur(${f / 2}px)`;
      mg.fillStyle = '#fff';
      mg.fillRect(l, t, rw - l - rr, rh - t - b);
      const [piece, pg] = canvas(rw, rh);
      pg.drawImage(soft, x1 - ex1, y1 - ey1, rw, rh, 0, 0, rw, rh);
      pg.globalCompositeOperation = 'destination-in';
      pg.drawImage(mask, 0, 0);
      g.drawImage(piece, x1, y1);
    }
    return { url: out.toDataURL(type, quality), w, h };
  }, { src: `data:${buf[0] === 0x89 ? 'image/png' : 'image/jpeg'};base64,${buf.toString('base64')}`, size, regions, type: png ? 'image/png' : 'image/jpeg', quality, blurPx, featherPx });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const tmp = `${outFile}.tmp`;
  fs.writeFileSync(tmp, Buffer.from(r.url.split(',')[1], 'base64'));
  fs.renameSync(tmp, outFile);
  return { file: outFile, w: r.w, h: r.h };
}

// ---- the detect → redact → verify loop

const hashOf = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex').slice(0, 12); };

// The meter, watched: a spent budget is not a privacy verdict, so it goes to the caller instead of becoming "not safe".
function watchMeter(meter, onSpent) {
  if (!meter) return undefined;
  const take = (...a) => {
    try {
      const r = meter.take(...a);
      return r && typeof r.then === 'function' ? r.catch((e) => { onSpent(e); throw e; }) : r;
    } catch (e) { onSpent(e); throw e; }
  };
  return new Proxy(meter, { get: (m, k) => (k === 'take' ? take : typeof m[k] === 'function' ? m[k].bind(m) : m[k]) });
}

const readableBoxes = (v) => [...(v?.plates || []), ...(v?.vin || [])].filter((m) => m.readable && isBox(m.box)).map((m) => m.box);

// → { ok, file /*the redacted file, or the original when both detectors agree there is nothing*/, regions, evidence, reason }.
// opts: inspection (already made, so Gemini is not asked again). deps: detectPlates, inspectPhoto, verifyRedaction,
// redactPhoto, and what the Gemini calls take (fetchFn, sleep, meter). Only a spent budget throws.
export async function protectPhoto(file, opts = {}, deps = {}) {
  deps = { ...opts.deps, ...deps };
  const cfg = privacySettings();
  const detect = deps.detectPlates || detectPlates, inspect = deps.inspectPhoto || inspectPhoto;
  const verify = deps.verifyRedaction || verifyRedaction, redact = deps.redactPhoto || redactPhoto;
  let spent = null, regions = [];
  const gemini = { ...deps, meter: watchMeter(deps.meter, (e) => { spent ||= e; }) };
  const evidence = {
    checkedAt: (deps.now ? deps.now() : new Date()).toISOString(),
    models: { local: path.basename(cfg.local.model), gemini: cfg.gemini.model },
    thresholds: { detect: cfg.local.detectThreshold, verify: cfg.local.verifyThreshold, cover: cfg.coverNeeded },
    local: null, inspection: null, rounds: [],
  };
  const fail = (reason) => {
    if (spent) throw spent;
    return { ok: false, file: null, regions, evidence, reason };
  };

  let buf, size;
  try { buf = fs.readFileSync(file); size = imageSize(buf); } catch (e) { return fail(`The photo cannot be read: ${e.message}`); }
  if (!size) return fail('The photo is not a JPEG or PNG.');

  // 1. Both detectors look at the original.
  let local, insp;
  try { local = await detect(file, { threshold: cfg.local.detectThreshold }); } catch (e) { return fail(`The local plate detector failed, so the photo cannot be cleared: ${e.message}`); }
  if (!Array.isArray(local)) return fail('The local plate detector gave no list of plates, so the photo cannot be cleared.');
  evidence.local = local;
  try { insp = opts.inspection || await inspect(file, gemini); } catch (e) { return fail(`Gemini could not check the photo for plates, so it cannot be cleared: ${e.message}`); }
  const plates = Array.isArray(insp?.plates) ? insp.plates : null, vin = Array.isArray(insp?.vin) ? insp.vin : null;
  evidence.inspection = { plates, vin, model: insp?.model, promptVersion: insp?.promptVersion, at: insp?.at };
  if (insp?.model) evidence.models.gemini = insp.model;

  // 2. Everything either one saw, masked and unreadable plates included, padded and merged.
  const found = [...local.map((d) => d.box), ...(plates || []).map((p) => p.box), ...(vin || []).map((v) => v.box)].filter(isBox);
  regions = mergeRegions(found.map((b) => expandBox(b, size, cfg.pad)));
  if (!regions.length && plates?.length === 0 && vin?.length === 0) {
    evidence.agreement = 'No plate or VIN: the local detector and Gemini both found none.';
    return { ok: true, file, regions: [], evidence, reason: null };
  }

  // 3. Redact into a new file from the original, then both detectors check it.
  const base = file.replace(/\.[^./\\]+$/, '');
  const attempt = async (regs) => {
    const out = `${base}.redacted-${hashOf(buf, JSON.stringify(regs), JSON.stringify(cfg.redact))}.jpg`;
    const round = { regions: regs, file: out };
    evidence.rounds.push(round);
    try {
      const made = await redact(file, regs, out);
      if (made.w !== size.w || made.h !== size.h) throw new Error(`the redacted photo is ${made.w}x${made.h}, not ${size.w}x${size.h}`);
      round.local = await detect(out, { threshold: cfg.local.verifyThreshold });
      round.uncovered = round.local.filter((d) => coverage(d.box, regs) < cfg.coverNeeded);
      round.gemini = await verify(out, gemini);
      round.pass = !round.uncovered.length && !round.gemini.readable;
    } catch (e) {
      round.error = e.message;
      round.pass = false;
    }
    if (!round.pass) fs.rmSync(out, { force: true });   // a redaction that failed its check is never left to be picked up
    return round;
  };
  let round = await attempt(regions);
  if (round.error) return fail(`Redacting or checking the photo failed, so it cannot be cleared: ${round.error}`);

  // 4. Once more if anything is left: every region grown, plus whatever the checks found, again from the original.
  if (!round.pass) {
    const grow = (cfg.escalateFactor - 1) / 2;
    const more = [...round.uncovered.map((d) => d.box), ...readableBoxes(round.gemini)].filter(isBox);
    regions = mergeRegions([...regions.map((r) => expandBox(r, size, { padX: grow, padY: grow, minPad: 0 })), ...more.map((b) => expandBox(b, size, cfg.pad))]);
    round = await attempt(regions);
    if (round.error) return fail(`Redacting or checking the photo failed, so it cannot be cleared: ${round.error}`);
  }
  if (!round.pass) {
    const why = [round.uncovered.length && `the local detector still finds ${round.uncovered.length} plate${round.uncovered.length > 1 ? 's' : ''} outside the redacted areas`,
      round.gemini.readable && 'Gemini says characters on a plate or VIN are still readable'].filter(Boolean).join(', and ');
    return fail(`After two tries ${why}, so the photo is not used.`);
  }
  return { ok: true, file: round.file, regions, evidence, reason: null };
}
