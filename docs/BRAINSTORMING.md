# Brainstorming: approaches considered for autonomous Barnstorm

Status: decisions of 10 Nov 2026. Jim's own decisions are marked **Jim**; everything else is the builder's call, made
against reliability, accuracy, cost, complexity and maintainability. Spikes were run against real cached photos and the live
Gemini API before choosing.

## Decisions Jim made

- **Jim (10 Nov 2026):** make Barnstorm zero-touch: plan, select, write, check, package and learn without routine human work.
- **Jim:** publishing is out of scope. Another developer's system (built on Upload-Post) publishes; Barnstorm hands off.
- **Jim:** "Skip those photos which has the watermark of auction house." Auction photos with any auction-house watermark,
  logo or label are excluded; unmarked auction photos may be used. Watermarks are never removed.
- **Jim:** it will run on a server; "just build".

## 1. Constraint-based content scheduling

| Option | Verdict |
|---|---|
| Keep the greedy ranker, add a 7-day check | Rejected: greedy order still decides; a first choice can force a violation later in the week, and it cannot trade a Page's slots against each other. |
| Integer linear programming / CP-SAT | Rejected: needs a solver dependency (or a hand-written one) for a problem that has fewer than 50,000 combinations per Page. |
| Simulated annealing / genetic search | Rejected: nondeterministic, hard to explain, harder to test. |
| **Exhaustive search per Page + coordinate ascent across Pages** | **Chosen.** A Page has 3 slots × ≤ 40 options; with hard constraints pruning, every feasible combination is scored. Cross-Page penalties (same collection or same category on the same day) are resolved by re-optimising one Page at a time against the others until nothing improves (≤ 5 rounds). Deterministic, exact per Page, and every choice can print its runner-up and why it lost. |

**Category overlap.** Collection keys cannot detect "Toyota mostly hybrids" vs "hybrid". Options: (a) a hand-made overlap
matrix between collections — rejected, it rots as themes are added and still guesses at the cars; (b) classify each vehicle
into one primary category — rejected alone, it misses powertrain overlap (a hybrid people-carrier post and a hybrid hatch
post are both "hybrid"); (c) **chosen: classify every vehicle on three facets** (body, powertrain, gearbox) and let a post
*claim* every facet value held by at least half its cars. Rotation compares claims, not names. Collections declare the claims
they are expected to make so the planner can plan; the build enforces claims on the actual cars.

## 2. Permutation, combination and diversity

The variables (Page × day × topic × collection × cars × hook × caption angle × photo) are combined in stages, each stage a
constrained choice scored with a transparent weighted sum, rather than one giant random draw:

1. **Plan stage** chooses (topic, collection) per slot: exhaustive per Page, as above.
2. **Build stage** chooses cars: the existing greedy-with-variety picker, extended with facet constraints (a blocked facet may
   appear on at most one car of four) and photo eligibility.
3. **Write stage** chooses the hook and the caption angle: every valid candidate is enumerated and scored for audience fit,
   evidence, originality and clarity.

Alternatives rejected: weighted random sampling (variety without guarantees); round-robin over angles (ignores evidence);
an LLM choosing everything (unexplainable, untestable, and it can invent facts). Randomness is used only as seeded
exploration (Thompson sampling) once performance data exists, so runs are reproducible from the seed.

## 3. Audience-aware captions

| Option | Verdict |
|---|---|
| Keep A/B and pick one by rule | Rejected: two fixed shapes cannot fit family cars, sports cars and campers. |
| LLM writes the caption | Rejected as the only path: facts and banned words cannot be guaranteed; costs and outages stop posting. |
| **Angle templates + scoring, with optional LLM candidates** | **Chosen.** Each angle (family space, efficiency, adventure 4x4, enthusiast, city compact, condition, equipment, travel, auction day, live now…) has an evidence rule over the listing facts, audience priors per market × category, and several templates. Every candidate passes the same hard gates (facts, banned words, spelling, length, link, hashtags). An LLM (Gemini text, or Claude if a key is added) may add candidates; they face the same gates and scoring and never bypass them. |

There is no engagement data yet (verified), so audience priors are written down as hypotheses and replaced by measured
effects as publisher metrics arrive ([LEARNING_STRATEGY.md](LEARNING_STRATEGY.md)).

## 4. Image quality

Resolution is not quality. Options: (a) Gemini judges quality — rejected as the only measure: in the spike it called a
well-lit photo "too dark", and it costs per photo; (b) a learned no-reference IQA model (BRISQUE/NIQE/MUSIQ) — rejected for now,
another native model to ship for marginal gain on auction-hall photos; (c) **chosen: classical, deterministic metrics computed
locally** — variance of the Laplacian and Tenengrad for focus, gradient anisotropy for motion blur, 8×8 block-boundary
discontinuity for JPEG blockiness, clipping and contrast for exposure, native size for effective detail — with thresholds
calibrated on the cached corpus of real auction and yard photos, **plus Gemini only for what metrics cannot see**: the view
(exterior/interior/detail), whether the whole car is in frame, and obstructions.

