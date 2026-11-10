# Content rotation strategy

Status: implemented 10 Nov 2026 in `lib/taxonomy.js`, `lib/autoplan.js`, `lib/pick.js` (blocked-category cap) and
`lib/autopilot/autobuild.js` (build-time enforcement). Tests: `test/taxonomy.test.js`, `test/autoplan.test.js`
(including an eight-week simulation and a 25-run property check), `test/auto-topics.test.js`, `test/autobuild.test.js`.

## 1. The rule

**A Page never shows the same vehicle category twice within any seven days.** It is a hard rule: the planner cannot plan
it, the picker cannot pick it, the quality gate fails it, and when nothing else is possible the slot becomes an
information post or is skipped — the calendar is never filled by breaking it.

"Within seven days" is a rolling window: two posts on the same Page whose dates are less than 7 days apart (six days either
side) may not share a category. Monday and the following Monday are allowed. This covers both "the same week" and
calendar-week boundaries.

## 2. Taxonomy: facets, not names

A collection's name says nothing reliable about the cars it returns: the "Toyota" theme can be mostly hybrids, and
"8-seaters" and "Family 7-seaters" are the same cars. So rotation looks at the **cars**.

Every car is classified on three facets (`classifyVehicle`, `config/taxonomy.json`):

| Facet | Values | How |
|---|---|---|
| body | kei, van-camper, people-carrier, suv-4wd, sports, small-hatch, sedan, wagon, pickup, other | 1. engine ≤ 660 cc → **kei** (a Jimny JB64 is kei; a Jimny Sierra is a 4x4). 2. The model library (≈ 230 names, first whole-word match wins, specific names first: "LAND CRUISER PRADO" before "PRADO", Lexus codes only for Lexus). A saloon or hatchback named WAGON/ESTATE becomes a wagon; anything named VAN a van; an everyday saloon, hatchback or wagon in a sporty trim or with a folding roof (NISMO, Type R, STI, GR, C+C, cabriolet — `sportTrims`) becomes a sports car (live run: the UK "sports" category returned a March NISMO and a Micra C+C). 3. The listing's body text (Van, Coupe, SUV…). 4. 7+ seats → people-carrier. 5. ≤ 1600 cc → small-hatch. 6. otherwise other. |
| powertrain | hybrid, ev, diesel, petrol | The site's own fuel field (as its hybrid category uses), plus names that are always full hybrids (e-POWER, Prius, Aqua). Suzuki mild hybrids listed as petrol stay petrol. |
| gearbox | manual, auto | The transmission text (Manual, 5MT, F5…). |

A post **claims** every facet value held by at least half its cars (`postClaims`): 2 of 4, 2 of 3, 1 of 1. `petrol`,
`auto` and `other` are defaults and never claim. Info cards (How it works, market facts) claim nothing.

Examples:
- A Toyota theme post with Prius, Aqua hybrid, RAV4, Camry → claims `hybrid` (2 of 4), so it cannot share a week with a
  hybrid post — the disguised repetition the rule exists for.
- Alphard hybrid, Noah hybrid, Voxy, Harrier → claims `people-carrier` and `hybrid`.
- A manual Skyline GT-R stock spotlight → claims `sports` and `manual`.
- Toyota Prius, Honda Fit, Mazda CX-5, Nissan Serena → claims nothing (four different bodies): it repeats no category.

### Collections declare expected claims

Before a post is built its cars are unknown, so each site category and theme declares the claims it is expected to make
(`collections` in `config/taxonomy.json`): `family-7-seaters`, `people-carriers`, `eight-seaters`, `alphard` →
people-carrier; `hybrid` → hybrid; `prius`, `aqua` → small-hatch + hybrid; `diesel-4x4` → suv-4wd + diesel;
`manual-sports` → sports + manual; brand themes (Toyota, Honda…), grade themes, nearly-new and JDM classics → none
(they can be anything). The planner plans with expected claims; the build enforces the real ones (§5).

## 3. Weekly plan: constraint optimisation (`planWeek`)

**Slots:** the existing pattern stays: Mon and Fri live lots, Wed a stock car; a Page's first post is How it works; every
third week Friday is a market fact (counted from 5 Jan 2026, as before). Days already holding a post are left alone.

**Options per slot:** every collection the Page uses (its site categories and enabled themes) for live-lots; for Wednesday,
the stock car, then single-lot spotlights (as a fallback, with a penalty); for every vehicle slot, a market fact as the last
resort (heavy penalty).

