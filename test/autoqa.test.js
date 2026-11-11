import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-autoqa-'));
process.env.CE_DATA = tmp;
const { autoQA, WARN_POLICY } = await import('../lib/autoqa.js');
const { DESIGN } = await import('../lib/build.js');

// A post as the autopilot builds it: every photo carries its evidence.
function post(over = {}) {
  const photo = (i) => ({ file: `x${i}.jpg`, source: 'auction', quality: { pass: true, score: 80 },
    inspection: { view: 'exterior_front_three_quarter', carFullyVisible: true, watermark: { present: false } },
    privacy: { verified: true, regions: [] }, rights: { allowed: true, source: 'auction', watermark: false } });
  return {
    id: 'p', market: 'ie', topic: 'live-lots', plannedFor: '2026-11-16', status: 'draft', version: 1, design: DESIGN, claims: ['hybrid'],
    params: { category: 'hybrid' },
    cards: [0, 1, 2, 3].map((i) => ({ kind: 'lot', template: 'lot-card', photo: photo(i), platesChecked: true, render: { side: 'right', overflow: [], igOverflow: [] },
      facts: { id: `L${i}`, auctionDate: '2026-11-18', url: `https://www.carbarn.ie/live-auction/x/x/x/L${i}` } })),
    caption: { a: 'A', b: 'B', chosen: 'a', selection: { candidateId: 'efficiency-1', valid: true, score: 0.8 },
      platforms: { facebook: 'Hybrids 👉 carbarn.ie/live-auction/hybrid', instagram: 'Hybrids 👉 carbarn.ie/live-auction/hybrid' } },
    ...over,
  };
}

const okImages = () => ({ square: { w: 1080, h: 1080 }, ig: { w: 1080, h: 1440 } });
function ctx(over = {}) {
  return {
    runQA: async () => [],
    imageInfo: async () => okImages(),
    checkLink: async () => 200,
    blocked: new Set(),
    schedule: { publishAt: new Date('2026-11-16T19:00:00Z'), notAfter: new Date('2026-11-18T00:00:00Z') },
    minCards: 3,
    ...over,
  };
}
const failed = (r) => r.checks.filter((c) => c.result === 'fail').map((c) => c.id);

test('autoqa: a post with full evidence passes every gate', async () => {
  const r = await autoQA(post(), ctx());
  assert.deepEqual(failed(r), []);
  assert.equal(r.passed, true);
  for (const id of ['facts', 'privacy', 'rights', 'quality', 'hero-view', 'category-window', 'caption', 'images', 'links', 'auction-timing', 'design'])
    assert.ok(r.checks.some((c) => c.id === id), `missing check ${id}`);
});

test('autoqa: any blocking flag from the classic checks fails', async () => {
  const r = await autoQA(post(), ctx({ runQA: async () => [{ id: 'lot-gone', severity: 'error', message: 'Lot L1 is no longer listed', card: 1 }] }));
  assert.equal(r.passed, false);
  assert.deepEqual(failed(r), ['facts']);
});

test('autoqa: warnings that used to need a person are either backed by evidence or fail', async () => {
  // auction-photo and low-res are answered by the rights and quality evidence: no failure.
  const fine = await autoQA(post(), ctx({ runQA: async () => [{ id: 'auction-photo', severity: 'warn' }, { id: 'low-res', severity: 'warn', card: 0 }] }));
  assert.equal(fine.passed, true);
  // a suspect odometer, a US car of exactly 25 model years, a Cyprus car near the limit: no human to check, so they fail.
  for (const id of ['km-suspect', 'us-age', 'cy-age', 'duplicate-lot', 'spelling', 'hashtags', 'counts-stale']) {
    const r = await autoQA(post(), ctx({ runQA: async () => [{ id, severity: 'warn', card: 0, message: id }] }));
    assert.equal(r.passed, false, id);
  }
  // an unknown warning is treated as a failure, never waved through.
  assert.equal((await autoQA(post(), ctx({ runQA: async () => [{ id: 'something-new', severity: 'warn' }] }))).passed, false);
  assert.equal(WARN_POLICY['auction-photo'], 'evidence');
});

