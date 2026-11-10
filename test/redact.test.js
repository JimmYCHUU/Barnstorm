import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Never read the real key on this computer.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-redact-'));
process.env.CE_SECRETS = path.join(dir, 'secrets.json');
fs.writeFileSync(process.env.CE_SECRETS, '');
delete process.env.GEMINI_API_KEY;

const { expandBox, mergeRegions, coverage, redactPhoto, protectPhoto } = await import('../lib/vision/redact.js');
const { evaluateInPage, closeBrowser } = await import('../lib/render.js');
const { writeSecrets } = await import('../lib/secrets.js');
after(() => closeBrowser());

// ---- geometry

test('redact: a box grows by a share of its size, at least minPad, and stays inside the photo', () => {
  const size = { w: 1000, h: 750 };
  assert.deepEqual(expandBox([400, 500, 500, 540], size, { padX: 0.2, padY: 0.5, minPad: 4 }), [380, 480, 520, 560]);
  assert.deepEqual(expandBox([400, 500, 410, 504], size, { padX: 0.2, padY: 0.5, minPad: 6 }), [394, 494, 416, 510], 'a tiny box gets at least minPad');
  assert.deepEqual(expandBox([2, 740, 100, 749], size, { padX: 0.2, padY: 0.5, minPad: 6 }), [0, 734, 120, 750], 'clipped to the photo');
  assert.deepEqual(expandBox([10.4, 20.6, 30.2, 40.5], size, { padX: 0, padY: 0, minPad: 0 }), [10, 20, 31, 41], 'whole pixels, never smaller');
});

test('redact: overlapping regions are merged, chains included; separate ones are kept apart', () => {
  assert.deepEqual(mergeRegions([[0, 0, 10, 10], [5, 5, 20, 20], [100, 100, 110, 110]]), [[0, 0, 20, 20], [100, 100, 110, 110]]);
  // c only touches the merged a+b, not a or b alone
  assert.deepEqual(mergeRegions([[0, 0, 10, 10], [9, 0, 12, 3], [11, 8, 20, 20]]), [[0, 0, 20, 20]]);
  assert.deepEqual(mergeRegions([]), []);
  assert.deepEqual(mergeRegions([[0, 0, 10, 10], [10, 0, 20, 10]]), [[0, 0, 20, 10]], 'touching edges merge too');
});

test('redact: coverage is the share of a box inside the union of regions, overlaps counted once', () => {
  assert.equal(coverage([0, 0, 10, 10], [[0, 0, 10, 10]]), 1);
  assert.equal(coverage([0, 0, 10, 10], [[0, 0, 5, 10]]), 0.5);
  assert.equal(coverage([0, 0, 10, 10], [[0, 0, 6, 10], [4, 0, 10, 5]]), 0.8);
  assert.equal(coverage([0, 0, 10, 10], [[0, 0, 10, 10], [0, 0, 10, 10]]), 1);
  assert.equal(coverage([0, 0, 10, 10], []), 0);
  assert.equal(coverage([0, 0, 10, 10], [[20, 20, 30, 30]]), 0);
});

// ---- pixels, in the browser

// A synthetic photo: a smooth gradient with two white plates of black characters, one against the left edge.
async function fakePhoto(file) {
  const url = await evaluateInPage(() => {
    const c = Object.assign(document.createElement('canvas'), { width: 480, height: 320 }), g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 480, 320);
    grad.addColorStop(0, '#3a5f8a'); grad.addColorStop(1, '#c9b48f');
    g.fillStyle = grad; g.fillRect(0, 0, 480, 320);
    g.fillStyle = '#fff'; g.fillRect(180, 140, 120, 40); g.fillRect(0, 250, 70, 30);
    g.fillStyle = '#000'; g.font = 'bold 30px Arial'; g.textBaseline = 'middle';
    g.fillText('AB 12', 190, 161); g.font = 'bold 22px Arial'; g.fillText('9X7', 6, 266);
    return c.toDataURL('image/png');
  });
  fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
}

