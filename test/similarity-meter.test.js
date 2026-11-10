import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ssim } from '../lib/vision/similarity.js';
import { createMeter, BudgetError } from '../lib/autopilot/meter.js';
import { rng } from '../lib/rng.js';

function texture(w, h, seed = 1, fx = 3, fy = 5) {
  const r = rng(seed), g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) g[y * w + x] = 128 + 60 * Math.sin(x / fx) * Math.cos(y / fy) + 30 * r();
  return g;
}

test('ssim: identical images score 1', () => {
  const a = texture(64, 48);
  assert.ok(Math.abs(ssim(a, a, 64, 48) - 1) < 1e-6);
});

test('ssim: a slightly brighter or smoother copy stays high; a different picture scores low', () => {
  const a = texture(64, 48), bright = a.map((v) => Math.min(255, v * 1.05 + 2));
  assert.ok(ssim(a, bright, 64, 48) > 0.9);
  const other = texture(64, 48, 99, 1.3, 9);
  assert.ok(ssim(a, other, 64, 48) < 0.6);
});

test('ssim: something drawn into one corner lowers the score', () => {
  const a = texture(64, 48), b = a.slice();
  for (let y = 0; y < 20; y++) for (let x = 0; x < 30; x++) b[y * 64 + x] = 255;
  assert.ok(ssim(a, b, 64, 48) < ssim(a, a, 64, 48) - 0.1);
});

test('meter: counts spending and refuses past the budget', () => {
  const m = createMeter({ gemini: 2 });
  m.take('gemini'); m.take('gemini');
  assert.throws(() => m.take('gemini'), BudgetError);
  assert.equal(m.used('gemini'), 2);
  assert.deepEqual(m.report(), { gemini: { used: 2, limit: 2 } });
});

test('meter: a child meter also spends its parent (a slot inside a day)', () => {
  const day = createMeter({ gemini: 3 }), slot = day.child({ gemini: 10 });
  slot.take('gemini'); slot.take('gemini'); slot.take('gemini');
  assert.throws(() => slot.take('gemini'), BudgetError, 'the day budget is spent even though the slot has room');
  assert.equal(day.used('gemini'), 3);
});
