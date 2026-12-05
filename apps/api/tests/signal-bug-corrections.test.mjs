import test from 'node:test';
import assert from 'node:assert/strict';
import { ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { BpmPublicationGate } from '../../participant-web/js/session-runtime/bpm-publication-gate.mjs';
import { PhysiologyIntervals } from '../../participant-web/js/session-runtime/physiology-intervals.mjs';
import { PassiveValidTime } from '../../participant-web/js/session-runtime/passive-valid-time.mjs';
import { RoiRgbContinuity } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/roi-rgb-continuity.mjs';
import { RppgEngine } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import { MotionRespirationEstimator } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/respiration-motion.js';
import { SessionReporter } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/session/SessionReporter.js';

const epoch = 1800000000000;
const points = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
const pixels = { width: 10, height: 10 };
function fixture({ motion = false, cadence = 100 } = {}) {
    let output = { published: true, bpmPublished: 80, confidence: .9,
        features: { respRate: 12, respConf: .9, respPublished: true } };
    class Engine {
        constructor(cfg) { this.cfg = cfg; this.last = -Infinity; this.frames = []; }
        update({ timestampMs }) {
            this.frames.push(timestampMs);
            if (timestampMs - this.last < cadence) return null;
            this.last = timestampMs;
            return output;
        }
    }
    const collector = new ContinuousBpmCollector({ respirationMethod: motion ? 'motion' : 'luma' });
    Object.assign(collector, { ready: true, startedAt: epoch, context: {}, reporter: new SessionReporter(),
        engine: new Engine({ windowSec: 10, updateEveryMs: cadence, respiration: { windowSec: 20 } }) });
    if (motion) {
        const estimator = new MotionRespirationEstimator();
        estimator.pushFace = () => true;
        estimator.estimate = function(t) {
            if (this.last && t - this.lastEstimateAt < this.cfg.updateEveryMs) return this.last;
            this.lastEstimateAt = t;
            return this.last = { estimatedAtMs: t, published: true, rate: 12, conf: .9 };
        };
        collector.motionRespiration = estimator;
    }
    const feed = t => collector.process(null, points, t, pixels, epoch + t);
    const run = (start, end) => { let out; for (let t = start; t <= end; t += 100) out = feed(t); return out; };
    return { collector, feed, run, setOutput(value) { output = value; } };
}

test('SAFE collector labels actual POS, retaining requested CHROM/auto only as diagnostics', () => {
    for (const requested of ['pos', 'chrom', 'auto']) {
        const collector = new ContinuousBpmCollector({ heartRateMethod: requested });
        assert.equal(collector.heartRateMethod, requested);
        assert.equal(collector.publishedHeartRateMethod, 'pos');
        assert.equal(collector.snapshot().methodVersion, 'continuous_signals.v2');
        const engine = new RppgEngine({ algorithm: requested });
        assert.equal(engine.mode, 'safe');
    }
});

test('holds require current local confirmation, cannot refresh expiry, and reset across gaps', () => {
    const gate = new BpmPublicationGate();
    const held = { published: false, bpmPublished: 135, confidence: .9, publishReason: 'hold_low_conf' };
    assert.equal(gate.evaluate(held, 1000).accepted, false);
    assert.equal(gate.evaluate({ published: true, bpmPublished: 135, confidence: .9 }, 1000).accepted, false);
    assert.equal(gate.evaluate(held, 1100).accepted, false);
    for (let i = 0; i < 8; i++) gate.evaluate({ published: true, bpmPublished: 135, confidence: .9 }, 1200 + i * 100);
    assert.equal(gate.evaluate(held, 2000).held, true);
    assert.equal(gate.evaluate(held, 4400).held, true);
    assert.equal(gate.evaluate(held, 4401).accepted, false);
    assert.equal(gate.evaluate({ ...held, bpmPublished: 134 }, 2000).accepted, false);
    gate.reset();
    assert.equal(gate.evaluate(held, 2100).accepted, false);
});

test('unconfirmed and expired holds cannot leak through reporter display or fresh summaries', () => {
    const x = fixture();
    const high = { published: true, bpmPublished: 135, confidence: .9 };
    const held = { ...high, published: false, publishReason: 'hold_low_conf' };
    x.setOutput(high); assert.equal(x.feed(0).bpm, null);
    x.setOutput(held); assert.equal(x.feed(100).bpm, null);
    x.setOutput(high); x.run(200, 900);
    x.setOutput(held); assert.equal(x.feed(1000).held, true);
    assert.equal(x.feed(1300).bpm, null);
    const report = x.collector.reporter.finalize();
    assert.deepEqual(report.samples.slice(0, 9).map(row => row.bpm_hold), Array(9).fill(null));
    assert.deepEqual(report.samples.slice(-3).map(row => row.bpm_hold), [135, 135, null]);
    assert.equal(x.collector.snapshot().validSampleCount, 1);
});

test('exact optical constancy blocks every active source; tiny real changes are not quantized away', () => {
    const guard = new RoiRgbContinuity(2000);
    const state = { a: { active: true, rgb: [] }, b: { active: true, rgb: [] } };
    const frame = (t, change = 0) => {
        for (const [key, roi] of Object.entries(state)) roi.rgb.push({ tMs: t, r: 140, g: 100 + (key === 'b' ? change : 0), b: 80 });
        return guard.observe(t, ['a', 'b'], state, 10000);
    };
    for (let t = 0; t < 2000; t += 50) assert.equal(frame(t), null);
    assert.equal(frame(2000), 'constant_roi_rgb');
    for (let t = 2050; t < 12050; t += 50) assert.equal(frame(t, t % 100 ? 1e-12 : 0), 'roi_rgb_reacquiring');
    assert.equal(frame(12050, 1e-12), null);
    const changed = new RoiRgbContinuity(2000);
    for (let t = 0; t <= 5000; t += 50) {
        for (const roi of Object.values(state)) roi.rgb.push({ tMs: t, r: 140, g: 100 + (t % 100 ? 1e-12 : 0), b: 80 });
        assert.equal(changed.observe(t, ['a', 'b'], state, 10000), null);
    }
});

test('RGB reacquisition cannot borrow pre-gap history or a different active ROI identity', () => {
    const guard = new RoiRgbContinuity(2000);
    const state = { a: { active: true, rgb: [] }, b: { active: false, rgb: [] } };
    const frame = (t, value) => {
        for (const roi of Object.values(state)) if (roi.active) roi.rgb.push({ tMs: t, r: 140, g: value, b: 80 });
        return guard.observe(t, ['a', 'b'], state, 10000);
    };
    for (let t = 0; t <= 2000; t += 50) frame(t, 100);
    for (let t = 2050; t <= 7000; t += 50) frame(t, 100 + t / 1e6);
    state.a.active = false; state.b.active = true;
    for (let t = 7050; t <= 17000; t += 50) assert.equal(frame(t, 100 + t / 1e6), 'roi_rgb_reacquiring');
    assert.equal(frame(17050, 101), null);
});

test('motion RR carries its source calculation time across cache reads and reset', () => {
    const estimator = new MotionRespirationEstimator();
    assert.equal(estimator.estimate(2000).estimatedAtMs, 2000);
    assert.equal(estimator.estimate(2500).estimatedAtMs, 2000);
    assert.equal(estimator.estimate(3000).estimatedAtMs, 3000);
    assert.equal(estimator.estimate(NaN), null);
    estimator.reset();
    assert.equal(estimator.estimate(3100).estimatedAtMs, 3100);
});

test('40 distinct motion calculations give 40 RR votes, never 80 HR-cadence cache votes', () => {
    const x = fixture({ motion: true, cadence: 500 });
    const intervals = new PhysiologyIntervals();
    for (let t = 0; t < 40000; t += 100) {
        const sample = x.feed(t);
        if (sample) intervals.record(t, sample, 0, 0, 750);
    }
    assert.equal(x.collector.snapshot().sampleCount, 80);
    assert.equal(x.collector.snapshot().validRespSampleCount, 40);
    assert.equal(x.collector.samples.filter(row => row.respRate !== null).length, 40);
    assert.ok(x.collector.samples.every(row => !Object.hasOwn(row, 'respirationEstimatedAtMs') && !Object.hasOwn(row, 'respirationPending')));
    const rr = intervals.snapshot(40000).minutes[0].respiration;
    assert.equal(rr.count, 40);
    assert.equal(rr.observedMs, 39000);
});

test('RR adjacency splits minutes, excludes block warmup, and never credits pending votes', () => {
    const intervals = new PhysiologyIntervals();
    const sample = (ms, pending = false) => ({ respirationEstimatedAtMs: pending ? ms - 500 : ms,
        respirationPending: pending, respirationCadenceMs: 1000, respRate: pending ? null : 12, respConf: .9 });
    const record = (t, pending = false) => intervals.record(t, sample(t, pending), 0, 500, 750);
    record(59500);
    intervals.beginBlock({ blockId: 'new', attempt: 1 }, 59700);
    record(60000, true); record(60500); record(61000, true); record(61500);
    const snapshot = intervals.snapshot(61501);
    assert.deepEqual(snapshot.minutes.map(row => [row.respiration.count, row.respiration.observedMs]), [[1, 500], [2, 1500]]);
    assert.deepEqual([snapshot.blocks[0].respiration.count, snapshot.blocks[0].respiration.observedMs], [2, 1000]);
});

test('new RR rejection, source duplicates, source regression, long gaps, exclusions and reload break support', () => {
    for (const kind of ['rejected', 'gap', 'excluded', 'reload', 'duplicate', 'backwards']) {
        let intervals = new PhysiologyIntervals();
        const value = { respirationEstimatedAtMs: 0, respirationCadenceMs: 1000, respRate: 12, respConf: .9 };
        intervals.record(0, value, 0, 0, 750);
        if (kind === 'rejected') intervals.record(1000, { ...value, respirationEstimatedAtMs: 1000, respRate: null }, 0, 0, 750);
        if (kind === 'excluded') intervals.record(500, null, 0, 0, 750, false);
        if (kind === 'reload') intervals = new PhysiologyIntervals(intervals.snapshot(1));
        if (kind === 'duplicate' || kind === 'backwards') {
            intervals.record(500, { ...value, respirationEstimatedAtMs: kind === 'duplicate' ? 0 : -1 }, 0, 0, 750);
            assert.equal(intervals.snapshot().minutes[0].respiration.count, 1);
            continue;
        }
        intervals.record(kind === 'gap' ? 1600 : 1500, { ...value, respirationEstimatedAtMs: 1500 }, 0, 0, 750);
        assert.equal(intervals.snapshot().minutes[0].respiration.observedMs, 0, kind);
    }
});

test('only current pure gaze loss permits technical optical capture, never other task failures', () => {
    for (const reasons of [['protocol_qc_gazeValid'], ['protocol_qc_gazeValid', 'head_pose'], ['low_fps'], ['face_missing']]) {
        const tracker = new PassiveValidTime({ startMs: 1000, targetMs: 10000 });
        tracker.observe(1100, reasons); tracker.context(1100);
        assert.equal(tracker.canAcquireWithoutGaze(1100, 1100), reasons.length === 1 && reasons[0] === 'protocol_qc_gazeValid');
        assert.equal(tracker.canAcquireWithoutGaze(1100, 1351), false);
        assert.equal(tracker.canAcquireWithoutGaze(1099, 1100), false);
        tracker.context(16000);
        assert.equal(tracker.canAcquireWithoutGaze(1100, 16000), false);
    }
});

test('gaze-only capture remains technical, scoped to current collector, and never reenters strict histories', () => {
    const x = fixture();
    const c = x.collector;
    c.setValidTimeContext({ allowed: true, segmentStartMs: 0 }, 0);
    x.run(0, 20000);
    const before = c.snapshot(), reportCount = c.reporter.finalize().samples.length, engine = c.engine;
    c.setValidTimeContext({ allowed: false }, 0, true);
    assert.equal(c.engine, engine);
    assert.equal(x.feed(20100), null); assert.equal(x.feed(20200), null);
    const technical = c.gazeLossSnapshot();
    assert.deepEqual(technical, { scope: 'current_segment', segmentStartMs: epoch + 20100,
        frames: 2, captureMs: 100, heartCount: 2, heartObservedMs: 100, meanBpm: 80,
        respirationCount: 2, respirationObservedMs: 100, meanBreathsPerMin: 12, respirationMethod: 'luma' });
    assert.equal(c.lastSample, null);
    assert.equal(c.snapshot().validSampleCount, before.validSampleCount);
    assert.equal(c.snapshot().validRespSampleCount, before.validRespSampleCount);
    assert.equal(c.reporter.finalize().samples.length, reportCount);
    x.feed(21200);
    assert.equal(c.gazeLossSnapshot().captureMs, 100);
    c.setValidTimeContext({ allowed: true, segmentStartMs: 21300 }, 0);
    assert.notEqual(c.engine, engine);
    assert.equal(x.run(21300, 31200), null);
    assert.equal(x.feed(31300).bpm, 80);
    assert.equal(c.snapshot().validRespSampleCount, before.validRespSampleCount);
    assert.equal(new ContinuousBpmCollector().gazeLossSnapshot(), null);
});

test('technical RR excludes cached estimates and presentation changes cannot inherit optical history', () => {
    const x = fixture({ motion: true, cadence: 500 });
    x.collector.setValidTimeContext({ allowed: true, segmentStartMs: 0 }, 0);
    x.run(0, 20000);
    x.collector.setValidTimeContext({ allowed: false }, 0, true);
    x.run(20100, 23900);
    assert.equal(x.collector.gazeLossSnapshot().respirationCount, 3);
    const before = x.collector.gazeLossSnapshot();
    x.collector.setValidTimeContext({ allowed: false }, 30000, true);
    x.feed(30000);
    assert.equal(x.collector.gazeLossSnapshot().heartCount, before.heartCount);
    assert.equal(x.collector.gazeLossSnapshot().captureMs, before.captureMs);
});

function opticalScene() {
    const width = 320, height = 240;
    const image = { width, height, data: new Uint8ClampedArray(width * height * 4) };
    const landmarks = Array.from({ length: 478 }, (_, i) => {
        const angle = i * 2.39996323, radius = Math.sqrt((i + .5) / 478);
        return { x: .5 + .34 * radius * Math.cos(angle), y: .44 + .36 * radius * Math.sin(angle), z: 0 };
    });
    for (const [i, x, y] of [[10,.5,.09],[152,.5,.80],[13,.5,.60],[14,.5,.63],[33,.29,.35],
        [133,.43,.35],[362,.57,.35],[263,.71,.35],[4,.5,.48],[234,.18,.46],[454,.82,.46],
        [159,.36,.33],[145,.36,.37],[386,.64,.33],[374,.64,.37],[61,.42,.615],[291,.58,.615]]) landmarks[i] = { x, y, z: 0 };
    const draw = t => {
        const wave = Math.sin(2 * Math.PI * 72 * t / 60000) * (1 + .6 * Math.sin(2 * Math.PI * .3 * t / 1000));
        for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
            const i = y * width + x, texture = (x + 3 * y) % 19 - 9;
            const skin = x / width > .16 && x / width < .85 && y / height > .05 && y / height < .89;
            const rgb = skin ? [175 + 1.35 * wave, 126 + 3 * wave, 94 + .6 * wave] : [110, 108, 102];
            for (let channel = 0; channel < 3; channel++) image.data[4 * i + channel] = rgb[channel] + texture;
            image.data[4 * i + 3] = 255;
        }
    };
    return { image, landmarks, draw, width, height };
}

