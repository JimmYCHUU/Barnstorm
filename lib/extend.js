// Instagram: Gemini draws the wall above and the floor below a lot photo, so the car can sit in the middle of the taller picture
// (Jim, 2 Nov 2026: "keep the vehicle in middle section"; the free fill in templates/fill.js manages the wall but not a floor).
// Barnstorm sends the photo on a 4:5 canvas with empty grey bands, plates blurred, and the card draws the original photo over the
// middle again, so the car is never Gemini's. The result is kept beside the photo, and so is a refusal, so a photo is paid for once.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { extendScene, photoSettings } from './providers/gemini.js';
import { hallCanvas, hallCheck } from './render.js';

const VERSION = 1;           // raise when the prompt or the canvas changes, to draw every hall again
const MOVED = 16;            // hallCheck's diff above which the photo is taken to have been moved or changed

export function hallFile(card) {
  if (card.template !== 'lot-card' || !card.photo?.file) return null;
  const key = crypto.createHash('sha1').update(JSON.stringify([VERSION, card.photo.file, photoSettings().model])).digest('hex').slice(0, 12);
  return `${card.photo.file.replace(/\.(jpe?g|png)$/i, '')}.hall-${key}.png`;
}
const refusal = (file) => file.replace(/\.png$/, '.refused.json');

// The drawn hall for this card's photo, if there is one.
export const hallFor = (card) => { const f = hallFile(card); return f && fs.existsSync(f) ? f : undefined; };

// {file} when the hall is drawn (now or before); {skip: reason} when this photo is not to have one, remembered so nothing is sent
// again; throws a UserError when Gemini could not do it this time (billing, a rate limit), so the post can say why.
export async function extendPhoto(card, deps = {}) {
  const file = hallFile(card);
  if (!file) return { skip: 'not a lot card' };
  if (fs.existsSync(file)) return { file };
  if (fs.existsSync(refusal(file))) return { skip: JSON.parse(fs.readFileSync(refusal(file), 'utf8')).reason };
  const refuse = (reason) => { fs.writeFileSync(refusal(file), JSON.stringify({ reason, at: new Date().toISOString() }, null, 2)); return { skip: reason }; };
  const canvas = await (deps.hallCanvas || hallCanvas)(card.photo.file, card.blur || []);
  // An auction label at the top edge would be drawn on up the picture; such a photo keeps navy bands, and nothing is sent.
  if (canvas.label) return refuse('auction label at the top edge of the photo');
  const out = await (deps.extendScene || extendScene)(canvas.png, deps);
  if (Math.abs(out.size.w / out.size.h - 0.8) > 0.02) return refuse(`Gemini sent back a ${out.size.w}x${out.size.h} picture, not 4:5`);
  const chk = await (deps.hallCheck || hallCheck)(canvas.png, out.buf, canvas.rect);
  if (chk.flat) return refuse('Gemini left the bands empty');
  if (chk.diff > MOVED) return refuse(`Gemini moved or changed the photo (difference ${chk.diff.toFixed(1)})`);
  fs.writeFileSync(file, out.buf);
  return { file, model: out.model };
}
