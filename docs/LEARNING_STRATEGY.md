# Learning strategy

Status: 10 Nov 2026. Code: `lib/learning/observations.js`, `lib/learning/model.js`, `scripts/learning.js`,
`config/learning.json`; tests: `test/learning-model.test.js`. Context: [AUTOMATION_ARCHITECTURE.md](AUTOMATION_ARCHITECTURE.md)
§5 (Ingest), [BRAINSTORMING.md](BRAINSTORMING.md) §10.

Barnstorm learns which collections, claims, caption angles, cover hooks and topics work on each Page, and nudges its own
choices towards them. The learning is **measurable** (every number comes from recorded data and is shown with its sample
size), **explainable** (one plain sentence per learned effect), **reversible** (snapshots, rollback, reset, an off switch)
and **bounded** (hard caps at every step).

## 1. The hard rule

Learning only adds a small bonus or penalty to soft preference scores: the planner's option score and the caption engine's
candidate score. Those scores only rank options that have **already passed** every hard constraint. Learning never touches:

- rules and gates: claim and collection rotation windows, `minLots`, the autoQA gates, caption hard gates (facts, banned
  words, spelling, length, link, hashtags);
- privacy: plate and VIN redaction and verification;
- image rights: the watermark rule and the photo pipeline;
- brand policy and market restrictions: excluded auction houses, Cyprus age limits, US 25-year rule, Page settings.

How the code keeps it that way: the learning modules read only `config/learning.json` and write only under
`<data>/learning/`; they export numbers, never decisions; no learning function receives or returns a rule, gate or config
object it could change. A learned bonus can make a valid option more or less likely to be picked; it cannot make an invalid
option valid. The manual learner (`lib/learn.js`) is separate: it turns Jim's edits into **suggestions** that change
config only when he accepts one.

## 2. Signals

| Signal | Source | Available | Used for |
|---|---|---|---|
| Build outcomes | `<data>/autopilot/outcomes.jsonl` `{ ts, market, slotId, collection, topic, outcome:'ready'\|'skipped', reasons }` | now, as soon as the autopilot runs | reliability per (Page, collection) |
| Publisher metrics | `<data>/handoff/metrics.jsonl` (appended by the handoff inbox; schema `docs/schemas/handoff-metrics.v1.json`) | when the publisher reports | engagement effects |
| Publisher acks | `<data>/handoff/acks.jsonl` (`status:'published'`, `published_at`) | with the metrics | the real publish time per platform, for the age rule |
| Post features | `store.listPosts()`: `market`, `topic`, `params.category`, `plannedFor`, `claims`, `caption.selection.angle`, `cards[].facts.make`, each card's hook source | always | what an engagement is credited to |
| Jim's edits and rejections | `<data>/log.jsonl` via `lib/learn.js` | always | suggestions only (hooks, never-phrases, category order) |

As of 10 Nov 2026 there is no engagement data at all: no analytics and no connected Pages. Only build outcomes will flow
at first.

## 3. Cold start

With nothing measured, learning does nothing:

- Every effect is 0 and every engagement bonus is exactly 0, with or without an rng (tested).
- Exploration starts only once a Page has at least one measured post. Until then no random number is drawn, so the
  planner's seeded stream, and therefore its plan, is exactly what it would be without learning (tested).
- The only active signal is build reliability, worth at most ±0.2 planner points (about the gap between relevance
  0.60 and 0.67), and only after outcomes exist.
- Preferences meanwhile come from the written priors: `config/strategy.json` (relevance per Page and collection, marked
  there as hypotheses) and the caption engine's audience priors. Learning measures how real posts compare with each
  Page's typical post; it does not replace those priors, it adds bounded evidence next to them.

Initial hypotheses, and the effect that will test each one:

