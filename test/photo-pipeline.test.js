import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preparePhoto, bestPhoto } from '../lib/vision/photo-pipeline.js';

const GOOD_Q = { score: 82, pass: true, metrics: {}, reasons: [] };
const EXT = { view: 'exterior_front_three_quarter', carFullyVisible: true, watermark: { present: false }, plates: [], vin: [], model: 'gemini-test' };

// Stub dependencies that record what was called, so tests can check that cheap gates run before paid ones.
function deps(over = {}) {
  const calls = [];
  const d = {
    calls,
    cachePhoto: async (url) => { calls.push(['download', url]); return { file: `/c/${url.split('/').pop()}.jpg`, w: 1024, h: 768 }; },
    assessPhoto: async (file) => { calls.push(['quality', file]); return GOOD_Q; },
    detectLabel: async (file) => { calls.push(['label', file]); return null; },
    inspectPhoto: async (file) => { calls.push(['inspect', file]); return EXT; },
    protectPhoto: async (file) => { calls.push(['protect', file]); return { ok: true, file: file.replace('.jpg', '.redacted.jpg'), regions: [{ pts: [[1, 1], [2, 1], [2, 2], [1, 2]] }], evidence: { rounds: 1 } }; },
    enhancePhoto: null,
    ...over,
  };
  return d;
}
const ids = (d) => d.calls.map((c) => c[0]);

test('pipeline: a good auction photo without a watermark passes with full evidence', async () => {
  const d = deps();
  const r = await preparePhoto({ url: 'https://p/1', source: 'auction', house: 'CAA Chubu', role: 'hero' }, { deps: d });
  assert.equal(r.ok, true);
  assert.equal(r.photo.file, '/c/1.redacted.jpg');
  assert.equal(r.photo.raw, '/c/1.jpg');
  assert.equal(r.photo.privacy.verified, true);
  assert.deepEqual(r.photo.rights, { allowed: true, source: 'auction', house: 'CAA Chubu', watermark: false, checkedBy: ['gemini-test', 'label-detector'] });
  assert.equal(r.photo.quality.pass, true);
  assert.equal(r.photo.inspection.view, 'exterior_front_three_quarter');
  assert.deepEqual(ids(d), ['download', 'quality', 'label', 'inspect', 'protect']);
});

test('pipeline: an auction-house watermark rejects the photo (Jim, 10 Nov 2026); nothing is redacted or sent on', async () => {
  const d = deps({ inspectPhoto: async () => ({ ...EXT, watermark: { present: true, text: 'JU 愛知' } }) });
  const r = await preparePhoto({ url: 'https://p/2', source: 'auction', role: 'hero' }, { deps: d });
  assert.equal(r.ok, false);
  assert.match(r.reason, /watermark.*JU 愛知/);
  assert.ok(!ids(d).includes('protect'));
});

test('pipeline: the local label detector alone is enough to reject an auction photo', async () => {
  const d = deps({ detectLabel: async () => 'right' });
  const r = await preparePhoto({ url: 'https://p/3', source: 'auction', role: 'hero' }, { deps: d });
  assert.equal(r.ok, false);
  assert.match(r.reason, /label/);
  assert.ok(!ids(d).includes('inspect'), 'no Gemini call is spent on a photo already rejected');
});

test('pipeline: a label check that errors rejects the photo and says the check failed, not that a label was seen', async () => {
  const d = deps({ detectLabel: async () => { throw new Error('ENOENT fill.js'); } });
  const r = await preparePhoto({ url: 'https://p/3b', source: 'auction', role: 'hero' }, { deps: d });
  assert.equal(r.ok, false);
  assert.match(r.reason, /label check failed.*ENOENT/);
});

test('pipeline: Carbarn\'s own yard photos are rights-safe and skip the watermark checks', async () => {
  const d = deps({ inspectPhoto: async () => ({ ...EXT, watermark: { present: true, text: 'CARBARN' } }) });
  const r = await preparePhoto({ url: 'https://p/4', source: 'own', role: 'hero' }, { deps: d });
  assert.equal(r.ok, true);
  assert.equal(r.photo.rights.source, 'own');
  assert.ok(!ids(d).includes('label'));
});

test('pipeline: a blurry photo is rejected before any paid call', async () => {
  const d = deps({ assessPhoto: async () => ({ score: 20, pass: false, reasons: ['Out of focus: sharpness 30 (needs 120)'] }) });
  const r = await preparePhoto({ url: 'https://p/5', source: 'auction', role: 'hero' }, { deps: d });
  assert.equal(r.ok, false);
  assert.match(r.reason, /Out of focus/);
  assert.deepEqual(ids(d), ['download'], 'nothing after the quality gate ran: no label check, no Gemini, no redaction');
});

test('pipeline: an inspection failure fails closed', async () => {
  const d = deps({ inspectPhoto: async () => { throw new Error('Gemini answered HTTP 500'); } });
  const r = await preparePhoto({ url: 'https://p/6', source: 'own', role: 'hero' }, { deps: d });
  assert.equal(r.ok, false);
  assert.match(r.reason, /could not be inspected.*500/);
});

