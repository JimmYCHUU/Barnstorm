// Gemini looks at a photo once and says what it shows: the view, the car's box, any auction watermark, every number plate
// and VIN. A second, stricter question checks a redacted photo: can any character still be read? Both answers are kept
// beside the photo, so the same photo is never paid for twice. A failed call throws: callers treat that as "not safe".
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { imageSize } from '../photos.js';
import { readJson, writeJson } from '../store.js';
import { generateJson } from '../providers/gemini-json.js';
import { privacySettings } from './plates.js';

export const PROMPT_VERSION = 'inspect-1';
export const VERIFY_VERSION = 'verify-1';

const VIEWS = ['exterior_front_three_quarter', 'exterior_rear_three_quarter', 'exterior_side', 'exterior_front', 'exterior_rear',
  'interior', 'engine', 'detail', 'document', 'no_car', 'other'];

export const INSPECT_PROMPT = [
  'You are checking a photo of a used car before it is used in a social media post. Answer only from what you can see.',
  'Look at the whole picture: the main car, any other vehicles, the background, reflections and the edges of the frame.',
  "Every box is [ymin, xmin, ymax, xmax] on a 0-1000 scale of the photo's height and width, drawn tightly around the thing itself.",
  '- view: which view of the main car this is.',
  "- car_box: the main car's box. car_fully_visible: true only if the whole main car is inside the frame, with no part cut off by an edge.",
  '- obstruction: what hides part of the main car (a person, a pole, a cone, another vehicle, a sign), or "" if nothing does.',
  '- watermark: any watermark, logo, stamp, label, banner or text overlay added on top of the photo by an auction house or photo provider,',
  'such as an auction or hall name, a lot number or a web address printed on the picture. Badges, stickers and writing physically on the car,',
  'and signs on the building, are not watermarks. Give present, the text it shows, and its box.',
  '- plates: every number plate (licence or registration plate) on every vehicle in the photo, including vehicles in the background, and plates',
  'that are partly hidden, covered, masked, blurred, pixelated, very small or seen at a steep angle. A plate covered by a sticker, a blank panel',
  'or a blur still counts: give its box. readable: could a person read even one letter or digit on it. masked: has it been covered, blanked or',
  'blurred. If you are unsure whether something is a plate, include it.',
  '- vin: every chassis number, VIN or frame number you can see: a plate, sticker or stamping on the car, or a document showing one.',
  'readable: could a person read even one character. If unsure, include it.',
  '- issues: visible quality problems in a few words each (blur, motion blur, heavy compression, too dark, overexposed, glare, obstruction,',
  'car cut off), or an empty list.',
  'Never write out the characters of a plate or VIN.',
].join('\n');

export const VERIFY_PROMPT = [
  'This photo of a car has been edited to hide its number plates and chassis (VIN) numbers: those areas were pixelated and blurred.',
  'Check that the hiding worked. Look closely at every number plate (licence or registration plate) on every vehicle in the photo, including',
  'small ones in the background, and at every chassis number, VIN or frame number plate, sticker or stamping.',
  'For each one, decide whether a person could read any character on it: a letter, a digit or a recognisable part of one, even by zooming in.',
  'A smooth blur or a mosaic of plain blocks hides the characters; sharp letter or digit shapes, or a plate left untouched, do not.',
  'If you cannot rule out that a character can be read, say it is readable.',
  "Every box is [ymin, xmin, ymax, xmax] on a 0-1000 scale of the photo's height and width.",
  '- plates: every number plate you can see, hidden or not, with readable.',
  '- vin: every chassis number, VIN or frame number you can see, hidden or not, with readable.',
  '- readable: true if any character on any plate or VIN can be read.',
  'Never write out the characters you can read.',
].join('\n');

const BOX = { type: 'ARRAY', items: { type: 'INTEGER' } };
const MARKS = { type: 'ARRAY', items: { type: 'OBJECT', properties: { box: BOX, readable: { type: 'BOOLEAN' } }, required: ['box', 'readable'] } };

