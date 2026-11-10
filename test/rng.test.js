import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rng, normal } from '../lib/rng.js';

test('rng: the same seed gives the same sequence', () => {
  const a = rng('2026-11-16-ie'), b = rng('2026-11-16-ie');
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
});

test('rng: different seeds differ and values stay in [0, 1)', () => {
  const a = rng(1), b = rng(2);
  const xs = Array.from({ length: 1000 }, a);
  assert.notEqual(xs[0], b());
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.05);
});

test('rng: normal draws have mean near 0 and sd near 1', () => {
  const r = rng(7), xs = Array.from({ length: 4000 }, () => normal(r));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length);
  assert.ok(Math.abs(mean) < 0.06);
  assert.ok(Math.abs(sd - 1) < 0.06);
});
