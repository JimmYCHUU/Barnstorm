# Publisher integration: the Barnstorm handoff

Contract version **1.0.0** (10 Nov 2026). Machine-readable schemas: [schemas/handoff-manifest.v1.json](schemas/handoff-manifest.v1.json),
[schemas/handoff-ack.v1.json](schemas/handoff-ack.v1.json), [schemas/handoff-metrics.v1.json](schemas/handoff-metrics.v1.json).
A complete sample package, made from a synthetic post: [samples/handoff/](samples/handoff/) (regenerate it with
`node scripts/sample-handoff.js`).

Barnstorm makes branded picture posts for five Carbarn Pages (Ireland `ie`, United Kingdom `uk`, United States `us`, Malta `mt`,
Cyprus `cy`). It never publishes. Each finished, checked post is handed to your system as a **package**: a folder with the
pictures, the captions and a JSON manifest that says exactly what to post, where and when.

## 1. Who does what

| Barnstorm | Your publisher |
|---|---|
| Plans, builds and checks every post (facts, plates, photo rights, captions, text fit) | Authentication with Upload-Post / Meta, per-Page accounts and tokens |
| Writes a complete package, or nothing: an incomplete post is never handed off | Scheduling, API submission, retries, rate limits |
| Picks the publish time and the last safe time (`not_after_utc`) | Publishing on time, and never after `not_after_utc` |
| Revises or retracts a package when a car is withdrawn or content changes | Following revisions and retractions (replace or cancel what you scheduled) |
| Reads your acks and metrics and learns from them | Reporting what happened (acks) and engagement (metrics) |

Barnstorm owns the content up to the package. Everything after that is yours.

## 2. Where things are

| | Default | Override |
|---|---|---|
| Outbox (you read) | `<data>/outbox` | `BARNSTORM_OUTBOX`, or `outbox` in `config/handoff.json` |
| Inbox (you write) | `<data>/inbox` | `BARNSTORM_INBOX`, or `inbox` in `config/handoff.json` |

`<data>` is `CE_DATA` (default `content-engine/data`). Mount, sync or share the two folders however suits you. Treat the
outbox as read-only; write only into the inbox.

## 3. Folder layout

```
<outbox>/
  events.jsonl                       one line per manifest written, append-only
  index.json                         every package's current state, rewritten atomically
  posts/<post_id>/
    manifest.json                    THE contract; written last, atomically (temp file + rename)
    r1/                              revision 1 (kept when revision 2 arrives)
      facebook/01.png …              1080×1080 PNG, one per card, in posting order
      instagram/01.jpg …             1080×1350 (4:5) JPEG: the 3:4 card trimmed 45 px top and bottom
      instagram-3x4/01.png …         1080×1440 (3:4) PNG originals
      caption-facebook.txt           the exact caption text (also in the manifest)
      caption-instagram.txt
      README.md                      a human summary; the manifest wins if they differ
    r2/ …
```

- `manifest.json` is the only pointer to a revision's files. A revision folder is complete before the manifest names it,
  and it never changes afterwards.
- Ignore anything whose name starts with `.` (staging folders) or ends in `.tmp` (a file being written).
- All paths in a manifest are relative to the package folder, with forward slashes: `r2/instagram/01.jpg`.

## 4. Finding new and changed packages

Use any of these; the first is the cheapest.

1. **Tail `events.jsonl`.** Keep the byte offset you have read up to. Each line is
   `{ "ts", "post_id", "revision", "status", "idempotency_key" }`. For every new line, read
   `posts/<post_id>/manifest.json` and act on **the manifest as it is now** (it may already be newer than the event).
2. **Diff `index.json`.** It lists every package with `post_id`, `revision`, `status`, `content_hash`, `publish_at_utc`,
   `not_after_utc` and the manifest's path. Compare (post_id, revision, status) with what you have handled.
3. **Poll the manifests** in `posts/*/manifest.json`.

A good pattern: tail the events every minute and reconcile against `index.json` at start-up and every hour. Track, per
`post_id`, the highest revision you have handled and its status.

## 5. The manifest in brief

