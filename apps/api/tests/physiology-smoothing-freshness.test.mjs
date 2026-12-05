import test from 'node:test';
import assert from 'node:assert/strict';
import { RppgEngine } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import { median } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/utils.js';
import { ContinuousBpmCollector, publishedRespiration } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { BpmPublicationGate } from '../../participant-web/js/session-runtime/bpm-publication-gate.mjs';
import { freshPublicationValues, observeFresh } from '../../../local-harness/capture-quality-journal.mjs';
import faceFixture from './helpers/face-landmarks.js';

const breath = (bpm, conf = .9) => Object.freeze({ bpm, conf, snrDb: 10, peakRatio: 3 });
const channel = () => ({ previous: null, observedMs: 0 });

function spectral(bpm, overrides = {}) {
    return Object.freeze({ bpmRaw: bpm, signal01: .9, snr01: .9, peak01: .9, ac01: .9,
        snrDb: 10, peakRatio: 3, nsqi: .36, qAvg: .9, motionAvg: 0, lumaDeltaAvg: 0,
        lumaMeanAvg: 140, lumaStdAvg: 20, skinPixelsAvg: 500, clippedRatioAvg: 0,
        specularRatioAvg: 0, weights: Object.freeze({ forehead: 1 }),
        tracking: Object.freeze({}), ...overrides });
}

// Control spectral candidates only: run real update, smoothing, gates and collector.
function fixture() {
    const engine = new RppgEngine();
    const width = 128, height = 128;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) data.set([160, 110, 80, 255], i);
    const imageData = Object.freeze({ width, height, data });
    const landmarks = Object.freeze(faceFixture.faceLandmarks().map(Object.freeze));
    let raw = spectral(119), confidence = .9, respiration = null;
    engine._computeAlgoOutput = () => raw;
    engine._computeConfidence = () => confidence;
    engine._rgbContinuity = { observe: () => null };
    engine._estimateRespiration = () => respiration;
    const input = t => Object.freeze({ timestampMs: t, frameW: width, frameH: height,
        imageData, landmarks, fps: 30 });
    const collector = new ContinuousBpmCollector();
    Object.assign(collector, { ready: true, context: {}, engine });
    let lastCapture = null;
    const sample = t => {
        if (lastCapture !== null) for (let frame = lastCapture + 100; frame < t; frame += 100) {
            collector.process(null, landmarks, frame, imageData, 1800000000000 + frame);
        }
        lastCapture = t;
        return collector.process(null, landmarks, t, imageData, 1800000000000 + t);
    };
    return { engine, collector, data, landmarks, input,
        feed: t => engine.update(input(t)),
        sample,
        set(bpm, conf = .9, rr = null, overrides = {}) {
            raw = spectral(bpm, overrides); confidence = conf; respiration = rr;
        } };
}

function prime(x, bpm = 119) {
    x.set(bpm);
    for (const t of [1000, 1500, 2000]) x.feed(t);
    assert.equal(x.engine._pubBpmLast, bpm);
    assert.equal(x.engine._pubTsMs, 2000);
}

test('real HR guard never republishes119 as fresh evidence for raw75', () => {
    const x = fixture(); prime(x);
    const gate = new BpmPublicationGate();
    gate.evaluate({ published: true, bpmPublished: 119, confidence: .9 }, 2000);
    const history = [...x.engine._bpmHist], previousHeartTs = x.engine._bpmTsMs;
    x.set(75, .65, breath(12));
    for (const t of [2500, 3000]) {
        const out = x.feed(t);
        assert.equal(out.bpmRaw, 75);
        assert.equal(out.features.hrSmoothingHeld, true);
        assert.equal(out.bpmSmoothed, null);
        assert.equal(out.bpmCandidate, null);
        assert.equal(out.estimateUpdated, false);
        assert.equal(out.published, false);
        assert.equal(out.valid, false);
        assert.equal(out.gateStreakCount, 0);
        assert.equal(out.gateStd3, null);
        assert.deepEqual(x.engine._safeGateHist, []);
        assert.deepEqual(x.engine._bpmSeries, []);
        assert.deepEqual(x.engine._bpmHist, history);
        assert.equal(x.engine._bpmTsMs, previousHeartTs);
        assert.equal(x.engine._pubTsMs, 2000);
        assert.equal(out.bpmPublished, 119);
        assert.equal(out.publishReason, 'hold_no_bpm');
        const held = gate.evaluate(out, t);
        assert.equal(held.held, true);
        assert.equal(gate.lastConfirmed.timestampMs, 2000);
        assert.equal(publishedRespiration(out.features), 12);
    }
});