// Compare two pictures: size, contrast and edge energy inside each rectangle, and differences outside the regions.
const compare = (a, b, rects, regions, margin) => evaluateInPage(async ({ a, b, rects, regions, margin }) => {
  const load = async (src) => { const i = new Image(); i.src = src; await i.decode(); return i; };
  const pixels = (img) => {
    const c = Object.assign(document.createElement('canvas'), { width: img.naturalWidth, height: img.naturalHeight });
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    return g.getImageData(0, 0, c.width, c.height).data;
  };
  const [ia, ib] = await Promise.all([load(a), load(b)]);
  const w = ia.naturalWidth, h = ia.naturalHeight, A = pixels(ia), B = pixels(ib);
  const lum = (d, x, y) => { const i = (y * w + x) * 4; return 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; };
  const stats = (d, [x1, y1, x2, y2]) => {
    let s = 0, s2 = 0, n = 0, edge = 0;
    for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
      const v = lum(d, x, y); s += v; s2 += v * v; n++;
      if (x + 1 < x2) edge += Math.abs(v - lum(d, x + 1, y));
    }
    return { variance: s2 / n - (s / n) ** 2, edge: edge / n };
  };
  const near = (x, y) => regions.some(([x1, y1, x2, y2]) => x >= x1 - margin && x < x2 + margin && y >= y1 - margin && y < y2 + margin);
  let maxDiff = 0, sum = 0, n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (near(x, y)) continue;
    const i = (y * w + x) * 4;
    for (let k = 0; k < 3; k++) { const dlt = Math.abs(A[i + k] - B[i + k]); maxDiff = Math.max(maxDiff, dlt); sum += dlt; n++; }
  }
  return { a: [w, h], b: [ib.naturalWidth, ib.naturalHeight], before: rects.map((r) => stats(A, r)), after: rects.map((r) => stats(B, r)), maxDiff, meanDiff: sum / n };
}, { a: `data:image/png;base64,${fs.readFileSync(a).toString('base64')}`, b: `data:image/${/\.png$/.test(b) ? 'png' : 'jpeg'};base64,${fs.readFileSync(b).toString('base64')}`, rects, regions, margin });

test('redact: the characters are smudged beyond reading, everything outside the regions is untouched, the size is kept', async () => {
  const src = path.join(dir, 'plate.png');
  await fakePhoto(src);
  const plates = [[180, 140, 300, 180], [0, 250, 70, 280]];
  const regions = [[168, 128, 312, 192], [0, 240, 84, 290]];
  const png = await redactPhoto(src, regions, path.join(dir, 'plate.redacted.png'));
  assert.deepEqual([png.w, png.h], [480, 320]);
  assert.equal(png.file, path.join(dir, 'plate.redacted.png'));
  const lossless = await compare(src, png.file, plates, regions, 0);
  assert.deepEqual(lossless.b, [480, 320]);
  assert.equal(lossless.maxDiff, 0, 'not one pixel outside the regions changes');
  for (let i = 0; i < plates.length; i++) {
    const [was, now] = [lossless.before[i], lossless.after[i]];
    assert.ok(now.variance < was.variance * 0.25, `plate ${i}: contrast ${was.variance.toFixed(0)} → ${now.variance.toFixed(0)}`);
    assert.ok(now.edge < was.edge * 0.15, `plate ${i}: edges ${was.edge.toFixed(1)} → ${now.edge.toFixed(1)}`);
  }
  // The real output is a JPEG at quality 0.92: same size, and outside the regions only JPEG's own tiny differences.
  const jpg = await redactPhoto(src, regions, path.join(dir, 'plate.redacted.jpg'));
  const bytes = fs.readFileSync(jpg.file);
  assert.deepEqual([bytes[0], bytes[1]], [0xff, 0xd8]);
  const lossy = await compare(src, jpg.file, plates, regions, 16);
  assert.deepEqual(lossy.b, [480, 320]);
  assert.ok(lossy.meanDiff < 2, `mean difference outside ${lossy.meanDiff}`);
  assert.ok(lossy.after[0].edge < lossy.before[0].edge * 0.15);
});

// ---- the detect → redact → verify loop, every detector stubbed

