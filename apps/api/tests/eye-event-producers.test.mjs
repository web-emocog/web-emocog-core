import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAttentionMetrics, createGazeMovementAccumulator, liveBlinkSnapshot,
    movementStreamSummary } from '../../participant-web/js/gaze-tracker/attention-metrics.js';
import { trainingTargetsNear, BENCHMARK_POSITIONS, CALIBRATION_POSITIONS,
    calibrationCapturePolicy, createCalibrationCapture, assessCalibrationFrame } from '../../participant-web/js/gaze-tracker/calibration-capture.mjs';
import topology from './fixtures/gaze-topology.js';
import { validationTargetCoverage } from '../../participant-web/js/gaze-tracker/validation-sampling.mjs';
import { assessCorrectionBenchmark, calculateValidationMetrics,
    validationMeetsTargetLimits } from '../../participant-web/js/gaze-tracker/validation-metrics.mjs';

const gaze = (t, x, fields = {}) => ({ t, correctedX: x, correctedY: 350, valid: true,
    onScreen: true, screenWidth: 1000, screenHeight: 700, ...fields });
const sweep = [150, 250, 350, 450, 450, 450].map((x, i) => gaze(i * 50, x));
const movement = rows => buildAttentionMetrics({ eyeTracking: rows }).global;
const eyes = kind => Array.from({ length: 61 }, (_, i) => {
    const t = i * 50, closed = t >= 1200 && t < 1400;
    const leftEAR = closed ? .08 : .3;
    const rightEAR = kind === 'bilateral' && closed ? .08 : .3;
    if (kind === 'average') return { t, earAvg: closed ? .08 : .3 };
    return { t, leftEAR, rightEAR: kind === 'missing' && closed ? null : rightEAR,
        earAvg: kind === 'missing' && closed ? .08 : (leftEAR + rightEAR) / 2 };
});

test('one continuous fast run is one event, and a disconnected tail adds no exposure', () => {
    for (const rows of [sweep, [...sweep, gaze(30250, 450)]]) {
        const result = movement(rows);
        assert.equal(result.saccadesAndFixations.saccadeCount, 1);
        assert.equal(result.gazeDurationMs, 250);
        assert.equal(result.saccadesAndFixations.saccadeRatePerMin, 240);
    }
});

test('rejection, presentation changes and viewport changes sever movement runs', () => {
    for (const fields of [{ valid: false }, { correctedX: null }, { presentationId: 'other' }, { screenWidth: 2000 }]) {
        const result = movement([gaze(0, 100), gaze(50, 200), gaze(100, 300, fields), gaze(150, 600), gaze(200, 700)]);
        assert.equal(result.saccadesAndFixations.saccadeCount, 2);
        assert.equal(result.gazeDurationMs, 100);
    }
});

test('dispersion limits a slow drift rather than declaring one long fixation', () => {
    const result = movement(Array.from({ length: 21 }, (_, i) => gaze(i * 50, 100 + i * 10)));
    assert.ok(result.saccadesAndFixations.fixationCount > 1);
    assert.ok(result.saccadesAndFixations.fixationMeanDurationMs <= 250);
    assert.ok(result.saccadesAndFixations.fixationDispersion <= .04);
    assert.equal(result.saccadesAndFixations.saccadeCount, 0);
});

test('unknown exposure is null, while observed zero movements is zero', () => {
    const accumulator = createGazeMovementAccumulator();
    assert.equal(accumulator.snapshot().saccadeCount, null);
    accumulator.add(gaze(0, 100)); accumulator.add(gaze(50, 100));
    assert.equal(accumulator.snapshot().saccadeCount, 0);
    assert.equal(accumulator.snapshot().saccadeRatePerMin, 0);
    assert.equal(accumulator.snapshot().gazeDurationMs, 50);
});

test('blinkCount remains merged closure count; bilateral and unilateral classes stay distinct', () => {
    const bilateral = buildAttentionMetrics({ eyeSignals: eyes('bilateral') }).global.blinkDynamics;
    const unilateral = buildAttentionMetrics({ eyeSignals: eyes('unilateral') }).global.blinkDynamics;
    assert.equal(bilateral.blinkCount, 1); assert.equal(unilateral.blinkCount, 1);
    assert.equal(bilateral.bilateralBlinkCount, 1); assert.equal(bilateral.unilateralClosureCount, 0);
    assert.equal(unilateral.bilateralBlinkCount, 0); assert.equal(unilateral.unilateralClosureCount, 1);
    assert.equal(bilateral.blinkObservedMs, 2500);
    assert.equal(bilateral.bilateralEyeObservedMs, 2500);
    assert.equal(bilateral.bilateralBlinkRatePerMin, 24);
    assert.equal(bilateral.blinks.some(event => Object.hasOwn(event, 'laterality')), false);
});

