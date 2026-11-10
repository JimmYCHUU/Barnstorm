import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedToUtc, dateIn, isoInZone, addHours } from '../lib/time.js';

test('time: 19:00 in Dublin in winter is 19:00 UTC', () => {
  assert.equal(zonedToUtc('2026-11-13', '19:00', 'Europe/Dublin').toISOString(), '2026-11-13T19:00:00.000Z');
});

test('time: 19:00 in Dublin in summer is 18:00 UTC', () => {
  assert.equal(zonedToUtc('2026-07-10', '19:00', 'Europe/Dublin').toISOString(), '2026-07-10T18:00:00.000Z');
});

test('time: 12:00 in New York in November is 17:00 UTC', () => {
  assert.equal(zonedToUtc('2026-11-13', '12:00', 'America/New_York').toISOString(), '2026-11-13T17:00:00.000Z');
});

test('time: midnight in Tokyo is 15:00 UTC the day before', () => {
  assert.equal(zonedToUtc('2026-11-14', '00:00', 'Asia/Tokyo').toISOString(), '2026-11-13T15:00:00.000Z');
});

test('time: across a DST change the wall-clock time is kept', () => {
  // Europe moves back on 25 Oct 2026; 19:00 local is 18:00 UTC before and 19:00 UTC after.
  assert.equal(zonedToUtc('2026-10-24', '19:00', 'Europe/London').toISOString(), '2026-10-24T18:00:00.000Z');
  assert.equal(zonedToUtc('2026-10-26', '19:00', 'Europe/London').toISOString(), '2026-10-26T19:00:00.000Z');
});

test('time: dateIn gives the calendar date in a timezone', () => {
  const t = new Date('2026-11-13T20:30:00Z');
  assert.equal(dateIn('Asia/Tokyo', t), '2026-11-14');
  assert.equal(dateIn('America/New_York', t), '2026-11-13');
  assert.equal(dateIn('UTC', t), '2026-11-13');
});

test('time: isoInZone writes the local time with its offset', () => {
  const t = new Date('2026-11-13T17:00:00Z');
  assert.equal(isoInZone(t, 'America/New_York'), '2026-11-13T12:00:00-05:00');
  assert.equal(isoInZone(t, 'Asia/Nicosia'), '2026-11-13T19:00:00+02:00');
  assert.equal(isoInZone(t, 'UTC'), '2026-11-13T17:00:00+00:00');
});

test('time: addHours', () => {
  assert.equal(addHours(new Date('2026-11-13T17:00:00Z'), -30).toISOString(), '2026-11-12T11:00:00.000Z');
});

test('time: a malformed date or time is refused', () => {
  assert.throws(() => zonedToUtc('13/11/2026', '19:00', 'UTC'), /date/);
  assert.throws(() => zonedToUtc('2026-11-13', '7pm', 'UTC'), /time/);
});
