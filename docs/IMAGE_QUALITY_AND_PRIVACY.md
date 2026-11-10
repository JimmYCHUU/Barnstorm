# Image quality, privacy, authenticity and rights

Status: implemented and calibrated 10 Nov 2026. Code: `lib/vision/pixels.js`, `quality.js`, `inspect.js`, `plates.js`,
`redact.js`, `similarity.js`, `photo-pipeline.js`, `lib/providers/gemini-json.js`. Config: `config/quality.json`,
`config/privacy.json`, `config/photos.json`. Tests: `quality.test.js` (11), `plates.test.js` (5), `inspect.test.js` (8),
`redact.test.js` (19), `photo-pipeline.test.js` (11), `similarity-meter.test.js`.

## 1. The photo pipeline

Every photo the autopilot wants to use goes through `preparePhoto`, cheapest gate first, and is either returned with its
evidence or rejected with a reason. The slot builder then tries the next photo of the car, the next car, or the next option.

```
download (cache, once)
 → quality: measured locally, free                          fail → "below the quality bar: Out of focus: sharpness 18 (needs 24.8)"
 → auction label: local detector (auction photos)            fail → "auction label in the top right corner"
 → inspection: one Gemini call (cached per photo)            error → rejected (fail closed)
 → rights: watermark present on an auction photo             fail → "auction-house watermark ("JU 愛知"): skipped by rule"
 → role: hero/info must be an exterior view of the whole car fail → "shows the interior, not the outside of the car"
 → privacy: detect (local + Gemini) → redact → verify       fail → "plates: …"
 → optional sharpening (Gemini), kept only if verified       fail → the redacted original is kept, with a note
```

The photo the card uses is the **redacted file** (`photo.file`); the download (`photo.raw`) is never rendered, never sent to
a generative model, never exported.

## 2. Quality: measured, not guessed

Resolution is not quality, and Gemini's own quality notes proved unreliable (it called a well-lit photo "too dark"). So
quality is measured locally with classical metrics, each taken with the photo scaled to 640 px on its longest side so one
threshold fits every photo size (`measure`, `judge`):

| Metric | What it catches | Threshold | Basis |
|---|---|---|---|
| Laplacian variance (`sharpness`) | out of focus | ≥ 24.8 | midway (log) between the lowest original (106) and the highest 4 px blur (5.8) |
| Gradient anisotropy | motion blur (detail smeared one way) | ≤ 4.0 | between originals' 98th percentile (3.39) and motion's 2nd (4.72) |
| 8×8 block-edge ratio | heavy JPEG compression | ≤ 1.84 | between the highest original (1.59) and the lowest q0.05 copy (2.13) |
| Mean luma | too dark | ≥ 49.8 | between the lowest original (64.4) and the highest darkened copy (38.5) |
| Native width | too little detail | ≥ 640 px | guard |
| Mean luma, clipping, contrast | overexposed, crushed, flat | ≤ 235, ≤ 25% black, ≤ 30% white, contrast ≥ 20 | guards |
| Tenengrad | second focus measure | measured, not gated | overlaps blurred copies |

A photo passes only when every check holds; the 0–100 `score` (weighted geometric mean) ranks photos. Results are cached
beside the photo as `*.quality-v1.json` (metrics only, so a recalibration applies without decoding again).

**Calibration** (`node scripts/calibrate-quality.js`, 10 Nov 2026, 70 real cached auction photos, 38 at 640×480 and 32 at
1024×768):

| Set | Pass | Main reason when failing |
|---|---|---|
| Originals | 100% | — |
| Blur 2 px (mild) | 7.1% | out of focus |
| Blur 4 px | 0% | out of focus |
| Motion 15 px | 1.4% | motion blur |
| JPEG quality 0.05 | 0% | blocky |
| Darkened to 25% | 0% | too dark |

Known limits: the motion-blur margin is thin (real photos reach 3.74 against 4.0); there were no large Carbarn yard photos
in the corpus yet, so recalibrate once some are cached; blockiness is not measured for widths whose 8 px grid falls between
pixels at 640 (800, 1600 wide).

**Sharpening never rescues a photo.** A photo must pass on its own. Gemini sharpening (photos under 1000 px, `photos.json`)
is cosmetic and is kept only when the sharpened photo has structural similarity (SSIM, 256 px) ≥ 0.8 with the redacted
original *and* the plate verifier still finds nothing readable; otherwise the original is used and the reason recorded.

## 3. View and framing