test('guarded display expires from the last genuine publication, not from held outputs', () => {
    const x = fixture(); prime(x);
    const coverage = channel();
    x.set(75, .1);
    for (const t of [2500, 3000, 3500, 4000, 4500]) {
        const out = x.feed(t);
        assert.equal(out.published, false);
        assert.equal(out.bpmPublished, 119);
        assert.equal(x.engine._pubTsMs, 2000);
        observeFresh(coverage, out.published ? out.bpmPublished : null, t, 500);
    }
    const expired = x.feed(5000);
    assert.equal(expired.bpmPublished, null);
    assert.equal(expired.published, false);
    assert.equal(x.engine._pubBpmLast, null);
    assert.equal(coverage.observedMs, 0);
});

test('consistent genuine drops reacquire raw75 through unchanged publication gates', () => {
    const x = fixture(); prime(x); x.set(75, .65);
    const outputs = [2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000].map(t => x.feed(t));
    assert.ok(outputs.slice(0, 2).every(out => out.features.hrSmoothingHeld && !out.published));
    const acquired = outputs.find(out => out.published);
    assert.ok(acquired, 'a consistent real change must not remain locked indefinitely');
    assert.equal(acquired.bpmPublished, 75);
    assert.equal(acquired.features.hrSmoothingHeld, false);
    assert.equal(acquired.gatePass01, 1);
    assert.equal(acquired.safeGate.ok, true);
    assert.ok(acquired.gateStreakCount >= x.engine.cfg.safePublishGate.requiredStreak);
    assert.ok(x.engine._bpmHist.every(value => value === 75));
});

test('bounded raw-cluster reacquisition is symmetric and rejects unstable or low-confidence runs', () => {
    for (const [before, after] of [[119, 75], [75, 119]]) {
        const engine = new RppgEngine();
        engine._smoothBpm(before, .9, 1000);
        assert.equal(engine._smoothBpm(after, .5, 1500), null);
        assert.equal(engine._smoothBpm(after + .2, .5, 2000), null);
        assert.equal(engine._smoothBpm(after - .2, .5, 2500), after);
        assert.equal(engine._hrSmoothingHeld, false);
        assert.deepEqual(engine._bpmHist, [after, after + .2, after - .2]);
    }
    const engine = new RppgEngine(); engine._smoothBpm(119, .9, 1000);
    for (const [i, raw] of [70, 80, 70, 80, 70, 80].entries()) {
        assert.equal(engine._smoothBpm(raw, .5, 1500 + i * 500), null);
        assert.ok(engine._bpmReacquireHist.length <= 3);
    }
    assert.equal(engine._smoothBpm(75, .1, 4500), null);
    assert.deepEqual(engine._bpmReacquireHist, []);
    assert.deepEqual(engine._bpmHist, [119]);
});

test('natural rises and falls retain the causal six-sample median, including values below75', () => {
    const engine = new RppgEngine(), history = [];
    const rates = [60, 62, 64, 66, 68, 70, 72, 74, 72, 70, 68, 66, 64, 62, 60];
    for (const [i, raw] of rates.entries()) {
        history.push(raw); if (history.length > 6) history.shift();
        assert.equal(engine._smoothBpm(raw, .9, 1000 + i * 501), median(history));
        assert.equal(engine._hrSmoothingHeld, false);
        assert.deepEqual(engine._bpmHist, history);
    }
});

