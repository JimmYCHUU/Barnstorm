// The autopilot loop: one cycle at a time, every tick, while this process holds the lock. A separate heartbeat keeps the
// lock fresh during a long build, so no second process takes over mid-cycle; a process that dies leaves a stale lock that
// the next one takes over after three minutes.
import os from 'node:os';
import { acquireLock, heartbeat, releaseLock } from './state.js';

// cycle: async () => summary. Returns {stop(), tick()}.
export function startAutopilot({ cycle, tickMs = 60000, heartbeatMs = 30000, owner = `${os.hostname()}:${process.pid}`, log = console.log, now = () => new Date() }) {
  let running = null, stopped = false, warned = false;
  const tick = async () => {
    if (stopped || running) return running;
    if (!acquireLock({ owner, now: now() })) {
      if (!warned) log('Another autopilot holds the lock; this one waits.');
      warned = true;
      return null;
    }
    warned = false;
    running = (async () => {
      try {
        const s = await cycle();
        const did = [['planned', s?.planned], ['built', s?.built], ['skipped', s?.skipped], ['missed', s?.missed], ['errors', s?.errors]]
          .filter(([, v]) => v?.length).map(([k, v]) => `${v.length} ${k}`);
        if (did.length) log(`Autopilot ${new Date().toISOString()}: ${did.join(', ')}`);
        return s;
      } catch (e) {
        log(`Autopilot cycle failed: ${e.message}`);
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const timer = setInterval(tick, tickMs);
  const beat = setInterval(() => { if (!stopped) heartbeat({ owner, now: now() }); }, heartbeatMs);
  tick();
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer); clearInterval(beat);
      if (running) await running;
      releaseLock({ owner });
    },
  };
}
