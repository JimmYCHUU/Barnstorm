import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderCard, closeBrowser } from '../lib/render.js';
import { launchTestBrowser, $eval, $$eval } from './helpers/page.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jimnyPhoto = path.resolve(root, '../posts/carbarn-united-kingdom/2026-11-kei-cars/template/lot-2723320.jpg');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-render-'));
after(() => closeBrowser());

const uk = { key: 'uk', brand: 'Carbarn United Kingdom', lang: 'en-GB', logo: 'carbarn-uk-logo.png' };
const jimny = (slots = {}) => ({
  template: 'lot-card', market: uk,
  photo: { file: jimnyPhoto, focus: { x: 50, y: 58 }, zoom: 1, blur: [] },
  slots: { hook: 'Pocket-sized 4x4', model: '2022 Suzuki Jimny XC', feat: '4WD · heated seats · LED headlights',
    km: '7,000 km', grade: '5', pill: 'LIVE AUCTION · WED 4 NOV', ...slots },
});

const pngSize = (file) => { const b = fs.readFileSync(file); return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; };

test('render: lot card is 1080x1080', async () => {
  const f = path.join(out, 'a.png');
  await renderCard(jimny(), f);
  assert.deepEqual(pngSize(f), { w: 1080, h: 1080 });
});

test('render: no overflow for approved UK Jimny card', async () => {
  const r = await renderCard(jimny(), path.join(out, 'b.png'));
  assert.deepEqual(r.overflow, []);
  assert.deepEqual(r.photo, { w: 1024, h: 768 });
});

test('render: reports overflow for a car name far too long for the bar', async () => {
  const r = await renderCard(jimny({ model: '2019 Toyota Alphard Hybrid Executive Lounge S Package Black Edition' }), path.join(out, 'c.png'));
  assert.ok(r.overflow.includes('model'), JSON.stringify(r.overflow));
});

test('render: reports overflow when the line on the right runs into the chips even when set smaller', async () => {
  const r = await renderCard(jimny({ pill: 'Live Auction · Wednesday 4 November At The USS Tokyo Auction Hall' }), path.join(out, 'd.png'));
  assert.ok(r.overflow.includes('when'), JSON.stringify(r.overflow));
});

test('render: the hook and the price range are drawn; no features line, fixed price or web address on the picture', async () => {
  const html = fs.readFileSync(path.join(root, 'templates/lot-card.html'), 'utf8');
  assert.match(html, /s\.hook/);
  assert.match(html, /s\.price/);
  assert.doesNotMatch(html, /s\.feat|s\.chip|www\.|carbarn\.\w/);
});

test('render: the price range sits beside the car name on both formats, labelled as Japan sales, and fits beside a long name', async () => {
  for (const format of ['square', 'ig']) {
    const r = await renderCard({ ...jimny({ price: '£23,300 – £28,300' }), format }, path.join(out, `price-${format}.png`));
    assert.deepEqual(r.overflow, [], format);
    const long = await renderCard({ ...jimny({ model: '1999 Toyota Land Cruiser Prado', price: '€27,900 – €33,900' }), format }, path.join(out, `price-long-${format}.png`));
    assert.deepEqual(long.overflow, [], `${format}: a long name is set smaller beside the range`);
  }
  assert.match(fs.readFileSync(path.join(root, 'templates/lot-card.html'), 'utf8'), /Recently Sold In Japan/);
});

test('render: reports a hook too long for its chip on the photo', async () => {
  for (const format of ['square', 'ig']) {
    const r = await renderCard({ ...jimny({ hook: 'Room For The Whole Family, The Dog And Every Bag They Could Ever Want To Bring Along' }), format }, path.join(out, `f-${format}.png`));
    assert.deepEqual(r.overflow, ['hook'], format);
  }
});

