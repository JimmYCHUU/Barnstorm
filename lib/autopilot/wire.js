// The autopilot's real dependencies: live Carbarn data, the photo pipeline, the caption engine, the quality gates, the
// handoff outbox and inbox, and learning. Everything the cycle and the slot builder need is assembled here, so those
// modules stay testable with stubs.
import fs from 'node:fs';
import path from 'node:path';
import { allMarkets, market as getMarket } from '../markets.js';
import { history } from '../history.js';
import * as store from '../store.js';
import { claimsOfPost, expectedClaims } from '../taxonomy.js';
import { planWeek, strategyConfig } from '../autoplan.js';
import { buildPost, setStatus, defaultDeps, redrawHalls } from '../build.js';
import { autoQA } from '../autoqa.js';
import { UserError } from '../errors.js';
import { plannedAround, planFile } from '../planner.js';
import * as source from '../sources/carbarn.js';
import { collections } from '../collections.js';
import { rankStock, yardPhotos } from '../topics/stock.js';
import { lotPhotos } from '../topics/lot-card.js';
import { bestPhoto, preparePhoto, pipelineDeps } from '../vision/photo-pipeline.js';
import { dateIn, addHours } from '../time.js';
import { addDays, mondayOf } from '../text/dates.js';
import { rng } from '../rng.js';
import { buildSlot, autopilotConfig, scheduleFor } from './autobuild.js';
import { runCycle, weeksFor } from './cycle.js';
import { startAutopilot } from './scheduler.js';
import { listJobs, getJob } from './state.js';

const dataFile = (...p) => path.join(store.dataDir(), ...p);
const appendJsonl = (file, rec) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, JSON.stringify(rec) + '\n'); };

// ---- what the Page already has: posts made or queued, and slots planned, each with its category claims --------------
export function entries() {
  const out = [];
  for (const h of history()) {
    const post = h.postId ? store.getPost(h.postId) : null;
    out.push({ id: h.postId || `seed-${h.market}-${h.date}-${h.params?.category || h.topic}`, postId: h.postId || null, market: h.market, date: h.date,
      topic: h.topic, params: h.params || {}, claims: post?.claims?.length ? post.claims : post ? claimsOfPost(post) : expectedClaims(h.params?.category) });
  }
  const weeks = new Set();
  for (let w = -28; w <= 35; w += 7) weeks.add(addDays(mondayOf(dateIn('UTC')), w));
  for (const week of weeks) {
    for (const s of store.readJson(planFile(store.dataDir(), week), { slots: [] }).slots || []) {
      if (s.postId || !['proposed', 'accepted'].includes(s.status)) continue;
      out.push({ id: s.id, market: s.market, date: s.date, topic: s.topic, params: s.params || {}, claims: s.claims ?? expectedClaims(s.params?.category), planned: true });
    }
  }
  return out;
}

// ---- live counts and stock, fetched at most once a day --------------------------------------------------------------
async function daily(name, fetchAll) {
  const file = dataFile('autopilot', `${name}-${dateIn('UTC')}.json`);
  const kept = store.readJson(file, null);
  if (kept) return kept;
  const value = await fetchAll();
  store.writeJson(file, value);
  return value;
}

// Live lot counts for each Page's most relevant collections (the rest stay "unknown", which the planner treats as neutral).
export const availability = () => daily('availability', async () => {
  const cfg = strategyConfig(), out = {};
  for (const m of allMarkets()) {
    out[m.key] = {};
    const ranked = collections(m).slice(0, cfg.availabilityShortlist);
    for (const c of ranked) {
      try { out[m.key][c.key] = (await source.getCategory(m, c)).count; } catch { /* unknown */ }
    }
  }
  return out;
});

export const stockCounts = () => daily('stock', async () => {
  const out = {};
  for (const m of allMarkets()) {
    try { out[m.key] = rankStock(await source.getStockList(m)).length; } catch { out[m.key] = 0; }
  }
  return out;
});

// ---- learning --------------------------------------------------------------------------------------------------------
async function learned() {
  try {
    const L = await import('../learning/model.js');
    return L.learner();
  } catch { return null; }
}

