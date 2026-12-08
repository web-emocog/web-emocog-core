import test from 'node:test';
import assert from 'node:assert/strict';
import { precheckPoseStatus, isCapturePoseAcceptable } from '../../participant-web/js/precheck-status.mjs';
import { analyzePose } from '../../participant-web/js/precheck-analyzer/pose-analyzer.js';
import { createThresholds } from '../../participant-web/js/precheck-analyzer/thresholds.js';
import { computeFrameFlags } from '../../participant-web/js/qc-metrics/frame-analysis.js';
import { SessionQualityDetector } from '../../participant-web/js/session-runtime/quality-detector.mjs';
import { ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { RppgEngine } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import { roiRectsAndMasksFromLandmarksV4 } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/roi/roiFromLandmarks_v4.js';
import { sampleRectStatsV4 } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/roi/skinSampling_v4.js';
import faceFixture from './helpers/face-landmarks.js';

const good = () => ({ face: { detected: true, status: 'ok' },
    pose: { status: 'stable', isStable: true, isTilted: false, yaw: 0, pitch: 0, roll: 0 },
    illumination: { status: 'optimal' } });

test('precheck and runtime share strict finite pose limits, not a stale stable label', () => {
    const limits = createThresholds();
    assert.deepEqual([limits.pose.maxYaw, limits.pose.maxPitch, limits.pose.maxRoll], [8, 8, 6]);
    for (const [axis, edge] of [['yaw', 8], ['pitch', 8], ['roll', 6]]) {
        for (const sign of [-1, 1]) {
            const frame = good(); frame.pose[axis] = sign * edge;
            assert.equal(precheckPoseStatus(frame.pose), 'passed');
            frame.pose[axis] = sign * (edge + .1);
            assert.equal(precheckPoseStatus(frame.pose), 'failed');
            assert.equal(computeFrameFlags(frame).poseOk, false);
        }
    }
    for (const bad of [null, { status: 'stable' }, { ...good().pose, yaw: NaN },
        { ...good().pose, isTilted: true }, { ...good().pose, eyesCentering: { centered: false } }])
        assert.equal(isCapturePoseAcceptable(bad), false);
});

test('invalid face transforms and missing values cannot become a stable pose', () => {
    for (const data of [[], new Array(16).fill(0), new Array(16).fill(NaN), new Array(16).fill(Infinity),
        Array.from({ length: 16 }, (_, i) => i === 8 ? 2 : 0)]) {
        const pose = analyzePose({ facialTransformationMatrixes: [{ data }] });
        assert.equal(pose.status, 'error'); assert.equal(pose.isStable, false);
        assert.equal(precheckPoseStatus(pose), 'failed');
    }
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    assert.equal(precheckPoseStatus(analyzePose({ facialTransformationMatrixes: [{ data: identity }] })), 'passed');
});

test('protocol warns at smaller pose deviations without pausing a trial or waiting2.5s', () => {
    const detector = new SessionQualityDetector();
    const frame = good(); frame.pose.yaw = 8.5;
    assert.equal(detector.update(frame, null, 0).raised.length, 0);
    assert.equal(detector.update(frame, null, 749).raised.length, 0);
    const raised = detector.update(frame, null, 750).raised;
    assert.equal(raised.length, 1); assert.equal(raised[0].code, 'head_pose');
    assert.match(raised[0].message, /параллельно/);
    assert.deepEqual(detector.update(good(), null, 800).resolved, ['head_pose']);
    for (const status of ['uneven', 'eye_shadow', 'glare', 'insufficient_data']) {
        const d = new SessionQualityDetector(), f = good(); f.illumination.status = status;
        assert.equal(computeFrameFlags(f).illuminationOk, false);
        d.update(f, null, 0);
        assert.equal(d.update(f, null, 2500).raised[0].code, 'low_light');
    }
});

test('capture loss resets only once, starts clean acquisition immediately and preserves accepted history', () => {
    let constructions = 0;
    class Engine {
        constructor(cfg = {}) { this.cfg = cfg; constructions++; this.frames = []; }
        update({ timestampMs }) { this.frames.push(timestampMs); return { published: true, bpmPublished: 80,
            confidence: .9, features: { respRate: 12, respConf: .9, respPublished: true } }; }
    }
    const collector = new ContinuousBpmCollector();
    Object.assign(collector, { ready: true, context: {}, engine: new Engine({ windowSec: 10, respiration: { windowSec: 20 } }) });
    const landmarks = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
    const pixels = { width: 10, height: 10 };
    const feed = t => collector.process(null, landmarks, t, pixels, 1800000000000 + t);
    collector.setCaptureQuality(good());
    assert.equal(feed(0).published, true);
    const accepted = collector.bpmStats.n;
    const bad = good(); bad.pose.yaw = 9;
    assert.equal(collector.setCaptureQuality(bad), false);
    const once = constructions;
    for (let i = 0; i < 10; i++) { collector.setCaptureQuality(bad); assert.equal(feed(100 + i * 100), null); }
    assert.equal(constructions, once); assert.equal(collector.lastSample, null);
    collector.setCaptureQuality(good());
    assert.equal(constructions, once);
    for (let t = 1100; t < 11100; t += 100) assert.equal(feed(t), null);
    const recovered = feed(11100);
    assert.equal(recovered.published, true); assert.equal(recovered.held, false);
    assert.equal(recovered.respRate, null); // Breathing still needs its separate20s source history.
    assert.equal(collector.bpmStats.n, accepted + 1);
    assert.equal(collector.engine.frames[0], 1100);
});

test('a stale published peak stops constraining reacquisition after display TTL, not an extra10s', () => {
    const engine = new RppgEngine();
    engine._pubBpmLast = 144; engine._pubTsMs = 1000; engine._bpmLast = 144;
    const width = 64, height = 64;
    const imageData = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(100) };
    const landmarks = Array.from({ length: 478 }, (_, i) => ({ x: .5 + .2 * Math.cos(i), y: .5 + .25 * Math.sin(i) }));
    engine.update({ timestampMs: 3500, frameW: width, frameH: height, imageData, landmarks, fps: 30 });
    assert.equal(engine._pubBpmLast, 144);
    engine.update({ timestampMs: 4000, frameW: width, frameH: height, imageData, landmarks, fps: 30 });
    assert.equal(engine._pubBpmLast, null); assert.equal(engine._bpmLast, null);
    assert.equal(engine._safeGateStreak, 0);
    assert.equal(engine.cfg.safePublishGate.requiredStreak, 3);
});

