// The autopilot's weekly planner (CONTENT_ROTATION_STRATEGY.md). For each Page it scores every feasible combination of
// (topic, collection) for the week's slots, exactly, then settles cross-Page clashes by re-optimising one Page at a time
// against the others until nothing improves. Hard rules prune; soft preferences score; every choice keeps its runners-up
// and the reason each one lost, so a plan can always be explained.
import { readConfig } from './config.js';
import { collections } from './collections.js';
import { expectedClaims } from './taxonomy.js';
import { scheduleConfig } from './planner.js';
import { addDays } from './text/dates.js';
import { rng as makeRng } from './rng.js';

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const EPOCH = '2026-01-05';   // a Monday; market-fact weeks count from here, as in the manual planner

export function strategyConfig() { return readConfig('strategy.json'); }

const daysApart = (a, b) => Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 864e5);
const overlap = (a = [], b = []) => a.filter((x) => b.includes(x));
const r2 = (x) => Math.round(x * 100) / 100;

// ---- options a slot can take -------------------------------------------------------------------------------------

function brandMakes(m) {
  return new Set(collections(m).filter((c) => c.kind === 'theme' && c.path && !c.query && !c.path.includes('/')).map((c) => c.path));
}

function optionsFor(m, topic, ctx) {
  const opt = (o) => ({ claims: [], fallback: false, ...o });
  const vehicleOptions = (t, fallback = false) => collections(m).map((c) => {
    const make = c.kind === 'theme' && c.path && ctx.brands.has(c.path.split('/')[0]) ? c.path.split('/')[0] : null;
    return opt({ topic: t, key: c.key, collection: c.key, kind: c.kind, label: c.label, claims: expectedClaims(c.key), make, fallback });
  });
  const info = opt({ topic: 'market-fact', key: 'market-fact', kind: 'info', label: 'Market fact', fallback: true, info: true });
  if (topic === 'how-it-works') return [opt({ topic, key: 'how-it-works', kind: 'info', label: 'How it works' })];
  if (topic === 'market-fact') return [opt({ topic, key: 'market-fact', kind: 'info', label: 'Market fact' })];
  if (topic === 'stock-spotlight') {
    const lots = vehicleOptions('lot-spotlight', ctx.stock > 0);
    return ctx.stock > 0 ? [opt({ topic, key: 'stock', kind: 'stock', label: 'Stock car' }), ...lots, info] : [...lots, info];
  }
  return [...vehicleOptions(topic), info];
}

// ---- scoring one option on its own -------------------------------------------------------------------------------

function relevance(m, o, cfg) {
  if (o.kind === 'stock') return 0.8;
  if (o.kind === 'info') return 0.5;
  const set = cfg.relevance.overrides?.[m.key]?.[o.key];
  if (set != null) return set;
  const i = m.categories.findIndex((c) => c.slug === o.key);
  if (i >= 0) return Math.max(cfg.relevance.categoryFloor, cfg.relevance.categoryTop - i * cfg.relevance.categoryStep);
  return cfg.relevance.theme;
}

// Nearest use of a collection (or claim) on this Page, before or after `date`, among history and planned slots.
function nearest(entries, test, date) {
  let best = null;
  for (const e of entries) if (test(e)) { const d = daysApart(e.date, date); if (best == null || d < best.d) best = { d, date: e.date }; }
  return best;
}

function availabilityPart(n) {
  if (n == null) return 0.5;
  return Math.min(1, Math.log10(n + 1) / 3);
}

// Hard rules against what is already fixed (history, other weeks' slots): null when the option is allowed, else why not.
function staticBlock(m, o, date, mine, cfg, avail) {
  const w = cfg.windows;
  for (const e of mine) {
    if (daysApart(e.date, date) >= w.claimDays) continue;
    const shared = overlap(o.claims, e.claims);
    if (shared.length) return `shares "${shared.join('", "')}" with the ${e.date} post`;
  }
  if (o.collection) {
    const same = mine.find((e) => e.params?.category === o.collection && daysApart(e.date, date) < w.collectionDays);
    if (same) return `${o.label} is already on ${same.date}`;
    const n = avail?.[o.collection];
    if (n != null && n < cfg.minLots) return `only ${n} live lots (needs ${cfg.minLots})`;
  }
  return null;
}

