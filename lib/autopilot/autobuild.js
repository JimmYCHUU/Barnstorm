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

// deps (all injectable for tests): buildPost, autoQA, writePackage, writeCaption, photoFns, setStatus, savePost, logEvent,
// entries (the Page's history and planned slots, with claims), availability, stock, now.
export async function buildSlot(slot, deps, { cfg = autopilotConfig(), dayMeter = null } = {}) {
  const m = getMarket(slot.market), schedule = scheduleFor(slot, cfg);
  const meter = (dayMeter || createMeter(cfg.budgets.day)).child(cfg.budgets.slot);
  const others = (deps.entries || []).filter((e) => e.id !== slot.id && !(slot.postId && e.postId === slot.postId));
  const blocked = blockedClaims(slot.market, slot.date, others);
  const ranked = rankSlotOptions({ market: m, date: slot.date, topic: slot.topic, entries: others, availability: deps.availability, stock: deps.stock?.[slot.market] ?? 1 });
  // The photo functions (made once per slot: the real ones load the photo pipeline) all spend this slot's meter.
  const photos = await deps.photoFns(meter);
  const attempts = [];
  const note = (opt, outcome, reason, postId) => attempts.push({ topic: opt.topic, option: opt.key, outcome, reason, ...(postId ? { postId } : {}) });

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
    const setAside = async (reason) => {
      await deps.setStatus(post, 'rejected', { rejectedAt: new Date().toISOString(), rejectReason: reason, removedFromPlan: true, rejectedBy: 'autopilot' });
      note(opt, 'rejected', reason, post.id);
    };
    const min = cfg.minCards?.[opt.topic] ?? 1;
    if (post.cards.length < min) { await setAside(`only ${post.cards.length} car(s) with usable photos (needs ${min})`); continue; }
    const claims = claimsOfPost(post);
    if (overlap(claims, blocked).length) { await setAside(`the cars found make it a "${overlap(claims, blocked).join('", "')}" post, already posted this week`); continue; }

    const notAfter = notAfterFor(post, cfg);
    const qa = await deps.autoQA(post, { blocked, schedule: { ...schedule, notAfter }, minCards: min, minAuctionLeadHours: cfg.minAuctionLeadHours });
    if (!qa.passed) { await setAside(`failed checks: ${qa.checks.filter((c) => c.result === 'fail').map((c) => `${c.id} (${c.message})`).join('; ')}`); continue; }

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
      if (e.name === 'HandoffRefused' || /^Handoff refused/.test(e.message)) continue;
      throw e;
    }
    note(opt, 'ready', `handed off as revision ${pack.manifest?.revision ?? '?'}`, approved.id);
    return { status: 'done', postId: approved.id, attempts, packageDir: pack.dir, publishAt: schedule.publishAt.toISOString() };
  }
  return { status: 'skipped', attempts, reasons: attempts.map((a) => `${a.topic} ${a.option}: ${a.reason}`) };
}
