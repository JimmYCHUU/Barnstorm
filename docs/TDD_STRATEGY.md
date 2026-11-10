# Test-driven development strategy

Status: in force from 10 Nov 2026 for all autonomous work. The suite runs with Node's built-in runner: `npm test`.

## 1. The cycle

Every behaviour change is Red → Green → Refactor:
1. Write the test that states the behaviour, in plain words in its name ("autoplan: a theme that would repeat a category
   under another name is not planned").
2. Run it and watch it fail for the right reason (a missing module or a wrong value, not a typo).
3. Write the least code that passes it; run the file, then the suite.
4. Refactor with the suite green.

A defect found later gets a failing test first (its name says what went wrong), then the fix. The build ledger
(`docs/progress.md`) records RED→GREEN for each.

## 2. Layers

| Layer | What it covers | How | Examples |
|---|---|---|---|
| Pure units | taxonomy, planner scoring and search, picker, quality metrics, SSIM, region geometry, caption scoring, learning estimates, time maths, RNG | in-memory inputs, no I/O | `taxonomy.test.js`, `autoplan.test.js`, `quality.test.js`, `redact.test.js` (geometry), `learning-model.test.js`, `time.test.js` |
| Module with injected deps | photo pipeline, plate pipeline, Gemini JSON client, autoQA, slot builder, cycle, scheduler, handoff, inbox | every network, Gemini, browser and clock call injected as `deps`; stubs record calls so a test can assert *order* (cheap gates before paid ones) | `photo-pipeline.test.js`, `autoqa.test.js`, `autobuild.test.js`, `cycle.test.js` |
| Integration with real code paths | autonomous topics through the real `buildPost`, real taxonomy, real picker, stub source/renderer | saved RSC fixtures in `test/fixtures/`, temp `CE_DATA` | `auto-topics.test.js`, `build.test.js` |
| Browser | pixel decode, redaction drawing, card rendering, UI smoke tests | the real headless Chrome | `quality.test.js` (decode), `redact.test.js` (drawing), `render.test.js`, `ui.test.js` |
| Real model smoke | the ONNX plate model loads and runs | skipped when the model file is missing | `plates.test.js` |
| Simulation / property | rotation across many weeks and random histories | seeded RNG (`lib/rng.js`) so a failing case replays exactly | `autoplan.test.js` (8 weeks; 25 random runs), `learning-model.test.js` (bounds under random data) |

## 3. Rules for tests

- **Never the network, never the real key.** Tests set `CE_SECRETS` to an empty temp file, `CE_DATA`, `CE_CONFIG`,
  `BARNSTORM_OUTBOX` and `BARNSTORM_INBOX` to temp dirs, and stub `fetchFn`.
- **Never `data/`.** It is not in git. Fixtures are synthetic or saved RSC payloads.
- **Deterministic.** Randomness only through a seeded `rng`; time only through an injected `now`.
- **Behaviour, not implementation.** Assert what the Page or the publisher would see (claims, statuses, files, reasons), not
  private helpers.
- **Fail-closed paths are tested as carefully as the happy path**: every "throws → rejected" branch has a test.

## 4. Non-deterministic AI outputs

Gemini inspections, verifications and LLM caption candidates vary between calls, so they are never asserted directly:
- Unit tests stub them with the exact JSON shapes the API returns (including refusals, 429s and malformed answers).
- Every AI answer passes deterministic gates afterwards (schema, number guard, banned words, SSIM, placement check), and
  *those* are tested exhaustively.
- Live evaluations are separate scripts, not tests: `scripts/check-privacy.js <photos>` (detect, redact, verify on real
  photos; look at the output), `scripts/calibrate-quality.js` (metrics on the cached corpus and synthetic degradations),
  `scripts/check-sources.js` (the five sites answer). Their results are recorded in the docs when thresholds change.

## 5. Gates before shipping

1. `npm test` green (the pre-push hook runs it).
2. `npm run check-private` clean (no data, keys, env files or outbox content in git).
3. For changes to photo privacy: `node scripts/check-privacy.js` on at least five real photos, outputs looked at.
4. For changes to quality thresholds: `node scripts/calibrate-quality.js`, pass rates recorded in
   `IMAGE_QUALITY_AND_PRIVACY.md`.
5. For planner changes: the simulation tests must stay green unchanged; a rule change updates them deliberately.

## 6. Required scenarios and where they live

| Scenario | Test file |
|---|---|
| Category repetition within a week; disguised repetition by theme name | `autoplan.test.js`, `taxonomy.test.js`, `autobuild.test.js` |
| Rotation across consecutive weeks | `autoplan.test.js` (eight-week simulation) |
| Duplicate avoidance across markets | `autoplan.test.js` (same day), `build.test.js` (30-day lot rule, all Pages) |
| Scarce eligible inventory | `autoplan.test.js`, `auto-topics.test.js`, `autobuild.test.js` |
| Expired or unavailable listings | `qa.test.js` (lot gone, source unavailable), `cycle.test.js` (revalidation retracts) |
| Caption selection and factual correctness | `caption-engine.test.js` |
| Market-specific rules | `caption-engine.test.js`, `auto-topics.test.js` (US/CY strict ages), `captions.test.js` |
| Blurry image rejection | `quality.test.js`, `photo-pipeline.test.js` |
| Multiple plates; angled or partly hidden plates; failed redaction verification | `redact.test.js` |
| Image-rights exclusions | `photo-pipeline.test.js` (watermark, label), `autoqa.test.js`, `handoff.test.js` |
| Recovery and retry limits | `autobuild.test.js`, `autopilot-state.test.js`, `cycle.test.js` |
| Export completeness and integrity | `handoff.test.js` |
| Duplicate job execution | `autopilot-state.test.js`, `cycle.test.js`, `scheduler.test.js` |
| Publisher handoff compatibility | `handoff.test.js` (schema, samples) |
