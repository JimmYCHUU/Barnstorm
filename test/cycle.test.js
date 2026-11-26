import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-cycle-'));
const { runCycle, weeksFor } = await import('../lib/autopilot/cycle.js');
const { autopilotConfig } = await import('../lib/autopilot/autobuild.js');
const { readJson } = await import('../lib/store.js');

beforeEach(() => { process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-cycle-')); });

const planOf = (week) => readJson(path.join(process.env.CE_DATA, 'plans', `${week}.json`), null);
const slot = (id, market, date, topic = 'live-lots', category = 'suv') => ({ id, market, date, topic, params: { category }, claims: [] });

function deps(over = {}) {
  const log = { plans: [], builds: [], outcomes: [], retracted: [], setAside: [] };
  return {
    log,
    planWeek: async ({ weekStart }) => { log.plans.push(weekStart); return { slots: [slot(`${weekStart}-ie-mon`, 'ie', weekStart), slot(`${weekStart}-ie-wed`, 'ie', weekStart.replace(/\d\d$/, (d) => String(+d + 2).padStart(2, '0')))], explanation: {}, infeasible: [] }; },
    buildSlot: async (s) => { log.builds.push(s.id); return { status: 'done', postId: `post-${s.id}`, attempts: [{}] }; },
    listPackages: async () => [],
    revalidate: async () => ({ ok: true }),
    retract: async (id, reason) => log.retracted.push([id, reason]),
    ingest: async () => ({ acks: 0, metrics: 0 }),
    recordOutcome: (o) => log.outcomes.push(o),
    setAside: async (id, reason) => log.setAside.push([id, reason]),
    ...over,
  };
}

// Tuesday 17 Nov 2026, 10:00 UTC.
const NOW = new Date('2026-11-17T10:00:00Z');

test('cycle: plans the week holding tomorrow and the next, once', async () => {
  assert.deepEqual(weeksFor(NOW), ['2026-11-16', '2026-11-23']);
  const d = deps();
  const r = await runCycle({ now: NOW, deps: d });
  assert.deepEqual(d.log.plans, ['2026-11-16', '2026-11-23']);
  assert.equal(r.planned.length, 2);
  assert.equal(planOf('2026-11-23').planner, 'auto');
  await runCycle({ now: new Date(NOW.getTime() + 60000), deps: d });
  assert.equal(d.log.plans.length, 2, 'not planned again');
});

test('cycle: a plan made by hand is kept', async () => {
  fs.mkdirSync(path.join(process.env.CE_DATA, 'plans'), { recursive: true });
  fs.writeFileSync(path.join(process.env.CE_DATA, 'plans', '2026-11-16.json'), JSON.stringify({ weekStart: '2026-11-16', slots: [slot('2026-11-16-uk-fri', 'uk', '2026-11-20')].map((s) => ({ ...s, status: 'accepted' })) }));
  const d = deps();
  await runCycle({ now: NOW, deps: d });
  assert.deepEqual(d.log.plans, ['2026-11-23']);
});

test('cycle: builds a slot only inside its window, once, and records the outcome', async () => {
  // Wed 18 Nov, Ireland 19:00 Dublin = 19:00 UTC: window opens 30 h before (Tue 13:00) and closes 4 h before (Wed 15:00).
  fs.mkdirSync(path.join(process.env.CE_DATA, 'plans'), { recursive: true });
  fs.writeFileSync(path.join(process.env.CE_DATA, 'plans', '2026-11-16.json'), JSON.stringify({ weekStart: '2026-11-16', slots: [{ ...slot('2026-11-16-ie-wed', 'ie', '2026-11-18'), status: 'accepted' }] }));
  const d = deps({ planWeek: async () => ({ slots: [], explanation: {}, infeasible: [] }) });
  await runCycle({ now: new Date('2026-11-17T12:00:00Z'), deps: d });
  assert.deepEqual(d.log.builds, [], 'too early');
  await runCycle({ now: new Date('2026-11-17T13:30:00Z'), deps: d });
  assert.deepEqual(d.log.builds, ['2026-11-16-ie-wed']);
  await runCycle({ now: new Date('2026-11-17T14:30:00Z'), deps: d });
  assert.equal(d.log.builds.length, 1, 'a built slot is never built again');
  const s = planOf('2026-11-16').slots[0];
  assert.equal(s.status, 'built');
  assert.equal(s.postId, 'post-2026-11-16-ie-wed');
  assert.equal(d.log.outcomes[0].outcome, 'ready');
});

test('cycle: a skipped slot says why; a missed window is recorded, never built late', async () => {
  fs.mkdirSync(path.join(process.env.CE_DATA, 'plans'), { recursive: true });
  fs.writeFileSync(path.join(process.env.CE_DATA, 'plans', '2026-11-16.json'), JSON.stringify({ weekStart: '2026-11-16', slots: [
    { ...slot('2026-11-16-ie-wed', 'ie', '2026-11-18'), status: 'accepted' },
    { ...slot('2026-11-16-uk-mon', 'uk', '2026-11-16'), status: 'accepted' },
  ] }));
  const d = deps({ planWeek: async () => ({ slots: [], explanation: {}, infeasible: [] }), buildSlot: async () => ({ status: 'skipped', attempts: [{}, {}], reasons: ['live-lots suv: no lots'] }) });
  const r = await runCycle({ now: new Date('2026-11-17T14:00:00Z'), deps: d });
  const plan = planOf('2026-11-16');
  assert.equal(plan.slots[0].status, 'skipped');
  assert.match(plan.slots[0].note, /no lots/);
  assert.equal(plan.slots[1].status, 'skipped');
  assert.match(plan.slots[1].note, /window closed/);
  assert.deepEqual(r.missed, ['2026-11-16-uk-mon']);
  assert.equal(d.log.outcomes[0].outcome, 'skipped');
});

// Jim, 11 Nov 2026: a post with navy bands on Instagram is held until Gemini draws the hall.
const HOLD = 'live-lots suv: Instagram card 1 has navy bands, not a hall drawn by Gemini, so the post is held and tried again later. Over the rate limit.';
const wedPlan = (over = {}) => {
  fs.mkdirSync(path.join(process.env.CE_DATA, 'plans'), { recursive: true });
  fs.writeFileSync(path.join(process.env.CE_DATA, 'plans', '2026-11-16.json'), JSON.stringify({ weekStart: '2026-11-16', slots: [{ ...slot('2026-11-16-ie-wed', 'ie', '2026-11-18'), status: 'accepted', ...over }] }));
};
const noPlan = async () => ({ slots: [], explanation: {}, infeasible: [] });

test('cycle: a held slot is tried again every holdRetryMinutes until Gemini draws the hall; holding never uses up its attempts', async () => {
  assert.equal(autopilotConfig().holdRetryMinutes, 30);
  wedPlan();   // window: Tue 13:00 to Wed 15:00 UTC
  const seen = [];
  const d = deps({ planWeek: noPlan, buildSlot: async (s) => {
    seen.push(s.heldPostId || null);
    return seen.length < 5 ? { status: 'held', postId: 'post-held', attempts: [{}], reasons: [HOLD] } : { status: 'done', postId: 'post-held', attempts: [{}] };
  } });
  const r = await runCycle({ now: new Date('2026-11-17T13:30:00Z'), deps: d });
  assert.deepEqual(r.held, [{ slotId: '2026-11-16-ie-wed', postId: 'post-held', reasons: [HOLD] }]);
  let s = planOf('2026-11-16').slots[0];
  assert.equal(s.status, 'accepted', 'still open');
  assert.equal(s.heldPostId, 'post-held');
  assert.match(s.note, /^Held: .*navy bands.*Over the rate limit/);
  await runCycle({ now: new Date('2026-11-17T13:50:00Z'), deps: d });
  assert.equal(seen.length, 1, 'waits half an hour');
  for (const t of ['14:01', '14:32', '15:03', '15:34']) await runCycle({ now: new Date(`2026-11-17T${t}:00Z`), deps: d });
  assert.deepEqual(seen, [null, 'post-held', 'post-held', 'post-held', 'post-held'], 'five tries, more than maxAttempts');
  s = planOf('2026-11-16').slots[0];
  assert.deepEqual([s.status, s.postId, s.heldPostId], ['built', 'post-held', undefined]);
  assert.deepEqual(d.log.outcomes.map((o) => o.outcome), ['ready'], 'only the final outcome is recorded');
});

test('cycle: a slot still held when its build window closes is skipped, never posted with navy bands, and its post is set aside', async () => {
  wedPlan();
  const d = deps({ planWeek: noPlan, buildSlot: async () => ({ status: 'held', postId: 'post-held', attempts: [{}], reasons: [HOLD] }) });
  await runCycle({ now: new Date('2026-11-18T14:40:00Z'), deps: d });
  const r = await runCycle({ now: new Date('2026-11-18T15:05:00Z'), deps: d });
  const s = planOf('2026-11-16').slots[0];
  assert.equal(s.status, 'skipped');
  assert.match(s.note, /^Not posted: its Instagram pictures still had navy bands when the build window closed at 2026-11-18T15:00:00\.000Z.*Over the rate limit/);
  assert.deepEqual(d.log.setAside.map((x) => x[0]), ['post-held']);
  assert.match(d.log.setAside[0][1], /navy bands/);
  assert.deepEqual(r.skipped.map((x) => x.slotId), ['2026-11-16-ie-wed']);
  assert.equal(d.log.outcomes.at(-1).outcome, 'skipped');
  assert.equal(readJson(path.join(process.env.CE_DATA, 'autopilot', 'jobs.json'), {}).jobs['build:2026-11-16-ie-wed'].status, 'skipped');
});

test('cycle: an exception is retried on a later cycle after backoff', async () => {
  fs.mkdirSync(path.join(process.env.CE_DATA, 'plans'), { recursive: true });
  fs.writeFileSync(path.join(process.env.CE_DATA, 'plans', '2026-11-16.json'), JSON.stringify({ weekStart: '2026-11-16', slots: [{ ...slot('2026-11-16-ie-wed', 'ie', '2026-11-18'), status: 'accepted' }] }));
  let calls = 0;
  const d = deps({ planWeek: async () => ({ slots: [], explanation: {}, infeasible: [] }), buildSlot: async () => { calls++; if (calls === 1) throw new Error('site down'); return { status: 'done', postId: 'p', attempts: [{}] }; } });
  const r1 = await runCycle({ now: new Date('2026-11-17T13:30:00Z'), deps: d });
  assert.equal(r1.errors[0].error, 'site down');
  await runCycle({ now: new Date('2026-11-17T13:40:00Z'), deps: d });
  assert.equal(calls, 1, 'backing off');
  await runCycle({ now: new Date('2026-11-17T13:50:00Z'), deps: d });
  assert.equal(calls, 2);
  assert.equal(planOf('2026-11-16').slots[0].status, 'built');
});

test('cycle: a ready package is re-checked once before it goes out, and retracted if a lot is gone', async () => {
  const pkg = { post_id: 'p1', revision: 1, publish_at_utc: '2026-11-17T19:00:00Z' };
  const d = deps({ listPackages: async () => [pkg], revalidate: async () => ({ ok: false, reason: 'lot 123 withdrawn' }) });
  await runCycle({ now: new Date('2026-11-17T15:00:00Z'), deps: d });
  assert.deepEqual(d.log.retracted, [], 'too early');
  await runCycle({ now: new Date('2026-11-17T16:30:00Z'), deps: d });
  assert.deepEqual(d.log.retracted, [['p1', 'lot 123 withdrawn']]);
  await runCycle({ now: new Date('2026-11-17T17:00:00Z'), deps: d });
  assert.equal(d.log.retracted.length, 1);
});

test('cycle: one failing step does not stop the others, and the status file is written', async () => {
  const d = deps({ planWeek: async () => { throw new Error('planner broke'); } });
  const r = await runCycle({ now: NOW, deps: d });
  assert.ok(r.errors.some((e) => e.step === 'plan'));
  assert.ok(r.ingested);
  assert.ok(fs.existsSync(path.join(process.env.CE_DATA, 'autopilot', 'status.json')));
});

test('cycle: switched off in config, it does nothing', async () => {
  const d = deps();
  const r = await runCycle({ now: NOW, deps: d, cfg: { ...autopilotConfig(), enabled: false } });
  assert.equal(r.disabled, true);
  assert.deepEqual(d.log.plans, []);
});
