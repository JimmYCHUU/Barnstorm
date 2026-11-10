import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Never read the real key on this computer: an empty secrets file, and no key in the environment.
let dir;
const fresh = () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-inspect-'));
  process.env.CE_SECRETS = path.join(dir, 'secrets.json');
  fs.writeFileSync(process.env.CE_SECRETS, '');
};
fresh();
delete process.env.GEMINI_API_KEY;
beforeEach(fresh);

const { inspectPhoto, verifyRedaction, toPixels, INSPECT_PROMPT, VERIFY_PROMPT, PROMPT_VERSION } = await import('../lib/vision/inspect.js');
const { generateJson } = await import('../lib/providers/gemini-json.js');
const { writeSecrets } = await import('../lib/secrets.js');
const { privacySettings } = await import('../lib/vision/plates.js');

// Just enough of a JPEG for the size reader, plus a tail so two photos can differ.
const jpeg = (w, h, tail = 0) => Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, tail]);
const photo = (name = 'lot.jpg', w = 2000, h = 1000, tail = 0) => { const f = path.join(dir, name); fs.writeFileSync(f, jpeg(w, h, tail)); return f; };
const answer = (status, body) => ({ ok: status < 300, status, json: async () => body });
const reply = (data) => answer(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }], usageMetadata: { promptTokenCount: 1300, candidatesTokenCount: 90, totalTokenCount: 1390 } });
const seen = (data) => ({ view: 'exterior_front_three_quarter', car_box: [100, 50, 900, 950], car_fully_visible: true, obstruction: '',
  watermark: { present: false, text: '', box: [] }, plates: [], vin: [], issues: [], ...data });
const busy = (delay) => ({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted (e.g. check quota).', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }] } });
const noBilling = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_paid_tier_input_token_count, limit: 0, model: gemini-3.8-flash',
  details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' }] } };

test('inspect: one call with the prompt, the photo inline and the schema, asking for JSON at temperature 0', async () => {
  writeSecrets({ gemini: { apiKey: 'test-key' } });
  const file = photo();
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, init }); return reply(seen()); };
  const r = await inspectPhoto(file, { fetchFn });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, new RegExp(`/models/${privacySettings().gemini.model.replace(/\./g, '\\.')}:generateContent$`));
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'test-key');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(body.generationConfig.temperature, 0);
  const props = body.generationConfig.responseSchema.properties;
  for (const k of ['view', 'car_box', 'car_fully_visible', 'obstruction', 'watermark', 'plates', 'vin', 'issues']) assert.ok(props[k], k);
  assert.equal(body.contents[0].parts[0].text, INSPECT_PROMPT);
  assert.deepEqual(body.contents[0].parts[1].inlineData, { mimeType: 'image/jpeg', data: fs.readFileSync(file).toString('base64') });
  assert.match(INSPECT_PROMPT, /0-1000/); assert.match(INSPECT_PROMPT, /masked/); assert.match(INSPECT_PROMPT, /auction house/);
  assert.equal(r.view, 'exterior_front_three_quarter');
  assert.equal(r.carFullyVisible, true);
  assert.equal(r.obstruction, null);
  assert.deepEqual(r.watermark, { present: false, text: '', box: null });
  assert.deepEqual([r.plates, r.vin, r.issues], [[], [], []]);
  assert.equal(r.model, privacySettings().gemini.model);
  assert.equal(r.promptVersion, PROMPT_VERSION);
  assert.ok(!Number.isNaN(Date.parse(r.at)));
});

test('inspect: boxes come back [ymin, xmin, ymax, xmax] on 0-1000 and are turned into photo pixels [x1, y1, x2, y2]', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  assert.deepEqual(toPixels([500, 250, 600, 400], { w: 2000, h: 1000 }), [500, 500, 800, 600]);
  assert.deepEqual(toPixels([600, 400, 500, 250], { w: 2000, h: 1000 }), [500, 500, 800, 600], 'corners in the wrong order are put right');
  assert.deepEqual(toPixels([-10, 0, 1010, 1000], { w: 640, h: 480 }), [0, 0, 640, 480], 'clipped to the photo');
  assert.equal(toPixels([1, 2, 3], { w: 640, h: 480 }), null);
  const fetchFn = async () => reply(seen({
    car_box: [100, 50, 900, 950], obstruction: 'a traffic cone',
    watermark: { present: true, text: 'JU Aichi', box: [0, 850, 80, 1000] },
    plates: [{ box: [500, 250, 600, 400], readable: true, masked: false }, { box: [700, 700, 740, 760], readable: false, masked: true }],
    vin: [{ box: [100, 100, 120, 300], readable: true }],
  }));
  const r = await inspectPhoto(photo(), { fetchFn });
  assert.deepEqual(r.carBox, [100, 100, 1900, 900]);
  assert.equal(r.obstruction, 'a traffic cone');
  assert.deepEqual(r.watermark, { present: true, text: 'JU Aichi', box: [1700, 0, 2000, 80] });
  assert.deepEqual(r.plates, [{ box: [500, 500, 800, 600], readable: true, masked: false }, { box: [1400, 700, 1520, 740], readable: false, masked: true }]);
  assert.deepEqual(r.vin, [{ box: [200, 100, 600, 120], readable: true }]);
});

