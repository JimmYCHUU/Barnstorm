import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A private copy of config/ and a fresh data folder per test, so nothing here reads or writes the real data/.
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-cfg-'));
const srcCfg = new URL('../config/', import.meta.url);
for (const f of fs.readdirSync(srcCfg)) {
  const from = new URL(f, srcCfg);
  if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(cfgDir, f));
}
process.env.CE_CONFIG = cfgDir;
beforeEach(() => { process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-learning-')); });

const { rng } = await import('../lib/rng.js');
const { dataDir, writeJson } = await import('../lib/store.js');
const { buildObservations, engagementScore, postsIndex, readMetrics, readOutcomes } = await import('../lib/learning/observations.js');
const { fitModel, effect, planBonus, captionBonus, explain, learningConfig, saveModel, loadModel, loadSnapshot, listSnapshots, rollback, reset,
  diffModels, refit, learner } = await import('../lib/learning/model.js');

const CFG = learningConfig();
const AT = '2026-11-01T19:00:00.000Z';
const entry = (id, collection, extra = {}) => ({ id, market: 'ie', topic: 'live-lots', collection, plannedFor: '2026-11-01', publishAt: AT,
  claims: [], angle: null, hookSources: [], makes: [], ...extra });
// One metrics snapshot whose weighted engagement rate is `rate` (likes only, weight 1).
const snap = (post_id, rate, { platform = 'facebook', reach = 1000, hours = 72, ...rest } = {}) => ({ post_id, platform,
  collected_at: new Date(Date.parse(AT) + hours * 36e5).toISOString(), reach, likes: Math.round(rate * reach), comments: 0, shares: 0,
  saves: 0, clicks: 0, ...rest });
// n posts of one collection, all at one engagement rate.
function arm(prefix, collection, n, rate, extra = {}) {
  const index = {}, metrics = [];
  for (let i = 0; i < n; i++) { const id = `${prefix}-${i}`; index[id] = entry(id, collection, extra); metrics.push(snap(id, rate)); }
  return { index, metrics };
}
const data = (...arms) => ({ index: Object.assign({}, ...arms.map((a) => a.index)), metrics: arms.flatMap((a) => a.metrics) });
const outcome = (collection, result, i) => ({ ts: `2026-11-0${1 + (i % 9)}T10:00:00.000Z`, market: 'ie', slotId: `${collection}-${result}-${i}`,
  collection, topic: 'live-lots', outcome: result, reasons: result === 'skipped' ? ['no safe photo'] : [] });
const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));

test('learning: with no data every effect and every bonus is zero', () => {
  const m = fitModel([], {}, CFG, []);
  for (const dim of ['collection', 'claim', 'angle', 'hookSource', 'topic', 'make']) {
    assert.deepEqual(effect(m, 'ie', dim, 'hybrid'), { mean: 0, sd: CFG.priorSd, n: 0, se: CFG.priorSd / Math.sqrt(CFG.priorStrength) });
  }
  const slot = { collection: 'hybrid', claims: ['hybrid'], topic: 'live-lots' };
  assert.equal(planBonus(m, 'ie', slot), 0);
  assert.equal(planBonus(m, 'ie', slot, { rng: rng(1) }), 0);   // nothing measured on the Page, so nothing to explore around
  assert.equal(captionBonus(m, 'ie', ['hybrid'], 'efficiency'), 0);
  assert.equal(captionBonus(m, 'ie', ['hybrid'], 'efficiency', { rng: rng(1) }), 0);
  assert.equal(planBonus(null, 'ie', slot), 0);
  assert.equal(planBonus(loadModel(), 'ie', slot), 0);           // nothing saved yet
});

test('learning: two posts with huge engagement barely move the estimate (shrinkage)', () => {
  const { index, metrics } = data(arm('t', 'toyota', 20, 0.02), arm('h', 'hybrid', 2, 0.4));   // 20x the Page's usual rate
  const m = fitModel(metrics, index, CFG);
  const e = effect(m, 'ie', 'collection', 'hybrid');
  assert.equal(e.n, 2);
  assert.ok(e.mean > 0, JSON.stringify(e));
  assert.ok(e.mean <= CFG.maxPostLogRatio * 2 / (2 + CFG.priorStrength) + 1e-12, JSON.stringify(e));
  assert.ok(e.mean < CFG.maxEffect / 2, JSON.stringify(e));
  assert.ok(e.mean < Math.log(20) / 10);
  assert.ok(planBonus(m, 'ie', { collection: 'hybrid' }) < 0.25 * CFG.maxPlanInfluence);
  assert.equal(effect(m, 'ie', 'collection', 'toyota').mean, 0);
});

