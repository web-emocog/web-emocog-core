import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseBlockCalibration, createParticipantGazeModels, predictParticipantFrame } from '../../participant-web/js/gaze-tracker/participant-gaze-models.mjs';
import { createGazeComparison, gazeComparisonFilename } from '../../participant-web/js/gaze-tracker/gaze-session-comparison.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';
import GazeTracker from '../../participant-web/js/gaze-tracker/GazeTracker.js';
import { rememberFramePixels } from '../../participant-web/js/session-runtime/frame-pixels.mjs';
import { BLOCK_CALIBRATION_CLICKS, BLOCK_CALIBRATION_POSITIONS, BENCHMARK_POSITIONS } from '../../participant-web/js/gaze-tracker/calibration-capture.mjs';
import { syntheticEyeImage } from '../../autotests/fixtures/issue143-eye-image.mjs';
import { landmarksForGaze } from './fixtures/gaze-topology.js';

const viewport = { width: 1000, height: 800 };
const frameSize = { width: 640, height: 480 };

test('block recalibration retains the current fit unless a valid contender improves paired independent samples', () => {
    const points = (offset, start = 1, missing = null) => [[200, 200], [800, 200], [500, 400]].map(([targetX, targetY], pointIndex) => ({
        pointIndex, targetX, targetY, samples: missing === pointIndex ? [] : Array.from({ length: 4 }, (_, i) => ({
            targetX, targetY, rawX: targetX + offset, rawY: targetY, gazeX: targetX + offset, gazeY: targetY,
            frameTimestamp: start + pointIndex * 10 + i,
        })),
    }));
    const candidate = (offset, start, missing) => ({ passed: true, benchmarkPoints: points(offset, start, missing) });
    const decide = (old, next) => chooseBlockCalibration(old, next, viewport, [3, 3, 3]);
    assert.equal(decide(points(40), candidate(10)).winner, 'new');
    assert.equal(decide(points(10), candidate(40)).reason, 'no_paired_improvement');
    assert.equal(decide(points(10), candidate(10)).winner, 'current');
    assert.equal(decide(points(10), candidate(0, 100)).reason, 'insufficient_common_captures');
    assert.equal(decide(points(10), candidate(0, 1, 2)).reason, 'insufficient_common_captures');
    assert.equal(decide(points(10), { passed: false }).reason, 'new_failed');
    assert.equal(decide(points(300), candidate(40)).reason, 'current_failed');
    assert.equal(decide(points(300), { passed: false }).winner, null);
});
const prediction = (t, x, y, featureMethod = 'same_eye_iris.v2') => ({
    frameTimestamp: t, rawX: x, rawY: y, correctedX: x, correctedY: y,
    displayX: x, displayY: y, onScreen: x >= 0, valid: true, featureMethod,
});

