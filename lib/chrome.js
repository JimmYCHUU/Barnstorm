// A small Chrome controller over the Chrome DevTools Protocol, so Barnstorm needs no browser-automation package
// (Jim, 10 Nov 2026: no dependencies Barnstorm can do without). It launches the installed Chrome headless with its own
// temporary profile, reads the DevTools address from the profile's DevToolsActivePort file, and talks to it over Node's
// built-in WebSocket. It does what the cards need and no more: open a page at a size, load a file, run a function,
// wait for a condition, add a script, take a screenshot.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Switches that keep a headless render stable and quiet (the same kind Playwright passes).
const DEFAULT_ARGS = [
  '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--disable-sync', '--disable-default-apps', '--disable-background-networking', '--disable-component-update',
  '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
  '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--force-color-profile=srgb', '--metrics-recording-only',
  '--password-store=basic', '--use-mock-keychain', '--disable-breakpad', '--disable-crash-reporter', '--no-service-autorun',
];

// The WebSocket address Chrome writes into DevToolsActivePort once it listens ("<port>\n/devtools/browser/<id>").
async function waitForEndpoint(profileDir, child, timeoutMs) {
  const file = path.join(profileDir, 'DevToolsActivePort'), end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (child.exitCode != null) throw new Error(`Chrome exited (code ${child.exitCode}) before it was ready.`);
    try {
      const [port, wsPath] = fs.readFileSync(file, 'utf8').trim().split('\n');
      if (port && wsPath) return `ws://127.0.0.1:${port.trim()}${wsPath.trim()}`;
    } catch { /* not written yet */ }
    await pause(50);
  }
  throw new Error(`Chrome did not start within ${Math.round(timeoutMs / 1000)} s.`);
}

class Connection {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.listeners = new Set(); this.closed = null;
    ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    ws.addEventListener('close', () => this.fail('the connection to Chrome closed'));
    ws.addEventListener('error', () => this.fail('the connection to Chrome failed'));
  }

  onMessage(data) {
    const msg = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8'));
    if (msg.id != null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ''}`));
      else p.resolve(msg.result);
    } else {
      for (const l of this.listeners) l(msg);
    }
  }

  fail(why) {
    if (this.closed) return;
    this.closed = why;
    for (const p of this.pending.values()) p.reject(new Error(`Chrome disconnected: ${why}`));
    this.pending.clear();
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error(`Chrome disconnected: ${this.closed}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  // The next event `method` on `sessionId` that passes `test`, or a timeout.
  waitFor(method, sessionId, timeoutMs, test = () => true) {
    return new Promise((resolve, reject) => {
      const done = (fn, v) => { clearTimeout(timer); this.listeners.delete(l); fn(v); };
      const l = (msg) => { if (msg.method === method && msg.sessionId === sessionId && test(msg.params)) done(resolve, msg.params); };
      const timer = setTimeout(() => done(reject, new Error(`Timed out after ${timeoutMs} ms waiting for ${method}`)), timeoutMs);
      this.listeners.add(l);
    });
  }
}

// The value a page function returned, or the error it threw, from a Runtime.evaluate result.
function valueOf(r) {
  if (r.exceptionDetails) {
    const e = r.exceptionDetails;
    throw new Error(e.exception?.description?.split('\n')[0] || e.exception?.value || e.text || 'Error in page');
  }
  return r.result?.value;
}

class Page {
  constructor(conn, targetId, sessionId) { this.conn = conn; this.targetId = targetId; this.sessionId = sessionId; }
  send(method, params) { return this.conn.send(method, params, this.sessionId); }

  // Listen to a DevTools event of this page (e.g. 'Runtime.exceptionThrown'); returns a function that stops listening.
  on(method, handler) {
    const l = (msg) => { if (msg.method === method && msg.sessionId === this.sessionId) handler(msg.params); };
    this.conn.listeners.add(l);
    return () => this.conn.listeners.delete(l);
  }

