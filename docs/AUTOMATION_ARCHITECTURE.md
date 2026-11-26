# Automation architecture

Status: design of 10 Nov 2026 for autonomous Barnstorm. Decisions and the alternatives behind them are in
[BRAINSTORMING.md](BRAINSTORMING.md); requirements in [PRD.md](PRD.md).

## 1. The pipeline

```
Research → Plan → Select → Generate → Optimise → Validate → Package → Hand off → Learn
   │         │       │         │           │          │          │          │         │
 counts   autoplan  pick +   cards +    caption     autoqa    handoff    outbox    learning
 & stock  (weekly)  photo    render     engine      gates     manifest   events    (metrics
 lists              pipeline                                                        inbox)
```

Everything runs inside the existing Node app. A single **autopilot** loop owns time: it decides what is due, runs it as a
durable job, and records the outcome. The studio and every manual tool keep working; nothing waits on them.

## 2. Components

| Module | Owns | Status |
|---|---|---|
| `lib/time.js` | Timezone maths with `Intl` (`zonedToUtc`, `dateIn`, `isoInZone`) | new |
| `lib/taxonomy.js`, `config/taxonomy.json` | Vehicle facets (body, powertrain, gearbox), post claims, collection expected claims | new |
| `lib/autoplan.js`, `config/strategy.json` | Weekly constraint optimiser with explanations | new (replaces `proposeWeek` for autopilot; `proposeWeek` stays for the manual button) |
| `lib/vision/pixels.js` | Decode photos to pixels in Chrome | new |
| `lib/vision/quality.js`, `config/quality.json` | Sharpness, motion blur, blockiness, exposure, composite score | new |
| `lib/vision/plates.js` | Local YOLOv9 plate detector (onnxruntime-node, `models/*.onnx`) | new |
| `lib/vision/inspect.js`, `lib/providers/gemini-json.js` | Gemini structured vision: view, car box, watermark, plates, VIN; redaction verification | new |
| `lib/vision/redact.js`, `config/privacy.json` | Region geometry, baked-in redaction, detect → redact → verify loop | new |
| `lib/vision/photo-pipeline.js` | Rights gate → quality → inspection → privacy → optional enhancement, per photo; best-photo choice | new |
| `lib/text/caption-engine.js`, `config/angles.json` | Angle candidates, hard gates, scoring, automatic selection, platform variants | new |
| `lib/autoqa.js` | Autonomous gates over `runQA` plus evidence checks; auto-approval decision | new |
| `lib/autopilot/state.js` | Durable jobs with idempotency keys, leases, attempts | new |
| `lib/autopilot/autobuild.js` | Build one slot with the recovery ladder and budgets | new |
| `lib/autopilot/cycle.js`, `lib/autopilot/scheduler.js`, `config/autopilot.json` | What is due now; the minute loop; single-instance lock | new |
| `lib/handoff/*`, `config/handoff.json`, `docs/schemas/handoff-manifest.v1.json` | Outbox packages, manifest, schema validation, inbox for acks and metrics, HTTP mirror | new (extends `lib/publish/pack.js`) |
| `lib/learning/*`, `config/learning.json` | Observations, shrunk effects, bounded influence, snapshots | new (the manual `lib/learn.js` stays) |
| `scripts/autopilot.js` | CLI: `daemon`, `run-once`, `status`, `plan`, `build <slotId>` | new |

## 3. Time model

- Every Page has a **posting time and timezone** (`config/autopilot.json` → `markets.<key>.postAt`, `timezone`). Defaults
  (hypotheses to tune): IE 19:00 Europe/Dublin, UK 19:00 Europe/London, MT 19:00 Europe/Malta, CY 19:00 Asia/Nicosia,
  US 12:00 America/New_York.
- A slot's `publish_at` = its `date` at the Page's posting time, in the Page's timezone (`zonedToUtc`).
- Auctions run on Japan dates. `not_after` = 09:00 Asia/Tokyo on the earliest auction date of the post's lots: after that the
  first car may already be sold. A slot whose `publish_at` is less than `minAuctionLeadHours` (default 3) before `not_after`
  is invalid, so the US posts at noon New York (02:00 JST next day), not in the evening.
- **Build window:** a slot is built when `publish_at − buildLeadHours (30) ≤ now < publish_at − minLeadHours (4)`. The sites
  list auctions a few days ahead, so building earlier fails; later leaves no time to recover.
- **Revalidation:** at `publish_at − revalidateLeadHours (3)` each ready package's lots are re-read; a withdrawn or changed lot
  is swapped (a new revision) or the package is retracted.
- The autopilot's own clock is UTC; `dateIn(tz)` gives any calendar date it needs.

## 4. Job model (durable, idempotent)

`data/autopilot/jobs.json` (atomic write, same pattern as `store.writeJson`) holds jobs keyed by idempotency key:

| Kind | Key | Runs |
|---|---|---|
| `plan` | `plan:<weekStart>` | once per week, for the current and next week (re-run after a replan request) |
| `build` | `build:<slotId>` | once per slot inside its build window |
| `revalidate` | `revalidate:<slotId>:<revision>` | once per package revision, near `publish_at` |
| `ingest` | `ingest:<yyyy-mm-dd-hh>` | hourly: acks and metrics from the inbox |

A job is `pending → running → done | skipped | failed | held`. `held` (a post waiting for Gemini to draw its Instagram halls) is tried again after `holdRetryMinutes` (30), as often as needed until the build window closes, and never uses up an attempt. `running` carries a lease (`leaseUntil`, default 20 min); an expired
lease means the process died, and the job is retried. `attempts` is capped (`maxAttempts`, default 3) with backoff
(15 min, 60 min); `failed` after that, with the last error. `done` and `skipped` are terminal: a restart never repeats them,
and the handoff package carries the same idempotency key, so even a repeated build writes the same package revision.

A lock file `data/autopilot/lock` (pid, host, heartbeat every tick) keeps a second autopilot process from running cycles;
a lock with a heartbeat older than 3 minutes is stale and taken over.

## 5. The cycle (every minute, `runCycle(now)`)

1. **Plan:** if the week holding tomorrow, or the next week, has no plan, run `autoplan` for it (slots from tomorrow on).
   A plan that already exists, made by the autopilot or by hand, is kept.
2. **Build:** for each slot inside its build window without a terminal job, run `autobuild` (§6). Rotation is re-checked
   here against what actually exists by then (built posts' real claims, other slots' expected claims), so a slot whose
   planned option has since become a repeat simply moves to its next allowed option; there is no separate repair pass.
   A slot whose window closed while the server was down is recorded as missed, never built late.
3. **Revalidate:** for each ready package inside its revalidation window, re-read its lots and stock; a gone or changed car
   retracts the package ([AUTOMATED_QA.md](AUTOMATED_QA.md) §4).
4. **Ingest (hourly):** move acks and metrics from the inbox into `data/handoff/acks.jsonl` and `metrics.jsonl`, then refit
   and snapshot the learning model (`data/learning/`).
5. **Report:** each slot's outcome is appended to `data/autopilot/outcomes.jsonl` (ready or skipped, with reasons and
   attempts); the cycle summary goes to `data/autopilot/status.json` for `scripts/autopilot.js status`; the day's Gemini
   spend to `data/autopilot/budget-<date>.json`.

Each step is wrapped so one failure is recorded and the others still run.

## 6. Building one slot (`autobuild`)

```
for option in [planned option, ...ranked alternatives that satisfy the hard constraints]   (≤ maxOptions = 4)
  for topic in [slot topic, ...topic fallbacks]                                              (live-lots → lot-spotlight)
    candidates = live data (lots auctioning after publish date, not used in 30 days, eligible grade/house/age)
    cards = []
    for lot in pickLots(candidates, constraints: blocked facets ≤ 1 car)                     (≤ maxLots = 12)
      photo = bestPhoto(lot.photos)   // rights → quality → view → privacy (→ enhance)       (≤ maxPhotosPerLot = 4)
      if photo: cards.push(card(lot, photo)) else continue
      stop at want (4) cards
    if cards < minCards (3 for live-lots, 1 for spotlights): next option
    claims(cards) ∩ blocked = ∅ else next option
    caption = selectCaption(post)            // none valid → next option
    render both formats; autoQA (refetch)    // lot gone → swap from candidates (≤ maxSwaps = 2) and re-check
    all gates pass → approve (approvedBy: autopilot) → handoff package → done
→ nothing safe → job skipped with the reasons of every attempt; the slot shows them
```

Budgets (`config/autopilot.json` → `budgets`): 60 Gemini calls per slot and 500 per day (UTC), counted across cycles and restarts. A slot runs inside its job's 20-minute lease; one cycle runs at a time, so a long build delays the next cycle rather than overlapping it.
When a budget runs out the slot is skipped, not degraded.

Stock and info slots follow the same shape: `stock-spotlight` tries ranked stock cars (claims must not clash), then falls
back to `lot-spotlight` and finally to an information post (`market-fact`, own photos) if both fail; `how-it-works` and
`market-fact` use own yard photos, which still pass quality, view and privacy.

## 7. Data model additions

```
post.autopilot = { slotId, jobKey, attempts:[{option, topic, outcome, reason}], approvedBy:'autopilot', approvedAt,
                   publishAt, timezone, notAfter, budget:{geminiCalls, ms} }
post.claims    = ['hybrid', 'people-carrier']               // facets held by ≥ half the cars
card.facets    = { body, powertrain, gearbox }
card.photo     = { url, file /*redacted (and enhanced)*/, raw /*original, never rendered*/, w, h, source:'auction'|'own',
                   quality:{score, pass, metrics, reasons}, inspection:{view, carFullyVisible, watermark, ...},
                   privacy:{regions, verified, detectors, checkedAt}, rights:{allowed, source, house, watermark:false, checkedBy},
                   enhanced?, original? }
post.caption   = { a, b, chosen, locked, selection:{ candidateId, angle, score, parts, reasoning, alternatives },
                   platforms:{ facebook, instagram } }
```