test('existing strong upward escape uses current raw, never held synthetic history', () => {
    const x = fixture(); prime(x, 75); x.set(119, .65);
    const out = x.feed(2500);
    assert.equal(out.features.hrSmoothingHeld, false);
    assert.equal(out.bpmSmoothed, 119);
    assert.deepEqual(x.engine._bpmHist, [119]);
    assert.equal(out.published, false); // The unchanged stability streak still has to rebuild.
});

test('RR after an eight-second output gap starts at fresh raw6, not the old20 median', () => {
    const engine = new RppgEngine();
    for (const t of [1000, 1500, 2000, 2500, 3000]) engine._smoothRespiration(breath(20), t);
    const raw = breath(6), before = { ...raw };
    assert.deepEqual(engine._smoothRespiration(raw, 11000), { rate: 6, published: true, held: false });
    assert.deepEqual(engine._respHist, [{ bpm: 6, tMs: 11000 }]);
    assert.deepEqual(raw, before);
});

test('low confidence or no estimate ends RR median support but preserves explicit held display', () => {
    for (const unavailable of [breath(6, .19), breath(6, NaN), breath(null), null]) {
        const engine = new RppgEngine();
        for (const t of [1000, 1500, 2000]) engine._smoothRespiration(breath(20), t);
        assert.deepEqual(engine._smoothRespiration(unavailable, 2500), { rate: 20, published: false, held: true });
        assert.deepEqual(engine._respHist, []);
        assert.deepEqual(engine._smoothRespiration(breath(6), 3000), { rate: 6, published: true, held: false });
        assert.deepEqual(engine._respHist, [{ bpm: 6, tMs: 3000 }]);
    }
});

test('RR median is timestamped, bounded to five, causal and tolerant of valid source-clock jitter', () => {
    const engine = new RppgEngine(), history = [];
    for (const [i, raw] of [12, 12.2, 12.4, 12.6, 12.8, 13, 12.8, 12.6, 12.4].entries()) {
        const t = 1000 + i * 501.25;
        history.push({ bpm: raw, tMs: t }); if (history.length > 5) history.shift();
        assert.equal(engine._smoothRespiration(breath(raw), t).rate, median(history.map(p => p.bpm)));
        assert.deepEqual(engine._respHist, history);
    }
    const t = engine._respTsMs;
    assert.equal(engine._smoothRespiration(breath(14), t + 750).published, true);
    assert.equal(engine._respHist.length, 5);
    assert.equal(engine._smoothRespiration(breath(6), t + 1500.001).rate, 6);
    assert.equal(engine._respHist.length, 1);
});

test('duplicate/backward/nonfinite clocks cannot contribute to HR reacquisition or fresh RR', () => {
    for (const invalid of [1500, 1499, NaN, Infinity, -1, null, '2000']) {
        const engine = new RppgEngine();
        engine._smoothBpm(119, .9, 1000); engine._smoothBpm(75, .5, 1500);
        assert.equal(engine._smoothBpm(75, .5, invalid), null);
        assert.deepEqual(engine._bpmReacquireHist, []);
        assert.equal(engine._smoothBpm(75, .5, 2000), null);
        engine._smoothRespiration(breath(20), 1500);
        assert.equal(engine._smoothRespiration(breath(6), invalid).published, false);
        assert.deepEqual(engine._respHist, []);
        assert.deepEqual(engine._smoothRespiration(breath(6), 2000), { rate: 6, published: true, held: false });
    }
});

test('HR reset clears guard/QC state without resetting independently eligible respiration', () => {
    const engine = new RppgEngine();
    engine._smoothBpm(119, .9, 1000); engine._smoothBpm(75, .5, 1500);
    engine._bpmSeries.push({ tMs: 1000, x: 119 });
    engine._smoothRespiration(breath(12), 1500);
    engine._resetHeartRateTracking();
    for (const name of ['_bpmHist', '_bpmReacquireHist', '_safeGateHist', '_bpmSeries']) assert.deepEqual(engine[name], []);
    assert.equal(engine._hrSmoothingHeld, false);
    assert.equal(engine._bpmObservationTsMs, null);
    assert.equal(engine._smoothBpm(75, .5, 2000), 75);
    assert.equal(engine._smoothRespiration(breath(14), 2000).rate, 13);
    const reset = new RppgEngine();
    assert.deepEqual(reset._respHist, []);
    assert.equal(reset._respLast, null);
    assert.equal(reset._respTsMs, null);
});

