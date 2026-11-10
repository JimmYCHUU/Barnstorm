// One photo, made safe to post or rejected with a reason (IMAGE_QUALITY_AND_PRIVACY.md). The gates run cheapest first:
// download → measured quality (local, free) → auction label (local) → Gemini inspection (view, whole car, watermark,
// plates) → rights → privacy (detect, redact, verify) → optional sharpening, kept only when it is still the same photo
// and the plates are still unreadable. Every step that cannot decide fails closed.
import { fileURLToPath } from 'node:url';
import { readConfig } from '../config.js';

const EXTERIOR = /^exterior_/;
const NEVER = new Set(['document', 'no_car', 'engine']);

function settings() {
  try { return { sharpen: 'auto', belowWidth: 1000, minSsim: 0.8, ...readConfig('photos.json'), ...(readConfig('privacy.json').pipeline || {}) }; } catch { return { sharpen: 'auto', belowWidth: 1000, minSsim: 0.8 }; }
}

// The real modules, loaded on first use so tests and the manual studio never pay for them.
async function realDeps() {
  const [photos, quality, inspect, redact, gemini, render, pixels, sim, path] = await Promise.all([
    import('../photos.js'), import('./quality.js'), import('./inspect.js'), import('./redact.js'), import('../providers/gemini.js'),
    import('../render.js'), import('./pixels.js'), import('./similarity.js'), import('node:path')]);
  // fileURLToPath, not URL.pathname: the project lives under a folder with spaces ("Social Media Research"), which a
  // pathname keeps as %20, so the script was never found and every auction photo failed the label check (fail closed).
  const labelJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../templates/label.js');
  return {
    cachePhoto: photos.cachePhoto,
    assessPhoto: quality.assessPhoto,
    inspectPhoto: inspect.inspectPhoto,
    verifyRedaction: inspect.verifyRedaction,
    protectPhoto: redact.protectPhoto,
    enhancePhoto: gemini.hasGeminiKey() ? (file, size) => gemini.enhancePhoto(file, size) : null,
    detectLabel: async (file) => render.evaluateInPage(async (src) => {
      const img = new Image(); img.src = src; await img.decode();
      return window.labelAtTop(img, { left: 0, top: 0, dw: img.naturalWidth, dh: img.naturalHeight });
    }, `data:image/${/\.png$/i.test(file) ? 'png' : 'jpeg'};base64,${(await import('node:fs')).readFileSync(file).toString('base64')}`, { scripts: [labelJs] }),
    compareImages: async (a, b) => {
      const [x, y] = await Promise.all([pixels.loadImage(a, { maxSide: 256 }), pixels.loadImage(b, { maxSide: 256 })]);
      if (x.w !== y.w || x.h !== y.h) {   // Gemini returns a larger photo of the same shape: compare at the smaller size
        const z = await pixels.loadImage(b, { maxSide: Math.max(x.w, x.h) });
        if (z.w !== x.w || z.h !== x.h) return 0;
        return sim.ssim(pixels.toGray(x.rgba, x.w, x.h), pixels.toGray(z.rgba, z.w, z.h), x.w, x.h);
      }
      return sim.ssim(pixels.toGray(x.rgba, x.w, x.h), pixels.toGray(y.rgba, y.w, y.h), x.w, x.h);
    },
  };
}

let cached = null;
// The real dependencies, with any of them replaced (the autopilot passes its budget-aware versions).
export const pipelineDeps = async (over = {}) => ({ ...(cached ||= await realDeps()), ...over });

