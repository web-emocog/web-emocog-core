import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHeatmapAccumulator } from '../../participant-web/js/web-page/heatmap.js';
const require = createRequire(import.meta.url);
const { assertPublishedPassiveValidTime } = require('../security/passive-valid-time');
const { filterPresentation } = require('../analytics/valid-time');

const policy = { schemaVersion: 'passive_valid_time.v1', enabled: true, maxExtensionRatio: .5, minSegmentMs: 1000 };
const definition = () => ({ blocks: [{ id: 'b', type: 'passive', content: { validTime: policy,
    responseMode: 'none', slides: [{ stimulusId: 'std_simple_black_square', duration: 2000 }] } }] });
function packet() {
    return { cognitiveResults: [{ blockId: 'b', trialId: 't', presentationId: 'p', onsetMs: 0,
        stimulusId: 'std_simple_black_square', task_id: 'passive_viewing', responseMode: 'none', qualityValid: true,
        validTime: { schemaVersion: 'passive_valid_time.v1', targetMs: 2000, maxDurationMs: 3000,
            actualMs: 2030, acceptedMs: 2000, extended: true, limitReached: false,
            acceptedSegments: [{ startMs: 0, endMs: 2000 }],
            excludedSegments: [{ startMs: 2000, endMs: 2030, reasons: ['measurement_unobserved'] }] } }],
        gaze_analytics: { presentations: [{ presentationId: 'p', blockId: 'b', trialId: 't',
            stimulusId: 'std_simple_black_square', presentationStartMs: 0, validObservationDurationMs: 2000,
            algorithm: { id: 'idt-fixation-heatmap', version: '1.2.0', parameters: {
                dispersionNorm: .04, minDurationMs: 100, maxGapMs: 100, qualityWeighting: 'latest_validated_segment' } },
            grid: { width: 2, height: 2, values: [0, 0, 0, 433] },
            fixationCountTotal: 2, fixationsTruncated: false,
            fixationPoints: [{ x: .5, y: .5, startMs: 100, durationMs: 200 },
                { x: .5, y: .5, startMs: 1800, durationMs: 233 }] }] } };
}
function sample(t, x = 50) {
    return { t, tRelMs: t, correctedX: x, correctedY: 50, x, y: 50, valid: true, onScreen: true,
        screenWidth: 100, screenHeight: 100, phase: 'cognitive_stimulus',
        blockId: 'b', trialId: 't', presentationId: 'p', stimulusId: 'std_simple_black_square',
        stimulusRect: { left: 0, top: 0, width: 100, height: 100 } };
}

test('new fixation support ends at the last capture after dispersion, without a borrowed initial delta', () => {
    const accumulator = createHeatmapAccumulator({ gridWidth: 2, gridHeight: 2 });
    accumulator.breakContinuity();
    for (let t = 0; t <= 2000; t += 50) accumulator.add(sample(t, t < 200 ? 50 : 70));
    const entry = accumulator.finalize().perStimulus[0];
    assert.equal(entry.algorithm.version, '1.3.0');
    assert.deepEqual(entry.fixationPoints.map(({ startMs, durationMs }) => ({ startMs, durationMs })),
        [{ startMs: 0, durationMs: 150 }, { startMs: 200, durationMs: 1800 }]);
    assert.equal(entry.grid.values.reduce((a, b) => a + b, 0), 1950);
    const input = packet(); input.gaze_analytics.presentations = [entry];
    assert.doesNotThrow(() => assertPublishedPassiveValidTime(input, definition()));
});

test('checkpoint round trip retains new support, while old accumulators are not relabelled or reinterpreted', () => {
    const accumulator = createHeatmapAccumulator({ gridWidth: 2, gridHeight: 2 });
    for (let t = 0; t <= 200; t += 50) accumulator.add(sample(t));
    const checkpoint = accumulator.snapshot();
    assert.equal(checkpoint.schemaVersion, 'heatmap_accumulator.v2');
    const restored = createHeatmapAccumulator({}, JSON.parse(JSON.stringify(checkpoint)));
    assert.deepEqual(restored.finalize(), accumulator.finalize());
    const old = structuredClone(checkpoint); old.schemaVersion = 'heatmap_accumulator.v1';
    old.perStimulus[0][1].acc.fixation.durationMs = 233;
    old.perStimulus[0][1].acc.fixation.qualityWeightedMs = 233;
    const legacy = createHeatmapAccumulator({}, old).finalize().perStimulus[0];
    assert.equal(legacy.algorithm.version, '1.2.0');
    assert.equal(legacy.fixationPoints[0].durationMs, 233);
    assert.throws(() => createHeatmapAccumulator({}, { ...checkpoint, schemaVersion: 'unknown' }), /Unsupported heatmap checkpoint/);
});

test('bounded legacy overhang can be stored unchanged but is excluded, never clipped, from gaze analytics', () => {
    const input = packet(), before = JSON.stringify(input);
    assert.doesNotThrow(() => assertPublishedPassiveValidTime(input, definition()));
    assert.equal(JSON.stringify(input), before);
    const filtered = filterPresentation(input.gaze_analytics.presentations[0], input.cognitiveResults[0]);
    assert.equal(filtered.fixationCountTotal, 1);
    assert.equal(filtered.validObservationDurationMs, 200);
    assert.deepEqual(filtered.fixationPoints.map(({ startMs, durationMs }) => ({ startMs, durationMs })),
        [{ startMs: 100, durationMs: 200 }]);
    assert.equal(filtered.grid.values.reduce((a, b) => a + b, 0), 200);
});

test('legacy recovery does not bypass published timing, identity, new-method bounds or observation budgets', () => {
    const changes = [
        p => { p.gaze_analytics.presentations[0].algorithm.version = '1.3.0'; },
        p => { p.gaze_analytics.presentations[0].algorithm = null; },
        p => { p.gaze_analytics.presentations[0].algorithm.parameters.maxGapMs = 500; },
        p => { p.gaze_analytics.presentations[0].fixationPoints[1].durationMs = 302; },
        p => { p.gaze_analytics.presentations[0].fixationPoints[1].startMs = 2010; },
        p => { p.gaze_analytics.presentations[0].stimulusId = 'foreign'; },
        p => { p.gaze_analytics.presentations[0].validObservationDurationMs = 2002; },
        p => { p.cognitiveResults[0].validTime.acceptedMs = 1; },
        p => { delete p.cognitiveResults[0].validTime; },
    ];
    for (const mutate of changes) {
        const input = packet(); mutate(input);
        assert.throws(() => assertPublishedPassiveValidTime(input, definition()), { code: 'valid_time_not_declared' });
    }
    const legacy = definition(); delete legacy.blocks[0].content.validTime;
    assert.throws(() => assertPublishedPassiveValidTime(packet(), legacy), { code: 'valid_time_not_declared' });
});

test('old and corrected fixation support are not silently combined in group heatmaps', () => {
    const { buildGroupHeatmap } = require('../analytics/metrics');
    const rows = ['1.2.0', '1.3.0'].map((version, index) => {
        const input = packet();
        input.gaze_analytics.schemaVersion = 'gaze_analytics.v1';
        input.gaze_analytics.presentations[0].algorithm.version = version;
        input.gaze_analytics.presentations[0].fixationPoints[1].durationMs = 200;
        return { id: index + 1, participant_id: 'synthetic-' + index, features_payload: input };
    });
    const result = buildGroupHeatmap(rows, { filters: { blockIds: ['b'], stimulusIds: ['std_simple_black_square'] } });
    assert.equal(result.status, 'no_data');
    assert.equal(result.reason, 'gaze_coordinate_mappings_mixed');
});