test('an absent opposite eye or an average-only legacy EAR cannot establish laterality', () => {
    const missing = buildAttentionMetrics({ eyeSignals: eyes('missing') }).global.blinkDynamics;
    assert.equal(missing.blinkCount, 1); assert.equal(missing.bilateralBlinkCount, 0);
    assert.equal(missing.unilateralClosureCount, 0); assert.equal(missing.unclassifiedClosureCount, 1);
    const average = buildAttentionMetrics({ eyeSignals: eyes('average') }).global.blinkDynamics;
    assert.equal(average.blinkCount, 1); assert.equal(average.bilateralEyeObservedMs, 0);
    assert.equal(average.bilateralBlinkCount, null); assert.equal(average.bilateralBlinkRatePerMin, null);
    assert.equal(average.unclassifiedClosureCount, 1);
});

test('eye observation denominators exclude gaps and duplicates, but not a mere change of trial', () => {
    const rows = eyes('bilateral'), expected = buildAttentionMetrics({ eyeSignals: rows }).global;
    for (const extra of [[...rows, { ...rows.at(-1), t: 33000 }], [...rows, ...rows]]) {
        const result = buildAttentionMetrics({ eyeSignals: extra }).global;
        assert.equal(result.eyeDurationMs, expected.eyeDurationMs);
        assert.equal(result.blinkDynamics.blinkObservedMs, expected.blinkDynamics.blinkObservedMs);
        assert.equal(result.blinkDynamics.bilateralBlinkRatePerMin, expected.blinkDynamics.bilateralBlinkRatePerMin);
    }
    const changed = rows.map(row => ({ ...row, trialId: row.t >= 1250 ? 'b' : 'a' }));
    assert.equal(buildAttentionMetrics({ eyeSignals: changed }).global.blinkDynamics.bilateralBlinkCount, 1);
});

test('live blink evidence is bounded and stale eye data cannot look freshly measured', () => {
    assert.equal(liveBlinkSnapshot(eyes('bilateral'), 3251), null);
    assert.equal(liveBlinkSnapshot(eyes('bilateral'), 2999), null);
    assert.equal(liveBlinkSnapshot(eyes('bilateral'), 3000).bilateralBlinkCount, 1);
    assert.equal(buildAttentionMetrics({}).global.blinkDynamics.blinkRatePerMin, null);
});

test('eye-history coverage uses EAR retention evidence, not gaze eviction counts', () => {
    const build = addition => buildAttentionMetrics({ eyeSignals: eyes('bilateral'), ...addition }).coverage.eyeSignals;
    assert.equal(build({ experimentMeta: { checkpointRetention: { eyeSignals: { sourceWindowEvictedCount: 1 } } } }), 'retained_window');
    assert.equal(build({ experimentMeta: { checkpointRetention: { eyeSignals: { coverage: 'source_retained_window' } } } }), 'retained_window');
    assert.equal(build({ experimentMeta: { storageRecovery: { signalSeriesIncomplete: true } } }), 'incomplete_recovered_series');
    assert.equal(build({ experimentMeta: { checkpointRetention: { eyeTracking: { sourceWindowEvictedCount: 100 } } } }), 'whole_measured_session');
});

test('repair targets come from the calibration grid, never the independent benchmark', () => {
    const repaired = trainingTargetsNear(BENCHMARK_POSITIONS);
    assert.equal(repaired.length, BENCHMARK_POSITIONS.length);
    assert.equal(new Set(repaired).size, repaired.length);
    assert.ok(repaired.every(target => CALIBRATION_POSITIONS.includes(target)));
    assert.ok(repaired.every(target => !BENCHMARK_POSITIONS.some(point => point.x === target.x && point.y === target.y)));
    assert.throws(() => trainingTargetsNear([{ x: NaN, y: 1 }]));
});

