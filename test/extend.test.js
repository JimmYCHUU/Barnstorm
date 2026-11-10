import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-hall-'));
  process.env.CE_SECRETS = path.join(dir, 'secrets.json');
});
const { extendPhoto, hallFile, hallFor } = await import('../lib/extend.js');
const { extendScene, EXTEND_PROMPT } = await import('../lib/providers/gemini.js');
const { writeSecrets } = await import('../lib/secrets.js');

const png = (w, h) => { const b = Buffer.alloc(24); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b); b.write('IHDR', 12); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
let seq = 0;
const card = () => { const f = path.join(dir, `lot-${seq++}.jpg`); fs.writeFileSync(f, Buffer.from([0xff, 0xd8, 0xff, 0xe0])); return { template: 'lot-card', photo: { file: f }, blur: [{ x: 10, y: 70, w: 12, h: 6 }] }; };
// Stand-ins for Chrome and Gemini that count their calls.
const stubs = (o = {}) => {
  const n = { canvas: 0, gemini: 0, check: 0, blur: null };
  return {
    n,
    hallCanvas: async (file, blur) => { n.canvas++; n.blur = blur; return { png: png(1080, 1350), label: o.label || null, rect: { x: 0, y: 270, w: 1080, h: 810 } }; },
    extendScene: async () => { n.gemini++; if (o.fail) throw Object.assign(new Error(o.fail), { name: 'UserError' }); return { buf: png(...(o.size || [1088, 1360])), size: { w: (o.size || [1088])[0], h: (o.size || [0, 1360])[1] }, model: 'm' }; },
    hallCheck: async () => { n.check++; return { diff: o.diff ?? 4, flat: !!o.flat }; },
  };
};

test('hall: a drawn hall is kept beside the photo and never paid for twice', async () => {
  const c = card(), s = stubs();
  const r = await extendPhoto(c, s);
  assert.equal(r.file, hallFile(c));
  assert.ok(fs.existsSync(r.file) && hallFor(c) === r.file);
  assert.deepEqual(s.n.blur, c.blur, 'the plates are blurred on what is sent');
  assert.deepEqual(await extendPhoto(c, s), { file: r.file });
  assert.equal(s.n.gemini, 1);
});

test('hall: a photo with an auction label at its top edge is never sent, and that is remembered', async () => {
  const c = card(), s = stubs({ label: 'right' });
  assert.match((await extendPhoto(c, s)).skip, /auction label/);
  assert.match((await extendPhoto(c, s)).skip, /auction label/);
  assert.deepEqual([s.n.gemini, s.n.canvas], [0, 1]);
  assert.equal(hallFor(c), undefined);
});

test('hall: a result that moved the photo, left the bands empty or changed shape is refused once and for all', async () => {
  for (const [o, why] of [[{ diff: 30 }, /moved or changed/], [{ flat: true }, /empty/], [{ size: [1024, 1024] }, /not 4:5/]]) {
    const c = card(), s = stubs(o);
    assert.match((await extendPhoto(c, s)).skip, why);
    assert.match((await extendPhoto(c, s)).skip, why);
    assert.equal(s.n.gemini, 1, 'not sent a second time');
    assert.equal(hallFor(c), undefined);
  }
});

test('hall: when Gemini cannot (billing, a rate limit) nothing is kept, so it is tried again next time', async () => {
  const c = card(), s = stubs({ fail: 'no billing' });
  await assert.rejects(extendPhoto(c, s), /no billing/);
  await assert.rejects(extendPhoto(c, s), /no billing/);
  assert.equal(s.n.gemini, 2);
});

test('hall: Gemini is asked for a 4:5 picture that fills only the grey bands, the photo left as it is', async () => {
  writeSecrets({ gemini: { apiKey: 'test-key' } });
  const calls = [];
  const fetchFn = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ inlineData: { data: png(1088, 1360).toString('base64') } }] } }] }) }; };
  const r = await extendScene(png(1080, 1350), { fetchFn });
  assert.deepEqual(r.size, { w: 1088, h: 1360 });
  assert.deepEqual(calls[0].generationConfig.imageConfig, { aspectRatio: '4:5', imageSize: '2K' });
  assert.equal(calls[0].contents[0].parts[0].text, EXTEND_PROMPT);
  assert.match(EXTEND_PROMPT, /Do not change, move, resize or crop the photo/);
  assert.match(EXTEND_PROMPT, /number plate/);
});
