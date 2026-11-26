import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-jobs-'));
const S = await import('../lib/autopilot/state.js');

const T0 = new Date('2026-11-12T10:00:00Z');
const at = (min) => new Date(T0.getTime() + min * 60000);

beforeEach(() => fs.rmSync(path.join(process.env.CE_DATA, 'autopilot'), { recursive: true, force: true }));

test('jobs: a new job is claimed once and runs under a lease', () => {
  const j = S.claimJob('build:2026-11-16-ie-mon', { kind: 'build', payload: { slotId: '2026-11-16-ie-mon' }, now: T0 });
  assert.equal(j.status, 'running');
  assert.equal(j.attempts, 1);
  assert.equal(S.claimJob('build:2026-11-16-ie-mon', { kind: 'build', now: at(1) }), null, 'a running job with a live lease is not claimed again');
});

test('jobs: a finished job is never run again, even after a restart', () => {
  S.claimJob('build:a', { kind: 'build', now: T0 });
  S.finishJob('build:a', { status: 'done', result: { postId: 'p1' }, now: at(2) });
  assert.equal(S.claimJob('build:a', { kind: 'build', now: at(500) }), null);
  assert.equal(S.getJob('build:a').result.postId, 'p1');
  const skipped = S.claimJob('build:b', { kind: 'build', now: T0 });
  S.finishJob('build:b', { status: 'skipped', result: { reasons: ['no lots'] }, now: at(1) });
  assert.equal(S.claimJob('build:b', { kind: 'build', now: at(999) }), null);
  assert.ok(skipped);
});

test('jobs: a crash leaves a running job whose lease runs out; it is retried', () => {
  S.claimJob('build:c', { kind: 'build', now: T0, leaseMs: 20 * 60000 });
  assert.equal(S.claimJob('build:c', { kind: 'build', now: at(19) }), null);
  const again = S.claimJob('build:c', { kind: 'build', now: at(21) });
  assert.equal(again.attempts, 2);
  assert.match(again.history.at(-1).note, /lease/);
});

test('jobs: a failure is retried after backoff, then given up after maxAttempts', () => {
  const opts = { kind: 'build', maxAttempts: 3, backoffMin: [15, 60] };
  S.claimJob('build:d', { ...opts, now: T0 });
  S.finishJob('build:d', { status: 'failed', error: 'site down', now: at(1) });
  assert.equal(S.claimJob('build:d', { ...opts, now: at(10) }), null, 'waits 15 minutes');
  assert.equal(S.claimJob('build:d', { ...opts, now: at(17) }).attempts, 2);
  S.finishJob('build:d', { status: 'failed', error: 'site down', now: at(18) });
  assert.equal(S.claimJob('build:d', { ...opts, now: at(60) }), null, 'waits 60 minutes');
  assert.equal(S.claimJob('build:d', { ...opts, now: at(80) }).attempts, 3);
  S.finishJob('build:d', { status: 'failed', error: 'site down', now: at(81) });
  assert.equal(S.claimJob('build:d', { ...opts, now: at(2000) }), null);
  assert.equal(S.getJob('build:d').status, 'gave-up');
});

test('jobs: a held job is claimed again after retryMin, and holding never uses up its attempts', () => {
  const opts = { kind: 'build', maxAttempts: 3 };
  S.claimJob('build:h', { ...opts, now: T0 });
  for (let k = 0; k < 5; k++) {
    const t = k * 31;
    S.finishJob('build:h', { status: 'held', result: { postId: 'p' }, retryMin: 30, now: at(t + 1) });
    assert.equal(S.getJob('build:h').status, 'held');
    assert.equal(S.claimJob('build:h', { ...opts, now: at(t + 20) }), null, 'waits');
    assert.equal(S.claimJob('build:h', { ...opts, now: at(t + 31) })?.attempts, 1);
  }
  assert.equal(S.getJob('build:h').holds, 5);
});

test('jobs: listJobs filters by kind and status', () => {
  S.claimJob('plan:2026-11-16', { kind: 'plan', now: T0 });
  S.finishJob('plan:2026-11-16', { status: 'done', now: at(1) });
  S.claimJob('build:e', { kind: 'build', now: T0 });
  assert.deepEqual(S.listJobs({ kind: 'plan' }).map((j) => j.key), ['plan:2026-11-16']);
  assert.deepEqual(S.listJobs({ status: 'running' }).map((j) => j.key), ['build:e']);
});

test('lock: one autopilot at a time; a stale lock is taken over', () => {
  assert.equal(S.acquireLock({ owner: 'A', now: T0 }), true);
  assert.equal(S.acquireLock({ owner: 'B', now: at(1) }), false);
  S.heartbeat({ owner: 'A', now: at(2) });
  assert.equal(S.acquireLock({ owner: 'B', now: at(4) }), false, 'heartbeat 2 minutes old is live');
  assert.equal(S.acquireLock({ owner: 'B', now: at(6) }), true, 'heartbeat older than 3 minutes is stale');
  assert.equal(S.acquireLock({ owner: 'A', now: at(6) }), false);
  S.releaseLock({ owner: 'B' });
  assert.equal(S.acquireLock({ owner: 'A', now: at(7) }), true);
});

test('jobs: the file is written atomically and survives a reload', () => {
  S.claimJob('build:f', { kind: 'build', now: T0 });
  const raw = JSON.parse(fs.readFileSync(path.join(process.env.CE_DATA, 'autopilot', 'jobs.json'), 'utf8'));
  assert.equal(raw.jobs['build:f'].status, 'running');
  assert.ok(!fs.existsSync(path.join(process.env.CE_DATA, 'autopilot', 'jobs.json.tmp')));
});