| Field | Meaning |
|---|---|
| `schema`, `schema_version` | `barnstorm.handoff.manifest`, `1.0.0` |
| `post_id` | Barnstorm's id, also the folder name: `2026-11-16-ie-live-lots-hybrid` |
| `idempotency_key` | SHA-256 of `barnstorm\|<market>\|<plannedFor>\|<slot id>`; the same for every revision of the slot |
| `revision` | 1, 2, …: bumps when the pictures, captions or schedule change |
| `content_hash` | Opaque; equal means the pictures and captions are the same |
| `status`, `ready_to_publish`, `status_reason` | `ready` + `true` + `null`, or `retracted` + `false` + why |
| `generated_at` | When this manifest was written |
| `market` | `key`, `page_name` (the Page and Instagram account), `site`, `locale`, `country` (ISO code) |
| `schedule` | `publish_at` (local, with offset), `publish_at_utc`, `timezone`, `local_date`, `not_after_utc` (or null) |
| `content` | `type` (topic), `collection`, `claims`, `angle`, `title` (for your logs, not for posting) |
| `targets[0]` | Facebook: `caption`, `hashtags`, `media` (square PNGs) |
| `targets[1]` | Instagram: `caption`, `hashtags`, `media` (4:5 JPEGs), `media_alternates["3x4"]` (3:4 PNGs) |
| `media[]` | `index` (from 1, posting order), `path`, `mime`, `width`, `height`, `bytes`, `sha256`, `alt_text` |
| `links` | `listing` / `vehicle` / `site` URLs the post is about |
| `vehicles` | One per card showing a car: facts, `card_index`, `image_provenance` (source, watermark check), `privacy` (plates redacted and verified) |
| `validation` | The checks the post passed, with `checked_at` |
| `generation` | `engine: "barnstorm"`, versions, caption choice, plan slot, AI usage |
| `files` | Every file in the revision folder with `bytes` and `sha256` |

Captions already contain their hashtags and links: post `caption` as it is, and never append `hashtags` again. Alt text is
built from the listing facts (year, make, model, grade, auction day) and, since 10 Nov 2026, the price range printed on
the picture ("Recently sold in Japan for €27,900 – €33,900").

## 6. Integrity checks before you submit

1. Parse `manifest.json`. Check `schema` and that `schema_version` starts with `1.`. Optionally validate it with the schema
   (any JSON Schema 2020-12 validator, such as ajv).
2. Only act when `status` is `ready` and `ready_to_publish` is `true`.
3. For every `targets[].media` item: the file exists, its size equals `bytes`, its SHA-256 equals `sha256`. `files` covers
   everything else in the folder.
4. If a check fails, do not publish. Read the manifest again a minute later (a newer revision may have landed). If it still
   fails, send a `failed` ack with the reason.

## 7. Timing

- Publish at `schedule.publish_at_utc`. `publish_at` and `timezone` show the same instant as the Page sees it.
- **Never publish at or after `not_after_utc`.** It is 09:00 in Japan on the earliest auction day: after it, the first car
  may already be sold. If you cannot be sure a post goes out before it (backlog, outage), skip it and send a `skipped` ack.
- If `publish_at_utc` is already past when you first see a ready package: publish now when `not_after_utc` is null or still
  ahead; otherwise skip it with a `skipped` ack.

## 8. Revisions and retractions

| You see | Not yet published | Already published |
|---|---|---|
| New `post_id`, `ready` | Schedule it | n/a |
| Higher `revision`, `ready` | Replace: cancel what you scheduled, submit the new revision | Do not post again; ack `skipped` ("already published as revision N") |
| `retracted` | Cancel; ack `skipped` with the `status_reason` | Leave it up; v1 never asks you to delete a live post |
| `retracted`, later `ready` with a higher revision | Treat as a new revision | Same as above |

A retraction keeps the revision number and changes only `status`, `ready_to_publish`, `status_reason` and `generated_at`.
Revisions only go up.

## 9. Idempotency

- Publish at most once per **(`idempotency_key`, platform)**. The key names the slot (Page, date, slot), so it holds even if
  Barnstorm rebuilt the slot as a new `post_id`.
- Reading the same manifest twice is harmless: `revision` and `content_hash` tell you whether anything changed.
- With Upload-Post, send `Idempotency-Key: <idempotency_key>-<platform>-r<revision>` so a retried request returns the
  existing job instead of making a second one.

## 10. Reporting back: acks and metrics

Drop JSON files into the inbox. A file holds one record or an array. **Write it under a name that starts with `.` or ends
in `.tmp`, then rename it to `<anything>.json`**, so Barnstorm never reads half a file. Barnstorm reads the inbox (hourly
in autopilot), keeps new records, and moves each file to `processed/<yyyy-mm-dd>/`, or to `rejected/` with a
`<name>.errors.txt` beside it if anything in the file is wrong. Watch `rejected/`.

**Acks**: `<inbox>/acks/*.json`, one per platform per event ([schema](schemas/handoff-ack.v1.json)).

