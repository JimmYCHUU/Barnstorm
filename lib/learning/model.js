// The learning model: what engagement says about each Page's collections, claims, caption angles, cover hooks, topics and
// makes, as shrunk and capped effects, plus how reliably each collection builds. It may nudge the planner's and the caption
// engine's scores by a bounded amount and nothing else: every option it scores has already passed every rule, gate,
// privacy check and market restriction, and nothing here can change those. See docs/LEARNING_STRATEGY.md.
import fs from 'node:fs';
import path from 'node:path';
import { configPath } from '../config.js';
import { loadMarkets } from '../markets.js';
import { normal } from '../rng.js';
import { dataDir, readJson, writeJson } from '../store.js';
import { buildObservations, postTime, postsIndex, readMetrics, readOutcomes } from './observations.js';

export const DIMS = ['collection', 'claim', 'angle', 'hookSource', 'topic', 'make', 'angleClaim'];

const DEFAULTS = {
  enabled: true, priorStrength: 5, priorSd: 0.5, maxPostLogRatio: 0.75, maxEffect: 0.5, maxPlanInfluence: 1, maxCaptionInfluence: 0.1,
  reliabilityWeight: 0.2, minReach: 100, minAgeHours: 48, windowDays: 180, explore: true,
  planWeights: { collection: 0.5, claim: 0.3, topic: 0.2 }, captionWeights: { angle: 0.6, angleClaim: 0.4 },
  weights: { likes: 1, comments: 3, shares: 4, saves: 4, clicks: 2 },
};
// [min, max] for each number. config/learning.json cannot go past these, so a typo cannot make learning unbounded, and
// priorStrength has a floor so shrinkage can never be switched off.
const LIMITS = {
  priorStrength: [1, 1000], priorSd: [0.05, 2], maxPostLogRatio: [0.1, 2], maxEffect: [0, 1], maxPlanInfluence: [0, 2],
  maxCaptionInfluence: [0, 0.2], reliabilityWeight: [0, 1], minReach: [1, 1e9], minAgeHours: [0, 8760], windowDays: [0, 3650],
};

export function learningConfig() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(configPath('learning.json'), 'utf8')); } catch (e) {
    raw = e.code === 'ENOENT' ? {} : { enabled: false };   // a damaged file switches learning off rather than guessing
  }
  if (!raw || typeof raw !== 'object') raw = { enabled: false };
  const cfg = { ...DEFAULTS, enabled: raw.enabled !== false, explore: raw.explore !== false };
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    cfg[k] = typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? Math.min(hi, Math.max(lo, raw[k])) : DEFAULTS[k];
  }
  for (const k of ['weights', 'planWeights', 'captionWeights']) {
    cfg[k] = { ...DEFAULTS[k] };
    for (const [w, v] of Object.entries(raw[k] || {})) if (typeof v === 'number' && Number.isFinite(v) && v >= 0) cfg[k][w] = v;
  }
  return cfg;
}

const clip = (x, m) => Math.max(-m, Math.min(m, x));
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const ensure = (o, ...keys) => keys.reduce((x, k) => (x[k] ??= {}), o);
const FLOOR = 1e-4;   // stands in for a rate of 0 (log 0 is -Infinity); maxPostLogRatio then limits how much that post counts

// The settings a fit used, kept with the model so every snapshot says how its numbers were made.
const fitSettings = (cfg) => ({ priorStrength: cfg.priorStrength, priorSd: cfg.priorSd, maxPostLogRatio: cfg.maxPostLogRatio,
  maxEffect: cfg.maxEffect, minReach: cfg.minReach, minAgeHours: cfg.minAgeHours, windowDays: cfg.windowDays, weights: { ...cfg.weights } });

export function emptyModel(cfg = learningConfig()) {
  return { version: 1, fittedAt: null, pinned: false, config: fitSettings(cfg),
    counts: { metrics: 0, unmatched: 0, observations: 0, posts: 0, outcomes: 0 }, baselines: {}, markets: {}, effects: {}, reliability: {} };
}

// The values a post has on each dimension. Claims, makes and angle+claim pairs can be several per post.
export function postValues(f) {
  const one = (v) => (v ? [String(v)] : []), many = (xs) => [...new Set((xs || []).filter(Boolean).map(String))];
  const claims = many(f?.claims);
  return {
    collection: one(f?.collection), claim: claims, angle: one(f?.angle),
    hookSource: one(f?.hookSources?.[0]),   // the cover card's hook: the only one everybody scrolling past sees
    topic: one(f?.topic), make: many(f?.makes),
    angleClaim: f?.angle ? claims.map((c) => `${f.angle}+${c}`) : [],
  };
}