// Just enough of a PNG for the size reader.
const png = (w, h) => { const b = Buffer.alloc(24); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
let n = 0;
const photo = () => { const f = path.join(dir, `lot${++n}.png`); fs.writeFileSync(f, png(1000, 750)); return f; };
const inspection = (plates = [], vin = []) => ({ view: 'exterior_front_three_quarter', carBox: [50, 50, 950, 700], carFullyVisible: true, obstruction: null,
  watermark: { present: false, text: '', box: null }, plates, vin, issues: [], model: 'gemini-test', promptVersion: 't', at: '2026-11-10T00:00:00Z' });
const isRedacted = (f) => /\.redacted-[0-9a-f]+\.jpg$/.test(f);

// Stubs: detections on the original and on redacted files, an inspection, a verdict, and a redactor that copies the file.
function stubs({ local = [], after = [], insp = inspection(), verdict = { readable: false, plates: [], vin: [], model: 'gemini-test' } } = {}) {
  const calls = { detect: [], inspect: 0, verify: [], redact: [] };
  const deps = {
    detectPlates: async (file, opts) => { calls.detect.push({ file, ...opts }); return isRedacted(file) ? (typeof after === 'function' ? after(calls) : after) : local; },
    inspectPhoto: async () => { calls.inspect++; return insp; },
    verifyRedaction: async (file) => { calls.verify.push(file); return typeof verdict === 'function' ? verdict(calls) : verdict; },
    redactPhoto: async (file, regions, out) => { calls.redact.push({ file, regions, out }); fs.copyFileSync(file, out); return { file: out, w: 1000, h: 750 }; },
  };
  return { calls, deps };
}
const covered = (box, regions) => coverage(box, regions) === 1;

test('protect: two plates in one photo are both redacted, and the evidence says who found what', async () => {
  const front = [100, 500, 220, 540], rear = [700, 480, 800, 515];
  const { calls, deps } = stubs({ local: [{ box: front, conf: 0.8 }, { box: rear, conf: 0.6 }], insp: inspection([{ box: front, readable: true, masked: false }]) });
  const file = photo();
  const r = await protectPhoto(file, {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.ok(isRedacted(r.file) && fs.existsSync(r.file));
  assert.equal(r.regions.length, 2);
  assert.ok(covered(front, r.regions) && covered(rear, r.regions));
  assert.equal(calls.redact.length, 1);
  assert.equal(calls.redact[0].file, file);
  assert.equal(calls.detect[0].threshold, 0.15);
  assert.equal(calls.detect[1].file, r.file);
  assert.equal(calls.detect[1].threshold, 0.35);
  assert.deepEqual(calls.verify, [r.file]);
  assert.equal(r.evidence.local.length, 2);
  assert.equal(r.evidence.inspection.plates.length, 1);
  assert.equal(r.evidence.rounds.length, 1);
  assert.equal(r.evidence.rounds[0].pass, true);
  assert.equal(r.evidence.models.gemini, 'gemini-test');
  assert.match(r.evidence.models.local, /yolo/);
});

test('protect: an angled plate is covered corner to corner by the expanded region', async () => {
  // A plate seen at an angle: the detector's box is a little tight on the far corners.
  const corners = [[402, 492], [527, 503], [526, 547], [399, 538]];
  const { deps } = stubs({ local: [{ box: [405, 495, 523, 545], conf: 0.7 }], insp: inspection([{ box: [404, 494, 524, 544], readable: true, masked: false }]) });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, true, r.reason);
  for (const [x, y] of corners) assert.ok(r.regions.some(([x1, y1, x2, y2]) => x >= x1 + 2 && x <= x2 - 2 && y >= y1 + 2 && y <= y2 - 2), `corner ${x},${y}`);
});

test('protect: a plate only Gemini saw is redacted', async () => {
  const plate = [600, 400, 700, 430];
  const { calls, deps } = stubs({ insp: inspection([{ box: plate, readable: true, masked: false }]) });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.ok(covered(plate, calls.redact[0].regions));
});

test('protect: a plate only the local model saw is redacted', async () => {
  const plate = [600, 400, 700, 430];
  const { calls, deps } = stubs({ local: [{ box: plate, conf: 0.2 }] });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.ok(covered(plate, calls.redact[0].regions));
});

test('protect: a masked, unreadable plate is redacted all the same', async () => {
  const plate = [100, 500, 220, 540];
  const { calls, deps } = stubs({ insp: inspection([{ box: plate, readable: false, masked: true }]) });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.equal(calls.redact.length, 1);
  assert.ok(covered(plate, r.regions));
});

test('protect: a readable VIN plate is redacted', async () => {
  const vin = [300, 300, 420, 320];
  const { calls, deps } = stubs({ insp: inspection([], [{ box: vin, readable: true }]) });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.ok(covered(vin, calls.redact[0].regions));
});

test('protect: a plate so small Gemini gives it a point for a box is still redacted around that point', async () => {
  const { calls, deps } = stubs({ insp: inspection([{ box: [640, 420, 640, 420], readable: false, masked: false }]) });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.equal(calls.redact.length, 1);
  assert.ok(covered([634, 414, 646, 426], r.regions));
});

test('protect: nothing found by either detector, and Gemini says so outright, keeps the original untouched', async () => {
  const { calls, deps } = stubs();
  const file = photo();
  const r = await protectPhoto(file, {}, deps);
  assert.equal(r.ok, true);
  assert.equal(r.file, file);
  assert.deepEqual(r.regions, []);
  assert.deepEqual([calls.redact.length, calls.verify.length], [0, 0]);
  assert.match(r.evidence.agreement, /both/);
});

test('protect: a given inspection is used instead of asking Gemini again', async () => {
  const { calls, deps } = stubs();
  const r = await protectPhoto(photo(), { inspection: inspection() }, deps);
  assert.equal(r.ok, true);
  assert.equal(calls.inspect, 0);
});

test('protect: a plate the first redaction missed is caught, and the second try redacts more, starting from the original', async () => {
  const plate = [100, 500, 220, 540], missed = [800, 600, 880, 630];
  const { calls, deps } = stubs({ local: [{ box: plate, conf: 0.8 }], after: (c) => (c.redact.length === 1 ? [{ box: missed, conf: 0.5 }] : [{ box: missed, conf: 0.4 }]) });
  const file = photo();
  const r = await protectPhoto(file, {}, deps);
  assert.equal(r.ok, true, r.reason);
  assert.equal(calls.redact.length, 2);
  assert.equal(calls.redact[1].file, file, 'redacted again from the original, not on top of the first try');
  assert.ok(covered(missed, r.regions));
  const [one, two] = calls.redact.map((c) => c.regions.find((g) => coverage(plate, [g]) === 1));
  assert.ok((two[2] - two[0]) > (one[2] - one[0]) * 1.4, 'the regions grew');
  assert.equal(r.evidence.rounds.length, 2);
  assert.equal(r.evidence.rounds[0].uncovered.length, 1);
  assert.ok(!fs.existsSync(calls.redact[0].out) || calls.redact[0].out === r.file, 'the failed first try is not left lying around');
});

test('protect: still readable after the second try means the photo is not used', async () => {
  const { calls, deps } = stubs({ local: [{ box: [100, 500, 220, 540], conf: 0.8 }], verdict: { readable: true, plates: [{ box: [100, 500, 220, 540], readable: true }], vin: [], model: 'gemini-test' } });
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, false);
  assert.equal(r.file, null);
  assert.match(r.reason, /readable/);
  assert.equal(calls.redact.length, 2);
  assert.equal(calls.verify.length, 2);
  assert.equal(r.evidence.rounds.length, 2);
  for (const c of calls.redact) assert.ok(!fs.existsSync(c.out), 'an unsafe redaction is deleted');
});

test('protect: if Gemini cannot inspect the photo, it is not used', async () => {
  const { calls, deps } = stubs({ local: [{ box: [100, 500, 220, 540], conf: 0.8 }] });
  deps.inspectPhoto = async () => { throw new Error('Gemini answered HTTP 500.'); };
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, false);
  assert.match(r.reason, /HTTP 500/);
  assert.equal(calls.redact.length, 0);
});

