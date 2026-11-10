// Caption engine for autonomous posts: writes several captions for a post from the angles in config/angles.json, checks
// each against hard gates (facts, link, banned words, spelling, hashtags, length, Instagram hook), scores the valid ones
// for audience fit, evidence, originality, clarity and platform fit, and picks one, saying why.
// Every sentence is filled only from facts on the post and the market's settings. An LLM may add candidates; they face
// exactly the same gates and scoring. The manual studio keeps using captions.js; this module reproduces its approved
// wording as baseline angles.
import { readConfig } from '../config.js';
import { market as marketByKey } from '../markets.js';
import { collection, collectionLink } from '../collections.js';
import { captionsFor, carList, hashtags, depositLine } from './captions.js';
import { checkCopy, spell, rulesConfig } from './rules.js';
import { shortName, modelName } from './names.js';
import { hookCandidates, hookConfig } from './hooks.js';
import { sentenceWords } from './case.js';
import { dayName, shortDate, today } from './dates.js';
import { priceLabel } from '../topics/stock.js';
// The approved captions of these topics are registered by their topic modules.
import '../topics/stock-spotlight.js';
import '../topics/how-it-works.js';
import '../topics/market-fact.js';
import { classifyVehicle } from '../taxonomy.js';

let cfgCache = null;
export function anglesConfig() { if (!cfgCache) cfgCache = readConfig('angles.json'); return cfgCache; }
export function reloadAngles() { cfgCache = null; return anglesConfig(); }

// ---- small helpers ----

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const word = (n) => WORDS[n] || String(n);
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const fmt = (x) => Number(x).toLocaleString('en-GB');
const joinWith = (xs, last) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${last} ${xs.at(-1)}`);
const joinAnd = (xs) => joinWith(xs, 'and');
const joinOr = (xs) => joinWith(xs, 'or');
const unique = (xs) => [...new Set(xs)];
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const round = (x, d = 4) => Math.round(x * 10 ** d) / 10 ** d;
const chars = (s) => [...String(s)].length;   // Instagram and Facebook count characters, not UTF-16 units
const article = (w) => (/^([aeiou]|8|11|18)/i.test(w) ? 'an' : 'a');
const form = (v, n) => (v && typeof v === 'object' ? (n === 1 ? v.one : v.many) : v || '');
const firstLineOf = (s) => String(s || '').split('\n')[0];

// Plain specs the feature line carries; captions name real equipment instead (same list as captions.js).
const SPEC = /^(4WD|AWD|hybrid( AWD)?|turbo|manual|\d-speed manual|automatic|\d+ seats|660cc|\d\.\d \w+)$/i;
const PROPER = /^(Recaro|MOMO|ADVAN|BBS|Bilstein|LED|TRD|Modellista|Mugen|Nismo|JBL|Bose)/;
const MASS = /^(sat nav|safety assist|keyless entry|bilstein suspension)/i;
const withArticle = (label) => (/s$/.test(label) || MASS.test(label) ? label : `${article(label)} ${label}`);

const EMOJI = '(?:\\p{Extended_Pictographic}|\\p{Regional_Indicator}{2})(?:\\uFE0F|\\u200D\\p{Extended_Pictographic})*';
const LINK_SRC = '\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:ie|uk|us|mt|cy|com)\\b(?:\\/\\S*)?';
const linksIn = (s) => String(s).match(new RegExp(LINK_SRC, 'gi')) || [];
const normLink = (l) => String(l).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[.,!?;:)]+$/, '');
const normText = (s) => String(s).toLowerCase().replace(/https?:\/\/(www\.)?/g, '').replace(/\bwww\./g, '');
const TAG_PARA = /^#\w+(?:\s+#\w+)*$/;
const PLACEHOLDER = /\bundefined\b|\bnull\b|\bNaN\b|\{\w+\}|\bTBD\b/;
// Drive names are words, not quantities: "4x4" and "4WD" never count as numbers.
const DRIVE_TERMS = /\b(?:[24]x[24]|[24]WD)(?=s?\b)/gi;
const NUMBER_WORDS = new Map(WORDS.slice(2).map((w, i) => [w, String(i + 2)]));   // "one" is too often a pronoun to check

// Numbers as written, normalised so "1,626" and "1626" match.
function numbersIn(s) {
  return (String(s ?? '').match(/\d[\d,.]*\d|\d/g) || []).map((n) => n.replace(/[.,]$/, '').replace(/,/g, ''));
}
function numberWordsIn(s) {
  return (String(s ?? '').match(/\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/gi) || [])
    .map((w) => [w, NUMBER_WORDS.get(w.toLowerCase())]);
}

function resolveMarket(market) {
  return typeof market === 'string' ? marketByKey(market) : market;
}

// ---- facets and claims (lib/taxonomy.js; deriveFacets is the fallback for a card with no make) ----

// Minimal facets from the listing facts, used when a card carries no classifier output.
export function deriveFacets(f = {}) {
  const fuel = String(f.fuel || ''), power = `${fuel} ${f.variant || ''}`;   // "e-POWER" hybrids say so in the variant
  const powertrain = /hybrid|e-?power/i.test(power) ? 'hybrid' : /electric|\bev\b/i.test(fuel) ? 'ev' : /diesel/i.test(fuel) ? 'diesel' : 'petrol';
  const gearbox = /manual|\d\s*MT\b/i.test(f.transmission || '') ? 'manual' : 'auto';
  const body = f.engineCc && f.engineCc <= 660 ? 'kei' : (Number(f.seats) || 0) >= 7 ? 'people-carrier' : 'other';
  return { body, powertrain, gearbox };
}

const NEVER_CLAIM = new Set(['other', 'petrol', 'auto']);
const INFO_TOPICS = new Set(['how-it-works', 'market-fact']);

// The cars a post is about, once each: stock posts repeat the same car on gallery cards, and information posts only
// borrow a stock car's photo, so their facts are not the subject.
function carCards(post) {
  if (INFO_TOPICS.has(post.topic)) return [];
  const seen = new Set(), out = [];
  for (const c of post.cards || []) {
    if (!c?.facts?.make || c.kind === 'info') continue;
    const id = c.facts.id ?? c.facts.url ?? `${c.facts.make} ${c.facts.model} ${c.facts.year}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(c);
  }
  return out;
}