| # | Hypothesis | Measured by |
|---|---|---|
| H1 | The collections `strategy.json` ranks high per Page engage above that Page's typical post (IE `eight-seaters`, US `jdm-classics` and `manual-sports`, CY `aqua` and `prius`, MT `hatchbacks`, UK `jimny`). | `collection` effects |
| H2 | What the cars are (hybrid, people-carrier, kei) matters more than the collection's name. | `claim` effects vs `collection` effects |
| H3 | A cover hook from the model library or selling points beats a generic category hook. | `hookSource` effects (cover card) |
| H4 | A caption angle that fits the cars (family space on people-carriers, efficiency on hybrids) beats a generic one. | `angleClaim` vs `angle` effects |
| H5 | Single-car spotlights and four-car live-lots posts engage differently per Page. | `topic` effects |
| H6 | Collections with few clean (unwatermarked, plate-safe) photos are skipped more often. | reliability |

## 4. The estimator

Run by `fitModel(observations, index, cfg, outcomes)`; the autopilot's hourly ingest calls `refit()`.

1. **Observations** (`buildObservations`). A metrics record counts only if its post is known, its denominator (reach, else
   impressions) is at least `minReach` (100), and it was collected at least `minAgeHours` (48) after the post went out.
   Publish time comes from the record's own `published_at`, then the publisher's `published` ack for that platform, then
   the post's `published.at` or `autopilot.publishAt`, and failing all of those the end of `plannedFor` in UTC (which can
   only make a post look younger, so the rule errs towards leaving a snapshot out). Of the valid snapshots per post and
   platform, the latest `collected_at` wins (counts are lifetime totals, so later is more complete).
2. **Score.** `rate = (likes·1 + comments·3 + shares·4 + saves·4 + clicks·2) / reach` (weights in `weights`). `null`
   counts are 0; Facebook reports no saves, which is fine because baselines are per platform.
3. **Baseline** per (Page, platform): the median rate, so one viral post does not move it.
4. **Per-post value.** `y = log(rate / baseline)` for each platform, limited to ±`maxPostLogRatio` (0.75, so one post
   counts as at most about 2.1 times, or half, of usual), then averaged over the platforms the post went out on. Log
   ratios make Facebook, Instagram, and small and large Pages comparable. A rate of 0 is floored at 0.01% before the log.
5. **Arms.** Every post adds its `y` once to each value it has, per Page:

   | Dimension | Value(s) of a post |
   |---|---|
   | `collection` | `params.category` |
   | `claim` | each of `claims` |
   | `angle` | `caption.selection.angle` |
   | `angleClaim` | `angle+claim` for each claim |
   | `hookSource` | the cover card's hook source (`hookOptions` entry matching `slots.hook`; `custom` when typed by hand). Only the cover is seen by everyone in the feed. |
   | `topic` | `topic` |
   | `make` | each distinct `cards[].facts.make` (reported, not yet used in a bonus) |

6. **Effect** of an arm with `n` posts and mean `ȳ`: `mean = clip(ȳ · n/(n+k), ±maxEffect)` with `k = priorStrength` (5)
   and `maxEffect` 0.5. `sd = √((k·priorSd² + Σ(y−ȳ)²) / (k+n−1))`, the prior spread (`priorSd` 0.5, worth k posts)
   blended with the arm's own; the uncertainty of the mean is `se = sd/√(n+k)`. An arm with no posts has mean 0, sd
   `priorSd`, se `priorSd/√k`.
7. **Window.** Only posts from the newest `windowDays` (180) count, and outcomes likewise, so an old audience does not
   speak for today's.
8. **Reliability** per (Page, collection): Beta(1,1) over `ready` vs `skipped`, mean `(1+ready)/(2+ready+skipped)`.
   Outcomes other than those two (crashes, outages) say nothing about the collection and are ignored.

Effects are relative to the Page's median post. Engagement is usually close to log-normal, so the typical post sits near
the median; with a skewed mix an arm containing every post (for example `topic: live-lots` on a Page that posts little
else) can show a small non-zero effect. That shifts all of that Page's arms alike and does not change their order.

### Why shrinkage

A Page posts about three times a week, spread over many collections, so most arms have a handful of posts and
engagement varies a lot from post to post. Taking raw means would let two lucky posts reorder the plan. The weight
`n/(n+k)` is the empirical-Bayes (normal-normal) posterior mean when an effect's prior variance is `1/k` of one post's
variance: it treats the prior as k imaginary average posts. Together with the per-post limit:

| Posts in the arm, all far above usual | Largest effect |
|---|---|
| 1 | 0.75 · 1/6 = 0.13 |
| 2 | 0.75 · 2/7 = 0.21 (tested: "barely moves") |
| 10 or more | reaches the 0.5 cap (tested with 20) |

Collection effects therefore build up slowly (a collection comes round every few weeks per Page); claims, angles, hook
sources and topics accumulate faster because many more posts share each value. That is by design: the cost of learning
slowly is small, the cost of chasing noise is a worse plan.

## 5. Bounds

| Bound | Default | Hard limit in code |
|---|---|---|
| One post's log ratio (`maxPostLogRatio`) | ±0.75 | 0.1 to 2 |
| Any effect (`maxEffect`) | ±0.5 | ≤ 1 |
| Plan bonus (`maxPlanInfluence`) | ±1.0 planner points | ≤ 2 |
| Caption bonus (`maxCaptionInfluence`) | ±0.1 caption score | ≤ 0.2 |
| Shrinkage (`priorStrength`) | 5 | ≥ 1, so it cannot be switched off |

`learningConfig()` clamps every number to its limit and ignores values of the wrong type; a damaged `learning.json`
switches learning off. Effects are capped again when read, so lowering `maxEffect` takes effect without a refit. Every
bonus is clipped last, and a property-style test drives random extreme data through 40 fits and 4,000 bonus calls to
check the bounds.

**Plan bonus** (`planBonus` / `planBonusDetail`, planner points):

```
unit       = maxPlanInfluence · (1 − reliabilityWeight) / maxEffect
collection = unit · 0.5 · effect(collection)            ≤ 0.40
claims     = unit · 0.3 · mean(effect(claim) for claims) ≤ 0.24
topic      = unit · 0.2 · effect(topic)                  ≤ 0.16
reliability= maxPlanInfluence · reliabilityWeight · 2·(reliability − 0.5)   within ±0.2
bonus      = clip(sum, ±maxPlanInfluence)
```

Weights are `planWeights` and `reliabilityWeight` (0.2). For scale: `config/strategy.json` scores options as a weighted
sum of 0-to-1 parts with weights totalling 9, and a recent-rotation penalty costs 4. The whole learned bonus is worth at
most a third of the relevance range, and can never outweigh a rotation penalty, a fallback penalty or any hard constraint.

**Caption bonus** (`captionBonus`): `unit = maxCaptionInfluence / maxEffect`; `angle` part `unit · 0.6 · effect(angle)`,
`angleClaim` part `unit · 0.4 · mean(effect(angle+claim))`; clipped to ±0.1 (`captionWeights`).

`enabled: false` makes every bonus 0 at once.

## 6. Exploration

- **Plans: seeded Thompson sampling.** With an rng (`lib/rng.js`, never `Math.random`) each effect is drawn from
  Normal(mean, sd/√(n+k)) and capped; without one, the estimate itself is used. `learner()` draws each arm **once per
  planning run** and reuses the draw, so the planner's search compares every option in one sampled world; the next run
  draws again. Draws are replayable from the planner's seed (`planWeek` seeds per week and Page). A well-measured arm
  barely moves between draws; a little-known one sometimes gets a turn. `explore: false` turns sampling off.
- **No exploration before data**, as in §3.
- **Captions:** experiments belong to the caption engine. It picks among candidates that all passed its hard gates and
  uses its own seeded epsilon to sometimes choose a runner-up angle, so angles get measured. `captionBonus` only adds the
  learned evidence, within ±0.1.
- The planner's rotation rules (never posted first, cooldowns, freshness) already make every collection come round;
  learning only reorders within what rotation allows.

## 7. Measuring change

- **Snapshots.** Every saved fit that learned something new is written to `<data>/learning/snapshots/<timestamp>.json`
  and becomes `<data>/learning/model.json`. A refit that changes nothing adds no snapshot. Each snapshot carries the
  settings it was fitted with and its counts (metrics records, unmatched records, observations, posts, outcomes).
- **History.** `<data>/learning/history.jsonl` logs every saved fit, rollback and reset.
- **Before and after per dimension.** `diffModels(before, after)` lists every effect that moved by 0.01 or more, largest
  first, with its post counts before and after; `node scripts/learning.js fit` and `rollback` print it.
