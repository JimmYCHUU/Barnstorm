// Renders card specs to 1080x1080 PNGs by driving the installed Chrome through playwright-core.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../templates');

// Where to look for a Chromium-based browser, CE_BROWSER first. On a Linux server with none of these, Playwright's own
// Chromium is used (`npx playwright-core install chromium`, or the Playwright Docker image).
export function browserCandidates(platform = process.platform, env = process.env) {
  const win = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    path.join(env.LOCALAPPDATA || '', 'ms-playwright/chromium-1234/chrome-win64/chrome.exe'),
  ];
  const mac = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'];
  const linux = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  return [env.CE_BROWSER, ...(platform === 'win32' ? win : platform === 'darwin' ? mac : linux)].filter(Boolean);
}

let browserPromise = null;

// The browser to drive, or null to let Playwright use its own Chromium (servers).
export function browserPath() {
  const found = browserCandidates().find((p) => fs.existsSync(p));
  if (!found && process.platform === 'win32') throw new Error('No Chrome or Edge found. Install Google Chrome, or set CE_BROWSER to a Chromium-based browser.');
  return found || null;
}

function browser() {
  if (!browserPromise) {
    const exe = browserPath();
    browserPromise = chromium.launch({ ...(exe ? { executablePath: exe } : {}), headless: true,
      args: ['--allow-file-access-from-files', ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [])] })
      .catch((e) => { browserPromise = null; throw e; });
  }
  return browserPromise;
}

// Run fn(arg) in a blank page of the shared browser, for pixel work (decoding, measuring, redacting a photo).
// scripts: files whose source is loaded into the page first. The result must be serialisable (use base64 for bytes).
export async function evaluateInPage(fn, arg, { scripts = [] } = {}) {
  const page = await (await browser()).newPage();
  try {
    for (const s of scripts) await page.addScriptTag({ content: fs.readFileSync(s, 'utf8') });
    return await page.evaluate(fn, arg);
  } finally {
    await page.close();
  }
}

export async function closeBrowser() {
  if (browserPromise) { const b = await browserPromise.catch(() => null); browserPromise = null; if (b) await b.close(); }
}

// Crop a PNG (e.g. a 3:4 Instagram card to 4:5 for API upload).
export async function cropPng(input, output, clip) {
  const size = await import('./photos.js').then((p) => p.imageSize(fs.readFileSync(input)));
  const page = await (await browser()).newPage({ viewport: { width: size.w, height: size.h }, deviceScaleFactor: 1 });
  try {
    await page.goto(pathToFileURL(input).href);
    await page.screenshot({ path: output, type: 'png', clip });
  } finally {
    await page.close();
  }
}

// ---- the hall around an Instagram photo (lib/extend.js). The canvas Gemini fills is 4:5 (1080x1350): the 1080x1200 Instagram photo
// area with 75 px more above and below, the photo where the card puts it (the whole photo, in the middle).
export const HALL = { W: 1080, H: 1350, AREA: 1200 };
const dataUrl = (file) => `data:${/\.png$/i.test(file) ? 'image/png' : 'image/jpeg'};base64,${fs.readFileSync(file).toString('base64')}`;

async function inPage(fn, arg) {
  const page = await (await browser()).newPage();
  try {
    await page.addScriptTag({ content: fs.readFileSync(path.join(TEMPLATES, 'fill.js'), 'utf8') });
    return await page.evaluate(fn, arg);
  } finally {
    await page.close();
  }
}

// The photo on flat grey bands for Gemini to fill, plates blurred so none is ever sent readable; also whether an auction label
// touches the photo's top edge (then nothing is sent). Returns {png, label, rect} with rect the photo's place on the canvas.
export async function hallCanvas(file, blur = []) {
  const r = await inPage(async ({ src, blur, W, H, AREA }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const nw = img.naturalWidth, nh = img.naturalHeight, s = Math.min(W / nw, AREA / nh), dw = nw * s, dh = nh * s;
    const at = { left: (W - dw) / 2, top: (H - dh) / 2, dw, dh };
    const c = Object.assign(document.createElement('canvas'), { width: W, height: H }), g = c.getContext('2d');
    g.fillStyle = '#808080';
    g.fillRect(0, 0, W, H);
    g.drawImage(img, at.left, at.top, dw, dh);
    const px = (p) => ({ x: at.left + p.x / 100 * dw, y: at.top + p.y / 100 * dh });
    for (const b of blur) {
      g.save(); g.beginPath();
      if (b.pts?.length === 4) { b.pts.map(px).forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y))); g.closePath(); } else { const p = px(b); g.rect(p.x, p.y, b.w / 100 * dw, b.h / 100 * dh); }
      g.clip(); g.filter = 'blur(16px)'; g.drawImage(img, at.left, at.top, dw, dh); g.restore();
    }
    return { url: c.toDataURL('image/png'), label: window.labelAtTop(img, at), rect: { x: at.left, y: at.top, w: dw, h: dh } };
  }, { src: dataUrl(file), blur, ...HALL });
  return { png: Buffer.from(r.url.split(',')[1], 'base64'), label: r.label, rect: r.rect };
}

