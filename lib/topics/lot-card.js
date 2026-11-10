// A card for one auction lot, in the approved lot-card layout.
import { photoUrl } from '../sources/carbarn.js';
import { modelName } from '../text/names.js';
import { auctionPill } from '../text/dates.js';
import { hookCandidates, featureLine, kmLabel } from '../text/hooks.js';
import { classifyVehicle } from '../taxonomy.js';
import { overBlockedCap } from '../pick.js';
import { UserError } from '../errors.js';
import { soldRangeLabel } from './stock.js';

// Autonomous mode: walk the ranked cars, keep each one whose photo passes the photo pipeline, stop at `want`.
// A blocked category (already used on this Page this week) stays on at most one car. Rejected cars are recorded.
export async function autoLotCards(ranked, market, categorySlug, deps, { want, label }) {
  const cards = [], kept = [], rejects = [];
  const ctx = { blocked: deps.auto.blocked, facetsOf: classifyVehicle, maxBlocked: want >= 3 ? 1 : 0 };
  for (const lot of ranked) {
    if (cards.length >= want) break;
    if (overBlockedCap(lot, kept, ctx)) { rejects.push({ lotId: lot.id, reason: 'its category was already posted on this Page this week' }); continue; }
    const r = await deps.auto.lotPhoto(lot);
    if (!r.photo) { rejects.push({ lotId: lot.id, reason: r.reason }); continue; }
    cards.push(await makeLotCard(lot, market, categorySlug, deps, r.photo.index ?? 0, r.photo));
    kept.push(lot);
  }
  if (!cards.length) {
    throw new UserError(`No car in ${label} has a photo that passed the checks (${rejects.slice(0, 4).map((x) => `${x.lotId}: ${x.reason}`).join('; ')})`);
  }
  return { cards, rejects };
}

export const FACT_FIELDS = ['id', 'title', 'make', 'model', 'modelCode', 'year', 'auctionDate', 'auctionHouse', 'lotNumber', 'odometerKm',
  'grade', 'interiorGrade', 'exteriorGrade', 'fuel', 'engineCc', 'drive', 'transmission', 'seats', 'variant', 'regDate',
  'sellingPoints', 'equipment', 'inspectorNotes', 'repairHistory', 'photos', 'soldRange', 'url'];

export const factsOf = (lot) => Object.fromEntries(FACT_FIELDS.map((k) => [k, lot[k] ?? null]));

// Auction photos: number=0 is the auction sheet, so the picker starts at number=1.
export const lotPhotos = (lot) => (lot.photos || []).filter((u) => !/[?&]number=0(&|$)/.test(u));

// prepared: a photo already through the autonomous photo pipeline (redacted, verified, with its evidence); otherwise the
// listing photo at photoIndex is used as it is and a person checks it in the studio.
export async function makeLotCard(lot, market, categorySlug, deps, photoIndex = 0, prepared = null) {
  const hooks = hookCandidates(lot, market, categorySlug);
  let photo;
  if (prepared) photo = { ...prepared, source: 'auction', index: prepared.index ?? photoIndex };
  else {
    const url = photoUrl(lotPhotos(lot)[photoIndex] || lot.mainPhoto || lot.photos[0]);
    const ph = await deps.cachePhoto(url);
    photo = { url, file: ph.file, w: ph.w, h: ph.h, source: 'auction', index: photoIndex };
  }
  return {
    template: 'lot-card', kind: 'lot', stageH: 900, igStageH: 1200,
    facts: factsOf(lot), facets: classifyVehicle(lot), hookOptions: hooks, featureKeys: [hooks[0]?.key].filter(Boolean),
    photo, focus: { x: 50, y: 58 }, zoom: 1, blur: [], platesChecked: prepared?.privacy?.verified === true, locked: [],
    slots: {
      hook: hooks[0]?.text || '', model: modelName(lot), feat: featureLine(lot, [hooks[0]?.key]), km: kmLabel(lot),
      grade: lot.grade ? String(lot.grade) : '', pill: `LIVE AUCTION · ${auctionPill(lot.auctionDate, market)}`,
      price: soldRangeLabel(lot.soldRange),   // on the picture since 10 Nov 2026 (Jim: "A price range should be in the picture")
    },
  };
}

// Within one post, give each card its own hook where an alternative exists (recomputing the features line to match).
export function varyHooks(cards) {
  const used = new Set();
  for (const c of cards) {
    if (used.has(c.slots.hook)) {
      const alt = (c.hookOptions || []).find((o) => !used.has(o.text));
      if (alt) {
        c.slots.hook = alt.text;
        c.featureKeys = [alt.key].filter(Boolean);
        c.slots.feat = featureLine(c.facts, [alt.key]);
      }
    }
    used.add(c.slots.hook);
  }
  return cards;
}
