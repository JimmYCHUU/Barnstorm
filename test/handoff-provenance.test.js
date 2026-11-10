import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vehiclesOf } from '../lib/handoff/manifest.js';

import { buildManifest } from '../lib/handoff/manifest.js';

// The runner-up a manifest reports must be a caption that could have been used, not one the gates rejected.
test('handoff: the caption runner-up is the best alternative that passed the gates', () => {
  const post = { id: 'p', market: 'us', topic: 'how-it-works', plannedFor: '2026-11-11', cards: [], design: 10,
    caption: { a: 'A', b: 'B', chosen: 'a', platforms: { facebook: 'A', instagram: 'A' },
      selection: { candidateId: 'hiw:a', angle: 'how-it-works', score: 0.67, reasoning: 'r',
        alternatives: [{ id: 'hiw:b', angle: 'how-it-works', total: 0.64, valid: false }, { id: 'x:c', angle: 'x', total: 0.5, valid: true }] } } };
  const m = buildManifest(post, { revision: 1, contentHash: 'h', schedule: { publishAt: new Date('2026-11-11T17:00:00Z'), timezone: 'America/New_York', notAfter: null },
    validation: { passed: true, checks: [] }, generation: {}, media: { facebook: [], instagram: [], instagram3x4: [] } });
  assert.deepEqual(m.generation.caption_selection.runner_up, { candidate_id: 'x:c', angle: 'x', score: 0.5 });
});

// The photo pipeline records every check that cleared a photo as a list; the manifest carries it as one line of text,
// which is what the v1 schema promises the publisher.
test('handoff: a photo cleared by several checks lists them as one line in the manifest', () => {
  const post = { topic: 'live-lots', cards: [{ kind: 'lot', facts: { id: '2723320', make: 'SUZUKI', model: 'JIMNY', year: 2022 },
    photo: { url: 'https://p/1', source: 'auction', rights: { allowed: true, source: 'auction', house: 'CAA Chubu', watermark: false, checkedBy: ['gemini-3.8-flash', 'label-detector'] },
      privacy: { verified: true, regions: [[1, 2, 3, 4]], detectors: ['yolo-v9-t-640-license-plates-end2end.onnx', 'gemini-3.8-flash'] } } }] };
  const [v] = vehiclesOf(post);
  assert.equal(v.image_provenance.checked_by, 'gemini-3.8-flash, label-detector');
  assert.equal(v.image_provenance.watermark_check, 'none-detected');
  assert.deepEqual(v.privacy, { regions_redacted: 1, verified: true, detectors: ['yolo-v9-t-640-license-plates-end2end.onnx', 'gemini-3.8-flash'] });
});
