// HTTP mirror of the handoff outbox and inbox, for a publisher that would rather ask than read folders (the folders are the
// contract: docs/PUBLISHER_INTEGRATION.md). With BARNSTORM_HANDOFF_TOKEN set, every route needs "Authorization: Bearer <token>";
// without it only this machine (the loopback address) is served.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { route, HttpError } from './api.js';
import { listPackages, readManifest, packageDir } from './handoff/outbox.js';
import { checkRecords, dropRecords } from './handoff/inbox.js';
import { sha256 } from './handoff/manifest.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

export function authorize(req, env = process.env) {
  const token = env.BARNSTORM_HANDOFF_TOKEN;
  if (token) {
    const given = /^Bearer\s+(\S+)\s*$/i.exec(req.headers?.authorization || '')?.[1];
    // Compared as digests in constant time, so the answer's timing says nothing about the token.
    if (!given || !crypto.timingSafeEqual(digest(given), digest(token))) throw new HttpError(401, 'Send "Authorization: Bearer <token>" with the handoff token.');
    return;
  }
  if (!LOOPBACK.has(req.socket?.remoteAddress)) throw new HttpError(403, 'The handoff is served to other machines only when BARNSTORM_HANDOFF_TOKEN is set.');
}

const STATUSES = ['ready', 'retracted', 'all'];
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8' };

route('GET', '/api/handoff/packages', ({ req, url }) => {
  authorize(req);
  const status = url.searchParams.get('status') || 'all', since = url.searchParams.get('since');
  if (!STATUSES.includes(status)) throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
  if (since && Number.isNaN(Date.parse(since))) throw new HttpError(400, 'since must be an ISO 8601 time, like 2026-11-12T00:00:00Z');
  return { packages: listPackages({ status, since: since || undefined }) };
});

route('GET', '/api/handoff/packages/([^/]+)', ({ req, m }) => {
  authorize(req);
  const manifest = readManifest(m[1]);
  if (!manifest) throw new HttpError(404, `No handoff package "${m[1]}"`);
  return manifest;
});

// One file of one package, e.g. r2/instagram/01.jpg. Nothing outside the package folder, and no hidden staging files.
// When api.js hands the handler the response object, the bytes are streamed as they are; otherwise they come back as
// { path, mime, bytes, sha256, encoding: 'base64', data } (check sha256 against the manifest either way).
export async function serveFile({ req, res, m }) {
  authorize(req);
  const dir = packageDir(m[1]), rel = String(m[2] || '');
  if (!dir || !readManifest(m[1])) throw new HttpError(404, `No handoff package "${m[1]}"`);
  const parts = rel.split('/');
  if (rel.includes('\\') || path.isAbsolute(rel) || parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.'))) {
    throw new HttpError(400, 'Only a file inside the package can be fetched.');
  }
  const file = path.resolve(dir, ...parts);
  if (!file.startsWith(path.resolve(dir) + path.sep)) throw new HttpError(400, 'Only a file inside the package can be fetched.');
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, `No file "${rel}" in package "${m[1]}"`);
  const buf = fs.readFileSync(file), mime = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', hash = sha256(buf);
  if (res) {
    res.writeHead(200, { 'content-type': mime, 'content-length': buf.length, 'cache-control': 'no-cache', 'x-content-sha256': hash });
    res.end(buf);
    return undefined;
  }
  return { path: rel, mime, bytes: buf.length, sha256: hash, encoding: 'base64', data: buf.toString('base64') };
}
route('GET', '/api/handoff/packages/([^/]+)/files/(.+)', serveFile);

// Acks and metrics over HTTP: checked as the inbox checks a file, then dropped into the inbox as a file.
function accept(kind, req, body) {
  authorize(req);
  const { records, errors } = checkRecords(kind, body);
  if (errors.length) throw new HttpError(400, `${errors.length} problem${errors.length > 1 ? 's' : ''} in the ${kind === 'acks' ? 'ack' : 'metrics'}`, { errors });
  return { accepted: records.length, file: dropRecords(kind, records) };
}
route('POST', '/api/handoff/acks', ({ req, body }) => accept('acks', req, body));
route('POST', '/api/handoff/metrics', ({ req, body }) => accept('metrics', req, body));
