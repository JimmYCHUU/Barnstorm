import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { letterboxGeometry, detectPlates, privacySettings } from '../lib/vision/plates.js';
import { closeBrowser } from '../lib/render.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-plates-'));
after(() => closeBrowser());

// Just enough of a JPEG for the size reader: start of image, then a baseline frame header with height and width.
const jpeg = (w, h) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03]);

// A real, solid-colour PNG (8-bit RGB), so Chrome can decode it.
function solidPng(w, h, [r, g, b]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type), data]);
    len.writeUInt32BE(data.length); crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// A session that records what it was given and answers with fixed rows [batch, x1, y1, x2, y2, class, score].
const stubSession = (rows) => {
  const seen = [];
  return { seen, run: async (feeds) => { seen.push(feeds); return { output0: { dims: [rows.length, 7], data: Float32Array.from(rows.flat()) } }; } };
};

test('plates: letterbox geometry matches the model (scale to fit 640, centred, grey bands)', () => {
  assert.deepEqual(letterboxGeometry(1024, 768), { size: 640, r: 0.625, nw: 640, nh: 480, dw: 0, dh: 80, left: 0, top: 80 });
  const tall = letterboxGeometry(600, 800);
  assert.equal(tall.r, 0.8);
  assert.deepEqual([tall.nw, tall.nh, tall.dw, tall.dh, tall.left, tall.top], [480, 640, 80, 0, 80, 0]);
  const odd = letterboxGeometry(641, 479);   // odd padding: the left/top pad rounds as the model's own preprocessing does
  assert.equal(odd.nw, 640);
  assert.equal(odd.top, Math.round(odd.dh - 0.1));
});

test('plates: feeds the letterboxed pixels as planar RGB/255 and maps boxes back to the photo, clipped, above the threshold', async () => {
  const file = path.join(dir, 'lot.jpg');
  fs.writeFileSync(file, jpeg(1024, 768));
  const rgb = Buffer.alloc(640 * 640 * 3);
  rgb.set([255, 0, 51], 0);
  const geoms = [];
  const letterbox = async (f, g) => { geoms.push(g); assert.equal(f, file); return rgb; };
  const session = stubSession([
    [0, 100, 280, 200, 300, 0, 0.9],    // 160,320 to 320,352 in the photo
    [0, 10, 90, 30, 100, 0, 0.1],       // below the default threshold
    [0, 600, 500, 660, 570, 0, 0.5],    // runs off the right and bottom edges
  ]);
  const found = await detectPlates(file, {}, { session, letterbox });
  assert.equal(geoms[0].r, 0.625);
  const t = session.seen[0].images, N = 640 * 640;
  assert.deepEqual(t.dims, [1, 3, 640, 640]);
  assert.equal(t.type, 'float32');
  assert.equal(t.data[0], 1);
  assert.equal(t.data[N], 0);
  assert.ok(Math.abs(t.data[2 * N] - 0.2) < 1e-6);
  assert.equal(found.length, 2);
  assert.deepEqual(found[0], { box: [160, 320, 320, 352], conf: 0.9 });
  assert.deepEqual(found[1].box, [960, 672, 1024, 768]);
  assert.ok(Math.abs(found[1].conf - 0.5) < 1e-6);
  const low = await detectPlates(file, { threshold: 0.05 }, { session, letterbox });
  assert.equal(low.length, 3, 'a lower threshold keeps the faint one');
  assert.equal(privacySettings().local.detectThreshold, 0.15);
});

test('plates: a photo it cannot read is an error, not "no plates"', async () => {
  const file = path.join(dir, 'broken.jpg');
  fs.writeFileSync(file, Buffer.from('not a picture'));
  await assert.rejects(detectPlates(file, {}, { session: stubSession([]), letterbox: async () => Buffer.alloc(0) }), /not a JPEG or PNG/);
});

test('plates: a missing model tells the operator to fetch it', async () => {
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-plates-cfg-'));
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config/privacy.json'), 'utf8'));
  cfg.local.model = 'models/not-here.onnx';
  fs.writeFileSync(path.join(cfgDir, 'privacy.json'), JSON.stringify(cfg));
  const file = path.join(dir, 'lot2.jpg');
  fs.writeFileSync(file, jpeg(1024, 768));
  process.env.CE_CONFIG = cfgDir;
  try {
    await assert.rejects(detectPlates(file, {}, { letterbox: async () => Buffer.alloc(640 * 640 * 3) }), /npm run fetch-models/);
  } finally {
    delete process.env.CE_CONFIG;
  }
});

const model = path.join(root, 'models/yolo-v9-t-640-license-plates-end2end.onnx');
test('plates: the real model loads and finds no plate on a blank photo', { skip: !fs.existsSync(model) && 'model not fetched' }, async () => {
  const file = path.join(dir, 'blank.png');
  fs.writeFileSync(file, solidPng(800, 600, [128, 132, 140]));
  assert.deepEqual(await detectPlates(file), []);
});
