import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyVehicle, postClaims, expectedClaims, blockedClaims, claimsOfPost, FACETS } from '../lib/taxonomy.js';

const car = (o) => ({ make: 'TOYOTA', model: 'X', engineCc: 1800, seats: 5, fuel: 'Petrol', transmission: 'Automatic', ...o });

test('taxonomy: a 660cc car is kei, even a Jimny (the Jimny Sierra is a 4x4)', () => {
  assert.equal(classifyVehicle(car({ make: 'SUZUKI', model: 'JIMNY', engineCc: 660, drive: '4WD' })).body, 'kei');
  assert.equal(classifyVehicle(car({ make: 'SUZUKI', model: 'JIMNY SIERRA', engineCc: 1460 })).body, 'suv-4wd');
  assert.equal(classifyVehicle(car({ make: 'HONDA', model: 'N BOX', engineCc: 658 })).body, 'kei');
});

test('taxonomy: model library decides the body: Alphard, Land Cruiser, Hiace, Skyline GT-R, Prius', () => {
  assert.equal(classifyVehicle(car({ model: 'ALPHARD' })).body, 'people-carrier');
  assert.equal(classifyVehicle(car({ model: 'LAND CRUISER PRADO', seats: 8 })).body, 'suv-4wd');
  assert.equal(classifyVehicle(car({ model: 'HIACE VAN', engineCc: 2800, fuel: 'Diesel' })).body, 'van-camper');
  assert.equal(classifyVehicle(car({ make: 'NISSAN', model: 'SKYLINE', modelCode: 'BNR32', transmission: 'Manual' })).body, 'sports');
  assert.equal(classifyVehicle(car({ model: 'PRIUS', fuel: 'Hybrid' })).body, 'small-hatch');
  assert.equal(classifyVehicle(car({ make: 'HONDA', model: 'CR-V' })).body, 'suv-4wd');
  assert.equal(classifyVehicle(car({ make: 'NISSAN', model: 'X-TRAIL' })).body, 'suv-4wd');
});

test('taxonomy: an estate version of a saloon is a wagon, a car named VAN is a van', () => {
  assert.equal(classifyVehicle(car({ model: 'CROWN STATION WAGON', seats: 8 })).body, 'wagon');
  assert.equal(classifyVehicle(car({ model: 'MARK II WAGON' })).body, 'wagon');
  assert.equal(classifyVehicle(car({ model: 'COROLLA VAN' })).body, 'van-camper');
});

test('taxonomy: Suzuki mild hybrids listed as petrol stay petrol; e-POWER is a hybrid whatever the listing says', () => {
  assert.equal(classifyVehicle(car({ make: 'SUZUKI', model: 'SPACIA CUSTOM', variant: 'HYBRID XS', engineCc: 660 })).powertrain, 'petrol');
  assert.equal(classifyVehicle(car({ make: 'NISSAN', model: 'NOTE', variant: 'E POWER X', fuel: 'Petrol' })).powertrain, 'hybrid');
});

// Live run, 10 Nov 2026: the UK "sports" category returned a Micra C+C, a March NISMO and a Levorg STI Sport, all filed
// as hatchbacks or wagons, so the post claimed "small-hatch".
test('taxonomy: sporty trims and convertibles of everyday cars are sports cars; a car named WAGON is a wagon', () => {
  assert.equal(classifyVehicle(car({ make: 'NISSAN', model: 'MARCH', variant: 'NISMO', engineCc: 1200 })).body, 'sports');
  assert.equal(classifyVehicle(car({ make: 'NISSAN', model: 'MICRA C+C', variant: 'C+C', engineCc: 1600 })).body, 'sports');
  assert.equal(classifyVehicle(car({ make: 'SUBARU', model: 'LEVORG', variant: 'STI SPORT EX 4WD', engineCc: 1800 })).body, 'sports');
  assert.equal(classifyVehicle(car({ make: 'TOYOTA', model: 'YARIS', variant: 'GR SPORT', engineCc: 1500 })).body, 'sports');
  assert.equal(classifyVehicle(car({ make: 'TOYOTA', model: 'CROWN MAJESTA', variant: 'BASE GRADE', engineCc: 3500 })).body, 'sedan');
  assert.equal(classifyVehicle(car({ make: 'TOYOTA', model: 'COROLLA WAGON', variant: 'HYBRID', engineCc: 1800 })).body, 'wagon');
  // A sporty trim never turns a people carrier, a van or an SUV into a sports car.
  assert.equal(classifyVehicle(car({ make: 'TOYOTA', model: 'VOXY', variant: 'GR SPORT', engineCc: 2000 })).body, 'people-carrier');
});