test('render: without a hall Gemini drew, Facebook shows the whole photo on the bar under a navy band, Instagram in the middle on navy bands; never cut', async () => {
  const sq = await renderCard({ ...jimny(), format: 'square' }, path.join(out, 'same-square.png'));
  assert.deepEqual([sq.hall, sq.drawn], [false, { left: 0, top: 90, width: 1080, height: 810 }], 'Jim, 10 Nov 2026: "the vehicle is being cutted out. for the facebook post"');
  const ig = await renderCard({ ...jimny(), format: 'ig' }, path.join(out, 'same-ig.png'));
  assert.deepEqual(ig.photo, { w: 1024, h: 768 });
  assert.deepEqual([ig.hall, ig.drawn], [false, { left: 0, top: 195, width: 1080, height: 810 }]);
});

test('render: a photo with an auction label touching its top edge keeps navy bands on Instagram, the photo in the middle', async () => {
  const b = await launchTestBrowser();
  try {
    const page = await b.newPage();
    const url = await page.evaluate(() => {   // a grey hall with a black label box in its top right corner, like JU Aichi's
      const c = Object.assign(document.createElement('canvas'), { width: 1024, height: 768 }), g = c.getContext('2d');
      g.fillStyle = '#b8bec6'; g.fillRect(0, 0, 1024, 768); g.fillStyle = '#0a0a0a'; g.fillRect(880, 0, 144, 96);
      return c.toDataURL('image/png');
    });
    const f = path.join(out, 'label.png');
    fs.writeFileSync(f, Buffer.from(url.split(',')[1], 'base64'));
    const r = await renderCard({ ...jimny(), format: 'ig', photo: { file: f, focus: { x: 50, y: 58 }, zoom: 1, blur: [] } }, path.join(out, 'label-ig.png'));
    assert.deepEqual([r.hall, r.drawn], [false, { left: 0, top: 195, width: 1080, height: 810 }]);
  } finally { await b.close(); }
});

test('render: a lot card ignores any old crop or zoom: the whole photo, always', async () => {
  const r = await renderCard({ ...jimny(), format: 'square', photo: { ...jimny().photo, focus: { x: 0, y: 0 }, zoom: 2, fit: 'cover' } }, path.join(out, 'whole-square.png'));
  assert.deepEqual(r.drawn, { left: 0, top: 90, width: 1080, height: 810 });
});

test('render: the photo is drawn as it is; on Instagram the logo sits in the band above the car and the hook in the band below, clear of a 4:5 trim; the green dot is not clipped', async () => {
  const { pathToFileURL } = await import('node:url');
  const b = await launchTestBrowser(['--allow-file-access-from-files']);
  try {
    for (const ig of [false, true]) {
      const page = await b.newPage({ viewport: { width: 1080, height: ig ? 1440 : 1080 } });
      await page.goto(pathToFileURL(path.join(root, 'templates/lot-card.html')).href);
      if (ig) await page.evaluate(() => document.documentElement.classList.add('ig'));
      const card = jimny();
      await page.evaluate((c) => window.draw(c), { ...card, photo: { ...card.photo, src: pathToFileURL(card.photo.file).href } });
      await page.waitForFunction(() => window.__ready === true);
      const box = (sel) => $eval(page, sel, (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left }; });
      assert.ok(await page.evaluate(() => [...document.fonts].some((f) => f.family.includes('Manrope') && f.status === 'loaded')), 'Manrope loads from the bundled file');
      for (const sel of ['.model', '.tag', '.when', '.hook']) assert.match(await $eval(page, sel, (e) => getComputedStyle(e).fontFamily), /^"?Manrope/, sel);
      assert.equal(await $eval(page, '.brand', (e) => getComputedStyle(e).backgroundColor), 'rgba(0, 0, 0, 0)', 'the wordmark has no plate');
      assert.equal(await $eval(page, 'img.car', (e) => getComputedStyle(e).filter), 'none', 'no brightness lift: the photo as it is');
      const dot = await box('.when i'), line = await box('.when');
      assert.ok(dot.left - 5 >= line.left, `the dot's 5 px glow fits inside its line (${ig ? 'ig' : 'square'})`);
      if (ig) {
        assert.equal(await page.evaluate(() => !!document.querySelector('img.back')), false, 'no blurred copy behind the photo');
        assert.equal(await $eval(page, '.photo', (e) => getComputedStyle(e).backgroundColor), 'rgb(6, 29, 51)', 'Carbarn navy bands');
        const car = await box('img.car'), logo = await box('.brand'), hook = await box('.hook'), model = await box('.model'), chips = await box('.tag');
        assert.ok(logo.top >= 45 && logo.bottom <= car.top, JSON.stringify({ logo, car }));
        assert.ok(await page.evaluate(() => !document.querySelector('.photo .hall')), 'no hall without one drawn by Gemini');
        assert.ok(hook.top >= car.bottom && hook.bottom <= 1200, JSON.stringify({ hook, car }));
        assert.ok(model.top > 1200 && chips.bottom <= 1440 - 45, JSON.stringify({ model, chips }));
      }
      await page.close();
    }
  } finally { await b.close(); }
});

