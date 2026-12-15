import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionQualityDetector } from '../../participant-web/js/session-runtime/quality-detector.mjs';
import { SessionAudioCollector } from '../../participant-web/js/audio/session-audio.js';

const previous = { code: 'head_pose', kind: 'quality', timestamp: 1000 };
const good = { face: { detected: true }, pose: { status: 'ok', isStable: true, yaw: 0, pitch: 0, roll: 0 } };

test('a replacement detector resolves inherited head-pose QC only from a fresh healthy frame', () => {
    const detector = new SessionQualityDetector();
    detector.reset([previous]);
    assert.deepEqual(detector.update(good, null, 5000).resolved, ['head_pose']);
    assert.deepEqual(detector.update(good, null, 5100).resolved, []);
});

test('restart does not discard an inherited issue when its channel has no measurement', () => {
    const detector = new SessionQualityDetector();
    detector.reset([previous]);
    for (const frame of [{ error: true }, { face: { detected: false } }, { face: { detected: true } }]) {
        assert.deepEqual(detector.update(frame, null, 5000).resolved, []);
    }
    assert.deepEqual(detector.update(good, null, 5100).resolved, ['head_pose']);
});

test('inherited bad pose remains active without creating duplicate issues or changing hold thresholds', () => {
    const detector = new SessionQualityDetector();
    detector.reset([previous, { code: 'unrelated_issue' }]);
    const bad = { face: { detected: true }, pose: { isTilted: true } };
    assert.deepEqual(detector.update(bad, null, 5000), { raised: [], resolved: [] });
    assert.deepEqual(detector.update(bad, null, 9000), { raised: [], resolved: [] });
    assert.equal(detector.rules.head_pose.holdMs, 2500);
    assert.equal(detector.active.has('unrelated_issue'), false);
    assert.deepEqual(detector.update(good, null, 9100).resolved, ['head_pose']);
});

test('audio recovery retains accepted windows and cannot start after its generation is cancelled', async () => {
    for (const cancelled of [false, true]) {
        const collector = new SessionAudioCollector({ state: { sessionData: {}, runtime: {} } });
        const retained = { accepted: true };
        collector.windows.push(retained);
        collector.stopRequested = true;
        let release, starts = 0;
        collector.stopPromise = new Promise(resolve => { release = resolve; });
        collector.start = async () => { starts++; return true; };
        let current = true;
        const restarting = collector.restart(() => current);
        assert.equal(starts, 0);
        if (cancelled) current = false;
        release();
        assert.equal(await restarting, !cancelled);
        assert.equal(starts, cancelled ? 0 : 1);
        assert.equal(collector.stopRequested, cancelled);
        assert.deepEqual(collector.windows, [retained]);
    }
});

test('audio restart waits for an old permission request to clean up without allowing overlapping starts', async () => {
    const collector = new SessionAudioCollector({ state: { sessionData: {}, runtime: {} } });
    let release, calls = 0, closedWhileStopped = false;
    const permission = new Promise(resolve => { release = resolve; });
    collector._start = async () => {
        if (++calls === 1) {
            await permission;
            closedWhileStopped = collector.stopRequested;
            return false;
        }
        return true;
    };
    const first = collector.start();
    collector.stopRequested = true;
    collector.stopPromise = Promise.resolve();
    const resumed = collector.restart();
    await Promise.resolve();
    assert.equal(calls, 1);
    assert.equal(collector.stopRequested, true);
    release();
    assert.equal(await first, false);
    assert.equal(await resumed, true);
    assert.equal(closedWhileStopped, true);
    assert.equal(calls, 2);
});

test('unknown capture breaks a pending hold, but never clears an already active issue', () => {
    const detector = new SessionQualityDetector();
    const bad = { face: { detected: true }, pose: { isTilted: true } };
    detector.update(bad, null, 0);
    detector.update({ error: true }, null, 2000);
    assert.deepEqual(detector.update(bad, null, 2600).raised, []);
    assert.equal(detector.update(bad, null, 5200).raised[0].code, 'head_pose');
    assert.deepEqual(detector.update({ error: true }, null, 5300).resolved, []);
});

test('missing segmentation and failed face-region support do not clear inherited occlusion', () => {
    const detector = new SessionQualityDetector();
    detector.reset([{ code: 'face_occluded', kind: 'quality' }]);
    for (const segmentation of [null, { error: 'failed', faceVisibility: {} },
        { maskAnalysis: { hasData: false }, faceVisibility: {} },
        { faceVisibility: { issues: ['face_region_unavailable'] } }]) {
        assert.deepEqual(detector.update(good, segmentation, 1000).resolved, []);
    }
    assert.deepEqual(detector.update(good, { faceVisibility: { isComplete: true, issues: [] } }, 1100).resolved, ['face_occluded']);
});

test('null frames and unknown channel statuses do not prove that inherited QC recovered', () => {
    const detector = new SessionQualityDetector();
    detector.reset([previous, { code: 'low_light', kind: 'quality' }]);
    assert.deepEqual(detector.update(null, null, 1000).resolved, []);
    assert.deepEqual(detector.update({ pose: { status: 'unknown' }, illumination: { status: 'unknown' } }, null, 1100).resolved, []);
    assert.deepEqual(detector.update({ ...good, illumination: { status: 'optimal' } }, null, 1200).resolved,
        ['low_light', 'head_pose']);
});

test('a null model response cannot resolve an inherited analysis failure', () => {
    const detector = new SessionQualityDetector();
    detector.reset([{ code: 'frame_analysis_failed', kind: 'technical' }]);
    assert.deepEqual(detector.update(null, null, 1000).resolved, []);
    assert.deepEqual(detector.update(good, null, 1100).resolved, ['frame_analysis_failed']);
});
