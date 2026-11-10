# Caption intelligence

Status: built 10 Nov 2026 for autonomous Barnstorm ([AUTOMATION_ARCHITECTURE.md](AUTOMATION_ARCHITECTURE.md) §7–8,
[BRAINSTORMING.md](BRAINSTORMING.md) §2–3).

| What | Where |
|---|---|
| Engine | `lib/text/caption-engine.js` |
| Angles, priors, templates, gates, weights | `config/angles.json` |
| Tests | `test/caption-engine.test.js` |
| Approved A/B wording (manual studio, unchanged) | `lib/text/captions.js` and the `registerCaption` calls in `lib/topics/*.js` |

The manual studio still uses `captionsFor` and Caption A/B. The engine is for the autopilot: it writes several captions,
rejects any that break a rule, scores the rest and picks one, recording why.

## 1. The flow

```
post + market
  → facts      cars (deduplicated), facets, claims, counts, collection, required link, allowed numbers
  → angles     each angle's evidence rule is checked against the cars (applies? which cars? how strongly?)
  → candidates every template of every applicable angle, plus optional LLM texts (ctx.llm)
  → variants   Facebook and Instagram text for each candidate
  → gates      any violation makes the candidate invalid
  → score      audience, evidence, originality, clarity, platform (+ learned bonus)
  → select     best valid candidate (ties by id), or seeded exploration among the near-best
  → record     chosen, score, top 5 alternatives, one-sentence reasoning, skipped angles
```

## 2. API

```js
import { selectCaption, captionCandidates, templateCandidates, scoreCaption, toLegacyCaption, captionRecord,
  platformVariants, deriveFacets, claimsOf, anglesConfig, reloadAngles } from './lib/text/caption-engine.js';

await captionCandidates(post, market, ctx)   // -> Candidate[]  (async because ctx.llm is)
templateCandidates(post, market, ctx)        // -> Candidate[]  (templates only, synchronous)
scoreCaption(candidate, post, market, ctx)   // -> { valid, violations, total, parts, bonus }
await selectCaption(post, market, ctx)       // -> { chosen, score, alternatives, reasoning, exploration, skipped, llmErrors }
toLegacyCaption(selection)                   // -> { a, b, chosen: 'a' }   Facebook text of the chosen and the runner-up
captionRecord(selection)                     // -> post.caption for an autopilot post (§7 of the architecture)
platformVariants(text, market)               // -> { facebook, instagram }
```

`market` is a market object (`market('ie')` from `lib/markets.js`) or its key.

```
Candidate = { id: '<angle>:<template>' | 'llm:<angle>:<n>', angle, template, source: 'template'|'llm',
              text /* as written */, platforms: { facebook, instagram } }
ctx = {
  recentCaptions: [{ market, date: 'YYYY-MM-DD', text, postId? }],   // originality; entries with this post's id are ignored
  date: 'YYYY-MM-DD',                         // reference date; default post.plannedFor, then today
  learned: { angleBonus(marketKey, claims, angleId) -> number },   // clipped to ±scoring.learnedBonusCap (0.1)
  explore: { rng /* rng(seed) from lib/rng.js */, epsilon },
  llm: async ({ post, market, angle, facts }) => [text, ...],
  config: { ...angles.json }                  // tests only
}
```

`selectCaption` returns `chosen: null` when nothing passes the gates; `reasoning` then names the closest candidate and
its first violation. `toLegacyCaption` throws in that case (the autobuild moves to its next option first).

## 3. Audience hypotheses per market

Priors are numbers from 0 to 1 in `config/angles.json` (`priors` per angle). **They are hypotheses written down before
any engagement data exists, not measured preferences.** Measured effects replace or adjust them as publisher metrics
arrive (§9).