// Items within windowDays of the newest one, so last year's audience does not speak for today's. Items without a time go.
function recent(items, time, days) {
  if (!(days > 0)) return items;
  let newest = -Infinity;
  for (const x of items) { const t = time(x); if (Number.isFinite(t) && t > newest) newest = t; }
  return items.filter((x) => time(x) >= newest - days * 864e5);
}

// Shrinks an arm's mean towards 0 by n/(n+k), then caps it. sd blends the prior spread (worth k posts) with the arm's own.
function summarise(a, cfg) {
  const n = a.ys.length, k = cfg.priorStrength, raw = mean(a.ys), shrunk = (raw * n) / (n + k);
  const ss = a.ys.reduce((s, y) => s + (y - raw) ** 2, 0);
  return { n, mean: clip(shrunk, cfg.maxEffect), sd: Math.sqrt((k * cfg.priorSd ** 2 + ss) / (k + n - 1)), raw,
    clipped: Math.abs(shrunk) > cfg.maxEffect, rate: a.eng / a.den, baseRate: a.expected / a.den };
}

// observations: metrics records or buildObservations() output (either works). index: from observations.postsIndex().
// outcomes: the autopilot's build outcomes.
export function fitModel(observations, index = {}, cfg = learningConfig(), outcomes = []) {
  index ||= {};
  const records = Array.isArray(observations) ? observations : [], model = emptyModel(cfg);
  model.fittedAt = new Date().toISOString();
  const obs = recent(buildObservations(records, index, cfg), (o) => postTime(index[o.post_id], o), cfg.windowDays);
  Object.assign(model.counts, { metrics: records.length, unmatched: records.filter((r) => !index[r?.post_id]).length, observations: obs.length });

  // 1. Each Page's usual rate per platform: the median, so one viral post does not move it.
  const rates = {};
  for (const o of obs) (ensure(rates, o.market)[o.platform] ??= []).push(o.rate);
  for (const [m, byPlatform] of Object.entries(rates)) {
    for (const [p, xs] of Object.entries(byPlatform)) ensure(model.baselines, m)[p] = { rate: median(xs), n: xs.length };
  }

  // 2. Each post's log ratio to its Page's usual rate on that platform, limited to ±maxPostLogRatio, then averaged over
  // the platforms it went out on. Ratios make Facebook and Instagram (and small and large Pages) comparable.
  const posts = new Map();
  for (const o of obs) {
    const base = model.baselines[o.market][o.platform].rate, p = posts.get(o.post_id) || { market: o.market, ys: [], eng: 0, den: 0, expected: 0 };
    p.ys.push(clip(Math.log(Math.max(o.rate, FLOOR) / Math.max(base, FLOOR)), cfg.maxPostLogRatio));
    p.eng += o.engagements; p.den += o.denominator; p.expected += base * o.denominator;
    posts.set(o.post_id, p);
  }
  model.counts.posts = posts.size;

  // 3. Every post counts once towards each value it has on each dimension (per Page: audiences differ).
  const arms = {}, totals = {};
  for (const [id, p] of posts) {
    const y = mean(p.ys), vals = postValues(index[id]), t = (totals[p.market] ??= { posts: 0, eng: 0, den: 0 });
    t.posts++; t.eng += p.eng; t.den += p.den;
    for (const dim of DIMS) {
      for (const v of vals[dim]) {
        const a = (ensure(arms, p.market, dim)[v] ??= { ys: [], eng: 0, den: 0, expected: 0 });
        a.ys.push(y); a.eng += p.eng; a.den += p.den; a.expected += p.expected;
      }
    }
  }
  for (const [m, t] of Object.entries(totals)) model.markets[m] = { posts: t.posts, rate: t.eng / t.den };
  for (const [m, dims] of Object.entries(arms)) {
    for (const [dim, vals] of Object.entries(dims)) for (const [v, a] of Object.entries(vals)) ensure(model.effects, m, dim)[v] = summarise(a, cfg);
  }

  // 4. How reliably each collection builds: Beta(1,1) over ready vs skipped, so one skip is a hint, not a verdict.
  // Failures (crashes, outages) say nothing about the collection and are left out.
  const outs = recent((outcomes || []).filter((o) => o?.market && o.collection && (o.outcome === 'ready' || o.outcome === 'skipped')),
    (o) => Date.parse(o.ts), cfg.windowDays);
  for (const o of outs) {
    const r = (ensure(model.reliability, o.market)[o.collection] ??= { ready: 0, skipped: 0, mean: 0.5 });
    r[o.outcome]++;
    r.mean = (1 + r.ready) / (2 + r.ready + r.skipped);
  }
  model.counts.outcomes = outs.length;
  return model;
}