// ---- photos: the photo pipeline with this slot's budget meter --------------------------------------------------------
export async function photoFns(meter) {
  const cfg = autopilotConfig();
  const gemini = await import('../providers/gemini.js');
  const deps = await pipelineDeps({
    enhancePhoto: gemini.hasGeminiKey() ? async (file, size, d = {}) => { d.meter?.take('gemini'); return gemini.enhancePhoto(file, size); } : null,
  });
  const ctx = { deps, meter };
  const cache = { cachePhoto: deps.cachePhoto };
  return {
    lotPhoto: (lot) => bestPhoto(lotPhotos(lot).map(source.photoUrl), { source: 'auction', house: lot.auctionHouse, role: 'hero', maxTries: cfg.photos.maxPhotosPerLot }, ctx),
    yardSet: async (s, { need = 4 } = {}) => {
      const yard = await yardPhotos(s, cache, cfg.photos.maxYardPhotos);
      const hero = await bestPhoto(yard.map((y) => y.url), { source: 'own', role: 'hero', maxTries: 4 }, ctx);
      if (!hero.photo) return { reason: `no outside photo of the whole car passed (${hero.reason})` };
      const gallery = [];
      for (const y of yard.filter((x) => x.url !== hero.photo.url)) {
        if (gallery.length >= need - 1) break;
        const r = await preparePhoto({ url: y.url, source: 'own', role: 'gallery' }, ctx);
        if (r.ok) gallery.push(r.photo);
      }
      return { hero: hero.photo, gallery };
    },
    infoPhoto: async (s) => {
      const yard = await yardPhotos(s, cache, 4);
      return bestPhoto(yard.map((y) => y.url), { source: 'own', role: 'info', maxTries: 3 }, ctx);
    },
  };
}

// ---- captions: the caption engine chooses; Caption A/B stay filled for the studio and posting pack -------------------
export async function writeCaption(post, m) {
  const C = await import('../text/caption-engine.js');
  const L = await learned();
  const recentCaptions = store.listPosts({ status: ['approved', 'exported', 'published'] })
    .filter((p) => p.id !== post.id && p.plannedFor >= addDays(post.plannedFor, -30))
    .map((p) => ({ market: p.market, date: p.plannedFor, text: p.caption?.platforms?.facebook || p.caption?.[p.caption?.chosen || 'a'] || '' }));
  const sel = await C.selectCaption(post, m, { recentCaptions, date: post.plannedFor, learned: L ? { angleBonus: L.captionBonus } : null,
    explore: { rng: rng(`${post.id}|caption`), epsilon: 0.1 } });
  if (!sel?.chosen) throw new UserError(`No caption passed the checks (${(sel?.alternatives || []).slice(0, 2).map((a) => (a.violations || []).join(', ')).join(' | ')})`);
  const record = C.captionRecord(sel);
  return { ...record, selection: { ...record.selection, valid: true } };
}

// ---- everything the slot builder needs ---------------------------------------------------------------------------------
export async function slotDeps() {
  const handoff = await import('../handoff/outbox.js');
  return {
    entries: entries(),
    availability: await availability().catch(() => ({})),
    stock: await stockCounts().catch(() => ({})),
    photoFns,
    writeCaption,
    buildPost: (opts, extra) => buildPost(opts, { ...defaultDeps(), ...extra }),
    autoQA: (post, ctx) => autoQA(post, ctx),
    setStatus: (post, status, extra) => setStatus(post, status, extra),
    savePost: async (post) => store.savePost(post),
    getPost: (id) => store.getPost(id),
    redrawHalls: (post) => redrawHalls(post),
    logEvent: store.logEvent,
    writePackage: (post, opts) => handoff.writePackage(post, {
      schedule: opts.schedule, validation: opts.validation,
      generation: { plan: { slotId: opts.generation?.plan?.slot_id, score: opts.generation?.plan?.score },
        aiUsage: { geminiCalls: opts.generation?.ai_usage?.gemini_calls ?? 0, estCostUsd: opts.generation?.ai_usage?.est_cost_usd ?? 0 } },
    }),
  };
}

// ---- revalidation shortly before posting -------------------------------------------------------------------------------
export async function revalidate(pkg) {
  const handoff = await import('../handoff/outbox.js');
  const man = handoff.readManifest(pkg.post_id), m = getMarket(man.market.key);
  for (const v of man.vehicles || []) {
    try {
      if (v.kind === 'auction-lot') {
        const id = String(v.ref).replace(/^lot:/, '');
        const now = await source.getLot(m, id);
        if (now.auctionDate !== v.auction_date) return { ok: false, reason: `lot ${id} moved to ${now.auctionDate}` };
        if (v.odometer_km != null && now.odometerKm !== v.odometer_km) return { ok: false, reason: `lot ${id} mileage changed` };
        if (v.grade != null && String(now.grade) !== String(v.grade)) return { ok: false, reason: `lot ${id} grade changed` };
      } else if (v.kind === 'stock') {
        const slug = String(v.url).split('/').pop();
        const now = await source.getStockVehicle(m, slug);
        if (now.status !== 'LIVE' || now.soldStatus) return { ok: false, reason: `${v.title} is no longer for sale` };
      }
    } catch (e) {
      if (e.notFound) return { ok: false, reason: `${v.title} is no longer listed` };
      throw e;   // the site is down: the job retries, the package stays as it is
    }
  }
  return { ok: true };
}

