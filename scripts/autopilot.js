// The autopilot from the command line (AUTOMATION_ARCHITECTURE.md §9).
//   node scripts/autopilot.js daemon            the autopilot loop plus the web UI (what the server runs)
//   node scripts/autopilot.js run-once          one cycle now, then exit (for cron or a systemd timer)
//   node scripts/autopilot.js status            the last cycle, the jobs, and what is due next
//   node scripts/autopilot.js plan [week]       show the plan the autopilot would make for a week (nothing saved)
//   node scripts/autopilot.js build <slotId>    build one planned slot now, outside its window (operator use)
//   node scripts/autopilot.js reset <jobKey>    forget a job so it runs again (e.g. build:2026-11-23-ie-mon)
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
const [cmd = 'status', arg] = process.argv.slice(2);
const wire = await import('../lib/autopilot/wire.js');
const state = await import('../lib/autopilot/state.js');
const { closeBrowser } = await import('../lib/render.js');

const print = (x) => console.log(typeof x === 'string' ? x : JSON.stringify(x, null, 2));

try {
  if (cmd === 'daemon') {
    process.argv.push('--autopilot');
    await import('../server.js');
  } else if (cmd === 'run-once') {
    if (!state.acquireLock()) { print('Another autopilot holds the lock; not running.'); process.exitCode = 2; }
    else {
      try { print(await wire.runOnce()); } finally { state.releaseLock(); }
    }
  } else if (cmd === 'status') {
    print(await wire.statusReport());
  } else if (cmd === 'plan') {
    print(await wire.previewPlan(arg));
  } else if (cmd === 'build') {
    if (!arg) throw new Error('Usage: node scripts/autopilot.js build <slotId>');
    print(await wire.buildNow(arg));
  } else if (cmd === 'reset') {
    if (!arg) throw new Error('Usage: node scripts/autopilot.js reset <jobKey>');
    state.resetJob(arg);
    print(`Forgot job ${arg}.`);
  } else {
    throw new Error(`Unknown command "${cmd}". Use daemon, run-once, status, plan, build or reset.`);
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  if (cmd !== 'daemon') await closeBrowser();
}
