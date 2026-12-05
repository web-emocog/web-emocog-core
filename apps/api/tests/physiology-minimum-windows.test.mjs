import test from 'node:test';
import assert from 'node:assert/strict';
import { observedWindowStart } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/observed-window.mjs';
import { DEFAULTS } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/config.js';
import { RppgEngine } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import { MotionRespirationEstimator } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/respiration-motion.js';
import { ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import faceFixture from './helpers/face-landmarks.js';

const points = (start, end, step = 100) => Array.from({ length: Math.floor((end - start) / step) + 1 },
    (_, i) => ({ tMs: start + i * step, x: Math.sin(i / 10) }));

test('default minimum histories are 5/10s while mature windows remain 10/20s', () => {
    assert.equal(DEFAULTS.minWindowSec, 5); assert.equal(DEFAULTS.windowSec, 10);
    assert.equal(DEFAULTS.respiration.minWindowSec, 10); assert.equal(DEFAULTS.respiration.windowSec, 20);
    assert.equal(new MotionRespirationEstimator().cfg.minWindowSec, 10);
});

test('measured windows grow without padded history, held endpoints or gaps', () => {
    assert.equal(observedWindowStart([points(0, 4900)], 4900, 10, 5, 300), null);
    assert.equal(observedWindowStart([points(0, 5000)], 5000, 10, 5, 300), 0);
    assert.equal(observedWindowStart([points(0, 7500)], 7500, 10, 5, 300), 0);
    assert.equal(observedWindowStart([points(0, 15000)], 15000, 10, 5, 300), 5000);
    assert.equal(observedWindowStart([points(0, 4900)], 5100, 10, 5, 300), null);
    assert.equal(observedWindowStart([[...points(0, 5000), ...points(6000, 10900)]], 10900, 10, 5, 300), null);
    assert.equal(observedWindowStart([[...points(0, 5000), ...points(6000, 11000)]], 11000, 10, 5, 300), 6000);
    for (const end of [NaN, Infinity, -1]) assert.equal(observedWindowStart([points(0, 5000)], end, 10, 5, 300), null);
    assert.equal(observedWindowStart([points(0, 9900)], 9900, 20, 10, 300), null);
    assert.equal(observedWindowStart([points(0, 10000)], 10000, 20, 10, 300), 0);
});

test('cadence-aware support does not tighten the old resampler cadence gate', () => {
    const source = points(0, 6000, 50).filter(p => ![4000, 4050].includes(p.tMs));
    const start = observedWindowStart([source], 6000, 10, 5, 100, 'tMs', true);
    assert.equal(start, 0);
    assert.ok(new RppgEngine()._resampleLinear(source, start, 6000, 30));
    assert.equal(observedWindowStart([points(0, 10000, 500)], 10000, 10, 5, 100, 'tMs', true), null);
});

test('collector recovery accepts no HR before5s and no breathing before10s, preserving full source duration', () => {
    class Engine {
        constructor(cfg = {}) { this.cfg = cfg; }
        update() { return { published: true, bpmPublished: 80, confidence: .9,
            features: { respRate: 12, respConf: .9, respPublished: true } }; }
    }
    const collector = new ContinuousBpmCollector();
    Object.assign(collector, { ready: true, context: {}, engine: new Engine({ windowSec: 10, minWindowSec: 5,
        respiration: { windowSec: 20, minWindowSec: 10 } }) });
    const good = { face: { detected: true }, pose: { status: 'stable', isStable: true, yaw: 0, pitch: 0, roll: 0 },
        illumination: { status: 'optimal' } };
    const landmarks = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
    collector.setCaptureQuality({ error: true }); collector.setCaptureQuality(good);
    const feed = t => collector.process(null, landmarks, t, { width: 10, height: 10 }, 1800000000000 + t);
    for (let t = 0; t < 5000; t += 100) assert.equal(feed(t), null);
    const first = feed(5000); assert.equal(first.published, true); assert.equal(first.held, false); assert.equal(first.respRate, null);
    for (let t = 5100; t < 10000; t += 100) assert.equal(feed(t).respRate, null);
    assert.equal(feed(10000).respRate, 12);
    collector.setCaptureQuality({ error: true });
    assert.equal(feed(10100), null);
});

test('real optical engine can analyze shorter source support then grows to its mature window', () => {
    const engine = new RppgEngine(), width = 320, height = 240;
    const landmarks = faceFixture.faceLandmarks(), data = new Uint8ClampedArray(width * height * 4);
    let firstHeart = null, firstBreathing = null;
    for (let frame = 0; frame <= 660; frame++) {
        const time = frame * 1000 / 30, pulse = time / 1000 * 2 * Math.PI * 1.2;
        const breath = 2 * Math.sin(time / 1000 * 2 * Math.PI * .3);
        const rgb = [160 + 4 * Math.sin(pulse + .4) + breath, 120 + 8 * Math.sin(pulse) + breath,
            80 + 2 * Math.sin(pulse - .4) + breath, 255];
        for (let i = 0; i < data.length; i += 4) data.set(rgb, i);
        const result = engine.update({ timestampMs: time, frameW: width, frameH: height,
            imageData: { width, height, data }, landmarks, fps: 30 });
        if (engine.state.cheekL.filtPos.length && firstHeart === null) firstHeart = time;
        if (Number.isFinite(result?.features?.respRateRaw) && firstBreathing === null) firstBreathing = time;
        if (time < 5000) assert.ok(!result?.published);
        if (time < 10000) assert.ok(!Number.isFinite(result?.features?.respRateRaw));
    }
    assert.ok(firstHeart >= 5000 && firstHeart < 10000, String(firstHeart));
    assert.ok(firstBreathing >= 10000 && firstBreathing < 20000, String(firstBreathing));
    assert.equal(engine.state.cheekL.filtPos.length, 300);
});