// Only the three facets: the classifier's output also carries a "reason" sentence. Cards built by the autopilot carry
// facets; older cards are classified now with the same taxonomy the planner uses (lib/taxonomy.js).
const facetsOf = (card) => {
  const f = card.facets || (card.facts?.make ? classifyVehicle(card.facts) : deriveFacets(card.facts));
  return { body: f.body, powertrain: f.powertrain, gearbox: f.gearbox };
};

// Facet values held by at least half the cars ('other', 'petrol' and 'auto' never claim), unless the post has claims.
export function claimsOf(post) {
  if (Array.isArray(post.claims)) return post.claims;
  const list = carCards(post).map(facetsOf), counts = new Map();
  for (const f of list) for (const v of Object.values(f)) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts].filter(([v, n]) => !NEVER_CLAIM.has(v) && n / list.length >= 0.5).map(([v]) => v);
}

// ---- facts ----

// Named equipment from the listing text (hooks.json feature rules), leaving out plain specs.
function namedFeatures(f) {
  const t = [f.sellingPoints, f.equipment, f.variant, (f.features || []).join(', ')].filter(Boolean).join(' | ');
  const out = [], keys = new Set();
  for (const r of hookConfig().features) {
    if (keys.has(r.key)) continue;
    const m = new RegExp(r.re, 'i').exec(t);
    if (!m) continue;
    const label = r.label.replace('{1}', m[1] || '');
    if (SPEC.test(label)) continue;
    keys.add(r.key);
    out.push(label);
  }
  return out;
}

function carInfo(card, env) {
  const f = card.facts, facets = facetsOf(card), cc = Number(f.engineCc) || 0;
  // The card's model name drops the make when space is short; a caption always names it.
  const name = shortName(f), carded = modelName(f).replace(/^\d{4}\s+/, '');
  const fullName = carded.startsWith(name.split(' ')[0]) ? carded : name;
  const drive = /AWD|E-?FOUR/i.test(f.drive || '') ? 'AWD' : /4WD|4x4|full ?time|part ?time/i.test(f.drive || '') ? '4WD' : '';
  const speeds = /(\d)-speed|(\d)\s*MT\b/i.exec(f.transmission || '');
  const gearbox = /manual|\d\s*MT\b/i.test(f.transmission || '') ? (speeds ? `${speeds[1] || speeds[2]}-speed manual` : 'manual gearbox') : '';
  const km = f.odometerKm ? `${fmt(f.odometerKm)} km` : '';
  const features = namedFeatures(f), age = f.year ? env.refYear - Number(f.year) : null;
  const year = f.year ? String(f.year) : '', grade = f.grade ? String(f.grade) : '';
  return {
    card, f, facets, name, fullName, year, km, grade, cc, drive, gearbox, features, age,
    seats: Number(f.seats) || 0, litres: cc >= 700 ? (cc / 1000).toFixed(1) : '', url: f.url || '',
    price: f.price ? priceLabel(f.price) : '', day: f.auctionDate ? dayName(f.auctionDate) : '', hook: card.slots?.hook || '',
    text: [f.sellingPoints, f.equipment, f.variant, (f.features || []).join(', '), card.slots?.feat].filter(Boolean).join(' | ').toLowerCase(),
    approvedItem: card.slots ? carList([card]) : `${article(name)} ${name}`,
    fact: (k) => (k === 'age' ? age : f[k]),
    // Slots a rule's "detail" may use: one car's own facts.
    slots: {
      name, fullName, year, km, grade, drive, gearbox, seats: f.seats ? String(f.seats) : '', cc: cc ? String(cc) : '',
      litres: cc >= 700 ? (cc / 1000).toFixed(1) : '', litre: env.m.spelling === 'us' ? 'liter' : 'litre',
      features: joinAnd(features.slice(0, 2).map(withArticle)), feature: features[0] ? withArticle(features[0]) : '',
    },
  };
}

// The link a caption must carry: the collection for live lots, the car's own page for spotlights, the site otherwise.
function requiredLink(env) {
  if (env.topic === 'live-lots') return env.cat ? collectionLink(env.m, env.cat) : '';
  if (env.topic === 'lot-spotlight' || env.topic === 'stock-spotlight') return env.cars[0]?.url || '';
  return env.m.site;
}