// Did Gemini leave the photo where it was, and fill the bands? Compares the photo's place on both canvases, scaled down to a
// 48x36 grid of brightness (diff: the mean difference, 0 to 255), and measures how flat the bands came back.
export async function hallCheck(input, output, rect) {
  return inPage(async ({ a, b, rect, W, H }) => {
    const load = async (u) => { const i = new Image(); i.src = u; await i.decode(); return i; };
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    const grid = (img, r, gw, gh) => {
      const kx = img.naturalWidth / W, ky = img.naturalHeight / H;
      const c = Object.assign(document.createElement('canvas'), { width: gw, height: gh }), g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, r.x * kx, r.y * ky, r.w * kx, r.h * ky, 0, 0, gw, gh);
      const d = g.getImageData(0, 0, gw, gh).data, L = [];
      for (let i = 0; i < d.length; i += 4) L.push(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      return L;
    };
    const inner = { x: rect.x + 8, y: rect.y + 8, w: rect.w - 16, h: rect.h - 16 };
    const A = grid(ia, inner, 48, 36), B = grid(ib, inner, 48, 36);
    const diff = A.reduce((s, v, i) => s + Math.abs(v - B[i]), 0) / A.length;
    const flat = [{ x: 0, y: 0, w: W, h: rect.y - 8 }, { x: 0, y: rect.y + rect.h + 8, w: W, h: H - rect.y - rect.h - 8 }].some((r) => {
      if (r.h < 8) return false;
      const L = grid(ib, r, 48, 12), mean = L.reduce((s, v) => s + v, 0) / L.length;
      const sd = Math.sqrt(L.reduce((s, v) => s + (v - mean) ** 2, 0) / L.length);
      return sd < 3 && Math.abs(mean - 128) < 8;
    });
    return { diff, flat };
  }, { a: `data:image/png;base64,${input.toString('base64')}`, b: `data:image/png;base64,${output.toString('base64')}`, rect, ...HALL });
}

// card: {template, format:'square'|'ig', market, photo:{file, focus, zoom, blur, fit, fill?, hall?}, slots}.
// Returns {overflow:[names], photo:{w,h}, fit, drawn, side, low, filled, hall}.
// photo.fill = {file, ready}: where the Instagram fill above the photo is kept; a ready one is reused, a new one saved there.
export async function renderCard(card, outPath) {
  const H = card.format === 'ig' ? 1440 : 1080;
  const page = await (await browser()).newPage({ viewport: { width: 1080, height: H }, deviceScaleFactor: 1 });
  try {
    await page.goto(pathToFileURL(path.join(TEMPLATES, `${card.template}.html`)).href);
    const spec = { ...card, photo: { ...card.photo, src: card.photo?.file ? pathToFileURL(card.photo.file).href : '',
        fillSrc: card.photo?.fill?.ready ? pathToFileURL(card.photo.fill.file).href : '',
        hallSrc: card.photo?.hall ? pathToFileURL(card.photo.hall).href : '' },
      photos: (card.photos || []).map((p) => ({ ...p, src: pathToFileURL(p.file).href })) };
    if (card.format === 'ig') await page.evaluate(() => document.documentElement.classList.add('ig'));
    await page.evaluate((c) => window.draw(c), spec);
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 30000 });
    const overflow = await page.evaluate(() => window.measure());
    const photo = await page.evaluate(() => window.__photo || { w: 0, h: 0 });
    if (card.photo?.fill?.file && !card.photo.fill.ready) {   // keep a new fill, so the next drawing of this photo reuses it
      const url = await page.evaluate(() => window.__fill || null);
      if (url) fs.writeFileSync(card.photo.fill.file, Buffer.from(url.split(',')[1], 'base64'));
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    await page.screenshot({ path: outPath, type: 'png', clip: { x: 0, y: 0, width: 1080, height: H } });
    return { overflow, photo: { w: photo.w, h: photo.h }, fit: photo.fit, drawn: photo.drawn, side: photo.side, low: photo.low, filled: !!photo.filled, hall: !!photo.hall };
  } finally {
    await page.close();
  }
}