test('learning: 20 consistent posts give a clear positive effect, clipped to maxEffect', () => {
  const { index, metrics } = data(arm('t', 'toyota', 25, 0.02), arm('h', 'hybrid', 20, 0.06));
  const m = fitModel(metrics, index, CFG);
  const e = effect(m, 'ie', 'collection', 'hybrid');
  assert.equal(e.n, 20);
  assert.equal(e.mean, CFG.maxEffect);
  assert.ok(e.sd > 0 && e.sd < CFG.priorSd);
  const hybrid = planBonus(m, 'ie', { collection: 'hybrid' }), toyota = planBonus(m, 'ie', { collection: 'toyota' });
  assert.ok(hybrid > toyota, `${hybrid} vs ${toyota}`);
  assert.ok(hybrid > 0.3 && hybrid <= CFG.maxPlanInfluence);
});

test('learning: baselines are per platform, and a post seen on both platforms counts once', () => {
  // Instagram runs at 5% and Facebook at 2%: posts at exactly those rates are average, not an effect.
  const index = {}, metrics = [];
  for (let i = 0; i < 10; i++) {
    index[`p${i}`] = entry(`p${i}`, i < 5 ? 'hybrid' : 'toyota');
    metrics.push(snap(`p${i}`, 0.02), snap(`p${i}`, 0.05, { platform: 'instagram' }));
  }
  const m = fitModel(metrics, index, CFG);
  assert.equal(m.baselines.ie.facebook.rate, 0.02);
  assert.equal(m.baselines.ie.instagram.rate, 0.05);
  assert.deepEqual([effect(m, 'ie', 'collection', 'hybrid').n, effect(m, 'ie', 'collection', 'hybrid').mean], [5, 0]);
});

test('learning: bonuses never leave their bounds, whatever the data', () => {
  const r = rng('bounds');
  const pick = (xs) => xs[Math.floor(r() * xs.length)];
  const cols = ['hybrid', 'toyota', 'nbox', 'manual'], claims = ['hybrid', 'people-carrier', 'kei', '4wd'];
  const angles = ['family-space', 'efficiency', 'enthusiast'], markets = ['ie', 'uk', 'cy'];
  for (let round = 0; round < 40; round++) {
    const index = {}, metrics = [];
    for (let i = 0, n = 1 + Math.floor(r() * 60); i < n; i++) {
      const id = `p${i}`, reach = 100 + Math.floor(r() * 1e6), wild = r() < 0.3;
      index[id] = entry(id, pick(cols), { market: pick(markets), topic: pick(['live-lots', 'lot-spotlight']), claims: [pick(claims), pick(claims)],
        angle: pick(angles), hookSources: [pick(['spec', 'grade', 'category'])], makes: [pick(['TOYOTA', 'HONDA'])] });
      for (const platform of ['facebook', 'instagram']) {
        if (r() < 0.3) continue;
        metrics.push({ post_id: id, platform, collected_at: new Date(Date.parse(AT) + (48 + r() * 500) * 36e5).toISOString(), reach,
          likes: wild ? Math.floor(r() * reach * 5) : 0, comments: Math.floor(r() * 1e4), shares: wild ? Math.floor(r() * 1e5) : 0,
          saves: Math.floor(r() * 50), clicks: Math.floor(r() * 50) });
      }
    }
    const outcomes = times(Math.floor(r() * 30), (i) => ({ ...outcome(pick(cols), r() < 0.5 ? 'ready' : 'skipped', i), market: pick(markets) }));
    const m = fitModel(metrics, index, CFG, outcomes);
    for (const dims of Object.values(m.effects)) {
      for (const arms of Object.values(dims)) for (const e of Object.values(arms)) assert.ok(Math.abs(e.mean) <= CFG.maxEffect, JSON.stringify(e));
    }
    for (let q = 0; q < 25; q++) {
      const market = pick([...markets, 'us']), slot = { collection: pick(cols), claims: [pick(claims), pick(claims)], topic: 'live-lots' };
      for (const p of [planBonus(m, market, slot, { cfg: CFG }), planBonus(m, market, slot, { rng: r, cfg: CFG })]) {
        assert.ok(Number.isFinite(p) && Math.abs(p) <= CFG.maxPlanInfluence, `${p}`);
      }
      const caps = [captionBonus(m, market, [pick(claims)], pick(angles), { cfg: CFG }), captionBonus(m, market, [pick(claims)], pick(angles), { rng: r, cfg: CFG })];
      for (const c of caps) {
        assert.ok(Number.isFinite(c) && Math.abs(c) <= CFG.maxCaptionInfluence, `${c}`);
      }
    }
  }
});

