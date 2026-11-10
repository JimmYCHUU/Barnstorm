import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rng } from '../lib/rng.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-quality-'));
process.env.CE_DATA = dir;   // nothing here should touch data/; if anything did, it lands in a temp folder
const { assessQuality, assessPhoto, measure, qualityConfig, qualityFile, QUALITY_VERSION } = await import('../lib/vision/quality.js');
const { loadImage, toGray } = await import('../lib/vision/pixels.js');
const { evaluateInPage, closeBrowser } = await import('../lib/render.js');
after(() => closeBrowser());

// A sharp synthetic photo: overlapping rectangles of random greys with a fine grain, auction-sized (640x480).
function texture({ w = 640, h = 480, seed = 1 } = {}) {
  const r = rng(seed), gray = new Float32Array(w * h).fill(128);
  for (let k = 0; k < 500; k++) {
    const x0 = Math.floor(r() * w), y0 = Math.floor(r() * h), v = 30 + r() * 200;
    const x1 = Math.min(w, x0 + 4 + Math.floor(r() * 60)), y1 = Math.min(h, y0 + 4 + Math.floor(r() * 60));
    for (let y = y0; y < y1; y++) gray.fill(v, y * w + x0, y * w + x1);
  }
  for (let i = 0; i < gray.length; i++) gray[i] += (r() - 0.5) * 12;
  return { gray, w, h, natural: { w, h } };
}

// Box average over (2r+1) pixels along one axis, edges clamped.
function box1d({ gray, w, h, natural }, r, horizontal) {
  const out = new Float32Array(gray.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let k = -r; k <= r; k++) {
        const xx = horizontal ? Math.min(w - 1, Math.max(0, x + k)) : x, yy = horizontal ? y : Math.min(h - 1, Math.max(0, y + k));
        s += gray[yy * w + xx];
      }
      out[y * w + x] = s / (2 * r + 1);
    }
  }
  return { gray: out, w, h, natural };
}
const boxBlur = (img, r) => box1d(box1d(img, r, true), r, false);
const motionBlur = (img, length) => box1d(img, (length - 1) / 2, true);

// Every 8x8 block flattened to its mean (what a very low JPEG quality does), then the same grain on top.
function blockQuantise({ gray, w, h, natural }) {
  const out = new Float32Array(gray.length), r = rng(7);
  for (let by = 0; by < h; by += 8) {
    for (let bx = 0; bx < w; bx += 8) {
      let s = 0;
      for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) s += gray[y * w + x];
      for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) out[y * w + x] = s / 64 + (r() - 0.5) * 12;
    }
  }
  return { gray: out, w, h, natural };
}

const darken = ({ gray, w, h, natural }, k) => ({ gray: gray.map((v) => v * k), w, h, natural });
const toRgba = ({ gray }) => {
  const rgba = new Uint8ClampedArray(gray.length * 4);
  for (let i = 0; i < gray.length; i++) { rgba.fill(gray[i], i * 4, i * 4 + 3); rgba[i * 4 + 3] = 255; }
  return rgba;
};

const sharp = texture();

test('quality: a sharp texture passes, with every metric measured and nothing to report', () => {
  const a = assessQuality(sharp);
  assert.deepEqual(a.reasons, []);
  assert.equal(a.pass, true);
  assert.ok(a.score >= 50 && a.score <= 100, String(a.score));
  for (const k of ['sharpness', 'tenengrad', 'anisotropy', 'blockiness', 'brightness', 'contrast', 'darkClip', 'brightClip', 'width']) {
    assert.ok(Number.isFinite(a.metrics[k]), `${k}: ${a.metrics[k]}`);
  }
  assert.equal(a.metrics.width, 640);
});

test('quality: a box-blurred copy fails focus', () => {
  const a = assessQuality(boxBlur(sharp, 4));
  assert.equal(a.pass, false);
  assert.ok(a.reasons.some((r) => /^Out of focus: sharpness \d+ \(needs \d+\)$/.test(r)), a.reasons.join(' | '));
  assert.ok(a.metrics.sharpness < measure(sharp).sharpness / 10);
});

test('quality: a horizontal motion blur is flagged as motion blur', () => {
  const a = assessQuality(motionBlur(sharp, 15));
  assert.equal(a.pass, false);
  assert.ok(a.reasons.some((r) => /^Motion blur/.test(r)), a.reasons.join(' | '));
  assert.ok(a.metrics.anisotropy > 3 * measure(sharp).anisotropy);
});

test('quality: 8x8 blocks are flagged as a blocky JPEG', () => {
  const a = assessQuality(blockQuantise(sharp));
  assert.equal(a.pass, false);
  assert.ok(a.reasons.some((r) => /^Blocky JPEG/.test(r)), a.reasons.join(' | '));
});

test('quality: a near-black photo is flagged as too dark', () => {
  const a = assessQuality(darken(sharp, 0.06));
  assert.equal(a.pass, false);
  assert.ok(a.reasons.some((r) => /^Too dark: brightness \d+ \(needs \d+\)$/.test(r)), a.reasons.join(' | '));
});