Old posts without these fields keep working in the studio. Autopilot posts set `card.platesChecked = true` only with
`photo.privacy.verified = true` as its evidence.

## 8. Interfaces (contracts between modules)

All modules are ESM, take injectable dependencies (`deps`) for network, Gemini, the browser and the clock, and never read
the network in tests.

```js
// lib/taxonomy.js
classifyVehicle(v) -> { body, powertrain, gearbox, reason }
postClaims(facetsList, { threshold = 0.5 }) -> string[]          // facet values held by ≥ half the cars ('other'/'petrol'/'auto' never claim)
expectedClaims(collectionKey) -> string[]                         // config/taxonomy.json collections map
blockedClaims(market, date, entries, { days = 7, excludeId }) -> Set   // entries: history + planned (with claims)

// lib/autoplan.js
planWeek({ weekStart, markets, history, planned, availability, stockByMarket, cfg, learned, seed }) ->
  { slots: Slot[], explanation: { [slotId]: { score, parts, runnersUp:[{option, score, why}] } }, infeasible: [{slot, reason}] }

// lib/vision/pixels.js
loadImage(file, { maxSide = 0 }) -> { w, h, natural:{w,h}, rgba: Uint8ClampedArray }
// lib/vision/quality.js
measure({ gray, w, h }) -> metrics;   assessQuality({ natural, w, h, gray }, cfg?) -> { score, pass, metrics, reasons }
assessPhoto(file, deps?) -> Promise<assessment>                   // cached beside the photo
// lib/vision/plates.js
detectPlates(file, { threshold }) -> Promise<[{ box:[x1,y1,x2,y2], conf }]>   // natural pixels
// lib/vision/inspect.js
inspectPhoto(file, deps?) -> Promise<Inspection>                  // cached; throws on API failure (callers fail closed)
verifyRedaction(file, deps?) -> Promise<{ readable, plates, vin, model }>
// lib/vision/redact.js
redactPhoto(file, regions, outFile) -> Promise<{ file, w, h }>
protectPhoto(file, { inspection }, deps /*detectPlates, inspectPhoto, verifyRedaction, redactPhoto, meter*/) -> Promise<{ ok, file, regions /*[x1,y1,x2,y2] px*/, evidence, reason }>
// lib/vision/photo-pipeline.js
preparePhoto({ url, source, house, role }, ctx) -> Promise<{ ok, photo, reason }>
bestPhoto(urls, { source, house, role, maxTries }, ctx) -> Promise<{ photo } | { reason }>

// lib/text/caption-engine.js
captionCandidates(post, market, ctx) -> Candidate[]
scoreCaption(candidate, post, market, ctx) -> { valid, violations, total, parts }
selectCaption(post, market, ctx) -> { chosen, score, alternatives, reasoning }

// lib/autoqa.js
autoQA(post, ctx) -> { passed, checks:[{ id, result:'pass'|'fail', severity, message, card? }] }

// lib/handoff/outbox.js
writePackage(post, { schedule, validation, generation }) -> { dir, manifest, unchanged }
retractPackage(postId, reason) -> manifest
// lib/learning/model.js
fitModel(observations, postsIndex, cfg?) -> Model;   effect(model, market, dim, value) -> { mean, sd, n }
```

## 9. Deployment

| Concern | Choice |
|---|---|
| Process | `node scripts/autopilot.js daemon` (autopilot + the web UI in one process: `node server.js --autopilot` does the same) |
| Supervisor | systemd unit `deploy/barnstorm.service` (`Restart=always`) or Docker `restart: unless-stopped` |
| Browser | The installed Chrome or Chromium (Docker image: Debian's `chromium`), found automatically or set with `CE_BROWSER`; driven by `lib/chrome.js` over the DevTools Protocol, no browser package |
| Keys | `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` (optional) in the environment; or the secrets file at `CE_SECRETS` |
| Data | `CE_DATA` (default `./data`), outbox `BARNSTORM_OUTBOX` (default `<data>/outbox`), inbox `BARNSTORM_INBOX` (default `<data>/inbox`) |
| Plate model | `models/yolo-v9-t-640-license-plates-end2end.onnx` (MIT, SHA-256 pinned), fetched by `npm run fetch-models` |
| UI | `127.0.0.1:5317` unless `HOST` is set; no login, so reach it through an SSH tunnel |
| Clock | UTC on the server is fine: every schedule uses explicit IANA timezones |

## 10. What never changes

Barnstorm never publishes in autonomous mode (the Graph API code stays for the manual button only), never sends an
unredacted photo to a generative model, never removes a watermark, never invents a fact, and never lowers a gate to fill a
slot: a slot that cannot be made safely is skipped and reported.
