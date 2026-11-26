import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-autobuild-'));
const { buildSlot, scheduleFor, notAfterFor, autopilotConfig } = await import('../lib/autopilot/autobuild.js');

const slot = { id: '2026-11-23-ie-mon', market: 'ie', date: '2026-11-23', topic: 'live-lots', params: { category: 'suv' }, claims: ['suv-4wd'], score: 6.5 };

// A post as buildPost would return it for an option.
const fakePost = (opts, over = {}) => ({
  id: `p-${opts.topic}-${opts.params.category || 'x'}`, market: 'ie', topic: opts.topic, params: opts.params, plannedFor: opts.plannedFor, status: 'draft', version: 1,
  cards: Array.from({ length: opts.topic === 'live-lots' ? 4 : 1 }, (_, i) => ({ kind: 'lot', facets: { body: 'suv-4wd', powertrain: 'petrol', gearbox: 'auto' },
    facts: { id: `L${i}`, auctionDate: '2026-11-25', make: 'TOYOTA' } })),
  caption: { selection: { candidateId: 'c' }, platforms: { facebook: 'f', instagram: 'i' } }, ...over,
});

function deps(over = {}) {
  const log = { built: [], statuses: [], saved: [], packages: [], events: [] };
  return {
    log,
    entries: [],
    photoFns: () => ({}),
    writeCaption: () => ({}),
    buildPost: async (opts) => { log.built.push(`${opts.topic}:${opts.params.category || ''}`); return fakePost(opts); },
    autoQA: async () => ({ passed: true, checks: [{ id: 'facts', result: 'pass' }] }),
    setStatus: async (post, status, extra) => { log.statuses.push([post.id, status, extra.rejectReason]); return { ...post, status }; },
    savePost: async (p) => { log.saved.push(p); return p; },
    logEvent: (e) => log.events.push(e),
    writePackage: async (post, opts) => { log.packages.push({ post, opts }); return { dir: `/out/${post.id}`, manifest: { revision: 1 } }; },
    ...over,
  };
}

test('autobuild: the planned option is built, approved by the autopilot and handed off', async () => {
  const d = deps();
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.deepEqual(d.log.built, ['live-lots:suv']);
  const saved = d.log.saved[0];
  assert.equal(saved.status, 'approved');
  assert.equal(saved.approvedBy, 'autopilot');
  assert.equal(saved.autopilot.slotId, slot.id);
  assert.equal(saved.autopilot.publishAt, '2026-11-23T19:00:00.000Z');
  const p = d.log.packages[0].opts;
  assert.equal(p.validation.passed, true);
  assert.equal(p.schedule.timezone, 'Europe/Dublin');
  assert.equal(p.schedule.notAfter.toISOString(), '2026-11-25T00:00:00.000Z', '09:00 in Japan on the first auction day');
});

test('autobuild: the photo functions may be made asynchronously (the real ones load the pipeline first)', async () => {
  let seen = null;
  const d = deps({
    photoFns: async () => ({ lotPhoto: () => 'x', yardSet: () => 'y', infoPhoto: () => 'z' }),
    buildPost: async (opts, extra) => { seen = extra.auto; return fakePost(opts); },
  });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.equal(typeof seen.infoPhoto, 'function');
  assert.equal(typeof seen.lotPhoto, 'function');
  assert.ok(seen.blocked instanceof Set);
});

test('autobuild: a refused handoff sets the approved post aside (never left approved without a package) and tries the next option', async () => {
  let n = 0;
  const d = deps({
    writePackage: async (post) => {
      if (n++ === 0) { const e = new Error('Handoff refused: Manifest vehicles[0] is not valid'); e.name = 'HandoffRefused'; throw e; }
      return { dir: `/out/${post.id}`, manifest: { revision: 1 } };
    },
  });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.equal(d.log.statuses[0][1], 'rejected');
  assert.match(d.log.statuses[0][2], /handoff refused/i);
  assert.equal(r.attempts[0].outcome, 'rejected');
});

test('autobuild: a handoff that fails for another reason (a full disk) sets the post aside and fails the job, to be retried', async () => {
  const d = deps({ writePackage: async () => { throw new Error('ENOSPC: no space left on device'); } });
  await assert.rejects(buildSlot(slot, d), /ENOSPC/);
  assert.equal(d.log.statuses[0][1], 'rejected');
});

// Jim, 11 Nov 2026: a post with navy bands on Instagram is held until Gemini draws the hall, never posted with them.
const holdQA = async () => ({ passed: false, held: true, checks: [{ id: 'instagram-hall', result: 'hold',
  message: 'Instagram card 1 has navy bands, not a hall drawn by Gemini, so the post is held and tried again later. Over the rate limit.' }] });
const heldPost = () => fakePost({ topic: 'live-lots', params: { category: 'suv' }, plannedFor: slot.date });

test('autobuild: a post with navy bands on Instagram is held: kept as a draft, never approved or handed off, no other option tried', async () => {
  const d = deps({ autoQA: holdQA });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'held');
  assert.equal(r.postId, 'p-live-lots-suv');
  assert.match(r.reasons[0], /navy bands.*Over the rate limit/);
  assert.equal(r.attempts.at(-1).outcome, 'held');
  assert.deepEqual(d.log.built, ['live-lots:suv']);
  assert.deepEqual(d.log.statuses, [], 'not set aside');
  assert.equal(d.log.packages.length, 0);
  assert.ok(!d.log.saved.some((p) => p.status === 'approved'));
});

