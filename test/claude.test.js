import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

beforeEach(() => { process.env.CE_SECRETS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-sec-')), 'secrets.json'); });
const { polishCaption } = await import('../lib/providers/claude.js');
const { market } = await import('../lib/markets.js');

const original = '3,236 kei cars go under the hammer in Japan on Tuesday 🇯🇵\n\n👉 carbarn.uk/live-auction/kei-cars\n\n#CarbarnUK #KeiCar';
const KEY = { apiKey: 'test-key' };

// A stand-in for fetch: records each request and answers like the Messages API.
function api(text, { status = 200, extra = {} } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const json = status === 200 ? { stop_reason: 'end_turn', content: [{ type: 'text', text }], ...extra } : { type: 'error', error: { type: 'x', message: text } };
    return { ok: status === 200, status, json: async () => json };
  };
  return { calls, fetchFn };
}

test('claude: disabled without an API key', async () => {
  await assert.rejects(polishCaption(original, { market: market('uk') }), /API key/);
});

test('claude: a rewrite that adds a number is rejected', async () => {
  await assert.rejects(polishCaption(original, { market: market('uk') }, { ...api('4,000 kei cars on Tuesday!'), ...KEY }), /number/);
});

test('claude: a rewrite that drops the link is rejected', async () => {
  await assert.rejects(polishCaption(original, { market: market('uk') }, { ...api('3,236 kei cars go under the hammer on Tuesday 🇯🇵 #CarbarnUK #KeiCar'), ...KEY }), /link/);
});

test('claude: a rewrite with a banned phrase is rejected', async () => {
  const bad = '3,236 of the best kei cars on Tuesday 🇯🇵\n\n👉 carbarn.uk/live-auction/kei-cars\n\n#CarbarnUK #KeiCar';
  await assert.rejects(polishCaption(original, { market: market('uk') }, { ...api(bad), ...KEY }), /best/);
});

test('claude: a clean rewrite comes back from one plain request to the Messages API (no SDK)', async () => {
  const good = '3,236 kei cars hit the auction floor in Japan on Tuesday 🇯🇵\n\n👉 carbarn.uk/live-auction/kei-cars\n\n#CarbarnUK #KeiCar';
  const a = api(good);
  assert.equal(await polishCaption(original, { market: market('uk') }, { ...a, ...KEY }), good);
  const { url, init, body } = a.calls[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['x-api-key'], 'test-key');
  assert.equal(init.headers['anthropic-version'], '2026-10-21');
  assert.equal(init.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.fallbacks, 'default');
  assert.deepEqual(body.output_config, { effort: 'low' });
  assert.equal(body.messages[0].role, 'user');
});

test('claude: a refusal keeps the original', async () => {
  await assert.rejects(polishCaption(original, { market: market('uk') }, { ...api('', { extra: { stop_reason: 'refusal' } }), ...KEY }), /declined/);
});

test('claude: a bad key and a rate limit give plain messages', async () => {
  await assert.rejects(polishCaption(original, { market: market('uk') }, { ...api('invalid x-api-key', { status: 401 }), ...KEY }), /key/i);
  await assert.rejects(polishCaption(original, { market: market('uk') }, { ...api('slow down', { status: 429 }), ...KEY }), /busy|rate/i);
});
