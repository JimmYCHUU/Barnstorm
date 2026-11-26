// Durable job state for the autopilot (AUTOMATION_ARCHITECTURE.md §4). Every unit of work (plan a week, build a slot,
// revalidate a package, ingest feedback) is a job keyed by an idempotency key. A finished job is never run again, a job
// whose process died is retried when its lease runs out, failures back off and give up, and a lock file keeps a second
// autopilot from running at the same time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, readJson, writeJson } from '../store.js';

const dir = () => path.join(dataDir(), 'autopilot');
const file = () => path.join(dir(), 'jobs.json');
const load = () => readJson(file(), { jobs: {} });
const save = (s) => writeJson(file(), s);
const iso = (t) => new Date(t).toISOString();

const TERMINAL = new Set(['done', 'skipped', 'gave-up']);

// The job to run now, marked running under a lease, or null when it is finished, running elsewhere, or backing off.
export function claimJob(key, { kind, payload = {}, now = new Date(), leaseMs = 20 * 60000, maxAttempts = 3, backoffMin = [15, 60] } = {}) {
  const s = load(), t = new Date(now).getTime();
  let j = s.jobs[key];
  if (j && TERMINAL.has(j.status)) return null;
  if (j?.status === 'running' && Date.parse(j.leaseUntil) > t) return null;
  if (['failed', 'held'].includes(j?.status) && Date.parse(j.retryAt) > t) return null;
  if (!j) j = { key, kind, payload, status: 'pending', attempts: 0, history: [], createdAt: iso(t) };
  if (j.status === 'running') j.history.push({ at: iso(t), note: `lease ran out (attempt ${j.attempts} did not finish)` });
  if (j.attempts >= maxAttempts) {
    j.status = 'gave-up';
    j.history.push({ at: iso(t), note: `gave up after ${j.attempts} attempts` });
    s.jobs[key] = j; save(s);
    return null;
  }
  Object.assign(j, { status: 'running', attempts: j.attempts + 1, startedAt: iso(t), leaseUntil: iso(t + leaseMs), maxAttempts, backoffMin,
    payload: { ...j.payload, ...payload } });
  s.jobs[key] = j; save(s);
  return structuredClone(j);
}

// status: 'done' | 'skipped' (both final) | 'failed' (retried after backoff until maxAttempts) | 'held' (waiting for something
// outside Barnstorm, such as Gemini drawing a hall: tried again after retryMin, as often as needed, never using up an attempt).
export function finishJob(key, { status, result = null, error = null, now = new Date(), retryMin = 30 }) {
  const s = load(), j = s.jobs[key], t = new Date(now).getTime();
  if (!j) throw new Error(`No job "${key}"`);
  j.history.push({ at: iso(t), status, ...(error ? { error: String(error).slice(0, 500) } : {}) });
  j.finishedAt = iso(t); delete j.leaseUntil;
  if (status === 'held') {
    Object.assign(j, { status, result, attempts: Math.max(0, j.attempts - 1), holds: (j.holds || 0) + 1, retryAt: iso(t + retryMin * 60000) });
    delete j.error;
  } else if (status === 'failed') {
    const wait = j.backoffMin?.[Math.min(j.attempts - 1, (j.backoffMin?.length || 1) - 1)] ?? 15;
    if (j.attempts >= (j.maxAttempts || 3)) { j.status = 'gave-up'; j.error = String(error || ''); }
    else { j.status = 'failed'; j.error = String(error || ''); j.retryAt = iso(t + wait * 60000); }
  } else {
    j.status = status; j.result = result; delete j.error; delete j.retryAt;
  }
  save(s);
  return structuredClone(j);
}

export const getJob = (key) => structuredClone(load().jobs[key] || null);
export const listJobs = ({ kind, status } = {}) => Object.values(load().jobs)
  .filter((j) => (!kind || j.kind === kind) && (!status || j.status === status)).map((j) => structuredClone(j));

// Forget a job so it can run again (a manual "try this slot again").
export function resetJob(key) { const s = load(); delete s.jobs[key]; save(s); }

// ---- one autopilot at a time --------------------------------------------------------------------------------------
const lockFile = () => path.join(dir(), 'lock');
const STALE_MS = 3 * 60000;

export function acquireLock({ owner = `${os.hostname()}:${process.pid}`, now = new Date(), staleMs = STALE_MS } = {}) {
  const cur = readJson(lockFile(), null), t = new Date(now).getTime();
  if (cur && cur.owner !== owner && t - Date.parse(cur.heartbeat) < staleMs) return false;
  writeJson(lockFile(), { owner, since: cur?.owner === owner ? cur.since : iso(t), heartbeat: iso(t), host: os.hostname(), pid: process.pid });
  return true;
}

export function heartbeat({ owner = `${os.hostname()}:${process.pid}`, now = new Date() } = {}) {
  const cur = readJson(lockFile(), null);
  if (cur?.owner === owner) writeJson(lockFile(), { ...cur, heartbeat: iso(now) });
}

export function releaseLock({ owner = `${os.hostname()}:${process.pid}` } = {}) {
  const cur = readJson(lockFile(), null);
  if (cur?.owner === owner) fs.rmSync(lockFile(), { force: true });
}

export const lockInfo = () => readJson(lockFile(), null);
