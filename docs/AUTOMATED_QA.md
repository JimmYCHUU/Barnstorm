# Automated QA: gates, auto-approval, recovery

Status: implemented 10 Nov 2026 in `lib/autoqa.js`, `lib/vision/photo-pipeline.js`, `lib/autopilot/autobuild.js`,
`lib/autopilot/cycle.js`, and the handoff's own last gate (`lib/handoff/outbox.js`). Tests: `test/autoqa.test.js`,
`test/photo-pipeline.test.js`, `test/autobuild.test.js`, `test/cycle.test.js`, `test/handoff.test.js`.

The old flow was **Plan → Build → Check → Stamp → Publish**. The autonomous flow is
**Plan → Build → Validate → Auto-approve → Export → Learn**. "Approved" now means *approved for handoff to the publisher*;
Barnstorm itself never publishes in autonomous mode.

## 1. Layers of checks

| Layer | When | What it stops |
|---|---|---|
| Eligibility (`lib/pick.js`, strict) | choosing cars | R/RA grades, USS, used in the last 30 days, auction on or before the post date, suspect 1,000 km odometers, US cars < 26 model years old, Cyprus cars ≥ 4 model years old, a blocked category on more than one car |
| Photo pipeline (`preparePhoto`) | choosing each photo | download failure, low measured quality, auction label, auction-house watermark, wrong view for the role, car cut off, plates or VIN not redacted and verified, a sharpened photo that is no longer the same photo |
| Build | assembling the post | fewer cards than the topic needs (live lots: 3), a category claim taken this week, no valid caption |
| `autoQA` | before approval | everything below |
| Handoff (`writePackage`) | writing the package | not approved, failed validation, privacy or rights not verified on any card, missing or wrongly sized image, schema-invalid manifest, a checksum that does not match after writing |
| Revalidation | 3 h before `publish_at` | a lot withdrawn or changed, a stock car sold → the package is retracted |

## 2. `autoQA` gates

Each gate records `pass`/`fail` with a plain message; none may fail. `instagram-hall` is the one gate that can also say `hold`: the post is neither handed off nor set aside, but waits (section 4).

| Gate | Passes when |
|---|---|
| `facts` | `runQA` (re-reading every lot and stock car from the live site) has no error, and every warning is one the policy below answers with evidence |
| `privacy` | every photo card has `photo.privacy.verified === true` |
| `rights` | every photo card has `photo.rights.allowed === true` (own yard photo, or auction photo checked free of watermarks) |
| `quality` | every photo card has `photo.quality.pass === true` |
| `enhancement` | (only if a photo was sharpened) the sharpening was verified against the original |
| `hero-view` | vehicle posts: the first picture is an exterior view with the whole car in frame |
| `category-window` | the post's claims share nothing with the Page's other posts within six days |
| `cards` | live lots ≥ 3 cards; other topics ≥ 1 |
| `caption` | a caption was selected automatically, valid, with Facebook and Instagram versions |
| `images` | every card exists at 1080×1080 and 1080×1440, with no text overflow on either |
| `design` | drawn with the current card design (`DESIGN` 13), whose Instagram layout keeps text clear of the 4:5 trim |
| `links` | every Carbarn link in the captions answers |
| `auction-timing` | `publish_at` is at least 3 h before 09:00 Japan time on the first lot's auction day |
| `instagram-hall` | (lot cards) `pass` when Gemini drew the hall around every Instagram picture. Navy bands are never handed off (Jim, 11 Nov 2026: "should hold"): `hold` when Gemini is off (no `GEMINI_API_KEY` on the machine) or could not draw it this time (billing, a rate limit); `fail` when a card's photo was refused (Gemini moved the photo or left the bands empty, or an auction label at its top edge), since a refusal is remembered and waiting cannot help. The message names the cards and the reason |

### Classic warnings without a person

`lib/qa.js` warnings used to mean "a person should glance at this". `WARN_POLICY` decides each one:

| Warning | Autonomous meaning |
|---|---|
| auction-photo, low-res, sharpened, hero-photo, few-cards | **evidence**: answered by the rights, quality, enhancement, hero-view and cards gates |
| hall-drawn, sharpen-failed, hall-failed | **ok**: the Gemini hall is placement-checked when made; a failed sharpen or hall uses the original or navy bands |
| km-suspect, us-age, cy-age, duplicate-lot, spelling, hashtags, counts-stale | **fail**: nobody can check them, so the post is not made |
| anything not listed | **fail** (a new warning is never waved through) |

## 3. Auto-approval

A post is approved only by `buildSlot`, only after every gate passes, and is stamped
`approvedBy: 'autopilot'` with the full gate list in `post.autopilot.checks`. Then it is handed off. The manual studio
stays available: editing an auto-approved post sends it back to draft like any other, and its package is not touched.

## 4. Recovery ladder

| Failure | Recovery | Bound |
|---|---|---|
| Poor, watermarked or unredactable photo | next photo of the same car | `photos.maxPhotosPerLot` (3) |
| No usable photo for a car | next ranked car | the 12-car detailed shortlist |
| Too few cars, a claimed category, a failed gate | set the post aside (`rejected`, `rejectedBy: 'autopilot'`, reason kept), try the next option | `maxOptions` (4) options |
| Planned collection blocked or empty | ranked alternatives that satisfy the rules; for live lots, single-lot spotlights | same 4 |
| Nothing safe | an information post (market fact, Carbarn's own photo) if `infoFallback` | 1 |
| Still nothing | the slot is **skipped**; its note lists every attempt and reason | — |
| Site down, render crash, any exception | the job fails and is retried after 15, then 60 minutes | 3 attempts, then `gave-up` |
| Navy bands on Instagram (`instagram-hall` says `hold`) | the post waits as a draft (the slot's note says `Held: …`, the job is `held`); every `holdRetryMinutes` (30) Gemini is asked again for the missing halls only, and only cards that got one are drawn again; once every hall is drawn the post goes through the gates and is handed off. Holding never uses up an attempt | until the build window closes (4 h before posting): then the slot is skipped and the post set aside, never posted with navy bands |
| Process killed mid-build | the job's lease runs out (20 min); it is retried | same 3 attempts |
| Build window closed (server was down) | recorded as missed; never built late | — |
| Gemini budget spent | the slot stops at once and is skipped | 60 calls a slot, 500 a day |
| Lot withdrawn after handoff | the package is retracted 3 h before `publish_at` | once per revision |

Set-aside posts keep their reason and are excluded from history and from the 30-day car rule, so their cars can be
tried again later. Gemini results (inspections, sharpening, halls, refusals) are cached by photo, so a retry never pays twice.

## 5. What QA cannot promise

Image recognition is imperfect: a plate both detectors miss and the verifier cannot see is possible. The design reduces
it — two independent detectors, conservative boxes, verification on the redacted file, rejection on any doubt — but the
targets in the PRD are engineering targets, not guarantees. Every package records which detectors and models checked each
photo so any miss can be traced.
