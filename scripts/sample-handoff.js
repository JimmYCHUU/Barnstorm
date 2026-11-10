// Writes a realistic sample handoff into docs/samples/handoff/ (or --out <dir>) for the publisher's developer: a synthetic
// Carbarn Ireland post with Chrome-drawn cards (no real auction photos), handed off exactly as the autopilot does it, plus
// example ack and metrics files in inbox-examples/. It never touches the real data folder: the post lives in a temp folder.
//   node scripts/sample-handoff.js [--out <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), at = args.indexOf('--out');
const out = path.resolve(at >= 0 && args[at + 1] ? args[at + 1] : path.join(root, 'docs', 'samples', 'handoff'));
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'barnstorm-sample-'));
process.env.CE_DATA = data;                       // set before anything reads it
process.env.BARNSTORM_OUTBOX = out;
process.env.BARNSTORM_INBOX = path.join(data, 'inbox');

const { evaluateInPage, closeBrowser } = await import('../lib/render.js');
const { cardImage } = await import('../lib/build.js');
const { zonedToUtc } = await import('../lib/time.js');
const { writePackage } = await import('../lib/handoff/outbox.js');
const { checkRecords } = await import('../lib/handoff/inbox.js');

// Only what this script makes is cleared, so a mistaken --out never loses anything else.
for (const name of ['posts', 'events.jsonl', 'index.json', 'inbox-examples']) fs.rmSync(path.join(out, name), { recursive: true, force: true });

const CARS = [
  { make: 'TOYOTA', model: 'AQUA', name: '2021 Toyota Aqua G', year: 2021, km: 18000, grade: '4.5', day: '2026-11-17', house: 'TAA Kantou', hook: 'Hybrid, 1.5 petrol', colour: '#c8372d' },
  { make: 'HONDA', model: 'FIT', name: '2020 Honda Fit e:HEV', year: 2020, km: 32000, grade: '4', day: '2026-11-17', house: 'TAA Chubu', hook: 'Magic seats inside', colour: '#2f6db5' },
  { make: 'TOYOTA', model: 'PRIUS', name: '2019 Toyota Prius S', year: 2019, km: 41000, grade: '4.5', day: '2026-11-18', house: 'CAA Tokyo', hook: 'Sat nav & camera', colour: '#e8e8e8' },
  { make: 'NISSAN', model: 'NOTE', name: '2022 Nissan Note e-Power', year: 2022, km: 9000, grade: '5', day: '2026-11-18', house: 'HAA Kobe', hook: 'Top marks: grade 5', colour: '#3a3f47' },
];

// A card in the shape of the real lot card: a hall with a car, the logo plate top left, the hook chip top right, the navy bar.
async function drawCard(car, w, h, pill) {
  const b64 = await evaluateInPage(({ car, w, h, pill }) => {
    const c = Object.assign(document.createElement('canvas'), { width: w, height: h }), g = c.getContext('2d');
    const bar = h === 1080 ? 180 : 230, floor = h - bar - (h === 1080 ? 180 : 330), mid = w / 2;
    // Flat tones, not gradients: they keep the sample PNGs small in the repository.
    g.fillStyle = '#d3d8de'; g.fillRect(0, 0, w, floor);
    g.fillStyle = '#c3c9d0'; g.fillRect(0, floor - 60, w, 60);
    g.fillStyle = '#7a8189'; g.fillRect(0, floor, w, h - bar - floor);
    const y = floor + 40, round = (x, yy, ww, hh, r) => { g.beginPath(); g.roundRect(x, yy, ww, hh, r); g.fill(); };
    g.fillStyle = 'rgba(0,0,0,.25)'; g.beginPath(); g.ellipse(mid, y + 40, 400, 34, 0, 0, 7); g.fill();
    g.fillStyle = car.colour; round(mid - 380, y - 150, 760, 170, 60);
    g.beginPath(); g.moveTo(mid - 230, y - 145); g.lineTo(mid - 140, y - 290); g.lineTo(mid + 170, y - 290); g.lineTo(mid + 290, y - 145); g.closePath(); g.fill();
    g.fillStyle = '#2a3440'; g.beginPath(); g.moveTo(mid - 190, y - 155); g.lineTo(mid - 125, y - 265); g.lineTo(mid + 20, y - 265); g.lineTo(mid + 20, y - 155); g.closePath(); g.fill();
    g.beginPath(); g.moveTo(mid + 45, y - 155); g.lineTo(mid + 45, y - 265); g.lineTo(mid + 155, y - 265); g.lineTo(mid + 245, y - 155); g.closePath(); g.fill();
    for (const x of [mid - 230, mid + 230]) { g.fillStyle = '#16191d'; g.beginPath(); g.arc(x, y + 20, 72, 0, 7); g.fill(); g.fillStyle = '#9aa1a8'; g.beginPath(); g.arc(x, y + 20, 34, 0, 7); g.fill(); }
    const top = h === 1080 ? 36 : 81;   // the 3:4 card keeps its top 45 px clear for the 4:5 trim
    g.fillStyle = '#0b2a4a'; round(36, top, 300, 92, 18);
    g.fillStyle = '#fff'; g.font = 'bold 46px sans-serif'; g.fillText('carbarn', 64, top + 62);
    g.fillStyle = '#37b24d'; g.beginPath(); g.arc(306, top + 46, 10, 0, 7); g.fill();
    g.font = 'bold 40px sans-serif';
    const hw = g.measureText(car.hook).width + 56;
    g.fillStyle = 'rgba(255,255,255,.94)'; round(w - 36 - hw, top + 10, hw, 72, 36);
    g.fillStyle = '#0b2a4a'; g.fillText(car.hook, w - 36 - hw + 28, top + 60);
    const by = h - bar - (h === 1080 ? 0 : 45);
    g.fillStyle = '#0b2a4a'; g.fillRect(0, by, w, h - by);
    g.fillStyle = '#fff'; g.font = 'bold 54px sans-serif'; g.fillText(car.name, 48, by + 74);
    g.font = '600 34px sans-serif'; g.fillStyle = '#cfe0f2';
    g.fillText(`${car.km.toLocaleString('en-GB')} km  ·  Grade ${car.grade}`, 48, by + 132);
    g.textAlign = 'right'; g.fillText(pill, w - 48, by + 132);
    g.font = '24px sans-serif'; g.fillStyle = 'rgba(255,255,255,.55)'; g.fillText('Sample: synthetic picture', w - 48, by + 74);
    return c.toDataURL('image/png').split(',')[1];
  }, { car, w, h, pill });
  return Buffer.from(b64, 'base64');
}

