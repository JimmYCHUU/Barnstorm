import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planWeek, strategyConfig } from '../lib/autoplan.js';
import { allMarkets } from '../lib/markets.js';
import { expectedClaims } from '../lib/taxonomy.js';
import { addDays } from '../lib/text/dates.js';
import { rng } from '../lib/rng.js';

const markets = allMarkets();
const STOCK = { ie: 5, uk: 5, us: 5, mt: 5, cy: 5 };
// Pages that have already had their "How it works" post, so tests see the normal pattern.
const introduced = (date = '2026-10-01') => markets.map((m) => ({ market: m.key, date, topic: 'how-it-works', params: {}, claims: [] }));
const WEEK = '2026-11-23';   // a Monday, not a market-fact week
const days = (a, b) => Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 864e5);

function assertHardRules(slots, history = []) {
  const all = [...history.map((h) => ({ ...h, claims: h.claims ?? expectedClaims(h.params?.category) })), ...slots];
  for (const s of slots) {
    for (const o of all) {
      if (o === s || o.market !== s.market || days(o.date, s.date) >= 7) continue;
      const shared = (s.claims || []).filter((c) => (o.claims || []).includes(c));
      assert.deepEqual(shared, [], `${s.id} shares ${shared} with ${o.id || o.date} on ${s.market}`);
      if (s.params?.category && o.params?.category) assert.notEqual(s.params.category, o.params.category, `${s.id} repeats ${s.params.category}`);
    }
  }
}

test('autoplan: a normal week is 15 posts, Mon and Fri live lots, Wed stock', () => {
  const { slots } = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: STOCK });
  assert.equal(slots.length, 15);
  for (const s of slots) {
    const dow = new Date(s.date).getUTCDay();
    assert.equal(s.topic, dow === 3 ? 'stock-spotlight' : 'live-lots', s.id);
  }
  assertHardRules(slots, introduced());
});

test('autoplan: a Page that never had "How it works" gets it first', () => {
  const { slots } = planWeek({ weekStart: WEEK, markets, history: [], stockByMarket: STOCK });
  for (const m of markets) assert.equal(slots.filter((s) => s.market === m.key)[0].topic, 'how-it-works');
});

test('autoplan: a theme that would repeat a category under another name is not planned (disguised repetition)', () => {
  // Ireland posted hybrids on Saturday 21 Nov: the hybrid category, Prius and Aqua all claim "hybrid" and stay out until Fri 27.
  const history = [...introduced(), { market: 'ie', date: '2026-11-21', topic: 'live-lots', params: { category: 'hybrid' }, claims: ['hybrid'] }];
  const { slots } = planWeek({ weekStart: WEEK, markets, history, stockByMarket: STOCK });
  const ie = slots.filter((s) => s.market === 'ie' && s.date <= '2026-11-27');
  for (const s of ie) assert.ok(!(s.claims || []).includes('hybrid'), `${s.id} plans ${s.params.category}`);
  assertHardRules(slots, history);
});

test('autoplan: two Pages do not get the same collection on the same day when there is a choice', () => {
  const { slots } = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: STOCK });
  for (const d of new Set(slots.map((s) => s.date))) {
    const keys = slots.filter((s) => s.date === d && s.params?.category).map((s) => s.params.category);
    assert.equal(new Set(keys).size, keys.length, `${d}: ${keys}`);
  }
});

test('autoplan: last week\'s stock post does not push this Wednesday off the stock car', () => {
  const history = [...introduced(), ...markets.map((m) => ({ market: m.key, date: '2026-11-18', topic: 'stock-spotlight', params: {}, claims: ['people-carrier'] }))];
  const { slots } = planWeek({ weekStart: WEEK, markets, history, stockByMarket: STOCK });
  for (const s of slots.filter((x) => x.id.endsWith('-wed'))) assert.equal(s.topic, 'stock-spotlight', s.id);
});

test('autoplan: no stock with own photos turns Wednesday into a lot spotlight', () => {
  const { slots } = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: { ...STOCK, mt: 0 } });
  const wed = slots.find((s) => s.market === 'mt' && s.id.endsWith('-wed'));
  assert.equal(wed.topic, 'lot-spotlight');
  assert.ok(wed.params.category);
});

test('autoplan: every third week Friday is a market fact', () => {
  const factWeek = '2026-11-16';   // counted from 5 Jan 2026 like the manual planner
  const { slots } = planWeek({ weekStart: factWeek, markets, history: introduced(), stockByMarket: STOCK });
  for (const s of slots.filter((x) => x.id.endsWith('-fri'))) assert.equal(s.topic, 'market-fact');
});

test('autoplan: slots before "from" are not planned', () => {
  const { slots } = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: STOCK, from: '2026-11-25' });
  assert.ok(slots.every((s) => s.date >= '2026-11-25'));
  assert.equal(slots.length, 10);
});