test('autobuild: a held post is tried first next time; once Gemini draws its halls it is handed off, and nothing new is built', async () => {
  const held = heldPost(), redrawn = [];
  const d = deps({
    entries: [{ id: held.id, postId: held.id, market: 'ie', date: slot.date, claims: ['suv-4wd'] }],   // its own claims never block it
    getPost: (id) => (id === held.id ? held : null),
    redrawHalls: async (p) => { redrawn.push(p.id); return { ...p, version: 2 }; },
  });
  const r = await buildSlot({ ...slot, heldPostId: held.id }, d);
  assert.equal(r.status, 'done');
  assert.equal(r.postId, held.id);
  assert.deepEqual(redrawn, [held.id]);
  assert.deepEqual(d.log.built, [], 'the held post is finished, not built again');
  assert.equal(d.log.saved[0].status, 'approved');
  assert.equal(d.log.packages[0].post.version, 2);
});

test('autobuild: a held post that still has navy bands stays held', async () => {
  const held = heldPost();
  const d = deps({ getPost: () => held, redrawHalls: async (p) => p, autoQA: holdQA });
  const r = await buildSlot({ ...slot, heldPostId: held.id }, d);
  assert.equal(r.status, 'held');
  assert.equal(r.postId, held.id);
  assert.deepEqual(d.log.built, []);
  assert.equal(d.log.packages.length, 0);
});

test('autobuild: a held post that fails another check is set aside, and the slot is built afresh', async () => {
  const held = heldPost();
  let n = 0;
  const d = deps({ getPost: () => held, redrawHalls: async (p) => p,
    autoQA: async () => (n++ === 0 ? { passed: false, checks: [{ id: 'facts', result: 'fail', message: 'lot L1 is no longer listed' }] } : { passed: true, checks: [] }) });
  const r = await buildSlot({ ...slot, heldPostId: held.id }, d);
  assert.equal(r.status, 'done');
  assert.deepEqual(d.log.statuses[0].slice(0, 2), [held.id, 'rejected']);
  assert.match(d.log.statuses[0][2], /no longer listed/);
  assert.deepEqual(d.log.built, ['live-lots:suv']);
});

test('autobuild: a failed option is set aside with its reason and the next option is tried', async () => {
  let n = 0;
  const d = deps({ autoQA: async () => (n++ === 0 ? { passed: false, checks: [{ id: 'privacy', result: 'fail', message: 'Plates not verified on card 2' }] } : { passed: true, checks: [] }) });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.equal(d.log.built.length, 2);
  assert.equal(d.log.statuses[0][1], 'rejected');
  assert.match(d.log.statuses[0][2], /privacy/);
  assert.equal(r.attempts[0].outcome, 'rejected');
});

test('autobuild: a post whose actual cars repeat a category used this week is set aside', async () => {
  const entries = [{ id: 'x', market: 'ie', date: '2026-11-20', claims: ['hybrid'] }];
  let first = true;
  const d = deps({
    entries,
    buildPost: async (opts) => {
      const p = fakePost(opts);
      if (first) { first = false; p.cards.forEach((c) => (c.facets.powertrain = 'hybrid')); }
      return p;
    },
  });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.match(d.log.statuses[0][2], /hybrid.*already posted/);
});

test('autobuild: too few cars with usable photos is not good enough for live lots', async () => {
  const d = deps({ buildPost: async (opts) => { const p = fakePost(opts); if (opts.topic === 'live-lots') p.cards = p.cards.slice(0, 2); return p; } });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.match(d.log.statuses[0][2], /only 2 car/);
});

test('autobuild: when nothing is safe the slot is skipped with every reason, and no package is written', async () => {
  const d = deps({ buildPost: async () => { const e = new Error('No car in X has a photo that passed the checks'); e.name = 'UserError'; throw e; } });
  const r = await buildSlot(slot, d, { cfg: { ...autopilotConfig(), infoFallback: false } });
  assert.equal(r.status, 'skipped');
  assert.equal(r.attempts.length, autopilotConfig().maxOptions);
  assert.ok(r.reasons.every((x) => /photo that passed/.test(x)));
  assert.equal(d.log.packages.length, 0);
});

test('autobuild: with the information fallback on, a slot with no safe vehicle post becomes a market fact', async () => {
  const built = [];
  const d = deps({ buildPost: async (opts) => { built.push(opts.topic); if (opts.topic !== 'market-fact') throw Object.assign(new Error('no lots'), { name: 'UserError' }); return { ...fakePost(opts), cards: [{ kind: 'info' }] }; } });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'done');
  assert.equal(built.at(-1), 'market-fact');
  assert.equal(d.log.saved[0].topic, 'market-fact');
});

test('autobuild: a spent budget stops the slot at once', async () => {
  const d = deps({ buildPost: async () => { const e = new Error('The gemini budget (60 calls) is spent'); e.name = 'BudgetError'; throw e; } });
  const r = await buildSlot(slot, d);
  assert.equal(r.status, 'skipped');
  assert.equal(r.attempts.length, 1);
  assert.equal(r.attempts[0].outcome, 'budget');
});

test('autobuild: posting times follow each Page\'s timezone; the US posts at noon New York', () => {
  assert.equal(scheduleFor({ market: 'us', date: '2026-11-23' }).publishAt.toISOString(), '2026-11-23T17:00:00.000Z');
  assert.equal(scheduleFor({ market: 'cy', date: '2026-11-23' }).publishAt.toISOString(), '2026-11-23T17:00:00.000Z');
  assert.equal(notAfterFor({ cards: [{ kind: 'info' }] }), null);
});
