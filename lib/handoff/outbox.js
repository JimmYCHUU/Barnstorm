// The outbox the publisher reads (docs/PUBLISHER_INTEGRATION.md):
//   <outbox>/posts/<post_id>/manifest.json   written last, atomically: the only pointer to a revision's files
//   <outbox>/posts/<post_id>/r<rev>/...       that revision's pictures, captions and README; older revisions are kept
//   <outbox>/events.jsonl                     one line per manifest written (append-only)
//   <outbox>/index.json                       every package's current status (rewritten atomically)
// The handoff is the last gate: an incomplete post is refused with every reason, and every file is read back and checked
// (size, SHA-256) and the manifest validated against its schema before anything is renamed into place.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as store from '../store.js';
import { readConfig } from '../config.js';
import { cardImage } from '../build.js';
import { evaluateInPage } from '../render.js';
import { imageSize } from '../photos.js';
import { buildManifest, refusals, contentHash, captionsOf, scheduleOf, sameSchedule, readme, sha256, SIZE, FOUR_FIVE, POST_ID, SCHEMA_VERSION } from './manifest.js';
import { validate } from './schema.js';

export class HandoffRefused extends Error {
  constructor(reasons) { super(`Handoff refused: ${reasons.join('; ')}`); this.name = 'HandoffRefused'; this.reasons = reasons; }
}

export function handoffConfig() { try { return readConfig('handoff.json'); } catch { return {}; } }
const fromConfig = (p) => (p ? path.resolve(store.projectRoot(), p) : null);   // relative paths start at the app folder
export const outboxRoot = () => process.env.BARNSTORM_OUTBOX || fromConfig(handoffConfig().outbox) || path.join(store.dataDir(), 'outbox');
export const packageDir = (postId) => (POST_ID.test(String(postId || '')) ? path.join(outboxRoot(), 'posts', postId) : null);
const jpegQuality = () => { const q = Number(handoffConfig().instagramJpegQuality); return q > 0 && q <= 1 ? q : 0.92; };

// Windows refuses a rename for a moment while a virus scanner or a reader holds the file; Linux never does.
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function rename(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 6 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      pause(40 * (i + 1));
    }
  }
}