// Every number a caption may print: the post's counts, the cars' facts and names, the market's approved wording and the
// hashtags on offer. Anything else is invented.
function allowedNumbers(env) {
  const set = new Set(), { post, m, cars, cat, cfg } = env;
  const add = (s) => { for (const n of numbersIn(s)) set.add(n); for (const [, n] of numberWordsIn(s)) set.add(n); };
  const counts = post.counts || {};
  for (const v of [counts.total, ...Object.values(counts.byDate || {})]) if (v != null) add(String(v));
  const dayOf = (d) => (d ? add(`${Number(d.slice(8, 10))} ${d.slice(0, 4)}`) : null);   // day of month and year, never the month
  [counts.firstDate, ...Object.keys(counts.byDate || {})].forEach(dayOf);
  for (let i = 0; i <= Math.max(post.cards?.length || 0, cars.length); i++) set.add(String(i));   // how many cars, how many fit
  if (post.topic === 'how-it-works') ['1', '2', '3'].forEach((n) => set.add(n));                 // its three numbered steps
  for (const c of cars) {
    const f = c.f;
    [f.year, f.odometerKm, f.grade, f.interiorGrade, f.exteriorGrade, f.seats, f.engineCc, c.litres, f.price?.amount].forEach((v) => (v != null ? add(String(v)) : null));
    dayOf(f.auctionDate);
    [f.title, f.make, f.model, f.variant, f.drive, f.transmission, c.name, c.fullName, c.price, ...c.features,
      ...Object.values(c.card.slots || {}), ...(c.card.hookOptions || []).map((h) => h.text)].forEach(add);
  }
  for (const card of post.cards || []) if (!card.facts?.make) Object.values(card.slots || {}).forEach(add);   // info cards' approved copy
  [m.leadFact, m.ports, m.portsShort, m.fact?.title, m.fact?.body, m.brand, ...(m.hashtags || [])].forEach(add);
  if (cat) [cat.noun, cat.label, cat.tag, cat.hook].forEach(add);
  for (const a of cfg.angles) [a.tag, ...(a.evidence?.any || []).map((r) => r.tag)].flatMap((t) => (t && typeof t === 'object' ? Object.values(t) : [t])).forEach(add);
  return set;
}

function buildEnv(post, market, ctx = {}) {
  const cfg = ctx.config || anglesConfig(), m = resolveMarket(market);
  const refDate = String(ctx.date || post.plannedFor || today());
  const env = { post, m, cfg, ctx, topic: post.topic, refDate, refYear: Number(refDate.slice(0, 4)), claims: claimsOf(post) };
  try { env.cat = post.params?.category ? collection(m, post.params.category) : null; } catch { env.cat = null; }
  env.cars = carCards(post).map((c) => carInfo(c, env));
  env.link = requiredLink(env);
  env.links = new Set([env.link, m.site, ...env.cars.map((c) => c.url), env.cat ? collectionLink(m, env.cat) : ''].filter(Boolean).map(normLink));
  env.allowed = allowedNumbers(env);
  env.angleById = new Map(cfg.angles.map((a) => [a.id, a]));
  env.evals = new Map(cfg.angles.map((a) => [a.id, evaluate(a, env)]));
  env.slotCache = new Map();
  let approved = null;
  env.approved = () => {
    if (!approved) { try { approved = captionsFor(post, m); } catch (e) { approved = { error: e.message }; } }
    return approved;
  };
  return env;
}

// ---- evidence ----

function matchRule(r, car) {
  if (r.all) return r.all.every((x) => matchRule(x, car));
  if (r.facet) return Object.values(car.facets).includes(r.facet);
  if (r.featureAny) return r.featureAny.some((p) => car.text.includes(String(p).toLowerCase()));
  if (r.namedFeatures != null) return car.features.length >= r.namedFeatures;
  if (r.fact) {
    const v = car.fact(r.fact);
    if (v == null || v === '') return false;
    if (r.gte != null && !(Number(v) >= r.gte)) return false;
    if (r.lte != null && !(Number(v) <= r.lte)) return false;
    if (r.eq != null && String(v).toLowerCase() !== String(r.eq).toLowerCase()) return false;
    if (r.in && !r.in.map(String).includes(String(v))) return false;
    if (r.match && !new RegExp(r.match, 'i').test(String(v))) return false;
    return true;
  }
  return false;
}

// Does the post support this angle, how strongly, and through which cars and rules.
function evaluate(angle, env) {
  const ev = angle.evidence || {};
  if (ev.always) return { applies: true, baseline: true, strength: ev.strength ?? 0.5, supporters: [], ruleOf: [] };
  const cars = env.cars, n = cars.length, rules = ev.any || [];
  if (!n) return { applies: false, reason: 'this post has no cars' };
  const hits = rules.map((r) => cars.map((c) => matchRule(r, c)));
  const ruleOf = cars.map((_, i) => rules.find((_r, k) => hits[k][i]) || null);
  const supporters = ruleOf.map((r, i) => (r ? i : -1)).filter((i) => i >= 0);
  const passes = rules.some((r, k) => hits[k].filter(Boolean).length / n >= (r.min ?? 0.5));
  if (!passes) {
    const need = Math.ceil(n * Math.min(...rules.map((r) => r.min ?? 0.5), 1));
    return { applies: false, reason: n === 1 ? 'the car does not fit' : `${supporters.length} of ${n} cars fit (needs ${need})` };
  }
  let strength = supporters.length / n;
  for (const b of ev.boost || []) strength += (env.cfg.scoring.boostWeight ?? 0.15) * cars.filter((c) => matchRule(b, c)).length / n;
  // The rule most supporting cars matched first sets the headline and hashtag.
  const tally = new Map();
  for (const i of supporters) tally.set(ruleOf[i], (tally.get(ruleOf[i]) || 0) + 1);
  const dominant = [...tally].sort((a, b) => b[1] - a[1] || rules.indexOf(a[0]) - rules.indexOf(b[0]))[0][0];
  return { applies: true, strength: Math.min(1, strength), supporters, ruleOf, dominant };
}

// ---- slots and templates ----

const SLOT = /\{(\w+)\}/g;