// An arm's effect as the current config allows it (capped again, in case maxEffect was lowered since the fit).
// Unknown arms: mean 0 with the prior's spread. se is the uncertainty of the mean, sd/√(n+k).
function armEffect(model, market, dim, value, cfg) {
  const k = model?.config?.priorStrength || cfg.priorStrength, priorSd = model?.config?.priorSd || cfg.priorSd;
  const e = value == null ? null : model?.effects?.[market]?.[dim]?.[String(value)], n = Number(e?.n);
  if (!(n > 0)) return { mean: 0, sd: priorSd, n: 0, se: priorSd / Math.sqrt(k) };
  const sd = Number.isFinite(e.sd) && e.sd >= 0 ? e.sd : priorSd;
  return { mean: clip(Number(e.mean) || 0, cfg.maxEffect), sd, n, se: sd / Math.sqrt(n + k) };
}

export function effect(model, market, dim, value, { cfg = learningConfig() } = {}) { return armEffect(model, market, dim, value, cfg); }

// Exploration starts once the Page has measured posts: with nothing measured there is nothing to explore around, and
// random nudges would only shuffle the plan.
const explores = (model, market, cfg, r) => !!(r && cfg.explore && model?.markets?.[market]?.posts > 0);

// One effect for scoring: a Thompson draw from Normal(mean, sd/√(n+k)) when exploring, else the estimate. Capped either way.
// With a draws Map each arm is drawn once and reused, so one planning run optimises against one sampled world.
function score(model, market, dim, value, cfg, r, draws) {
  const e = armEffect(model, market, dim, value, cfg);
  if (!r) return e.mean;
  const key = `${market}|${dim}|${value}`;
  if (draws?.has(key)) return draws.get(key);
  const x = clip(e.mean + normal(r) * e.se, cfg.maxEffect);
  draws?.set(key, x);
  return x;
}
const distinct = (xs) => [...new Set((xs || []).filter(Boolean).map(String))];

// Bonus for a planner option, in planner score units, never beyond ±maxPlanInfluence. A full-size effect on every
// engagement dimension earns the engagement share (1 - reliabilityWeight); reliability earns the rest.
// Pass cfg (learningConfig() once) when scoring many options, and rng (lib/rng.js, seeded) to explore; learner() does both.
export function planBonusDetail(model, market, { collection, claims = [], topic } = {}, { rng: r, cfg = learningConfig(), draws } = {}) {
  const parts = { collection: 0, claims: 0, topic: 0, reliability: 0 };
  if (!cfg.enabled || !model) return { bonus: 0, parts };
  const draw = explores(model, market, cfg, r) ? r : null, w = cfg.planWeights, rw = cfg.reliabilityWeight;
  const unit = cfg.maxEffect > 0 ? (cfg.maxPlanInfluence * (1 - rw)) / cfg.maxEffect : 0, cs = distinct(claims);
  const s = (dim, value) => score(model, market, dim, value, cfg, draw, draws);
  if (collection) parts.collection = unit * (w.collection || 0) * s('collection', collection);
  if (cs.length) parts.claims = unit * (w.claim || 0) * mean(cs.map((c) => s('claim', c)));
  if (topic) parts.topic = unit * (w.topic || 0) * s('topic', topic);
  const rel = collection ? Number(model.reliability?.[market]?.[collection]?.mean) : NaN;
  if (Number.isFinite(rel)) parts.reliability = cfg.maxPlanInfluence * rw * clip(2 * (rel - 0.5), 1);
  const sum = parts.collection + parts.claims + parts.topic + parts.reliability;
  return { bonus: Number.isFinite(sum) ? clip(sum, cfg.maxPlanInfluence) || 0 : 0, parts };
}
export const planBonus = (model, market, option, opts) => planBonusDetail(model, market, option, opts).bonus;