## 5. Number-plate detection and redaction

| Option | Verdict |
|---|---|
| Gemini alone | Rejected alone: a single model's miss is a published plate. |
| OpenALPR / commercial ALPR APIs | Rejected: licence (AGPL) or cost, and they send photos out. |
| **Local YOLOv9 plate detector (open-image-models, MIT) via onnxruntime-node + Gemini detection + verification** | **Chosen.** Spike on 24 real photos: the local model ran in ~80 ms a photo and located the plates (including auction-masked ones); Gemini's boxes agreed with it within a few pixels. |

Design: the union of both detectors' boxes (local threshold kept low, boxes expanded) is redacted **into a new image file**
before anything else uses the photo — sharpening, the Instagram hall, rendering and export all see the redacted file, never the
original. Then both detectors re-check the redacted file; any readable plate or VIN that remains, any detector error, or any
disagreement that cannot be resolved by redacting more rejects the photo. No detection is never treated as proof by itself:
a photo is accepted only when the local detector finds nothing unredacted *and* Gemini explicitly answers that no plate or VIN
characters are readable.

## 6. Image rights

Jim's rule makes rights a gate: an auction photo is used only when Gemini reports no watermark, label or overlay **and** the
local label detector (`labelAtTop`) finds none. If Gemini cannot be reached the check fails closed and the photo is not used.
Carbarn's own yard photos (stock server, `amazonaws.com/nichibo/`, yard sizes) are rights-safe. The provenance of every photo
goes into the handoff manifest.

## 7. Automated QA

Rather than auto-approving "no red flags", every warning that used to mean "a person must look" was turned into either a
measured check with evidence (plates, rights, quality, hero view, sharpening similarity, hall placement) or a hard exclusion
(suspect 1,000 km odometers, US cars of exactly 25 model years without a build month, Cyprus cars near the five-year limit).
Auto-approval requires every gate to pass with evidence recorded on the post. Recovery is a fixed ladder with budgets, so a
bad slot costs a bounded number of attempts and Gemini calls and is then skipped with its reason.

## 8. Workflow orchestration

| Option | Verdict |
|---|---|
| OS cron calling a script | Supported, but cron alone gives no job state or retries. |
| A queue (Redis/BullMQ) | Rejected: a new service to run for ~15 posts a week. |
| **In-process scheduler + durable job file + CLI** | **Chosen.** One `autopilot` loop ticks every minute and runs whatever is due (plan, build, revalidate, ingest feedback). Jobs live in `data/autopilot/jobs.json`, keyed by an idempotency key, with leases so a crash mid-job is retried and two processes never run the same job (lock file with heartbeat). `node scripts/autopilot.js run-once` makes the same cycle available to cron or systemd timers. |

## 9. Publisher handoff

| Option | Verdict |
|---|---|
| Barnstorm calls Upload-Post | Rejected: publishing belongs to the other system; it would couple Barnstorm to its credentials and retries. |
| Message queue | Rejected: extra infrastructure on both sides. |
| Local HTTP API only | Rejected as the only path: the publisher must poll a running process. |
| **File outbox with a versioned JSON manifest (plus read-only HTTP mirror and a file inbox for acks and metrics)** | **Chosen.** One folder per post, assets with SHA-256 checksums, `manifest.json` written last and atomically, an append-only `events.jsonl`, revisions and retractions in the same manifest. Any consumer that can read a directory (mounted, synced, or copied) can integrate; the HTTP mirror is a convenience. |

## 10. Continuous learning

Engagement data does not exist yet. Cold start uses explicit priors; once the publisher drops metrics into the inbox, effects
per (Page × collection / category / angle / hook source / topic) are estimated with empirical-Bayes shrinkage (so 2 posts
cannot swing anything), bounded to a fixed share of the plan and caption scores, explored with seeded Thompson sampling, and
snapshotted so any change can be rolled back. Learning can reorder preferences; it can never relax a rule, a gate or a
privacy check.

## 11. Server deployment

Linux server: Chrome comes from the system's Chromium or `CE_BROWSER` (since 10 Nov 2026 driven directly over the DevTools Protocol, without playwright-core); keys come from environment variables (or the
secrets file); all dates and times use explicit IANA timezones; a Dockerfile (Node image plus Debian Chromium) and a systemd unit are
provided. The UI stays bound to 127.0.0.1 unless `HOST` is set; it has no login, so it is reached through an SSH tunnel.
