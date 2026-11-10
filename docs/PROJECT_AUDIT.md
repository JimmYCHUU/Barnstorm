# Project audit: Barnstorm before autonomy

Status: audit of the code and data as they stood on 10 Nov 2026, before the autonomous engine was built. Reverified against
the code, not only the earlier docs. This is the baseline the autonomous work changes; see [PRD.md](PRD.md) for the target.

## 1. What exists

Barnstorm is a Node.js (ESM, Node ≥ 22) local web app with two pinned dependencies (`playwright-core`, `@anthropic-ai/sdk`).
It reads live auction lots and Carbarn stock from the five storefronts' Next.js RSC payloads (`GET <page>` with `RSC: 1`),
renders branded cards as HTML templates screenshotted by Chrome, checks them, and exports posting packs.

| Area | Where | What it does today |
|---|---|---|
| Data source | `lib/sources/carbarn.js`, `lib/util/rsc.js` | Category listings (24 lots a page), lot detail (selling points, grades, regDate, photos), stock list and detail, counts per auction day. `bodyType` is mostly absent in listings and coarse in detail ("Wagon" for a Jimny). |
| Collections | `lib/collections.js`, `config/collections.json` | Site categories plus 28 themes (brands, models, filters). Themes are URL filters, so a theme can return cars of any body type. |
| Planner | `lib/planner.js`, `lib/plan-routes.js` | Mon live-lots, Wed stock, Fri live-lots; How it works first; a market fact every third week. Greedy ranking: not used within 21 days, then no same-day clash, then least recently used. **Rotation is by collection key only**: a Toyota theme and the hybrid category are different keys even when the cars overlap. |
| Picker | `lib/pick.js`, `lib/topics/live-lots.js` | Lots auctioning in the 4 days after the post date; a 12-lot detailed shortlist; greedy pick of 4 with make and model-family penalties. Excludes R/RA, USS, photos under 600 px, lots used in the last 30 days (all Pages). |
| Text | `lib/text/*` | Hooks (model library → selling points → specs → category), a features line, Caption A (per-day count) and Caption B (live now), banned phrases and per-market terms, capitals on picture text. |
| Topics | `lib/topics/*` | live-lots, lot-spotlight, stock-spotlight (own yard photos only, classified by size), how-it-works, market-fact. |
| Rendering | `lib/render.js`, `templates/*` | 1080×1080 and 1080×1440 per card; logo corner chosen by measuring calm wall; Gemini "hall" outpainting (the content-aware fill was dropped 10 Nov 2026) with the original photo drawn back over the middle (design version 10). |
| Photos | `lib/photos.js`, `lib/providers/gemini.js`, `lib/extend.js` | Download-once cache. Optional Gemini sharpening for photos under 1000 px and the Instagram hall, with shape and placement checks; refusals cached. |
| QA | `lib/qa.js` | Errors block approval, warnings need a glance. Re-reads every lot on approval. |
| Review | `ui/screens/post.js` | Studio with real Facebook and Instagram frames, versions, hook and photo swaps, four-corner blur boxes, a "Plates checked" tick, Approve/Reject. |
| Publish | `lib/publish/pack.js`, `lib/publish/meta.js` | Posting pack into `../posts/<Page>/<date>-<topic>/` (square + `instagram/` 3:4 + `caption.md`); Graph API publishing (rehearsal until tokens exist). |
| Learn | `lib/learn.js` | Suggestions from repeated manual edits and rejections; nothing applies until accepted. |
| Tests | `test/*.test.js` | 207 tests, all passing on 10 Nov 2026 (56 s, includes browser smoke tests). |

State of the data on 10 Nov 2026: 8 posts built (5 exported, 3 rejected), all for Wed 4 Nov; the Fri 6 Nov slots were never
built; no plan for the week of 9 Nov. Gemini key saved and billed; no Anthropic key; no Meta Page connected.

Uncommitted work in the git tree (preserved; snapshot taken before any change): `lib/extend.js`, `templates/fill.js`,
`test/extend.test.js` and edits to 18 tracked files (the Gemini hall, the content-aware fill and design versions 8–10).

## 2. Manual operations the autonomous engine must remove