// Bonus for a caption candidate's angle on this post's claims, never beyond ±maxCaptionInfluence.
export function captionBonusDetail(model, market, claims, angle, { rng: r, cfg = learningConfig(), draws } = {}) {
  const parts = { angle: 0, angleClaims: 0 };
  if (!cfg.enabled || !model || !angle) return { bonus: 0, parts };
  const draw = explores(model, market, cfg, r) ? r : null, w = cfg.captionWeights, cs = distinct(claims);
  const unit = cfg.maxEffect > 0 ? cfg.maxCaptionInfluence / cfg.maxEffect : 0, s = (dim, value) => score(model, market, dim, value, cfg, draw, draws);
  parts.angle = unit * (w.angle || 0) * s('angle', angle);
  if (cs.length) parts.angleClaims = unit * (w.angleClaim || 0) * mean(cs.map((c) => s('angleClaim', `${angle}+${c}`)));
  const sum = parts.angle + parts.angleClaims;
  return { bonus: Number.isFinite(sum) ? clip(sum, cfg.maxCaptionInfluence) || 0 : 0, parts };
}
export const captionBonus = (model, market, claims, angle, opts) => captionBonusDetail(model, market, claims, angle, opts).bonus;

// What autoplan (planWeek's `learned`) and the caption engine take: the saved model and config read once, behind plain
// functions. Make one per planning run: with an rng, each arm is drawn once for the whole run and every option is
// compared in that one sampled world; a new run draws again. With no measured posts nothing is drawn at all, so the
// planner's own random stream (and so its plan) is exactly what it would be without learning.
export function learner(model = loadModel(), cfg = learningConfig()) {
  const draws = new Map();
  return {
    model, cfg,
    planBonus: (market, option, { rng } = {}) => planBonusDetail(model, market, option, { rng, cfg, draws }).bonus,
    planBonusDetail: (market, option, { rng } = {}) => planBonusDetail(model, market, option, { rng, cfg, draws }),
    captionBonus: (market, claims, angle, { rng } = {}) => captionBonusDetail(model, market, claims, angle, { rng, cfg, draws }).bonus,
    explain: (market, dim, value) => explain(model, market, dim, value),
  };
}

// ---- explanations ----
const LABEL = {
  collection: (v) => `${v} posts`,
  topic: (v) => `${v} posts`,
  claim: (v) => `posts claiming ${v}`,
  angle: (v) => `captions with the ${v} angle`,
  hookSource: (v) => `posts with a ${v} cover hook`,
  make: (v) => `posts featuring ${v.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())}`,
  angleClaim: (v) => { const [a, c] = v.split('+'); return `${a} captions on ${c} posts`; },
};
const capFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const pct = (x) => `${((Number(x) || 0) * 100).toFixed(1)}%`;
function place(market) {
  try { return loadMarkets().markets[market]?.country || String(market).toUpperCase(); } catch { return String(market).toUpperCase(); }
}

// One plain sentence about one arm, e.g. "Ireland hybrid posts: +0.18 from 9 posts, reach-weighted engagement 3.1% vs 2.6%
// baseline." The baseline is the Page's usual rate on the platforms those posts went out on. dim 'reliability' explains builds.
export function explain(model, market, dim, value) {
  const where = place(market), v = String(value);
  if (dim === 'reliability') {
    const r = model?.reliability?.[market]?.[v];
    if (!r) return capFirst(`${where} ${v} builds: no build outcomes yet, so no reliability term.`);
    return capFirst(`${where} ${v} builds: ${r.ready} ready and ${r.skipped} skipped, so about ${Math.round(r.mean * 100)}% of them build.`);
  }
  const what = capFirst(`${where} ${(LABEL[dim] || ((x) => `${dim} ${x} posts`))(v)}`), e = model?.effects?.[market]?.[dim]?.[v];
  if (!(e?.n > 0)) return `${what}: no measured posts yet, so no effect.`;
  const capped = e.clipped ? ` (held at the ${Number(model.config?.maxEffect ?? DEFAULTS.maxEffect).toFixed(2)} cap)` : '';
  return `${what}: ${e.mean >= 0 ? '+' : ''}${e.mean.toFixed(2)} from ${e.n} post${e.n === 1 ? '' : 's'}, `
    + `reach-weighted engagement ${pct(e.rate)} vs ${pct(e.baseRate)} baseline${capped}.`;
}