The Gemini inspection (`inspectPhoto`, model `gemini-3.8-flash`, structured JSON, temperature 0) classifies the view
(exterior front/rear three-quarter, side, front, rear; interior; engine; detail; document; no car) and whether the whole car
is in frame. The hero of a vehicle post and an info card's photo must be an exterior view of the whole car; stock gallery
cards may show the interior; documents, engine bays and photos with no car are never used. This replaces the old
"check that card 1 shows the outside of the car" warning for stock posts, whose yard photos are unsorted.

## 4. Number plates and VINs

**Two independent detectors**, then redaction, then **verification by both**:

1. **Local detector**: YOLOv9-t plate model (open-image-models, MIT; `models/yolo-v9-t-640-license-plates-end2end.onnx`,
   SHA-256 pinned, fetched by `npm run fetch-models`) in onnxruntime-node, letterboxed to 640 in Chrome. Threshold 0.15
   (kept low: extra redaction is cheap). ~350 ms a photo with the page.
2. **Gemini inspection**: every plate on any vehicle, masked, blurred, partly hidden or angled, with readability; VIN, chassis
   or frame-number plates. Missing fields are read cautiously (a plate is readable unless stated otherwise).
3. **Regions**: the union of both detectors' boxes, padded (20% horizontally, 35% vertically, ≥ 6 px — enough to cover a plate
   seen at an angle) and merged.
4. **Redaction** into a new file (`*.redacted-<hash>.jpg`): true block averages (pixelation), a 6 px blur and a 2 px fade inside
   each region, so characters are gone but the photo still looks clean. Pixels outside the regions are unchanged apart from
   JPEG re-encoding (PSNR 48–57 dB on the live check).
5. **Verification** on the redacted file: the local detector (threshold 0.35) must find nothing that is not ≥ 90% inside a
   region, and a separate Gemini prompt must answer that no plate or VIN character can be read.
6. One escalation: regions grown ×1.5 plus anything uncovered, redacted again **from the original**, verified again.
7. Anything else fails closed: a detector error, a verifier error, a second failed verification, an unreadable file, a size
   mismatch (EXIF-rotated photos are refused). A redaction that failed its check is deleted.

**No detection is never proof by itself.** A photo goes untouched only when the local model finds nothing *and* Gemini
explicitly lists no plates and no VIN; that agreement is recorded in the evidence.

Redaction happens **before** anything else uses the photo: sharpening and the Instagram hall are sent the redacted file, the
card renders it, and the 4:5 and 3:4 exports derive from it, so privacy survives every transformation.

**Live check** (`node scripts/check-privacy.js`, 6 real photos, 11 Gemini calls, ≈ US$0.02): an auction-masked plate, a
readable plate ("87-71"), an empty plate bracket, an empty plate holder, a blurred plate and a car with no plate. All five
with plates or holders were redacted in one round and verified; the "87-71" plate was gone at 3× zoom; the car with no plate
was left untouched because both detectors agreed.

## 5. Image rights (Jim, 10 Nov 2026)

"Skip those photos which has the watermark of auction house."

- **Carbarn's own yard photos** (stock server `amazonaws.com/nichibo/`, yard sizes) are rights-safe.
- **Auction photos** are used only when the local label detector finds no auction label at the top edge **and** Gemini
  reports no watermark, logo, stamp, label or text overlay added by an auction house or photo provider. The decision uses
  `watermark.present`, never the box (Gemini's box can cover only part of a two-part mark). If Gemini cannot be reached,
  auction photos are not used.
- Excluded auction houses (`USS`) stay excluded.
- Watermarks are **never removed**; the sharpening prompt keeps them; a watermarked photo is skipped, not cleaned.
- Every exported image carries its provenance in the manifest: source, source URL, auction house, the watermark check result
  and which checks made it.

Using unmarked auction photos is Carbarn's business decision; the auction houses' reposting rules still apply to them.

## 6. Authenticity

Cards stay coded templates around real photos. Gemini never draws the car: sharpening must keep the same photo (SSIM gate,
shape gate, size gate), and the Instagram hall is drawn around the photo and then covered by the original photo again
(placement check, `lib/extend.js`). No text, price, plate or logo is ever generated.

## 7. Costs and caching

| Step | Calls | Cached |
|---|---|---|
| Quality | none (local) | `*.quality-v1.json` |
| Label | none (local) | — |
| Inspection | 1 Gemini per photo tried | `*.inspect-<hash>.json` |
| Verification | 1 Gemini per redaction round | `*.verify-<hash>.json` |
| Sharpening | 1 Gemini image call per soft photo (≈ US$0.05) | beside the photo |
| Hall | 1 Gemini image call per lot photo (≈ US$0.05) | beside the photo, refusals too |

Slot and daily budgets (`config/autopilot.json`) cap the calls; a spent budget stops the slot rather than skipping a check.