function staticScore(m, o, date, mine, ctx) {
  const { cfg } = ctx, w = cfg.windows;
  // Freshness is about the collection. The weekly stock car is a format, not a theme (its car is kept fresh by the 30-day
  // rule at build time), so it is never marked down for last week's stock post.
  const used = o.collection ? nearest(mine, (e) => e.params?.category === o.collection, date)
    : o.kind === 'info' ? nearest(mine, (e) => e.topic === o.topic, date) : null;
  const freshness = used ? Math.min(used.d, w.freshnessCapDays) / w.freshnessCapDays : 1;
  let claimFreshness = 0.5;
  if (o.claims.length) {
    const ds = o.claims.map((c) => nearest(mine, (e) => (e.claims || []).includes(c), date)?.d ?? w.claimFreshnessCapDays);
    claimFreshness = Math.min(...ds.map((d) => Math.min(d, w.claimFreshnessCapDays) / w.claimFreshnessCapDays));
  }
  const parts = {
    relevance: relevance(m, o, cfg),
    freshness,
    claimFreshness,
    availability: o.collection ? availabilityPart(ctx.avail?.[o.collection]) : 0.5,
    business: (cfg.business?.[o.topic] || 0) + (cfg.business?.[o.key] || 0),
  };
  let score = Object.entries(cfg.weights).reduce((s, [k, wt]) => s + wt * (parts[k] || 0), 0);
  const penalties = {};
  if (o.collection && used && used.d < w.rotationDays) penalties.rotation21 = cfg.penalties.rotation21;
  if (o.fallback) penalties[o.info ? 'infoFallback' : 'topicFallback'] = o.info ? cfg.penalties.infoFallback : cfg.penalties.topicFallback;
  const learned = ctx.learned?.planBonus ? Number(ctx.learned.planBonus(m.key, { collection: o.collection, claims: o.claims, topic: o.topic }, { rng: ctx.rng })) || 0 : 0;
  score += learned - Object.values(penalties).reduce((s, x) => s + x, 0);
  return { score, parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, r2(v)])), penalties, learned: r2(learned) };
}

// ---- combinations --------------------------------------------------------------------------------------------------

// Why two choices on the same Page cannot both stand, or null.
function pairBlock(a, b, cfg) {
  if (daysApart(a.date, b.date) < cfg.windows.claimDays) {
    const shared = overlap(a.opt.claims, b.opt.claims);
    if (shared.length) return `would share "${shared.join('", "')}" with the ${b.date} slot`;
  }
  if (a.opt.collection && a.opt.collection === b.opt.collection && daysApart(a.date, b.date) < cfg.windows.collectionDays) return `would repeat ${a.opt.label} on ${b.date}`;
  return null;
}

function comboPenalty(choice, others, cfg) {
  let p = 0;
  for (let i = 0; i < choice.length; i++) {
    for (let j = i + 1; j < choice.length; j++) if (choice[i].opt.make && choice[i].opt.make === choice[j].opt.make) p += cfg.penalties.brandRepeat;
    for (const o of others) {
      if (o.date !== choice[i].date) continue;
      if (choice[i].opt.collection && o.opt.collection === choice[i].opt.collection) p += cfg.penalties.sameDayCollection;
      p += overlap(choice[i].opt.claims, o.opt.claims).length * cfg.penalties.sameDayClaim;
    }
  }
  return p;
}

const tieKey = (choice) => choice.map((c) => c.opt.key).join('|');