test('the scheduled grid refits all three models from one capture at each of nine distinct targets', () => {
    assert.equal(BLOCK_CALIBRATION_CLICKS, 1);
    assert.equal(BLOCK_CALIBRATION_POSITIONS.length, 9);
    assert.ok(BLOCK_CALIBRATION_POSITIONS.every(p => !BENCHMARK_POSITIONS.some(t => p.x === t.x && p.y === t.y)));
    const models = createParticipantGazeModels();
    const tracker = new GazeTracker({ screenWidth: viewport.width, screenHeight: viewport.height });
    const runtime = { gazeTracker: tracker, gazeModels: models };
    const capture = ({ x, y }, timestamp) => {
        const gazeX = (x - 50) / 50, gazeY = (y - 50) / 50;
        const landmarks = landmarksForGaze(gazeX, gazeY);
        return rememberFramePixels({ frameSize, landmarks, timestamp }, syntheticEyeImage(landmarks, { gazeX, gazeY }));
    };
    models.open(false, viewport);
    for (const [i, point] of BLOCK_CALIBRATION_POSITIONS.entries()) {
        const frame = capture(point, i);
        const target = [point.x / 100 * viewport.width, point.y / 100 * viewport.height];
        models.capture(frame, frame.landmarks);
        assert.ok(tracker.addAveragedCalibrationPoint([frame.landmarks], ...target));
        models.click([frame.landmarks], ...target, 1);
        if (i === 7) assert.equal(tracker.calibrate({ scheduled: true }), false);
    }
    assert.equal(tracker.calibrate(), false, 'ordinary calibration still requires its original minimum');
    assert.equal(tracker.calibrate({ scheduled: true }), true);
    models.fit(viewport, false, { scheduled: true });
    const { comparison } = predictParticipantFrame(runtime, capture({ x: 45, y: 58 }, 100), viewport);
    for (const name of ['baseline', 'eyePatch', 'cornerWidth']) assert.equal(comparison[name]?.frameTimestamp, 100, name);
});
class OracleTracker {
    constructor({ experimentalEyePatch } = {}) { this.patch = experimentalEyePatch; }
    reset() { this.ready = false; }
    clearPostCalibrationCorrection() {}
    updateScreenSize() {}
    addAveragedCalibrationPoint(landmarks, x, y, { minFrames }) {
        return landmarks.filter(k => !this.patch || this.patch.readFeatures(k)).length >= minFrames;
    }
    calibrate() { return this.ready = true; }
    isCalibrated() { return this.ready; }
    predict(key, { timestamp }) {
        if (this.patch && !this.patch.readFeatures(key)) return null;
        const [x, y] = this.patch ? this.patch.readFeatures(key) : key;
        return prediction(timestamp, x, y, this.patch ? 'eye_patch_ridge.experimental.v1' : 'same_eye_iris.v2');
    }
}

function fixture() {
    const models = createParticipantGazeModels({ Tracker: OracleTracker, readPatch: frame => frame.fixturePatch });
    const tracker = new OracleTracker();
    tracker.calibrate();
    const runtime = { gazeTracker: tracker, gazeModels: models };
    const baseline = { passed: true, coverage: { complete: true }, metrics: { accuracyPx: 22, precisionPx: 12 } };
    function calibrate(readable = true) {
        models.open(false, viewport);
        const frames = [[300, 240]];
        if (readable) models.capture({ frameSize, fixturePatch: [300, 240] }, frames[0]);
        models.click(frames, 300, 240, 1);
        models.fit(viewport, false);
    }
    function validate({ offset = 0, patch = true, repeated = false } = {}) {
        models.startValidation();
        let t = 0;
        [[200, 200], [800, 200], [800, 600], [200, 600], [500, 400]].forEach(([x, y], i) => {
            models.openPoint('benchmark', i, x, y, { monotonicStart: t + 1, wallStart: 1000 });
            for (let j = 0; j < 3; j++) {
                if (!repeated || j === 0) t++;
                predictParticipantFrame(runtime, { timestamp: t, landmarks: [x, y], frameSize,
                    fixturePatch: patch ? [x + offset, y] : null }, viewport, { validating: true });
                models.poll();
            }
            models.closePoint();
        });
        return models.finishValidation(baseline, viewport, [3, 3, 3, 3, 3]);
    }
    return { calibrate, validate, runtime };
}

test('eye patch becomes primary only after independent validation, and no patch is never a per-frame substitution', () => {
    const { calibrate, validate, runtime } = fixture();
    calibrate();
    const result = validate();
    assert.equal(result.primary, 'eyePatch');
    assert.equal(result.fallbackReason, null);
    assert.equal(result.primaryValidation.metrics.accuracyPx, 0);
    const frame = { timestamp: 100, frameSize, landmarks: [300, 240], fixturePatch: [320, 250] };
    const { prediction: chosen, comparison } = predictParticipantFrame(runtime, frame, viewport);
    assert.equal(chosen.featureMethod, 'eye_patch_ridge.v1');
    assert.deepEqual(['baseline', 'eyePatch', 'cornerWidth'].map(k => comparison[k].frameTimestamp), [100, 100, 100]);
    const missing = predictParticipantFrame(runtime, { ...frame, timestamp: 101, fixturePatch: null }, viewport);
    assert.equal(missing.prediction, null);
    assert.equal(missing.comparison.baseline.frameTimestamp, 101);
    assert.equal(predictParticipantFrame(runtime, frame, viewport, { blocked: true }).comparison.baseline, null);
});

