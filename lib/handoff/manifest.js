// The handoff manifest (docs/schemas/handoff-manifest.v1.json): everything the publisher needs to post one approved post,
// built from the post and the files written for it. Nothing here touches the disk except reading package.json's version;
// lib/handoff/outbox.js writes the package.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { market as getMarket, MARKET_KEYS } from '../markets.js';
import { collection as getCollection, collectionUrl } from '../collections.js';
import { topic as getTopic } from '../topics/index.js';
import { isoInZone, dateIn } from '../time.js';
import { shortName, titleCase } from '../text/names.js';
import { projectRoot } from '../store.js';

export const SCHEMA = 'barnstorm.handoff.manifest';
export const SCHEMA_VERSION = '1.0.0';
export const ENGINE = 'barnstorm';
export const POST_ID = /^[a-z0-9][a-z0-9-]{0,199}$/;

// Picture sizes: Facebook takes the square cards; Instagram's API takes 4:5 at the tallest, so the 3:4 cards (which keep 45 px
// clear at top and bottom) are trimmed to 4:5 and re-encoded as JPEG; the 3:4 originals travel too.
export const SIZE = { square: { w: 1080, h: 1080 }, ig: { w: 1080, h: 1440 }, fourFive: { w: 1080, h: 1350 } };
export const FOUR_FIVE = { x: 0, y: 45, width: 1080, height: 1350 };
export const MAX_CARDS = 10;              // Facebook multi-photo posts and Instagram carousels
export const IG_CAPTION_MAX = 2200;       // Instagram's own limits
export const IG_HASHTAGS_MAX = 30;

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

let version = null;
export function engineVersion() {
  if (!version) {
    try { version = JSON.parse(fs.readFileSync(path.join(projectRoot(), 'package.json'), 'utf8')).version || '0.0.0'; } catch { version = '0.0.0'; }
  }
  return version;
}

// Stable for the slot across revisions (and across a rebuild of the slot as a new post), so the publisher posts it once.
export const idempotencyKey = (post) => sha256(`barnstorm|${post.market}|${post.plannedFor}|${post.autopilot?.slotId || post.id}`);

// ---- captions: one per platform when the caption engine made them, else the chosen caption for both
const textOf = (v) => (typeof v === 'string' ? v : typeof v?.text === 'string' ? v.text : typeof v?.caption === 'string' ? v.caption : '');
export function captionsOf(post) {
  const c = post.caption || {}, chosen = textOf(c[c.chosen || 'a']);
  const pick = (p) => { const t = textOf(c.platforms?.[p]); return t.trim() ? t : chosen; };
  return { facebook: pick('facebook'), instagram: pick('instagram') };
}