test('autoplan: scarce inventory falls back without breaking a rule, and says so', () => {
  // Only two of Ireland's collections have enough lots; everything else is below minLots.
  const availability = { ie: {} };
  for (const m of markets.filter((x) => x.key === 'ie')) for (const c of [...m.categories.map((x) => x.slug), ...(m.collections || [])]) availability.ie[c] = 3;
  availability.ie.suv = 400; availability.ie.sports = 300;
  const { slots, infeasible } = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: { ...STOCK, ie: 0 }, availability });
  const ie = slots.filter((s) => s.market === 'ie');
  const cats = ie.map((s) => s.params?.category).filter(Boolean);
  assert.ok(cats.every((c) => ['suv', 'sports'].includes(c)), cats.join());
  assert.ok(ie.some((s) => s.topic === 'market-fact'), 'a slot with nothing safe becomes an information post');
  assert.ok(infeasible.some((x) => x.market === 'ie'));
  assertHardRules(slots, introduced());
});

test('autoplan: every slot explains its score and why the runners-up lost', () => {
  const { slots, explanation } = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: STOCK });
  const s = slots.find((x) => x.topic === 'live-lots');
  const e = explanation[s.id];
  assert.ok(e.score > 0 && e.parts.relevance >= 0);
  assert.ok(e.runnersUp.length >= 2);
  assert.ok(e.runnersUp.every((r) => typeof r.why === 'string' && r.why.length > 3));
});

test('autoplan: the same inputs always give the same plan', () => {
  const a = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: STOCK });
  const b = planWeek({ weekStart: WEEK, markets, history: introduced(), stockByMarket: STOCK });
  assert.deepEqual(a.slots, b.slots);
});

test('autoplan: a learned bonus can tip a choice but never break a hard rule', () => {
  const history = [...introduced(), { market: 'ie', date: '2026-11-21', topic: 'live-lots', params: { category: 'hybrid' }, claims: ['hybrid'] }];
  const learned = { planBonus: (market, o) => (market === 'ie' && (o.claims || []).includes('hybrid') ? 1000 : market === 'ie' && o.collection === 'wagons' ? 50 : 0) };
  const { slots } = planWeek({ weekStart: WEEK, markets, history, stockByMarket: STOCK, learned });
  assertHardRules(slots, history);
  assert.ok(slots.some((s) => s.market === 'ie' && s.params?.category === 'wagons'), 'the bonus tipped a free choice');
});

test('autoplan: eight consecutive weeks never repeat a claim within seven days and rarely reuse a collection within 21', () => {
  let history = introduced('2026-09-01');
  let reuse21 = 0, total = 0;
  for (let w = 0; w < 8; w++) {
    const weekStart = addDays('2026-11-30', w * 7);
    const { slots } = planWeek({ weekStart, markets, history, stockByMarket: STOCK });
    assertHardRules(slots, history);
    for (const s of slots.filter((x) => x.params?.category)) {
      total++;
      if (history.some((h) => h.market === s.market && h.params?.category === s.params.category && days(h.date, s.date) < 21)) reuse21++;
    }
    history = [...history, ...slots.map((s) => ({ market: s.market, date: s.date, topic: s.topic, params: s.params, claims: s.claims }))];
  }
  assert.ok(reuse21 / total < 0.05, `${reuse21} of ${total} reused a collection within 21 days`);
});

test('autoplan: random histories and inventories never break the hard rules (property check)', () => {
  const r = rng('autoplan-property');
  for (let run = 0; run < 25; run++) {
    const history = introduced();
    for (const m of markets) {
      const cols = [...m.categories.map((c) => c.slug), ...(m.collections || [])];
      for (let i = 0; i < 4; i++) {
        const key = cols[Math.floor(r() * cols.length)];
        history.push({ market: m.key, date: addDays('2026-11-15', Math.floor(r() * 7)), topic: 'live-lots', params: { category: key }, claims: expectedClaims(key) });
      }
    }
    const availability = {};
    for (const m of markets) {
      availability[m.key] = {};
      for (const c of [...m.categories.map((x) => x.slug), ...(m.collections || [])]) availability[m.key][c] = Math.floor(r() * 300);
    }
    const stock = Object.fromEntries(markets.map((m) => [m.key, Math.floor(r() * 2)]));
    const { slots } = planWeek({ weekStart: WEEK, markets, history, stockByMarket: stock, availability, seed: run });
    assertHardRules(slots, history);
    for (const s of slots.filter((x) => x.params?.category)) {
      const n = availability[s.market][s.params.category];
      assert.ok(n == null || n >= strategyConfig().minLots, `${s.id} planned ${s.params.category} with ${n} lots`);
    }
  }
});
