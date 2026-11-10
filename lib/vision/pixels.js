// Photos to pixels: the shared headless Chrome decodes the JPEG or PNG (no image library to install), optionally scaled
// down, and hands back RGBA. Everything that measures a photo starts here.
import fs from 'node:fs';
import { evaluateInPage } from '../render.js';

export const dataUrl = (file) => `data:${/\.png$/i.test(file) ? 'image/png' : 'image/jpeg'};base64,${fs.readFileSync(file).toString('base64')}`;

// Runs in the page. Bytes cannot cross out of the page as they are, so the pixels come back as base64.
async function decodeInPage({ src, maxSide }) {
  const img = new Image();
  img.src = src;
  await img.decode();
  const nw = img.naturalWidth, nh = img.naturalHeight;
  const k = maxSide > 0 ? Math.min(1, maxSide / Math.max(nw, nh)) : 1;   // smaller only, never enlarged
  const w = Math.max(1, Math.round(nw * k)), h = Math.max(1, Math.round(nh * k));
  const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, w, h);
  const px = g.getImageData(0, 0, w, h).data;
  let bin = '';
  for (let i = 0; i < px.length; i += 0x8000) bin += String.fromCharCode.apply(null, px.subarray(i, i + 0x8000));
  return { w, h, natural: { w: nw, h: nh }, rgba: btoa(bin) };
}

// A data: URL to pixels, at most maxSide on the longest side (0: the natural size).
export async function loadDataUrl(src, { maxSide = 0 } = {}) {
  const r = await evaluateInPage(decodeInPage, { src, maxSide });
  return { w: r.w, h: r.h, natural: r.natural, rgba: new Uint8ClampedArray(Buffer.from(r.rgba, 'base64')) };
}

// A photo file to { w, h, natural:{w,h}, rgba }.
export const loadImage = (file, { maxSide = 0 } = {}) => loadDataUrl(dataUrl(file), { maxSide });

// Rec.601 luma, 0 to 255: what the quality metrics read.
export function toGray(rgba, w, h) {
  const gray = new Float32Array(w * h);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
  return gray;
}