test('learning: Thompson sampling is deterministic for a seed and centred on the mean', () => {
  const { index, metrics } = data(arm('t', 'toyota', 20, 0.02), arm('h', 'hybrid', 10, 0.025));   // a moderate effect, far from the cap
  const m = fitModel(metrics, index, CFG);
  const slot = { collection: 'hybrid', claims: [], topic: 'live-lots' };
  const a = rng(42), b = rng(42);
  const xs = times(5, () => planBonus(m, 'ie', slot, { rng: a }));
  assert.deepEqual(xs, times(5, () => planBonus(m, 'ie', slot, { rng: b })));
  assert.ok(new Set(xs).size > 1, 'it explores');
  const mean = planBonus(m, 'ie', slot), r = rng(7);
  const avg = times(4000, () => planBonus(m, 'ie', slot, { rng: r, cfg: CFG })).reduce((s, x) => s + x, 0) / 4000;
  assert.ok(mean > 0);
  assert.ok(Math.abs(avg - mean) < 0.01, `${avg} vs ${mean}`);
  assert.equal(planBonus(m, 'ie', slot, { rng: rng(42), cfg: { ...CFG, explore: false } }), mean);
});

test('observations: low-reach and too-young snapshots are left out, and the latest snapshot wins', () => {
  const index = { a: entry('a', 'hybrid'), b: entry('b', 'hybrid'), c: entry('c', 'hybrid') };
  const recs = [
    snap('a', 0.02, { hours: 72 }), snap('a', 0.05, { hours: 200 }), snap('a', 0.09, { hours: 100 }),   // time decides, not file order
    snap('b', 0.05, { reach: 99 }),                                                                     // below minReach
    snap('c', 0.05, { hours: 47 }),                                                                     // younger than minAgeHours
    snap('nobody', 0.05),                                                                               // not a Barnstorm post
  ];
  const obs = buildObservations(recs, index, CFG);
  assert.equal(obs.length, 1);
  assert.equal(obs[0].post_id, 'a');
  assert.equal(obs[0].rate, 0.05);
  assert.deepEqual(buildObservations(obs, index, CFG), obs);   // idempotent: fitModel may be given either
});

test('observations: the score is weighted engagements over reach, falling back to impressions', () => {
  const s = engagementScore({ reach: 1000, likes: 10, comments: 2, shares: 1, saves: 1, clicks: 5 }, CFG.weights);
  assert.deepEqual(s, { engagements: 34, denominator: 1000, basis: 'reach', rate: 0.034 });
  const t = engagementScore({ impressions: 2000, likes: 20, comments: 'x' }, CFG.weights);
  assert.deepEqual(t, { engagements: 20, denominator: 2000, basis: 'impressions', rate: 0.01 });
  assert.equal(engagementScore({ likes: 5 }, CFG.weights).denominator, 0);
});

