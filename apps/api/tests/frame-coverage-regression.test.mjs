import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { frameCoverage } from './helpers/frame-coverage.mjs';

const source = readFileSync(new URL('../../participant-web/js/session-runtime/frame-pipeline.js', import.meta.url), 'utf8');
const baseline = JSON.parse(readFileSync(new URL('./fixtures/frame-coverage-baseline.json', import.meta.url), 'utf8'));
const hash = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const compact = result => ({ ...result, rows: Object.fromEntries(Object.entries(result.rows).map(([key, rows]) => [key, rows.length])) });

for (const fixture of baseline.cases) test(`module routing/publication coverage matches pre-FPS PR199: ${JSON.stringify(fixture.options)}`, async () => {
    const result = await frameCoverage(source, fixture.options);
    assert.deepEqual(compact(result), fixture.expected);
    assert.equal(hash(result.rows), fixture.traceSha256, 'the same capture timestamps and emitted values must reach every consumer');
    assert.equal(result.peak, 1); assert.equal(result.timersRemaining, 0);
    assert.ok(result.physiology.heart > 0 && result.physiology.respiration > 0 && result.emotionValidFrames > 0,
        'equal missing channels cannot count as a successful coverage control');
    assert.ok(!result.issues.includes('frame_pipeline_exception'));
});

test('coverage control detects silent removal of a downstream physiology consumer', async () => {
    const changed = source.replace('const sample = hasLandmarks &&', 'const sample = false && hasLandmarks &&');
    assert.notEqual(changed, source);
    const result = await frameCoverage(changed, baseline.cases[1].options);
    assert.equal(result.physiology.heart, 0);
    assert.notEqual(hash(result.rows), baseline.cases[1].traceSha256);
    assert.notDeepEqual(compact(result), baseline.cases[1].expected);
});
