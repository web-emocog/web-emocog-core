import test from 'node:test';
import assert from 'node:assert/strict';
import { physiologyCaptureReasons } from '../../participant-web/js/session-runtime/physiology-capture-policy.mjs';
import { isCapturePoseAcceptable, isCaptureIlluminationAcceptable } from '../../participant-web/js/precheck-status.mjs';
import { PrecheckAnalyzer } from '../../participant-web/js/precheck-analyzer/PrecheckAnalyzer.js';
import { getFramePixels } from '../../participant-web/js/session-runtime/frame-pixels.mjs';
import { ContinuousBpmCollector, publishedRespiration } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { precheckFrameReasons } from '../../../local-harness/capture-quality-policies.mjs';
import { RppgEngine } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import fixture from './helpers/face-landmarks.js';

const good = () => ({ face: { detected: true }, pose: { status: 'stable', isStable: true,
    isTilted: false, yaw: 0, pitch: 0, roll: 0, eyesCentering: { centered: true } },
    illumination: { status: 'optimal' } });

test('precheck admission and runtime source checks have separate responsibilities', () => {
    const frame = good();
    Object.assign(frame.pose, { status: 'off_center', eyesCentering: { centered: false } });
    frame.illumination.status = 'eye_shadow';
    assert.equal(isCapturePoseAcceptable(frame.pose), false);
    assert.equal(isCaptureIlluminationAcceptable(frame.illumination), false);
    assert.deepEqual(physiologyCaptureReasons(frame), []);
    frame.pose.status = 'unstable'; frame.pose.isStable = false;
    assert.deepEqual(physiologyCaptureReasons(frame), []); // Optical motion quality is evaluated by the engine.
});

test('local preparation rejects conditions independently, without replacing runtime optical QC', () => {
    assert.deepEqual(precheckFrameReasons({ face: { detected: false } }), ['face_missing']);
    const frame = good(); frame.face.bbox = { height: .3 }; frame.eyes = { bothOpen: true };
    assert.deepEqual(precheckFrameReasons(frame), []);
    frame.pose.eyesCentering.centered = false; frame.pose.status = 'off_center';
    assert.ok(precheckFrameReasons(frame).includes('precheck_centering'));
    assert.deepEqual(physiologyCaptureReasons(frame), []);
    frame.illumination.status = 'glare';
    assert.ok(precheckFrameReasons(frame).includes('light_glare'));
    assert.deepEqual(physiologyCaptureReasons(frame), []);
});

test('runtime still rejects missing sources and independently excessive measured angles', () => {
    for (const [axis, boundary] of [['yaw', 8], ['pitch', 8], ['roll', 6]]) {
        const frame = good(); frame.pose[axis] = boundary;
        assert.deepEqual(physiologyCaptureReasons(frame), []);
        frame.pose[axis] += .1;
        assert.ok(physiologyCaptureReasons(frame).includes('pose_tilted'));
        frame.pose[axis] = NaN;
        assert.ok(physiologyCaptureReasons(frame).includes('pose_unmeasured'));
    }
    assert.ok(physiologyCaptureReasons(null).includes('analysis_error'));
    assert.ok(physiologyCaptureReasons({ ...good(), face: { detected: false } }).includes('face_missing'));
    assert.ok(physiologyCaptureReasons({ ...good(), error: true }).includes('analysis_error'));
    const frame = good(); frame.pose.status = 'unknown';
    assert.ok(physiologyCaptureReasons(frame).includes('pose_unmeasured'));
});

test('eye placement/light preparation labels do not repeatedly restart physiology warmup', () => {
    let constructions = 0;
    class Engine {
        constructor(cfg = {}) { this.cfg = cfg; constructions++; }
        update() { return { published: true, bpmPublished: 80, confidence: .9,
            features: { respRate: 12, respConf: .9, respPublished: true } }; }
    }
    const collector = new ContinuousBpmCollector();
    Object.assign(collector, { ready: true, context: {}, engine: new Engine({ windowSec: 10, minWindowSec: 5,
        respiration: { windowSec: 20, minWindowSec: 10 } }) });
    collector.setCaptureQuality({ error: true });
    const afterReset = constructions, frame = good(), landmarks = fixture.faceLandmarks();
    const feed = t => collector.process(null, landmarks, t, { width: 640, height: 480 }, 1800000000000 + t);
    let result;
    for (let t = 0; t <= 10000; t += 100) {
        Object.assign(frame.pose, { status: t >= 1000 ? 'off_center' : 'stable',
            eyesCentering: { centered: t < 1000 } });
        frame.illumination.status = t % 200 ? 'eye_shadow' : 'glare';
        assert.equal(collector.setCaptureQuality(frame), true);
        result = feed(t);
        if (t < 5000) assert.equal(result, null);
    }
    assert.equal(constructions, afterReset);
    assert.equal(result.published, true); assert.equal(result.held, false); assert.equal(result.respRate, 12);
    frame.pose.yaw = 9;
    assert.equal(collector.setCaptureQuality(frame), false);
    assert.equal(feed(10100), null);
    assert.equal(constructions, afterReset + 1);
});

test('real analyzer parsing distinguishes translated eye placement from measured head orientation', async t => {
    const width = 640, height = 480, data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) data.set([160, 110, 80, 255], i);
    const image = { width, height, data };
    const landmarks = fixture.faceLandmarks().map(p => ({ ...p, x: (p.x - .5) * .8 + .3,
        y: (p.y - .46) * .65 + .5 }));
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: {
        createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => image }) }),
    } });
    t.after(() => descriptor ? Object.defineProperty(globalThis, 'document', descriptor) : delete globalThis.document);
    const analyzer = new PrecheckAnalyzer({ worker: false });
    analyzer.isInitialized = true;
    analyzer.faceLandmarker = { detectForVideo: () => ({ faceLandmarks: [landmarks],
        facialTransformationMatrixes: [{ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }] }) };
    let frame;
    for (let i = 1; i <= 20; i++) frame = await analyzer.analyzeFrame({ width, height },
        { timestamp: i * 1000 / 30, wallTimestamp: 1800000000000 + i * 1000 / 30 });
    assert.equal(frame.pose.status, 'off_center'); assert.equal(frame.pose.isStable, true);
    assert.equal(frame.illumination.status, 'optimal');
    assert.equal(isCapturePoseAcceptable(frame.pose), false);
    assert.deepEqual(physiologyCaptureReasons(frame), []);
    assert.equal(getFramePixels(frame), image);
});

test('passing runtime source checks cannot publish constant RGB as a pulse', () => {
    const engine = new RppgEngine(), width = 320, height = 240;
    const imageData = { width, height, data: new Uint8ClampedArray(width * height * 4) };
    for (let i = 0; i < imageData.data.length; i += 4) imageData.data.set([160, 110, 80, 255], i);
    const landmarks = fixture.faceLandmarks();
    for (let frame = 0; frame <= 360; frame++) {
        const output = engine.update({ timestampMs: frame * 1000 / 30,
            frameW: width, frameH: height, imageData, landmarks, fps: 30 });
        assert.notEqual(output?.published, true);
        assert.equal(publishedRespiration(output?.features), null);
    }
});
