// Autonomous quality gates (AUTOMATED_QA.md). The classic checks (lib/qa.js) still run, with every lot re-read from the
// site; on top of them each card must carry evidence for what a person used to look at: plates redacted and verified,
// photo rights, measured quality, the hero view. A warning that used to mean "a person should glance at this" either has
// evidence behind it or fails, and a warning nobody has classified fails too. Only a post that passes every gate may be
// approved for handoff.
import fs from 'node:fs';
import { runQA } from './qa.js';
import { DESIGN, cardImage } from './build.js';
import { imageSize } from './photos.js';
import * as source from './sources/carbarn.js';
import { usedLots } from './store.js';

// What each classic warning means without a person: 'evidence' = answered by a gate below; 'ok' = an accepted fallback;
// 'fail' = it needs a human, so the post is not made. Anything not listed fails.
export const WARN_POLICY = {
  'auction-photo': 'evidence', 'low-res': 'evidence', 'sharpened': 'evidence', 'hall-drawn': 'ok', 'hero-photo': 'evidence',
  'sharpen-failed': 'ok', 'hall-failed': 'ok', 'few-cards': 'evidence', 'range-changed': 'ok',
  'km-suspect': 'fail', 'us-age': 'fail', 'cy-age': 'fail', 'duplicate-lot': 'fail', 'spelling': 'fail', 'hashtags': 'fail', 'counts-stale': 'fail',
};

const EXTERIOR = /^exterior_/;
const photoCards = (post) => post.cards.map((c, i) => ({ c, i })).filter(({ c }) => c.photo?.file);

async function defaultImageInfo(post, i) {
  const read = (f) => (fs.existsSync(f) ? imageSize(fs.readFileSync(f)) : null);
  const square = read(cardImage(post, i, post.version, 'square')), ig = read(cardImage(post, i, post.version, 'ig'));
  return square && ig ? { square, ig } : null;
}

async function defaultCheckLink(url) {
  try { await source.fetchRsc(url.startsWith('http') ? url : `https://www.${url}`); return 200; } catch (e) { return e.notFound ? 404 : 0; }
}

const linksIn = (text) => [...new Set(String(text || '').match(/(https?:\/\/)?(www\.)?carbarn\.(ie|uk|us|mt|cy)\/[^\s)]*/g) || [])];

