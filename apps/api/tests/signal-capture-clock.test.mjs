import test from 'node:test';
import assert from 'node:assert/strict';
import { TorsoPilot, FS, WIDTH, HEIGHT } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/torso-expansion.mjs';
import { TorsoRespirationCollector } from '../../participant-web/js/session-runtime/torso-respiration.mjs';
import { CANDIDATE_SAMPLING, ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { RppgEngine } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import codec from '../../shared/physiology-series.js';
import { RESPIRATION_METHODS } from '../../shared/physiology-methods.mjs';
import fixture from './helpers/face-landmarks.js';

const pixels = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
const rates = [15, 17.5, 20, 25, 30, 60];

test('torso uses one source frame per clock slot across camera rates, without stale catch-up', () => {
    const pilot = new TorsoPilot([]);
    let t = 0;
    for (const fps of [...rates, 12]) {
        let count = 0;
        for (let i = 0; i < fps * 4; i++) {
            const now = Math.round(t + i * 1000 / fps);
            if (!pilot.wantsFrame(now)) continue;
            assert.ok(pilot.wantsFrame(now), 'readiness must not consume the slot');
            pilot.push(now, pixels);
            assert.ok(!pilot.wantsFrame(now) && !pilot.wantsFrame(now - 1));
            count++;
        }
        assert.ok(Math.abs(count - 4 * Math.min(fps, FS)) <= 1, JSON.stringify({ fps, count }));
        t += 4000;
    }
    const restart = t + 2000;
    assert.equal(pilot.wantsFrame(NaN), false);
    pilot.push(restart, pixels.subarray(0, 10));
    assert.ok(pilot.wantsFrame(restart));
    pilot.push(restart, pixels);
    assert.equal(pilot.wantsFrame(restart + 20), false);
    assert.ok(pilot.wantsFrame(restart + 67));
});

for (const fps of rates) test('synthetic chest deformation: 15/min at ' + fps + ' fps; a gap requires a new window', () => {
    const chest = new TorsoRespirationCollector();
    const face = { 1: {x:.52,y:.46}, 10: {x:.52,y:.28}, 152: {x:.52,y:.58} };
    const image = { width: WIDTH, height: HEIGHT, data: pixels };
    const rates = [];
    for (let i = 0; i < 24 * fps; i++) {
        const t = Math.round(i * 1000 / fps);
        const displacement = .025 * Math.sin(2 * Math.PI * .25 * t / 1000);
        for (let y = 100; y < 180; y++) for (let x = 110; x < 210; x++) {
            const v = y - displacement * (y - 128), offset = 4 * (y * WIDTH + x);
            pixels[offset] = pixels[offset+1] = pixels[offset+2] =
                105 + 22*Math.sin(.28*x + .37*v) + 32*Math.cos(.26*x - .14*v);
        }
        const out = chest.update(t, face, image);
        if (out?.rate != null) {
            assert.ok(t >= 20000 && Math.abs(out.rate - 15) < .7, String(out.rate));
            rates.push(out.rate);
        }
    }
    assert.ok(rates.length >= 2, 'missing estimates at ' + fps);
    const counters = chest.samplingSummary();
    assert.equal(counters.eligibleFrames, 24 * fps);
    assert.ok(Math.abs(counters.sampledFrames - FS * 24) <= 1);
    assert.equal(chest.update(26000, face, image)?.rate, null);
    assert.equal(chest.coverageReason, 'warming_up');
    chest.reset();
    assert.equal(chest.samplingSummary().sampledFrames, counters.sampledFrames + 1);
});

test('new torso method stays research-only; archived versions still accept low scores', () => {
    assert.equal(RESPIRATION_METHODS.torso.methodVersion, codec.TORSO_METHOD);
    for (const version of [1, 2, 3]) {
        const method = 'research.torso_multiscale_bounded.v' + version;
        const before = new codec.ChannelRecorder('respiration');
        before.record(1000, 15, 0, 1500, method);
        const after = new codec.ChannelRecorder('respiration', before.snapshot(), 1500);
        after.record(2000, 16, .01, 1500, codec.TORSO_METHOD);
        const rows = [];
        assert.equal(after.snapshot().methodVersion, version === 3 ? method : 'mixed_methods');
        assert.equal(codec.walkChannel(after.snapshot(), 'respiration', 2500, (...row)=>rows.push(row)), true);
        assert.deepEqual(rows, [[1000,15,0,false],[2000,16,.01,false]]);
    }
});

function collector() {
    const hrTimes = [], rrTimes = [];
    class Heart {
        constructor() { this.cfg = { minWindowSec:5, windowSec:10, respiration:{ minWindowSec:10 } }; }
        update({ timestampMs }) { hrTimes.push(timestampMs); return { bpmRaw:78, confidence:.85, features:{} }; }
    }
    const c = new ContinuousBpmCollector({ heartRateMethod:'pos_candidates', respirationMethod:'torso' });
    const landmarks = fixture.faceLandmarks();
    Object.assign(c, { ready:true, context:{}, engine:new Heart(), torsoRespiration:{
        cfg:{updateEveryMs:1000}, reset(){}, update(t){ rrTimes.push(t); return {estimatedAtMs:t,rate:15,score:.8}; }
    } });
    const tick = (timestamp, yaw) => {
        const f = { timestamp, face:{ detected:true }, pose:{ status:'stable', yaw, pitch:0, roll:0 } };
        assert.equal(c.setCaptureQuality(f), true);
        return c.process(null, landmarks, timestamp, {width:640,height:480}, timestamp);
    };
    return { c, tick, hrTimes, rrTimes };
}

test('brief head turns are excluded without a frame-count reset or recycled heart estimate', () => {
    for (const fps of rates) {
        const { c, tick, hrTimes, rrTimes } = collector();
        const initial = c.engine;
        tick(0, 0);
        for (let i = 0; i * 1000 / fps < 60; i++) {
            const observation = tick(60 + i * 1000 / fps, 13);
            assert.equal(observation.hrCandidateBpm, undefined);
            assert.equal(observation.rrCandidateRate, 15);
            assert.equal(c.coverageReasons(true).heartRate, 'face_position');
        }
        tick(130, 0);
        assert.equal(c.engine, initial);
        assert.deepEqual(c.regionSummary().poseHistory, {limitMs:100, shortReturns:1, resets:0});
        assert.equal(c.regionSummary().poseRejected, rrTimes.length-hrTimes.length);
        assert.deepEqual(hrTimes, [0,130]);
        assert.ok(rrTimes.length > hrTimes.length);
    }
});

test('prolonged turns reset heart once, including on return with no intermediate observation', () => {
    for (const intermediate of [true,false]) {
        const { c, tick } = collector();
        const initial = c.engine;
        tick(0, 0);
        tick(40, 13);
        if (intermediate) {
            tick(140, 13);
            assert.notEqual(c.engine, initial);
            const next = c.engine;
            tick(190, 13);
            assert.equal(c.engine, next);
        }
        assert.equal(tick(220,0).hrCandidateBpm, undefined);
        assert.deepEqual(c.regionSummary().poseHistory, {limitMs:100, shortReturns:0, resets:1});
        assert.notEqual(c.engine, initial);
        assert.equal(c.coverageReasons(true).heartRate, 'warming_up');
        for (let t = 320; t < 5220; t += 100) assert.equal(tick(t,0).hrCandidateBpm, undefined);
        assert.equal(tick(5220,0).hrCandidateBpm, 78);
    }
});

test('real POS buffers retain only admitted frames during a brief turn; a restart preserves dense sampling', () => {
    const c = new ContinuousBpmCollector({ heartRateMethod:'pos_candidates', respirationMethod:'torso' });
    const landmarks = fixture.faceLandmarks().map(({x,y,z}) => ({x:.5+(x-.5)*.5, y:.46+(y-.46)*.5, z}));
    Object.assign(c, {ready:true, context:{}, engine:new RppgEngine(CANDIDATE_SAMPLING)});
    const image = {width:640, height:480, data:new Uint8ClampedArray(640*480*4)};
    for (let i=0; i<image.data.length; i+=4) image.data.set([160,110,80,255], i);
    const capture = (timestamp, yaw) => {
        c.setCaptureQuality({timestamp, face:{detected:true}, pose:{status:'stable', yaw, pitch:0, roll:0}});
        c.process(null, landmarks, timestamp, image, timestamp);
    };
    const timestamps = () => c.engine.state.forehead.rgb.map(s=>s.tMs);
    capture(0,0);
    capture(33,13);
    capture(67,13);
    capture(100,0);
    assert.deepEqual(timestamps(), [0,100]);
    capture(133,13);
    capture(233,0);
    assert.deepEqual(timestamps(), [233]);
    assert.equal(c.engine.cfg.roiSamplingOverrides.forehead.sampleStep, 1);
    assert.equal(c.regionSummary().regions.forehead.accepted, 3);
    assert.equal(c.regionSummary().torsoSampling.eligibleFrames, 6);
});
