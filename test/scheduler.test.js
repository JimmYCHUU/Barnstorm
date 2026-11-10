import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CE_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-sched-'));
const { startAutopilot } = await import('../lib/autopilot/scheduler.js');
const { lockInfo } = await import('../lib/autopilot/state.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll for a condition instead of sleeping a fixed time, so the tests hold under a loaded machine (the full suite runs
// files in parallel). Gives up after `ms`.
async function until(cond, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) return false; await wait(5); }
  return true;
}
// Every autopilot a test starts is stopped, even when an assertion fails, so no timer keeps the test process alive.
function started(t, opts) {
  const s = startAutopilot({ tickMs: 10, heartbeatMs: 5, log: () => {}, ...opts });
  t.after(() => s.stop());
  return s;
}

test('scheduler: runs cycles one at a time and holds the lock', async (t) => {
  let active = 0, maxActive = 0, runs = 0;
  const cycle = async () => { active++; maxActive = Math.max(maxActive, active); runs++; await wait(30); active--; return { built: [] }; };
  const a = started(t, { cycle, owner: 'A' });
  assert.ok(await until(() => runs >= 3), 'cycles keep running');
  assert.equal(maxActive, 1, 'cycles never overlap');
  assert.equal(lockInfo().owner, 'A');
  await a.stop();
  assert.equal(lockInfo(), null, 'stopping releases the lock');
});

test('scheduler: a second autopilot waits while the first holds the lock, then takes over', async (t) => {
  let runsA = 0, runsB = 0;
  const logs = [];
  const a = started(t, { cycle: async () => { runsA++; return {}; }, owner: 'A' });
  assert.ok(await until(() => runsA >= 1));
  started(t, { cycle: async () => { runsB++; return {}; }, owner: 'B', log: (m) => logs.push(m) });
  assert.ok(await until(() => logs.length >= 1));
  await wait(50);
  assert.equal(runsB, 0);
  assert.equal(logs.filter((m) => /lock/.test(m)).length, 1, 'says so once');
  await a.stop();
  assert.ok(await until(() => runsB > 0), 'takes over once the lock is released');
});

test('scheduler: a cycle that throws is logged and the loop carries on', async (t) => {
  let n = 0;
  const logs = [];
  started(t, { cycle: async () => { n++; if (n === 1) throw new Error('boom'); return {}; }, owner: 'C', log: (m) => logs.push(m) });
  assert.ok(await until(() => n >= 2));
  assert.ok(logs.some((m) => /boom/.test(m)));
});