test('observations: metrics and outcomes are read from the data folder, skipping broken lines', () => {
  assert.deepEqual(readMetrics(), []);
  assert.deepEqual(readOutcomes(), []);
  fs.mkdirSync(path.join(dataDir(), 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(dataDir(), 'handoff', 'metrics.jsonl'), `${JSON.stringify(snap('a', 0.02))}\n{oops\n${JSON.stringify(snap('a', 0.03))}\n`);
  assert.equal(readMetrics().length, 2);
  fs.mkdirSync(path.join(dataDir(), 'autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dataDir(), 'autopilot', 'outcomes.jsonl'), `${JSON.stringify(outcome('hybrid', 'ready', 0))}\n`);
  assert.equal(readOutcomes()[0].collection, 'hybrid');
});

test('observations: postsIndex reads the features each post was built with', () => {
  writeJson(path.join(dataDir(), 'posts', 'p1', 'post.json'), { id: 'p1', market: 'ie', topic: 'live-lots', params: { category: 'hybrid' },
    plannedFor: '2026-11-04', claims: ['hybrid', 'hybrid'], caption: { a: 'x', selection: { angle: 'efficiency' } },
    autopilot: { publishAt: '2026-11-04T19:00:00.000Z' },
    cards: [
      { facts: { make: 'TOYOTA' }, hookOptions: [{ text: 'Hybrid, 4WD', source: 'spec' }], slots: { hook: 'Hybrid, 4WD' } },
      { facts: { make: 'honda' }, hookOptions: [{ text: 'Top marks', source: 'grade' }], slots: { hook: 'Jim wrote this' } },
      { facts: { make: 'TOYOTA' }, slots: {} },
    ] });
  writeJson(path.join(dataDir(), 'posts', 'p2', 'post.json'), { id: 'p2', market: 'uk', topic: 'how-it-works', params: {}, plannedFor: '2026-11-05' });
  const ix = postsIndex();
  assert.deepEqual(ix.p1, { id: 'p1', market: 'ie', topic: 'live-lots', collection: 'hybrid', plannedFor: '2026-11-04',
    publishAt: '2026-11-04T19:00:00.000Z', claims: ['hybrid'], angle: 'efficiency', hookSources: ['spec', 'custom', null], makes: ['TOYOTA', 'HONDA'],
    published: {} });
  assert.deepEqual([ix.p2.collection, ix.p2.claims, ix.p2.angle, ix.p2.hookSources, ix.p2.makes], [null, [], null, [], []]);
});

test('observations: the publisher\'s ack gives the real publish time for the age rule', () => {
  writeJson(path.join(dataDir(), 'posts', 'p1', 'post.json'), { id: 'p1', market: 'ie', topic: 'live-lots', params: { category: 'hybrid' }, plannedFor: '2026-11-04' });
  const rec = { post_id: 'p1', platform: 'facebook', collected_at: '2026-11-06T20:00:00Z', reach: 500, likes: 10, comments: 0, shares: 0, saves: null, clicks: null };
  // Without an ack the post is assumed to have gone out at the end of its day, so 44 hours later is too soon.
  assert.equal(buildObservations([rec], postsIndex(), CFG).length, 0);
  fs.mkdirSync(path.join(dataDir(), 'handoff'), { recursive: true });
  const ack = (platform, status, at) => JSON.stringify({ post_id: 'p1', idempotency_key: 'a'.repeat(64), revision: 1, platform, status, remote_id: 'x', published_at: at });
  fs.writeFileSync(path.join(dataDir(), 'handoff', 'acks.jsonl'), [ack('facebook', 'scheduled', '2026-11-04T10:00:00Z'),
    ack('facebook', 'published', '2026-11-04T19:00:04Z'), ack('instagram', 'published', '2026-11-05T19:00:00Z')].join('\n'));
  const ix = postsIndex();
  assert.deepEqual(ix.p1.published, { facebook: '2026-11-04T19:00:04Z', instagram: '2026-11-05T19:00:00Z' });
  assert.equal(buildObservations([rec], ix, CFG).length, 1);                                    // 49 hours after it went live
  assert.equal(buildObservations([{ ...rec, platform: 'instagram' }], ix, CFG).length, 0);     // 25 hours on Instagram
});

test('learning: only posts from the newest windowDays count', () => {
  const { index, metrics } = data(arm('t', 'toyota', 10, 0.02), arm('h', 'hybrid', 10, 0.06));
  const old = { ...entry('old', 'manual'), plannedFor: '2026-01-01', publishAt: '2026-01-01T19:00:00.000Z' };
  const m = fitModel([...metrics, { ...snap('old', 0.5), collected_at: '2026-01-10T00:00:00.000Z' }], { ...index, old }, CFG);
  assert.equal(effect(m, 'ie', 'collection', 'manual', { cfg: CFG }).n, 0);
  assert.equal(m.counts.posts, 20);
  assert.equal(effect(fitModel([...metrics, { ...snap('old', 0.5), collected_at: '2026-01-10T00:00:00.000Z' }], { ...index, old },
    { ...CFG, windowDays: 0 }), 'ie', 'collection', 'manual', { cfg: CFG }).n, 1);
});

test('learning: build reliability is a Beta(1,1) estimate of ready vs skipped', () => {
  const outcomes = [...times(8, (i) => outcome('hybrid', 'ready', i)), ...times(2, (i) => outcome('hybrid', 'skipped', i)),
    ...times(4, (i) => outcome('convertibles', 'skipped', i)), outcome('hybrid', 'failed', 0)];
  const m = fitModel([], {}, CFG, outcomes);
  assert.deepEqual(m.reliability.ie.hybrid, { ready: 8, skipped: 2, mean: 0.75 });
  assert.equal(m.reliability.ie.convertibles.mean, 1 / 6);
  const good = planBonus(m, 'ie', { collection: 'hybrid' }), bad = planBonus(m, 'ie', { collection: 'convertibles' });
  assert.ok(good > 0 && bad < 0, `${good} ${bad}`);
  assert.equal(planBonus(m, 'ie', { collection: 'nbox' }), 0);
  for (const b of [good, bad]) assert.ok(Math.abs(b) <= CFG.reliabilityWeight * CFG.maxPlanInfluence);
  assert.equal(explain(m, 'ie', 'reliability', 'hybrid'), 'Ireland hybrid builds: 8 ready and 2 skipped, so about 75% of them build.');
});

test('learning: enabled false makes every bonus 0', () => {
  const { index, metrics } = data(arm('t', 'toyota', 25, 0.02), arm('h', 'hybrid', 20, 0.06, { claims: ['hybrid'], angle: 'efficiency' }));
  const m = fitModel(metrics, index, CFG, times(5, (i) => outcome('hybrid', 'ready', i)));
  const off = { ...CFG, enabled: false };
  assert.equal(planBonus(m, 'ie', { collection: 'hybrid', claims: ['hybrid'] }, { cfg: off }), 0);
  assert.equal(planBonus(m, 'ie', { collection: 'hybrid' }, { cfg: off, rng: rng(3) }), 0);
  assert.equal(captionBonus(m, 'ie', ['hybrid'], 'efficiency', { cfg: off }), 0);
  const file = path.join(cfgDir, 'learning.json'), saved = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), enabled: false }));
    assert.equal(learningConfig().enabled, false);
    assert.equal(planBonus(m, 'ie', { collection: 'hybrid' }), 0);
    assert.equal(captionBonus(m, 'ie', ['hybrid'], 'efficiency'), 0);
  } finally { fs.writeFileSync(file, saved); }
  assert.ok(planBonus(m, 'ie', { collection: 'hybrid' }) > 0);
  assert.ok(captionBonus(m, 'ie', ['hybrid'], 'efficiency') > 0);
});

