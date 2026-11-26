# Changelog

All notable changes to Barnstorm. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow `MAJOR.MINOR.PATCH`.

## [Unreleased]

### Added
- **The car's price range on the lot card.** At the right of the name row, where Jim's template had its price: the range the
  website gives for that exact variant ("Japan auction sold prices", recent sales), converted at the site's own rate into
  the Page's currency and rounded to 100, under the label "Recently Sold In Japan" so it never reads as the price in the
  buyer's country. QA checks it against the listing; a range that moves on the site later is a warning to rebuild; a car
  the site has no sales for shows none. The alt text reads it out. (Jim, 10 Nov 2026: "A price range should be in the
  picture. For that specific vehicle. You can get the price range from our website.")
- **`llms.txt`** at the root: the handoff contract in one file for the publishing system's developers and the AI tools
  they use to integrate Barnstorm, with links to the full guide, the schemas and the sample package.

### Changed
- **The autopilot holds a post with navy bands on Instagram.** It is never handed off with them. When Gemini is off (no
  `GEMINI_API_KEY`) or could not draw a hall this time, the post waits as a draft (`instagram-hall` says `hold`, the
  slot's note says `Held: …`, the job is `held`), and every 30 minutes (`holdRetryMinutes`) Gemini is asked again for the
  missing halls only. Cards that got one are drawn again; when every hall is drawn the post goes through the gates and is
  handed off. Holding never uses up a retry. If the build window closes first, the slot is skipped and the post set aside.
  A photo whose hall was refused fails the post instead, and the slot's next option is tried. (Jim, 11 Nov 2026: "should
  hold".)
- **Navy bands on Instagram are never silent.** When Gemini does not draw the hall (no `GEMINI_API_KEY` on the machine,
  a refusal, an auction label), the post says so with the fix, every post gets an `instagram-hall` check naming the cards and
  the reason, `node scripts/autopilot.js status` reports it, and the autopilot warns
  when it starts. The server's key lives in `/etc/barnstorm.env`, not in a PC's Settings. (Jim, 11 Nov 2026: "why the
  instagram posts are not following content aware fill, why it's following the dark background".)
- **Facebook shows the whole car too.** The square card no longer zooms the photo in to fill its 1080x900 area (which
  cut 60 px off each side, the bumper and tail of a tightly framed car). The whole photo shows: on Gemini's hall, in the
  middle, or on the bar under a navy band that holds the logo. The bar is unchanged. Lot cards drop the crop and zoom
  controls. (Jim, 10 Nov 2026: "the vehicle is being cutted out. for the facebook post".)
- **Photos as they are.** The brightness and contrast lift on every photo is gone: on bright auction halls it
  washed the wall out to white (16% of the Alphard photo near-white became 23%). (Jim, 10 Nov 2026: "why the pictures are
  so bright, I mean it looks too much whitish".)
- **No free content-aware fill on Instagram.** It held on a plain wall and broke into smears on anything else. Instagram
  now has Gemini's drawn hall, the car in the middle, or plain Carbarn navy bands when there is none (no key, a refusal, an
  auction label at the top edge). `templates/fill.js` is now `templates/label.js`, just the auction-label check. (Jim, 10 Nov
  2026: "the content aware fill seems so bad".)
- **One npm package instead of three.** Pictures are drawn by the installed Chrome driven directly over the DevTools
  Protocol (`lib/chrome.js`, Node's own WebSocket), so `playwright-core` is gone, from the tests too (they drive Chrome
  through the same controller, `test/helpers/page.js`). The optional Claude caption polish is one plain request to the Messages
  API, so `@anthropic-ai/sdk` is gone. The only runtime package left is `onnxruntime-node`, the number-plate detector.
  The Docker image is now Node plus Debian's Chromium; `start.cmd` installs only what Barnstorm runs and fetches the plate
  model. (Jim, 10 Nov 2026: "find alternative solution not to be depended".)

### Fixed
- **The handoff mirror sends raw files.** `GET /api/handoff/packages/<id>/files/<path>` now streams the file's bytes with
  its content type and an `x-content-sha256` header (it answered base64 JSON before); the guide says so.

## [2.0.0] - 2026-11-10

### Added
- **Autopilot: Barnstorm now runs on its own.** On a server it plans each week, builds every post the day before it goes
  out, picks the cars, the photos and the caption, checks everything, and hands each finished post to the publishing system
  as a package with a manifest. Nobody has to press a button; the studio and every manual tool still work. (Jim, 10 Nov
  2026: "BARNSTORM — Fully Autonomous Social Media Content Generation Engine".)
- **No category twice in a week, whatever the theme is called.** Every car is classified (body, powertrain, gearbox) and a
  post "claims" what most of its cars are; a Page never repeats a claim within seven days, so a Toyota post full of hybrids
  counts as a hybrid post.
- **Photos are checked by measurement, not by eye.** Sharpness, motion blur, compression and exposure are measured; Gemini
  says whether a photo shows the outside of the whole car; auction photos with an auction-house watermark or label are
  skipped (Jim, 10 Nov 2026: "Skip those photos which has the watermark of auction house").
- **Number plates are found and blurred automatically.** A local plate detector and Gemini both look; everything either
  finds is blurred into the photo before anything else uses it; both check the result; a photo they are unsure about is not
  used.
- **The caption is chosen automatically.** Several captions are written from the car's facts for different angles (family
  space, efficiency, 4x4, enthusiast…), checked, scored for the market and the cars, and the best one is kept with the reason.
- **Handoff packages** in the outbox: square pictures for Facebook, 4:5 and 3:4 pictures for Instagram, both captions, a
  versioned `manifest.json` with checksums, provenance and the validation record; revisions and retractions; acks and
  engagement metrics come back through the inbox.
- **Learning from results**, bounded: once the publisher reports engagement, preferences shift a little toward what works;
  rules and checks never change because of it.
- **Server ready:** keys from the environment, Linux Chromium, a Dockerfile and a systemd unit; `node scripts/autopilot.js`
  for `daemon`, `run-once`, `status`, `plan`, `build` and `reset`.

### Changed
- **New lot card, from Jim's template.** The photo fills the top with the white Carbarn wordmark
  of the first cards top right, without a plate. The bar and the hook chip are set in Manrope,
  Carbarn's brand font, as in the template. The Carbarn Blue bar below holds the car's name, then white GRADE and mileage
  chips, with the auction day ("Live Auction · Thu 5 Nov") or "In Stock In Japan" on the right.
  The bar keeps the template's thin size; the hook sits in a blue chip at the photo's bottom
  left, where the template had its web address. Instagram shows the whole photo in the middle
  in Carbarn navy, with equal bands above (the logo) and below (the hook), so the car is
  never zoomed in to fill the taller picture; a blurred copy looked unprofessional. **Show the whole photo** now works on Facebook
  too, for a car that touches the edges of its photo. The green dot's glow is no longer
  clipped. No price and no web address on any picture: a stock car's
  price is in its caption only. The features line is no longer drawn; it still writes the
  caption. The info cards move their logo to the top
  right too. Posts drawn before show **Redraw with the new design**. (Jim, 2 Nov 2026: "Just
  exclude the price… there should not be website link marked on the image", then "The vehicle
  gets cutts out in the instagram post. Also what about those hooks.")
- **The car is no longer under a shade.** The dark navy shade across the top of every photo is
  gone; a soft shadow hugging the white wordmark's letters keeps it readable instead. The
  stock-gallery cards lose their bottom shade too, and every photo gets a
  light lift in brightness and contrast for flat auction-hall light. (Jim, 2 Nov 2026: "The
  shadow engulfed the vehicle a lot. So a customer might find out this uninteresting".)

### Added
- **Gemini draws the hall around Instagram photos, the car in the middle.** With a Gemini key,
  each lot photo is sent once on a taller canvas (plates blurred) and Gemini draws the wall above
  and the floor below; Barnstorm checks the photo was left in place and draws the original photo
  over the middle, so the car is never Gemini's. A refused result is remembered, so nothing is
  paid for twice; a failure keeps the free fill and says why; each drawn hall is flagged for a
  look. (Jim, 2 Nov 2026: "keep the vehicle in middle section".)
- **Instagram pictures carry the hall on above the car.** The whole photo sits on the bar, and the
  space above it is filled with more of the photo's own wall, the way Photoshop's Content-Aware
  Fill works (PatchMatch): small patches of the photo, matched to what is there, on this
  computer, with no AI. Plates are blurred before anything is copied; a photo with an auction
  label at its top edge keeps navy bands. (Jim, 2 Nov 2026: "expand the background with the
  pixels around it. intelligent fill".)
- **The logo keeps off the car.** Each picture measures how much detail lies under the logo's
  top corners; the logo takes the plain-wall corner, top right unless the car is there, and the
  hook takes the other side. When both top corners are busy (old auction photos print a label in
  each), the logo drops just below them, so an auction house's own mark is never covered.
  **Photo → Logo corner** overrides it. (Jim, 2 Nov 2026: "If the logo ovelaps with the cars body
  or any part then it will reflect the position to oppsite side.")
- **Blur a plate by its four corners.** Draw a blur box now takes four clicks, one on each
  corner of the plate, so the blur follows a plate seen at an angle instead of a straight box
  around it. Right-click takes back the last corner. Older boxes still work. (Jim, 2 Nov 2026:
  "the perspective of the number plate is not straight box".)
- **Redraw with the new design.** A post drawn with an earlier card design says so in the
  studio, with a button that draws every picture again with the same cars, text and photos (and
  rewrites a caption you have not edited). A stamped post goes back to draft for a new stamp.

### Fixed
- **Gemini says why it refused.** A key whose Google project has no billing now gets a plain
  message saying billing must be turned on (Gemini's image models have no free use), instead of
  "over its quota". A real per-minute limit is waited out, as long as Google asks, and tried
  again. (Jim, 2 Nov 2026, of a post where all four photos failed: "Why is this happening.")
- **Captions no longer pick up the pictures' capitals.** "a Toyota Carina ED with alloy Wheels"
  reads "with alloy wheels" again. The capitals are added only when a picture is drawn, so the
  stored text and the captions keep the words as written.
- **A car name a little too long is set smaller instead of failing.** "1995 Mazda Bongo Brawny
  Van V" fits on the Instagram card; a line still too long at 80% of its size is reported.
- **The same warning on several cards is one line.** "Soft photo on cards 1, 2, 3 and 4",
  "Gemini could not sharpen cards 1, 2, 3 and 4".


### Changed
- **R and RA grade cars are never put in a post.** Cars with a repair history are left out of
  live-lot and lot-spotlight posts and out of the swap list. Carbarn's own stock is unaffected.
  (Jim, 2 Nov 2026, after rejecting a post because "This lot is R grade": "r should be skipped".)
- **Every word on the pictures starts with a capital.** The hook, the features line and an info
  card's title: "Room For Seven", "Pocket-Sized 4x4", "4WD · 5-Speed Manual · Keyless Entry". What
  you type in the Text tab follows the same rule. Short forms, numbers and km are unchanged;
  body text and captions stay in sentences. (Jim, 2 Nov 2026: "Every words first letter should be
  capital letter.")

### Added
- **Rebuild, change or remove a built post on the Plan.** Rebuild builds the day again with the
  same theme and other cars. Change rebuilds it with another topic, theme or date. Remove takes
  the post off so the day can be built again. The new post is built before the old one comes off,
  so a failed rebuild leaves things as they were. Published posts stay. (Jim, 2 Nov 2026: "There
  should be option to remove this lot. and re generate with same or different category".)
- **A rejected post frees its day.** Rejecting a post in the studio puts its Plan slot back to
  planned, with the reason in a note, and the next build skips its cars. Before, a rejected post
  kept the slot, and Build only reopened it.
- **Soft photos are sharpened with Gemini.** With a Gemini API key saved in Settings → Connections,
  every listing photo narrower than 1000 px is sent to Google's Gemini when a post is built and
  comes back as a sharper 2K version (about US$0.05 a photo). Gemini is told to change nothing
  about the car, keep all text and logos including watermarks, and keep blurred plates blurred.
  Every sharpened photo is flagged to compare with the original in the Photo tab, where **Use the
  original** puts it back, and the plates check starts again. A key is checked with Google before
  it is saved. (Jim, 2 Nov 2026: "The pictures for vehicles are a bit low resolution … I want to
  use the gemini for that.")

### Fixed
- **Built posts on the Plan are compact rows.** A small picture beside the theme and status,
  instead of a full-size card that stretched a whole row of the week.
- **The side menu stays in place on long pages.** On Settings, Plan or the studio, scrolling
  used to carry the navy menu away and leave white space under it.

### Changed
- **Feeds is two panels of one height.** The Page and its grid on the left, the picked post on the
  right, with matching header and footer bands, so the edges line up at every window size. The
  five Pages are equal tabs across the full width. Planned posts are dashed placeholders with
  their theme and a Build button instead of grey blocks. Up next and Used lately are gone from
  Feeds: the grid already shows what's coming, and Settings → Rotation shows when each theme was
  last used. (Jim, 2 Nov 2026: "this ui looks broken, no symmetry".)

### Added
- **Hand-made posts open with their pictures and caption.** Picking one shows all its pictures
  and the Caption A from its `caption.md`, with Copy caption and Open folder.

## [1.0.0] - 2026-11-02

### Added
- **Barnstorm, Carbarn's social media agent.** Plans three posts a week for each of the five
  Carbarn Pages (Ireland, United Kingdom, United States, Malta, Cyprus), builds them from the live
  Carbarn sites as branded lot cards, checks every fact, and posts nothing without the approval
  stamp. Every picture is made twice: 1080×1080 for Facebook and 1080×1440 (3:4) for Instagram.
- **Themes that rotate.** Each Page rotates through its site categories and about 25 themes
  (brands, models and filters such as manual, diesel 4x4, grade 5 or eight seats): never-posted
  first, then the longest ago, nothing repeated on a Page within 21 days, and no two Pages on the
  same one on the same day. Hand-made posts count. Settings → Rotation switches any of them off.
- **Page feeds.** Home shows each Page as its Instagram grid before the posts exist: planned posts
  as faded placeholders to build from, built ones with their status, stamped ones with a seal.
- **The studio.** Each post inside real Facebook and Instagram frames, card by card: hooks,
  features, photos, crop, blur boxes, the plates check, two captions, every save a version to
  compare. Approve stays shut until the red checks are fixed, then stamps the post.
- **Publish.** A posting pack for Meta Business Suite, or straight to a connected Page; a rehearsal
  until one is connected.
- **Learn.** Repeated edits and rejections become suggested rules to accept or dismiss.
- **Copy caption everywhere.** On Feeds, in the studio (above the preview, and on each caption
  version) and on Publish. The button says "Copied" for a moment. (Jim, 2 Nov 2026: "Also there's
  no caption copying system available as well.")

### Changed
- **Feeds fills the window.** A tile opens in a panel beside the grid with all its pictures, the
  full caption and what to do next, where a wide screen used to show an empty third. The studio's
  preview is as wide as the picture and the editor takes the rest; on a wide screen the caption has
  its own column. (Jim, 2 Nov 2026: "There is a huge white space in the right side of the panel.")

### Fixed
- **Polish the chosen caption with Claude** did nothing when pressed; it now rewrites the chosen
  caption and checks the result.