function fillLine(line, slots) {
  let missing = null;
  const text = String(line).replace(SLOT, (_, k) => {
    if (!(k in slots)) { missing = missing || `unknown slot {${k}}`; return ''; }
    const v = slots[k];
    if (v == null || v === '') { missing = missing || `no {${k}} for this post`; return ''; }
    return String(v);
  });
  return missing ? { missing } : { text };
}

// Lines become paragraphs. "?line" is dropped when one of its slots is empty; any other empty slot drops the template.
function render(lines, slots) {
  const out = [];
  for (const raw of lines) {
    const optional = raw.startsWith('?');
    const r = fillLine(optional ? raw.slice(1) : raw, slots);
    if (r.missing) {
      if (optional && !r.missing.startsWith('unknown')) continue;
      return { missing: r.missing };
    }
    out.push(r.text.replace(/ {2,}/g, ' ').trim());
  }
  return { text: out.join('\n\n') };
}

function detailFor(car, rule) {
  for (const t of [rule.detail || '{name}'].flat()) {
    const r = fillLine(t, car.slots);
    if (!r.missing) return r.text.replace(/\b(hybrid)\s+hybrid\b/gi, '$1');
  }
  return '';
}

// "a Toyota Noah with 8 seats, ...": each car with its angle detail. When every car would get the same detail ("with a
// 660cc engine" four times) the headline has already said it, so the list uses the approved wording instead.
function angleList(cars, ev, angle) {
  const details = cars.map((c, i) => (ev.ruleOf[i] ? detailFor(c, ev.ruleOf[i]) : ''));
  const rest = details.map((d, i) => d.replace(cars[i].fullName, '').replace(cars[i].name, '').trim());
  const same = cars.length > 1 && details.every(Boolean) && rest.every((r) => r === rest[0]) && !angle.listWithYear;
  return joinAnd(cars.map((c, i) => {
    if (same || !details[i]) return c.approvedItem;
    const text = angle.listWithYear && c.year ? `${c.year} ${details[i]}` : details[i];
    return `${article(text)} ${text}`;
  }));
}

// "Sat nav & TV, 3,000 km, auction grade 5." for one car, without what its detail already says.
function carFactsLine(car, detail) {
  const said = detail.toLowerCase(), grade = car.grade ? `auction grade ${car.grade}` : '';
  const items = String(car.card.slots?.feat || '').split(' · ').map((s) => sentenceWords(s.trim(), PROPER))
    .filter((s) => s && !/shipping/i.test(s) && s !== car.km && !said.includes(s.toLowerCase()));
  for (const x of [car.km, grade]) if (x && !said.includes(x.toLowerCase())) items.push(x);
  return items.length ? `${cap(items.join(', '))}.` : '';
}

function picksPhrase(k, n) {
  if (n === 1) return 'Our pick';
  if (k === n) return n === 2 ? 'Both our picks' : `All ${word(n)} of our picks`;
  return `${cap(word(k))} of our ${word(n)} picks`;
}

function modelHook(car, env) {
  const hooks = car.card.hookOptions || hookCandidates(car.f, env.m, env.post.params?.category || null);
  return hooks.find((h) => h.source === 'model-library')?.text || '';
}

const tagOf = (t, m) => (t && typeof t === 'object' ? t[m.key] ?? t.default : t) || null;

function baseSlots(env) {
  const { m, cars, post, cat } = env, counts = post.counts || {}, first = counts.firstDate;
  const n = cars.length, car = cars[0] || {};
  const years = cars.map((c) => Number(c.year)).filter(Boolean);
  const live = env.topic === 'live-lots';
  return {
    link: env.link, site: m.site, brand: m.brand, country: m.country, ports: m.ports, lead: m.leadFact || '',
    deposit: depositLine(m), favourites: spell('favourites', m), litre: m.spelling === 'us' ? 'liter' : 'litre',
    noun: cat?.noun || '', catEmoji: cat?.emoji || '',
    day: live ? (first ? dayName(first) : '') : car.day || '', date: live && first ? shortDate(first, m) : '',
    dayCount: first && counts.byDate?.[first] != null ? fmt(counts.byDate[first]) : '', total: counts.total != null ? fmt(counts.total) : '',
    count: n ? String(n) : '', Count: n ? cap(word(n)) : '', countWord: n ? word(n) : '',
    yearSpan: years.length ? (Math.min(...years) === Math.max(...years) ? String(years[0]) : `${Math.min(...years)} to ${Math.max(...years)}`) : '',
    hook: car.hook || '', name: car.name || '', fullName: car.fullName || '', year: car.year || '', km: car.km || '', grade: car.grade || '', price: car.price || '',
    // Filled per angle below; empty here so a template that needs them is skipped rather than half-written.
    headline: '', emoji: '', tags: hashtags(post, m), picks: '', pred: '', kinds: '', support: '', angleList: '', carDetail: '', carFacts: '',
    minSeatsWord: '', gradeList: '', gradeWord: 'grades', featList: '', drives: '',
  };
}