test('learning: config is read with defaults and hard ceilings', () => {
  const file = path.join(cfgDir, 'learning.json'), saved = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, JSON.stringify({ maxPlanInfluence: 50, maxCaptionInfluence: 'lots', priorStrength: 0, weights: { likes: 2 } }));
    const c = learningConfig();
    assert.equal(c.maxPlanInfluence, 2);
    assert.equal(c.maxCaptionInfluence, 0.1);
    assert.equal(c.priorStrength, 1);
    assert.deepEqual([c.weights.likes, c.weights.comments, c.enabled], [2, 3, true]);
  } finally { fs.writeFileSync(file, saved); }
});

test('learning: every save is a snapshot; rollback restores and pins one; reset clears to zero', () => {
  const up = data(arm('t', 'toyota', 25, 0.02), arm('h', 'hybrid', 20, 0.06));
  const down = data(arm('t', 'toyota', 25, 0.02), arm('h', 'hybrid', 20, 0.01));
  const first = fitModel(up.metrics, up.index, CFG), second = fitModel(down.metrics, down.index, CFG);
  const id1 = saveModel(first);
  assert.equal(saveModel(fitModel(up.metrics, up.index, CFG)), id1);  // a refit that learned nothing new adds no snapshot
  const id2 = saveModel(second);
  assert.ok(id1 && id2 && id1 !== id2);
  assert.deepEqual(listSnapshots().map((s) => s.id), [id2, id1]);   // newest first
  assert.ok(effect(loadModel(), 'ie', 'collection', 'hybrid').mean < 0);
  const change = diffModels(loadSnapshot(id1), loadSnapshot(id2)).find((d) => d.dim === 'collection' && d.value === 'hybrid');
  assert.deepEqual([change.before, change.nAfter], [CFG.maxEffect, 20]);
  assert.ok(change.change < -CFG.maxEffect);

  rollback(id1);
  assert.equal(effect(loadModel(), 'ie', 'collection', 'hybrid').mean, CFG.maxEffect);
  assert.equal(loadModel().pinned, true);
  assert.equal(loadModel().restoredFrom, id1);
  assert.equal(saveModel(second), null);                             // the hourly refit does not undo a rollback
  assert.equal(effect(loadModel(), 'ie', 'collection', 'hybrid').mean, CFG.maxEffect);
  const id3 = saveModel(second, { force: true });                    // a deliberate fit does
  assert.ok(id3 && !loadModel().pinned);
  assert.ok(effect(loadModel(), 'ie', 'collection', 'hybrid').mean < 0);

  reset();
  const z = loadModel();
  assert.equal(z.pinned, true);
  assert.equal(planBonus(z, 'ie', { collection: 'hybrid' }), 0);
  assert.equal(listSnapshots().length, 3);                           // reset keeps snapshots, so it can be undone too
  assert.throws(() => rollback('no-such-snapshot'), /snapshot/);
  assert.ok(fs.readFileSync(path.join(dataDir(), 'learning', 'history.jsonl'), 'utf8').includes('"rollback"'));
});

