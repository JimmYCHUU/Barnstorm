import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  captionCandidates, templateCandidates, scoreCaption, selectCaption, toLegacyCaption, captionRecord, deriveFacets, claimsOf,
} from '../lib/text/caption-engine.js';
import { captionsFor } from '../lib/text/captions.js';
import { market, MARKET_KEYS } from '../lib/markets.js';
import { hookCandidates, featureLine, kmLabel } from '../lib/text/hooks.js';
import { modelName } from '../lib/text/names.js';
import { steps } from '../lib/topics/how-it-works.js';
import { rng } from '../lib/rng.js';

// Fixtures in the shape of a real post (data/posts/<id>/post.json), built inline: data/ is not in git.
const PLANNED = '2026-11-11', DAY = '2026-11-12';   // posted on a Wednesday for Thursday's auctions
const US_LINE = 'Every car we list for the US is at least 25 years old, counted from its build month.';

function lotFacts(m, o) {
  return {
    id: o.id, title: `${o.year} ${o.make} ${o.model}`, make: o.make, model: o.model, modelCode: o.modelCode || null, year: o.year,
    auctionDate: o.auctionDate || DAY, auctionHouse: 'TAA Kantou', lotNumber: '23013', odometerKm: o.km ?? 30000, grade: o.grade || '4.5',
    interiorGrade: o.interior || 'B', exteriorGrade: o.exterior || 'B', fuel: o.fuel || 'Petrol', engineCc: o.cc ?? 1500, drive: o.drive || '2WD',
    transmission: o.gearbox || 'Automatic', seats: o.seats ?? 5, variant: o.variant || null, regDate: null, sellingPoints: o.points || null,
    equipment: o.equipment || null, inspectorNotes: null, repairHistory: null, photos: [],
    url: `https://www.${m.site}/live-auction/${o.make.toLowerCase()}/${o.model.toLowerCase().replace(/ /g, '-')}/${o.id}`,
  };
}

// The same steps as lib/topics/lot-card.js, without the photo download.
function lotCard(m, category, o) {
  const facts = lotFacts(m, o), hooks = hookCandidates(facts, m, category);
  const card = {
    template: 'lot-card', kind: 'lot', facts, hookOptions: hooks, featureKeys: [hooks[0]?.key].filter(Boolean),
    slots: { hook: hooks[0]?.text || '', model: modelName(facts), feat: featureLine(facts, [hooks[0]?.key]), km: kmLabel(facts), grade: facts.grade, pill: 'LIVE AUCTION · THU 12 NOV' },
  };
  if (o.facets) card.facets = o.facets;
  return card;
}

function livePost(key, category, cars, extra = {}) {
  const m = market(key);
  return {
    id: `${PLANNED}-${key}-live-lots-${category}`, market: key, topic: 'live-lots', params: { category }, plannedFor: PLANNED, status: 'draft',
    cards: cars.map((o) => lotCard(m, category, o)),
    counts: { total: 6509, byDate: { [DAY]: 1626 }, fetchedAt: '2026-11-10T07:12:05.135Z', firstDate: DAY },
    ...extra,
  };
}

function spotlightPost(key, car) {
  const m = market(key), category = m.categories[0].slug;
  return { id: `${PLANNED}-${key}-lot-spotlight`, market: key, topic: 'lot-spotlight', params: { category }, plannedFor: PLANNED, cards: [lotCard(m, category, car)] };
}

function stockPost(key) {
  const m = market(key);
  const facts = {
    id: 'stock-5501', slug: 'toyota-hiace-2019-5501', title: '2019 TOYOTA HIACE', make: 'TOYOTA', model: 'HIACE', modelCode: 'GDH201V', year: 2019,
    variant: 'SUPER GL', odometerKm: 45000, grade: '4.5', seats: 5, fuel: 'Diesel', drive: '2WD', transmission: 'Automatic', engineCc: 2800,
    price: { currency: m.currency, amount: 23450 }, url: `https://www.${m.site}/stock/toyota-hiace-2019-5501`, features: ['Navigation', 'Back camera', 'Smart key'],
  };
  const hooks = hookCandidates({ ...facts, sellingPoints: facts.features.join(', ') }, m, null);
  const hero = {
    template: 'lot-card', kind: 'stock', facts, hookOptions: hooks,
    slots: { hook: hooks[0].text, model: modelName(facts), feat: 'Shipping included · 45,000 km · sat nav', km: '45,000 km', grade: '4.5', pill: 'IN STOCK IN JAPAN', pillTone: 'stock' },
  };
  const gallery = { template: 'info-card', kind: 'gallery', facts, slots: { tag: 'TOYOTA HIACE' } };
  return { id: `${PLANNED}-${key}-stock-spotlight`, market: key, topic: 'stock-spotlight', params: { stockSlug: facts.slug }, plannedFor: PLANNED, cards: [hero, gallery, gallery] };
}

