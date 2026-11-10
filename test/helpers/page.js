// Test-only helpers on top of lib/chrome.js, for the browser smoke tests: real mouse clicks, typing, waiting for an
// element, reading text, clipboard access, page errors and "network idle". Barnstorm itself never needs these.
import { launchChrome } from '../../lib/chrome.js';
import { browserPath } from '../../lib/render.js';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launchTestBrowser(args = []) {
  return launchChrome({ executablePath: browserPath(), args });
}

// fn(element) run in the page on the first element matching sel (sel and fn must not use outside variables).
export function $eval(page, sel, fn) {
  return page.evaluate(`(${fn.toString()})(document.querySelector(${JSON.stringify(sel)}))`);
}
export function $$eval(page, sel, fn) {
  return page.evaluate(`(${fn.toString()})([...document.querySelectorAll(${JSON.stringify(sel)})])`);
}

export class TestPage {
  static async open(browser, { viewport = { width: 1440, height: 1000 }, clipboardOrigin } = {}) {
    const page = await browser.newPage({ viewport });
    const t = new TestPage(page);
    await page.send('Network.enable');
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });   // a headless page counts as focused (clipboard)
    if (clipboardOrigin) {
      await page.conn.send('Browser.grantPermissions', { origin: clipboardOrigin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    }
    return t;
  }

  constructor(page) {
    this.page = page; this.errors = []; this.inflight = new Set(); this.lastNet = Date.now();
    page.on('Runtime.exceptionThrown', (p) => this.errors.push(p.exceptionDetails?.exception?.description?.split('\n')[0] || p.exceptionDetails?.text));
    page.on('Network.requestWillBeSent', (p) => { this.inflight.add(p.requestId); this.lastNet = Date.now(); });
    for (const ev of ['Network.loadingFinished', 'Network.loadingFailed']) page.on(ev, (p) => { this.inflight.delete(p.requestId); this.lastNet = Date.now(); });
  }

  // Load the page and wait until no request has been in flight for 500 ms (as Playwright's "networkidle").
  async goto(url, { timeout = 30000 } = {}) {
    await this.page.goto(url, { timeout });
    const end = Date.now() + timeout;
    while (this.inflight.size || Date.now() - this.lastNet < 500) {
      if (Date.now() > end) throw new Error(`Timed out waiting for the network to go quiet on ${url}`);
      await pause(50);
    }
  }

  evaluate(fn, arg) { return this.page.evaluate(fn, arg); }
  waitForTimeout(ms) { return pause(ms); }
  count(sel) { return this.page.evaluate((s) => document.querySelectorAll(s).length, sel); }
  innerText(sel) { return this.page.evaluate((s) => { const e = document.querySelector(s); if (!e) throw new Error(`No element ${s}`); return e.innerText; }, sel); }
  getAttribute(sel, name) { return this.page.evaluate(([s, n]) => document.querySelector(s)?.getAttribute(n) ?? null, [sel, name]); }
  boundingBox(sel) {
    return this.page.evaluate((s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; }, sel);
  }

  async waitForSelector(sel, { state = 'attached', timeout = 10000 } = {}) {
    await this.page.waitForFunction(([s, gone]) => (gone ? !document.querySelector(s) : !!document.querySelector(s)), [sel, state === 'detached'], { timeout });
  }

  // A real mouse click (press and release) at viewport coordinates.
  async mouseClick(x, y, { button = 'left' } = {}) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : button, clickCount: type === 'mouseMoved' ? 0 : 1 });
    }
  }

  // Click the middle of an element (or `position` inside it), scrolled into view first, as a person would.
  async click(sel, { button = 'left', position } = {}) {
    await this.waitForSelector(sel);
    await this.page.evaluate((s) => document.querySelector(s).scrollIntoView({ block: 'center', inline: 'center' }), sel);
    const b = await this.boundingBox(sel);
    await this.mouseClick(b.x + (position ? position.x : b.width / 2), b.y + (position ? position.y : b.height / 2), { button });
  }

  // Replace a field's text and fire the events the app listens to.
  async fill(sel, text) {
    await this.waitForSelector(sel);
    await this.page.evaluate(([s, v]) => {
      const e = document.querySelector(s); e.focus();
      const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, v);
      e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true }));
    }, [sel, text]);
  }

  async clipboardText() { return (await this.page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'); }
  close() { return this.page.close(); }
}