- **Explanations.** `node scripts/learning.js show` prints each Page's usual rate per platform, its ten strongest effects
  as sentences and its least reliable collections, for example
  `Ireland hybrid posts: +0.24 from 12 posts, reach-weighted engagement 3.5% vs 2.5% baseline.` The baseline in the
  sentence is the Page's median rate on the platforms those posts went out on.
- **Did learning help?** Planner explanations already record each option's `learned` part. Once metrics flow, compare
  the per-post value `y` of posts whose slot had a non-zero learned part with those that had none, per dimension and per
  snapshot period. A small seeded holdout (for example one Page-week in five planned with `learned: null`) would give a
  clean comparison; it is not built yet. At about 15 posts a week, only large lifts are detectable within months, which
  is one more reason the bounds are tight.

## 8. Rolling back

| Want | Do |
|---|---|
| Stop all influence now | `config/learning.json` → `"enabled": false` (read on every bonus call; `learner()` reads it at the start of each planning run) |
| Go back to an earlier model | `node scripts/learning.js rollback <snapshot id>` (ids from `show`) |
| Forget everything learned | `node scripts/learning.js reset`: an empty model, every bonus 0; snapshots are kept |
| Resume learning | `node scripts/learning.js fit` |

After a rollback or reset the model is **pinned**: `saveModel` without `force` (the autopilot's hourly `refit()`)
returns `null` and changes nothing, so a rollback is not quietly undone an hour later. A deliberate `fit` unpins it.
Reset is itself reversible with `rollback`.

## 9. Known limits and next steps

- Effects are per Page only. Partial pooling across Pages (a hybrid effect seen in Ireland informing Cyprus) would learn
  faster; it is the natural next step once two Pages have data.
- Arms are measured one dimension at a time, so overlapping dimensions (collection `hybrid` and claim `hybrid`) share
  the same posts. The plan bonus weights them (0.5 and 0.3) rather than adding full effects, which keeps the overlap
  bounded.
- Day of week, posting time and photo style are not dimensions yet.
- `make` effects and per-card hook sources are recorded and reported but not used in any bonus.

## 10. API

```js
// lib/learning/observations.js
readMetrics(file?) / readAcks(file?) / readOutcomes(file?) -> records    // <data>/handoff/*.jsonl, <data>/autopilot/outcomes.jsonl
engagementScore(rec, weights) -> { engagements, denominator, basis: 'reach'|'impressions', rate }
postTime(feature, rec?) -> ms
buildObservations(records, index, cfg) -> observations                  // latest valid snapshot per post and platform
postFeatures(post) -> feature;   postsIndex(posts = listPosts(), acks = readAcks()) -> { [postId]: feature }

// lib/learning/model.js
learningConfig() -> cfg
fitModel(observations, index, cfg = learningConfig(), outcomes = []) -> Model
effect(model, market, dim, value, { cfg }?) -> { mean, sd, n, se }
planBonus(model, market, { collection, claims, topic }, { rng, cfg }?) -> number      // planBonusDetail -> { bonus, parts }
captionBonus(model, market, claims, angle, { rng, cfg }?) -> number                  // captionBonusDetail -> { bonus, parts }
learner(model = loadModel(), cfg = learningConfig()) -> { model, cfg, planBonus(market, option, { rng }), planBonusDetail,
                                                          captionBonus(market, claims, angle, { rng }), explain }
explain(model, market, dim, value) -> string                            // dim may also be 'reliability'
diffModels(before, after, { min = 0.01 }?) -> [{ market, dim, value, before, after, change, nBefore, nAfter }]
saveModel(model, { force }?) -> snapshot id | null (pinned);   loadModel() -> Model;   loadSnapshot(id) -> Model
listSnapshots() -> [{ id, fittedAt, posts, outcomes }];   rollback(id) -> Model;   reset() -> Model
refit({ force, cfg }?) -> { id, model }                                 // the hourly ingest step
```

Integration: autoplan takes `planWeek({ ..., learned: learner() })` (one learner per planning run); the caption engine
calls `learned.captionBonus(market, post.claims, candidate.angle, { rng })`; the autopilot's Ingest step calls `refit()`
after the handoff inbox has appended new metrics and acks.
