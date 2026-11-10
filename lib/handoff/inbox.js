// The publisher reports back by dropping JSON files into the inbox (docs/PUBLISHER_INTEGRATION.md):
//   <inbox>/acks/*.json      what happened to a package on a platform (docs/schemas/handoff-ack.v1.json)
//   <inbox>/metrics/*.json   engagement figures for a published post (docs/schemas/handoff-metrics.v1.json)
// A file holds one record or an array. readInbox() checks each file, keeps its new records in <data>/handoff/acks.jsonl and
// metrics.jsonl (a record kept once is never kept twice), and moves the file to processed/<yyyy-mm-dd>/, or, when anything in
// it is wrong, to rejected/ with an .errors.txt beside it. A file whose name starts with "." or does not end in ".json" is
// still being written and is left alone.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as store from '../store.js';
import { validate } from './schema.js';
import { handoffConfig, readManifest, writeAtomic } from './outbox.js';

const fromConfig = (p) => (p ? path.resolve(store.projectRoot(), p) : null);
export const inboxRoot = () => process.env.BARNSTORM_INBOX || fromConfig(handoffConfig().inbox) || path.join(store.dataDir(), 'inbox');
export const ledgerFile = (kind) => path.join(store.dataDir(), 'handoff', `${kind}.jsonl`);

// What makes two records the same: an ack is the same event reported again; metrics are one reading per post, platform and time.
const KINDS = {
  acks: { schema: 'ack', key: (r) => JSON.stringify([r.post_id, r.revision, r.platform, r.status, r.remote_id ?? null, r.published_at ?? null, r.error ?? null]) },
  metrics: { schema: 'metrics', key: (r) => JSON.stringify([r.post_id, r.platform, Date.parse(r.collected_at)]) },
};

// kind: 'acks' | 'metrics'; value: one record or an array. Checks the schema and that each record is about a package we wrote.
export function checkRecords(kind, value) {
  const k = KINDS[kind];
  if (!k) throw new Error(`Unknown inbox kind "${kind}"`);
  const list = Array.isArray(value), records = list ? value : [value], errors = [];
  if (!records.length) errors.push('There are no records');
  records.forEach((r, i) => {
    const at = list ? `[${i}] ` : '';
    const v = validate(k.schema, r);
    if (!v.valid) { errors.push(...v.errors.map((e) => `${at}${e}`)); return; }
    const m = readManifest(r.post_id);
    if (!m) errors.push(`${at}post_id: there is no handoff package "${r.post_id}"`);
    else if (kind === 'acks' && r.idempotency_key !== m.idempotency_key) errors.push(`${at}idempotency_key: does not match the package's (${m.idempotency_key})`);
    else if (r.revision != null && r.revision > m.revision) errors.push(`${at}revision: package "${r.post_id}" has no revision ${r.revision} (the latest is ${m.revision})`);
  });
  return { records, errors };
}

// The HTTP mirror's way in: the same file a publisher would drop, written atomically. Returns its path inside the inbox.
export function dropRecords(kind, records) {
  if (!KINDS[kind]) throw new Error(`Unknown inbox kind "${kind}"`);
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.json`;
  writeAtomic(path.join(inboxRoot(), kind, name), `${JSON.stringify(records.length === 1 ? records[0] : records, null, 2)}\n`);
  return `${kind}/${name}`;
}

function keysIn(kind) {
  const file = ledgerFile(kind), keys = new Set();
  if (!fs.existsSync(file)) return keys;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { keys.add(KINDS[kind].key(JSON.parse(line))); } catch { /* a torn last line: ignore it */ }
  }
  return keys;
}

// Move a file into dir, adding -2, -3... when a file of that name is already there.
function moveInto(file, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(file), base = path.basename(file, ext);
  let to = path.join(dir, `${base}${ext}`);
  for (let n = 2; fs.existsSync(to); n++) to = path.join(dir, `${base}-${n}${ext}`);
  fs.renameSync(file, to);
  return to;
}

// deps: { now?() -> Date }. Returns the records newly kept, the files rejected and how many records were already kept.
export function readInbox(deps = {}) {
  const now = deps.now ? deps.now() : new Date(), day = now.toISOString().slice(0, 10), root = inboxRoot();
  const out = { acks: [], metrics: [], rejected: [], duplicates: 0 };
  for (const kind of Object.keys(KINDS)) {
    const dir = path.join(root, kind);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort();
    if (!files.length) continue;
    const seen = keysIn(kind);
    for (const name of files) {
      const file = path.join(dir, name);
      let checked;
      try { checked = checkRecords(kind, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { checked = { records: [], errors: [`Not valid JSON: ${e.message}`] }; }
      if (checked.errors.length) {
        const to = moveInto(file, path.join(root, 'rejected'));
        fs.writeFileSync(`${to}.errors.txt`, `${kind}/${name} was rejected on ${now.toISOString()}:\n${checked.errors.map((e) => `- ${e}`).join('\n')}\n`);
        out.rejected.push({ kind, file: name, errors: checked.errors, movedTo: path.relative(root, to).split(path.sep).join('/') });
        continue;
      }
      const fresh = [];
      for (const r of checked.records) {
        const key = KINDS[kind].key(r);
        if (seen.has(key)) { out.duplicates++; continue; }
        seen.add(key);
        fresh.push({ ...r, received_at: now.toISOString(), source_file: `${kind}/${name}` });
      }
      // Kept before the file moves: a crash in between only means the file is read again, and its records are then duplicates.
      if (fresh.length) {
        fs.mkdirSync(path.dirname(ledgerFile(kind)), { recursive: true });
        fs.appendFileSync(ledgerFile(kind), fresh.map((r) => `${JSON.stringify(r)}\n`).join(''));
      }
      moveInto(file, path.join(root, 'processed', day));
      out[kind].push(...fresh);
    }
  }
  return out;
}
