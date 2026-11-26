// Build one planned slot with no one watching (AUTOMATION_ARCHITECTURE.md §6). The planned option is tried first, then
// the best alternatives that still satisfy the rotation rules, then a single-car spotlight, then (if allowed) an
// information post. A post is approved only when every gate passes; anything less is set aside with its reason and the
// next option is tried. Budgets bound the attempts, and when nothing is safe the slot is skipped and says why.
import { readConfig } from '../config.js';
import { market as getMarket } from '../markets.js';
import { blockedClaims, claimsOfPost } from '../taxonomy.js';
import { rankSlotOptions } from '../autoplan.js';
import { zonedToUtc } from '../time.js';
import { createMeter, BudgetError } from './meter.js';

export function autopilotConfig() { return readConfig('autopilot.json'); }

// When the slot goes out, in UTC, and its Page's timezone.
export function scheduleFor(slot, cfg = autopilotConfig()) {
  const m = cfg.markets[slot.market];
  return { publishAt: zonedToUtc(slot.date, m.postAt, m.timezone), timezone: m.timezone };
}

// The latest moment the post may go out: the start of the first auction day in Japan (stock and info posts: none).
export function notAfterFor(post, cfg = autopilotConfig()) {
  const days = post.cards.map((c) => c.facts?.auctionDate).filter(Boolean).sort();
  return days.length ? zonedToUtc(days[0], cfg.auctionStartsAt, cfg.auctionTimezone) : null;
}

const overlap = (a = [], b) => a.filter((x) => b.has(x));

// The order in which the slot's options are tried: its planned option, then the ranked alternatives (same topic first),
// then the information fallback. Options blocked by a hard rule are never tried.
export function attemptOrder(slot, ranked, cfg) {
  const key = (o) => `${o.topic}|${o.key}`;
  const planned = ranked.find((r) => r.opt.topic === slot.topic && (slot.params?.category ? r.opt.collection === slot.params.category : !r.opt.collection));
  const free = ranked.filter((r) => !r.block && !r.opt.info);
  const order = [];
  if (planned && !planned.block) order.push(planned.opt);
  for (const r of free) if (!order.some((o) => key(o) === key(r.opt))) order.push(r.opt);
  const vehicle = order.slice(0, cfg.maxOptions);
  const info = ranked.find((r) => r.opt.info && !r.block);
  return cfg.infoFallback && info && !vehicle.some((o) => o.info) ? [...vehicle, info.opt] : vehicle;
}

