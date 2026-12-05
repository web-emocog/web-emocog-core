import test from 'node:test';
import assert from 'node:assert/strict';
import { heartCaptureDecision, applyHeartPilotAdmission } from '../../../local-harness/heart-rate-coverage-pilot.mjs';
import { estimateExpansion, TorsoPilot, WIDTH, HEIGHT } from '../../../local-harness/torso-expansion-pilot.mjs';

const frame = (yaw, extras = {}) => ({ face: { detected: true }, pose: { yaw, pitch: 0, roll: 0, status: 'ok' }, ...extras });

test('wider HR envelope does not admit missing face, uncertain pose or large head turns', () => {
    const collector = { captureQualityAllowed: true, lastFrameTimestamp: 1000, changes: [],
        _applyCaptureAdmission(allowed) { this.changes.push(allowed); } };
    assert.deepEqual(heartCaptureDecision(frame(9), 1030, collector, 'strict'), { admitted: false, reason: 'pose_tilted' });
    assert.deepEqual(applyHeartPilotAdmission(frame(9), 1030, collector, 'short_skip'), { admitted: false, reason: 'pose_short_skipped' });
    assert.deepEqual(collector.changes, []);
    assert.deepEqual(applyHeartPilotAdmission(frame(9), 1030, collector, 'candidate_envelope'), { admitted: true, reason: 'pose_shadow_only' });
    assert.deepEqual(collector.changes, [true]);
    assert.equal(heartCaptureDecision(frame(9), 1100, collector, 'short_skip').admitted, false);
    assert.equal(heartCaptureDecision(frame(12.1), 1030, collector, 'candidate_envelope').admitted, false);
    assert.equal(heartCaptureDecision(frame(9, { face: { detected: false } }), 1030, collector, 'candidate_envelope').admitted, false);
    assert.equal(heartCaptureDecision(frame(9, { error: true }), 1030, collector, 'candidate_envelope').admitted, false);
});

const W = 52, H = 52, grad = (x, y) => 105 + 22*Math.sin(.28*x + .37*y) + 32*Math.cos(.26*x - .14*y);
function image({ dx = 0, dy = 0, expansion = 0, exposure = 0, gain = 1 } = {}) {
    return Float32Array.from({ length: W * H }, (_, i) => {
        const y = Math.floor(i / W), x = i % W;
        return gain * grad(x - dx, y - dy - expansion * (y - 26)) + exposure;
    });
}
test('torso fit separates measured deformation from translation and brightness changes', () => {
    const first = image();
    const fit = estimateExpansion(first, image({ dx: .2, dy: -.3, expansion: .014, exposure: 5, gain: 1.04 }),
        W, H, [5,5,47,47]);
    assert.ok(Math.abs(fit - .014) < .003, String(fit));
    const translated = estimateExpansion(first, image({ dx: .25, dy: -.35, exposure: 5, gain: 1.04 }), W, H, [5,5,47,47]);
    assert.ok(Math.abs(translated) < .003, String(translated));
    assert.equal(estimateExpansion(first, new Float32Array(W * H), W, H, [5,5,47,47]), null);
    assert.equal(estimateExpansion(first, first, W, H, [0,5,47,47]), null);
});

test('pilot never emits a rate from a missing frame or its preceding window', () => {
    const pilot = new TorsoPilot([[139,115,176,160]]);
    const rgba = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let n = 0; n < 348; n++) {
        const t = n * 1000 / 15;
        if (n === 335 || n === 336 || n === 337) continue;
        const expansion = .025 * Math.sin(t * Math.PI / 2000);
        for (let y = 110; y < 165; y++) for (let x = 132; x < 183; x++) {
            const i = 4 * (y * WIDTH + x);
            const c = grad(x, y - expansion * (y - 137));
            rgba[i] = rgba[i+1] = rgba[i+2] = c;
        }
        const result = pilot.push(t, rgba);
        if (n === 315) assert.ok(Math.abs(result?.estimate?.rate - 15) < .7, String(result?.estimate?.rate));
        if (n === 345) assert.equal(result?.estimate, null);
    }
});