// The best feasible choice for one Page's slots, given the other Pages' current choices.
function bestForPage(page, others, cfg) {
  let best = null;
  const pick = [];
  const walk = (i) => {
    if (i === page.slots.length) {
      const total = pick.reduce((s, c) => s + c.static.score, 0) - comboPenalty(pick, others, cfg);
      const cand = { total, choice: pick.slice() };
      if (!best || total > best.total + 1e-9 || (Math.abs(total - best.total) <= 1e-9 && tieKey(cand.choice) < tieKey(best.choice))) best = cand;
      return;
    }
    const slot = page.slots[i];
    for (const c of slot.feasible) {
      const here = { ...slot, opt: c.opt, static: c.static };
      if (pick.some((p) => pairBlock(here, p, cfg))) continue;
      pick.push(here); walk(i + 1); pick.pop();
    }
  };
  walk(0);
  return best;
}

// ---- the week ------------------------------------------------------------------------------------------------------

const withClaims = (e) => ({ ...e, claims: e.claims ?? expectedClaims(e.params?.category) });

// history: posts made or queued [{market, date, topic, params, claims?}]; planned: unbuilt slots of other weeks.
// availability: {market: {collectionKey: live lot count}} (missing = unknown); stockByMarket: {market: cars with own photos}.
// learned: {planBonus(market, {collection, claims, topic}, {rng})} or null. from: no slots before this date.
export function planWeek({ weekStart, markets, history = [], planned = [], availability = {}, stockByMarket = {}, cfg = strategyConfig(),
  schedule = scheduleConfig(), learned = null, seed = weekStart, from = null }) {
  const fixed = [...history, ...planned].map(withClaims);
  const factWeek = schedule.factEveryWeeks && Math.floor(daysApart(EPOCH, weekStart) / 7) % schedule.factEveryWeeks === 0;
  const pages = [], infeasible = [];

  for (const m of markets) {
    const mine = fixed.filter((e) => e.market === m.key);
    const ctx = { cfg, avail: availability[m.key], stock: stockByMarket[m.key] || 0, brands: brandMakes(m), learned, rng: makeRng(`${seed}|${m.key}`) };
    const pattern = schedule.perMarket?.[m.key]?.pattern || schedule.pattern;
    let needsIntro = !mine.some((e) => e.topic === 'how-it-works');
    const slots = [];
    for (const d of DAYS.filter((x) => pattern[x])) {
      const date = addDays(weekStart, DAYS.indexOf(d));
      if (from && date < from) continue;
      if (mine.some((e) => e.date === date && !e.planned)) continue;   // the Page already has a post that day
      let topic = pattern[d];
      if (needsIntro) { topic = 'how-it-works'; needsIntro = false; } else if (factWeek && d === schedule.factDay) topic = 'market-fact';
      const all = optionsFor(m, topic, ctx).map((opt) => ({ opt, block: staticBlock(m, opt, date, mine, cfg, ctx.avail), static: staticScore(m, opt, date, mine, ctx) }));
      const feasible = all.filter((x) => !x.block).sort((a, b) => b.static.score - a.static.score || a.opt.key.localeCompare(b.opt.key));
      slots.push({ id: `${weekStart}-${m.key}-${d}`, market: m.key, date, day: d, topic, all, feasible });
    }
    pages.push({ m, slots, size: slots.reduce((s, x) => s + x.feasible.length, 0) });
  }

  // Tightest Pages choose first; then each Page re-optimises against the others until nothing changes.
  pages.sort((a, b) => a.size - b.size || a.m.key.localeCompare(b.m.key));
  const chosen = new Map();
  const othersOf = (page) => pages.filter((p) => p !== page).flatMap((p) => chosen.get(p.m.key)?.choice || []);
  for (const page of pages) chosen.set(page.m.key, bestForPage(page, othersOf(page), cfg));
  for (let round = 0; round < 5; round++) {
    let changed = false;
    for (const page of pages) {
      const next = bestForPage(page, othersOf(page), cfg), prev = chosen.get(page.m.key);
      if (next && (!prev || tieKey(next.choice) !== tieKey(prev.choice))) { chosen.set(page.m.key, next); changed = true; }
    }
    if (!changed) break;
  }

  const slots = [], explanation = {};
  for (const page of pages) {
    const best = chosen.get(page.m.key);
    for (const [i, c] of (best?.choice || []).entries()) {
      const slot = page.slots[i], o = c.opt;
      const params = o.collection ? { category: o.collection } : {};
      slots.push({ id: slot.id, market: slot.market, date: slot.date, topic: o.topic, params, claims: o.claims, status: 'proposed',
        planner: 'auto', score: r2(c.static.score), ...(o.fallback ? { fallback: true } : {}) });
      explanation[slot.id] = explain(slot, c, best.choice, othersOf(page), cfg);
      if (o.info && slot.topic !== o.topic) {
        infeasible.push({ id: slot.id, market: slot.market, date: slot.date, wanted: slot.topic,
          reason: `no ${slot.topic} option is free of a recent category and has enough lots, so an information post goes out instead` });
      }
    }
  }
  slots.sort((a, b) => a.date.localeCompare(b.date) || a.market.localeCompare(b.market));
  return { slots, explanation, infeasible };
}

