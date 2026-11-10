// What learning measures: the publisher's metrics snapshots (latest valid one per post and platform), scored as weighted
// engagements per person reached, joined to the features each post was built with. Build outcomes are read here too.
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, listPosts } from '../store.js';

export const metricsFile = () => path.join(dataDir(), 'handoff', 'metrics.jsonl');
export const acksFile = () => path.join(dataDir(), 'handoff', 'acks.jsonl');
export const outcomesFile = () => path.join(dataDir(), 'autopilot', 'outcomes.jsonl');

// Append-only JSON lines written by other processes: a broken or half-written line is skipped, never fatal.
export function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((x) => x && typeof x === 'object' && !Array.isArray(x));
}
export const readMetrics = (file = metricsFile()) => readJsonl(file);
export const readAcks = (file = acksFile()) => readJsonl(file);
export const readOutcomes = (file = outcomesFile()) => readJsonl(file);

const count = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0; };
const uniq = (xs) => [...new Set(xs.filter(Boolean).map(String))];

// Weighted engagements over reach. Some posts only report impressions; those are a weaker denominator but better than none.
export function engagementScore(rec, weights) {
  let engagements = 0;
  for (const [k, w] of Object.entries(weights || {})) engagements += count(rec[k]) * count(w);
  const reach = count(rec.reach), denominator = reach || count(rec.impressions);
  return { engagements, denominator, basis: reach ? 'reach' : 'impressions', rate: denominator ? engagements / denominator : 0 };
}

// When the post went out on this platform, in ms. The publisher's ack is best, then the post's own (published, else
// autopilot-planned) time; failing those, the end of the planned day in UTC, which can only make a post look younger than
// it is, so the age rule errs towards leaving a snapshot out.
export function postTime(f, rec = {}) {
  for (const t of [rec?.published_at, f?.published?.[rec?.platform], f?.publishAt]) {
    const ms = Date.parse(t);
    if (Number.isFinite(ms)) return ms;
  }
  return Date.parse(`${f?.plannedFor}T23:59:59.999Z`);
}

// One observation per post and platform: the latest snapshot that is old enough and reached enough people. Early numbers
// are mostly noise (the feed is still distributing the post) and tiny audiences give rates like 3 likes from 20 people.
// Records for posts Barnstorm does not know are dropped. Running this on its own output gives the same output.
export function buildObservations(records, index, cfg) {
  const latest = new Map();
  for (const rec of records || []) {
    const f = index?.[rec?.post_id];
    if (!f?.market || typeof rec.platform !== 'string' || !rec.platform) continue;
    const at = Date.parse(rec.collected_at), ageHours = (at - postTime(f, rec)) / 36e5;
    if (!Number.isFinite(ageHours) || ageHours < cfg.minAgeHours) continue;
    const score = engagementScore(rec, cfg.weights);
    if (score.denominator < cfg.minReach) continue;
    const key = `${rec.post_id}|${rec.platform}`, prev = latest.get(key);
    if (prev && Date.parse(prev.collected_at) > at) continue;   // on a tie the later line wins: it is the newer write
    latest.set(key, { ...rec, market: f.market, ageHours, ...score });
  }
  return [...latest.values()];
}

// Which hook a card shows: the option it came from, 'custom' when someone typed their own, null when it has none.
const hookSource = (c) => (!c?.slots?.hook ? null : c.hookOptions?.find((h) => h.text === c.slots.hook)?.source || 'custom');

// The features learning can credit for a post's engagement. Old posts lack claims and caption angles; they still count for
// the dimensions they do have.
export function postFeatures(p) {
  const cards = Array.isArray(p.cards) ? p.cards : [];
  return {
    id: p.id,
    market: p.market || null,
    topic: p.topic || null,
    collection: p.params?.category || null,
    plannedFor: p.plannedFor || null,
    publishAt: p.published?.at || p.autopilot?.publishAt || null,
    claims: uniq(Array.isArray(p.claims) ? p.claims : []),
    angle: p.caption?.selection?.angle || null,
    hookSources: cards.map(hookSource),
    makes: uniq(cards.map((c) => (c?.facts?.make ? String(c.facts.make).trim().toUpperCase() : null))),
  };
}

// Every post's features, with the time each platform published it according to the publisher's acks (the latest
// 'published' ack wins: a revision republished later replaces the first).
export function postsIndex(posts = listPosts(), acks = readAcks()) {
  const out = {};
  for (const p of posts) if (p?.id) out[p.id] = { ...postFeatures(p), published: {} };
  for (const a of acks) {
    const f = out[a?.post_id];
    if (!f || a.status !== 'published' || typeof a.platform !== 'string' || !Number.isFinite(Date.parse(a.published_at))) continue;
    if (!f.published[a.platform] || Date.parse(a.published_at) > Date.parse(f.published[a.platform])) f.published[a.platform] = a.published_at;
  }
  return out;
}