const infoPost = (key, topic, cards) => ({ id: `${PLANNED}-${key}-${topic}`, market: key, topic, params: {}, plannedFor: PLANNED, cards });
const howPost = (key) => infoPost(key, 'how-it-works', steps(market(key)).map((s) => ({ template: 'info-card', kind: 'info', slots: s.slots })));
const factPost = (key) => {
  const m = market(key);
  return infoPost(key, 'market-fact', [{ template: 'info-card', kind: 'info', slots: { eyebrow: 'Good to know', title: m.fact.title, body: m.fact.body } }]);
};

const SEVEN_SEATERS = [
  { id: '2801001', make: 'TOYOTA', model: 'ALPHARD', year: 2019, seats: 7, cc: 2500, km: 41000, points: 'Twin sunroof, power sliding doors both sides, rear seat monitor' },
  { id: '2801002', make: 'TOYOTA', model: 'NOAH', year: 2020, seats: 8, cc: 2000, km: 38000, equipment: 'power slide door navigation' },
  { id: '2801003', make: 'NISSAN', model: 'SERENA', year: 2021, seats: 8, cc: 1200, fuel: 'Hybrid', variant: 'E-POWER HIGHWAY STAR', grade: '4', km: 29000 },
  { id: '2801004', make: 'HONDA', model: 'STEPWGN', year: 2018, seats: 7, cc: 1500, grade: '4', km: 52000 },
];
const SPORTS = { body: 'sports', powertrain: 'petrol', gearbox: 'manual' };
const US_SPORTS = [
  { id: '2802001', make: 'NISSAN', model: 'SKYLINE', modelCode: 'BNR32', year: 1994, variant: 'GT-R', cc: 2600, gearbox: '5-speed manual', drive: '4WD', seats: 4, grade: '4', km: 98000, facets: SPORTS },
  { id: '2802002', make: 'MAZDA', model: 'RX-7', modelCode: 'FD3S', year: 1993, variant: 'TYPE R', cc: 1300, gearbox: '5-speed manual', seats: 4, grade: '3.5', km: 120000, facets: SPORTS },
  { id: '2802003', make: 'HONDA', model: 'S2000', modelCode: 'AP1', year: 1999, cc: 2000, gearbox: '6-speed manual', seats: 2, grade: '4', km: 87000, facets: SPORTS },
  { id: '2802004', make: 'TOYOTA', model: 'SUPRA', modelCode: 'JZA80', year: 1997, variant: 'SZ', cc: 3000, seats: 4, grade: '4', km: 110000, facets: { ...SPORTS, gearbox: 'auto' } },
];
const CY_HYBRIDS = [
  { id: '2803001', make: 'TOYOTA', model: 'AQUA', year: 2022, fuel: 'Hybrid', cc: 1500, km: 18000 },
  { id: '2803002', make: 'TOYOTA', model: 'PRIUS', year: 2023, fuel: 'Hybrid', cc: 2000, km: 12000 },
  { id: '2803003', make: 'HONDA', model: 'FIT', year: 2022, fuel: 'Hybrid', cc: 1500, grade: '4', km: 21000 },
  { id: '2803004', make: 'TOYOTA', model: 'YARIS CROSS', year: 2023, fuel: 'Hybrid', cc: 1500, drive: '4WD', km: 9000 },
];
const KEI = [
  { id: '2804001', make: 'SUZUKI', model: 'JIMNY', modelCode: 'JB64W', year: 2022, cc: 660, drive: '4WD', seats: 4, grade: '5', km: 7000, points: 'Seat heater, LED headlights' },
  { id: '2804002', make: 'DAIHATSU', model: 'COPEN', year: 2021, cc: 660, gearbox: '5-speed manual', seats: 2, km: 12000, points: 'Electric roof, Recaro seats' },
  { id: '2804003', make: 'DAIHATSU', model: 'TAFT', year: 2023, cc: 660, seats: 4, grade: '5', km: 3000, equipment: 'PS P 2 airbag ABS AW SR navigation TV' },
  { id: '2804004', make: 'MITSUBISHI', model: 'DELICA MINI', year: 2024, cc: 660, drive: '4WD', seats: 4, grade: 'S', km: 2000, variant: 'T' },
];