| Angle | IE | UK | US | MT | CY |
|---|---|---|---|---|---|
| family-space | 0.80 | 0.60 | 0.30 | 0.60 | 0.55 |
| efficiency | 0.70 | 0.55 | 0.25 | 0.70 | 0.85 |
| adventure-4x4 | 0.50 | 0.60 | 0.70 | 0.35 | 0.50 |
| enthusiast | 0.50 | 0.75 | 0.90 | 0.40 | 0.35 |
| city-compact | 0.50 | 0.60 | 0.45 | 0.80 | 0.60 |
| condition | 0.60 | 0.60 | 0.60 | 0.60 | 0.65 |
| equipment | 0.55 | 0.55 | 0.40 | 0.55 | 0.55 |
| travel-camper | 0.45 | 0.70 | 0.60 | 0.45 | 0.35 |
| auction-day (approved A) | 0.60 | 0.60 | 0.55 | 0.55 | 0.55 |
| live-now (approved B) | 0.50 | 0.50 | 0.50 | 0.50 | 0.50 |
| spotlight, in-stock, how-it-works, market-fact | 0.60 | 0.60 | 0.60 | 0.60 | 0.60 |

The reasoning behind them:

- **Ireland:** families buying 7- and 8-seaters (the site's first category), and emissions-based VRT making hybrids and
  small engines attractive. Enthusiasts exist but are not the core buyer.
- **UK:** a long-standing JDM import scene (sports cars, manuals), campervan conversions (Hiace, Bongo, Elgrand) and kei
  cars as a novelty.
- **US:** only cars at least 25 years old can be listed, so the audience is collectors of JDM classics, plus 4x4s, kei
  trucks and vans. Family and economy cars are a weak fit. Every US caption must carry the 25-year line (§6).
- **Malta:** narrow streets and short distances favour small city cars and hybrids; little call for big 4x4s.
- **Cyprus:** the five-year limit means nearly new cars, so grades matter; hybrids and economy are assumed to lead.

The baselines sit in the middle so an audience angle with real evidence usually beats them, while a post with no
audience angle still gets the approved wording.

## 4. Angles and evidence rules

| Angle | Topics | Evidence (a car supports the angle if any rule matches; the angle applies if one rule holds for ≥ its `min` share) | Claims | Collections |
|---|---|---|---|---|
| auction-day | live-lots | always (strength 0.5): approved Caption A, reproduced exactly | – | – |
| live-now | live-lots | always: approved Caption B | – | – |
| spotlight | lot-spotlight | always: approved A and B | – | – |
| in-stock | stock-spotlight | always: approved A and B | – | – |
| how-it-works | how-it-works | always: approved A and B | – | – |
| market-fact | market-fact | always: approved A and B | – | – |
| family-space | live-lots, lot-spotlight, stock-spotlight | `seats ≥ 7` or facet `people-carrier`, ≥ 0.5; boost: sliding doors | people-carrier | family-7-seaters, people-carriers, eight-seaters, alphard |
| efficiency | same | facet `hybrid`, `ev` or `kei`, or `engineCc ≤ 1300`, ≥ 0.5 | hybrid, ev, kei | hybrid, prius, aqua, hybrid-4wd, kei-cars, small-petrol, city-hatchbacks |
| adventure-4x4 | same | `drive` matches 4WD/AWD/4x4/E-Four, ≥ 0.5; boost: facet `suv-4wd` | suv-4wd | 4wd, suv, diesel-4x4, hybrid-4wd, land-cruiser, jimny |
| enthusiast | same | facet `manual`, or `age ≥ 25` years, or facet `sports`, ≥ 0.5 | sports, manual | sports, manual, manual-sports, jdm-classics, convertibles |
| city-compact | same | facet `kei` or `small-hatch`, or `engineCc ≤ 1300` and `seats ≤ 5`, ≥ 0.5 | kei, small-hatch | kei-cars, city-hatchbacks, small-petrol, hatchbacks, nbox |
| condition | same | `grade` in S, 6, 5, ≥ 0.5; boost: interior and exterior grade A | – | – |
| equipment | same | at least 2 named features (hooks.json feature rules, plain specs excluded), ≥ 0.5 | – | – |
| travel-camper | same | listing text mentions camper/camping/bed kit/pop-up roof, or facet `van-camper`, ≥ 0.5 | van-camper | vans-campers, hiace |

Efficiency never quotes fuel economy: its words come from the facts ("hybrid", "660cc", "1.2-litre engine"). Enthusiast
headlines on single-car posts come from the model hook library (`config/hooks.json` → `models`, e.g. "The original
Godzilla"); on multi-car posts, from the rule most cars matched ("Old-school JDM" for classics, otherwise "Built for the
drive"). The US's classic collectors are served by the enthusiast angle's `age ≥ 25` rule, always with the 25-year line.

### Rule grammar (`evidence`)

```jsonc
{
  "always": true, "strength": 0.5,             // baseline: applies to every post of its topics
  "any": [                                     // car-level rules; a car's first matching rule describes it
    { "facet": "people-carrier", "min": 0.5 },                 // any of body/powertrain/gearbox equals the value
    { "fact": "seats", "gte": 7, "min": 0.5 },                 // gte, lte, eq, in: [...], match: "regex"
    { "fact": "age", "gte": 25 },                              // age = reference year − model year
    { "featureAny": ["sliding door", "power slide door"] },    // substring of selling points, equipment, variant, features, feature line
    { "namedFeatures": 2 },                                    // at least N named features
    { "all": [ { "fact": "engineCc", "lte": 1300 }, { "fact": "seats", "lte": 5 } ] }   // every sub-rule
  ],
  "boost": [ { "featureAny": ["sliding door"] } ]   // adds boostWeight (0.15) × share to the strength, capped at 1
}
```

Each `any` rule may also carry `min` (default 0.5), `kind` (`["a hybrid", "hybrids"]`, used in the predicate),
`detail` (how one car is named, e.g. `"{name} with {seats} seats"`, or a list tried in order), `headline` and `tag`.
The rule that most supporting cars matched first (the *dominant* rule) supplies the headline and hashtag.

When no rule reaches its share the angle is skipped and `selection.skipped` says why (`"1 of 4 cars fit (needs 2)"`).

### Facets and claims

Cards built by the autopilot carry `card.facets = { body, powertrain, gearbox }` and posts `post.claims`, both from
`lib/taxonomy.js` (see [CONTENT_ROTATION_STRATEGY.md](CONTENT_ROTATION_STRATEGY.md)). Older cards without facets are
classified on the fly with the same `classifyVehicle`, so captions and rotation always agree on what a car is.
`deriveFacets(facts)` remains only as the fallback for a card with no make. `claimsOf(post)` returns `post.claims` when
present, otherwise the facet values held by at least half the cars ('other', 'petrol' and 'auto' never claim).

## 5. Templates and slots

Templates live under each angle's `templates[topic]`:

- `{ "id": "approved-a", "approved": "a" }` takes the approved caption from `captionsFor` (so A/B stay in one place);
- `{ "id": "story", "layout": "live-story" }` uses a shared layout from `layouts`;
- `{ "id": "story", "lines": [...] }` writes its own lines.

Each line is a paragraph. A line starting with `?` is dropped when one of its slots is empty (used for `{lead}`, which
the UK does not have); any other empty slot drops the whole template (recorded in `skipped`). Fixed wording contains no
digits: every number comes from a slot.

| Slots | Meaning |
|---|---|
| `link site brand country ports lead deposit favourites litre` | market settings; `lead` is the market's lead fact; `deposit` the approved deposit line; `favourites`/`litre` spelled for the market |
| `noun catEmoji day date dayCount total count Count countWord yearSpan` | live lots: collection noun, first auction day, its lot count, all live lots, number of cars, model-year range |
| `hook name fullName year km grade price` | the first (or only) car |
| `headline emoji tags` | the angle's (or dominant rule's) headline and emoji; hashtags: market tags, angle tag, collection tag, car tag |
| `picks pred kinds support` | "All four of our picks" + the angle's predicate ("seat seven or more", "are hybrids"); `kinds` from the rules' `kind` |
| `angleList` | every car named with its angle detail ("a Toyota Noah with 8 seats"); the approved wording when every car would get the same detail |
| `carDetail carFacts` | single-car posts: "2019 Toyota Alphard with 7 seats"; "Rear screen, 41,000 km, auction grade 4.5." |
| `minSeatsWord gradeList featList drives` | evidence summaries used by predicates |

Rule `detail` strings may use one car's slots: `name fullName year seats cc litres litre drive gearbox km grade features
feature`.

## 6. Hard gates (`valid: false` with readable `violations`)

Checked on both the Facebook and the Instagram text:

| Gate | Example violation |
|---|---|
| Every number (digits, and the words two to twelve) comes from the facts | `The number 99 is not in the facts.` |
| Only this post's links | `The link carbarn.uk/cheap-cars is not one of this post's links.` |
| The required link is present (collection link, lot or stock URL, or the site) | `Facebook: the link carbarn.uk/live-auction/kei-cars is missing.` |
| No banned phrase or wrong term (`checkCopy` errors) | `Banned phrase "best": Kit: no superlatives.` |
| Spelling for the market (`checkCopy` spelling pairs, US vs UK) | `Spelling: "favourites" should be "favorites" for the US.` |
| Lead line for markets in `gates.leadFactRequired` (the US: the 25-year line) | `Carbarn United States captions must carry its lead line: "…"` |
| No placeholders (`undefined`, `null`, `NaN`, `TBD`, `{slot}`) | `Instagram: placeholder text "undefined".` |
| ≤ 2,200 characters | `Facebook: 2,341 characters (limit 2,200).` |
| Hashtags ≤ 3 on Facebook, ≤ 5 on Instagram, market tags first | `Facebook: 4 hashtags (limit 3).` / `hashtags must start with #CarbarnIreland #JapaneseImports` |
| Instagram's first line ≤ 125 characters and works alone: two words or more, not a link or hashtag, not ending mid-sentence | `Instagram: the first line ends mid-sentence.` |

**Allowed numbers** are collected from: lot counts (total and per day), day of month and year of every auction date,
0 to the number of cards (so "Four we'd look at first" and "Three of our four picks" pass), each car's year, km, grades,
seats, engine size (cc and litres), price, and the numbers inside its title, make, model, variant, drive, transmission,
names, named features, card slots and hook options; the market's lead fact, ports, fact title and body, brand and
hashtags; the collection's noun, label, tag and hook; every hashtag the angles offer; and the slot text of information
cards (how-it-works steps). "4x4" and "4WD" are names, not quantities. Links are removed before counting (they are gated
on their own).

The US lead gate means the approved Caption B (and the approved B of spotlights and stock) is never valid for the US; that
is deliberate, since an autonomous US post must always say the car is at least 25 years old. Remove `"us"` from
`gates.leadFactRequired` to change it.

## 7. Platform variants

The template writes one text. `platformVariants` makes:

- **Facebook:** the text as written, hashtags reordered market-first and trimmed to 3 (so Facebook carries the market's
  own three tags).
- **Instagram:** hashtags trimmed to 5, market tags first; and when the first line is over 125 characters, it is split at
  the last sentence end or emoji break that leaves a valid hook. For Ireland's Caption A, the lead fact moves to its own
  paragraph and the first line becomes "1,626 family 7- and 8-seaters go under the hammer in Japan on Thursday 🚐".

`candidate.text` keeps the text exactly as written (Caption A, character for character, for `auction-day`).

## 8. Scoring

```
total = 0.30·audience + 0.25·evidence + 0.20·originality + 0.15·clarity + 0.10·platform + learned bonus
```

Weights are `scoring.weights` in the config. Each part is 0 to 1:

- **audience:** the angle's prior for the market; multiplied by `claimMismatch` (0.7) unless the angle declares no
  claims, or the post claims one of the angle's claims, or the post's collection is one of the angle's `collections`
  (the planner chose that audience).
- **evidence:** share of cars supporting the angle plus boosts, capped at 1; baselines use their fixed `strength` (0.5).
- **originality:** 1 − the highest word-3-gram Jaccard similarity to a recent caption. Numbers, links and hashtags are
  ignored, since they change daily. Same Page within `samePageDays` (30) counts fully; other Pages within
  `otherPageDays` (7) count at `otherPageWeight` (0.7); older captions do not count.
- **clarity:** mean of length band (100 to 700 characters without hashtags = 1; 60 to 1,000 = 0.7; else 0.4), sentence
  length (average ≤ 18 words and longest ≤ 30 = 1; ≤ 24 and ≤ 40 = 0.7; else 0.4) and a call to action (👉, swipe,
  "see them", "pick one", browse, "want it").
- **platform:** mean of: Facebook first line ≤ 125; Instagram first line ≤ 90 (1), ≤ 125 (0.8); no link in the Instagram
  first line; an emoji in it; hashtags only in the last paragraph.
- **learned bonus:** `ctx.learned.angleBonus(marketKey, claims, angleId)`, clipped to ±0.1 (`learnedBonusCap`).

Invalid candidates are scored too, so alternatives show what they would have scored.

## 9. Selection, exploration, learning

- **Selection:** candidates are ranked by total, ties by id; the first valid one wins. Deterministic for the same post,
  config and context.
- **Exploration:** with `ctx.explore = { rng, epsilon }`, one draw `rng() < epsilon` decides to explore; a second draw
  picks uniformly among valid candidates within `exploreWindow` (0.05) of the best. `selection.exploration` records
  `{ explored, epsilon, pool }`. Seed `rng` from the slot (for example ``rng(`${slotId}:caption`)``) so a run can be
  replayed.
- **Reasoning:** one sentence, e.g. "Chose family-space:story (Family space) at 0.94 because 4 of 4 cars seat seven or
  more, and the Carbarn Ireland audience is assumed to care strongly about family space (prior 0.80);
  family-space:swipe came second at 0.93."
- **Alternatives:** the next five by total, valid or not, each with its violations, parts and platform texts.
- **Learning plugs in three ways:** `recentCaptions` (from history and planned posts) for originality; `learned.angleBonus`
  from the learning model's shrunk effect of (Page × claims × angle), bounded so it reorders close calls but cannot beat
  real evidence; and `explore` once there is data worth exploring. Learning may also rewrite priors in the config through
  the usual snapshot process. It never touches gates.

## 10. LLM candidates

`ctx.llm({ post, market, angle: { id, label, headline }, facts })` is called once per angle, for the `llm.maxAngles` (3)
applicable angles with the highest prior × evidence, one call at a time (so the order never depends on response times).
`facts` holds only what the model may use: brand, site, link, lead fact, ports, spelling, collection noun, counts, the
cars (name, year, km, grade, seats, engine, fuel, drive, gearbox, named equipment, hook, auction day, price, URL), the
evidence sentence, the hashtags, `allowedNumbers` and the banned phrases. Each returned string becomes a candidate
`llm:<angle>:<n>` with `source: 'llm'`, gets the same platform variants and faces the same gates and scoring. A thrown
error is recorded in `selection.llmErrors` and the templates carry on. Tests stub `llm`; nothing here calls an API.

The gates check numbers, links, words and layout, not meaning: an LLM text saying "all four seat seven" over a post where
only three do would pass if every number is allowed. Keep LLM candidates optional and watch their share of choices.

## 11. Adding an angle

1. Add an object to `angles` in `config/angles.json` with `id`, `label`, `about` (used in the reasoning), `topics`,
   `claims` and `collections` (for the audience match), `headline`, `emoji`, optional `tag` (string or
   `{ "default": "...", "us": "..." }`), a `predicate` (`{ "one": "...", "many": "..." }`), `evidence`, `priors` for all
   five markets (write down why in §3), and `templates` per topic (reuse a layout or write `lines`). Optional:
   `markets` (only these Pages), `listWithYear`, `headlineFrom: "model-library"`.
2. Use only slots for facts; no digits in fixed wording; avoid every phrase in `config/rules.json` and words that differ
   between US and UK spelling (or add a slot for them).
3. Run `node --test test/caption-engine.test.js`. The "template copy passes every gate in every market" test renders
   every template for every market against several fixtures; add a fixture there if the new angle needs cars none of
   them have.
4. Add a test that a post built for the angle picks it in the market where it should win.

## 12. Integration (for the autobuild)

```js
const sel = await selectCaption(post, market, {
  recentCaptions,                                  // from history: [{ market, date, text, postId }]
  learned,                                         // optional, from lib/learning
  explore: { rng: rng(`${slotId}:caption`), epsilon: cfg.captionEpsilon },
});
if (!sel.chosen) return nextOption(sel.reasoning);   // nothing safe: try the next option
post.caption = captionRecord(sel);                  // { a, b, chosen: 'a', locked: false, platforms, selection }
```

The studio, QA (`lib/qa.js` reads `caption.a`/`b`) and the posting pack keep working because `a` is the Facebook text of
the chosen caption and `b` the runner-up's. The handoff manifest should take `post.caption.platforms.instagram` for
Instagram rather than `a`.