// deps (all injectable for tests): buildPost, autoQA, writePackage, writeCaption, photoFns, setStatus, savePost, logEvent, getPost, redrawHalls,
// entries (the Page's history and planned slots, with claims), availability, stock, now.
export async function buildSlot(slot, deps, { cfg = autopilotConfig(), dayMeter = null } = {}) {
  const m = getMarket(slot.market), schedule = scheduleFor(slot, cfg);
  const meter = (dayMeter || createMeter(cfg.budgets.day)).child(cfg.budgets.slot);
  // The slot's own post (built, or held for its halls) never blocks itself.
  const others = (deps.entries || []).filter((e) => e.id !== slot.id && !(e.postId && [slot.postId, slot.heldPostId].includes(e.postId)));
  const blocked = blockedClaims(slot.market, slot.date, others);
  const ranked = rankSlotOptions({ market: m, date: slot.date, topic: slot.topic, entries: others, availability: deps.availability, stock: deps.stock?.[slot.market] ?? 1 });
  // The photo functions (made once per slot: the real ones load the photo pipeline) all spend this slot's meter.
  const photos = await deps.photoFns(meter);
  const attempts = [];
  const note = (opt, outcome, reason, postId) => attempts.push({ topic: opt.topic, option: opt.key, outcome, reason, ...(postId ? { postId } : {}) });

  // QA, approval and the handoff for one built post. 'done': handed off. 'held': its Instagram pictures have navy bands, so it
  // waits as a draft and is tried again later (Jim, 11 Nov 2026), never handed off with them. 'next': set aside with its
  // reason, so the next option is tried. Any failure other than a refused handoff throws, so the job is retried later.
  const finish = async (post, opt) => {
    const setAside = async (reason) => {
      await deps.setStatus(post, 'rejected', { rejectedAt: new Date().toISOString(), rejectReason: reason, removedFromPlan: true, rejectedBy: 'autopilot' });
      note(opt, 'rejected', reason, post.id);
      return { status: 'next' };
    };
    const min = cfg.minCards?.[opt.topic] ?? 1;
    if (post.cards.length < min) return setAside(`only ${post.cards.length} car(s) with usable photos (needs ${min})`);
    const claims = claimsOfPost(post);
    if (overlap(claims, blocked).length) return setAside(`the cars found make it a "${overlap(claims, blocked).join('", "')}" post, already posted this week`);

    const notAfter = notAfterFor(post, cfg);
    const qa = await deps.autoQA(post, { blocked, schedule: { ...schedule, notAfter }, minCards: min, minAuctionLeadHours: cfg.minAuctionLeadHours });
    const fails = qa.checks.filter((c) => c.result === 'fail');
    if (fails.length || (!qa.passed && !qa.held)) return setAside(`failed checks: ${fails.map((c) => `${c.id} (${c.message})`).join('; ')}`);
    if (qa.held) {
      const why = qa.checks.filter((c) => c.result === 'hold').map((c) => c.message).join(' ');
      note(opt, 'held', why, post.id);
      return { status: 'held', postId: post.id, attempts, reasons: [`${opt.topic} ${opt.key}: ${why}`] };
    }

    const approved = {
      ...post, claims, status: 'approved', approvedAt: new Date().toISOString(), approvedBy: 'autopilot', qa: qa.flags || post.qa,
      autopilot: { slotId: slot.id, attempts: [...attempts], publishAt: schedule.publishAt.toISOString(), timezone: schedule.timezone,
        notAfter: notAfter ? notAfter.toISOString() : null, checks: qa.checks, budget: meter.report(), plannedScore: slot.score ?? null },
    };
    await deps.savePost(approved);
    deps.logEvent({ type: 'approved', postId: approved.id, market: approved.market, topic: approved.topic, params: approved.params, by: 'autopilot' });
    // The handoff is the last gate. A post it refuses never stays approved without a package: it is set aside, and a
    // refusal moves on to the next option, while any other failure (a full disk) fails the job so it is retried later.
    let pack;
    try {
      pack = await deps.writePackage(approved, {
        schedule: { ...schedule, notAfter }, validation: { passed: true, checks: qa.checks },
        generation: { caption_selection: approved.caption?.selection || null, plan: { slot_id: slot.id, score: slot.score ?? null },
          ai_usage: { gemini_calls: meter.used('gemini'), est_cost_usd: Math.round(meter.used('gemini') * 0.002 * 1000) / 1000 } },
      });
    } catch (e) {
      post = approved;
      await setAside(`handoff refused: ${e.message}`);
      if (e.name === 'HandoffRefused' || /^Handoff refused/.test(e.message)) return { status: 'next' };
      throw e;
    }
    note(opt, 'ready', `handed off as revision ${pack.manifest?.revision ?? '?'}`, approved.id);
    return { status: 'done', postId: approved.id, attempts, packageDir: pack.dir, publishAt: schedule.publishAt.toISOString() };
  };

  // A post held for its Instagram halls is tried first: Gemini is asked again for the missing ones, and nothing new is built
  // unless it fails another check.
  if (slot.heldPostId) {
    const held = await deps.getPost(slot.heldPostId);
    if (held?.status === 'draft') {
      const r = await finish(await deps.redrawHalls(held), { topic: held.topic, key: held.params?.category || held.topic });
      if (r.status !== 'next') return r;
    }
  }

  for (const opt of attemptOrder(slot, ranked, cfg)) {
    if (overlap(opt.claims, blocked).length) { note(opt, 'blocked', `"${overlap(opt.claims, blocked).join('", "')}" already posted this week`); continue; }
    let post;
    try {
      post = await deps.buildPost({ market: slot.market, topic: opt.topic, params: opt.collection ? { category: opt.collection } : {}, plannedFor: slot.date, avoid: slot.avoid || [] },
        { auto: { blocked, ...photos }, writeCaption: deps.writeCaption });
    } catch (e) {
      if (e instanceof BudgetError || e.name === 'BudgetError') { note(opt, 'budget', e.message); break; }
      note(opt, 'no-post', e.message);
      continue;
    }
    const r = await finish(post, opt);
    if (r.status !== 'next') return r;
  }
  return { status: 'skipped', attempts, reasons: attempts.map((a) => `${a.topic} ${a.option}: ${a.reason}`) };
}