| Field | |
|---|---|
| `post_id`, `idempotency_key`, `revision` | Copied from the manifest you acted on |
| `platform` | `facebook` or `instagram` |
| `status` | `scheduled` (accepted for later), `published` (live), `failed` (gave up), `skipped` (deliberately not posted) |
| `remote_id` | Required for `scheduled` (the job id) and `published` (the platform's post id) |
| `published_at` | Required for `published`; for `scheduled`, when it is due |
| `url` | Permalink of the live post (optional) |
| `error` | Required for `failed` and `skipped`: why |
| `extra` | Anything else you want kept (not interpreted) |

**Metrics**: `<inbox>/metrics/*.json` ([schema](schemas/handoff-metrics.v1.json)): `post_id`, `platform`, `collected_at`,
`likes`, `comments`, `shares`, `saves`, `clicks` (required; `null` when the platform does not report one, such as saves on
Facebook), optional `reach`, `impressions`, `revision`, `remote_id`, `extra`. Counts are lifetime totals at `collected_at`.
Send a reading at about 24 hours, 72 hours and 7 days after publishing. A reading is identified by post, platform and
`collected_at`; sending it again is ignored.

Barnstorm rejects records for a `post_id` it has no package for, an `idempotency_key` that does not match the package, or a
revision it never wrote. Examples: [samples/handoff/inbox-examples/](samples/handoff/inbox-examples/).

## 11. HTTP mirror (optional)

The folders are the contract; the Barnstorm server also mirrors them.

| Route | |
|---|---|
| `GET /api/handoff/packages?status=ready\|retracted\|all&since=<ISO time>` | `{ packages: [...] }`, the `index.json` entries; `since` keeps manifests written since then |
| `GET /api/handoff/packages/<post_id>` | The manifest |
| `GET /api/handoff/packages/<post_id>/files/<path>` | One file of that package, e.g. `r1/instagram/01.jpg`; nothing outside it |
| `POST /api/handoff/acks` | One ack or an array; checked, then dropped into the inbox as a file. `{ accepted, file }`, or 400 with `errors` |
| `POST /api/handoff/metrics` | The same for metrics |

**Auth.** When `BARNSTORM_HANDOFF_TOKEN` is set on the Barnstorm server, every route needs
`Authorization: Bearer <token>` (401 otherwise). When it is not set, only requests from the server itself (loopback) are
served (403 otherwise). The server listens on 127.0.0.1 unless `HOST` is set; reach it through an SSH tunnel or set both.

**Files.** The file route streams the file's raw bytes with its `content-type` (`image/png`, `image/jpeg`, `text/plain`…)
and an `x-content-sha256` header. Check the SHA-256 against the manifest before you use the file.

```sh
curl -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:5317/api/handoff/packages?status=ready"
curl -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
  -d @ack.json http://127.0.0.1:5317/api/handoff/acks
```

## 12. Upload-Post mapping

Checked against Upload-Post's documentation on **10 Nov 2026**:
[Upload Photos](https://docs.upload-post.com/api/upload-photo), [Manage Scheduled Posts](https://docs.upload-post.com/api/schedule-posts),
[OpenAPI spec](https://docs.upload-post.com/openapi.json).

Make **one request per platform**, because each platform gets its own pictures:
`POST https://api.upload-post.com/api/upload_photos` (multipart), header `Authorization: Apikey <key>`.

| Upload-Post field | Facebook (from `targets[0]`) | Instagram (from `targets[1]`) |
|---|---|---|
| `user` | Your Upload-Post profile for `market.key` | same |
| `platform[]` | `facebook` | `instagram` |
| `facebook_page_id` | Your Page id for `market.key` (Upload-Post asks for it on every upload) | n/a |
| `photos[]` | `media[]` files in `index` order (1080×1080 PNG) | `media[]` files in `index` order (1080×1350 JPEG) |
| `title` | `caption` | `caption` |
| `facebook_alt_text` / `instagram_alt_text` | JSON array of `media[].alt_text` | same (each ≤ 1,000 characters) |
| `scheduled_date` | `schedule.publish_at_utc` (omit `timezone`: the value is already UTC) | same |
| `external_id` | `post_id` | `post_id` |
| header `Idempotency-Key` | `<idempotency_key>-facebook-r<revision>` | `<idempotency_key>-instagram-r<revision>` |

- A scheduled request answers **202** with a `job_id`: send a `scheduled` ack with `remote_id` = the job id. When it goes
  live, send a `published` ack with the platform's post id and URL.
- A new revision or a retraction: cancel with `DELETE /api/uploadposts/schedule/<job_id>`, then submit the new revision.
  (`PATCH` can change `scheduled_date` and the caption, but never the media; it is refused within 60 seconds of publishing.)
- `scheduled_date` must be in the future (and within 365 days). When `publish_at_utc` has passed but `not_after_utc` has
  not, leave `scheduled_date` out to post now.
- Check on a test Page: Upload-Post's docs say a Facebook caption "is applied only to the first photo" and list
  `description` for "Facebook descriptions". Confirm the caption shows as the post's text before going live.
- The docs state no image limit for Instagram or Facebook posts; Barnstorm never sends more than 10 pictures.

## 13. Versioning

`schema_version` is semantic. Minor versions (1.1.0, …) only add optional fields: do not reject fields you do not know, or
validate with the schema of the manifest's own version. A 2.0.0 contract would come with a new schema file and notice.
