// Learning from engagement, by hand: see what the model has learned, refit it, reset it, or roll it back.
// node scripts/learning.js show | fit | reset | rollback <snapshot id>
import { DIMS, diffModels, explain, learningConfig, listSnapshots, loadModel, refit, reset, rollback } from '../lib/learning/model.js';

const [cmd = 'show', arg] = process.argv.slice(2);
const cfg = learningConfig();
const pct = (x) => `${(x * 100).toFixed(1)}%`;
const signed = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}`;

function show(model) {
  console.log(`Learning is ${cfg.enabled ? 'on' : 'OFF: every bonus is 0'} (config/learning.json). Plan bonus within ±${cfg.maxPlanInfluence}, `
    + `caption bonus within ±${cfg.maxCaptionInfluence}, effects within ±${cfg.maxEffect}.`);
  if (model.restoredFrom) console.log(`Rolled back to snapshot ${model.restoredFrom} on ${model.restoredAt}; the hourly refit leaves it alone until "fit".`);
  if (model.resetAt) console.log(`Reset on ${model.resetAt}: every bonus is 0, and the hourly refit leaves it alone until "fit".`);
  if (!model.fittedAt) {
    if (!model.resetAt) console.log('No model fitted yet, so every bonus is 0. Run: node scripts/learning.js fit');
  } else {
    const c = model.counts;
    console.log(`Fitted ${model.fittedAt}${model.snapshot ? ` (snapshot ${model.snapshot})` : ''}: ${c.metrics} metrics records `
      + `(${c.unmatched} for posts Barnstorm does not know), ${c.observations} usable from ${c.posts} posts; ${c.outcomes} build outcomes.`);
  }
  for (const market of [...new Set([...Object.keys(model.markets), ...Object.keys(model.reliability)])]) {
    const usual = Object.entries(model.baselines[market] || {}).map(([p, b]) => `${p} ${pct(b.rate)} from ${b.n}`).join(', ');
    console.log(`\n${market.toUpperCase()}: ${model.markets[market]?.posts || 0} measured posts${usual ? `; usual rate ${usual}` : ''}`);
    const arms = DIMS.flatMap((dim) => Object.entries(model.effects[market]?.[dim] || {}).map(([value, e]) => ({ dim, value, e })));
    for (const { dim, value } of arms.sort((a, b) => Math.abs(b.e.mean) - Math.abs(a.e.mean)).slice(0, 10)) console.log(`  ${explain(model, market, dim, value)}`);
    const shaky = Object.entries(model.reliability[market] || {}).sort((a, b) => a[1].mean - b[1].mean).slice(0, 5);
    for (const [collection] of shaky) console.log(`  ${explain(model, market, 'reliability', collection)}`);
  }
  const snaps = listSnapshots(), inUse = model.restoredFrom || model.snapshot;
  console.log(`\nSnapshots, newest first (${snaps.length}):`);
  for (const s of snaps.slice(0, 15)) console.log(`  ${s.id}  ${s.posts} posts, ${s.outcomes} outcomes${s.id === inUse && !model.resetAt ? '  <- in use' : ''}`);
}

function changes(before, after) {
  const diff = diffModels(before, after);
  if (!diff.length) { console.log('No effect moved by 0.01 or more.'); return; }
  console.log('Changes, largest first:');
  for (const d of diff.slice(0, 20)) console.log(`  ${d.market} ${d.dim} ${d.value}: ${signed(d.before)} -> ${signed(d.after)} (${d.nBefore} -> ${d.nAfter} posts)`);
}

const before = loadModel();
try {
  if (cmd === 'show') show(before);
  else if (cmd === 'fit') {
    const { id, model } = refit({ force: true, cfg });
    console.log(id === before.snapshot && !before.pinned ? `Nothing new learned; still snapshot ${id}.` : `Saved snapshot ${id}.`);
    changes(before, model);
  } else if (cmd === 'reset') {
    reset();
    console.log('Learning reset: every bonus is 0, and the hourly refit leaves it alone until: node scripts/learning.js fit');
    console.log('Snapshots are kept, so this can be undone with: node scripts/learning.js rollback <id>');
  } else if (cmd === 'rollback' && arg) {
    const model = rollback(arg);
    console.log(`Rolled back to snapshot ${arg}. It stays in use (the hourly refit leaves it alone) until: node scripts/learning.js fit`);
    changes(before, model);
  } else {
    console.log('Usage: node scripts/learning.js show | fit | reset | rollback <snapshot id>');
    process.exitCode = 1;
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