**Hard rules** (an option breaking one is never chosen):
1. No shared claim with any post or planned slot on the Page within 6 days either side (history, other weeks' plans, and the
   week's own other slots).
2. No collection repeated on the Page within 7 days.
3. A collection with fewer than `minLots` (12) live lots is not planned (when its count is known).

**Score** of an option (each part 0–1, weights in `config/strategy.json`):

| Part | Weight | Meaning |
|---|---|---|
| relevance | 3 | Prior fit for the Page's audience. Site categories ranked by their order on the site's own Popular list (1.0, then −0.08 each, floor 0.6); themes 0.55; per-Page overrides (e.g. US JDM classics 0.95, Ireland 8-seaters 0.8). **Hypotheses**, to be replaced by measured effects. |
| freshness | 2 | Days since this collection was last on the Page, capped at 42. The weekly stock car is a format and is not marked down. |
| claimFreshness | 1.5 | Days since the category it claims was last on the Page, capped at 21. |
| availability | 1.5 | log₁₀(live lots + 1) / 3; 0.5 when unknown. |
| business | 1 | Business weight (stock spotlight +0.5: Carbarn's own cars). |
| learned | bounded | `learning.planBonus` (§6). |

Penalties: collection used within 21 days −4 (the old 21-day rotation, now a strong preference), fallback topic −2,
information fallback −8, two brand/model themes of the same make in a Page's week −1.5, the same collection on two Pages on
the same day −3, each claim shared with another Page on the same day −1.

**Search.** For each Page, every combination of its slots' feasible options is enumerated (≤ ~40³) and the best total
taken, with pairwise hard rules checked inside the Page. Pages are coupled only by the same-day penalties, so the Pages with
the fewest options choose first and then each Page re-optimises against the others until nothing changes (≤ 5 rounds).
Ties break on option keys, so a plan is deterministic. A plan of all five Pages takes well under a second.

**Explanations.** Every slot records its score, its parts, its penalties and its three best runners-up with the reason each
lost ("would share "hybrid" with the 2026-11-25 slot", "only 3 live lots", "scored 5.0 against 6.4"). Slots that fell back
to an information post are listed in `infeasible` with the reason.

## 4. Cars inside a post

Unchanged rules: lots auctioning in the 4 days after the post date; R/RA grades, USS and photos under 600 px excluded; lots
used in any post in the last 30 days (all Pages) excluded; variety penalties for repeated makes (−4) and model families (−6).

Autonomous additions (`ctx.strict`): suspect 1,000 km odometers, US cars of 25 model years or newer, and Cyprus cars four
model years or older are excluded, because no person will check them. A **blocked category** (one claimed by another post on
the Page within the window) may appear on at most one car of a 4-car post, and on none of a single-car post, so the post can
never claim it. Cars whose photos fail the photo pipeline are replaced by the next ranked car.

## 5. Enforcement at build time

At build time the slot builder recomputes the blocked claims from what actually exists (built posts' real claims, other
slots' expected claims), skips options whose expected claims are blocked, and after building checks the post's real claims.
A post that ends up claiming a blocked category is set aside and the next option is tried. The autonomous quality gate
re-checks it once more (`category-window`).

## 6. Learning stays inside the fence

`learning.planBonus(market, {collection, claims, topic})` adds a bounded amount (|bonus| ≤ `maxPlanInfluence`, 1.0 score
unit by default, against typical scores of 4–8) to an option's score. It can tip a choice between allowed options; it can
never make a blocked option allowed (tested: a bonus of 1000 for a blocked category changes nothing).

## 7. Simulation results (test suite)

- Eight consecutive weeks for all five Pages, each week's plan fed back as history: no category shared within seven days,
  and fewer than 5% of collections reused within 21 days.
- 25 random histories and inventories: no hard rule broken, no collection planned below `minLots`.
- Scarce inventory (Ireland with two usable collections and no stock): only those two are planned, a Wednesday becomes a
  market fact, and the plan says why.

## 8. Tuning

Change weights and penalties in `config/strategy.json`, facet rules and expected claims in `config/taxonomy.json`. When a
new theme is added to `config/collections.json`, give it an entry in `taxonomy.json` → `collections` if its cars belong to
one category; otherwise it claims nothing until built. Run `npm test` after any change: the simulation tests guard the
rules.
