# Barnstorm 📣

![Node.js 22 or newer](https://img.shields.io/badge/node-%E2%89%A522-339933)
![Tests](https://img.shields.io/badge/tests-448%20passing-brightgreen)
![Dependencies](https://img.shields.io/badge/npm%20dependencies-1-lightgrey)
![Pages](https://img.shields.io/badge/Pages-5%20Facebook%20%2B%20Instagram-0473EA)
![Safe by default](https://img.shields.io/badge/a%20post%20that%20fails%20a%20gate-is%20skipped%2C%20never%20shipped-orange)

A social media agent for a Japanese car exporter's five Facebook and Instagram Pages (Ireland,
United Kingdom, United States, Malta and Cyprus). Barnstorm plans a rotating week of posts for
every Page, picks the cars from the live auction and stock listings, checks each photo for blur,
watermarks and number plates, draws branded lot cards in Chrome, writes captions whose every
figure traces back to the listing, and hands each finished post to the publishing system. It can
run on a server with nobody watching, or as a studio where a person stamps every post. When a
post cannot be made safely it is skipped, with the reasons, rather than shipped worse.

Built for and used by [Carbarn](https://www.carbarn.ie).

`Node.js 22+` · `Chrome over the DevTools protocol` · `ONNX Runtime (YOLOv9 plate detector)` · `Gemini structured vision` · `JSON Schema hand-off` · `node:test`

<p align="center">
  <img src="docs/assets/studio.png" alt="The Barnstorm studio: a Land Cruiser lot card in a Facebook frame, with the checks that must pass before approval" width="100%">
</p>

---

## Table of contents

- [The idea](#the-idea)
- [How a post is made](#how-a-post-is-made)
- [What is under the hood](#what-is-under-the-hood)
- [Two ways to run it](#two-ways-to-run-it)
- [Quick start](#quick-start)
- [Tests](#tests)
- [Project layout](#project-layout)
- [Documentation](#documentation)
- [Status](#status)
- [Licence](#licence)

---

## The idea

Posting by hand for five Pages means, every day, for every Page: pick a category it has not shown
lately, find live lots on that country's site that fit, open each one, find a photo that is not
soft, watermarked or showing a plate, blur what needs blurring, place it in the brand template
twice (square for Facebook, 3:4 for Instagram), write a caption whose price, mileage and grade
match the listing, remember the country's import rules (the US 25-year rule, Cyprus's five-year
limit, SVA and JEVIC for Malta), and check none of the cars has sold by the time it goes out.

Barnstorm does all of it as one pipeline with gates. Every gate can say no: a photo it is unsure
about is refused, a caption with a figure it cannot trace is refused, a lot that has sold since
the build retracts the package. A slot with nothing safe to post is skipped, and the reasons are
recorded. Nothing is filled in with something worse.

## How a post is made

```
Research → Plan → Select → Generate → Optimise → Validate → Package → Hand off → Learn
   │         │       │         │           │          │          │          │         │
 counts   autoplan  pick +   cards +    caption     autoqa    handoff    outbox    learning
 & stock  (weekly)  photo    render     engine      gates     manifest   events    (metrics
 lists              pipeline                                                        inbox)
```

One **autopilot** loop owns time. Every minute it works out what is due, runs it as a durable job
and records the outcome:

1. **Plan** the current and next week for every Page, if there is no plan yet.
2. **Build** each slot inside its build window (30 to 4 hours before it posts). Auction lots
   change daily, so building earlier fails and building later leaves no time to recover.
3. **Revalidate** each ready package 3 hours before it posts: every lot is re-read, and a car that
   has sold or changed retracts the package.
4. **Ingest** acknowledgements and engagement figures from the publisher, hourly.

Building one slot walks a recovery ladder: up to four ranked options for the slot, a topic
fallback for each (live lots, then a single lot, then an information post on own photos), up to
twelve candidate lots, and the best photo of each. The first option that passes every gate is
approved, packaged and handed off. If none does, the job is skipped with the reason for each
attempt.

## What is under the hood

**A durable, idempotent scheduler.** Jobs are keyed by idempotency key (`build:<slotId>`), carry a
20-minute lease, retry with backoff (15, then 60 minutes) up to a cap, and end in a terminal state
that a restart never repeats. A lock file with a heartbeat keeps a second process from running
cycles. A slot whose window closed while the server was down is recorded as missed, never built
late. The hand-off package carries the same key, so a repeated build writes the same revision.

**Time zones that matter.** Each Page posts at its own local time. Auctions close on Japan's
calendar, so a post must land at least three hours before 09:00 in Tokyo on its first lot's auction
day. That is why the US Page posts at noon in New York and not in the evening.

**A planner that judges by the cars, not the label.** The weekly plan is a constraint optimiser:
no vehicle category repeats on a Page within seven days, judged by the facets of the actual cars
(body, powertrain, gearbox) rather than the theme's name, two Pages never share a theme on the
same day, and every choice comes with its explanation.

**A photo pipeline that refuses when unsure.** Per photo: a rights gate (auction-house
watermarks), measured quality (focus, motion blur, compression blockiness, exposure), view
classification, then privacy. Number plates and VINs are found by two detectors, a local YOLOv9
model on ONNX Runtime and Gemini structured vision, blurred into the picture, and the result is
checked again.

**Generative fill with a guarantee.** For Instagram's 3:4 frame, Gemini draws the showroom above
and below the photo. Barnstorm checks that Gemini left the photo where it was, then draws the
original photo back over the middle, so the car itself is never AI-made. A post whose fill could
not be drawn is held and retried every 30 minutes, never handed off with plain bands.

**Captions it can prove.** Candidates are written from angles, then filtered by hard gates: every
number must trace to the listing, banned words block approval ("best", "guaranteed", "no hidden
costs"), and each market's rules apply. An optional Claude rewrite is refused if it changes a
number, drops a link or a hashtag, or uses a banned word.

**One npm dependency.** Pictures are HTML and CSS templates rendered by the installed Chrome,
driven directly over the DevTools protocol, with no Playwright or Puppeteer. The only package is
`onnxruntime-node`, for the plate detector, whose model is downloaded and checksum-checked.

**A versioned hand-off contract.** Each finished post is an outbox package with a JSON Schema
manifest (`docs/schemas/handoff-manifest.v1.json`), validated before it is written. The publisher
(another developer's system) acknowledges packages and reports engagement through an inbox.
[`llms.txt`](llms.txt) states the whole contract in one file for that team and their tools.

**Learning within bounds.** Engagement observations become shrunk effect estimates with a cap on
how far they can move the plan, snapshotted after every refit, so one viral post cannot take over
the rotation.

## Two ways to run it

**On a server, with nobody watching.** `node scripts/autopilot.js daemon` runs the autopilot and
the web UI together. It ships with a `Dockerfile` and a systemd unit (`deploy/barnstorm.service`).

| Command | What it does |
|---|---|
| `node scripts/autopilot.js status` | What it made, what it skipped and why, the day's Gemini spend |
| `node scripts/autopilot.js run-once` | One cycle now |
| `node scripts/autopilot.js plan 2026-11-23` | Preview a week's plan (nothing saved) |
| `node scripts/autopilot.js build 2026-11-23-ie-mon` | Build one slot now |

**As a studio, by hand.** `start.cmd` on Windows opens the app at `http://localhost:5317`. Feeds
shows each Page as its Instagram grid before the posts exist; the studio shows a post inside real
Facebook and Instagram frames, with every check that must pass before the approval stamp.

<p align="center">
  <img src="docs/assets/feeds.png" alt="Feeds: the United Kingdom Page's planned grid, what is up next and the rotation" width="100%">
</p>

## Quick start

Needs Node.js 22 or newer and Chrome or Chromium installed (or `CE_BROWSER` pointing at one).

```bash
git clone https://github.com/JimmYCHUU/Barnstorm.git
cd Barnstorm
npm ci
npm run fetch-models   # the plate detector, 7.8 MB, checksum-checked
npm start              # http://localhost:5317
```

| Key | Needed for |
|---|---|
| `GEMINI_API_KEY` | Photo inspection, plate checks, sharpening and the Instagram fill. The autopilot holds posts with lot cards without it |
| `ANTHROPIC_API_KEY` | Optional: Claude-written caption candidates, which pass the same checks |

On a server the keys live in `/etc/barnstorm.env` (see `deploy/barnstorm.env.example`); on a PC,
in the app's Settings, saved outside the project folder.

## Tests

```bash
npm test
```

448 tests on Node's built-in runner: browser smoke tests of every screen, the planner's
simulations, the photo pipeline, the caption gates, the autopilot's job states and cycle, the
recovery ladder, and the hand-off schema. Network services are stubbed, so the suite needs no keys.

`npm run check-private` checks every file git would publish for the data folder, secrets files and
token-shaped text. The pre-push hook (`git config core.hooksPath .githooks`, once) runs it and the
tests, and stops the push if either fails.

## Project layout

```
barnstorm/
├── server.js                    the web app and its API
├── lib/
│   ├── autopilot/               the minute loop: cycle, scheduler, durable jobs, autobuild, budget meter
│   ├── autoplan.js · planner.js the weekly constraint optimiser, and the manual planner
│   ├── pick.js · topics/        choosing lots; live lots, lot spotlight, stock car, how it works, market fact
│   ├── vision/                  photo quality, view, plates (YOLOv9 + Gemini), redaction, the photo pipeline
│   ├── text/                    caption engine, hooks, case rules, word rules
│   ├── render.js · chrome.js    HTML templates drawn by Chrome over the DevTools protocol
│   ├── qa.js · autoqa.js        the gates, and the automatic approval decision
│   ├── handoff/                 outbox packages, manifest, schema validation, inbox
│   ├── learning/                observations and the bounded model
│   ├── providers/               Gemini and Claude, plain fetch, no SDK
│   └── sources/carbarn.js       the live site data
├── templates/                   lot card and info card, HTML and CSS
├── ui/                          the studio: Feeds, Plan, Posts, Publish, Learn, Settings
├── config/                      markets, schedule, strategy, taxonomy, quality, privacy, hand-off
├── scripts/                     autopilot CLI, model download, live source checks, private-data check
├── deploy/                      systemd unit and environment example
├── docs/                        the manual, PRD, architecture, QA, privacy, schemas, a sample package
└── test/                        448 tests
```

## Documentation

| Document | What it covers |
|---|---|
| [The manual](docs/MANUAL.md) | Running Barnstorm day to day, on a server or by hand |
| [PRD](docs/PRD.md) | Who it is for and what it must do |
| [Automation architecture](docs/AUTOMATION_ARCHITECTURE.md) | Components, time model, job model, the cycle, building a slot |
| [Automated QA](docs/AUTOMATED_QA.md) | Every gate and the approval decision |
| [Image quality and privacy](docs/IMAGE_QUALITY_AND_PRIVACY.md) | The photo pipeline, plate detection and redaction |
| [Caption intelligence](docs/CAPTION_INTELLIGENCE.md) | How captions are written, checked and chosen |
| [Content rotation](docs/CONTENT_ROTATION_STRATEGY.md) | The planner's rules |
| [Learning strategy](docs/LEARNING_STRATEGY.md) | What it learns from engagement, and the limits |
| [Publisher integration](docs/PUBLISHER_INTEGRATION.md) | The hand-off contract for the publishing system |
| [TDD strategy](docs/TDD_STRATEGY.md) | How it is tested |
| [DESIGN.md](DESIGN.md) · [PRODUCT.md](PRODUCT.md) | The interface design |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |

## Status

Version 2.0 (10 November 2026) plans, builds, checks and hands off posts on its own; 1.0
(2 November 2026) was the studio, with a person stamping every post. Both modes are in use. Known
limits:

- Carbarn's stock photo server mixes auction shots with its own yard photos, so a stock post's
  first picture can be an interior. QA asks for a look.
- The sites sometimes show 1,000 km as a placeholder on older cars. QA flags those.
- Engagement comes back only through the publisher's inbox; Barnstorm does not read Meta itself.

## Licence

All rights reserved. The code is published to be read and referred to; see [LICENSE](LICENSE).
The Carbarn name and mark belong to the business they refer to. The fonts in `assets/fonts` keep
their own licence: see [assets/fonts/LICENSE.md](assets/fonts/LICENSE.md).