const id = '2026-11-16-ie-live-lots-hybrid';
const pill = (day) => (day === '2026-11-17' ? 'Live Auction · Tue 17 Nov' : 'Live Auction · Wed 18 Nov');
const FACEBOOK = [
  '1,248 hybrids go under the hammer in Japan from Tuesday ⚡ Every car shows its auction grade and estimated landed cost in Ireland, VAT and VRT included, before you commit.',
  'Four we\'d look at first: a Toyota Aqua, a Honda Fit e:HEV, a Toyota Prius with sat nav and a grade-5 Nissan Note e-Power.',
  'Pick one and our team in Japan inspects it before we bid. Refundable card deposit, and no bid goes in without your approval. Shipped RoRo to Dublin or Cork 🚢',
  '👉 carbarn.ie/live-auction/hybrid',
  '#CarbarnIreland #JapaneseImports #ImportFromJapan #Hybrid #ToyotaAqua',
].join('\n\n');
const INSTAGRAM = [
  '1,248 hybrids go under the hammer in Japan from Tuesday ⚡ Swipe for four we\'d look at first.',
  'Every car on carbarn.ie shows its auction grade and estimated landed cost in Ireland, VAT and VRT included, before you commit. Shipped RoRo to Dublin or Cork 🚢',
  'Search "hybrid" on carbarn.ie, or tap the link in our bio.',
  '#CarbarnIreland #JapaneseImports #ImportFromJapan #Hybrid #ToyotaAqua #HondaFit #NissanNote',
].join('\n\n');

const post = {
  id, market: 'ie', topic: 'live-lots', params: { category: 'hybrid' }, plannedFor: '2026-11-16', status: 'approved', version: 1, design: 10,
  claims: ['hybrid'],
  autopilot: { slotId: '2026-W47-ie-mon', approvedBy: 'autopilot', budget: { geminiCalls: 18 } },
  caption: {
    a: FACEBOOK, b: 'Short one', chosen: 'a', locked: false, platforms: { facebook: FACEBOOK, instagram: INSTAGRAM },
    selection: { candidateId: 'auction-day#3', angle: 'auction-day', score: 0.83, reasoning: 'All four lots go to auction within two days and the count is fresh: the strongest evidence of the valid angles.',
      alternatives: [{ candidateId: 'efficiency#1', angle: 'efficiency', score: 0.77 }] },
  },
  cards: CARS.map((car, i) => ({
    template: 'lot-card', kind: 'lot',
    facts: { id: `sample-${i + 1}`, title: `${car.year} ${car.make} ${car.model}`, make: car.make, model: car.model, year: car.year, auctionDate: car.day,
      auctionHouse: car.house, odometerKm: car.km, grade: car.grade, url: `https://www.carbarn.ie/live-auction/${car.make.toLowerCase()}/${car.model.toLowerCase()}/sample-${i + 1}` },
    photo: { url: `https://photos.example.com/sample/lot-${i + 1}.jpg`, file: path.join(data, `sample-${i + 1}.jpg`), w: 1600, h: 1200, source: 'auction',
      rights: { allowed: true, source: 'auction', house: car.house, watermark: false, checkedBy: 'gemini+label-detector' },
      privacy: { verified: true, regions: [{ x: 44, y: 71, w: 12, h: 5 }], detectors: ['yolov9-plates', 'gemini'] } },
    platesChecked: true,
    slots: { hook: car.hook, model: car.name, km: `${car.km.toLocaleString('en-GB')} km`, grade: car.grade, pill: pill(car.day).toUpperCase() },
  })),
};

