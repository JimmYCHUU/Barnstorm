// Downloads the models Barnstorm runs on this machine into models/ and checks each against its pinned SHA-256
// (config/privacy.json: local.model, local.url, local.sha256). Safe to run again: a file already there and correct is
// left alone; a wrong or broken one is replaced. Nothing is saved unless its checksum matches.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readConfig } from '../lib/config.js';
import { projectRoot } from '../lib/store.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export function modelList(cfg = readConfig('privacy.json'), root = projectRoot()) {
  return [{ name: `number-plate detector (${cfg.local.licence || 'see its source'})`, file: path.resolve(root, cfg.local.model), url: cfg.local.url, sha256: cfg.local.sha256 }];
}

export async function fetchModel({ name, file, url, sha256: want }, { fetchFn = fetch, log = console.log } = {}) {
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === want) {
    log(`ok    ${name}: ${path.basename(file)} is there and its checksum matches.`);
    return { file, fetched: false };
  }
  log(`fetch ${name}: ${url}`);
  const res = await fetchFn(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`${name}: download failed, HTTP ${res.status}.`);
  const buf = Buffer.from(await res.arrayBuffer()), got = sha256(buf);
  if (got !== want) throw new Error(`${name}: the download's SHA-256 is ${got}, not the pinned ${want}. Nothing was saved.`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.part`, buf);
  fs.renameSync(`${file}.part`, file);
  log(`ok    ${name}: saved ${path.basename(file)} (${(buf.length / 1e6).toFixed(1)} MB), checksum matches.`);
  return { file, fetched: true };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  let failed = 0;
  for (const m of modelList()) {
    try { await fetchModel(m); } catch (e) { failed++; console.error(`FAIL  ${e.message}`); }
  }
  process.exit(failed ? 1 : 0);
}