// Written and flushed to disk, so a power cut after the manifest names a file never leaves it empty.
function writeFlushed(file, data) {
  const fd = fs.openSync(file, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Write to a temp file, flush it, then rename over the target: a reader sees the old file or the new one, never half of one.
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  writeFlushed(tmp, text);
  rename(tmp, file);
}

// The 3:4 card trimmed to 4:5 (45 px off the top and bottom, which the card keeps clear) and encoded as JPEG in Chrome.
async function fourFiveJpeg(png, crop, quality) {
  const b64 = await evaluateInPage(async ({ src, crop, quality }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const c = Object.assign(document.createElement('canvas'), { width: crop.width, height: crop.height });
    c.getContext('2d').drawImage(img, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    return c.toDataURL('image/jpeg', quality).split(',')[1];
  }, { src: `data:image/png;base64,${png.toString('base64')}`, crop, quality });
  return Buffer.from(b64, 'base64');
}

// The post's rendered cards, each read once and checked: present, PNG, the right size. Problems go into `reasons`.
function readCards(post, reasons) {
  if (!Array.isArray(post?.cards) || !Number.isInteger(post.version) || post.version < 1 || !POST_ID.test(String(post.id || ''))) return [];
  return post.cards.map((_, i) => {
    const out = {};
    for (const [format, label] of [['square', 'Facebook (square)'], ['ig', 'Instagram (3:4)']]) {
      const file = cardImage(post, i, post.version, format), want = SIZE[format];
      if (!fs.existsSync(file)) { reasons.push(`Card ${i + 1}: the ${label} picture is missing`); continue; }
      const buf = fs.readFileSync(file), size = buf[0] === 0x89 && buf[1] === 0x50 ? imageSize(buf) : null;
      if (!size) { reasons.push(`Card ${i + 1}: the ${label} picture is not a PNG`); continue; }
      if (size.w !== want.w || size.h !== want.h) { reasons.push(`Card ${i + 1}: the ${label} picture is ${size.w}×${size.h}, not ${want.w}×${want.h}`); continue; }
      out[format] = buf;
    }
    return out;
  });
}

// A staging folder, temp file or revision folder left by a write that died: nothing points at it, so it can go.
function clearLeftovers(dir, revision) {
  for (const name of fs.readdirSync(dir)) {
    const n = /^r(\d+)$/.exec(name)?.[1];
    if (name.startsWith('.staging-') || name.endsWith('.tmp') || (n && Number(n) > revision)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

// Read every written file back: same bytes, same SHA-256, and pictures of the size and type they should be.
function verify(stage, written) {
  const problems = [];
  for (const w of written) {
    const buf = fs.readFileSync(path.join(stage, w.path));
    if (buf.length !== w.bytes || sha256(buf) !== w.sha256) { problems.push(`${w.path} reads back different from what was written`); continue; }
    if (!w.size) continue;
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8, png = buf[0] === 0x89 && buf[1] === 0x50, s = imageSize(buf);
    if ((w.mime === 'image/jpeg' && !jpeg) || (w.mime === 'image/png' && !png)) problems.push(`${w.path} is not a ${w.mime}`);
    else if (!s || s.w !== w.size.w || s.h !== w.size.h) problems.push(`${w.path} is ${s ? `${s.w}×${s.h}` : 'unreadable'}, not ${w.size.w}×${w.size.h}`);
  }
  return problems;
}

function appendEvent(m) {
  fs.mkdirSync(outboxRoot(), { recursive: true });
  const e = { ts: m.generated_at, post_id: m.post_id, revision: m.revision, status: m.status, idempotency_key: m.idempotency_key };
  fs.appendFileSync(path.join(outboxRoot(), 'events.jsonl'), `${JSON.stringify(e)}\n`);
}

function writeIndex(now) {
  const index = { schema: 'barnstorm.handoff.index', schema_version: SCHEMA_VERSION, updated_at: now.toISOString(), packages: listPackages() };
  writeAtomic(path.join(outboxRoot(), 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
}

const writeManifest = (dir, m) => writeAtomic(path.join(dir, 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`);

export function readManifest(postId) {
  const dir = packageDir(postId);
  return dir ? store.readJson(path.join(dir, 'manifest.json')) : null;
}

const summary = (m) => ({
  post_id: m.post_id, idempotency_key: m.idempotency_key, revision: m.revision, status: m.status, ready_to_publish: m.ready_to_publish,
  market: m.market?.key, local_date: m.schedule?.local_date, publish_at_utc: m.schedule?.publish_at_utc, not_after_utc: m.schedule?.not_after_utc ?? null,
  content_hash: m.content_hash, generated_at: m.generated_at, manifest: `posts/${m.post_id}/manifest.json`,
});

// Every package's current state, soonest first. status: 'ready' | 'retracted' | 'all'; since: only manifests written since then.
export function listPackages({ status = 'all', since } = {}) {
  const dir = path.join(outboxRoot(), 'posts');
  if (!fs.existsSync(dir)) return [];
  const from = since == null ? null : new Date(since).getTime();
  return fs.readdirSync(dir).filter((id) => POST_ID.test(id)).map(readManifest)
    .filter((m) => m && m.post_id && (!status || status === 'all' || m.status === status) && (from == null || Date.parse(m.generated_at) >= from))
    .map(summary)
    .sort((a, b) => String(a.publish_at_utc).localeCompare(String(b.publish_at_utc)) || a.post_id.localeCompare(b.post_id));
}

// schedule: { publishAt: Date, timezone, notAfter: Date|null }; validation: { passed, checks, checkedAt? };
// generation: { plan?: { slotId, score }, aiUsage?: { geminiCalls, estCostUsd } }.
// deps: { now?() -> Date, fourFive?(pngBuffer, crop, quality) -> jpegBuffer }.
// Returns { dir, manifest, unchanged }: unchanged when the same pictures, captions and schedule are already ready.
export async function writePackage(post, { schedule, validation, generation = {} } = {}, deps = {}) {
  const now = deps.now ? deps.now() : new Date();
  const reasons = refusals(post, { schedule, validation });
  const cards = readCards(post, reasons);
  if (reasons.length) throw new HandoffRefused(reasons);

  const captions = captionsOf(post), quality = jpegQuality();
  const hash = contentHash({ facebook: cards.map((c) => sha256(c.square)), instagram3x4: cards.map((c) => sha256(c.ig)),
    fourFive: `crop ${FOUR_FIVE.x},${FOUR_FIVE.y} ${FOUR_FIVE.width}x${FOUR_FIVE.height}; jpeg ${quality}`, captions });
  const dir = packageDir(post.id), prev = readManifest(post.id);
  // Never start again at revision 1 over a manifest we cannot read: the publisher relies on revisions only going up.
  if (!prev && fs.existsSync(path.join(dir, 'manifest.json'))) throw new HandoffRefused([`The existing manifest of ${post.id} cannot be read; it was not overwritten`]);
  if (prev?.status === 'ready' && prev.content_hash === hash && sameSchedule(prev.schedule, scheduleOf(schedule))) return { dir, manifest: prev, unchanged: true };

  // A new revision (also when a retracted package comes back: the publisher must see it as new).
  const revision = (Number.isInteger(prev?.revision) ? prev.revision : 0) + 1, rel = `r${revision}`;
  fs.mkdirSync(dir, { recursive: true });
  clearLeftovers(dir, revision - 1);
  const stage = path.join(dir, `.staging-${rel}-${crypto.randomBytes(4).toString('hex')}`);
  const toJpeg = deps.fourFive || fourFiveJpeg;
  let manifest;
  try {
    const written = [];
    const add = (file, buf, mime = null, size = null) => {
      fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true });
      writeFlushed(path.join(stage, file), buf);
      written.push({ path: file, bytes: buf.length, sha256: sha256(buf), mime, size });
    };
    for (let i = 0; i < cards.length; i++) {
      const n = String(i + 1).padStart(2, '0');
      add(`facebook/${n}.png`, cards[i].square, 'image/png', SIZE.square);
      add(`instagram/${n}.jpg`, await toJpeg(cards[i].ig, FOUR_FIVE, quality), 'image/jpeg', SIZE.fourFive);
      add(`instagram-3x4/${n}.png`, cards[i].ig, 'image/png', SIZE.ig);
    }
    add('caption-facebook.txt', Buffer.from(captions.facebook, 'utf8'));
    add('caption-instagram.txt', Buffer.from(captions.instagram, 'utf8'));

    const items = (folder) => written.filter((w) => w.path.startsWith(`${folder}/`))
      .map((w, i) => ({ index: i + 1, path: `${rel}/${w.path}`, mime: w.mime, width: w.size.w, height: w.size.h, bytes: w.bytes, sha256: w.sha256 }));
    manifest = buildManifest(post, { revision, contentHash: hash, schedule, validation, generation, now,
      media: { facebook: items('facebook'), instagram: items('instagram'), instagram3x4: items('instagram-3x4') } });
    add('README.md', Buffer.from(readme(manifest), 'utf8'));
    manifest.files = written.map((w) => ({ path: `${rel}/${w.path}`, bytes: w.bytes, sha256: w.sha256 }));

    const problems = verify(stage, written);
    const v = validate('manifest', manifest);
    if (!v.valid) problems.push(...v.errors.map((e) => `Manifest ${e}`));
    if (problems.length) throw new HandoffRefused(problems);

    rename(stage, path.join(dir, rel));
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true });
    // A first revision that failed leaves no empty package folder behind (later revisions keep the earlier ones).
    try { if (!prev && !fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* not empty or already gone */ }
    throw e;
  }
  writeManifest(dir, manifest);
  appendEvent(manifest);
  writeIndex(now);
  store.logEvent({ type: 'handoff', postId: post.id, market: post.market, revision, dir });
  return { dir, manifest, unchanged: false };
}

// Withdraw a package: the same revision, no longer ready, with the reason. Retracting again for the same reason changes nothing.
export async function retractPackage(postId, reason, deps = {}) {
  const prev = readManifest(postId);
  if (!prev) throw new Error(`No handoff package for "${postId}"`);
  const why = String(reason || '').trim();
  if (!why) throw new Error('Give a reason for the retraction');
  if (prev.status === 'retracted' && prev.status_reason === why) return prev;
  const now = deps.now ? deps.now() : new Date();
  const manifest = { ...prev, status: 'retracted', ready_to_publish: false, status_reason: why, generated_at: now.toISOString() };
  const v = validate('manifest', manifest);
  if (!v.valid) throw new HandoffRefused(v.errors.map((e) => `Manifest ${e}`));
  writeManifest(packageDir(postId), manifest);
  appendEvent(manifest);
  writeIndex(now);
  store.logEvent({ type: 'handoff-retracted', postId, market: manifest.market?.key, revision: manifest.revision, reason: why });
  return manifest;
}
