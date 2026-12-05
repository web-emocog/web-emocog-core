import test from 'node:test';
import assert from 'node:assert/strict';
import { appendGazeHistory, captureGazeHistory, attachMovementSummary,
    liveGazeMovementSnapshot } from '../../participant-web/js/session-runtime/gaze-history.mjs';
import { movementStreamSummary, buildAttentionMetrics } from '../../participant-web/js/gaze-tracker/attention-metrics.js';
import { CheckpointBuilder } from '../../participant-web/js/session-runtime/checkpoint-builder.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';

const point = i => ({ t: 1000000 + i * 50, tRelMs: i * 50, correctedX: 150 + Math.min(i, 3) * 100,
    correctedY: 350, valid: true, confidence: .9, onScreen: true, screenWidth: 1000, screenHeight: 700,
    phase: 'cognitive_stimulus', blockId: 'block', trialId: 'trial', presentationId: 'show', stimulusId: 'static',
    stimulusRect: { left: 0, top: 0, width: 1000, height: 700 } });

test('early movement totals survive cap eviction and restore without any raw gaze or eye rows', async () => {
    const data = { ids: { session: 'movement-retention' }, eyeTracking: [] }, runtime = {};
    for (let i = 0; i < 32010; i++) {
        const sample = point(i);
        appendGazeHistory(data, runtime, sample);
        data.eyeTracking.push(sample);
        if (data.eyeTracking.length > 32000) data.eyeTracking.splice(0, data.eyeTracking.length - 30000);
    }
    captureGazeHistory(data, runtime);
    const expected = movementStreamSummary(data.gazeMovementState, data.ids.session);
    assert.equal(expected.scope, 'since_start'); assert.equal(expected.saccadeCount, 1);
    assert.equal(expected.gazeDurationMs, 32009 * 50);
    assert.equal(buildAttentionMetrics({ eyeTracking: data.eyeTracking }).global.saccadesAndFixations.saccadeCount, 0);
    assert.equal(liveGazeMovementSnapshot(data, runtime).saccadeCount, 1);
    const final = buildAggregatesPayload(data, { forIngest: true });
    assert.deepEqual(final.gaze_analytics.streamMovements, expected);
    assert.equal(Object.hasOwn(final, 'gazeMovementState'), false);
    const restored = JSON.parse(JSON.stringify({ ids: data.ids, heatmapState: data.heatmapState,
        gazeMovementState: data.gazeMovementState, eyeTracking: [], eyeSignals: [] }));
    const nextRuntime = {};
    captureGazeHistory(restored, nextRuntime);
    assert.deepEqual(movementStreamSummary(restored.gazeMovementState, restored.ids.session), expected);
    const builder = new CheckpointBuilder();
    for (const activeMeasurement of [false, true]) {
        const packet = await builder.build(restored, null, { activeMeasurement });
        assert.deepEqual(packet.gaze_analytics.streamMovements, expected);
        assert.equal(Object.hasOwn(packet, 'gazeMovementState'), false);
    }
    const firstAfterReload = point(32020);
    appendGazeHistory(restored, nextRuntime, firstAfterReload); restored.eyeTracking.push(firstAfterReload);
    captureGazeHistory(restored, nextRuntime);
    assert.equal(restored.gazeMovementState.observedMs, expected.gazeDurationMs);
});

test('legacy restored histories without movement counters are explicitly retained-from-resume', () => {
    const data = { ids: { session: 'legacy' }, eyeTracking: [point(0), point(1), point(2)] }, runtime = {};
    captureGazeHistory(data, runtime);
    const restored = { ...JSON.parse(JSON.stringify(data)), gazeMovementState: undefined };
    captureGazeHistory(restored, {});
    assert.equal(restored.gazeMovementState.scope, 'retained_from_resume');
    const packet = { gaze_analytics: { schemaVersion: 'gaze_analytics.v1' } };
    attachMovementSummary(packet, restored);
    assert.equal(packet.gaze_analytics.streamMovements.scope, 'retained_from_resume');
    const retainedOnly = { ids: data.ids, eyeTracking: [point(10), point(11)],
        experimentMeta: { checkpointRetention: { eyeTracking: { sourceWindowEvictedCount: 10 } } } };
    captureGazeHistory(retainedOnly, {});
    assert.equal(retainedOnly.gazeMovementState.scope, 'retained_from_resume');
});

test('checkpoints do not repeatedly commit an open fixation, and zero support is not manufactured', () => {
    const data = { ids: { session: 'dwell' }, eyeTracking: [] }, runtime = {};
    for (let i = 0; i < 10; i++) {
        const sample = { ...point(i), correctedX: 450 };
        appendGazeHistory(data, runtime, sample); data.eyeTracking.push(sample);
        captureGazeHistory(data, runtime);
    }
    assert.equal(data.gazeMovementState.fixationCount, 1);
    assert.equal(data.gazeMovementState.fixationDurationMs, 450);
    captureGazeHistory(data, runtime);
    assert.equal(data.gazeMovementState.fixationCount, 1);
});