function angleSlots(angle, ev, env) {
  if (env.slotCache.has(angle.id)) return env.slotCache.get(angle.id);
  const { m, cars } = env, s = baseSlots(env), n = cars.length;
  const angleTag = tagOf(ev.dominant?.tag, m) || tagOf(angle.tag, m);
  s.tags = hashtags(env.post, m, [angleTag, env.topic === 'live-lots' ? env.cat?.tag : null].filter(Boolean));
  s.emoji = angle.emoji || '';
  if (!ev.baseline) {
    const sup = ev.supporters.map((i) => cars[i]), k = sup.length;
    s.support = String(k);
    s.picks = picksPhrase(k, n);
    s.kinds = joinOr(unique(ev.supporters.map((i) => ev.ruleOf[i].kind).filter(Boolean)).map((kd) => (k === 1 ? kd[0] : kd[1])));
    s.minSeatsWord = sup.every((c) => c.seats > 0) ? word(Math.min(...sup.map((c) => c.seats))) : '';
    // Each grade once ("grade 5", "grades 6 and 5"): "grades 5 and 5" read badly in the first live post.
    const grades = sup.every((c) => c.grade) ? unique(sup.map((c) => String(c.grade))) : [];
    s.gradeList = joinAnd(grades);
    s.gradeWord = grades.length === 1 ? 'grade' : 'grades';
    s.featList = joinAnd(unique(sup.flatMap((c) => c.features.slice(0, k === 1 ? 2 : 1))).slice(0, 3).map(withArticle));
    s.drives = sup.every((c) => c.drive) ? joinOr(unique(sup.map((c) => c.drive))) : '';
    s.angleList = angleList(cars, ev, angle);
    if (n === 1 && ev.ruleOf[0]) {
      s.carDetail = detailFor(cars[0], ev.ruleOf[0]);
      s.carFacts = s.carDetail ? carFactsLine(cars[0], s.carDetail) : '';
    }
    const fromLibrary = angle.headlineFrom === 'model-library' && n === 1 ? modelHook(cars[0], env) : '';
    s.headline = fromLibrary || fillLine(form(ev.dominant?.headline ?? angle.headline, n), s).text || '';
    s.pred = fillLine(form(angle.predicate, k), s).text || '';
  }
  env.slotCache.set(angle.id, s);
  return s;
}

// ---- platform variants ----

// Hashtags: the market's own first, then the rest, up to the platform's limit. Instagram: the first line must be a hook of
// at most 125 characters, so a long opening paragraph is split at its last sentence or emoji break that fits.
function forPlatform(text, m, cfg, platform) {
  const paras = String(text).trim().split(/\n{2,}/);
  let tags = [];
  while (paras.length > 1 && TAG_PARA.test(paras.at(-1).trim())) tags = [...paras.pop().trim().split(/\s+/), ...tags];
  const ordered = unique([...(m.hashtags || []).filter((t) => tags.includes(t)), ...tags]).slice(0, cfg.gates.hashtags[platform]);
  if (platform === 'instagram') hookFirst(paras, cfg.gates.instagramFirstLine);
  return [...paras, ordered.join(' ')].filter(Boolean).join('\n\n');
}

function hookFirst(paras, max) {
  const [line, ...more] = paras[0].split('\n');
  if (chars(line) <= max) return;
  let best = null;
  for (const mm of line.matchAll(new RegExp(`([.!?]|${EMOJI})\\s+`, 'gu'))) {
    const head = line.slice(0, mm.index + mm[1].length).trim(), rest = line.slice(mm.index + mm[0].length);
    if (!rest) continue;
    if (/^[.!?]$/.test(mm[1]) && !/^(\p{Lu}|\d|\p{Extended_Pictographic})/u.test(rest)) continue;   // not "e.g. this"
    if (!hookProblem(head, max)) best = { head, rest };
  }
  if (best) paras.splice(0, 1, best.head, [best.rest, ...more].join('\n'));
}