test('render: Instagram version is 1080x1440 with no overflow', async () => {
  const f = path.join(out, 'ig.png');
  const r = await renderCard({ ...jimny(), format: 'ig' }, f);
  assert.deepEqual(pngSize(f), { w: 1080, h: 1440 });
  assert.deepEqual(r.overflow, []);
});

test('render: Instagram contain-fit shows the whole photo', async () => {
  const r = await renderCard({ ...jimny(), format: 'ig', photo: { ...jimny().photo, fit: 'contain' } }, path.join(out, 'ig2.png'));
  assert.deepEqual(r.overflow, []);
  assert.equal(r.fit, 'contain');
});

test('render: a car name a little too long is set smaller instead of failing (Instagram)', async () => {
  const r = await renderCard({ ...jimny({ model: '1995 Mazda Bongo Brawny Van V', km: '206,000 km' }), format: 'ig' }, path.join(out, 'long-model.png'));
  assert.deepEqual(r.overflow, []);
});

test('render: a four-corner blur box blurs only inside its corners', async () => {
  const { pathToFileURL } = await import('node:url');
  const b = await launchTestBrowser(['--allow-file-access-from-files']);
  try {
    const page = await b.newPage({ viewport: { width: 1080, height: 1080 } });
    await page.goto(pathToFileURL(path.join(root, 'templates/lot-card.html')).href);
    const card = jimny();
    const blur = [{ x: 10, y: 60, w: 20, h: 10, pts: [{ x: 10, y: 62 }, { x: 30, y: 60 }, { x: 30, y: 70 }, { x: 10, y: 68 }] }, { x: 50, y: 50, w: 10, h: 5 }];
    await page.evaluate((c) => window.draw(c), { ...card, photo: { ...card.photo, src: pathToFileURL(card.photo.file).href, blur } });
    await page.waitForFunction(() => window.__ready === true);
    const clips = await $$eval(page, '.blur', (els) => els.map((e) => e.style.clipPath));
    assert.equal(clips[0], 'polygon(0% 20%, 100% 0%, 100% 100%, 0% 80%)');
    assert.equal(clips[1], '', 'an older box stays a plain box');
  } finally { await b.close(); }
});

