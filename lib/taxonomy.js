// Vehicle categories for rotation (CONTENT_ROTATION_STRATEGY.md). Collection names cannot tell a "Toyota" post full of
// hybrids from a "Hybrid" post, so every car is classified on three facets (body, powertrain, gearbox) and a post claims
// the facet values held by at least half its cars. Rotation compares claims, never theme names.
import { readConfig } from './config.js';

let cache = null;
const cfg = () => (cache ||= readConfig('taxonomy.json'));
export function reloadTaxonomy() { cache = null; }

export const FACETS = new Proxy({}, { get: (_, k) => cfg().facets[k] });

const norm = (s) => ` ${String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()} `;
const has = (hay, needle) => hay.includes(` ${needle} `);

// A saloon or hatchback sold as an estate ("CROWN STATION WAGON", "COROLLA WAGON") is a wagon; anything named VAN is a
// working van; an everyday car in a sporty trim or with a folding roof (NISMO, TYPE R, STI, GR, C+C) is a sports car.
const EVERYDAY = ['sedan', 'small-hatch', 'wagon'];
function variantOf(body, name, trim) {
  if (has(name, 'VAN') && EVERYDAY.includes(body)) return 'van-camper';
  if (EVERYDAY.includes(body) && (cfg().sportTrims || []).some((t) => has(trim, t))) return 'sports';
  if ((has(name, 'WAGON') || has(name, 'ESTATE')) && ['sedan', 'small-hatch'].includes(body)) return 'wagon';
  return body;
}

function modelBody(v) {
  const name = norm(v.model || v.title), make = String(v.make || '').toUpperCase();
  const hit = cfg().models.find((m) => (!m.make || m.make === make) && has(name, m.match));
  return hit ? { body: variantOf(hit.body, name, norm(`${v.model || ''} ${v.variant || ''}`)), why: `model ${hit.match.trim()}` } : null;
}

function body(v) {
  const cc = Number(v.engineCc) || 0;
  if (cc > 0 && cc <= cfg().keiMaxCc) return { body: 'kei', why: `${cc}cc` };
  const m = modelBody(v);
  if (m) return m;
  const text = String(v.body || '');
  const b = text && cfg().bodyText.find((r) => new RegExp(r.re, 'i').test(text));
  if (b) return { body: b.body, why: `listed as "${text}"` };
  if (Number(v.seats) >= 7) return { body: 'people-carrier', why: `${v.seats} seats` };
  if (cc > 0 && cc <= cfg().smallHatchMaxCc) return { body: 'small-hatch', why: `${cc}cc` };
  return { body: 'other', why: 'not enough data' };
}

function powertrain(v) {
  const fuel = String(v.fuel || ''), name = norm(`${v.model || ''} ${v.variant || ''} ${v.title || ''}`);
  if (/electric|\bev\b/i.test(fuel)) return 'ev';
  if (/hybrid/i.test(fuel) || cfg().hybridModels.some((h) => has(name, h))) return 'hybrid';
  if (/diesel/i.test(fuel)) return 'diesel';
  return 'petrol';
}

const gearbox = (v) => (/manual|\bmt\b|\d\s*mt\b|^m$|f\d|\bm\/t\b/i.test(String(v.transmission || '')) ? 'manual' : 'auto');

// {body, powertrain, gearbox, reason} for a lot, a stock car or a card's facts.
export function classifyVehicle(v) {
  const b = body(v);
  return { body: b.body, powertrain: powertrain(v), gearbox: gearbox(v), reason: b.why };
}

// Facet values held by at least `threshold` of the cars (one car of one: all its values).
export function postClaims(facetsList, { threshold = 0.5 } = {}) {
  const n = facetsList.length;
  if (!n) return [];
  const count = new Map();
  for (const f of facetsList) for (const v of [f.body, f.powertrain, f.gearbox]) if (v) count.set(v, (count.get(v) || 0) + 1);
  const never = new Set(cfg().neverClaim);
  return [...count].filter(([v, c]) => !never.has(v) && c >= Math.ceil(n * threshold - 1e-9)).map(([v]) => v);
}

// The claims a site category or theme is expected to make, for planning before the cars are known.
export const expectedClaims = (key) => [...(cfg().collections[key] || [])];

// The claims of a built post: its vehicle cards' facets, or their cars classified now (older posts have no facets).
// Info cards (How it works, market facts) show a yard photo for decoration and claim nothing.
const isVehicleCard = (c) => (c.kind ? ['lot', 'stock'].includes(c.kind) : !!(c.facets || c.facts?.make));
export function claimsOfPost(post) {
  const cars = (post.cards || []).filter(isVehicleCard);
  return postClaims(cars.map((c) => c.facets || classifyVehicle(c.facts)));
}

const days = (a, b) => Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 864e5);

// Claims a new post on `market` dated `date` may not make: those of the same Page's posts within `days - 1` days either side.
// entries: [{market, date, claims, id}] (built posts, hand-made posts, planned slots).
export function blockedClaims(market, date, entries, { days: window = 7, excludeId } = {}) {
  const out = new Set();
  for (const e of entries) {
    if (e.market !== market || (excludeId && e.id === excludeId) || days(e.date, date) >= window) continue;
    for (const c of e.claims || []) out.add(c);
  }
  return out;
}