try {
  for (let i = 0; i < CARS.length; i++) {
    for (const [format, h] of [['square', 1080], ['ig', 1440]]) {
      const file = cardImage(post, i, 1, format);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, await drawCard(CARS[i], 1080, h, pill(CARS[i].day)));
    }
  }
  const r = await writePackage(post, {
    schedule: { publishAt: zonedToUtc('2026-11-16', '19:00', 'Europe/Dublin'), timezone: 'Europe/Dublin', notAfter: zonedToUtc('2026-11-17', '09:00', 'Asia/Tokyo') },
    validation: { passed: true, checkedAt: '2026-11-15T08:58:41Z', checks: [
      { id: 'lots-live', result: 'pass', message: 'All 4 lots are still listed and auction after the publish date.' },
      { id: 'facts-match', result: 'pass', message: 'Year, make, model, grade and mileage on every card match the listing.' },
      { id: 'plates-redacted', result: 'pass', message: 'Both plate detectors found no readable plate or VIN on any photo.' },
      { id: 'photo-rights', result: 'pass', message: 'No auction-house watermark, logo or label on any photo.' },
      { id: 'caption-gates', result: 'pass', message: 'Facts, banned words, spelling, length, link and hashtags pass on both captions.' },
      { id: 'text-fits', result: 'pass', message: 'No text overflows on any card, square or 3:4.' },
    ] },
    generation: { plan: { slotId: '2026-W47-ie-mon', score: 0.86 }, aiUsage: { geminiCalls: 18, estCostUsd: 0.07 } },
  }, { now: () => new Date('2026-11-15T09:00:00Z') });

  const m = r.manifest, ex = path.join(out, 'inbox-examples');
  const examples = {
    'acks/01-scheduled.json': ['facebook', 'instagram'].map((platform, i) => ({ post_id: id, idempotency_key: m.idempotency_key, revision: m.revision, platform,
      status: 'scheduled', remote_id: `job-7f3a9c2${i}`, published_at: m.schedule.publish_at_utc })),
    'acks/02-published.json': [
      { post_id: id, idempotency_key: m.idempotency_key, revision: m.revision, platform: 'facebook', status: 'published', remote_id: '112233445566778_998877665544332',
        published_at: '2026-11-16T19:00:07Z', url: 'https://www.facebook.com/112233445566778/posts/998877665544332' },
      { post_id: id, idempotency_key: m.idempotency_key, revision: m.revision, platform: 'instagram', status: 'published', remote_id: '17890000000000001',
        published_at: '2026-11-16T19:00:31Z', url: 'https://www.instagram.com/p/SAMPLE00000/' },
    ],
    'metrics/2026-11-17-day-1.json': [
      { post_id: id, platform: 'facebook', collected_at: '2026-11-17T19:00:00Z', revision: 1, reach: 2140, impressions: 2690, likes: 37, comments: 6, shares: 4, saves: null, clicks: 58 },
      { post_id: id, platform: 'instagram', collected_at: '2026-11-17T19:00:00Z', revision: 1, reach: 1310, impressions: 1755, likes: 88, comments: 5, shares: 9, saves: 21, clicks: null },
    ],
  };
  for (const [rel, value] of Object.entries(examples)) {
    const { errors } = checkRecords(rel.split('/')[0], value);
    if (errors.length) throw new Error(`${rel}: ${errors.join('; ')}`);
    fs.mkdirSync(path.dirname(path.join(ex, rel)), { recursive: true });
    fs.writeFileSync(path.join(ex, rel), `${JSON.stringify(value, null, 2)}\n`);
  }
  console.log(`Sample package ${id} revision ${m.revision} written to ${r.dir}`);
} finally {
  await closeBrowser();
  fs.rmSync(data, { recursive: true, force: true });
}