export const hashtagsIn = (text) => [...new Set((String(text || '').match(/(?<![\p{L}\p{N}_&#])#[\p{L}\p{N}_]+/gu) || []))];

// ---- the market
export function marketOf(m) {
  const region = /-([A-Z]{2})$/.exec(m.lang || '')?.[1] || m.key.toUpperCase();
  return { key: m.key, page_name: m.brand, site: m.site, locale: m.lang, country: region };
}

function collectionOf(post, m) {
  const key = post.params?.category;
  if (!key) return null;
  try {
    const c = getCollection(m, key);
    return { key: c.key, label: c.label, kind: c.kind === 'theme' ? 'theme' : 'category', url: collectionUrl(m, c) };
  } catch {
    const cat = (m.categories || []).find((x) => x.slug === key);   // switched off since it was built: still name it
    return { key, label: cat?.label || key, kind: cat ? 'category' : 'theme', url: null };
  }
}

const topicLabel = (key) => { try { return getTopic(key).label; } catch { return key; } };

// ---- vehicles and alt text, from the listing facts only (a hook is marketing, not a description of the picture)
const isStock = (card) => ['stock', 'gallery', 'info'].includes(card.kind) || String(card.facts?.id || '').startsWith('stock-');
const hasVehicle = (card) => !!(card.facts && (card.facts.id || card.facts.make));
const km = (n) => (Number.isFinite(Number(n)) && Number(n) > 0 ? `${Number(n).toLocaleString('en-GB')} km` : '');
export const vehicleName = (f) => [f.year, shortName(f)].filter(Boolean).join(' ').trim() || String(f.title || '').trim();

function longDate(date, m) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return '';
  const [y, mo, d] = date.split('-').map(Number);
  try {
    return new Intl.DateTimeFormat(m.lang || 'en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(y, mo - 1, d));
  } catch { return date; }
}

export function altText(card, m, i = 0) {
  const f = card.facts;
  if (!hasVehicle(card)) return [card.slots?.title, card.slots?.body].filter(Boolean).join('. ') || `${m.brand}, picture ${i + 1}`;
  const name = vehicleName(f), details = [f.grade ? `auction grade ${f.grade}` : '', km(f.odometerKm)].filter(Boolean);
  if (card.kind === 'info') return `${card.slots?.title ? `${card.slots.title}. ` : ''}Photo of a ${name} in Carbarn's yard in Japan.`;
  if (isStock(card)) return `${name} in Carbarn's stock in Japan${details.length ? `. ${capital(details.join(', '))}` : ''}.`;
  const day = longDate(f.auctionDate, m), price = card.slots?.price;   // the range printed on the picture, read out too
  return `${name} at a car auction in Japan${details.length ? `. ${capital(details.join(', '))}` : ''}${price ? `. Recently sold in Japan for ${price}` : ''}${day ? `. Auction day ${day}` : ''}.`;
}
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

const detectorNames = (d) => (Array.isArray(d) ? d.map((x) => (typeof x === 'string' ? x : x?.name || x?.id || '')).filter(Boolean)
  : d && typeof d === 'object' ? Object.keys(d) : []);

export function vehiclesOf(post) {
  return post.cards.map((card, i) => {
    if (!hasVehicle(card)) return null;
    const f = card.facts, ph = card.photo || {}, rights = ph.rights || {}, privacy = ph.privacy || {};
    const yard = ph.source === 'own' || rights.source === 'own' || isStock(card);
    return {
      ref: String(f.id ?? `card-${i + 1}`), kind: isStock(card) ? 'stock' : 'auction-lot', title: vehicleName(f),
      year: Number.isInteger(Number(f.year)) && f.year ? Number(f.year) : null,
      make: f.make ? titleCase(f.make) : null, model: f.model ? titleCase(f.model) : null,
      grade: f.grade != null && f.grade !== '' ? String(f.grade) : null,
      odometer_km: Number.isFinite(Number(f.odometerKm)) && f.odometerKm != null ? Math.round(Number(f.odometerKm)) : null,
      auction_date: isStock(card) ? null : f.auctionDate || null, auction_house: isStock(card) ? null : f.auctionHouse || null,
      url: f.url || null, card_index: i + 1,
      image_provenance: {
        source: yard ? 'carbarn-yard' : 'auction', source_url: ph.url || null,
        auction_house: yard ? null : rights.house || f.auctionHouse || null,
        watermark_check: rights.watermark === false ? 'none-detected' : 'not-applicable',   // the gate makes auction photos say false
        // The pipeline keeps a list of the checks that cleared the photo; the v1 schema carries them as one line.
        checked_by: Array.isArray(rights.checkedBy) ? rights.checkedBy.filter(Boolean).join(', ') || null : rights.checkedBy || null,
      },
      privacy: { regions_redacted: (privacy.regions || []).length, verified: privacy.verified === true, detectors: detectorNames(privacy.detectors) },
    };
  }).filter(Boolean);
}

export function linksOf(post, m) {
  const links = [], coll = collectionOf(post, m), seen = new Set();
  if (coll?.url) links.push({ rel: 'listing', url: coll.url, label: `${coll.label} on ${m.site}` });
  for (const card of post.cards) {
    const url = card.facts?.url;
    if (!url || card.kind === 'info' || seen.has(url)) continue;
    seen.add(url);
    links.push({ rel: 'vehicle', url, label: vehicleName(card.facts) });
  }
  if (!links.length) links.push({ rel: 'site', url: m.base, label: m.site });
  return links;
}

// ---- schedule
export function scheduleOf({ publishAt, timezone, notAfter = null }) {
  return {
    publish_at: isoInZone(publishAt, timezone), publish_at_utc: publishAt.toISOString(), timezone,
    local_date: dateIn(timezone, publishAt), not_after_utc: notAfter ? notAfter.toISOString() : null,
  };
}
export const sameSchedule = (a, b) => !!a && !!b && a.publish_at_utc === b.publish_at_utc && a.timezone === b.timezone && a.not_after_utc === b.not_after_utc;

const validTz = (tz) => { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return typeof tz === 'string' && !!tz; } catch { return false; } };
const isDate = (d) => d instanceof Date && !Number.isNaN(d.getTime());

// Opaque identity of what gets posted: the source pictures (byte for byte), how the 4:5 versions are made, and the captions.
export function contentHash({ facebook, instagram3x4, fourFive, captions }) {
  return sha256(JSON.stringify({ v: 1, facebook, instagram_3x4: instagram3x4, instagram_4x5: fourFive, captions }));
}

// The gate, before any file is looked at: every reason the post cannot be handed off (empty when it can).
export function refusals(post, { schedule, validation } = {}) {
  const r = [];
  if (!post || typeof post !== 'object') return ['No post was given'];
  if (!POST_ID.test(String(post.id || ''))) r.push(`Post id "${post.id}" is not a safe folder name`);
  if (post.status !== 'approved') r.push(`The post is ${post.status || 'without a status'}, not approved`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(post.plannedFor || '')) r.push('The post has no plain planned date');
  if (!MARKET_KEYS.includes(post.market)) r.push(`Unknown market "${post.market}"`);
  if (!Number.isInteger(post.version) || post.version < 1) r.push('The post has no rendered version');
  const cards = Array.isArray(post.cards) ? post.cards : [];
  if (!cards.length) r.push('The post has no cards');
  if (cards.length > MAX_CARDS) r.push(`The post has ${cards.length} cards; at most ${MAX_CARDS} fit one post`);

  if (validation?.passed !== true) {
    const failed = (validation?.checks || []).filter((c) => c.result === 'fail').map((c) => c.id);
    r.push(`Validation did not pass${failed.length ? ` (${failed.join(', ')})` : ''}`);
  } else {
    const failed = (validation.checks || []).filter((c) => c.result === 'fail');
    if (failed.length) r.push(`Validation is marked passed but ${failed.map((c) => c.id).join(', ')} failed`);
  }

  cards.forEach((card, i) => {
    for (const ph of [card.photo, ...(card.photos || [])].filter(Boolean)) {
      const n = `Card ${i + 1}`;
      if (ph.privacy?.verified !== true) r.push(`${n}: photo privacy (plates, VIN) is not verified`);
      if (ph.rights?.allowed !== true) r.push(`${n}: photo rights are not allowed`);
      if (ph.rights?.watermark === true) r.push(`${n}: the photo carries an auction-house watermark`);
      const auction = (ph.rights?.source || ph.source) === 'auction';
      if (auction && ph.rights?.allowed === true && ph.rights.watermark !== false) r.push(`${n}: no watermark check is recorded for the auction photo`);
    }
  });

  const captions = captionsOf(post);
  for (const p of ['facebook', 'instagram']) if (!captions[p].trim()) r.push(`There is no ${p === 'facebook' ? 'Facebook' : 'Instagram'} caption`);
  if ([...captions.instagram].length > IG_CAPTION_MAX) r.push(`The Instagram caption is longer than ${IG_CAPTION_MAX} characters`);
  if (hashtagsIn(captions.instagram).length > IG_HASHTAGS_MAX) r.push(`The Instagram caption has more than ${IG_HASHTAGS_MAX} hashtags`);

  if (!schedule || !isDate(schedule.publishAt)) r.push('There is no valid publish time');
  if (!validTz(schedule?.timezone)) r.push(`"${schedule?.timezone}" is not a timezone`);
  if (schedule?.notAfter != null && !isDate(schedule.notAfter)) r.push('The last safe publish time is not a valid time');
  if (isDate(schedule?.publishAt) && isDate(schedule?.notAfter) && schedule.notAfter <= schedule.publishAt) {
    r.push('The publish time is not before the last safe publish time (the first car may already be sold)');
  }
  return r;
}

function selectionOf(sel) {
  if (!sel || typeof sel !== 'object') return null;
  const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null), str = (x) => (x == null ? null : String(x));
  // The runner-up is the best alternative that passed the gates (an invalid caption could never have been used).
  const alt = sel.runnerUp || sel.runner_up || (Array.isArray(sel.alternatives) ? sel.alternatives.find((a) => a && a.valid !== false) : null);
  return {
    candidate_id: str(sel.candidateId ?? sel.candidate_id ?? sel.id), angle: str(sel.angle), score: num(sel.score ?? sel.total),
    runner_up: alt ? { candidate_id: str(alt.candidateId ?? alt.candidate_id ?? alt.id), angle: str(alt.angle), score: num(alt.score ?? alt.total) } : null,
    reasoning: Array.isArray(sel.reasoning) ? sel.reasoning.join(' ') : str(sel.reasoning),
  };
}

// generation: { plan?: { slotId, score }, aiUsage?: { geminiCalls, estCostUsd }, captionSelection? } (snake_case keys work too).
function generationOf(post, g = {}) {
  const plan = g.plan || {}, usage = g.aiUsage || g.ai_usage || {};
  const slot = post.autopilot?.slotId || plan.slotId || plan.slot_id || null;
  const calls = usage.geminiCalls ?? usage.gemini_calls ?? post.autopilot?.budget?.geminiCalls ?? 0;
  const cost = usage.estCostUsd ?? usage.est_cost_usd ?? null;
  return {
    engine: ENGINE, engine_version: engineVersion(), design_version: Number.isInteger(post.design) ? post.design : null,
    caption_selection: selectionOf(post.caption?.selection || g.captionSelection || g.caption_selection),
    plan: slot ? { slot_id: String(slot), score: typeof plan.score === 'number' ? plan.score : null } : null,
    ai_usage: { gemini_calls: Math.max(0, Math.round(Number(calls) || 0)), est_cost_usd: typeof cost === 'number' && cost >= 0 ? cost : null },
  };
}

function validationOf(v, now) {
  const at = v.checkedAt || v.checked_at;
  return {
    passed: true, checked_at: at && !Number.isNaN(Date.parse(at)) ? new Date(at).toISOString() : now.toISOString(),
    checks: (v.checks || []).map((c) => ({ id: String(c.id || 'check'), result: c.result || (c.passed === false ? 'fail' : 'pass'), message: String(c.message || '') })),
  };
}

// media: { facebook: [item], instagram: [item], instagram3x4: [item] } with item = { index, path, mime, width, height, bytes, sha256 }.
export function buildManifest(post, { revision, contentHash: hash, schedule, validation, generation, media, files = [], now = new Date() }) {
  const m = getMarket(post.market), captions = captionsOf(post), coll = collectionOf(post, m);
  const withAlt = (list) => list.map((item) => ({ ...item, alt_text: altText(post.cards[item.index - 1], m, item.index - 1) }));
  const single = ['lot-spotlight', 'stock-spotlight'].includes(post.topic) && hasVehicle(post.cards[0] || {});
  return {
    schema: SCHEMA, schema_version: SCHEMA_VERSION, post_id: post.id, idempotency_key: idempotencyKey(post), revision, content_hash: hash,
    status: 'ready', ready_to_publish: true, status_reason: null, generated_at: now.toISOString(),
    market: marketOf(m),
    schedule: scheduleOf(schedule),
    content: {
      type: post.topic, collection: coll ? { key: coll.key, label: coll.label, kind: coll.kind } : null,
      claims: Array.isArray(post.claims) ? post.claims.map(String) : [], angle: post.caption?.selection?.angle ?? null,
      title: [topicLabel(post.topic), coll?.label || (single ? vehicleName(post.cards[0].facts) : null)].filter(Boolean).join(' · '),
    },
    targets: [
      { platform: 'facebook', caption: captions.facebook, hashtags: hashtagsIn(captions.facebook), media: withAlt(media.facebook) },
      { platform: 'instagram', caption: captions.instagram, hashtags: hashtagsIn(captions.instagram), media: withAlt(media.instagram),
        media_alternates: { '3x4': withAlt(media.instagram3x4) } },
    ],
    links: linksOf(post, m),
    vehicles: vehiclesOf(post),
    validation: validationOf(validation, now),
    generation: generationOf(post, generation),
    files,
  };
}

// README.md in each revision folder: the same package for a person, like the posting pack's caption.md.
export function readme(manifest) {
  const rev = `r${manifest.revision}/`, rel = (p) => p.replace(rev, '');
  const quote = (s) => String(s || '').split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
  const [fb, ig] = manifest.targets, s = manifest.schedule;
  const cars = manifest.vehicles.map((v) => `| ${v.card_index} | ${v.title} | ${v.auction_date || 'in stock'} | ${v.url || ''} |`);
  return [
    `# ${manifest.market.page_name}: ${manifest.content.title}`, '',
    `Post \`${manifest.post_id}\`, revision ${manifest.revision}. The machine-readable contract is \`../manifest.json\`; when it and this file differ, the manifest wins.`, '',
    `Publish at **${s.publish_at}** (${s.timezone}), which is ${s.publish_at_utc}.${s.not_after_utc ? ` Never publish at or after ${s.not_after_utc}: the first car may already be sold.` : ''}`, '',
    '## Facebook: one multi-photo post, in this order',
    ...fb.media.map((x) => `${x.index}. \`${rel(x.path)}\`: ${x.alt_text}`), '',
    '## Instagram: one carousel (4:5), in this order',
    ...ig.media.map((x) => `${x.index}. \`${rel(x.path)}\``), '',
    'The 3:4 originals are in `instagram-3x4/` for tools that take 3:4.', '',
    '## Facebook caption (also in `caption-facebook.txt`)', quote(fb.caption), '',
    '## Instagram caption (also in `caption-instagram.txt`)', quote(ig.caption), '',
    ...(cars.length ? ['## Cars', '| Card | Car | Auction | Listing |', '|---|---|---|---|', ...cars, ''] : []),
    `Checked: ${manifest.validation.checks.length ? manifest.validation.checks.map((c) => `${c.id} (${c.result})`).join(', ') : 'all gates passed'}.`, '',
    `Made by Barnstorm ${manifest.generation.engine_version}${manifest.generation.design_version ? `, card design ${manifest.generation.design_version}` : ''}.`, '',
  ].join('\n');
}
