import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
process.env.CE_DATA = tmp('ce-handoff-data-');
process.env.BARNSTORM_OUTBOX = tmp('ce-handoff-out-');
process.env.BARNSTORM_INBOX = tmp('ce-handoff-in-');
delete process.env.BARNSTORM_HANDOFF_TOKEN;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const store = await import('../lib/store.js');
const { evaluateInPage, closeBrowser } = await import('../lib/render.js');
const { imageSize } = await import('../lib/photos.js');
const { cardImage } = await import('../lib/build.js');
const { writePackage, retractPackage, readManifest, listPackages, outboxRoot } = await import('../lib/handoff/outbox.js');
const { validate } = await import('../lib/handoff/schema.js');
const { readInbox, inboxRoot } = await import('../lib/handoff/inbox.js');
const { createServer } = await import('../lib/api.js');
const routes = await import('../lib/handoff-routes.js');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const OUT = () => process.env.BARNSTORM_OUTBOX;
const INBOX = () => process.env.BARNSTORM_INBOX;

// ---- pictures: drawn once in Chrome, then copied into each test post's version folder
const drawn = new Map();
async function png(w, h, label) {
  const key = `${w}x${h}-${label}`;
  if (!drawn.has(key)) {
    const b64 = await evaluateInPage(({ w, h, label }) => {
      const c = Object.assign(document.createElement('canvas'), { width: w, height: h }), g = c.getContext('2d');
      const gr = g.createLinearGradient(0, 0, 0, h);
      gr.addColorStop(0, '#c9d1da'); gr.addColorStop(1, '#5d6976');
      g.fillStyle = gr; g.fillRect(0, 0, w, h);
      g.fillStyle = '#0b2a4a'; g.fillRect(0, h - 180, w, 180);
      g.fillStyle = '#ffffff'; g.font = 'bold 60px sans-serif'; g.fillText(label, 60, h - 70);
      return c.toDataURL('image/png').split(',')[1];
    }, { w, h, label });
    drawn.set(key, Buffer.from(b64, 'base64'));
  }
  return drawn.get(key);
}

function put(file, buf) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf); }

const photo = (n) => ({
  url: `https://photos.example.com/lot-${n}.jpg`, file: path.join(process.env.CE_DATA, `photo-${n}.jpg`), w: 1600, h: 1200, source: 'auction',
  rights: { allowed: true, source: 'auction', house: 'TAA Kantou', watermark: false, checkedBy: 'gemini+label-detector' },
  privacy: { verified: true, regions: [{ x: 40, y: 70, w: 12, h: 5 }], detectors: ['yolov9-plates', 'gemini'], checkedAt: '2026-11-11T08:00:00Z' },
});

const card = (n, make, model, year) => ({
  template: 'lot-card', kind: 'lot',
  facts: { id: String(2718460 + n), title: `${year} ${make} ${model}`, make, model, year, auctionDate: '2026-11-13', auctionHouse: 'TAA Kantou',
    odometerKm: 3000 * n, grade: '4.5', url: `https://www.carbarn.ie/live-auction/${make.toLowerCase()}/${model.toLowerCase()}/x/${2718460 + n}` },
  photo: photo(n), platesChecked: true,
  slots: { hook: `Hook number ${n} never in alt text`, model: `${year} ${make} ${model}`, km: '3,000 km', grade: '4.5', pill: 'LIVE AUCTION · FRI 13 NOV' },
});

const FB = 'Four hybrids at auction in Japan on Friday ⚡\n\n👉 carbarn.ie/live-auction/hybrid\n\n#CarbarnIreland #JapaneseImports #Hybrid';
const IG = 'Four hybrids at auction in Japan on Friday ⚡ Link in bio.\n\n#CarbarnIreland #JapaneseImports #Hybrid #ToyotaAqua';