// Every topic, as a post for one market.
const TOPIC_POSTS = {
  'live-lots': (k) => livePost(k, market(k).categories[0].slug, KEI),
  'lot-spotlight': (k) => spotlightPost(k, KEI[0]),
  'stock-spotlight': stockPost,
  'how-it-works': howPost,
  'market-fact': factPost,
};

const leadOnly = (v) => /must carry/.test(v);
const tagsOf = (s) => s.match(/#\w+/g) || [];
const firstLine = (s) => s.split('\n')[0];

test('caption engine: a 7-seater live-lots post picks family-space in Ireland', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const sel = await selectCaption(p, m);
  assert.equal(sel.chosen.angle, 'family-space', sel.reasoning);
  assert.equal(sel.score.valid, true);
  assert.match(sel.chosen.platforms.facebook, /Room for the whole family/);
  assert.match(sel.chosen.platforms.facebook, /a Toyota Alphard with 7 seats/);
  assert.match(sel.chosen.platforms.facebook, /carbarn\.ie\/live-auction\/family-7-seaters/);
  assert.match(sel.reasoning, /family-space/);
  assert.match(sel.reasoning, /4 of 4 cars seat seven or more/);
});

test('caption engine: a US sports post picks enthusiast and keeps the 25-year line', async () => {
  const p = livePost('us', 'sports', US_SPORTS), m = market('us');
  const sel = await selectCaption(p, m);
  assert.equal(sel.chosen.angle, 'enthusiast', sel.reasoning);
  for (const text of Object.values(sel.chosen.platforms)) assert.ok(text.includes(US_LINE), text);
  // The story names each car with its model year and gearbox; the swipe version is the short alternative.
  const story = [sel.chosen, ...sel.alternatives].find((c) => c.id === 'enthusiast:story');
  assert.match(story.platforms.facebook, /a 1994 Nissan Skyline GT-R with a 5-speed manual/);
  assert.match(story.platforms.facebook, /model years 1993 to 1999/);
  assert.ok(story.platforms.facebook.includes(US_LINE));
  // Any US caption without the 25-year line fails a gate (the approved Caption B does not carry it).
  const b = sel.alternatives.find((a) => a.id === 'live-now:approved-b');
  assert.equal(b.valid, false);
  assert.ok(b.violations.some(leadOnly), b.violations.join(' | '));
});

test('caption engine: a hybrid post in Cyprus favours efficiency', async () => {
  const p = livePost('cy', 'hybrid', CY_HYBRIDS), m = market('cy');
  const sel = await selectCaption(p, m);
  assert.equal(sel.chosen.angle, 'efficiency', sel.reasoning);
  assert.match(sel.chosen.platforms.facebook, /hybrid/i);
  assert.doesNotMatch(sel.chosen.platforms.facebook, /\b(mpg|km\/l|l\/100)\b/i);
  const auction = sel.alternatives.find((a) => a.angle === 'auction-day');
  assert.ok(sel.score.total > auction.total);
});