test('inspect: the answer is kept beside the photo, so the same photo is never paid for twice', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  let calls = 0;
  const fetchFn = async () => { calls++; return reply(seen({ plates: [{ box: [500, 250, 600, 400], readable: true, masked: false }] })); };
  const file = photo();
  const a = await inspectPhoto(file, { fetchFn });
  const b = await inspectPhoto(file, { fetchFn });
  assert.equal(calls, 1);
  assert.deepEqual(b, a);
  const cached = fs.readdirSync(dir).filter((f) => /^lot\.inspect-[0-9a-f]+\.json$/.test(f));
  assert.equal(cached.length, 1);
  await inspectPhoto(photo('lot.jpg', 2000, 1000, 7), { fetchFn });
  assert.equal(calls, 2, 'a changed photo is looked at again');
});

test('inspect: a real rate limit waits as long as Google asks (at most a minute), and tries at most twice more', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  const waits = [];
  let calls = 0;
  const sleep = async (ms) => { waits.push(ms); };
  const once = async () => (++calls === 1 ? answer(429, busy('3s')) : reply(seen()));
  await inspectPhoto(photo(), { fetchFn: once, sleep });
  assert.deepEqual(waits, [3000]);
  assert.equal(calls, 2);
  waits.length = 0; calls = 0;
  const always = async () => { calls++; return answer(429, busy('90s')); };
  await assert.rejects(inspectPhoto(photo('b.jpg'), { fetchFn: always, sleep }), /rate limit/);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [60000, 60000]);
});

test('inspect: a key whose project has no billing, or a bad key, fails at once in plain words', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  let calls = 0;
  const sleep = async () => { throw new Error('should not wait'); };
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => { calls++; return answer(429, noBilling); }, sleep }), (e) => e.name === 'UserError' && /billing/.test(e.message));
  assert.equal(calls, 1);
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => answer(400, { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }) }), (e) => e.name === 'UserError' && /not valid/.test(e.message));
});

test('inspect: no key means no request; a failed or unreadable answer throws, so callers fail closed', async () => {
  let called = false;
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => { called = true; } }), /Gemini API key/);
  assert.equal(called, false);
  writeSecrets({ gemini: { apiKey: 'k' } });
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => answer(500, { error: { message: 'internal' } }), sleep: async () => {} }), /HTTP 500/);
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => answer(200, { candidates: [{ content: { parts: [{ text: 'not json' }] } }] }) }), /not valid JSON/);
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => answer(200, { promptFeedback: { blockReason: 'SAFETY' } }) }), /SAFETY/);
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => reply({ view: 'exterior_side' }) }), /plates/);
  await assert.rejects(inspectPhoto(photo(), { fetchFn: async () => { throw new TypeError('fetch failed'); } }), /fetch failed/);
});

test('gemini-json: the budget meter is asked before every request, retries included; a spent budget stops it before sending', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  const taken = [];
  let calls = 0;
  const meter = { take: (what) => { taken.push(what); } };
  const fetchFn = async () => (++calls === 1 ? answer(429, busy('1s')) : reply({ ok: true }));
  const r = await generateJson({ model: 'm', prompt: 'p', images: [{ buffer: Buffer.from('x'), mime: 'image/png' }], schema: { type: 'OBJECT' } }, { fetchFn, meter, sleep: async () => {} });
  assert.deepEqual(r.data, { ok: true });
  assert.deepEqual(r.usage, { promptTokens: 1300, outputTokens: 90, totalTokens: 1390 });
  assert.deepEqual(taken, ['gemini', 'gemini']);
  calls = 0;
  const spent = { take: () => { throw new Error('Gemini budget spent for this slot'); } };
  await assert.rejects(generateJson({ model: 'm', prompt: 'p', schema: {} }, { fetchFn, meter: spent }), /budget spent/);
  assert.equal(calls, 0);
});

test('verifyRedaction: its own strict prompt on the redacted photo; any readable plate or VIN counts as readable', async () => {
  writeSecrets({ gemini: { apiKey: 'k' } });
  const bodies = [];
  const ask = (data) => async (url, init) => { bodies.push(JSON.parse(init.body)); return reply(data); };
  const file = photo('lot.redacted-abc.jpg');
  const clean = await verifyRedaction(file, { fetchFn: ask({ readable: false, plates: [{ box: [500, 250, 600, 400], readable: false }], vin: [] }) });
  assert.equal(bodies[0].contents[0].parts[0].text, VERIFY_PROMPT);
  assert.notEqual(VERIFY_PROMPT, INSPECT_PROMPT);
  assert.match(VERIFY_PROMPT, /any character/i);
  assert.ok(bodies[0].generationConfig.responseSchema.properties.readable);
  assert.deepEqual(clean, { readable: false, plates: [{ box: [500, 500, 800, 600], readable: false }], vin: [], model: privacySettings().gemini.model });
  const slip = await verifyRedaction(photo('other.redacted-abc.jpg'), { fetchFn: ask({ readable: false, plates: [], vin: [{ box: [0, 0, 10, 10], readable: true }] }) });
  assert.equal(slip.readable, true, 'one readable VIN is enough, whatever the summary says');
});