test('quality: a photo only 500 px wide has too little detail', () => {
  const a = assessQuality(texture({ w: 500, h: 375 }));
  assert.equal(a.pass, false);
  assert.deepEqual(a.reasons, ['Too small: 500 px wide (needs 640 px)']);
});

test('quality: reasons are plain sentences giving the measured value and the limit, from the config passed in', () => {
  const reasons = [boxBlur(sharp, 4), motionBlur(sharp, 15), blockQuantise(sharp), darken(sharp, 0.06), texture({ w: 500, h: 375 })]
    .flatMap((img) => assessQuality(img).reasons);
  assert.ok(reasons.length >= 5);
  for (const r of reasons) assert.match(r, /^[A-Z][a-z][^:]*: [a-z0-9].*\d.* \((needs|allowed up to) \d[\d.]*( px|%)?\)$/);
  const strict = assessQuality(sharp, { ...qualityConfig(), minSharpness: 1e9 });
  assert.equal(strict.pass, false);
  assert.match(strict.reasons[0], /needs 1000000000/);
});

test('quality: the score orders sharp above mild blur above strong blur', () => {
  const [a, b, c] = [sharp, boxBlur(sharp, 1), boxBlur(sharp, 4)].map((img) => assessQuality(img).score);
  assert.ok(a > b && b > c, `${a} > ${b} > ${c}`);
  assert.ok(c >= 0 && a <= 100);
});

test('pixels: toGray uses Rec.601 luma', () => {
  const g = toGray(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), 4, 1);
  [76.245, 149.685, 29.07, 255].forEach((want, i) => assert.ok(Math.abs(g[i] - want) < 0.01, `${g[i]} vs ${want}`));
});

test('pixels: a JPEG made in Chrome decodes at its natural size, and maxSide scales it down but never up', async () => {
  const url = await evaluateInPage(() => {   // red on the left, white on the right
    const c = Object.assign(document.createElement('canvas'), { width: 800, height: 600 }), g = c.getContext('2d');
    g.fillStyle = '#ff0000'; g.fillRect(0, 0, 400, 600); g.fillStyle = '#ffffff'; g.fillRect(400, 0, 400, 600);
    return c.toDataURL('image/jpeg', 0.95);
  });
  const file = path.join(dir, 'made.jpg');
  fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
  const at = (img, x, y) => Array.from(img.rgba.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4));
  const near = (px, want) => px.every((v, i) => Math.abs(v - want[i]) <= 12);

  const full = await loadImage(file);
  assert.deepEqual([full.w, full.h, full.natural], [800, 600, { w: 800, h: 600 }]);
  assert.ok(full.rgba instanceof Uint8ClampedArray);
  assert.equal(full.rgba.length, 800 * 600 * 4);
  assert.ok(near(at(full, 100, 300), [255, 0, 0, 255]), String(at(full, 100, 300)));
  assert.ok(near(at(full, 700, 300), [255, 255, 255, 255]), String(at(full, 700, 300)));

  const small = await loadImage(file, { maxSide: 400 });
  assert.deepEqual([small.w, small.h, small.natural], [400, 300, { w: 800, h: 600 }]);
  assert.equal(small.rgba.length, 400 * 300 * 4);
  assert.ok(near(at(small, 50, 150), [255, 0, 0, 255]) && near(at(small, 350, 150), [255, 255, 255, 255]));
  assert.ok(Math.abs(toGray(small.rgba, small.w, small.h)[150 * 400 + 50] - 76) < 6);

  const big = await loadImage(file, { maxSide: 2000 });
  assert.deepEqual([big.w, big.h, big.natural], [800, 600, { w: 800, h: 600 }]);
});

test('quality: assessPhoto keeps its result beside the photo; a second call does not decode, a changed file is measured again', async () => {
  const file = path.join(dir, 'lot-1.jpg');
  fs.writeFileSync(file, 'first');
  let decodes = 0;
  const deps = {
    loadImage: async (f, { maxSide }) => {
      decodes++;
      assert.deepEqual([f, maxSide], [file, 640]);
      return { w: sharp.w, h: sharp.h, natural: { w: 1024, h: 768 }, rgba: toRgba(sharp) };
    },
  };
  const a = await assessPhoto(file, deps);
  assert.equal(a.pass, true, a.reasons.join(' | '));
  assert.equal(a.metrics.width, 1024);
  assert.equal(qualityFile(file), path.join(dir, `lot-1.quality-v${QUALITY_VERSION}.json`));
  assert.ok(fs.existsSync(qualityFile(file)));

  assert.deepEqual(await assessPhoto(file, deps), a);
  assert.equal(decodes, 1, 'the second call reads the kept result');

  fs.writeFileSync(file, 'second, longer');   // a new size
  await assessPhoto(file, deps);
  assert.equal(decodes, 2);
  const later = new Date(Date.now() + 60000);  // the same size, a new time
  fs.utimesSync(file, later, later);
  await assessPhoto(file, deps);
  assert.equal(decodes, 3);
  await assessPhoto(file, deps);
  assert.equal(decodes, 3);
});