test('real engine stops fresh output after a raw optical freeze and requires a full new window', () => {
    const scene = opticalScene(), engine = new RppgEngine();
    const rows = [];
    for (let t = 1000; t <= 61000; t += 50) {
        if (t <= 41000 || t > 51000) scene.draw(t);
        const out = engine.update({ timestampMs: t, frameW: scene.width, frameH: scene.height,
            imageData: scene.image, landmarks: scene.landmarks, fps: 20 });
        if (out) rows.push({ t, out });
    }
    assert.ok(rows.some(({ t, out }) => t >= 21000 && t <= 41000 && out.published));
    assert.ok(rows.filter(({ t }) => t >= 43000 && t <= 51000).every(({ out }) => !out.published && out.bpmPublished == null));
    assert.ok(rows.some(({ out }) => out.publishReason === 'constant_roi_rgb'));
    assert.ok(rows.filter(({ t }) => t > 51000 && t <= 61000).every(({ out }) => !out.published));
});

test('stale accepted peak expires only after both capture-window and active hold duration', () => {
    const scene = opticalScene(); scene.draw(0);
    const engine = new RppgEngine({ windowSec: 12, publish: { holdLastMs: 13500 }, modes: { safe: { publish: { holdLastMs: 16000 } } } });
    engine._pubBpmLast = 144; engine._pubTsMs = 1000; engine._bpmLast = 145;
    const update = t => engine.update({ timestampMs: t, frameW: scene.width, frameH: scene.height,
        imageData: scene.image, landmarks: scene.landmarks, fps: 20 });
    update(17000); assert.equal(engine._pubBpmLast, 144);
    update(17500); assert.equal(engine._pubBpmLast, null); assert.equal(engine._bpmLast, null);
    engine._bpmLast = 72;
    update(18000); assert.equal(engine._bpmLast, 72);
});