// src: {url, source: 'auction'|'own', house, role: 'hero'|'gallery'|'info'}. ctx: {deps, settings, meter}.
// Returns {ok: true, photo} or {ok: false, reason}.
export async function preparePhoto(src, ctx = {}) {
  const d = ctx.deps || await pipelineDeps(), s = { ...settings(), ...(ctx.settings || {}) };
  const no = (reason) => ({ ok: false, reason });
  let raw;
  try { raw = await d.cachePhoto(src.url); } catch (e) { return no(`could not be downloaded (${e.message})`); }

  const quality = await d.assessPhoto(raw.file).catch((e) => ({ pass: false, reasons: [`could not be measured (${e.message})`] }));
  if (!quality.pass) return no(`below the quality bar: ${(quality.reasons || []).join('; ') || 'low score'}`);

  if (src.source !== 'own' && d.detectLabel) {
    let side;
    try { side = await d.detectLabel(raw.file); } catch (e) { return no(`the auction-label check failed (${e.message}), so it is not used`); }
    if (side) return no(`auction label in the top ${side} corner (an auction-house mark)`);
  }

  let inspection;
  try { inspection = await d.inspectPhoto(raw.file, { meter: ctx.meter }); } catch (e) { if (e.name === 'BudgetError') throw e; return no(`could not be inspected (${e.message}), so it is not used`); }

  if (src.source !== 'own' && inspection.watermark?.present) {
    return no(`auction-house watermark${inspection.watermark.text ? ` ("${inspection.watermark.text}")` : ''}: skipped by rule`);
  }
  const view = inspection.view || 'unknown';
  if (NEVER.has(view)) return no(`shows ${view.replace('_', ' ')}, not a car photo for a post`);
  if (src.role !== 'gallery') {
    if (!EXTERIOR.test(view)) return no(`shows the ${view.replace(/_/g, ' ')}, not the outside of the car`);
    if (inspection.carFullyVisible !== true) return no('the car is cut off by the edge of the photo');
  }

  let prot;
  try { prot = await d.protectPhoto(raw.file, { inspection }, { meter: ctx.meter }); } catch (e) { if (e.name === 'BudgetError') throw e; return no(`plates could not be checked (${e.message})`); }
  if (!prot.ok) return no(`plates: ${prot.reason}`);

  const photo = {
    url: src.url, file: prot.file, raw: raw.file, w: raw.w, h: raw.h, source: src.source, house: src.house || null,
    quality, inspection: { view, carFullyVisible: inspection.carFullyVisible, carBox: inspection.carBox || null, watermark: inspection.watermark || null, model: inspection.model },
    privacy: { verified: true, regions: prot.regions || [], detectors: Object.values(prot.evidence?.models || {}).filter(Boolean),
      evidence: prot.evidence || null, checkedAt: prot.evidence?.checkedAt || new Date().toISOString() },
    rights: src.source === 'own'
      ? { allowed: true, source: 'own', house: null, watermark: false, checkedBy: ['carbarn-yard-photo'] }
      : { allowed: true, source: 'auction', house: src.house || null, watermark: false, checkedBy: [inspection.model, 'label-detector'] },
    notes: [],
  };

  // Sharpening is cosmetic: it never rescues a failed photo, and it is kept only if it is still the same photo.
  if (d.enhancePhoto && s.sharpen === 'auto' && raw.w < s.belowWidth) {
    try {
      const enh = await d.enhancePhoto(prot.file, { w: raw.w, h: raw.h }, { meter: ctx.meter });
      const sim = await d.compareImages(prot.file, enh.file);
      const plates = (prot.regions || []).length ? await d.verifyRedaction(enh.file, { meter: ctx.meter }) : { readable: false };
      if (sim < s.minSsim) photo.notes.push(`Gemini changed the photo too much to keep (similarity ${sim.toFixed(2)}); the original is used.`);
      else if (plates.readable) photo.notes.push('A plate became readable after sharpening; the original is used.');
      else Object.assign(photo, { file: enh.file, w: enh.w, h: enh.h, enhanced: { model: enh.model, ssim: sim, verified: true, at: new Date().toISOString() } });
    } catch (e) {
      if (e.name === 'BudgetError') throw e;
      photo.notes.push(`Sharpening skipped (${e.message}).`);
    }
  }
  return { ok: true, photo };
}

// The first photo of `urls` that passes, tried in order (an auction's first photo is its front three-quarter view).
// Returns {photo} (with its index in urls) or {reason} listing why each tried photo failed.
export async function bestPhoto(urls, { source, house, role = 'hero', maxTries = 4 } = {}, ctx = {}) {
  const why = [];
  for (const [i, url] of urls.slice(0, maxTries).entries()) {
    const r = await preparePhoto({ url, source, house, role }, ctx);
    if (r.ok) return { photo: { ...r.photo, index: i } };
    why.push(`photo ${i + 1}: ${r.reason}`);
  }
  return { reason: why.join('; ') || 'no photos' };
}