| # | Manual step today | Why it was manual | Replacement |
|---|---|---|---|
| 1 | Press **Propose this week** | Planner is on demand | Autopilot plans the current and next week on its own |
| 2 | Change or drop slots | Planner repeats disguised categories | Category taxonomy + constraint solver ([CONTENT_ROTATION_STRATEGY.md](CONTENT_ROTATION_STRATEGY.md)) |
| 3 | Press **Build tomorrow** | Builds are on demand | Autopilot builds each slot inside its build window |
| 4 | Swap cars, rebuild or remove | Weak lots, gone lots, R grades | Recovery ladder with budgets ([AUTOMATED_QA.md](AUTOMATED_QA.md)) |
| 5 | Choose Caption A or B | Two fixed templates | Angle-based candidates, scored and selected ([CAPTION_INTELLIGENCE.md](CAPTION_INTELLIGENCE.md)) |
| 6 | Look at every photo; swap photos | Size used as a proxy for quality; stock hero can be an interior | Measured image quality + view classification ([IMAGE_QUALITY_AND_PRIVACY.md](IMAGE_QUALITY_AND_PRIVACY.md)) |
| 7 | Draw blur boxes, tick **Plates checked** | No detector | Two detectors, baked-in redaction, verification, fail-closed |
| 8 | Confirm auction-photo permission | Warning only | Rights gate: auction photos with a watermark are excluded (Jim, 10 Nov 2026) |
| 9 | Compare sharpened photos with originals | Generative edit could change the car | Structural-similarity check against the original; failures fall back to the original |
| 10 | Fix red checks, press **Approve** | Human stamp | Automated gates + auto-approval for handoff |
| 11 | Press **Export pack** / copy captions | Hand-off by hand | Versioned outbox package with a JSON manifest ([PUBLISHER_INTEGRATION.md](PUBLISHER_INTEGRATION.md)) |
| 12 | Accept Learn suggestions | Learning from edits only | Bounded performance learning from publisher metrics ([LEARNING_STRATEGY.md](LEARNING_STRATEGY.md)) |

## 3. Gaps and defects found

1. **Disguised repetition.** Rotation compares collection keys. "Toyota" can be mostly hybrids the week a "hybrid" post goes
   out; "8-seaters" and "family 7-seaters" are the same cars. No vehicle-level category exists anywhere.
2. **The 21-day rule is a preference, not a constraint.** `rankCollections` sorts "cool" collections first but returns a hot one
   when nothing else is left; nothing enforces a 7-day window.
3. **Image quality is resolution only.** `low-res` (< 1000 px) is a warning; there is no sharpness, blur, compression or
   exposure measure. 640×480 auction photos are the norm, not the exception.
4. **Plates depend on a person.** `plates-unchecked` blocks approval until the tick is set; blur boxes are drawn by hand and
   applied as CSS at render time, so the original pixels are still sent into Chrome for every render.
5. **Rights are a warning.** Every live-lot post carries `auction-photo` (warn). Watermarked JU Aichi photos are only
   avoided for the Instagram fill (`labelAtTop`), not for use.
6. **Stock hero photo is unsorted.** `hero-photo` asks a human to check that card 1 is the outside of the car.
7. **Captions are chosen by a person.** `caption.chosen` defaults to `a`; nothing evaluates fit or originality.
8. **No scheduler, no job state.** Nothing runs unless the app is open and a button is pressed; nothing survives a restart
   mid-build; nothing prevents a second build of the same slot.
9. **Windows-only assumptions.** Browser paths are Windows paths; secrets live in `%APPDATA%`; `start.cmd`; local-date
   arithmetic uses the PC's timezone. The engine will run on a Linux server.
10. **No engagement data.** Verified: nothing reads reach, likes or clicks. `published` holds only Graph API IDs, and no Page
    is connected. Performance learning starts cold.
11. **Posting time is undefined.** Posts have a date (`plannedFor`) but no time or timezone, while lots auction on Japan
    dates; a US evening post can land after the auction starts.
12. **Version folders copy every PNG** on each save (10–15 MB a version); acceptable for autonomy, which saves far fewer
    versions.

## 4. What is kept as-is

The data source, collections, topics, the card templates and design version 10, the hook library, the banned phrases and
market rules, R/RA and USS exclusions, the 30-day lot reuse window, the 21-day collection rotation (now a strong soft rule),
the US 25-year and Cyprus five-year checks, Gemini sharpening and hall drawing with their safeguards, the studio and all
manual tools (now optional), the posting-pack export, and every existing test.
