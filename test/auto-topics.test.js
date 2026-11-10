import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-auto-'));
process.env.CE_SECRETS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-sec-')), 'secrets.json');
const { parseCategory, parseStockList } = await import('../lib/sources/carbarn.js');
const { market } = await import('../lib/markets.js');
const { buildPost } = await import('../lib/build.js');
const { pickLots, scoreLot } = await import('../lib/pick.js');
const { classifyVehicle } = await import('../lib/taxonomy.js');

beforeEach(() => { process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-auto-')); });

const lots = parseCategory(fs.readFileSync(new URL('./fixtures/category.rsc', import.meta.url), 'utf8'), market('uk')).lots;
// The saved stock page has no Irish prices; give each car one so it can be posted.
const stock = parseStockList(fs.readFileSync(new URL('./fixtures/stock-list.rsc', import.meta.url), 'utf8'), market('ie'))
  .map((s) => ({ ...s, price: s.price || { amount: 9000, currency: 'EUR' } }));

// A prepared photo as the photo pipeline returns it.
const prepared = (url, extra = {}) => ({ url, file: path.join(process.env.CE_DATA, 'r.jpg'), raw: path.join(process.env.CE_DATA, 'p.jpg'), w: 1024, h: 768,
  source: 'auction', quality: { pass: true, score: 80 }, inspection: { view: 'exterior_side', carFullyVisible: true },
  privacy: { verified: true, regions: [] }, rights: { allowed: true, source: extra.source || 'auction', watermark: false }, ...extra });

function deps({ list = lots, photoOk = () => true, blocked = new Set(), stockList = stock } = {}) {
  const tried = [];
  return {
    tried,
    source: {
      getCategory: async (m, slug, { date, page } = {}) => ({ count: list.length, lots: page > 1 ? [] : list.filter((l) => !date || l.auctionDate === date) }),
      getCategoryCounts: async (m, slug, dates) => ({ total: 6509, byDate: Object.fromEntries(dates.map((d) => [d, 3236])), fetchedAt: new Date().toISOString() }),
      getLot: async (m, id) => ({ ...list.find((l) => l.id === id), sellingPoints: 'Smart Key, Seat Heater' }),
      getStockList: async () => stockList,
    },
    cachePhoto: async () => ({ file: path.join(process.env.CE_DATA, 'p.jpg'), w: 1600, h: 1200 }),
    renderCard: async (card, out) => { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, 'png'); return { overflow: [], photo: { w: 1024, h: 768 }, side: 'right' }; },
    enhancePhoto: async () => { throw new Error('build.js must not sharpen on its own in autonomous mode'); },
    auto: {
      blocked,
      lotPhoto: async (lot) => { tried.push(lot.id); return photoOk(lot) ? { photo: prepared(`u/${lot.id}`) } : { reason: 'auction-house watermark' }; },
      yardSet: async (s) => ({ hero: prepared(`y/${s.slug}/0`, { source: 'own' }), gallery: [1, 2, 3].map((k) => prepared(`y/${s.slug}/${k}`, { source: 'own', inspection: { view: 'interior' } })) }),
      infoPhoto: async (s) => ({ photo: prepared(`y/${s.slug}/0`, { source: 'own' }) }),
    },
    writeCaption: (post) => ({ a: 'A', b: 'B', chosen: 'a', selection: { candidateId: 'test', valid: true }, platforms: { facebook: 'F', instagram: 'I' } }),
  };
}

test('auto: strict eligibility drops suspect odometers, US cars of exactly 25 model years and Cyprus cars near the limit', () => {
  const base = { id: '1', make: 'TOYOTA', model: 'X', grade: '4.5', photos: ['a', 'b', 'c'], auctionHouse: 'CAA Tokyo', odometerKm: 50000 };
  const now = 2026;
  assert.ok(scoreLot({ ...base, year: 2015, odometerKm: 1000 }, { strict: true, market: market('ie'), year: now }) < 0);
  assert.ok(scoreLot({ ...base, year: 2015, odometerKm: 1000 }, { market: market('ie'), year: now }) >= 0, 'only strict mode excludes it');
  assert.ok(scoreLot({ ...base, year: 2001 }, { strict: true, market: market('us'), year: now }) < 0);
  assert.ok(scoreLot({ ...base, year: 2000 }, { strict: true, market: market('us'), year: now }) >= 0);
  assert.ok(scoreLot({ ...base, year: 2022 }, { strict: true, market: market('cy'), year: now }) < 0);
  assert.ok(scoreLot({ ...base, year: 2023 }, { strict: true, market: market('cy'), year: now }) >= 0);
});

test('auto: a blocked category may appear on at most one car of the post', () => {
  const syn = (id, model, fuel) => ({ id, make: 'TOYOTA', model, grade: '5', fuel, engineCc: 1800, photos: ['a', 'b', 'c'], auctionHouse: 'CAA', year: 2024, odometerKm: 9000 });
  const pool = [syn('1', 'PRIUS', 'Hybrid'), syn('2', 'AQUA', 'Hybrid'), syn('3', 'CROWN', 'Hybrid'), syn('4', 'CAMRY', 'Petrol'), syn('5', 'RAV4', 'Petrol'), syn('6', 'NOAH', 'Petrol')];
  const picked = pickLots(pool, 4, { blocked: new Set(['hybrid']), facetsOf: classifyVehicle });
  assert.equal(picked.length, 4);
  assert.ok(picked.filter((l) => l.fuel === 'Hybrid').length <= 1, picked.map((l) => l.model).join());
});

test('auto: live lots skip cars whose photos fail and fill the post from the next candidates', async () => {
  const d = deps({ photoOk: (lot) => Number(lot.id) % 2 === 0 });
  const post = await buildPost({ market: 'uk', topic: 'live-lots', params: { category: 'kei-cars' }, plannedFor: '2026-11-02' }, d);
  assert.equal(post.cards.length, 4);
  assert.ok(post.cards.every((c) => Number(c.facts.id) % 2 === 0));
  assert.ok(d.tried.length > 4, 'more candidates were tried than kept');
  assert.ok(post.autoRejects.some((r) => /watermark/.test(r.reason)));
  for (const c of post.cards) {
    assert.equal(c.photo.privacy.verified, true);
    assert.equal(c.platesChecked, true, 'verified redaction stands in for the manual tick');
    assert.deepEqual(c.blur, []);
    assert.ok(c.facets.body);
  }
  assert.deepEqual(post.claims, ['kei']);
  assert.equal(post.caption.selection.candidateId, 'test');
});

test('auto: when too few cars have usable photos the post has fewer cards (the autopilot decides what to do)', async () => {
  const d = deps({ photoOk: (lot) => lot.id === lots[0].id || lot.id === lots[1].id });
  const post = await buildPost({ market: 'uk', topic: 'live-lots', params: { category: 'kei-cars' }, plannedFor: '2026-11-02' }, d);
  assert.ok(post.cards.length <= 2);
});

test('auto: no usable photo at all is a readable error, not a post', async () => {
  await assert.rejects(buildPost({ market: 'uk', topic: 'live-lots', params: { category: 'kei-cars' }, plannedFor: '2026-11-02' }, deps({ photoOk: () => false })), /No car in .* has a photo that passed/);
});

test('auto: a stock spotlight skips a car whose category is blocked this week', async () => {
  const first = stock.find((s) => s.ownPhotos.length && s.price && s.status === 'LIVE');
  const blocked = new Set([classifyVehicle(first).body]);
  const post = await buildPost({ market: 'ie', topic: 'stock-spotlight', params: {}, plannedFor: '2026-11-04' }, deps({ blocked }));
  assert.ok(!post.claims.some((c) => blocked.has(c)), post.claims.join());
  assert.equal(post.cards[0].photo.rights.source, 'own');
  assert.ok(post.cards.length >= 2);
});

test('auto: info posts use prepared yard photos with their evidence', async () => {
  const post = await buildPost({ market: 'ie', topic: 'market-fact', params: {}, plannedFor: '2026-11-04' }, deps());
  assert.equal(post.cards[0].photo.privacy.verified, true);
  assert.deepEqual(post.claims, []);
});
