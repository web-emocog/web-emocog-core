import test from 'node:test';
import assert from 'node:assert/strict';
import { RateQualityPilot } from '../../../local-harness/physiology-quality-pilot.mjs';
import { boundedMultiscaleRate, harmonicRespiration, TorsoPilot, WIDTH, HEIGHT } from '../../../local-harness/torso-expansion-pilot.mjs';

test('causal pulse filter suppresses an isolated estimate but does not hide a sustained step', () => {
    const pilot = new RateQualityPilot({ gapMs: 750, impulse: 7, agreement: 5 });
    for (const [i, rate] of [74, 75, 76].entries()) pilot.push(i * 500, rate);
    const transient = pilot.push(1500, 130, [74, 76, 118]);
    assert.deepEqual(transient, { median3: 76, guarded: 88.75, opticalGuarded: 75, opticalAgreement: 130, regionBlend: 130 });
    const moved = pilot.push(2000, 128, [125, 126]);
    assert.equal(moved.guarded, 128);
    assert.equal(moved.opticalGuarded, 128);
    assert.equal(pilot.push(2500, null), null);
    assert.deepEqual(pilot.push(3000, 98), { median3: 98, guarded: 98, opticalGuarded: 98, opticalAgreement: 98, regionBlend: 98 });
    assert.equal(pilot.push(3000, 102), null);
    assert.equal(pilot.push(4500, 107).median3, 107);
});

test('direct respiration fit recovers off-bin breathing across the working band', () => {
    for (const rate of [6.8, 10.83, 15.43, 21.76]) {
        const input = Array.from({ length: 301 }, (_, i) =>
            Math.cos(2 * Math.PI * rate / 60 * i / 15 + .7) + .08 * Math.cos(2 * Math.PI * .83 * i / 15));
        const result = harmonicRespiration(input, 15);
        assert.ok(Math.abs(result.rate - rate) <= .15, `${rate} -> ${result.rate}`);
        assert.ok(result.confidence > .9);
    }
    assert.equal(harmonicRespiration(Array(300).fill(0)), null);
    assert.equal(boundedMultiscaleRate(15, 21), 16);
    assert.equal(boundedMultiscaleRate(15, 5), 14);
    assert.ok(Math.abs(boundedMultiscaleRate(15, 15.8) - 15.6) < 1e-10);
    assert.equal(boundedMultiscaleRate(null, 15), null);
});

test('respiration comparison never changes the baseline or creates a rate during warm-up or a gap', () => {
    const regions = [[139,115,176,160],[157,115,196,160]];
    const baseline = new TorsoPilot(regions);
    const active = new TorsoPilot(regions, { comparison: true });
    const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
    let warmup = 0, early = 0, improvements = 0;
    for (let i = 0; i <= 570; i++) {
        const time = i * 1000 / 15;
        if (time >= 31200 && time <= 31500) continue;
        const strain = .025 * Math.sin(time / 800) + .004 * Math.cos(time / 90);
        for (let y = 110; y < 165; y++) for (let x = 132; x < 203; x++) {
            const v = y - strain * (y - 137);
            const c = 105 + 22*Math.sin(.28*x + .37*v) + 32*Math.cos(.26*x - .14*v);
            const n = 4 * (y * WIDTH + x);
            rgba[n] = rgba[n+1] = rgba[n+2] = c;
        }
        const comparison = active.push(time, rgba), previous = baseline.push(time, rgba);
        assert.deepEqual(comparison?.estimate, previous?.estimate);
        if (!previous?.estimate) {
            assert.equal(comparison?.arms, undefined);
            if (comparison && time <= 20000) warmup++;
            if (Number.isFinite(comparison?.earlyRate)) {
                assert.ok(time >= 14000 && time < 20000);
                assert.ok(Math.abs(comparison.earlyRate - 60 / (2 * Math.PI * .8)) < .8);
                early++;
            }
        } else {
            assert.ok(Object.values(comparison.arms).every(Number.isFinite));
            assert.ok(time < 31200);
            improvements++;
        }
    }
    assert.ok(warmup >= 19);
    assert.ok(early >= 3);
    assert.ok(improvements >= 10);
});
