// Dates and times in named timezones, with no library: posts go out at a local time in each market (Europe/Dublin,
// America/New_York...), auctions run on Japan dates, and the server itself may be on UTC. Everything that schedules uses
// these helpers instead of the machine's own timezone.

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

// The parts of an instant as a wall clock in `tz` shows them.
function partsIn(tz, t) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(t).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

// Minutes `tz` is ahead of UTC at instant t.
function offsetMinutes(tz, t) {
  const p = partsIn(tz, t);
  return Math.round((Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(t.getTime() / 1000) * 1000) / 60000);
}

// The instant when the wall clock in `tz` reads `date` `time` ("2026-11-13", "19:00").
export function zonedToUtc(date, time, tz) {
  if (!DATE.test(date)) throw new Error(`Not a date: "${date}" (use YYYY-MM-DD)`);
  if (!TIME.test(time)) throw new Error(`Not a time: "${time}" (use HH:MM)`);
  const [y, mo, d] = date.split('-').map(Number), [h, mi] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // Two passes settle the offset even when the guess lands on the other side of a daylight-saving change.
  let t = guess - offsetMinutes(tz, new Date(guess)) * 60000;
  t = guess - offsetMinutes(tz, new Date(t)) * 60000;
  return new Date(t);
}

// The calendar date ("YYYY-MM-DD") in `tz` at instant `t`.
export function dateIn(tz, t = new Date()) {
  const p = partsIn(tz, t);
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

// "2026-11-13T12:00:00-05:00": the instant written as local time in `tz` with its offset.
export function isoInZone(t, tz) {
  const p = partsIn(tz, t), off = offsetMinutes(tz, t), pad = (n) => String(n).padStart(2, '0');
  const sign = off < 0 ? '-' : '+', a = Math.abs(off);
  return `${p.y}-${pad(p.mo)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export const addHours = (t, h) => new Date(t.getTime() + h * 3600e3);