test('autoqa: unverified privacy, missing rights or a failed quality score each fail', async () => {
  const p1 = post(); p1.cards[2].photo.privacy.verified = false;
  assert.deepEqual(failed(await autoQA(p1, ctx())), ['privacy']);
  const p2 = post(); p2.cards[1].photo.rights = { allowed: false, reason: 'watermark' };
  assert.deepEqual(failed(await autoQA(p2, ctx())), ['rights']);
  const p3 = post(); delete p3.cards[0].photo.rights;
  assert.deepEqual(failed(await autoQA(p3, ctx())), ['rights']);
  const p4 = post(); p4.cards[3].photo.quality = { pass: false, reasons: ['Out of focus'] };
  assert.deepEqual(failed(await autoQA(p4, ctx())), ['quality']);
});

test('autoqa: the first picture must show the outside of the whole car', async () => {
  const p = post(); p.cards[0].photo.inspection.view = 'interior';
  assert.deepEqual(failed(await autoQA(p, ctx())), ['hero-view']);
  const q = post(); q.cards[0].photo.inspection.carFullyVisible = false;
  assert.deepEqual(failed(await autoQA(q, ctx())), ['hero-view']);
});

test('autoqa: a claim already used on the Page that week fails the category window', async () => {
  assert.deepEqual(failed(await autoQA(post(), ctx({ blocked: new Set(['hybrid']) }))), ['category-window']);
});

test('autoqa: a caption must have been selected, valid, for both platforms', async () => {
  const p = post(); delete p.caption.selection;
  assert.deepEqual(failed(await autoQA(p, ctx())), ['caption']);
  const q = post(); delete q.caption.platforms.instagram;
  assert.deepEqual(failed(await autoQA(q, ctx())), ['caption']);
});

test('autoqa: wrong picture sizes, overflow or a broken link fail', async () => {
  assert.deepEqual(failed(await autoQA(post(), ctx({ imageInfo: async () => ({ square: { w: 1080, h: 1080 }, ig: { w: 1080, h: 1350 } }) }))), ['images']);
  assert.deepEqual(failed(await autoQA(post(), ctx({ imageInfo: async () => null }))), ['images']);
  const p = post(); p.cards[1].render.igOverflow = ['model'];
  assert.deepEqual(failed(await autoQA(p, ctx())), ['images']);
  assert.deepEqual(failed(await autoQA(post(), ctx({ checkLink: async () => 404 }))), ['links']);
});

test('autoqa: a post due out after its first lot goes under the hammer fails', async () => {
  const late = ctx({ schedule: { publishAt: new Date('2026-11-17T23:00:00Z'), notAfter: new Date('2026-11-18T00:00:00Z') } });
  assert.deepEqual(failed(await autoQA(post(), late)), ['auction-timing']);
});

test('autoqa: too few cards or an outdated card design fail', async () => {
  const p = post(); p.cards = p.cards.slice(0, 2);
  assert.ok(failed(await autoQA(p, ctx())).includes('cards'));
  assert.deepEqual(failed(await autoQA(post({ design: DESIGN - 1 }), ctx())), ['design']);
});

test('autoqa: navy bands on Instagram are reported with the reason, never blocking; a drawn hall on every card passes', async () => {
  const navy = await autoQA(post({ flags: [{ id: 'hall-off', severity: 'info', message: 'The Instagram pictures have navy bands, not a hall drawn by Gemini, because there is no Gemini key on this machine.' }] }), ctx());
  const c = navy.checks.find((x) => x.id === 'instagram-hall');
  assert.equal(c.result, 'warn');
  assert.match(c.message, /^Instagram card 1, 2, 3, 4 have navy bands, not a hall drawn by Gemini\. .*no Gemini key on this machine/);
  assert.equal(navy.passed, true, 'a warning never blocks the post');
  const drawn = post();
  drawn.cards.forEach((card) => (card.render.igHall = true));
  assert.equal((await autoQA(drawn, ctx())).checks.find((x) => x.id === 'instagram-hall').result, 'pass');
});