test('caption engine: the post\'s collection counts as an audience match (JDM classics with two 7-seaters)', async () => {
  const classics = [
    { id: '2805001', make: 'MITSUBISHI', model: 'PAJERO', year: 1993, variant: 'EXCEED 4WD', seats: 7, cc: 2500, fuel: 'Diesel', drive: '4WD', grade: '3.5' },
    { id: '2805002', make: 'TOYOTA', model: 'CROWN STATION WAGON', year: 1995, seats: 8, cc: 2500, grade: '4' },
    { id: '2805003', make: 'HONDA', model: 'ACTY VAN', year: 1992, seats: 2, cc: 660, gearbox: 'Manual (5-speed)', grade: '3.5' },
    { id: '2805004', make: 'NISSAN', model: 'FIGARO', year: 1991, variant: 'TURBO', seats: 4, cc: 1000, grade: 'R' },
  ];
  const p = livePost('ie', 'jdm-classics', classics), m = market('ie');
  // The shared taxonomy files the Pajero as a 4x4 and the Crown Station Wagon as a wagon, so no category is claimed,
  // although two of the four seat seven or more: the angle must still follow the collection, not the seat count.
  assert.deepEqual(claimsOf(p), []);
  const sel = await selectCaption(p, m);
  assert.equal(sel.chosen.angle, 'enthusiast', sel.reasoning);
  assert.equal(sel.score.parts.audience, 0.5);   // Ireland's enthusiast prior, not discounted: the collection is JDM classics
});

test('caption engine: a number that is not in the facts invalidates a candidate', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const c = (await captionCandidates(p, m)).find((x) => x.angle === 'family-space');
  assert.equal(scoreCaption(c, p, m).valid, true);
  const bad = { ...c, platforms: { ...c.platforms, facebook: c.platforms.facebook.replace('Room for the whole family', 'Room for the whole family, 99 seats') } };
  const s = scoreCaption(bad, p, m);
  assert.equal(s.valid, false);
  assert.ok(s.violations.some((v) => /\b99\b/.test(v)), s.violations.join(' | '));
  // Spelled-out numbers count too.
  const word = { ...c, platforms: { ...c.platforms, instagram: c.platforms.instagram.replace('Room for the whole family', 'Room for eleven') } };
  assert.ok(scoreCaption(word, p, m).violations.some((v) => /eleven/.test(v)));
});

test('caption engine: a banned phrase invalidates a candidate', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const c = (await captionCandidates(p, m))[0];
  const bad = { ...c, platforms: { ...c.platforms, facebook: `The best cars in Japan.\n\n${c.platforms.facebook}` } };
  const s = scoreCaption(bad, p, m);
  assert.equal(s.valid, false);
  assert.ok(s.violations.some((v) => /best/.test(v)), s.violations.join(' | '));
});

test('caption engine: US spelling is enforced', async () => {
  const p = livePost('us', 'sports', US_SPORTS), m = market('us');
  const cands = await captionCandidates(p, m);
  assert.match(cands.find((c) => c.id === 'live-now:approved-b').platforms.facebook, /favorites/);
  const c = cands.find((x) => x.angle === 'enthusiast');
  const bad = { ...c, platforms: { ...c.platforms, facebook: c.platforms.facebook.replace('Built for the drive', 'Our favourites') } };
  const s = scoreCaption(bad, p, m);
  assert.equal(s.valid, false);
  assert.ok(s.violations.some((v) => /favourites/.test(v) && /favorites/.test(v)), s.violations.join(' | '));
  // UK spelling is the rule everywhere else.
  const uk = livePost('uk', 'kei-cars', KEI), mu = market('uk');
  const cu = (await captionCandidates(uk, mu))[0];
  const ukBad = { ...cu, platforms: { ...cu.platforms, facebook: `${cu.platforms.facebook} Our favorites.` } };
  assert.ok(scoreCaption(ukBad, uk, mu).violations.some((v) => /favourites/.test(v)));
});

