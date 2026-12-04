import test from 'node:test';
import assert from 'node:assert/strict';
import { BpmPublicationGate } from '../../participant-web/js/session-runtime/bpm-publication-gate.mjs';
import { ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { SessionReporter } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/session/SessionReporter.js';

const fresh = { published: true, bpmPublished: 72, confidence: .9, valid: true,
    gatePass01: 1, gateFailReason: null, publishReason: 'ok' };

test('publication refuses missing/non-numeric confidence and non-numeric BPM without coercion', () => {
    for (const confidence of [undefined, null, '', '0.9', NaN, Infinity, -.1, 1.1]) {
        const result = new BpmPublicationGate().evaluate({ ...fresh, confidence }, 1000);
        assert.equal(result.accepted, false, String(confidence));
        assert.equal(result.bpm, null);
    }
    for (const bpmPublished of [undefined, null, '', '72', NaN, Infinity]) {
        assert.equal(new BpmPublicationGate().evaluate({ ...fresh, bpmPublished }, 1000).accepted, false);
    }
});

test('explicit failed-quality flags cannot be promoted by published true', () => {
    for (const conflict of [{ valid: false }, { valid: 'true' }, { gatePass01: 0 }, { gatePass01: false },
        { gatePass01: NaN }, { gateFailReason: 'low_snr' }, { publishReason: 'high_motion' },
        { publishReason: 'hold_low_conf' }, { safeGate: { ok: false, reason: 'high_motion' } },
        { safeGate: { ok: true, reason: 'high_motion' } }, { safeGate: { ok: 1 } },
        { features: { subharmonicBlock: 1 } }, { features: { subharmonicBlock: true } },
        { features: { hrSmoothingHeld: true } }, { features: { hrSmoothingHeld: 1 } },
        { features: { subharmonicBlock: NaN } }]) {
        const gate = new BpmPublicationGate();
        gate.evaluate(fresh, 500);
        assert.equal(gate.evaluate({ ...fresh, ...conflict }, 1000).reason, 'publication_quality_conflict');
        assert.equal(gate.lastConfirmed.timestampMs, 500);
    }
});

test('rejected source outputs advance the watermark and cannot be followed by a backward hold', () => {
    const gate = new BpmPublicationGate();
    assert.equal(gate.evaluate(fresh, 1000).accepted, true);
    assert.equal(gate.evaluate({ published: false, publishReason: 'high_motion' }, 5000).accepted, false);
    const hold = { published: false, bpmPublished: 72, confidence: .9, publishReason: 'hold_low_conf' };
    assert.equal(gate.evaluate(hold, 1500).reason, 'publication_clock_invalid');
    assert.equal(gate.evaluate(fresh, 2000).reason, 'publication_clock_invalid');
    assert.equal(gate.evaluate(fresh, 5000).reason, 'publication_clock_invalid');
    assert.equal(gate.evaluate(fresh, 5500).accepted, true);
});

test('duplicate/backward/nonfinite clocks never confirm caution values or refresh a hold', () => {
    const gate = new BpmPublicationGate();
    const high = { ...fresh, bpmPublished: 135 };
    gate.evaluate(high, 1000);
    for (const timestamp of [1000, 999, NaN, Infinity, -1, null, '1500']) {
        assert.equal(gate.evaluate(high, timestamp).reason, 'publication_clock_invalid');
        assert.equal(gate.cautionValues.length, 0);
    }
    for (let i = 0; i < 7; i++) assert.equal(gate.evaluate(high, 1500 + i * 500).accepted, false);
    assert.equal(gate.evaluate(high, 5000).accepted, true);
    const hold = { published: false, bpmPublished: 135, confidence: .1, publishReason: 'hold_low_conf' };
    assert.equal(gate.evaluate(hold, 5500).held, true);
    assert.equal(gate.evaluate(hold, 5500).accepted, false);
    assert.equal(gate.evaluate(hold, 7501).accepted, false);
    gate.reset();
    assert.equal(gate.evaluate(fresh, 0).accepted, true);
});

test('ordinary valid rates below75 and natural changes remain eligible without personalization', () => {
    const gate = new BpmPublicationGate();
    for (const [i, bpmPublished] of [60, 65, 72, 75, 80, 90, 85, 78].entries()) {
        const result = gate.evaluate({ ...fresh, bpmPublished }, i * 500);
        assert.equal(result.accepted, true);
        assert.equal(result.bpm, bpmPublished);
        assert.equal(result.held, false);
    }
});

test('rejected heart integrity cannot suppress independent fresh respiration or enter HR summaries', () => {
    const collector = new ContinuousBpmCollector();
    Object.assign(collector, { ready: true, context: {}, reporter: new SessionReporter(),
        engine: { cfg: {}, update: () => ({ ...fresh, confidence: null,
            features: { respRate: 14, respConf: .9, respPublished: true } }) } });
    const landmarks = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
    const sample = collector.process(null, landmarks, 1000, { width: 10, height: 10 }, 1800000001000);
    assert.equal(sample.bpm, null); assert.equal(sample.published, false);
    assert.equal(sample.respRate, 14);
    const report = collector.snapshot();
    assert.equal(report.validSampleCount, 0);
    assert.equal(report.validRespSampleCount, 1);
    assert.equal(collector.reporter.finalize().samples[0].bpm_published, null);
});