// ctx: {runQA, imageInfo, checkLink, blocked: Set of claims taken on this Page this week, schedule: {publishAt, notAfter},
//       minCards, minAuctionLeadHours}
export async function autoQA(post, ctx = {}) {
  const checks = [];
  const add = (id, ok, message, extra = {}) => checks.push({ id, result: ok ? 'pass' : 'fail', severity: ok ? 'info' : 'error', message, ...extra });

  // 1. Facts and the classic rules, re-reading every lot and stock car from the site.
  const flags = await (ctx.runQA || ((p) => runQA(p, { refetch: true, approving: true, source, used: usedLots({ exceptId: p.id, today: p.plannedFor }) })))(post);
  const errors = flags.filter((f) => f.severity === 'error');
  const badWarns = flags.filter((f) => f.severity === 'warn' && !['evidence', 'ok'].includes(WARN_POLICY[f.id]));
  const facts = [...errors, ...badWarns];
  add('facts', !facts.length, facts.length ? facts.map((f) => f.message || f.id).join(' | ') : 'Facts match the live listings; classic checks clean.',
    facts.length ? { flags: facts.map((f) => f.id) } : {});

  // 2. Evidence on every photo.
  const pc = photoCards(post);
  const missing = (test) => pc.filter(({ c }) => !test(c.photo)).map(({ i }) => i + 1);
  const noPrivacy = missing((p) => p.privacy?.verified === true);
  add('privacy', !noPrivacy.length, noPrivacy.length ? `Plates not verified as redacted on card ${noPrivacy.join(', ')}.` : 'Plates and VINs redacted and verified on every photo.');
  const noRights = missing((p) => p.rights?.allowed === true);
  add('rights', !noRights.length, noRights.length ? `Photo use not allowed or not checked on card ${noRights.join(', ')}.` : 'Every photo is Carbarn\'s own or an auction photo without a watermark.');
  const lowQ = missing((p) => p.quality?.pass === true);
  add('quality', !lowQ.length, lowQ.length ? `Photo quality below the bar on card ${lowQ.join(', ')}.` : 'Every photo passed the sharpness, blur, compression and exposure checks.');
  const unverifiedEnh = missing((p) => !p.enhanced || p.enhanced.verified === true);
  if (unverifiedEnh.length) add('enhancement', false, `A sharpened photo was not verified against its original on card ${unverifiedEnh.join(', ')}.`);

  // 3. The first picture is the outside of the whole car (vehicle posts).
  const hero = post.cards[0];
  if (hero && ['lot', 'stock'].includes(hero.kind)) {
    const v = hero.photo?.inspection;
    add('hero-view', !!v && EXTERIOR.test(v.view || '') && v.carFullyVisible === true,
      v ? `First picture: ${v.view}${v.carFullyVisible ? ', whole car in frame' : ', car cut off'}.` : 'First picture was not inspected.');
  }

  // 4. Rotation: no claim already taken on this Page within the week.
  const clash = (post.claims || []).filter((c) => ctx.blocked?.has(c));
  add('category-window', !clash.length, clash.length ? `"${clash.join('", "')}" already posted on this Page within seven days.` : 'No category repeated on this Page within seven days.');

  // 5. Enough cards for the topic.
  const min = post.topic === 'live-lots' ? (ctx.minCards ?? 3) : 1;
  add('cards', post.cards.length >= min, `${post.cards.length} card(s) (needs ${min}).`);

  // 6. The caption was chosen automatically, valid, for both platforms.
  const sel = post.caption?.selection, pl = post.caption?.platforms || {};
  const capOk = !!sel && sel.valid !== false && !!pl.facebook && !!pl.instagram;
  add('caption', capOk, capOk ? `Caption "${sel.candidateId || sel.angle}" selected for Facebook and Instagram.` : 'No valid automatically selected caption for both platforms.');

  // 7. Pictures: the right sizes, nothing overflowing, the current design.
  const imgProblems = [];
  for (let i = 0; i < post.cards.length; i++) {
    const info = await (ctx.imageInfo || defaultImageInfo)(post, i);
    if (!info) { imgProblems.push(`card ${i + 1} picture missing`); continue; }
    if (info.square.w !== 1080 || info.square.h !== 1080) imgProblems.push(`card ${i + 1} Facebook picture is ${info.square.w}×${info.square.h}`);
    if (info.ig.w !== 1080 || info.ig.h !== 1440) imgProblems.push(`card ${i + 1} Instagram picture is ${info.ig.w}×${info.ig.h}`);
    const r = post.cards[i].render || {};
    if ((r.overflow || []).length || (r.igOverflow || []).length) imgProblems.push(`card ${i + 1} text does not fit`);
  }
  add('images', !imgProblems.length, imgProblems.length ? imgProblems.join('; ') : 'Every picture is 1080×1080 and 1080×1440 with all text in place.');
  add('design', (post.design || 1) === DESIGN, (post.design || 1) === DESIGN ? `Card design ${DESIGN}.` : `Drawn with card design ${post.design || 1}, not ${DESIGN}.`);

  // 8. Every link in the captions answers.
  const links = [...new Set([...linksIn(pl.facebook), ...linksIn(pl.instagram)])];
  const broken = [];
  for (const u of links) { const s = await (ctx.checkLink || defaultCheckLink)(u); if (s !== 200) broken.push(`${u} (${s || 'no answer'})`); }
  add('links', !broken.length, broken.length ? `Broken link: ${broken.join(', ')}.` : `${links.length} link(s) checked.`);

  // 9. The post goes out before its first lot goes under the hammer, with room to spare.
  if (ctx.schedule?.notAfter) {
    const lead = (ctx.schedule.notAfter - ctx.schedule.publishAt) / 3600e3, need = ctx.minAuctionLeadHours ?? 3;
    add('auction-timing', lead >= need, `Publishes ${lead.toFixed(1)} h before the first auction starts (needs ${need} h).`);
  }

  // 10. Instagram's background: Gemini's hall, never navy bands (Jim, 11 Nov 2026: such a post "should hold"). When Gemini is
  // off or could not draw a hall this time, the post is held and tried again later. A photo whose hall was refused can never
  // have one (the refusal is remembered), so waiting cannot help: that post fails and the slot's next option is tried.
  const lotCards = post.cards.map((c, i) => ({ c, i })).filter(({ c }) => c.template === 'lot-card');
  if (lotCards.length) {
    const navy = lotCards.filter(({ c }) => !c.render?.igHall).map(({ i }) => i);
    const hallFlags = (post.flags || []).filter((f) => ['hall-off', 'hall-failed', 'hall-skipped'].includes(f.id));
    const refused = hallFlags.filter((f) => f.id === 'hall-skipped' && navy.includes(f.card));
    const why = [...new Set(hallFlags.map((f) => f.message))].join(' ');
    const cards = (list) => `card ${list.map((i) => i + 1).join(', ')}`;
    if (!navy.length) checks.push({ id: 'instagram-hall', result: 'pass', severity: 'info', message: 'Gemini drew the hall around every Instagram picture.' });
    else if (refused.length) {
      checks.push({ id: 'instagram-hall', result: 'fail', severity: 'error',
        message: `Gemini's hall cannot be drawn for Instagram ${cards(refused.map((f) => f.card))}, and the post never goes out with navy bands. ${[...new Set(refused.map((f) => f.message))].join(' ')}` });
    } else {
      checks.push({ id: 'instagram-hall', result: 'hold', severity: 'warn',
        message: `Instagram ${cards(navy)} ${navy.length > 1 ? 'have' : 'has'} navy bands, not a hall drawn by Gemini, so the post is held and tried again later. ${why}`.trim() });
    }
  }

  // A warning is reported but never blocks. A failed check sets the post aside; a held one makes it wait, never handed off.
  const held = checks.some((c) => c.result === 'hold');
  return { passed: !held && checks.every((c) => c.result !== 'fail'), held, checks, flags };
}