test('caption engine: hashtag limits per platform, market tags first', async () => {
  for (const k of MARKET_KEYS) {
    const p = livePost(k, market(k).categories[0].slug, KEI), m = market(k);
    for (const c of await captionCandidates(p, m)) {
      const fb = tagsOf(c.platforms.facebook), ig = tagsOf(c.platforms.instagram);
      assert.ok(fb.length <= 3, `${k} ${c.id}: ${fb}`);
      assert.ok(ig.length <= 5, `${k} ${c.id}: ${ig}`);
      if (fb.length) assert.deepEqual(fb, m.hashtags.slice(0, fb.length), `${k} ${c.id}`);
      if (ig.length) assert.deepEqual(ig.slice(0, 3), m.hashtags.slice(0, Math.min(3, ig.length)), `${k} ${c.id}`);
    }
  }
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const c = (await captionCandidates(p, m)).find((x) => x.id === 'auction-day:approved-a');
  const fb4 = { ...c, platforms: { ...c.platforms, facebook: `${c.platforms.facebook} #PeopleCarrier` } };
  assert.ok(scoreCaption(fb4, p, m).violations.some((v) => /^Facebook: 4 hashtags/.test(v)));
  const ig6 = { ...c, platforms: { ...c.platforms, instagram: `${c.platforms.instagram} #Toyota` } };
  assert.ok(scoreCaption(ig6, p, m).violations.some((v) => /^Instagram: 6 hashtags/.test(v)));
  const order = { ...c, platforms: { ...c.platforms, facebook: c.platforms.facebook.replace('#CarbarnIreland #JapaneseImports', '#JapaneseImports #CarbarnIreland') } };
  assert.ok(scoreCaption(order, p, m).violations.some((v) => /must start with #CarbarnIreland/.test(v)));
});

test('caption engine: the approved Caption A is reproduced exactly as an auction-day candidate', async () => {
  for (const k of MARKET_KEYS) {
    const p = livePost(k, market(k).categories[0].slug, KEI), m = market(k), approved = captionsFor(p, m);
    const cands = await captionCandidates(p, m);
    const a = cands.find((c) => c.angle === 'auction-day'), b = cands.find((c) => c.angle === 'live-now');
    assert.equal(a.text, approved.a, k);
    assert.equal(b.text, approved.b, k);
    // Facebook keeps the wording and only drops the hashtags beyond the market's own three.
    assert.equal(a.platforms.facebook, approved.a.replace(/\n\n#[^\n]*$/, `\n\n${m.hashtags.join(' ')}`), k);
  }
  // The UK has no lead fact, so its Caption A already suits Instagram as written.
  const uk = livePost('uk', 'kei-cars', KEI), mu = market('uk');
  const a = templateCandidates(uk, mu).find((c) => c.id === 'auction-day:approved-a');
  assert.equal(a.platforms.instagram, captionsFor(uk, mu).a);
  // Ireland's lead fact moves to its own paragraph on Instagram, so the first line is the hook.
  const ie = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), mi = market('ie');
  const ai = templateCandidates(ie, mi).find((c) => c.id === 'auction-day:approved-a');
  assert.equal(firstLine(ai.platforms.instagram), '1,626 family 7- and 8-seaters go under the hammer in Japan on Thursday 🚐');
  assert.ok(ai.platforms.instagram.includes(`\n\n${mi.leadFact}\n\n`));
});

test('caption engine: originality pushes down a near copy of a recent caption on the same Page', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const first = await selectCaption(p, m);
  const copy = first.chosen.platforms.facebook.replace('1,626', '1,702');
  const recent = [{ market: 'ie', date: '2026-11-04', text: copy }];
  const before = scoreCaption(first.chosen, p, m), after = scoreCaption(first.chosen, p, m, { recentCaptions: recent });
  assert.equal(before.parts.originality, 1);
  assert.ok(after.parts.originality < 0.3, String(after.parts.originality));
  assert.ok(after.total < before.total - 0.1);
  const again = await selectCaption(p, m, { recentCaptions: recent });
  assert.notEqual(again.chosen.id, first.chosen.id);
  // Another Page counts at 0.7 within 7 days, and not at all after that; this Page counts for 30 days.
  const other = scoreCaption(first.chosen, p, m, { recentCaptions: [{ market: 'uk', date: '2026-11-08', text: copy }] });
  assert.ok(Math.abs(other.parts.originality - 0.3) < 0.05, String(other.parts.originality));
  const stale = scoreCaption(first.chosen, p, m, { recentCaptions: [{ market: 'uk', date: '2026-11-01', text: copy }] });
  assert.equal(stale.parts.originality, 1);
  const old = scoreCaption(first.chosen, p, m, { recentCaptions: [{ market: 'ie', date: '2026-10-01', text: copy }] });
  assert.equal(old.parts.originality, 1);
});

test('caption engine: an LLM candidate with an invented number is rejected', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const calls = [];
  const llm = async ({ angle, facts }) => {
    calls.push(angle.id);
    if (angle.id !== 'family-space') return [];
    return [
      `Room for everyone 🚐 Only 3 of the 99 seven-seaters are left!\n\n👉 ${facts.link}\n\n#CarbarnIreland`,
      `Seven seats or more in all four of these picks 🚐\n\nSwipe through them, then see the rest 👉 ${facts.link}\n\n#CarbarnIreland #JapaneseImports #ImportFromJapan`,
    ];
  };
  const cands = await captionCandidates(p, m, { llm });
  const fromLlm = cands.filter((c) => c.source === 'llm');
  assert.equal(fromLlm.length, 2);
  assert.ok(calls.includes('family-space'));
  const [invented, fine] = fromLlm.map((c) => scoreCaption(c, p, m));
  assert.equal(invented.valid, false);
  assert.ok(invented.violations.some((v) => /\b99\b/.test(v)), invented.violations.join(' | '));
  assert.equal(fine.valid, true, fine.violations.join(' | '));
  const sel = await selectCaption(p, m, { llm });
  assert.notEqual(sel.chosen.id, fromLlm[0].id);
  // The facts handed to the model carry the allowed numbers and the link, never anything else to invent from.
  let seen = null;
  await captionCandidates(p, m, { llm: async ({ facts }) => { seen = facts; return []; } });
  assert.ok(seen.allowedNumbers.includes('1626'));
  assert.equal(seen.link, 'carbarn.ie/live-auction/family-7-seaters');
  // A failing model never stops a caption.
  const down = await selectCaption(p, m, { llm: async () => { throw new Error('503'); } });
  assert.ok(down.chosen);
  assert.match(down.llmErrors[0], /503/);
});

test('caption engine: exploration is deterministic for a seed', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const plain = await selectCaption(p, m);
  const a = await selectCaption(p, m, { explore: { rng: rng('2026-11-11-ie'), epsilon: 1 } });
  const b = await selectCaption(p, m, { explore: { rng: rng('2026-11-11-ie'), epsilon: 1 } });
  assert.equal(a.chosen.id, b.chosen.id);
  assert.equal(a.exploration.explored, true);
  assert.ok(a.exploration.pool.includes(a.chosen.id));
  assert.ok(a.exploration.pool.includes(plain.chosen.id));
  assert.match(a.reasoning, /exploration/);
  const best = plain.score.total;
  for (const id of a.exploration.pool) {
    const alt = id === plain.chosen.id ? plain.score : plain.alternatives.find((x) => x.id === id);
    assert.ok(best - alt.total <= 0.05 + 1e-9, id);
  }
  const off = await selectCaption(p, m, { explore: { rng: rng('2026-11-11-ie'), epsilon: 0 } });
  assert.equal(off.exploration.explored, false);
  assert.equal(off.chosen.id, plain.chosen.id);
});