let seq = 0;
async function makePost(extra = {}) {
  const id = extra.id || `2026-11-12-ie-live-lots-hybrid-t${++seq}`;
  const post = {
    id, market: 'ie', topic: 'live-lots', params: { category: 'hybrid' }, plannedFor: '2026-11-12', status: 'approved', version: 1, design: 10,
    cards: [card(1, 'TOYOTA', 'AQUA', 2021), card(2, 'HONDA', 'FIT', 2020)],
    caption: { a: FB, b: 'Short one', chosen: 'a', locked: false, platforms: { facebook: FB, instagram: IG },
      selection: { candidateId: 'auction-day#2', angle: 'auction-day', score: 0.81, reasoning: 'Strongest evidence', alternatives: [{ candidateId: 'efficiency#1', angle: 'efficiency', score: 0.74 }] } },
    claims: ['hybrid'], autopilot: { slotId: `slot-${id}`, budget: { geminiCalls: 14 } },
    ...extra,
  };
  for (let i = 0; i < post.cards.length; i++) {
    put(cardImage(post, i, post.version, 'square'), await png(1080, 1080, `Card ${i + 1}`));
    put(cardImage(post, i, post.version, 'ig'), await png(1080, 1440, `Card ${i + 1}`));
  }
  return post;
}

const opts = (extra = {}) => ({
  schedule: { publishAt: new Date('2026-11-12T19:00:00Z'), timezone: 'Europe/Dublin', notAfter: new Date('2026-11-13T00:00:00Z') },
  validation: { passed: true, checks: [{ id: 'facts', result: 'pass', severity: 'error', message: 'Every fact matches the listing' }] },
  generation: { plan: { slotId: 'ignored-when-post-has-one', score: 0.82 }, aiUsage: { geminiCalls: 14, estCostUsd: 0.06 } },
  ...extra,
});

