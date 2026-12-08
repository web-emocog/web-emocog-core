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
    if (fixture.options.interruptions) {
        const strictSource = source.replace(
            /this\.bpm\.setPresentationBoundary[^\n]*\n[^\n]*const sourceAllowed[^\n]*/,
            `const gazeContext = validTime?.context(performance.now());
             this.bpm.setValidTimeContext?.(gazeContext ?? null);
             const sourceAllowed = this.bpm.setCaptureQuality?.(frame) !== false && (!gazeContext || gazeContext.allowed);`);
        assert.notEqual(strictSource, source);
        const strict = await frameCoverage(strictSource, fixture.options);
        assert.deepEqual(compact(strict), fixture.expected);
        assert.equal(hash(strict.rows), fixture.traceSha256);
        for (const key of Object.keys(result.rows).filter(key => key !== 'physiology')) {
            assert.deepEqual(result.rows[key], strict.rows[key], `${key} routing must not change`);
        }
        assert.ok(result.physiology.heart > strict.physiology.heart);
        assert.ok(result.physiology.respiration > strict.physiology.respiration);
    } else {
        assert.deepEqual(compact(result), fixture.expected);
        assert.equal(hash(result.rows), fixture.traceSha256);
    }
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

test('5/10s minima improve mocked recovery without dropping any other module frame', async () => {
    const options = { profile: 'protocol_signals.v2', interruptions: true };
    const before = await frameCoverage(source, options);
    const after = await frameCoverage(source, { ...options, shorterMinimums: true });
    assert.ok(after.physiology.heart > before.physiology.heart);
    assert.ok(after.physiology.respiration > before.physiology.respiration);
    for (const key of Object.keys(before.rows)) {
        const routing = rows => key === 'physiology' ? rows.map(row => row.slice(0, 2)) : rows;
        assert.deepEqual(routing(after.rows[key]), routing(before.rows[key]), `${key} routing changed`);
    }
    assert.deepEqual(after.multimodal, before.multimodal);
    assert.equal(after.emotionValidFrames, before.emotionValidFrames);
    assert.equal(after.peak, 1); assert.equal(after.timersRemaining, 0);
});
