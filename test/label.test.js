import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.CE_SECRETS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ce-sec-')), 'secrets.json');
const { evaluateInPage, closeBrowser } = await import('../lib/render.js');
const { pipelineDeps } = await import('../lib/vision/photo-pipeline.js');
after(() => closeBrowser());

// A 640x480 photo-like picture, optionally with an auction label (a near-black box) in the top right corner.
async function picture(file, { label = false } = {}) {
  const url = await evaluateInPage(({ label }) => {
    const c = Object.assign(document.createElement('canvas'), { width: 640, height: 480 }), g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, 640, 480); grad.addColorStop(0, '#c8ccd2'); grad.addColorStop(1, '#7a8088');
    g.fillStyle = grad; g.fillRect(0, 0, 640, 480);
    g.fillStyle = '#334'; g.fillRect(120, 200, 400, 180);
    if (label) { g.fillStyle = '#111'; g.fillRect(520, 0, 120, 50); }
    return c.toDataURL('image/png');
  }, { label });
  fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
  return file;
}

// The real label detector, through the real dependencies (this caught a path with spaces that made it fail every photo).
test('label: the real detector finds an auction label in the top right and nothing on a plain photo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ce label '));   // a space in the path, as on Jim's PC
  const d = await pipelineDeps();
  assert.equal(await d.detectLabel(await picture(path.join(dir, 'plain.png'))), null);
  assert.equal(await d.detectLabel(await picture(path.join(dir, 'label.png'), { label: true })), 'right');
});