test('caption engine: every topic yields a valid candidate for every market', async () => {
  for (const k of MARKET_KEYS) {
    const m = market(k);
    for (const [topic, make] of Object.entries(TOPIC_POSTS)) {
      const p = make(k);
      const valid = (await captionCandidates(p, m)).filter((c) => scoreCaption(c, p, m).valid);
      assert.ok(valid.length >= 1, `${k} ${topic}`);
      const sel = await selectCaption(p, m);
      assert.ok(sel.chosen, `${k} ${topic}: ${sel.reasoning}`);
      if (m.leadFact && k === 'us') assert.ok(sel.chosen.platforms.facebook.includes(m.leadFact), `${k} ${topic}`);
    }
  }
});

test('caption engine: template copy passes every gate in every market (US lead line aside)', async () => {
  for (const k of MARKET_KEYS) {
    const m = market(k);
    const posts = [...Object.values(TOPIC_POSTS).map((make) => make(k)),
      livePost(k, m.categories[0].slug, SEVEN_SEATERS), livePost(k, m.categories[0].slug, US_SPORTS), livePost(k, m.categories[0].slug, CY_HYBRIDS),
      spotlightPost(k, SEVEN_SEATERS[0]), spotlightPost(k, US_SPORTS[0]), spotlightPost(k, CY_HYBRIDS[0])];
    for (const p of posts) {
      for (const c of await captionCandidates(p, m)) {
        const s = scoreCaption(c, p, m), real = s.violations.filter((v) => !leadOnly(v));
        assert.deepEqual(real, [], `${k} ${p.topic} ${c.id}:\n${c.platforms.instagram}`);
        assert.ok([...firstLine(c.platforms.instagram)].length <= 125, `${k} ${c.id}`);
        assert.ok(c.platforms.facebook.length <= 2200);
      }
    }
  }
});