test('render: the logo takes the top corner away from detail (the car, an auction label) and the hook the other side; a choice made by hand wins', async () => {
  const b = await launchTestBrowser();
  const photo = async (busyX, tall = 150) => {   // a plain grey 1024x768 photo, with fine stripes `tall` px high in the top corners at busyX
    const page = await b.newPage();
    const url = await page.evaluate(([xs, h]) => {
      const c = Object.assign(document.createElement('canvas'), { width: 1024, height: 768 }), g = c.getContext('2d');
      g.fillStyle = '#b8bec6'; g.fillRect(0, 0, 1024, 768);
      for (const x of xs) for (let i = 0; i < 300; i += 6) { g.fillStyle = '#20262e'; g.fillRect(x + i, 0, 3, h); }
      return c.toDataURL('image/png');
    }, [[busyX].flat().filter((x) => x != null), tall]);
    await page.close();
    const f = path.join(out, `side-${[busyX].flat().join('-')}-${tall}.png`);
    fs.writeFileSync(f, Buffer.from(url.split(',')[1], 'base64'));
    return f;
  };
  try {
    const card = (file, side) => ({ ...jimny(), side, photo: { file, focus: { x: 50, y: 58 }, zoom: 1, blur: [] } });
    const busyRight = await photo(700), busyLeft = await photo(0), plain = await photo(null);
    assert.equal((await renderCard(card(busyRight), path.join(out, 's1.png'))).side, 'left');
    assert.equal((await renderCard({ ...card(busyRight), format: 'ig' }, path.join(out, 's1ig.png'))).side, 'left', 'Instagram follows the same corner');
    assert.equal((await renderCard(card(busyLeft), path.join(out, 's2.png'))).side, 'right');
    assert.equal((await renderCard(card(plain), path.join(out, 's3.png'))).side, 'right', 'top right when both corners are plain');
    assert.equal((await renderCard(card(busyRight, 'right'), path.join(out, 's4.png'))).side, 'right', 'a choice made by hand wins');
    // On Gemini's hall the logo sits on the photo, so it drops below auction labels printed in both top corners...
    const hall = plain, labelled = { ...card(await photo([0, 700], 60)) };
    labelled.photo.hall = hall;
    const labels = await renderCard(labelled, path.join(out, 's5.png'));
    assert.deepEqual([labels.hall, labels.side, labels.low], [true, 'right', true], 'below the labels when both top corners are busy');
    assert.equal((await renderCard(card(busyRight), path.join(out, 's6.png'))).low, false);
    // ...and without a hall it is in the navy band above the photo, never on it.
    assert.deepEqual(await renderCard(card(await photo([0, 700], 60)), path.join(out, 's7.png')).then((r) => [r.hall, r.low]), [false, false]);
  } finally { await b.close(); }
});

test('render: with a hall Gemini drew, Instagram puts the whole photo in the middle; a labelled photo never uses one', async () => {
  const b = await launchTestBrowser();
  const make = async (w, h, label) => {
    const page = await b.newPage();
    const url = await page.evaluate(([w, h, label]) => {
      const c = Object.assign(document.createElement('canvas'), { width: w, height: h }), g = c.getContext('2d');
      g.fillStyle = '#9aa3ad'; g.fillRect(0, 0, w, h);
      if (label) { g.fillStyle = '#0a0a0a'; g.fillRect(w - 144, 0, 144, 96); }
      return c.toDataURL('image/png');
    }, [w, h, label]);
    await page.close();
    const f = path.join(out, `hall-${w}x${h}-${label ? 'l' : 'p'}.png`);
    fs.writeFileSync(f, Buffer.from(url.split(',')[1], 'base64'));
    return f;
  };
  try {
    const hall = await make(1088, 1360);
    const r = await renderCard({ ...jimny(), format: 'ig', photo: { ...jimny().photo, hall } }, path.join(out, 'hall-ig.png'));
    assert.deepEqual([r.hall, r.drawn], [true, { left: 0, top: 195, width: 1080, height: 810 }]);
    const sq = await renderCard({ ...jimny(), format: 'square', photo: { ...jimny().photo, hall } }, path.join(out, 'hall-sq.png'));
    assert.deepEqual([sq.hall, sq.drawn], [true, { left: 0, top: 45, width: 1080, height: 810 }], 'Facebook uses the same hall, the photo in the middle');
    const labelled = await make(1024, 768, true);
    const l = await renderCard({ ...jimny(), format: 'ig', photo: { file: labelled, focus: { x: 50, y: 58 }, zoom: 1, blur: [], hall } }, path.join(out, 'hall-l.png'));
    assert.equal(l.hall, false);
  } finally { await b.close(); }
});