test('real trackers share capture ownership and the actual eye-patch extractor can be selected', () => {
    const models = createParticipantGazeModels();
    const tracker = new GazeTracker({ screenWidth: viewport.width, screenHeight: viewport.height });
    const runtime = { gazeTracker: tracker, gazeModels: models };
    const coord = (x, y) => [500 + x * 450, 400 + y * 360];
    function captured(x, y, timestamp) {
        const landmarks = landmarksForGaze(x, y);
        return rememberFramePixels({ timestamp, frameSize, landmarks }, syntheticEyeImage(landmarks, { gazeX: x, gazeY: y }));
    }
    models.open(false, viewport);
    for (const x of [-.8, -.4, 0, .4, .8]) for (const y of [-.8, -.4, 0, .4, .8]) {
        const frame = captured(x, y, 0), target = coord(x, y);
        for (let click = 0; click < 2; click++) {
            const copy = frame.landmarks.map(k => ({ ...k }));
            models.capture(frame, copy);
            assert.equal(tracker.addAveragedCalibrationPoint([copy], ...target), true);
            models.click([copy], ...target, 1);
        }
    }
    assert.equal(tracker.calibrate(), true);
    models.fit(viewport, false);
    models.startValidation();
    let time = 0;
    [[-.6, -.6], [.6, -.6], [-.6, .6], [.6, .6], [.1, -.1]].forEach(([x, y], i) => {
        models.openPoint('benchmark', i, ...coord(x, y), { monotonicStart: time + 1, wallStart: 1000 });
        for (let j = 0; j < 3; j++) {
            predictParticipantFrame(runtime, captured(x, y, ++time), viewport, { validating: true });
            models.poll();
        }
        models.closePoint();
    });
    const selected = models.finishValidation({ passed: true }, viewport, [3, 3, 3, 3, 3]);
    assert.equal(selected.primary, 'eyePatch', JSON.stringify(selected.models));
    const frame = captured(.4, -.4, ++time);
    assert.equal(predictParticipantFrame(runtime, frame, viewport).prediction.featureMethod, 'eye_patch_ridge.v1');
    assert.equal(predictParticipantFrame(runtime, { ...frame, timestamp: ++time }, viewport).prediction, null);
});

test('unavailable pixel features, incomplete samples and large error each choose the existing stock model', () => {
    for (const [hasPixels, validation, reason] of [
        [false, {}, 'shared_calibration_frames_unavailable'],
        [true, { repeated: true }, 'validation_coverage_incomplete'],
        [true, { offset: 320 }, 'validation_accuracy_or_precision_failed'],
    ]) {
        const { calibrate, validate, runtime } = fixture();
        calibrate(hasPixels);
        const result = validate(validation);
        assert.equal(result.primary, 'baseline');
        assert.equal(result.primaryValidation.metrics.accuracyPx, 22);
        assert.equal(result.fallbackReason, reason);
        const frame = { timestamp: 100, frameSize, landmarks: [300, 240], fixturePatch: [320, 250] };
        assert.equal(predictParticipantFrame(runtime, frame, viewport).prediction.featureMethod, 'same_eye_iris.v2');
    }
});

