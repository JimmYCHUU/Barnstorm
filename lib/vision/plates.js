// The local number-plate detector: a small YOLOv9 model (open-image-models, MIT) run with onnxruntime-node, about 80 ms a
// photo. Chrome letterboxes the photo to the model's 640x640 input (the same decoder the cards use); boxes come back in the
// photo's own pixels. Also reads config/privacy.json for the other privacy modules.
import fs from 'node:fs';
import path from 'node:path';
import { readConfig } from '../config.js';
import { projectRoot } from '../store.js';
import { imageSize } from '../photos.js';
import { evaluateInPage } from '../render.js';
import { UserError } from '../errors.js';

const DEFAULTS = {
  local: { model: 'models/yolo-v9-t-640-license-plates-end2end.onnx', inputSize: 640, detectThreshold: 0.15, verifyThreshold: 0.35 },
  gemini: { model: 'gemini-3.8-flash' },
  pad: { padX: 0.2, padY: 0.35, minPad: 6 },
  coverNeeded: 0.9,
  escalateFactor: 1.5,
  redact: { quality: 0.92, blurPx: 6, featherPx: 2 },
};

// config/privacy.json over the defaults, one level deep. A missing file means the defaults; a broken one is an error,
// so an operator's edit is never silently ignored.
export function privacySettings() {
  let file = {};
  try { file = readConfig('privacy.json'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const out = { ...DEFAULTS, ...file };
  for (const [k, v] of Object.entries(DEFAULTS)) if (typeof v === 'object') out[k] = { ...v, ...file[k] };
  return out;
}

export const modelFile = (cfg = privacySettings()) => path.resolve(projectRoot(), cfg.local.model);

// The model's own preprocessing: scale to fit, centre, pad with grey; the left/top pad rounds just below half.
export function letterboxGeometry(w, h, size = 640) {
  const r = Math.min(size / h, size / w), nw = Math.round(w * r), nh = Math.round(h * r);
  const dw = (size - nw) / 2, dh = (size - nh) / 2;
  return { size, r, nw, nh, dw, dh, left: Math.max(0, Math.round(dw - 0.1)), top: Math.max(0, Math.round(dh - 0.1)) };
}

let ortPromise = null;
const loadOrt = () => (ortPromise ||= import('onnxruntime-node').then((m) => m.default || m));

// One session per model file, made on first use and kept.
const sessions = new Map();
async function session(cfg) {
  const file = modelFile(cfg);
  if (!sessions.has(file)) {
    if (!fs.existsSync(file)) throw new UserError(`The number-plate model is missing (${cfg.local.model}). Run "npm run fetch-models" to download it.`);
    sessions.set(file, loadOrt().then((ort) => ort.InferenceSession.create(file)).catch((e) => { sessions.delete(file); throw e; }));
  }
  return sessions.get(file);
}

const dataUrl = (buf) => `data:${buf[0] === 0x89 ? 'image/png' : 'image/jpeg'};base64,${buf.toString('base64')}`;

// The letterboxed photo as packed RGB bytes. The browser must see the photo at the size its header gives (a photo
// rotated by EXIF would not be), or the boxes would land in the wrong place.
async function chromeLetterbox(file, geo) {
  const b64 = await evaluateInPage(async ({ src, geo }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    if (img.naturalWidth !== geo.w || img.naturalHeight !== geo.h) throw new Error(`the browser sees the photo as ${img.naturalWidth}x${img.naturalHeight}, not ${geo.w}x${geo.h}`);
    const S = geo.size, c = Object.assign(document.createElement('canvas'), { width: S, height: S }), g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = 'rgb(114,114,114)';
    g.fillRect(0, 0, S, S);
    g.drawImage(img, geo.left, geo.top, geo.nw, geo.nh);
    const d = g.getImageData(0, 0, S, S).data, rgb = new Uint8Array(S * S * 3);
    for (let i = 0, j = 0; i < d.length; i += 4, j += 3) { rgb[j] = d[i]; rgb[j + 1] = d[i + 1]; rgb[j + 2] = d[i + 2]; }
    let bin = '';
    for (let i = 0; i < rgb.length; i += 0x8000) bin += String.fromCharCode.apply(null, rgb.subarray(i, i + 0x8000));
    return btoa(bin);
  }, { src: dataUrl(fs.readFileSync(file)), geo });
  return Buffer.from(b64, 'base64');
}

// Packed RGB bytes to the model's planar float input, 0 to 1.
function toTensor(ort, rgb, S) {
  const N = S * S, t = new Float32Array(3 * N);
  if (rgb.length !== 3 * N) throw new Error(`The letterboxed photo has ${rgb.length} bytes, not ${3 * N}.`);
  for (let i = 0; i < N; i++) { t[i] = rgb[i * 3] / 255; t[N + i] = rgb[i * 3 + 1] / 255; t[2 * N + i] = rgb[i * 3 + 2] / 255; }
  return new ort.Tensor('float32', t, [1, 3, S, S]);
}

const clamp = (v, max) => Math.min(Math.max(v, 0), max);

// Rows [batch, x1, y1, x2, y2, class, score] in letterboxed pixels → [{box, conf}] in photo pixels, best first. Boxes are
// rounded outwards, so a plate is never trimmed.
export function readDetections(o, geo, { w, h }, threshold) {
  const rows = o.dims[0], cols = o.dims[1], found = [];
  for (let i = 0; i < rows; i++) {
    const [, x1, y1, x2, y2, , conf] = o.data.subarray(i * cols, (i + 1) * cols);
    if (!(conf >= threshold)) continue;
    const box = [Math.floor(clamp((x1 - geo.dw) / geo.r, w)), Math.floor(clamp((y1 - geo.dh) / geo.r, h)),
      Math.ceil(clamp((x2 - geo.dw) / geo.r, w)), Math.ceil(clamp((y2 - geo.dh) / geo.r, h))];
    if (box[2] > box[0] && box[3] > box[1]) found.push({ box, conf: Math.round(conf * 1000) / 1000 });
  }
  return found.sort((a, b) => b.conf - a.conf);
}

// Every plate the model sees at or above the threshold (config local.detectThreshold by default).
// deps: session (an onnxruntime session), letterbox(file, geometry) → packed RGB bytes.
export async function detectPlates(file, { threshold } = {}, deps = {}) {
  const cfg = privacySettings();
  const size = imageSize(fs.readFileSync(file));
  if (!size) throw new Error(`${path.basename(file)} is not a JPEG or PNG photo.`);
  const sess = deps.session || await session(cfg);
  const geo = { ...letterboxGeometry(size.w, size.h, cfg.local.inputSize), ...size };
  const rgb = await (deps.letterbox || chromeLetterbox)(file, geo);
  const out = await sess.run({ [sess.inputNames?.[0] || 'images']: toTensor(await loadOrt(), rgb, geo.size) });
  return readDetections(out[sess.outputNames?.[0] || 'output0'], geo, size, threshold ?? cfg.local.detectThreshold);
}
