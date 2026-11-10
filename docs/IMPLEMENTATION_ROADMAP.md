# Implementation roadmap

Status: phases 1–8 implemented on 10 Nov 2026; phase 9 (live end-to-end runs and tuning) in progress — see the status
column. Each phase lists what it delivers, what it depends on, and how it is accepted. Ledger of rulings and fixes:
[progress.md](progress.md).

| Phase | Delivers | Depends on | Acceptance | Status |
|---|---|---|---|---|
| 1. Audit | [PROJECT_AUDIT.md](PROJECT_AUDIT.md): what exists, the 12 manual steps, gaps | — | every manual step mapped to a replacement | done |
| 2. Brainstorm and architecture | [BRAINSTORMING.md](BRAINSTORMING.md), [AUTOMATION_ARCHITECTURE.md](AUTOMATION_ARCHITECTURE.md); spikes: local plate model and Gemini vision on real photos | 1 | each area has alternatives compared and a chosen design; interfaces fixed | done |
| 3. PRD and strategy docs | [PRD.md](PRD.md), [TDD_STRATEGY.md](TDD_STRATEGY.md), this roadmap | 2 | measurable success criteria | done |
| 4. Planning and selection | `lib/taxonomy.js`, `lib/autoplan.js`, strict picker, blocked-category cap; [CONTENT_ROTATION_STRATEGY.md](CONTENT_ROTATION_STRATEGY.md) | 2 | 7-day rule never broken in the 8-week simulation and 25 random runs; explanations on every slot | done |
| 5. Caption intelligence | `lib/text/caption-engine.js`, `config/angles.json`; [CAPTION_INTELLIGENCE.md](CAPTION_INTELLIGENCE.md) | 4 (claims) | every topic × market yields a valid caption; invented numbers and banned words rejected; reasoning saved | done |
| 6. Image automation | `lib/vision/*` (quality, inspection, plates, redaction, pipeline), `models/` fetch; [IMAGE_QUALITY_AND_PRIVACY.md](IMAGE_QUALITY_AND_PRIVACY.md) | 2 | calibrated thresholds; multiple and angled plates redacted; failed verification rejects; live check on real photos looked at | done |
| 7. Autonomous QA and recovery | `lib/autoqa.js`, `lib/autopilot/autobuild.js`, `lib/autopilot/meter.js`; [AUTOMATED_QA.md](AUTOMATED_QA.md) | 4, 5, 6 | every classic warning has a policy; unknown warnings fail; bounded recovery; skip with reasons | done |
| 8. Unattended workflow and export | `lib/autopilot/{state,cycle,scheduler,wire}.js`, `scripts/autopilot.js`, `lib/handoff/*`, schemas, samples, Docker/systemd; [PUBLISHER_INTEGRATION.md](PUBLISHER_INTEGRATION.md) | 7 | idempotent jobs; restart-safe; atomic, checksummed, schema-valid packages; revisions and retractions | done |
| Learning | `lib/learning/*`; [LEARNING_STRATEGY.md](LEARNING_STRATEGY.md) | 8 (inbox) | bounded influence under random data; snapshots and rollback | done |
| 9. Testing and optimisation | full suite; live end-to-end runs on all five Pages; cost and fallback measurements; tuning | all | see below | in progress |

## Phase 9 results so far (10 Nov 2026, live sites, real Gemini, scratch copy of the data)

| Measure | Result |
|---|---|
| Plans made | 2 weeks, 25 slots, all five Pages; no category shared within seven days |
| Slots built | 10 of 10 tried (5 How it works, 5 Friday live-lots slots) |
| Ready packages | 10; every manifest valid against the schema; every file's SHA-256 and size verified by a publisher-side script |
| First option succeeded | 9 of 10 |
| Fallbacks | 1 (US Friday: vans and campers had one car with usable photos; manual, manual sports and 8-seaters had no lots in the 4-day auction window → market fact) |
| Cars rejected for their photos | 1 of ~25 (car cut off by the photo's edge); 1 photo for motion blur at 4.1 vs 4.0 |
| Gemini calls per live-lots post | 7–9 (inspection and verification; sharpening and the Instagram hall add 1 image call per photo when on) |
| Time per slot | 70–114 s live; 12 s with cached inspections |
| Bugs found by the live runs and fixed with tests | 6: async photo functions; manifest `checked_by` type; approved post left without a package; empty folder after a refused write; invalid caption named runner-up; label detector path with spaces (failed closed on every auction photo) |
| Classifier refinements from live data | sporty trims and convertibles → sports; a hatchback named WAGON → wagon |

Open: US live-lots inventory is thin under the strict 25-year rule within a 4-day auction window — watch the US fallback
rate; recalibrate the motion-blur threshold once more photos (and Carbarn yard photos) are cached.

## Phase 9 acceptance

1. `npm test` green.
2. A live `run-once` on a copy of the data plans both weeks, builds every slot inside its window for all five Pages,
   and writes packages that pass `validate('manifest', …)` and their own checksums.
3. Every package opened and looked at: pictures, captions, redactions, provenance.
4. Measured and recorded: generation success rate, fallback rate, failed checks by gate, time per slot, Gemini calls per
   package.
5. Thresholds or weights changed only with the reason recorded.

## Later (not in this delivery)

- Engagement-driven learning switches on by itself once the publisher writes metrics to the inbox; review the first
  snapshots after ~20 posts per Page.
- A UI panel for the autopilot (status, skipped slots, packages) beyond what Plan and Posts already show.
- Greek captions for Cyprus, once a native-reviewed approach exists.