test('report keeps bounded, matched, time-sliced comparisons and never enters the normal payload', () => {
    const ids = { participant: 'P-123', session: 'S-456', invitationCode: 'UNSHARED-INVITATION' };
    const reportBuilder = createGazeComparison({ participantId: ids.participant, sessionId: ids.session, resumed: true,
        definition: { blocks: [{ id: 'b1', blockConfig: { aoiDefinitions: { stimulus: [{
            id: 'right', shape: 'rectangle', points: [{ x: .5, y: 0 }, { x: 1, y: 1 }],
        }] } } }] } });
    reportBuilder.calibration({ primary: 'eyePatch', fallbackReason: null, models: {} });
    reportBuilder.calibration({ primary: 'baseline', fallbackReason: 'validation_coverage_incomplete', models: {} });
    const context = { blockId: 'b1', attempt: 1, stimulusId: 'api:stimulus', presentationId: 'one' };
    const rect = { left: 100, top: 100, width: 800, height: 600 };
    const eye = prediction(100, 700, 400), baseline = prediction(100, 400, 400);
    const frame = { t: 100, primary: 'eyePatch', baseline, eyePatch: eye, cornerWidth: prediction(99, 200, 200) };
    reportBuilder.observe(frame, context, viewport, rect);
    reportBuilder.observe(frame, context, viewport, rect); // duplicate
    reportBuilder.observe({ t: 60100, primary: 'baseline', baseline: prediction(60100, -40, 350),
        eyePatch: prediction(60100, 700, 400) }, context, viewport, rect);
    const report = reportBuilder.finish();
    assert.equal(report.comparisonScope, 'since_page_restore');
    assert.equal(report.fallbackReason, 'validation_coverage_incomplete');
    assert.equal(gazeComparisonFilename(report), 'gaze_coparation_id-P-123.json');
    assert.equal(gazeComparisonFilename({ participantId: '../../Other' }), null);
    assert.deepEqual(report.windows.map(item => [item.startOffsetMs, item.frames]), [[0, 1], [60000, 1]]);
    assert.equal(report.session.frames, 2);
    assert.deepEqual(report.session.primaryFrames, { baseline: 1, eyePatch: 1 });
    assert.equal(report.session.models.cornerWidth.missing, 2);
    assert.deepEqual(report.headPoseExclusions.intervals, []);
    assert.equal(report.headPoseExclusions.presentationsWithValidTime, 0);
    assert.deepEqual(report.session.pairedWithBaseline.eyePatch,
        { common: 2, bothOnScreen: 1, disagreeOnScreen: 1, meanDistancePx: 300 });
    assert.deepEqual(report.aois[0].inAoi, { baseline: 0, eyePatch: 2, cornerWidth: 0 });
    assert.equal(JSON.stringify(report).includes(ids.invitationCode), false);
    const ingest = buildAggregatesPayload({ ids, events: [], tech: { gazeFeatureMethod: 'mixed_session_gaze.v1' },
        gazeComparisonReport: report }, { forIngest: true });
    assert.equal(ingest.meta.tech.gazeFeatureMethod, 'mixed_session_gaze.v1');
    for (const forbidden of ['gaze_on_target_comparison.v1', 'validation_coverage_incomplete', 'cornerWidth', 'eyePatch']) {
        assert.equal(JSON.stringify(ingest).includes(forbidden), false);
    }
});

test('pose exclusions reuse ordinary valid-time intervals for exact measured presentations, without copying unrelated rows', () => {
    const reportBuilder = createGazeComparison({ participantId: 'P-123', sessionId: 'S-456', resumed: true });
    const context = { blockId: 'b1', attempt: 2, presentationId: 'measured' };
    const observe = (t, task) => reportBuilder.observe({ t, primary: 'eyePatch' }, task, viewport, null);
    observe(100, context);
    observe(200, { ...context, presentationId: 'good' });
    const row = { ...context, validTime: { schemaVersion: 'passive_valid_time.v1', actualMs: 1200, excludedSegments: [
        { startMs: 0, endMs: 300, reasons: ['head_pose', 'low_light'] },
        { startMs: 300, endMs: 400, reasons: ['low_light'] },
        { startMs: 500, endMs: 800, reasons: ['head_pose'] },
        { startMs: 1000, endMs: 2000, reasons: ['head_pose'] },
    ] }, unrelated: 'DO_NOT_COPY' };
    const original = JSON.stringify(row);
    const report = reportBuilder.finish([
        { ...row, presentationId: 'before-reload' }, { ...row, attempt: 1 }, { ...row, blockId: 'other' },
        row, row, { ...row, presentationId: 'good', validTime: { ...row.validTime, excludedSegments: [] } },
    ]);
    assert.deepEqual(report.headPoseExclusions, {
        source: 'passive_valid_time.v1', reason: 'head_pose', timeBase: 'presentation_onset_ms',
        presentationsWithValidTime: 2, truncated: false, intervals: [
            { ...context, startMs: 0, endMs: 300 },
            { ...context, startMs: 500, endMs: 800 },
        ],
    });
    assert.equal(JSON.stringify(row), original);
    assert.doesNotMatch(JSON.stringify(report), /before-reload|DO_NOT_COPY|low_light/);
    assert.equal(reportBuilder.finish([]), report);
});
