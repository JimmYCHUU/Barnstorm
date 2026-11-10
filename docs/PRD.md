# PRD: autonomous Barnstorm

Status: approved scope of 10 Nov 2026 (Jim's brief "Fully Autonomous Social Media Content Generation Engine", with his
answers that day). Current system: [PROJECT_AUDIT.md](PROJECT_AUDIT.md). Design: [AUTOMATION_ARCHITECTURE.md](AUTOMATION_ARCHITECTURE.md).

## 1. Problem

Barnstorm already makes good, fact-checked posts for Carbarn's five export Pages, but every day a person has to plan the
week, pick categories, swap weak cars, choose a caption, look at every photo, blur plates, approve each post and export it.
That person is Jim, alone. The goal is that nobody has to.

## 2. Users

| User | Needs |
|---|---|
| Jim (Carbarn marketing) | Posts that are right, varied and on-brand, made without him; a way to see what was made and why; no surprises. |
| The publishing developer | Finished, validated packages he can publish through his Upload-Post-based system with no manual preparation, with a stable, versioned contract. |
| The five audiences (IE, UK, US, MT, CY) | Relevant cars for their market, truthful copy, no repeats, no privacy leaks. |

## 3. Goals

1. **Zero routine human involvement** from planning to handoff.
2. **Three posts per Page per week** (≈ 15), subject to eligibility and safety.
3. **No repeated vehicle category** on a Page within any seven days, judged by the actual cars.
4. **Automatic caption choice** fitted to the post, the market and the audience, with the reason recorded.
5. **No blurry, poor or wrongly framed photos** in a ready package.
6. **No readable number plates or VINs**; uncertain images rejected.
7. **No watermarked auction-house photos** (Jim, 10 Nov 2026); every photo's provenance recorded.
8. **Every fact verified** against the live listing at approval and again shortly before posting.
9. **A versioned, documented handoff** that the other developer integrates without talking to Barnstorm.
10. **Measurable, bounded learning** from engagement once the publisher reports it.

## 4. Non-goals

- Publishing to Facebook or Instagram, connecting Meta accounts, scheduling posts on the platforms, retrying failed
  publications (the publisher owns these). The existing manual Graph API code stays but is never used by the autopilot.
- Carbarn Australia.
- Video, TikTok, YouTube; paid ads.
- Greek-language captions for Cyprus (they need native review; out of scope until a reviewed approach exists).
- Removing watermarks or any other ownership mark.

## 5. Anti-goals (failure even if it "works")

- A ready package with a wrong number, a readable plate, a watermarked auction photo, or a banned phrase.
- A category repeated within seven days under another theme name.
- Filling the calendar by lowering a gate.
- A post handed off without its validation record, or a package the publisher cannot verify.
- Learning that relaxes a rule.

## 6. Functional requirements

| # | Requirement | Where |
|---|---|---|
| F1 | Plan the current and next week automatically, with explanations | `lib/autoplan.js`, cycle step "plan" |
| F2 | Classify every car on body, powertrain and gearbox; posts claim the categories most of their cars share | `lib/taxonomy.js` |
| F3 | Hard 7-day category rule at plan, pick, build and QA time; 21-day collection rotation as a strong preference; 30-day car reuse rule kept | rotation doc |
| F4 | Build each slot inside its window (30 h → 4 h before posting), with fresh data | `lib/autopilot/cycle.js` |
| F5 | Choose cars with variety and strict eligibility; replace cars whose photos fail | `lib/pick.js`, topics |
| F6 | Score photo quality locally; inspect view, framing, watermark and plates with Gemini; reject failures | `lib/vision/*` |
| F7 | Detect plates and VINs with two independent detectors, redact into the photo file, verify, fail closed | `lib/vision/redact.js`, `plates.js`, `inspect.js` |
| F8 | Generate angle-based caption candidates, gate them on facts and rules, score and select one per post, with Facebook and Instagram versions | `lib/text/caption-engine.js` |
| F9 | Validate every post through automated gates and approve it for handoff only if all pass | `lib/autoqa.js` |
| F10 | Recover from failures through a bounded ladder; skip with reasons when nothing is safe | `lib/autopilot/autobuild.js` |
| F11 | Write an atomic, checksummed, schema-valid package per post with revisions and retractions | `lib/handoff/*` |
| F12 | Re-check ready packages 3 h before posting; retract when a car is gone | cycle step "revalidate" |
| F13 | Accept publisher acks and engagement metrics by file or HTTP | `lib/handoff/inbox.js` |
| F14 | Learn bounded preferences from metrics and build outcomes; snapshots and rollback | `lib/learning/*` |
| F15 | Run unattended on a Linux server; survive restarts; never run a job twice | scheduler, job state, Docker/systemd |

## 7. Non-functional requirements

- **Reliability:** durable jobs with idempotency keys, leases and capped retries; one autopilot per data folder.
- **Cost:** Gemini calls bounded per slot (60) and per day (500); results cached per photo. Expected spend at 15 posts a week:
  roughly 150–300 inspection/verification calls (fractions of a cent each) plus sharpening and halls (≈ US$0.05 a photo).
- **Explainability:** every plan slot, car rejection, caption choice and gate result is recorded in plain words.
- **Security:** keys from the environment or a secrets file outside the project; UI on 127.0.0.1; handoff HTTP behind a
  bearer token when exposed; `check-private` blocks keys, env files, data and outbox content from git.
- **Testability:** TDD; no network in tests; simulations for rotation ([TDD_STRATEGY.md](TDD_STRATEGY.md)).

## 8. Success metrics

| Metric | Target | Measured from |
|---|---|---|
| Routine human actions per week | 0 | operator log |
| Ready packages per Page per week | 3 (fewer only when safety gates say so) | `data/autopilot/outcomes.jsonl` |
| Same category on a Page within 7 days | 0 | claims in manifests |
| Cars reused within 30 days | 0 | manifests |
| Readable plates or VINs in ready packages | 0 found in audits; uncertain images rejected | privacy evidence + spot audits |
| Watermarked auction photos in ready packages | 0 | rights evidence + spot audits |
| Packages failing publisher integrity checks | 0 | publisher acks |
| Successful generation rate | ≥ 90% of planned slots ready | outcomes |
| Fallback rate (alternative option or info post) | tracked; investigate if > 30% | outcomes |
| Gemini spend | within budget; tracked per package (`ai_usage`) | manifests |
| Engagement uplift from learning | measured per dimension once ≥ 20 posts per Page have metrics | learning snapshots |

These are engineering targets. Image recognition and live data can fail in ways no gate catches; the system minimises
violations by rejecting on doubt and records enough evidence to trace any miss.

## 9. Assumptions and open items

- Audience preferences are written as hypotheses (`config/strategy.json`, `config/angles.json`) until metrics exist.
- Posting times per Page (`config/autopilot.json`) are defaults the publisher may override within `not_after`.
- The publisher reports acks and metrics using the inbox format; until it does, learning uses build outcomes only.
- Using unmarked auction photos is Jim's business decision (10 Nov 2026); the auction houses' reposting rules still apply to
  them.