test('caption engine: gates for link, placeholders, length and the Instagram first line', async () => {
  const p = livePost('uk', 'kei-cars', KEI), m = market('uk');
  const c = (await captionCandidates(p, m)).find((x) => x.id === 'auction-day:approved-a');
  const v = (fb, ig = c.platforms.instagram) => scoreCaption({ ...c, platforms: { facebook: fb, instagram: ig } }, p, m).violations;
  assert.ok(v(c.platforms.facebook.replace('👉 carbarn.uk/live-auction/kei-cars', '👉 see the site')).some((x) => /link carbarn\.uk\/live-auction\/kei-cars is missing/.test(x)));
  assert.ok(v(`${c.platforms.facebook} undefined`).some((x) => /placeholder/.test(x)));
  assert.ok(v(`${c.platforms.facebook} {slot}`).some((x) => /placeholder/.test(x)));
  assert.ok(v(`${c.platforms.facebook}\n\n${'Kei cars from Japan. '.repeat(120)}`).some((x) => /characters \(limit 2,200\)/.test(x)));
  assert.ok(v(c.platforms.facebook, `${'Small kei cars '.repeat(10)}from Japan\n\n${c.platforms.instagram}`).some((x) => /^Instagram: the first line is \d+ characters/.test(x)));
  assert.ok(v(c.platforms.facebook, `Four we'd look at first:\n\n${c.platforms.instagram}`).some((x) => /^Instagram: the first line ends mid-sentence/.test(x)));
  assert.ok(v(c.platforms.facebook.replace('👉 carbarn.uk', 'carbarn.uk/cheap-cars 👉 carbarn.uk')).some((x) => /carbarn\.uk\/cheap-cars is not one of this post's links/.test(x)));
});

test('caption engine: facets come from the facts when the cards carry none', () => {
  assert.deepEqual(deriveFacets({ fuel: 'Hybrid', engineCc: 1500, seats: 7, transmission: 'Automatic' }), { body: 'people-carrier', powertrain: 'hybrid', gearbox: 'auto' });
  assert.deepEqual(deriveFacets({ fuel: 'Petrol', engineCc: 660, seats: 4, transmission: '5-speed manual' }), { body: 'kei', powertrain: 'petrol', gearbox: 'manual' });
  assert.deepEqual(deriveFacets({ fuel: 'Diesel', engineCc: 2800, seats: 5, transmission: 'Automatic' }), { body: 'other', powertrain: 'diesel', gearbox: 'auto' });
  assert.deepEqual(deriveFacets({ fuel: 'Electric', engineCc: null, seats: 5 }), { body: 'other', powertrain: 'ev', gearbox: 'auto' });
  assert.deepEqual(claimsOf(livePost('ie', 'family-7-seaters', SEVEN_SEATERS)), ['people-carrier']);
  assert.deepEqual(claimsOf(livePost('us', 'sports', US_SPORTS)), ['sports', 'manual']);
  assert.deepEqual(claimsOf({ ...livePost('ie', 'hybrid', CY_HYBRIDS), claims: ['hybrid', 'suv-4wd'] }), ['hybrid', 'suv-4wd']);
});

test('caption engine: selection is deterministic and explains itself', async () => {
  const p = livePost('us', 'sports', US_SPORTS), m = market('us');
  const a = await selectCaption(p, m), b = await selectCaption(p, m);
  assert.equal(a.chosen.id, b.chosen.id);
  assert.deepEqual(a.alternatives.map((x) => x.id), b.alternatives.map((x) => x.id));
  assert.ok(a.alternatives.length <= 5);
  assert.ok(a.alternatives.some((x) => !x.valid && x.violations.length));
  for (const k of ['audience', 'evidence', 'originality', 'clarity', 'platform']) {
    assert.ok(a.score.parts[k] >= 0 && a.score.parts[k] <= 1, k);
  }
  assert.match(a.reasoning, /^Chose enthusiast:\S+ \(Enthusiast\)/);
  assert.match(a.reasoning, /came second/);
  assert.equal((a.reasoning.match(/\. [A-Z]/g) || []).length, 0, a.reasoning);   // one sentence
  assert.ok(a.skipped.some((s) => s.angle === 'family-space' && /0 of 4 cars/.test(s.reason)), JSON.stringify(a.skipped));
});

test('caption engine: a learned bonus is clipped to ±0.1', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const c = (await captionCandidates(p, m)).find((x) => x.angle === 'auction-day');
  const base = scoreCaption(c, p, m);
  let args = null;
  const up = scoreCaption(c, p, m, { learned: { angleBonus: (...a) => { args = a; return 5; } } });
  const down = scoreCaption(c, p, m, { learned: { angleBonus: () => -5 } });
  assert.deepEqual(args, ['ie', ['people-carrier'], 'auction-day']);
  assert.equal(up.bonus, 0.1);
  assert.ok(Math.abs(up.total - base.total - 0.1) < 1e-6);
  assert.ok(Math.abs(base.total - down.total - 0.1) < 1e-6);
});

test('caption engine: toLegacyCaption gives the Facebook text of the chosen and the runner-up', async () => {
  const p = livePost('ie', 'family-7-seaters', SEVEN_SEATERS), m = market('ie');
  const sel = await selectCaption(p, m);
  const leg = toLegacyCaption(sel);
  assert.deepEqual(Object.keys(leg).sort(), ['a', 'b', 'chosen']);
  assert.equal(leg.chosen, 'a');
  assert.equal(leg.a, sel.chosen.platforms.facebook);
  const runnerUp = sel.alternatives.find((x) => x.valid);
  assert.equal(leg.b, runnerUp.platforms.facebook);
  assert.notEqual(leg.a, leg.b);
  const rec = captionRecord(sel);
  assert.equal(rec.a, leg.a);
  assert.equal(rec.selection.candidateId, sel.chosen.id);
  assert.equal(rec.selection.angle, 'family-space');
  assert.equal(rec.platforms.instagram, sel.chosen.platforms.instagram);
  assert.equal(rec.locked, false);
});

// Live run, 10 Nov 2026: "Two of our four picks carry auction grades 5 and 5." Each grade is named once, in the right number.
test('caption engine: the condition line names each auction grade once ("are auction grade 5")', async () => {
  const suvs = [
    { id: '2936001', make: 'TOYOTA', model: 'YARIS CROSS', year: 2023, seats: 5, cc: 1500, grade: '5' },
    { id: '2936002', make: 'LEXUS', model: 'RX', year: 2024, seats: 5, cc: 2400, grade: '5' },
    { id: '2936003', make: 'SUZUKI', model: 'JIMNY SIERRA', year: 2023, seats: 4, cc: 1460, grade: '4.5' },
    { id: '2936004', make: 'MAZDA', model: 'CX-5', year: 2020, seats: 5, cc: 2200, grade: '4.5', fuel: 'Diesel' },
  ];
  const p = livePost('ie', 'suv', suvs), m = market('ie');
  const texts = (await captionCandidates(p, m)).filter((c) => c.angle === 'condition').map((c) => c.platforms.facebook);
  assert.ok(texts.length);
  for (const t of texts) {
    assert.doesNotMatch(t, /grades 5 and 5/);
    assert.match(t, /auction grade 5\b/);
  }
  const mixed = livePost('ie', 'suv', suvs.map((c, i) => ({ ...c, grade: i === 0 ? '6' : c.grade })));
  const t2 = (await captionCandidates(mixed, m)).find((c) => c.angle === 'condition').platforms.facebook;
  assert.match(t2, /auction grades (6 and 5|5 and 6)\b/);
});