// Why a line cannot open an Instagram caption on its own, or null when it can.
function hookProblem(line, max) {
  const t = String(line || '').trim(), len = chars(t);
  if (!t) return 'is empty';
  if (len > max) return `is ${len} characters (limit ${max})`;
  if (/^(#|👉|https?:)/u.test(t) || new RegExp(`^${LINK_SRC}`, 'i').test(t)) return 'starts with a link or a hashtag';
  if ((t.match(/\p{L}[\p{L}\p{N}'’-]*/gu) || []).length < 2) return 'has fewer than two words';
  const bare = t.replace(new RegExp(`(?:\\s|${EMOJI})+$`, 'u'), '');
  if (/[:;,–-]$/.test(bare) || /\b(and|or|with|to|the|a|an|of|for|on|in|from)$/i.test(bare)) return 'ends mid-sentence';
  return null;
}

// Facebook and Instagram versions of one caption text.
export function platformVariants(text, market, cfg = anglesConfig()) {
  const m = resolveMarket(market);
  return { facebook: forPlatform(text, m, cfg, 'facebook'), instagram: forPlatform(text, m, cfg, 'instagram') };
}

// ---- candidates ----

function buildTemplates(env) {
  const candidates = [], skipped = [];
  for (const angle of env.cfg.angles) {
    if (!angle.topics?.includes(env.topic) || (angle.markets && !angle.markets.includes(env.m.key))) continue;
    const ev = env.evals.get(angle.id);
    if (!ev.applies) { skipped.push({ angle: angle.id, reason: ev.reason }); continue; }
    for (const tpl of angle.templates?.[env.topic] || []) {
      const skip = (reason) => skipped.push({ angle: angle.id, template: tpl.id, reason });
      let text;
      if (tpl.approved) {
        const a = env.approved();
        if (a.error) { skip(`the approved caption failed: ${a.error}`); continue; }
        text = a[tpl.approved];
      } else {
        const lines = tpl.lines || env.cfg.layouts?.[tpl.layout];
        if (!lines) { skip(`unknown layout "${tpl.layout}"`); continue; }
        const r = render(lines, angleSlots(angle, ev, env));
        if (r.missing) { skip(r.missing); continue; }
        text = r.text;
      }
      if (!text) { skip('empty caption'); continue; }
      candidates.push({ id: `${angle.id}:${tpl.id}`, angle: angle.id, template: tpl.id, source: 'template', text, platforms: platformVariants(text, env.m, env.cfg) });
    }
  }
  return { candidates, skipped };
}

const priorOf = (angle, m) => angle.priors?.[m.key] ?? angle.priors?.default ?? 0.5;

function applicableAngles(env) {
  return env.cfg.angles.filter((a) => a.topics?.includes(env.topic) && (!a.markets || a.markets.includes(env.m.key)) && env.evals.get(a.id).applies);
}

function supportText(angle, env) {
  const ev = env.evals.get(angle.id), n = env.cars.length;
  if (!ev?.applies || ev.baseline) return '';
  const pred = angleSlots(angle, ev, env).pred || 'fit the angle';
  return n === 1 ? `the car ${pred}` : `${ev.supporters.length} of ${n} cars ${pred}`;
}

// What a language model is given: only facts it may use, the link, the numbers it may print and the words it must not.
function llmFacts(env, angle) {
  const { m, post, cars, cat } = env, counts = post.counts || {};
  return {
    topic: env.topic, brand: m.brand, site: m.site, country: m.country, link: env.link, leadFact: m.leadFact || null, ports: m.ports,
    spelling: m.spelling === 'us' ? 'American English' : 'British English',
    collection: cat ? { noun: cat.noun, emoji: cat.emoji } : null,
    counts: counts.firstDate ? { firstAuctionDay: dayName(counts.firstDate), onFirstDay: counts.byDate?.[counts.firstDate] ?? null, liveNow: counts.total ?? null } : null,
    cars: cars.map((c) => ({ name: c.name, fullName: c.fullName, year: c.f.year ?? null, km: c.km || null, grade: c.grade || null, seats: c.f.seats ?? null,
      engineCc: c.f.engineCc ?? null, fuel: c.f.fuel ?? null, drive: c.f.drive ?? null, transmission: c.f.transmission ?? null, equipment: c.features,
      hook: c.hook || null, auctionDay: c.day || null, price: c.price || null, url: c.url || null })),
    evidence: supportText(angle, env), hashtags: angleSlots(angle, env.evals.get(angle.id), env).tags.split(' '),
    allowedNumbers: [...env.allowed].sort(), banned: rulesConfig().never.map((n) => n.phrase),
  };
}

async function llmCandidates(env, ctx) {
  const out = { candidates: [], errors: [] };
  if (typeof ctx.llm !== 'function') return out;
  const weight = (a) => priorOf(a, env.m) * env.evals.get(a.id).strength;
  const angles = applicableAngles(env).sort((a, b) => weight(b) - weight(a) || (a.id < b.id ? -1 : 1)).slice(0, env.cfg.llm?.maxAngles ?? 3);
  for (const angle of angles) {   // one at a time, so the order of candidates never depends on response times
    let texts;
    try {
      texts = await ctx.llm({ post: env.post, market: env.m, angle: { id: angle.id, label: angle.label, headline: form(angle.headline, env.cars.length) }, facts: llmFacts(env, angle) });
    } catch (e) {
      out.errors.push(`${angle.id}: ${e.message}`);   // a model outage never stops a caption
      continue;
    }
    [texts].flat().filter((t) => typeof t === 'string' && t.trim()).forEach((t, i) => {
      out.candidates.push({ id: `llm:${angle.id}:${i + 1}`, angle: angle.id, template: 'llm', source: 'llm', text: t.trim(), platforms: platformVariants(t.trim(), env.m, env.cfg) });
    });
  }
  return out;
}

// Template candidates only, without a language model (synchronous).
export function templateCandidates(post, market, ctx = {}) {
  return buildTemplates(buildEnv(post, market, ctx)).candidates;
}

// Every candidate for the post: angle templates first, then any the language model in ctx.llm adds.
export async function captionCandidates(post, market, ctx = {}) {
  const env = buildEnv(post, market, ctx);
  return [...buildTemplates(env).candidates, ...(await llmCandidates(env, ctx)).candidates];
}

// ---- gates ----

function unknownNumbers(text, env) {
  const t = String(text).replace(/https?:\/\/\S+/g, ' ').replace(new RegExp(LINK_SRC, 'gi'), ' ').replace(DRIVE_TERMS, ' ');
  const out = [];
  for (const n of numbersIn(t)) if (!env.allowed.has(n) && !out.includes(n)) out.push(n);
  for (const [w, n] of numberWordsIn(t)) if (!env.allowed.has(n) && !out.includes(w)) out.push(w);
  return out;
}

function violationsOf(cand, env) {
  const { m, cfg } = env, g = cfg.gates, out = [];
  const add = (v) => { if (!out.includes(v)) out.push(v); };
  for (const platform of ['facebook', 'instagram']) {
    const P = cap(platform), text = cand.platforms?.[platform];
    if (typeof text !== 'string' || !text.trim()) { add(`${P}: the caption is empty.`); continue; }
    // What the caption says: the same on both platforms, so each problem is reported once.
    for (const n of unknownNumbers(text, env)) add(`The number ${n} is not in the facts.`);
    for (const l of unique(linksIn(text).map(normLink))) if (!env.links.has(l)) add(`The link ${l} is not one of this post's links.`);
    for (const r of checkCopy(text, m)) {
      if (r.rule === 'spelling') add(`Spelling: "${r.phrase}" should be "${r.suggestion}" for ${m.country}.`);
      else if (r.rule === 'term') add(`Use "${r.suggestion}", not "${r.phrase}".`);
      else add(`Banned phrase "${r.phrase}": ${r.why}`);
    }
    if (g.leadFactRequired?.includes(m.key) && m.leadFact && !text.includes(m.leadFact) && !(m.fact?.body && text.includes(m.fact.body))) {
      add(`${m.brand} captions must carry its lead line: "${m.leadFact}"`);
    }
    // How it is laid out on this platform.
    if (!env.link) add('This post has no link to send people to (unknown collection or missing URL).');
    else if (!normText(text).includes(normLink(env.link))) add(`${P}: the link ${env.link} is missing.`);
    const ph = PLACEHOLDER.exec(text);
    if (ph) add(`${P}: placeholder text "${ph[0]}".`);
    if (chars(text) > g.maxChars) add(`${P}: ${fmt(chars(text))} characters (limit ${fmt(g.maxChars)}).`);
    const tags = text.match(/#\w+/g) || [], limit = g.hashtags[platform];
    if (tags.length > limit) add(`${P}: ${tags.length} hashtags (limit ${limit}).`);
    const expected = (m.hashtags || []).slice(0, Math.min(tags.length, (m.hashtags || []).length));
    if (expected.some((t, i) => tags[i] !== t)) add(`${P}: hashtags must start with ${expected.join(' ')}.`);
    if (platform === 'instagram') {
      const p = hookProblem(firstLineOf(text), g.instagramFirstLine);
      if (p) add(`Instagram: the first line ${p}.`);
    }
  }
  return out;
}

// ---- scoring ----

function grams(text) {
  const words = String(text).toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(new RegExp(LINK_SRC, 'gi'), ' ').replace(/#\w+/g, ' ')
    .replace(/\d[\d,.]*/g, '#').match(/[\p{L}\p{N}#'’]+/gu) || [];   // numbers change daily; the wording is what repeats
  const set = new Set();
  for (let i = 0; i + 2 < words.length; i++) set.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

const daysApart = (a, b) => Math.abs(Date.parse(`${a.slice(0, 10)}T00:00:00Z`) - Date.parse(`${b.slice(0, 10)}T00:00:00Z`)) / 864e5;

// 1 - the closest recent caption: the same Page counts fully for 30 days, other Pages at 0.7 for 7 days.
function originalityOf(text, env, ctx) {
  const recent = ctx.recentCaptions || [], o = env.cfg.scoring.originality;
  if (!recent.length) return 1;
  const mine = grams(text);
  let worst = 0;
  for (const r of recent) {
    if (!r?.text || (r.postId && r.postId === env.post.id)) continue;
    const days = r.date ? daysApart(env.refDate, String(r.date)) : 0;
    const w = r.market === env.m.key ? (days <= o.samePageDays ? 1 : 0) : (days <= o.otherPageDays ? o.otherPageWeight : 0);
    if (w) worst = Math.max(worst, w * jaccard(mine, grams(r.text)));
  }
  return 1 - worst;
}

// Readable length, sentences short enough to scan, and a clear next step.
function clarityOf(text) {
  const body = String(text).split(/\n{2,}/).filter((p) => !TAG_PARA.test(p.trim())).join('\n\n');
  const len = chars(body);
  const length = len >= 100 && len <= 700 ? 1 : len >= 60 && len <= 1000 ? 0.7 : 0.4;
  const sentences = body.replace(new RegExp(LINK_SRC, 'gi'), ' ').split(/(?<=[.!?])\s+|\n+/)
    .map((s) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’&.,-]*/gu) || []).length).filter((n) => n > 0);
  const avg = mean(sentences), longest = Math.max(0, ...sentences);
  const flow = avg <= 18 && longest <= 30 ? 1 : avg <= 24 && longest <= 40 ? 0.7 : 0.4;
  const cta = /👉/u.test(body) || /\b(swipe|see them|pick one|browse|want it)\b/i.test(body) ? 1 : 0.4;
  return (length + flow + cta) / 3;
}

const tagsLast = (text) => {
  const paras = String(text).split(/\n{2,}/), last = paras.length - 1;
  return paras.every((p, i) => i === last || !/#\w+/.test(p));
};

// Hook first: Facebook folds long openings behind "See more", Instagram after about 125 characters, Instagram links do
// not click (so the hook should not be one), an emoji helps the opening stand out, and hashtags belong at the end.
function platformFit({ facebook = '', instagram = '' }) {
  const fb = chars(firstLineOf(facebook)), igLine = firstLineOf(instagram), ig = chars(igLine);
  return mean([
    fb <= 125 ? 1 : 0.5,
    ig <= 90 ? 1 : ig <= 125 ? 0.8 : 0,
    new RegExp(LINK_SRC, 'i').test(igLine) ? 0.6 : 1,
    new RegExp(EMOJI, 'u').test(igLine) ? 1 : 0.8,
    tagsLast(facebook) && tagsLast(instagram) ? 1 : 0.6,
  ]);
}

function scoreWith(cand, env, ctx) {
  const { cfg, m } = env, angle = env.angleById.get(cand.angle), ev = angle ? env.evals.get(angle.id) : null;
  const violations = violationsOf(cand, env);
  // The prior holds in full when the post makes one of the angle's claims, or when the planner chose a collection that
  // speaks to the angle's audience (JDM classics for enthusiasts); otherwise it is discounted.
  const matched = !angle?.claims?.length || angle.claims.some((c) => env.claims.includes(c))
    || Boolean(env.post.params?.category && angle.collections?.includes(env.post.params.category));
  const parts = {
    audience: round((angle ? priorOf(angle, m) : 0.5) * (matched ? 1 : cfg.scoring.claimMismatch)),
    evidence: round(ev?.applies ? ev.strength : 0),
    originality: round(originalityOf(cand.platforms?.facebook || cand.text || '', env, ctx)),
    clarity: round(clarityOf(cand.platforms?.facebook || '')),
    platform: round(platformFit(cand.platforms || {})),
  };
  let bonus = 0;
  if (typeof ctx.learned?.angleBonus === 'function') {
    const limit = cfg.scoring.learnedBonusCap ?? 0.1, b = Number(ctx.learned.angleBonus(m.key, env.claims, cand.angle)) || 0;
    bonus = Math.max(-limit, Math.min(limit, b));   // learning can reorder close calls, never override the evidence
  }
  const w = cfg.scoring.weights;
  const total = Object.keys(w).reduce((t, k) => t + w[k] * (parts[k] ?? 0), 0) + bonus;
  return { valid: !violations.length, violations, total, parts, bonus };
}

// Gates and score for one candidate on this post.
export function scoreCaption(candidate, post, market, ctx = {}) {
  return scoreWith(candidate, buildEnv(post, market, ctx), ctx);
}

// ---- selection ----

const describe = (prior) => (prior >= 0.75 ? 'strongly' : prior >= 0.55 ? 'moderately' : 'a little');

function reasonFor(pick, runner, env, exploration, ranked) {
  if (!pick) {
    const top = ranked[0];
    return `No caption passed the gates for this ${env.topic} post${top ? `; the closest, ${top.c.id}, failed because ${top.s.violations[0]}` : ''}.`;
  }
  const angle = env.angleById.get(pick.c.angle), ev = angle && env.evals.get(angle.id), label = angle?.label || pick.c.angle;
  let why = 'it scored highest';
  if (ev?.baseline) why = `it is the approved ${env.topic} wording`;
  else if (angle) {
    const prior = priorOf(angle, env.m);
    why = `${supportText(angle, env)}, and the ${env.m.brand} audience is assumed to care ${describe(prior)} about ${angle.about || label.toLowerCase()} (prior ${prior.toFixed(2)})`;
  }
  const by = pick.c.source === 'llm' ? ', written by the language model,' : '';
  const vs = runner ? `${runner.c.id} came second at ${runner.s.total.toFixed(2)}` : 'no other caption passed the gates';
  const ex = exploration?.explored ? `, picked by seeded exploration among ${exploration.pool.length} captions within ${env.cfg.scoring.exploreWindow} of the top` : '';
  return `Chose ${pick.c.id} (${label})${by} at ${pick.s.total.toFixed(2)} because ${why}; ${vs}${ex}.`;
}

const summary = ({ c, s }) => ({ id: c.id, angle: c.angle, template: c.template, source: c.source, valid: s.valid, violations: s.violations,
  total: s.total, parts: s.parts, platforms: c.platforms });

// Picks the caption: the best valid candidate (ties by id), or with ctx.explore = { rng, epsilon } and probability epsilon,
// any valid candidate within exploreWindow of the best. Returns the choice, its score, the next five and one sentence why.
export async function selectCaption(post, market, ctx = {}) {
  const env = buildEnv(post, market, ctx);
  const { candidates, skipped } = buildTemplates(env);
  const llm = await llmCandidates(env, ctx);
  const ranked = [...candidates, ...llm.candidates].map((c) => ({ c, s: scoreWith(c, env, ctx) }))
    .sort((a, b) => b.s.total - a.s.total || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
  const valid = ranked.filter((x) => x.s.valid);
  let pick = valid[0] || null;
  const exploration = { explored: false, epsilon: ctx.explore?.epsilon ?? 0 };
  if (pick && typeof ctx.explore?.rng === 'function' && ctx.explore.rng() < exploration.epsilon) {
    const best = pick.s.total, pool = valid.filter((x) => best - x.s.total <= env.cfg.scoring.exploreWindow + 1e-9);
    pick = pool[Math.min(pool.length - 1, Math.floor(ctx.explore.rng() * pool.length))];
    Object.assign(exploration, { explored: true, pool: pool.map((x) => x.c.id) });
  }
  const runner = valid.find((x) => x !== pick) || null;
  return {
    chosen: pick?.c || null, score: pick?.s || null,
    alternatives: ranked.filter((x) => x !== pick).slice(0, 5).map(summary),
    reasoning: reasonFor(pick, runner, env, exploration, ranked),
    exploration, skipped, llmErrors: llm.errors,
  };
}

// The shape the studio and posting pack read today: Facebook text of the chosen (a) and of the runner-up (b).
export function toLegacyCaption(selection) {
  if (!selection?.chosen) throw new Error(selection?.reasoning || 'No caption was chosen.');
  const runner = (selection.alternatives || []).find((a) => a.valid);
  return { a: selection.chosen.platforms.facebook, b: runner?.platforms?.facebook || '', chosen: 'a' };
}

// post.caption for an autopilot post (docs/AUTOMATION_ARCHITECTURE.md §7): the legacy fields plus the selection record.
export function captionRecord(selection) {
  const { chosen, score } = selection;
  return {
    ...toLegacyCaption(selection), locked: false, platforms: { ...chosen.platforms },
    selection: {
      candidateId: chosen.id, angle: chosen.angle, template: chosen.template, source: chosen.source, score: score.total,
      parts: score.parts, bonus: score.bonus, reasoning: selection.reasoning, exploration: selection.exploration,
      alternatives: selection.alternatives.map(({ platforms, ...rest }) => rest),
    },
  };
}