// What changed between two models, largest change first: the before/after view of every effect.
export function diffModels(before, after, { min = 0.01 } = {}) {
  const keys = new Map();
  for (const m of [before, after]) {
    for (const [market, dims] of Object.entries(m?.effects || {})) {
      for (const [dim, arms] of Object.entries(dims)) for (const value of Object.keys(arms)) keys.set(`${market}|${dim}|${value}`, { market, dim, value });
    }
  }
  const out = [];
  for (const { market, dim, value } of keys.values()) {
    const b = before?.effects?.[market]?.[dim]?.[value], a = after?.effects?.[market]?.[dim]?.[value];
    const change = (a?.mean || 0) - (b?.mean || 0);
    if (Math.abs(change) >= min) out.push({ market, dim, value, before: b?.mean || 0, after: a?.mean || 0, change, nBefore: b?.n || 0, nAfter: a?.n || 0 });
  }
  return out.sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
}

// ---- persistence: data/learning/model.json, a snapshot per saved change, and a history of saves, rollbacks and resets ----
const learnDir = () => path.join(dataDir(), 'learning');
const modelFile = () => path.join(learnDir(), 'model.json');
const snapDir = () => path.join(learnDir(), 'snapshots');
const snapFile = (id) => path.join(snapDir(), `${path.basename(String(id))}.json`);
const learned = (m) => JSON.stringify([m?.baselines, m?.effects, m?.reliability]);
function record(e) {
  fs.mkdirSync(learnDir(), { recursive: true });
  fs.appendFileSync(path.join(learnDir(), 'history.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...e })}\n`);
}
function newSnapshotId() {
  const base = new Date().toISOString().replace(/[:.]/g, '-');
  let id = base, n = 2;
  while (fs.existsSync(snapFile(id))) id = `${base}-${String(n++).padStart(3, '0')}`;
  return id;
}

// The model in use: the saved one, or an empty one (every bonus 0) when none is saved or the file is unreadable.
export function loadModel() {
  const m = readJson(modelFile());
  return m?.version === 1 && m.effects && typeof m.effects === 'object' ? m : emptyModel();
}
export const loadSnapshot = (id) => readJson(snapFile(id));

// Saves a fitted model and snapshots it; returns the snapshot id. A fit that learned nothing new keeps the current snapshot.
// After a rollback or reset the model is pinned: the hourly refit returns null and changes nothing until a deliberate
// fit (force), so a rollback cannot be quietly undone.
export function saveModel(model, { force = false } = {}) {
  const current = readJson(modelFile());
  if (current?.pinned && !force) return null;
  if (current?.snapshot && !current.pinned && learned(current) === learned(model)) return current.snapshot;
  const id = newSnapshotId(), saved = { ...model, pinned: false, snapshot: id };
  delete saved.restoredFrom;
  writeJson(snapFile(id), saved);
  writeJson(modelFile(), saved);
  record({ action: 'fit', id, posts: model.counts?.posts ?? 0, outcomes: model.counts?.outcomes ?? 0 });
  return id;
}

export function listSnapshots() {
  if (!fs.existsSync(snapDir())) return [];
  return fs.readdirSync(snapDir()).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort().reverse()
    .map((id) => { const m = loadSnapshot(id) || {}; return { id, fittedAt: m.fittedAt || null, posts: m.counts?.posts ?? 0, outcomes: m.counts?.outcomes ?? 0 }; });
}

// Puts a snapshot back in use and pins it.
export function rollback(id) {
  const snap = loadSnapshot(id);
  if (!snap) throw new Error(`No learning snapshot "${id}" (see listSnapshots or: node scripts/learning.js show)`);
  const m = { ...snap, pinned: true, restoredFrom: String(id), restoredAt: new Date().toISOString() };
  writeJson(modelFile(), m);
  record({ action: 'rollback', id: String(id) });
  return m;
}

// Forgets what was learned: an empty, pinned model, so every bonus is 0 until a deliberate fit. Snapshots are kept, so
// a reset can itself be rolled back.
export function reset() {
  const m = { ...emptyModel(), pinned: true, resetAt: new Date().toISOString() };
  writeJson(modelFile(), m);
  record({ action: 'reset' });
  return m;
}

// The autopilot's ingest step: fit on everything recorded so far and save it. Returns the snapshot id (null when pinned).
export function refit({ force = false, cfg = learningConfig() } = {}) {
  const model = fitModel(readMetrics(), postsIndex(), cfg, readOutcomes());
  return { id: saveModel(model, { force }), model };
}