// Every option one slot could take right now, best first, each with its score or the hard rule that blocks it. The slot
// builder walks this list when its planned option cannot be made (no lots, no usable photos, a category taken since).
// entries: the Page's history and planned slots (not this one), with claims.
export function rankSlotOptions({ market: m, date, topic, entries, availability, stock = 0, cfg = strategyConfig(), learned = null, seed = date }) {
  const mine = entries.filter((e) => e.market === m.key).map(withClaims);
  const ctx = { cfg, avail: availability?.[m.key], stock, brands: brandMakes(m), learned, rng: makeRng(`${seed}|${m.key}|slot`) };
  const extra = topic === 'live-lots' ? optionsFor(m, 'lot-spotlight', ctx).map((o) => ({ ...o, fallback: !o.info, info: o.info })) : [];
  const seen = new Set();
  return [...optionsFor(m, topic, ctx), ...extra]
    .filter((o) => { const k = `${o.topic}|${o.key}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .map((opt) => ({ opt, block: staticBlock(m, opt, date, mine, cfg, ctx.avail), score: r2(staticScore(m, opt, date, mine, ctx).score) }))
    .sort((a, b) => (!!a.block - !!b.block) || b.score - a.score || a.opt.key.localeCompare(b.opt.key));
}

function explain(slot, c, choice, others, cfg) {
  const rest = choice.filter((x) => x.id !== slot.id);
  const runnersUp = slot.all.filter((x) => x.opt.key !== c.opt.key || x.opt.topic !== c.opt.topic)
    .map((x) => {
      if (x.block) return { option: x.opt.key, topic: x.opt.topic, score: r2(x.static.score), why: x.block };
      const clash = rest.map((p) => pairBlock({ ...slot, opt: x.opt }, p, cfg)).find(Boolean);
      if (clash) return { option: x.opt.key, topic: x.opt.topic, score: r2(x.static.score), why: clash };
      const pen = comboPenalty([{ ...slot, opt: x.opt }], others, cfg);
      return { option: x.opt.key, topic: x.opt.topic, score: r2(x.static.score - pen),
        why: `scored ${r2(x.static.score - pen)} against ${r2(c.static.score)}${pen ? ' after same-day clashes with other Pages' : ''}` };
    })
    .sort((a, b) => b.score - a.score).slice(0, 3);
  return { option: c.opt.key, topic: c.opt.topic, score: r2(c.static.score), parts: c.static.parts, penalties: c.static.penalties,
    learned: c.static.learned, claims: c.opt.claims, runnersUp };
}