test('pipeline: the hero must be the outside of the whole car; a gallery picture may be the interior', async () => {
  const inside = deps({ inspectPhoto: async () => ({ ...EXT, view: 'interior' }) });
  assert.equal((await preparePhoto({ url: 'https://p/7', source: 'own', role: 'hero' }, { deps: inside })).ok, false);
  assert.equal((await preparePhoto({ url: 'https://p/7', source: 'own', role: 'gallery' }, { deps: deps({ inspectPhoto: async () => ({ ...EXT, view: 'interior' }) }) })).ok, true);
  const cut = deps({ inspectPhoto: async () => ({ ...EXT, carFullyVisible: false }) });
  assert.match((await preparePhoto({ url: 'https://p/8', source: 'own', role: 'hero' }, { deps: cut })).reason, /cut off/);
  const doc = deps({ inspectPhoto: async () => ({ ...EXT, view: 'document' }) });
  assert.equal((await preparePhoto({ url: 'https://p/9', source: 'own', role: 'gallery' }, { deps: doc })).ok, false);
});

test('pipeline: a plate that cannot be redacted and verified rejects the photo', async () => {
  const d = deps({ protectPhoto: async () => ({ ok: false, reason: 'a plate was still readable after two rounds' }) });
  const r = await preparePhoto({ url: 'https://p/10', source: 'own', role: 'hero' }, { deps: d });
  assert.equal(r.ok, false);
  assert.match(r.reason, /still readable/);
});

test('pipeline: a soft photo is sharpened only when the result is still the same photo and the plates stay unreadable', async () => {
  const soft = { cachePhoto: async () => ({ file: '/c/s.jpg', w: 640, h: 480 }) };
  const enhance = async (file) => ({ file: file.replace('.jpg', '.2k.jpg'), w: 1856, h: 1392, model: 'nano' });
  const good = deps({ ...soft, enhancePhoto: enhance, compareImages: async () => 0.93, verifyRedaction: async () => ({ readable: false }) });
  const r1 = await preparePhoto({ url: 'https://p/s', source: 'auction', role: 'hero' }, { deps: good, settings: { sharpen: 'auto', belowWidth: 1000, minSsim: 0.8 } });
  assert.equal(r1.photo.file, '/c/s.redacted.2k.jpg');
  assert.equal(r1.photo.enhanced.verified, true);
  assert.equal(r1.photo.enhanced.ssim, 0.93);

  const changed = deps({ ...soft, enhancePhoto: enhance, compareImages: async () => 0.6, verifyRedaction: async () => ({ readable: false }) });
  const r2 = await preparePhoto({ url: 'https://p/s', source: 'auction', role: 'hero' }, { deps: changed, settings: { sharpen: 'auto', belowWidth: 1000, minSsim: 0.8 } });
  assert.equal(r2.ok, true);
  assert.equal(r2.photo.file, '/c/s.redacted.jpg', 'the original redacted photo is kept');
  assert.match(r2.photo.notes.join(' '), /changed the photo/);

  const plate = deps({ ...soft, enhancePhoto: enhance, compareImages: async () => 0.95, verifyRedaction: async () => ({ readable: true }) });
  const r3 = await preparePhoto({ url: 'https://p/s', source: 'auction', role: 'hero' }, { deps: plate, settings: { sharpen: 'auto', belowWidth: 1000, minSsim: 0.8 } });
  assert.equal(r3.photo.file, '/c/s.redacted.jpg');
  assert.match(r3.photo.notes.join(' '), /plate/);
});

test('bestPhoto: tries photos in order until one passes, and says why each failed when none does', async () => {
  const views = { 'https://p/a': 'interior', 'https://p/b': 'exterior_side', 'https://p/c': 'exterior_rear' };
  const d = deps({ inspectPhoto: async (file) => ({ ...EXT, view: views[`https://p/${file.split('/').pop().replace('.jpg', '')}`] }) });
  const r = await bestPhoto(['https://p/a', 'https://p/b', 'https://p/c'], { source: 'own', role: 'hero' }, { deps: d });
  assert.equal(r.photo.url, 'https://p/b');
  assert.equal(r.photo.index, 1);

  const none = deps({ inspectPhoto: async () => ({ ...EXT, view: 'interior' }) });
  const r2 = await bestPhoto(['https://p/a', 'https://p/b'], { source: 'own', role: 'hero', maxTries: 2 }, { deps: none });
  assert.equal(r2.photo, undefined);
  assert.match(r2.reason, /photo 1: .*interior.*photo 2: /);
});

test('bestPhoto: maxTries limits how many photos are tried', async () => {
  const d = deps({ assessPhoto: async () => ({ pass: false, score: 10, reasons: ['blur'] }) });
  await bestPhoto(['https://p/1', 'https://p/2', 'https://p/3', 'https://p/4'], { source: 'own', role: 'hero', maxTries: 2 }, { deps: d });
  assert.equal(d.calls.filter((c) => c[0] === 'download').length, 2);
});