// ---- the cycle's dependencies ----------------------------------------------------------------------------------------
export async function cycleDeps() {
  const handoff = await import('../handoff/outbox.js');
  const inbox = await import('../handoff/inbox.js');
  return {
    planWeek: async ({ weekStart, from }) => {
      const L = await learned();
      const all = entries();
      return planWeek({ weekStart, from, markets: allMarkets(), history: all.filter((e) => !e.planned), planned: all.filter((e) => e.planned && !e.id.startsWith(weekStart)),
        availability: await availability().catch(() => ({})), stockByMarket: await stockCounts().catch(() => ({})),
        learned: L ? { planBonus: L.planBonus } : null, seed: weekStart });
    },
    buildSlot: async (slot, opts) => buildSlot(slot, await slotDeps(), opts),
    listPackages: async (q) => handoff.listPackages(q),
    revalidate,
    retract: async (postId, reason) => {
      await handoff.retractPackage(postId, reason);
      const p = store.getPost(postId);
      if (p) store.savePost({ ...p, autopilot: { ...(p.autopilot || {}), retracted: { at: new Date().toISOString(), reason } } });
    },
    ingest: async () => {
      const got = inbox.readInbox();
      const L = await import('../learning/model.js');
      const fit = L.refit();
      return { acks: got.acks.length, metrics: got.metrics.length, rejected: got.rejected.length, snapshot: fit?.id || null };
    },
    recordOutcome: (o) => appendJsonl(dataFile('autopilot', 'outcomes.jsonl'), o),
    // A post held for its Instagram halls whose build window closed: it never goes out with navy bands.
    setAside: async (postId, reason) => {
      const p = store.getPost(postId);
      if (p?.status === 'draft') await setStatus(p, 'rejected', { rejectedAt: new Date().toISOString(), rejectReason: reason, removedFromPlan: true, rejectedBy: 'autopilot' });
    },
  };
}

// ---- entry points -------------------------------------------------------------------------------------------------------
export async function runOnce(now = new Date()) { return runCycle({ now, deps: await cycleDeps() }); }

export async function startFromConfig() {
  const cfg = autopilotConfig();
  const deps = await cycleDeps();
  console.log(`Autopilot on: a cycle every ${cfg.tickSeconds} s. Packages go to ${(await import('../handoff/outbox.js')).outboxRoot()}.`);
  const hall = (await import('../providers/gemini.js')).hallSetup();
  if (!hall.on) console.warn(`Warning: posts with lot cards will be held, not handed off, because Gemini cannot draw the hall around their Instagram pictures: ${hall.why}.`);
  return startAutopilot({ cycle: () => runCycle({ deps }), tickMs: cfg.tickSeconds * 1000 });
}

export async function statusReport(now = new Date()) {
  const cfg = autopilotConfig();
  const status = store.readJson(dataFile('autopilot', 'status.json'), null);
  const due = [];
  for (const week of weeksFor(now)) {
    for (const s of store.readJson(planFile(store.dataDir(), week), { slots: [] }).slots || []) {
      const { publishAt } = scheduleFor(s, cfg);
      due.push({ slot: s.id, topic: s.topic, category: s.params?.category || null, status: s.status, postId: s.postId || null,
        buildFrom: addHours(publishAt, -cfg.buildLeadHours).toISOString(), publishAt: publishAt.toISOString(), note: s.note || null, job: getJob(`build:${s.id}`)?.status || null,
        ...(s.heldPostId ? { heldPostId: s.heldPostId } : {}) });
    }
  }
  const jobs = listJobs();
  const hall = (await import('../providers/gemini.js')).hallSetup();
  return { lastCycle: status?.lastCycle || null, jobs: { total: jobs.length, byStatus: jobs.reduce((o, j) => ({ ...o, [j.status]: (o[j.status] || 0) + 1 }), {}) },
    instagramHall: hall.on ? 'on: Gemini draws the hall around each lot photo' : `off, so posts with lot cards are held (never posted with navy bands), because ${hall.why}`, slots: due };
}

export async function previewPlan(week) {
  const deps = await cycleDeps();
  const weekStart = week ? mondayOf(week) : weeksFor(new Date())[1];
  const r = await deps.planWeek({ weekStart, from: addDays(dateIn('UTC'), 1) });
  return r.slots.map((s) => ({ ...s, why: r.explanation[s.id]?.runnersUp?.slice(0, 2) }));
}

export async function buildNow(slotId) {
  const week = slotId.slice(0, 10), plan = store.readJson(planFile(store.dataDir(), week), null);
  const slot = plan?.slots.find((s) => s.id === slotId);
  if (!slot) throw new Error(`No planned slot "${slotId}"`);
  const r = await buildSlot(slot, await slotDeps());
  if (r.status === 'held') Object.assign(slot, { heldPostId: r.postId, note: `Held: ${r.reasons[0]}` });
  else if (r.status === 'done') { Object.assign(slot, { status: 'built', postId: r.postId }); delete slot.heldPostId; }
  else { Object.assign(slot, { status: 'skipped', note: `Skipped: ${r.reasons.slice(0, 3).join(' | ')}` }); delete slot.heldPostId; }
  store.writeJson(planFile(store.dataDir(), week), plan);
  return r;
}
