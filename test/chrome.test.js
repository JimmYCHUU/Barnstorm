import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome } from '../lib/chrome.js';
import { browserPath } from '../lib/render.js';
import { imageSize } from '../lib/photos.js';

// The built-in Chrome controller that replaced playwright-core at runtime: Node's own WebSocket and child_process only.
let browser;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ce chrome '));   // a space in the path, as on Jim's PC
before(async () => { browser = await launchChrome({ executablePath: browserPath() }); });
after(async () => { await browser?.close(); });

test('chrome: evaluate runs a function in the page with an argument and returns its value, awaiting promises', async () => {
  const page = await browser.newPage();
  try {
    assert.equal(await page.evaluate((x) => x.a + x.b, { a: 2, b: 3 }), 5);
    assert.equal(await page.evaluate(async () => { await new Promise((r) => setTimeout(r, 20)); return 'later'; }), 'later');
    assert.equal(await page.evaluate(() => undefined), undefined);
    assert.deepEqual(await page.evaluate(([w, h]) => ({ w, h }), [640, 480]), { w: 640, h: 480 });
  } finally { await page.close(); }
});

test('chrome: an error thrown in the page rejects with its message', async () => {
  const page = await browser.newPage();
  try {
    await assert.rejects(page.evaluate(() => { throw new Error('boom in page'); }), /boom in page/);
    await assert.rejects(page.evaluate(async () => { throw new Error('async boom'); }), /async boom/);
  } finally { await page.close(); }
});

test('chrome: a page gets the viewport it asks for, loads a file page, and runs added scripts', async () => {
  const html = path.join(tmp, 'p.html');
  fs.writeFileSync(html, '<!doctype html><title>Hello file</title><body style="margin:0;background:#0473EA"></body>');
  const page = await browser.newPage({ viewport: { width: 1080, height: 1440 } });
  try {
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [1080, 1440]);
    await page.goto(pathToFileURL(html).href);
    assert.equal(await page.evaluate(() => document.title), 'Hello file');
    await page.addScriptTag({ content: '(function () { window.added = 41 + 1; })();' });
    assert.equal(await page.evaluate(() => window.added), 42);
  } finally { await page.close(); }
});

test('chrome: waitForFunction waits for a condition, and gives up with a clear error', async () => {
  const page = await browser.newPage();
  try {
    await page.evaluate(() => { setTimeout(() => { window.__ready = true; }, 80); });
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 5000 });
    await assert.rejects(page.waitForFunction(() => window.never === true, null, { timeout: 150 }), /Timed out/);
  } finally { await page.close(); }
});

test('chrome: a screenshot of a clip is a PNG of exactly that size with the page\'s pixels', async () => {
  const html = path.join(tmp, 'blue.html');
  fs.writeFileSync(html, '<!doctype html><body style="margin:0"><div style="width:1080px;height:1080px;background:rgb(4,115,234)"></div></body>');
  const page = await browser.newPage({ viewport: { width: 1080, height: 1080 } });
  try {
    await page.goto(pathToFileURL(html).href);
    const out = path.join(tmp, 'shot.png');
    const buf = await page.screenshot({ path: out, clip: { x: 0, y: 0, width: 1080, height: 1080 } });
    assert.deepEqual(imageSize(buf), { w: 1080, h: 1080 });
    assert.ok(fs.existsSync(out));
    const small = await page.screenshot({ clip: { x: 10, y: 20, width: 300, height: 200 } });
    assert.deepEqual(imageSize(small), { w: 300, h: 200 });
    // The page draws the picture back and reads its centre pixel: Carbarn Blue.
    const px = await page.evaluate(async (src) => {
      const i = new Image(); i.src = src; await i.decode();
      const c = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }); const g = c.getContext('2d');
      g.drawImage(i, 150, 100, 1, 1, 0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3);
    }, `data:image/png;base64,${small.toString('base64')}`);
    assert.deepEqual(px, [4, 115, 234]);
  } finally { await page.close(); }
});

test('chrome: several pages work at once', async () => {
  const pages = await Promise.all([1, 2, 3].map(() => browser.newPage()));
  try {
    const got = await Promise.all(pages.map((p, i) => p.evaluate((n) => n * 10, i)));
    assert.deepEqual(got, [0, 10, 20]);
  } finally { await Promise.all(pages.map((p) => p.close())); }
});

test('chrome: closing the browser ends Chrome and removes its temporary profile', { timeout: 60000 }, async () => {
  const b = await launchChrome({ executablePath: browserPath() });
  const profile = b.profileDir, pid = b.pid;
  assert.ok(fs.existsSync(profile));
  await b.close();
  assert.equal(b.connected, false);
  assert.equal(fs.existsSync(profile), false);
  assert.throws(() => process.kill(pid, 0), 'the Chrome process is gone');
});

test('chrome: if Chrome dies, calls fail at once and the browser says it is disconnected', async () => {
  const b = await launchChrome({ executablePath: browserPath() });
  const page = await b.newPage();
  process.kill(b.pid);
  await assert.rejects(page.evaluate(() => 1), /closed|disconnected|exited/i);
  assert.equal(b.connected, false);
  await b.close();   // safe after a crash
});