test('protect: if the local detector fails, the photo is not used', async () => {
  const { calls, deps } = stubs();
  deps.detectPlates = async () => { throw new Error('onnx exploded'); };
  const r = await protectPhoto(photo(), {}, deps);
  assert.equal(r.ok, false);
  assert.match(r.reason, /onnx exploded/);
  assert.equal(calls.redact.length, 0);
});

test('protect: if the verifier or the redactor fails, the photo is not used', async () => {
  const one = stubs({ local: [{ box: [100, 500, 220, 540], conf: 0.8 }] });
  one.deps.verifyRedaction = async () => { throw new Error('timeout'); };
  assert.equal((await protectPhoto(photo(), {}, one.deps)).ok, false);
  const two = stubs({ local: [{ box: [100, 500, 220, 540], conf: 0.8 }] });
  two.deps.redactPhoto = async () => { throw new Error('no browser'); };
  const r = await protectPhoto(photo(), {}, two.deps);
  assert.equal(r.ok, false);
  assert.match(r.reason, /no browser/);
});

test('protect: a spent Gemini budget is not a privacy verdict: it propagates to the caller', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  let gave = 0;
  const meter = { take: () => { if (++gave > 1) throw new Error('Gemini budget spent for this slot'); } };
  const reply = { candidates: [{ content: { parts: [{ text: JSON.stringify({ view: 'exterior_side', car_box: [0, 0, 1000, 1000], car_fully_visible: true, obstruction: '',
    watermark: { present: false }, plates: [{ box: [500, 100, 540, 220], readable: true, masked: false }], vin: [], issues: [] }) }] } }] };
  const { deps } = stubs({ local: [] });
  delete deps.inspectPhoto; delete deps.verifyRedaction;   // the real ones, talking to a stubbed Google
  await assert.rejects(protectPhoto(photo(), {}, { ...deps, meter, fetchFn: async () => ({ ok: true, status: 200, json: async () => reply }) }), /budget spent/);
  assert.equal(gave, 2, 'the inspection was paid for; the verification was stopped by the meter');
});
