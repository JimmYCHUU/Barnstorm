// One autopilot cycle (AUTOMATION_ARCHITECTURE.md §5): plan weeks that have no plan, build each slot inside its build
// window, re-check ready packages shortly before they go out, take in feedback, and write a status file. Each step is a
// durable job, so a restart never repeats finished work, and one failing step never stops the others.
import path from 'node:path';
import { dataDir, readJson, writeJson } from '../store.js';
import { planFile } from '../planner.js';
import { addDays, mondayOf } from '../text/dates.js';
import { dateIn, addHours } from '../time.js';
import { claimJob, finishJob, getJob } from './state.js';
import { autopilotConfig, scheduleFor } from './autobuild.js';
import { createMeter } from './meter.js';

const OPEN = new Set(['proposed', 'accepted']);

function jobOpts(cfg, kind) {
  return { kind, leaseMs: cfg.jobs.leaseMinutes * 60000, maxAttempts: cfg.jobs.maxAttempts, backoffMin: cfg.jobs.backoffMinutes };
}

// The weeks the autopilot looks after: the one that holds tomorrow, and the next.
export function weeksFor(now) {
  const tomorrow = addDays(dateIn('UTC', now), 1), first = mondayOf(tomorrow);
  return [first, addDays(first, 7)];
}

const loadPlan = (week) => readJson(planFile(dataDir(), week), null);
const savePlan = (plan) => writeJson(planFile(dataDir(), plan.weekStart), plan);

// Gemini calls already spent today (UTC), so the day's budget holds across cycles and restarts.
const budgetFile = (now) => path.join(dataDir(), 'autopilot', `budget-${dateIn('UTC', now)}.json`);
function dayMeter(now, cfg) {
  const spent = readJson(budgetFile(now), { gemini: 0 }).gemini || 0;
  return { meter: createMeter({ gemini: Math.max(0, cfg.budgets.day.gemini - spent) }), spent };
}

async function planDue(now, deps, cfg, out) {
  for (const week of weeksFor(now)) {
    if (loadPlan(week)?.slots?.length) continue;   // a plan exists (made by the autopilot or by hand): it is kept
    const job = claimJob(`plan:${week}`, { ...jobOpts(cfg, 'plan'), now });
    if (!job) continue;
    try {
      const from = addDays(dateIn('UTC', now), 1);
      const r = await deps.planWeek({ weekStart: week, from });
      savePlan({ weekStart: week, createdAt: now.toISOString(), planner: 'auto', slots: r.slots.map((s) => ({ ...s, status: 'accepted' })),
        explanation: r.explanation, infeasible: r.infeasible });
      finishJob(job.key, { status: 'done', result: { slots: r.slots.length }, now });
      out.planned.push({ week, slots: r.slots.length });
    } catch (e) {
      finishJob(job.key, { status: 'failed', error: e.message, now });
      out.errors.push({ step: 'plan', week, error: e.message });
    }
  }
}