test('fresh calibration frames with missing or nonfinite pose fail closed without relaxed retries', () => {
    const policy = calibrationCapturePolicy({ x: 50, y: 50 });
    const frame = timestamp => ({ timestamp, landmarks: topology.landmarksForGaze(.3, .4),
        eyes: { bothOpen: true }, pose: { yaw: 0, pitch: 0, roll: 0, status: 'ok' } });
    for (const pose of [undefined, null, {}, { status: 'ok' }, { yaw: 0, pitch: 0, roll: NaN, status: 'ok' },
        { yaw: 0, pitch: Infinity, roll: 0 }, { yaw: '0', pitch: 0, roll: 0 }]) {
        const capture = createCalibrationCapture({ start: 100, wallStart: 1000, policy });
        for (let t = 100; t < 100 + policy.minFrames; t++) {
            const candidate = { ...frame(t), pose };
            assert.equal(assessCalibrationFrame(candidate, policy).poseRejected, true);
            capture.observe(candidate, t);
        }
        const result = capture.finish();
        assert.equal(result.summary.accepted, false);
        assert.equal(result.summary.invalidPose, policy.minFrames);
        assert.deepEqual(result.frames, []);
    }
    const capture = createCalibrationCapture({ start: 100, wallStart: 1000, policy });
    for (let t = 100; t < 100 + policy.minFrames - 1; t++) capture.observe(frame(t), t);
    capture.observe({ ...frame(200), pose: { status: 'ok' } }, 200);
    for (let t = 201; t < 201 + policy.minFrames - 1; t++) capture.observe(frame(t), t);
    assert.equal(capture.finish().summary.accepted, false);
    assert.deepEqual(calibrationCapturePolicy({ x: 50, y: 50, failedClicks: 999 }), policy);
});

const viewport = { width: 1000, height: 1000 };
const targets = (rawErrors, candidateErrors) => rawErrors.map((raw, pointIndex) => ({ pointIndex,
    samples: Array.from({ length: 12 }, (_, i) => ({ t: i, targetX: 500, targetY: 500,
        rawX: 500 + raw, rawY: 500, gazeX: 500 + candidateErrors[pointIndex], gazeY: 500 })) }));

test('one sample per target is insufficient when positional capture minima are required', () => {
    const minima = BENCHMARK_POSITIONS.map(point => calibrationCapturePolicy(point).minFrames);
    const points = minima.map((minimum, pointIndex) => ({ pointIndex,
        samples: Array.from({ length: minimum }, () => ({ gazeX: 500, gazeY: 500 })) }));
    assert.equal(validationTargetCoverage(points, 5, minima).complete, true);
    points[2].samples.pop();
    assert.equal(validationTargetCoverage(points, 5, minima).complete, false);
    assert.equal(validationTargetCoverage(points.map(point => ({ ...point, samples: point.samples.slice(0, 1) })), 5, minima).complete, false);
    assert.throws(() => validationTargetCoverage(points, 5, [0]));
});

test('a pooled passing error cannot hide one bad target; a correction cannot damage a healthy target', () => {
    const points = targets([40, 300, 300, 300, 300], [200, 0, 0, 0, 0]);
    assert.ok(calculateValidationMetrics(points, viewport).accuracyPct < 12);
    assert.equal(validationMeetsTargetLimits(points, viewport), false);
    assert.equal(assessCorrectionBenchmark(points, viewport, true).independentDecision.accepted, false);
    points[0].samples[0].rawX = null;
    assert.equal(assessCorrectionBenchmark(points, viewport, true).independentDecision.reason, 'independent_benchmark_unavailable');
});

test('raw and candidate metrics use the same raw-selected captures', () => {
    const points = targets([10, 10, 10, 10, 10], [0, 0, 0, 0, 0]);
    for (const point of points) point.samples = Array.from({ length: 20 }, (_, id) => ({ ...point.samples[0],
        id, rawX: id < 16 ? 500 + id : 1000, gazeX: 500 + id }));
    const first = assessCorrectionBenchmark(points, viewport, true);
    const changed = points.map(point => ({ ...point, samples: point.samples.map(sample => ({ ...sample, gazeX: 1500 - sample.gazeX })) }));
    const second = assessCorrectionBenchmark(changed, viewport, true);
    assert.deepEqual(first.correctedCandidatePoints.map(point => point.samples.map(sample => sample.id)),
        second.correctedCandidatePoints.map(point => point.samples.map(sample => sample.id)));
    assert.deepEqual(first.rawMetrics, second.rawMetrics);
});

test('movement checkpoint ownership and shape are validated before reuse', () => {
    const accumulator = createGazeMovementAccumulator();
    sweep.forEach(point => accumulator.add(point));
    const saved = accumulator.checkpoint('owner', 'since_start');
    assert.equal(movementStreamSummary(saved, 'other'), null);
    assert.equal(movementStreamSummary({ ...saved, observedMs: NaN }, 'owner'), null);
    for (const change of [{ observedMs: 86400001 }, { fastRuns: 10000001 }, { throughMs: null },
        { throughMs: -1 }, { fixationDurationMs: saved.observedMs + 1 }, { fixationDispersionSum: 1e10 }])
        assert.equal(movementStreamSummary({ ...saved, ...change }, 'owner'), null);
    assert.equal(movementStreamSummary(saved, 'owner').saccadeCount, 1);
});
