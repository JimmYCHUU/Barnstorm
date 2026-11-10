import { test } from 'node:test';
import assert from 'node:assert/strict';
import { market } from '../lib/markets.js';
import { parseCategory, parseLot, parseRates } from '../lib/sources/carbarn.js';
import { soldRangeLabel } from '../lib/topics/stock.js';
import { makeLotCard } from '../lib/topics/lot-card.js';
import { runQA } from '../lib/qa.js';

// The site's own numbers for a 2025 Toyota Alphard Z on carbarn.ie, 10 Nov 2026: "Sold range ¥4.92M – ¥5.99M across 10 sales",
// shown as ≈ EUR 27,891 to ≈ EUR 33,935.
const vehicle = (o = {}) => ({ id: 2897738, make: 'TOYOTA', model: 'ALPHARD', modelCode: 'AGH40W', year: 2025, auctionDate: '2026-11-11',
  odometerKm: 1000, auctionGrade: '5', photos: ['https://photos.carbarn.com.au/pic/?system=auto&number=1'], soldRangeMinYen: 4920000, soldRangeMaxYen: 5986000, ...o });
const listing = (v, rates = '{"JPY":1,"USD":0.00632,"EUR":0.005669,"GBP":0.00473}') => `1:{"rates":${rates},"x":1}\n2:{"vehicle":${JSON.stringify(v)}}`;

test('price range: read from a listing page (rates based on the yen) in each Page\'s currency', () => {
  const ie = parseCategory(listing(vehicle()), market('ie')).lots[0];
  assert.deepEqual(ie.soldRange, { minYen: 4920000, maxYen: 5986000, currency: 'EUR', rate: 0.005669 });
  assert.equal(soldRangeLabel(ie.soldRange), '€27,900 – €33,900');
  assert.equal(soldRangeLabel(parseCategory(listing(vehicle()), market('uk')).lots[0].soldRange), '£23,300 – £28,300');
});

test('price range: a lot page (rates based on the dollar) gives the same range', () => {
  const page = listing(vehicle(), '{"USD":1,"EUR":0.896941,"JPY":158.23}');
  assert.equal(soldRangeLabel(parseLot(page, market('ie'), 2897738).soldRange), '€27,900 – €33,900');
  assert.deepEqual(parseRates(page), { USD: 1, EUR: 0.896941, JPY: 158.23 });
});

test('price range: none when the site shows no sales, or has no rate for the Page\'s currency', () => {
  assert.equal(parseCategory(listing(vehicle({ soldRangeMinYen: null, soldRangeMaxYen: null })), market('ie')).lots[0].soldRange, null);
  assert.equal(parseCategory(listing(vehicle(), '{"JPY":1,"USD":0.00632}'), market('ie')).lots[0].soldRange, null);
  assert.equal(soldRangeLabel(null), '');
  assert.equal(soldRangeLabel({ minYen: 1000000, maxYen: 1000000, currency: 'USD', rate: 0.00632 }), '$6,300', 'one figure when every sale was the same');
});

test('price range: the lot card carries it, and keeps it in its facts for the checks', async () => {
  const lot = parseCategory(listing(vehicle()), market('ie')).lots[0];
  const c = await makeLotCard(lot, market('ie'), 'family-7-seaters', { cachePhoto: async () => ({ file: 'p.jpg', w: 1024, h: 768 }) });
  assert.equal(c.slots.price, '€27,900 – €33,900');
  assert.deepEqual(c.facts.soldRange, lot.soldRange);
});

const range = { minYen: 4920000, maxYen: 5986000, currency: 'EUR', rate: 0.005669 };
const card = (slots = {}, facts = {}) => ({
  kind: 'lot', template: 'lot-card', photo: { source: 'own', w: 1024, h: 768 }, platesChecked: true, render: { overflow: [] },
  facts: { id: '2897738', make: 'TOYOTA', model: 'ALPHARD', year: 2025, odometerKm: 1000, grade: '5', auctionDate: '2026-11-11', soldRange: range, ...facts },
  slots: { hook: 'Lounge On Wheels', model: '2025 Toyota Alphard Z', km: '1,000 km', grade: '5', pill: 'LIVE AUCTION · WED 11 NOV', price: '€27,900 – €33,900', ...slots },
});
const post = (c) => ({ id: 'p', market: 'ie', topic: 'live-lots', plannedFor: '2026-11-10', cards: [c], caption: { a: 'x', chosen: 'a' }, counts: { fetchedAt: new Date().toISOString() } });
const ids = async (c, opts) => (await runQA(post(c), opts)).map((f) => f.id);

test('qa: the price range on a card must be the one the website gives', async () => {
  assert.ok(!(await ids(card())).includes('fact-mismatch'));
  const f = await runQA(post(card({ price: '€25,000 – €30,000' })));
  assert.ok(f.some((x) => x.id === 'fact-mismatch' && x.severity === 'error' && /website gives €27,900 – €33,900/.test(x.message)));
});

test('qa: a car the website has no sales for says so; a card from before price ranges is left alone', async () => {
  assert.ok((await runQA(post(card({ price: '' }, { soldRange: null })))).some((x) => x.id === 'no-price-range' && x.severity === 'info'));
  const old = card({ price: undefined });
  delete old.facts.soldRange;
  const flags = await ids(old);
  assert.ok(!flags.includes('no-price-range') && !flags.includes('fact-mismatch'));
});

test('qa: a range that moved on the website since the card was made is a warning to rebuild, not a block', async () => {
  const source = { getLot: async () => ({ odometerKm: 1000, grade: '5', auctionDate: '2026-11-11', soldRange: { ...range, maxYen: 6200000 } }) };
  const f = await runQA(post(card()), { refetch: true, source });
  const w = f.find((x) => x.id === 'range-changed');
  assert.equal(w?.severity, 'warn');
  assert.match(w.message, /moved to €27,900 – €35,100/);
  assert.ok(!f.some((x) => x.id === 'fact-mismatch'));
});

test('handoff: the alt text reads out the price range printed on the picture', async () => {
  const { altText } = await import('../lib/handoff/manifest.js');
  const a = altText(card(), market('ie'), 0);
  assert.match(a, /Recently sold in Japan for €27,900 – €33,900\./);
  assert.doesNotMatch(altText(card({ price: '' }, { soldRange: null }), market('ie'), 0), /Recently sold/);
});