test('learning: learner() reads the model once and draws each arm once per planning run', () => {
  const { index, metrics } = data(arm('t', 'toyota', 20, 0.02), arm('h', 'hybrid', 10, 0.025));
  saveModel(fitModel(metrics, index, CFG));
  const run = learner(), r = rng('2026-11-16|ie'), slot = { collection: 'hybrid', claims: [], topic: 'live-lots' };
  const first = run.planBonus('ie', slot, { rng: r });
  assert.equal(run.planBonus('ie', slot, { rng: r }), first);                     // the same option scores the same all through one plan
  assert.equal(learner().planBonus('ie', slot, { rng: rng('2026-11-16|ie') }), first);   // and the run replays from its seed
  assert.notEqual(learner().planBonus('ie', slot, { rng: rng('2026-11-23|ie') }), first);
  assert.equal(run.planBonus('ie', slot), planBonus(loadModel(), 'ie', slot));    // no rng: the estimate itself
  assert.ok(Math.abs(run.captionBonus('ie', [], 'efficiency', { rng: r })) <= CFG.maxCaptionInfluence);
  assert.equal(learner(loadModel(), { ...CFG, enabled: false }).planBonus('ie', slot, { rng: rng(1) }), 0);
  // With nothing measured the planner's random stream is left untouched.
  const quiet = rng(5), untouched = rng(5);
  learner(fitModel([], {}, CFG)).planBonus('ie', slot, { rng: quiet });
  assert.equal(quiet(), untouched());
});

test('learning: refit() fits on the recorded metrics, acks and outcomes in the data folder', () => {
  for (const [id, category] of [['p1', 'hybrid'], ['p2', 'toyota'], ['p3', 'toyota']]) {
    writeJson(path.join(dataDir(), 'posts', id, 'post.json'), { id, market: 'ie', topic: 'live-lots', params: { category }, plannedFor: '2026-11-01' });
  }
  fs.mkdirSync(path.join(dataDir(), 'handoff'), { recursive: true });
  fs.writeFileSync(path.join(dataDir(), 'handoff', 'metrics.jsonl'), [snap('p1', 0.06), snap('p2', 0.02), snap('p3', 0.02)].map((x) => JSON.stringify(x)).join('\n'));
  fs.mkdirSync(path.join(dataDir(), 'autopilot'), { recursive: true });
  fs.writeFileSync(path.join(dataDir(), 'autopilot', 'outcomes.jsonl'), JSON.stringify(outcome('hybrid', 'ready', 0)));
  const { id, model } = refit();
  assert.ok(id);
  assert.equal(loadModel().snapshot, id);
  assert.deepEqual([model.counts.posts, model.counts.outcomes], [3, 1]);
  assert.ok(effect(model, 'ie', 'collection', 'hybrid').mean > 0);
});

test('learning: explain() gives one plain sentence', () => {
  const { index, metrics } = data(arm('t', 'toyota', 25, 0.02), arm('h', 'hybrid', 20, 0.06));
  const m = fitModel(metrics, index, CFG);
  assert.equal(explain(m, 'ie', 'collection', 'hybrid'),
    'Ireland hybrid posts: +0.50 from 20 posts, reach-weighted engagement 6.0% vs 2.0% baseline (held at the 0.50 cap).');
  assert.equal(explain(m, 'ie', 'collection', 'toyota'), 'Ireland toyota posts: +0.00 from 25 posts, reach-weighted engagement 2.0% vs 2.0% baseline.');
  assert.equal(explain(m, 'uk', 'collection', 'hybrid'), 'The UK hybrid posts: no measured posts yet, so no effect.');
});