test('the real engine applies ROI exclusions to its retained source RGB, not just the ROI helper', () => {
    const engine = new RppgEngine(), width = 640, height = 480;
    const landmarks = faceFixture.faceLandmarks();
    const imageData = { width, height, data: new Uint8ClampedArray(width * height * 4) };
    for (let i = 0; i < imageData.data.length; i += 4) imageData.data.set([160, 110, 80, 255], i);
    const { rects, masks } = roiRectsAndMasksFromLandmarksV4(landmarks, width, height);
    engine.update({ timestampMs: 1000, frameW: width, frameH: height, imageData, landmarks, fps: 30 });
    let excluded = 0;
    for (const key of engine.roiKeys) {
        const override = engine.cfg.roiSamplingOverrides?.[key] ?? {};
        const options = Object.fromEntries(['sampleStep', 'minSkinRatio', 'minSkinPixels', 'specularFilter']
            .map(field => [field, override[field] ?? engine.cfg[field]]));
        const expected = sampleRectStatsV4(imageData, width, height, rects[key], options, masks[key]);
        const unmasked = sampleRectStatsV4(imageData, width, height, rects[key], options);
        assert.equal(expected.ok, true);
        assert.equal(engine.state[key].skinPixels, expected.skinPixels);
        assert.equal(engine.state[key].totalPixels, expected.totalPixels);
        assert.deepEqual(engine.state[key].rgb[0], { tMs: 1000, r: expected.r, g: expected.g, b: expected.b });
        if (unmasked.totalPixels > expected.totalPixels) excluded++;
    }
    assert.ok(excluded >= 3);
    assert.doesNotThrow(() => engine.update({ timestampMs: 2000, frameW: width, frameH: height,
        imageData, landmarks: Array.from({ length: 478 }, () => ({ x: 0, y: 0 })), fps: 30 }));
    assert.ok(engine.roiKeys.every(key => engine.state[key].active === false));
});