const events = () => fs.readFileSync(path.join(OUT(), 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const pkgDir = (id) => path.join(OUT(), 'posts', id);

after(() => closeBrowser());

// ---------------------------------------------------------------- schema validator
test('schema: the validator checks types, required fields, patterns, formats and unknown fields', () => {
  const s = { type: 'object', required: ['a'], additionalProperties: false, properties: {
    a: { type: 'string', pattern: '^x' }, b: { type: ['integer', 'null'], minimum: 1 }, c: { type: 'string', format: 'date-time' },
    d: { type: 'array', minItems: 1, items: { enum: ['p', 'q'] } }, e: { const: 'k' } } };
  assert.equal(validate(s, { a: 'xy', b: null, c: '2026-11-12T19:00:00Z', d: ['p'], e: 'k' }).valid, true);
  const r = validate(s, { b: 0, c: '12 Nov', d: [], e: 'z', f: 1 });
  assert.equal(r.valid, false);
  for (const bit of ['a', 'b', 'c', 'd', 'e', 'f']) assert.ok(r.errors.some((x) => x.includes(bit)), `${bit}: ${r.errors.join(' | ')}`);
  assert.equal(validate(s, { a: 'yy' }).valid, false);
});

// ---------------------------------------------------------------- packages
let post1, first;
test('outbox: a complete package has every file, the right sizes and hashes, and a manifest valid against the schema', async () => {
  assert.equal(outboxRoot(), OUT());
  post1 = await makePost();
  first = await writePackage(post1, opts());
  const { manifest: m, dir, unchanged } = first;
  assert.equal(unchanged, false);
  assert.equal(dir, pkgDir(post1.id));
  const v = validate('manifest', m);
  assert.ok(v.valid, v.errors.join('\n'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')), m);
  assert.equal(m.schema, 'barnstorm.handoff.manifest');
  assert.equal(m.schema_version, '1.0.0');
  assert.equal(m.revision, 1);
  assert.equal(m.status, 'ready');
  assert.equal(m.ready_to_publish, true);
  assert.equal(m.idempotency_key, sha(`barnstorm|ie|2026-11-12|slot-${post1.id}`));
  assert.deepEqual(m.market, { key: 'ie', page_name: 'Carbarn Ireland', site: 'carbarn.ie', locale: 'en-IE', country: 'IE' });
  assert.deepEqual(m.schedule, { publish_at: '2026-11-12T19:00:00+00:00', publish_at_utc: '2026-11-12T19:00:00.000Z', timezone: 'Europe/Dublin',
    local_date: '2026-11-12', not_after_utc: '2026-11-13T00:00:00.000Z' });
  assert.equal(m.generation.engine, 'barnstorm');
  assert.equal(m.generation.plan.slot_id, `slot-${post1.id}`);
  assert.equal(m.generation.caption_selection.angle, 'auction-day');
  assert.equal(m.generation.caption_selection.runner_up.angle, 'efficiency');
  assert.equal(m.generation.ai_usage.gemini_calls, 14);
  assert.deepEqual(m.content.claims, ['hybrid']);
  assert.equal(m.content.collection.key, 'hybrid');
  assert.ok(m.links.some((l) => l.rel === 'listing' && l.url === 'https://www.carbarn.ie/live-auction/hybrid'));

  const [fb, ig] = m.targets;
  assert.equal(fb.platform, 'facebook');
  assert.equal(fb.caption, FB);
  assert.equal(ig.platform, 'instagram');
  assert.equal(ig.caption, IG);
  assert.deepEqual(ig.hashtags, ['#CarbarnIreland', '#JapaneseImports', '#Hybrid', '#ToyotaAqua']);
  const sizes = [[fb.media, 1080, 1080, 'image/png'], [ig.media, 1080, 1350, 'image/jpeg'], [ig.media_alternates['3x4'], 1080, 1440, 'image/png']];
  for (const [list, w, h, mime] of sizes) {
    assert.equal(list.length, 2);
    list.forEach((item, i) => {
      assert.equal(item.index, i + 1);
      assert.match(item.path, /^r1\//);
      const buf = fs.readFileSync(path.join(dir, item.path));
      assert.deepEqual(imageSize(buf), { w, h }, item.path);
      assert.deepEqual([item.width, item.height, item.mime, item.bytes, item.sha256], [w, h, mime, buf.length, sha(buf)], item.path);
      assert.match(item.alt_text, /2021 Toyota Aqua|2020 Honda Fit/);
      assert.doesNotMatch(item.alt_text, /Hook number/);
    });
  }
  assert.deepEqual([...fs.readFileSync(path.join(dir, ig.media[0].path)).subarray(0, 3)], [0xff, 0xd8, 0xff], 'the 4:5 file is a JPEG');
  // the Facebook squares and the 3:4 originals are the post's own pictures, byte for byte
  assert.equal(fb.media[0].sha256, sha(fs.readFileSync(cardImage(post1, 0, 1, 'square'))));
  assert.equal(ig.media_alternates['3x4'][1].sha256, sha(fs.readFileSync(cardImage(post1, 1, 1, 'ig'))));
  assert.equal(fs.readFileSync(path.join(dir, 'r1', 'caption-facebook.txt'), 'utf8'), FB);
  assert.equal(fs.readFileSync(path.join(dir, 'r1', 'caption-instagram.txt'), 'utf8'), IG);
  assert.match(fs.readFileSync(path.join(dir, 'r1', 'README.md'), 'utf8'), /Carbarn Ireland/);
  for (const f of m.files) assert.equal(sha(fs.readFileSync(path.join(dir, f.path))), f.sha256, f.path);
  assert.ok(m.files.some((f) => f.path === 'r1/README.md'));

  assert.equal(m.vehicles.length, 2);
  const car = m.vehicles[0];
  assert.deepEqual([car.ref, car.kind, car.year, car.make, car.model, car.grade, car.odometer_km, car.auction_date, car.card_index],
    ['2718461', 'auction-lot', 2021, 'Toyota', 'Aqua', '4.5', 3000, '2026-11-13', 1]);
  assert.deepEqual(car.image_provenance, { source: 'auction', source_url: 'https://photos.example.com/lot-1.jpg', auction_house: 'TAA Kantou',
    watermark_check: 'none-detected', checked_by: 'gemini+label-detector' });
  assert.deepEqual(car.privacy, { regions_redacted: 1, verified: true, detectors: ['yolov9-plates', 'gemini'] });

  assert.deepEqual(fs.readdirSync(dir).sort(), ['manifest.json', 'r1'], 'no staging folder or temp file is left');
  assert.deepEqual(events().map((e) => [e.post_id, e.revision, e.status, e.idempotency_key]), [[post1.id, 1, 'ready', m.idempotency_key]]);
  assert.ok(events()[0].ts);
});

test('outbox: refuses an unapproved post, failed validation, unverified privacy, disallowed rights, a missing or wrong-sized picture', async () => {
  const cases = [
    ['unapproved', async () => [await makePost({ status: 'draft' }), opts()], /approved/],
    ['validation', async () => [await makePost(), opts({ validation: { passed: false, checks: [{ id: 'lot-live', result: 'fail', message: 'Lot withdrawn' }] } })], /[Vv]alidation/],
    ['privacy', async () => { const p = await makePost(); p.cards[1].photo.privacy.verified = false; return [p, opts()]; }, /[Cc]ard 2.*privacy|privacy.*card 2/i],
    ['rights', async () => { const p = await makePost(); p.cards[0].photo.rights.allowed = false; return [p, opts()]; }, /[Cc]ard 1.*rights|rights.*card 1/i],
    ['caption', async () => { const p = await makePost(); p.caption = { a: '', b: '', chosen: 'a' }; return [p, opts()]; }, /caption/i],
    ['missing', async () => { const p = await makePost(); fs.rmSync(cardImage(p, 1, 1, 'ig')); return [p, opts()]; }, /[Cc]ard 2.*missing/],
    ['size', async () => { const p = await makePost(); put(cardImage(p, 0, 1, 'square'), await png(1000, 1000, 'Wrong')); return [p, opts()]; }, /[Cc]ard 1.*1000.?x.?1000|1000×1000/],
  ];
  for (const [name, make, re] of cases) {
    const [p, o] = await make();
    await assert.rejects(writePackage(p, o), (e) => {
      assert.ok(Array.isArray(e.reasons) && e.reasons.length, `${name}: reasons list`);
      assert.match(e.reasons.join(' | '), re, name);
      return true;
    }, name);
    assert.equal(fs.existsSync(pkgDir(p.id)), false, `${name}: nothing written`);
  }
});

test('outbox: a package refused by the schema check after its files were staged leaves no folder behind', async () => {
  const p = await makePost();
  p.cards[0].photo.rights.checkedBy = { not: 'a list or a line' };   // valid enough to stage, invalid in the manifest
  await assert.rejects(writePackage(p, opts()), (e) => /checked_by/.test(e.reasons.join(' ')));
  assert.equal(fs.existsSync(pkgDir(p.id)), false);
});

test('outbox: an unreadable manifest is never overwritten (revisions only go up)', async () => {
  const p = await makePost();
  put(path.join(pkgDir(p.id), 'manifest.json'), Buffer.from('{ half a manif'));
  put(path.join(pkgDir(p.id), 'r7', 'caption-facebook.txt'), Buffer.from('kept'));
  await assert.rejects(writePackage(p, opts()), (e) => /cannot be read/.test(e.reasons.join(' ')));
  assert.equal(fs.readFileSync(path.join(pkgDir(p.id), 'r7', 'caption-facebook.txt'), 'utf8'), 'kept');
  fs.rmSync(pkgDir(p.id), { recursive: true });
});

test('outbox: writing the same content again changes nothing', async () => {
  const before = fs.readFileSync(path.join(pkgDir(post1.id), 'manifest.json'), 'utf8');
  const again = await writePackage(post1, opts({ validation: { passed: true, checkedAt: '2026-11-12T10:00:00Z', checks: [] } }));
  assert.equal(again.unchanged, true);
  assert.equal(again.manifest.revision, 1);
  assert.equal(fs.readFileSync(path.join(pkgDir(post1.id), 'manifest.json'), 'utf8'), before);
  assert.equal(events().filter((e) => e.post_id === post1.id).length, 1);
});

test('outbox: a changed caption writes revision 2, keeps r1, swaps the manifest atomically and appends an event', async () => {
  const p = structuredClone(post1);
  p.caption.platforms.instagram = `${IG} #Hybrid4WD`;
  const r = await writePackage(p, opts());
  assert.equal(r.unchanged, false);
  assert.equal(r.manifest.revision, 2);
  assert.equal(r.manifest.idempotency_key, first.manifest.idempotency_key);
  assert.notEqual(r.manifest.content_hash, first.manifest.content_hash);
  assert.ok(r.manifest.targets.every((t) => t.media.every((x) => x.path.startsWith('r2/'))));
  const dir = pkgDir(post1.id);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['manifest.json', 'r1', 'r2']);
  assert.equal(fs.readFileSync(path.join(dir, 'r1', 'caption-instagram.txt'), 'utf8'), IG, 'r1 is kept as it was');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).revision, 2);
  assert.deepEqual(events().filter((e) => e.post_id === post1.id).map((e) => e.revision), [1, 2]);
  post1 = p;
});

test('outbox: a later publish time is a new revision too, so the publisher reschedules', async () => {
  const r = await writePackage(post1, opts({ schedule: { publishAt: new Date('2026-11-12T20:00:00Z'), timezone: 'Europe/Dublin', notAfter: new Date('2026-11-13T00:00:00Z') } }));
  assert.equal(r.manifest.revision, 3);
  assert.equal(r.manifest.schedule.publish_at, '2026-11-12T20:00:00+00:00');
});

test('outbox: retracting writes a not-ready manifest at the same revision, with the reason and an event', async () => {
  const m = await retractPackage(post1.id, 'Lot 2718461 was withdrawn from the auction');
  assert.equal(m.status, 'retracted');
  assert.equal(m.ready_to_publish, false);
  assert.equal(m.revision, 3);
  assert.match(m.status_reason, /withdrawn/);
  assert.ok(validate('manifest', m).valid, validate('manifest', m).errors.join('\n'));
  assert.deepEqual(readManifest(post1.id), m);
  const last = events().at(-1);
  assert.deepEqual([last.post_id, last.revision, last.status], [post1.id, 3, 'retracted']);
  await assert.rejects(retractPackage('2026-01-01-ie-none', 'x'), /No handoff package/);
});

test('outbox: index.json lists every package with its current status; listPackages filters by status and time', async () => {
  const p2 = await makePost();
  await writePackage(p2, opts());
  const index = JSON.parse(fs.readFileSync(path.join(OUT(), 'index.json'), 'utf8'));
  const byId = Object.fromEntries(index.packages.map((x) => [x.post_id, x]));
  assert.equal(byId[post1.id].status, 'retracted');
  assert.equal(byId[post1.id].revision, 3);
  assert.equal(byId[p2.id].status, 'ready');
  assert.equal(byId[p2.id].manifest, `posts/${p2.id}/manifest.json`);
  assert.deepEqual(listPackages({ status: 'ready' }).map((x) => x.post_id), [p2.id]);
  assert.deepEqual(listPackages({ status: 'retracted' }).map((x) => x.post_id), [post1.id]);
  assert.equal(listPackages({ since: new Date(Date.now() + 60e3).toISOString() }).length, 0);
  assert.equal(readManifest('../../etc'), null);
  // a retracted post that comes back is a new revision
  const back = await writePackage(post1, opts({ schedule: { publishAt: new Date('2026-11-12T20:00:00Z'), timezone: 'Europe/Dublin', notAfter: new Date('2026-11-13T00:00:00Z') } }));
  assert.deepEqual([back.unchanged, back.manifest.revision, back.manifest.status], [false, 4, 'ready']);
});

// ---------------------------------------------------------------- HTTP mirror
let server, base;
before(async () => {
  server = createServer({ deps: {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const get = async (url, headers = {}) => { const r = await fetch(base + url, { headers }); return { status: r.status, type: r.headers.get('content-type'), buf: Buffer.from(await r.arrayBuffer()) }; };
const json = (r) => JSON.parse(r.buf.toString('utf8'));
const post = async (url, body, headers = {}) => { const r = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

test('http: the handoff routes are registered with the rest of the API', () => {
  assert.match(fs.readFileSync(path.join(root, 'lib', 'routes.js'), 'utf8'), /import '\.\/handoff-routes\.js';/);
});

test('http: lists packages, returns a manifest and a file of a package, refuses anything outside it', async () => {
  const list = await get('/api/handoff/packages?status=ready');
  assert.equal(list.status, 200, list.buf.toString());
  assert.ok(json(list).packages.every((x) => x.status === 'ready'));
  assert.ok(json(list).packages.some((x) => x.post_id === post1.id));
  assert.equal((await get('/api/handoff/packages?status=nope')).status, 400);
  assert.equal((await get('/api/handoff/packages?since=yesterday')).status, 400);

  const man = await get(`/api/handoff/packages/${post1.id}`);
  assert.equal(man.status, 200);
  const m = json(man);
  assert.equal(m.revision, 4);
  assert.equal((await get('/api/handoff/packages/no-such-post')).status, 404);

  const item = m.targets[0].media[0];
  const f = await get(`/api/handoff/packages/${post1.id}/files/${item.path}`);
  assert.equal(f.status, 200);
  // Until api.js lets a handler answer with raw bytes, the mirror sends the file as base64 in JSON.
  const bytes = /json/.test(f.type) ? Buffer.from(json(f).data, 'base64') : f.buf;
  assert.equal(sha(bytes), item.sha256);
  if (/json/.test(f.type)) assert.equal(json(f).sha256, item.sha256);

  for (const bad of ['..%2F..%2F..%2Fpackage.json', 'r1%2F..%2F..%2Fother%2Fmanifest.json', '%2E%2E%2Fevents.jsonl', 'r1/..%5C..%5Cindex.json']) {
    const r = await get(`/api/handoff/packages/${post1.id}/files/${bad}`);
    assert.ok([400, 404].includes(r.status), `${bad}: ${r.status}`);
    assert.doesNotMatch(r.buf.toString(), /"packages"|post_id/, bad);
  }
  assert.equal((await get(`/api/handoff/packages/${post1.id}/files/r1/nope.png`)).status, 404);
});

test('http: a file handler given the response object streams the bytes itself', async () => {
  const m = readManifest(post1.id), item = m.targets[1].media[0];
  const sent = { head: null, body: null };
  const res = { headersSent: false, writeHead(s, h) { sent.head = [s, h]; this.headersSent = true; }, end(b) { sent.body = b; } };
  const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  await routes.serveFile({ m: [null, post1.id, item.path], req, res });
  assert.equal(sent.head[0], 200);
  assert.equal(sent.head[1]['content-type'], 'image/jpeg');
  assert.equal(sha(sent.body), item.sha256);
});

test('http: with BARNSTORM_HANDOFF_TOKEN set, every handoff route needs the bearer token; without it only this machine is served', async () => {
  process.env.BARNSTORM_HANDOFF_TOKEN = 's3cret-token';
  try {
    assert.equal((await get('/api/handoff/packages')).status, 401);
    assert.equal((await get('/api/handoff/packages', { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await get(`/api/handoff/packages/${post1.id}`)).status, 401);
    assert.equal((await post('/api/handoff/acks', {})).status, 401);
    assert.equal((await get('/api/handoff/packages', { authorization: 'Bearer s3cret-token' })).status, 200);
  } finally {
    delete process.env.BARNSTORM_HANDOFF_TOKEN;
  }
  assert.throws(() => routes.authorize({ headers: {}, socket: { remoteAddress: '203.0.113.9' } }), (e) => e.status === 403);
  assert.doesNotThrow(() => routes.authorize({ headers: {}, socket: { remoteAddress: '::1' } }));
  assert.doesNotThrow(() => routes.authorize({ headers: { authorization: 'Bearer t' }, socket: { remoteAddress: '203.0.113.9' } }, { BARNSTORM_HANDOFF_TOKEN: 't' }));
});

// ---------------------------------------------------------------- inbox
const drop = (kind, name, value) => put(path.join(INBOX(), kind, name), Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
const lines = (name) => { const f = path.join(store.dataDir(), 'handoff', name); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; };
const today = () => new Date().toISOString().slice(0, 10);

test('inbox: valid acks and metrics are appended and moved; invalid files are rejected with their errors', async () => {
  assert.equal(inboxRoot(), INBOX());
  const m = readManifest(post1.id);
  const ack = { post_id: post1.id, idempotency_key: m.idempotency_key, revision: m.revision, platform: 'facebook', status: 'published', remote_id: '1234567890_987', published_at: '2026-11-12T20:00:04Z' };
  drop('acks', 'a1.json', ack);
  drop('acks', 'bad.json', { post_id: post1.id, revision: 1, status: 'published' });
  drop('acks', 'broken.json', '{ not json');
  drop('acks', 'unknown.json', { ...ack, post_id: '2026-01-01-ie-unknown', platform: 'instagram' });
  const metric = (likes) => ({ post_id: post1.id, platform: 'instagram', collected_at: '2026-11-13T20:00:00Z', reach: 812, impressions: 1040, likes, comments: 3, shares: 2, saves: 9, clicks: null });
  drop('metrics', 'm1.json', [metric(41), { ...metric(41), platform: 'facebook', saves: null }]);
  drop('metrics', '.partial.json', metric(1));

  const r = readInbox();
  assert.equal(r.acks.length, 1);
  assert.equal(r.metrics.length, 2);
  assert.deepEqual(r.rejected.map((x) => x.file).sort(), ['bad.json', 'broken.json', 'unknown.json']);
  assert.ok(r.rejected.find((x) => x.file === 'bad.json').errors.some((e) => /idempotency_key|platform/.test(e)));
  assert.equal(lines('acks.jsonl').length, 1);
  assert.equal(lines('acks.jsonl')[0].remote_id, '1234567890_987');
  assert.equal(lines('metrics.jsonl').length, 2);
  assert.ok(fs.existsSync(path.join(INBOX(), 'processed', today(), 'a1.json')));
  assert.ok(fs.existsSync(path.join(INBOX(), 'processed', today(), 'm1.json')));
  assert.ok(fs.existsSync(path.join(INBOX(), 'rejected', 'bad.json')));
  assert.match(fs.readFileSync(path.join(INBOX(), 'rejected', 'bad.json.errors.txt'), 'utf8'), /platform/);
  assert.match(fs.readFileSync(path.join(INBOX(), 'rejected', 'unknown.json.errors.txt'), 'utf8'), /no handoff package/i);
  assert.deepEqual(fs.readdirSync(path.join(INBOX(), 'acks')), []);
  assert.deepEqual(fs.readdirSync(path.join(INBOX(), 'metrics')), ['.partial.json'], 'files still being written are left alone');
});

test('inbox: the same metrics sent twice are kept once', async () => {
  const again = { post_id: post1.id, platform: 'instagram', collected_at: '2026-11-13T20:00:00Z', reach: 812, impressions: 1040, likes: 41, comments: 3, shares: 2, saves: 9, clicks: null };
  drop('metrics', 'm2.json', again);
  const r = readInbox();
  assert.equal(r.metrics.length, 0);
  assert.equal(r.duplicates, 1);
  assert.equal(lines('metrics.jsonl').length, 2);
  assert.ok(fs.existsSync(path.join(INBOX(), 'processed', today(), 'm2.json')));
});

test('http: acks and metrics sent over HTTP are validated, then dropped into the inbox like a file', async () => {
  const m = readManifest(post1.id);
  const ok = await post('/api/handoff/acks', { post_id: post1.id, idempotency_key: m.idempotency_key, revision: m.revision, platform: 'instagram', status: 'scheduled', remote_id: 'job-77', published_at: '2026-11-12T20:00:00Z' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.accepted, 1);
  assert.match(ok.body.file, /^acks\/.+\.json$/);
  assert.ok(fs.existsSync(path.join(INBOX(), ok.body.file)));
  const bad = await post('/api/handoff/metrics', [{ post_id: post1.id, platform: 'tiktok', collected_at: 'later' }]);
  assert.equal(bad.status, 400);
  assert.ok(bad.body.errors.length);
  assert.equal(readInbox().acks.length, 1);
});

// ---------------------------------------------------------------- the sample in docs/
test('sample: the sample script writes a package whose manifest validates and whose files match their hashes', async () => {
  const out = tmp('ce-handoff-sample-');
  const env = { ...process.env, CE_DATA: tmp('ce-handoff-sample-data-') };
  await promisify(execFile)(process.execPath, [path.join(root, 'scripts', 'sample-handoff.js'), '--out', out], { env, timeout: 300000 });
  const index = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
  assert.equal(index.packages.length, 1);
  const dir = path.join(out, 'posts', index.packages[0].post_id);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const v = validate('manifest', m);
  assert.ok(v.valid, v.errors.join('\n'));
  for (const f of m.files) assert.equal(sha(fs.readFileSync(path.join(dir, f.path))), f.sha256, f.path);
  for (const [kind, schema] of [['acks', 'ack'], ['metrics', 'metrics']]) {
    for (const f of fs.readdirSync(path.join(out, 'inbox-examples', kind))) {
      const value = JSON.parse(fs.readFileSync(path.join(out, 'inbox-examples', kind, f), 'utf8'));
      for (const rec of [].concat(value)) assert.ok(validate(schema, rec).valid, `${kind}/${f}`);
    }
  }
  // and the copy kept in docs/ is valid too
  const docs = path.join(root, 'docs', 'samples', 'handoff');
  const kept = JSON.parse(fs.readFileSync(path.join(docs, 'index.json'), 'utf8')).packages[0];
  const km = JSON.parse(fs.readFileSync(path.join(docs, kept.manifest), 'utf8'));
  assert.ok(validate('manifest', km).valid, validate('manifest', km).errors.join('\n'));
});