test('real engine/collector keeps fresh RR independent of guarded, missing or rejected HR', () => {
    const x = fixture(), hr = channel(), rr = channel();
    x.set(119, .9, breath(20));
    for (const t of [1000, 1500, 2000]) x.sample(t);
    const acceptedHR = x.collector.bpmStats.n;
    x.set(75, .65, breath(6));
    const guarded = x.sample(2500);
    assert.equal(guarded.published, false);
    assert.equal(guarded.held, true);
    assert.ok(Number.isFinite(guarded.respRate));
    x.set(null, .9, breath(6));
    const noHeart = x.sample(3000);
    assert.equal(noHeart.published, false);
    assert.equal(noHeart.respRate, 20); // Contiguous RR support keeps its ordinary causal median.
    assert.equal(x.collector.bpmStats.n, acceptedHR);
    assert.equal(x.collector.respStats.n, 5);
    for (const [i, sample] of [guarded, noHeart].entries()) {
        const values = freshPublicationValues(sample);
        observeFresh(hr, values.hr, 2500 + i * 500, 500);
        observeFresh(rr, values.rr, 2500 + i * 500, 500);
    }
    assert.equal(hr.observedMs, 0);
    assert.equal(rr.observedMs, 500);
    x.set(75, .1, breath(6, .1));
    assert.equal(x.sample(3500).respRate, null);
    assert.deepEqual(x.engine._respHist, []);
    x.set(75, .9, breath(14));
    assert.equal(x.sample(4000).respRate, 14);
});

test('fresh RR after a real update gap ignores old history and frozen inputs remain untouched', () => {
    const x = fixture(), pixels = x.data.slice(), points = structuredClone(x.landmarks);
    x.set(null, .9, breath(20));
    for (const t of [1000, 1501, 2002]) assert.equal(publishedRespiration(x.feed(t).features), 20);
    x.set(null, .9, breath(6));
    const out = x.feed(10002);
    assert.equal(publishedRespiration(out.features), 6);
    assert.equal(out.valid, false);
    assert.deepEqual(x.engine._respHist, [{ bpm: 6, tMs: 10002 }]);
    assert.deepEqual(x.data, pixels);
    assert.deepEqual(x.landmarks, points);
});

test('reacquisition never bypasses existing failed spectral or exposure gates', () => {
    for (const failure of [{ snrDb: 1 }, { nsqi: .6 }, { lumaMeanAvg: 240 }, { motionAvg: .1 }]) {
        const x = fixture(); prime(x); x.set(75, .65, null, failure);
        for (const t of [2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000]) {
            assert.equal(x.feed(t).published, false);
        }
    }
});

test('a genuine new estimate still obeys the unchanged physiological delta limit', () => {
    const x = fixture(); prime(x);
    x.engine._bpmHist = [];
    x.engine._safeGateHist = [{ bpm: 75 }, { bpm: 75 }];
    x.engine._safeGateStreak = 2;
    x.set(75, .9);
    const out = x.feed(2500);
    assert.equal(out.bpmCandidate, 75);
    assert.equal(out.gatePass01, 1);
    assert.equal(out.safeGate.ok, true);
    assert.equal(out.features.hrSmoothingHeld, false);
    assert.equal(out.published, false);
    assert.equal(out.publishReason, 'physio_limit');
    assert.equal(x.engine._pubTsMs, 2000);
    assert.equal(x.engine.cfg.physiology.maxDeltaBpmPerSec, 20);
});

test('low-confidence RR cannot veto an independently eligible fresh HR', () => {
    const x = fixture();
    x.set(75, .9, breath(12, .1));
    const samples = [1000, 1500, 2000].map(t => x.sample(t));
    assert.equal(samples.at(-1).published, true);
    assert.equal(samples.at(-1).bpm, 75);
    assert.ok(samples.every(sample => sample.respRate === null));
    assert.equal(x.collector.bpmStats.n, 1);
    assert.equal(x.collector.respStats.n, 0);
});