async function buildDue(now, deps, cfg, out) {
  const { meter, spent } = dayMeter(now, cfg);
  for (const week of weeksFor(now)) {
    const plan = loadPlan(week);
    if (!plan) continue;
    for (const slot of plan.slots) {
      if (!OPEN.has(slot.status) || slot.postId) continue;
      const { publishAt } = scheduleFor(slot, cfg);
      const from = addHours(publishAt, -cfg.buildLeadHours), until = addHours(publishAt, -cfg.minLeadHours);
      if (now < from) continue;
      const key = `build:${slot.id}`;
      if (now >= until) {   // the window closed without a build (the server was down): record it, never build late
        if (getJob(key)?.status === 'done') continue;
        const job = claimJob(key, { ...jobOpts(cfg, 'build'), now }) || getJob(key);
        if (slot.heldPostId) {   // still held for its Instagram halls: never posted with navy bands, and its post is set aside
          const last = job?.result?.reasons?.[0] || (slot.note || '').replace(/^Held: /, '');
          const why = `Not posted: its Instagram pictures still had navy bands when the build window closed at ${until.toISOString()}. Last check: ${last}`;
          try { await deps.setAside(slot.heldPostId, why); } catch (e) { out.errors.push({ step: 'build', slotId: slot.id, error: e.message }); continue; }
          if (['running', 'held'].includes(job?.status)) finishJob(key, { status: 'skipped', result: { reasons: [why] }, now });
          Object.assign(slot, { status: 'skipped', note: why });
          delete slot.heldPostId;
          savePlan(plan);
          deps.recordOutcome({ ts: now.toISOString(), market: slot.market, slotId: slot.id, collection: slot.params?.category || null, topic: slot.topic,
            outcome: 'skipped', reasons: [why], attempts: job?.holds || 0 });
          out.skipped.push({ slotId: slot.id, reasons: [why] });
          continue;
        }
        if (job?.status === 'running') finishJob(key, { status: 'skipped', result: { reasons: ['build window passed'] }, now });
        Object.assign(slot, { status: 'skipped', note: `Not built: its build window closed at ${until.toISOString()}.` });
        savePlan(plan);
        out.missed.push(slot.id);
        continue;
      }
      const job = claimJob(key, { ...jobOpts(cfg, 'build'), payload: { slotId: slot.id }, now });
      if (!job) continue;
      try {
        const r = await deps.buildSlot(slot, { dayMeter: meter });
        if (r.status === 'held') {   // its Instagram pictures have navy bands: it waits as a draft and is tried again (Jim, 11 Nov 2026)
          Object.assign(slot, { heldPostId: r.postId, note: `Held: ${r.reasons[0]}` });
          savePlan(plan);
          finishJob(key, { status: 'held', result: r, now, retryMin: cfg.holdRetryMinutes ?? 30 });
          out.held.push({ slotId: slot.id, postId: r.postId, reasons: r.reasons });
          continue;
        }
        delete slot.heldPostId;
        if (r.status === 'done') Object.assign(slot, { status: 'built', postId: r.postId, note: r.attempts.length > 1 ? `Built after ${r.attempts.length} tries.` : undefined });
        else Object.assign(slot, { status: 'skipped', note: `Skipped: ${r.reasons.slice(0, 3).join(' | ')}` });
        savePlan(plan);
        finishJob(key, { status: r.status === 'done' ? 'done' : 'skipped', result: r, now });
        deps.recordOutcome({ ts: now.toISOString(), market: slot.market, slotId: slot.id, collection: slot.params?.category || null, topic: slot.topic,
          outcome: r.status === 'done' ? 'ready' : 'skipped', reasons: r.reasons || [], attempts: r.attempts.length });
        (r.status === 'done' ? out.built : out.skipped).push({ slotId: slot.id, ...(r.postId ? { postId: r.postId } : { reasons: r.reasons }) });
      } catch (e) {
        finishJob(key, { status: 'failed', error: e.message, now });
        out.errors.push({ step: 'build', slotId: slot.id, error: e.message });
      }
    }
  }
  writeJson(budgetFile(now), { gemini: spent + meter.used('gemini') });
}

async function revalidateDue(now, deps, cfg, out) {
  for (const pkg of await deps.listPackages({ status: 'ready' })) {
    const publishAt = new Date(pkg.publish_at_utc);
    if (now < addHours(publishAt, -cfg.revalidateLeadHours) || now >= publishAt) continue;
    const job = claimJob(`revalidate:${pkg.post_id}:r${pkg.revision}`, { ...jobOpts(cfg, 'revalidate'), now });
    if (!job) continue;
    try {
      const r = await deps.revalidate(pkg);
      if (!r.ok) await deps.retract(pkg.post_id, r.reason);
      finishJob(job.key, { status: 'done', result: r, now });
      out.revalidated.push({ postId: pkg.post_id, ok: r.ok, ...(r.ok ? {} : { reason: r.reason }) });
    } catch (e) {
      finishJob(job.key, { status: 'failed', error: e.message, now });
      out.errors.push({ step: 'revalidate', postId: pkg.post_id, error: e.message });
    }
  }
}

async function ingestDue(now, deps, cfg, out) {
  const job = claimJob(`ingest:${now.toISOString().slice(0, 13)}`, { ...jobOpts(cfg, 'ingest'), now });
  if (!job) return;
  try {
    out.ingested = await deps.ingest();
    finishJob(job.key, { status: 'done', result: out.ingested, now });
  } catch (e) {
    finishJob(job.key, { status: 'failed', error: e.message, now });
    out.errors.push({ step: 'ingest', error: e.message });
  }
}

// deps: planWeek({weekStart, from}), buildSlot(slot, {dayMeter}), listPackages({status}), revalidate(pkg), retract(postId, reason),
//       ingest(), recordOutcome(entry), setAside(postId, reason) (a held post whose build window closed).
export async function runCycle({ now = new Date(), deps, cfg = autopilotConfig() } = {}) {
  const out = { at: now.toISOString(), planned: [], built: [], held: [], skipped: [], missed: [], revalidated: [], ingested: null, errors: [] };
  if (!cfg.enabled) return { ...out, disabled: true };
  for (const [name, fn] of [['plan', planDue], ['build', buildDue], ['revalidate', revalidateDue], ['ingest', ingestDue]]) {
    try { await fn(now, deps, cfg, out); } catch (e) { out.errors.push({ step: name, error: e.message }); }
  }
  writeJson(path.join(dataDir(), 'autopilot', 'status.json'), { lastCycle: out, updatedAt: new Date().toISOString() });
  return out;
}