  async goto(url, { timeout = 30000 } = {}) {
    const loaded = this.conn.waitFor('Page.loadEventFired', this.sessionId, timeout);
    const r = await this.send('Page.navigate', { url });
    if (r.errorText) { loaded.catch(() => {}); throw new Error(`Could not open ${url}: ${r.errorText}`); }
    await loaded;
  }

  // Runs fn(arg) in the page. fn must not use variables from outside it (it is sent as source text), as with Playwright.
  async evaluate(fn, arg) {
    const expression = typeof fn === 'function' ? `(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})` : String(fn);
    return valueOf(await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }));
  }

  async waitForFunction(fn, arg, { timeout = 30000, polling = 50 } = {}) {
    const end = Date.now() + timeout;
    for (;;) {
      if (await this.evaluate(fn, arg ?? undefined)) return;
      if (Date.now() > end) throw new Error(`Timed out after ${timeout} ms waiting for the page`);
      await pause(polling);
    }
  }

  async addScriptTag({ content }) {
    valueOf(await this.send('Runtime.evaluate', { expression: content, returnByValue: true }));
  }

  // A PNG of the clip (in CSS pixels at scale 1); written to `path` when given, and returned.
  async screenshot({ path: file, clip } = {}) {
    const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false,
      ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    const buf = Buffer.from(r.data, 'base64');
    if (file) fs.writeFileSync(file, buf);
    return buf;
  }

  async close() {
    await this.conn.send('Target.closeTarget', { targetId: this.targetId }).catch(() => {});
  }
}

export class Browser {
  constructor(child, conn, profileDir) {
    this.child = child; this.conn = conn; this.profileDir = profileDir; this.pid = child.pid;
    this.exited = new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    child.once('exit', (code) => conn.fail(`Chrome exited (code ${code})`));
  }

  get connected() { return !this.conn.closed && this.child.exitCode == null; }

  async newPage({ viewport } = {}) {
    const { targetId } = await this.conn.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await this.conn.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this.conn, targetId, sessionId);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    if (viewport) await page.send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false });
    return page;
  }

  async close() {
    if (this.connected) await this.conn.send('Browser.close').catch(() => {});
    await Promise.race([this.exited, pause(5000)]);
    if (this.child.exitCode == null) { try { this.child.kill('SIGKILL'); } catch { /* already gone */ } await Promise.race([this.exited, pause(2000)]); }
    try { this.conn.ws.close(); } catch { /* already closed */ }
    // Chrome's helper processes can hold profile files for a few seconds after it exits (Windows, a busy machine), so
    // removing the profile is retried for up to 15 s.
    for (let i = 0, end = Date.now() + 15000; fs.existsSync(this.profileDir) && Date.now() < end; i++) {
      try { fs.rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { await pause(Math.min(1000, 100 * 2 ** i)); }
    }
  }
}

// Launch Chrome headless and connect to it. executablePath: the Chrome or Chromium to run.
export async function launchChrome({ executablePath, args = [], timeoutMs = 30000 } = {}) {
  if (!executablePath || !fs.existsSync(executablePath)) {
    throw new Error(`Chrome was not found${executablePath ? ` at ${executablePath}` : ''}. Install Google Chrome or Chromium, or set CE_BROWSER.`);
  }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'barnstorm-chrome-'));
  const child = spawn(executablePath, [...DEFAULT_ARGS, `--user-data-dir=${profileDir}`, ...args, 'about:blank'], { stdio: 'ignore', windowsHide: true });
  const killOnExit = () => { try { child.kill(); } catch { /* gone */ } };
  process.once('exit', killOnExit);
  child.once('exit', () => process.removeListener('exit', killOnExit));
  try {
    const url = await waitForEndpoint(profileDir, child, timeoutMs);
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('Could not connect to Chrome.')), { once: true });
    });
    return new Browser(child, new Connection(ws), profileDir);
  } catch (e) {
    killOnExit();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw e;
  }
}
