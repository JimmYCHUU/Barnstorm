// Live check of plate and VIN redaction on real photos: node scripts/check-privacy.js <photo...>
// Gemini is really called (the key in Settings, a fraction of a US cent a call, at most 4 calls a photo). Each photo is
// copied into a new folder in the system's temp folder and checked there, so nothing is written next to the originals;
// the before and after pictures and the evidence stay in that folder to be looked at.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { protectPhoto } from '../lib/vision/redact.js';
import { closeBrowser } from '../lib/render.js';

const photos = process.argv.slice(2);
if (!photos.length) {
  console.error('Usage: node scripts/check-privacy.js <photo...>');
  process.exit(2);
}
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'barnstorm-privacy-'));

// One inspection and at most two verifications a photo; anything more is a bug, so the meter stops it.
const cap = 4 * photos.length, used = { calls: 0, prompt: 0, output: 0 };
const meter = { take: () => { if (++used.calls > cap) throw new Error(`Stopped: more than ${cap} Gemini calls.`); } };
// Count Google's tokens on the way past, for the cost line at the end.
const fetchFn = async (...a) => {
  const res = await fetch(...a);
  res.clone().json().then((j) => { const u = j.usageMetadata || {}; used.prompt += u.promptTokenCount || 0; used.output += (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0); }, () => {});
  return res;
};

const boxes = (list) => (list || []).map((d) => `[${d.box?.join(',') ?? 'no box'}]${d.conf != null ? ` ${d.conf}` : ''}${d.readable ? ' readable' : ''}${d.masked ? ' masked' : ''}`).join(' ') || 'none';
let unsafe = 0;
try {
  for (const src of photos) {
    const name = path.basename(src).replace(/\.[^.]+$/, ''), ext = path.extname(src);
    const work = path.join(out, `${name}${ext}`);
    fs.copyFileSync(src, work);
    fs.copyFileSync(src, path.join(out, `${name}.before${ext}`));
    const t0 = Date.now();
    const r = await protectPhoto(work, {}, { meter, fetchFn });
    const e = r.evidence;
    if (!r.ok) unsafe++;
    if (r.ok) fs.copyFileSync(r.file, path.join(out, `${name}.after${path.extname(r.file)}`));
    fs.writeFileSync(path.join(out, `${name}.evidence.json`), JSON.stringify(r, null, 2));
    console.log(`\n${name}: ${r.ok ? (r.file === work ? 'SAFE, nothing to redact' : 'SAFE, redacted') : `NOT USED: ${r.reason}`} (${Date.now() - t0} ms)`);
    console.log(`  local model:  ${boxes(e.local)}`);
    console.log(`  Gemini:       plates ${boxes(e.inspection?.plates)}; VIN ${boxes(e.inspection?.vin)}`);
    console.log(`  regions:      ${r.regions.map((g) => `[${g.join(',')}]`).join(' ') || 'none'}`);
    e.rounds.forEach((d, i) => console.log(`  check ${i + 1}:      local after ${boxes(d.local)}; uncovered ${d.uncovered?.length ?? '-'}; Gemini readable ${d.gemini?.readable ?? '-'} (plates ${boxes(d.gemini?.plates)})${d.error ? `; error ${d.error}` : ''}`));
    if (e.agreement) console.log(`  agreement:    ${e.agreement}`);
  }
} finally {
  await closeBrowser();
}
console.log(`\n${used.calls} Gemini call(s), ${used.prompt} prompt and ${used.output} output tokens. ${photos.length - unsafe} of ${photos.length} photos safe to use.`);
console.log(`Before and after pictures: ${out}`);