test('taxonomy: an unknown model with seven seats is a people carrier; a small engine is a small hatch', () => {
  assert.equal(classifyVehicle(car({ model: 'MYSTERY', seats: 7 })).body, 'people-carrier');
  assert.equal(classifyVehicle(car({ model: 'MYSTERY', engineCc: 1300 })).body, 'small-hatch');
  assert.equal(classifyVehicle(car({ model: 'MYSTERY', engineCc: null, seats: null })).body, 'other');
});

test('taxonomy: a listing body type is used when the model is unknown', () => {
  assert.equal(classifyVehicle(car({ model: 'MYSTERY', body: 'Truck, Van, Other', engineCc: 2000 })).body, 'van-camper');
  assert.equal(classifyVehicle(car({ model: 'MYSTERY', body: 'Coupe' })).body, 'sports');
});

test('taxonomy: powertrain and gearbox facets', () => {
  assert.equal(classifyVehicle(car({ fuel: 'Hybrid' })).powertrain, 'hybrid');
  assert.equal(classifyVehicle(car({ model: 'SERENA E POWER', fuel: 'Petrol' })).powertrain, 'hybrid');
  assert.equal(classifyVehicle(car({ model: 'LEAF', fuel: 'Electric' })).powertrain, 'ev');
  assert.equal(classifyVehicle(car({ fuel: 'Diesel' })).powertrain, 'diesel');
  assert.equal(classifyVehicle(car({})).powertrain, 'petrol');
  assert.equal(classifyVehicle(car({ transmission: 'Manual' })).gearbox, 'manual');
  assert.equal(classifyVehicle(car({ transmission: '5MT' })).gearbox, 'manual');
  assert.equal(classifyVehicle(car({})).gearbox, 'auto');
});

test('taxonomy: a post claims every facet value held by at least half its cars', () => {
  const f = (body, powertrain = 'petrol', gearbox = 'auto') => ({ body, powertrain, gearbox });
  // Toyota theme: 2 hybrids of 4 → claims hybrid, even though the theme is called "Toyota".
  assert.deepEqual(postClaims([f('small-hatch', 'hybrid'), f('people-carrier', 'hybrid'), f('suv-4wd'), f('sedan')]).sort(), ['hybrid']);
  assert.deepEqual(postClaims([f('people-carrier', 'hybrid'), f('people-carrier', 'hybrid'), f('people-carrier'), f('suv-4wd')]).sort(), ['hybrid', 'people-carrier']);
  assert.deepEqual(postClaims([f('sports', 'petrol', 'manual')]).sort(), ['manual', 'sports']);
  // petrol, automatic and "other" are the default, not a category.
  assert.deepEqual(postClaims([f('other'), f('other')]), []);
  assert.deepEqual(postClaims([]), []);
});

test('taxonomy: collections declare the claims they are expected to make', () => {
  assert.deepEqual(expectedClaims('family-7-seaters'), ['people-carrier']);
  assert.deepEqual(expectedClaims('eight-seaters'), ['people-carrier']);
  assert.deepEqual(expectedClaims('hybrid'), ['hybrid']);
  assert.deepEqual(expectedClaims('manual-sports').sort(), ['manual', 'sports']);
  assert.deepEqual(expectedClaims('toyota'), []);
  assert.deepEqual(expectedClaims('no-such-thing'), []);
});

test('taxonomy: blocked claims are those of the same Page within six days either side', () => {
  const entries = [
    { market: 'ie', date: '2026-11-16', claims: ['hybrid'], id: 'a' },
    { market: 'ie', date: '2026-11-10', claims: ['people-carrier'], id: 'b' },   // 7 days before the 17th: outside
    { market: 'uk', date: '2026-11-17', claims: ['sports'], id: 'c' },           // another Page
    { market: 'ie', date: '2026-11-23', claims: ['kei'], id: 'd' },               // 6 days after: inside
  ];
  assert.deepEqual([...blockedClaims('ie', '2026-11-17', entries)].sort(), ['hybrid', 'kei']);
  assert.deepEqual([...blockedClaims('ie', '2026-11-17', entries, { excludeId: 'a' })].sort(), ['kei']);
});

test('taxonomy: claimsOfPost reads cards, falling back to classifying their facts', () => {
  const post = { cards: [{ facts: { make: 'TOYOTA', model: 'ALPHARD', fuel: 'Hybrid', engineCc: 2500 } }, { facets: { body: 'people-carrier', powertrain: 'hybrid', gearbox: 'auto' } }] };
  assert.deepEqual(claimsOfPost(post).sort(), ['hybrid', 'people-carrier']);
  assert.deepEqual(claimsOfPost({ topic: 'how-it-works', cards: [{ kind: 'info' }] }), []);
});

test('taxonomy: every facet value is listed', () => {
  assert.ok(FACETS.body.includes('van-camper') && FACETS.powertrain.includes('ev') && FACETS.gearbox.includes('manual'));
});
