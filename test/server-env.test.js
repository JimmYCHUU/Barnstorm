import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-env-'));
process.env.CE_SECRETS = path.join(tmp, 'secrets.json');
fs.writeFileSync(process.env.CE_SECRETS, JSON.stringify({ gemini: { apiKey: 'from-file' }, anthropic: { apiKey: 'a-file' } }));

const { readSecrets, connectionStatus } = await import('../lib/secrets.js');
const { browserCandidates } = await import('../lib/render.js');

test('env: GEMINI_API_KEY and ANTHROPIC_API_KEY take over from the secrets file on a server', () => {
  process.env.GEMINI_API_KEY = 'from-env';
  process.env.ANTHROPIC_API_KEY = 'a-env';
  try {
    const s = readSecrets();
    assert.equal(s.gemini.apiKey, 'from-env');
    assert.equal(s.anthropic.apiKey, 'a-env');
    assert.equal(connectionStatus().gemini, true);
  } finally {
    delete process.env.GEMINI_API_KEY; delete process.env.ANTHROPIC_API_KEY;
  }
});

test('env: without environment keys the secrets file is used', () => {
  assert.equal(readSecrets().gemini.apiKey, 'from-file');
});

test('env: an empty environment key does not hide the file key', () => {
  process.env.GEMINI_API_KEY = '';
  try { assert.equal(readSecrets().gemini.apiKey, 'from-file'); } finally { delete process.env.GEMINI_API_KEY; }
});

test('render: Linux looks for Chrome and Chromium in the usual places, CE_BROWSER first', () => {
  const c = browserCandidates('linux', { CE_BROWSER: '/opt/chrome/chrome' });
  assert.equal(c[0], '/opt/chrome/chrome');
  assert.ok(c.includes('/usr/bin/google-chrome'));
  assert.ok(c.includes('/usr/bin/chromium'));
  assert.ok(!c.some((p) => /Program Files/.test(p)));
});

test('render: Windows keeps the installed Chrome and Edge paths', () => {
  const c = browserCandidates('win32', {});
  assert.ok(c.some((p) => /Google\/Chrome\/Application\/chrome\.exe$/.test(p)));
});