export const INSPECT_SCHEMA = {
  type: 'OBJECT',
  properties: {
    view: { type: 'STRING', enum: VIEWS },
    car_box: BOX,
    car_fully_visible: { type: 'BOOLEAN' },
    obstruction: { type: 'STRING' },
    watermark: { type: 'OBJECT', properties: { present: { type: 'BOOLEAN' }, text: { type: 'STRING' }, box: BOX }, required: ['present'] },
    plates: { type: 'ARRAY', items: { type: 'OBJECT', properties: { box: BOX, readable: { type: 'BOOLEAN' }, masked: { type: 'BOOLEAN' } }, required: ['box', 'readable', 'masked'] } },
    vin: MARKS,
    issues: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['view', 'car_box', 'car_fully_visible', 'obstruction', 'watermark', 'plates', 'vin', 'issues'],
  propertyOrdering: ['view', 'car_box', 'car_fully_visible', 'obstruction', 'watermark', 'plates', 'vin', 'issues'],
};

export const VERIFY_SCHEMA = {
  type: 'OBJECT',
  properties: { plates: MARKS, vin: MARKS, readable: { type: 'BOOLEAN' } },
  required: ['plates', 'vin', 'readable'],
  propertyOrdering: ['plates', 'vin', 'readable'],
};

// [ymin, xmin, ymax, xmax] on 0-1000 → [x1, y1, x2, y2] in photo pixels, rounded outwards and clipped; null if not a box.
export function toPixels(box, { w, h }) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return null;
  const [ya, xa, yb, xb] = box.map((v) => Math.min(Math.max(v, 0), 1000));
  return [Math.floor(Math.min(xa, xb) * w / 1000), Math.floor(Math.min(ya, yb) * h / 1000), Math.ceil(Math.max(xa, xb) * w / 1000), Math.ceil(Math.max(ya, yb) * h / 1000)];
}

const hashOf = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex').slice(0, 12); };
const besideFile = (file, kind, hash) => `${file.replace(/\.[^./\\]+$/, '')}.${kind}-${hash}.json`;
const mime = (buf) => (buf[0] === 0x89 ? 'image/png' : 'image/jpeg');

// Ask once per photo, model and prompt; the answer is kept beside the photo.
async function askOnce(file, kind, { prompt, version, schema }, read, deps) {
  const model = privacySettings().gemini.model, buf = fs.readFileSync(file), size = imageSize(buf);
  if (!size) throw new Error(`${path.basename(file)} is not a JPEG or PNG photo.`);
  const kept = besideFile(file, kind, hashOf(buf, model, version, prompt, JSON.stringify(schema)));
  const cached = readJson(kept);
  if (cached) return cached;
  const { data } = await generateJson({ model, prompt, images: [{ buffer: buf, mime: mime(buf) }], schema }, deps);
  const answer = read(data, size, model);
  writeJson(kept, answer);
  return answer;
}

// Anything Gemini leaves out is read the cautious way: a plate is readable unless it says not, a watermark present.
const marks = (list, size) => list.map((m) => ({ box: toPixels(m.box, size), readable: m.readable !== false }));

export async function inspectPhoto(file, deps = {}) {
  const at = (deps.now ? deps.now() : new Date()).toISOString();
  return askOnce(file, 'inspect', { prompt: INSPECT_PROMPT, version: PROMPT_VERSION, schema: INSPECT_SCHEMA }, (d, size, model) => {
    if (!Array.isArray(d?.plates) || !Array.isArray(d?.vin)) throw new Error("Gemini's answer has no list of plates and VINs, so the photo cannot be cleared.");
    return {
      view: VIEWS.includes(d.view) ? d.view : 'other',
      carBox: toPixels(d.car_box, size),
      carFullyVisible: d.car_fully_visible === true,
      obstruction: (typeof d.obstruction === 'string' && d.obstruction.trim()) || null,
      watermark: { present: d.watermark?.present !== false, text: d.watermark?.text || '', box: toPixels(d.watermark?.box, size) },
      plates: d.plates.map((p) => ({ box: toPixels(p.box, size), readable: p.readable !== false, masked: p.masked === true })),
      vin: marks(d.vin, size),
      issues: Array.isArray(d.issues) ? d.issues.filter((i) => typeof i === 'string') : [],
      model, promptVersion: PROMPT_VERSION, at,
    };
  }, deps);
}

// On a redacted photo: is any character on any plate or VIN still readable? One readable mark is enough to say yes.
export async function verifyRedaction(file, deps = {}) {
  return askOnce(file, 'verify', { prompt: VERIFY_PROMPT, version: VERIFY_VERSION, schema: VERIFY_SCHEMA }, (d, size, model) => {
    const plates = marks(Array.isArray(d?.plates) ? d.plates : [], size), vin = marks(Array.isArray(d?.vin) ? d.vin : [], size);
    return { readable: d?.readable !== false || plates.some((p) => p.readable) || vin.some((v) => v.readable), plates, vin, model };
  }, deps);
}
