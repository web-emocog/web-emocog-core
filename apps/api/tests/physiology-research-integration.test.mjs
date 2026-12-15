import test from 'node:test';
import assert from 'node:assert/strict';
import { CandidateConfidence, ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { SessionFramePipeline } from '../../participant-web/js/session-runtime/frame-pipeline.js';
import { PhysiologyIntervals } from '../../participant-web/js/session-runtime/physiology-intervals.mjs';
import { TorsoRespirationCollector, chestRegions } from '../../participant-web/js/session-runtime/torso-respiration.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';
import { resolvePhysiologyMethods } from '../../shared/physiology-methods.mjs';
import codec from '../../shared/physiology-series.js';
import passive from '../../shared/passive-metrics.js';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildSessionMetrics, buildGroupSummary } = require('../analytics/metrics');
const { intervalData } = require('../analytics/passive');
const { validateSessionFeaturePayload } = require('../security/payload-policy');

const hrVersion = 'research.pos_candidate_envelope.v2';

test('research confidence changes rank, not inclusion; no floor, held values or cross-segment memory', () => {
    const rank = new CandidateConfidence();
    const at = (t, bpmRaw, confidence = .95, roiDiagnostics) => rank.score({ bpmRaw, confidence, roiDiagnostics }, t);
    for (let t = 0; t <= 5000; t += 500) assert.equal(at(t, 55 + t/500), .95);
    assert.equal(at(5500, 130), .45);
    assert.equal(at(6000, 64), .95);
    for (let t = 6500; t < 12500; t += 500) assert.equal(at(t, 128), .45);
    assert.equal(at(12500, 128), .95);
    assert.equal(at(13000, 80, .24), .24);
    assert.equal(at(14000, 80), .95);
    const vote = bpmHint => ({ active:true, bpmHint });
    assert.equal(at(14500,80,.95,{forehead:vote(82),cheekR:vote(81)}),.95);
    assert.equal(at(15000,80,.95,{forehead:vote(82),cheekR:vote(123)}),.75);
    assert.equal(at(15500,80,.95,{forehead:vote(122),cheekR:vote(123)}),.45);
    assert.equal(at(16000,80,.2),.2);
    assert.equal(at(16500,null),null);
    rank.reset();
    assert.equal(at(17000,145),.95);
});
const newSettings = { settings: { physiologyMethods: { heartRate: 'pos_candidates', respiration: 'torso' } } };
const ids = ['physiology.hr_candidates_all','physiology.hr_candidates_medium','physiology.hr_candidates_high','physiology.rr_saved_series'];
const pose = yaw => ({ face: { detected: true }, pose: { status: 'stable', yaw, pitch: 0, roll: 0 } });

test('participant frame pipeline always uses the new pair, including pinned legacy protocols', () => {
    const definition = { settings: { physiologyMethods: { heartRate: 'chrom', respiration: 'motion' } } };
    const pipeline = new SessionFramePipeline({ state: { runtime: { invitationProtocolDefinition: definition } },
        definition, controller: {} });
    assert.equal(pipeline.bpm.heartRateMethod, 'pos_candidates');
    assert.equal(pipeline.bpm.respirationMethod, 'torso');
    assert.equal(pipeline.bpm.setCaptureQuality({ error: true }), false);
    assert.equal(pipeline.bpm.coverageReasons(false).heartRate, 'analysis_unavailable');
    pipeline.bpm.ready = true;
    pipeline.bpm.setCaptureQuality({ face: { detected: false } });
    assert.equal(pipeline.bpm.coverageReasons(false).heartRate, 'face_missing');
    assert.equal(pipeline.bpm.coverageReasons(false).respiration, 'face_missing');
    pipeline.bpm.setCaptureQuality(pose(15));
    assert.equal(pipeline.bpm.coverageReasons(true).heartRate, 'face_position');
    pipeline.bpm.setCaptureQuality(pose(10));
    assert.equal(pipeline.bpm.coverageReasons(true).heartRate, 'warming_up');
});

test('selected candidate methods record both fresh outputs without replacing accepted methods or weakening legacy capture', () => {
    assert.equal(resolvePhysiologyMethods().respiration, 'luma');
    assert.equal(resolvePhysiologyMethods(newSettings).respiration, 'torso');
    const collector = new ContinuousBpmCollector({ definition: newSettings });
    let rate = 80, score = .82, failHeart = false;
    collector.ready = true;
    collector.context = {};
    collector.engine = { cfg: { updateEveryMs: 500 }, update() {
        if (failHeart) throw new Error('injected HR failure');
        return { bpmRaw: rate, confidence: score, bpmPublished: 72, published: true,
            features: { respRate: 17, respConf: .99, respPublished: true } };
    } };
    collector.torsoRespiration = { cfg: { updateEveryMs: 1000 }, reset() {},
        update(t) { return t % 1000 === 0 ? { estimatedAtMs: t, rate: 10 + t/1000, score: 0 } : null; } };
    assert.equal(collector.setCaptureQuality(pose(9)), true);
    assert.equal(new ContinuousBpmCollector().setCaptureQuality(pose(9)), false);
    const pixel = { width: 2, height: 2, data: new Uint8ClampedArray(16) };
    const lm = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
    const intervals = new PhysiologyIntervals(null, true, true);
    for (let t = 0; t <= 4000; t += 500) {
        rate = 80 + t/500;
        score = [.82,.55,.3][(t/500)%3];
        failHeart = t === 2000;
        const got = collector.process(null, lm, t, pixel, 1760000000000+t);
        assert.equal(got.published, false);
        assert.equal(got.respRate, null);
        assert.equal(got.hrCandidateBpm, failHeart ? undefined : rate);
        if (t % 1000 === 0) assert.equal(got.rrCandidateRate, 10 + t/1000);
        intervals.record(t, got, 5000, 20000, 750);
    }
    const saved = intervals.snapshot(5000);
    assert.equal(saved.physiologySeries.heartRate.methodVersion, hrVersion);
    assert.equal(saved.physiologySeries.respiration.methodVersion, codec.TORSO_METHOD);
    assert.deepEqual(saved.minutes[0].heartRate.count, 0);
    assert.deepEqual(saved.minutes[0].respiration.count, 0);
    const records = [];
    assert.equal(codec.walkChannel(saved.physiologySeries.respiration, 'respiration', 5000, (...row) => records.push(row)), true);
    assert.deepEqual(records, [[0,10,0,false],[1000,11,0,true],[2000,12,0,true],[3000,13,0,true],[4000,14,0,true]]);
    const source = { ids: { session: 'research-method-test' }, physiologyIntervals: saved, events: [],
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
            completedAt: 1760000000000, finishAttemptId: 'research-finish' } };
    const closed = JSON.parse(JSON.stringify(buildAggregatesPayload(source, { forIngest: true })));
    assert.deepEqual(validateSessionFeaturePayload(closed), []);
    const assessment = closed.quality_assessment;
    const channel = name => assessment.signals.find(row => row.channel === name);
    assert.equal(channel('heart_rate_candidates').sampleCount, 8);
    assert.equal(channel('heart_rate_candidates').observedMs, 3000);
    assert.equal(channel('respiration_candidates').coverageFraction, .8);
    assert.equal(channel('respiration').coverageFraction, 0);
    assert.equal(assessment.suitability.find(row => row.channel === 'heart_rate_candidates').status, 'research_only');
    const v1 = structuredClone(saved);
    v1.physiologySeries.respiration.methodVersion = 'research.torso_multiscale_bounded.v1';
    assert.equal(passive.respirationSeriesSummary(v1).research, true);
    v1.physiologySeries.heartRate.truncated = true;
    assert.ok(!globalThis.EmocogMetricQuality.build({physiology_intervals:v1}).signals
        .some(row => row.channel === 'heart_rate_candidates'));
    const session = { id: 1, participant_id: 'p', features_payload: closed };
    assert.deepEqual(intervalData(session, {}).physiologySeries, saved.physiologySeries);
    const metrics = buildSessionMetrics(session, { metricIds: ids, filters: {} });
    assert.equal(metrics.find(m => m.metricId === ids[3]).value, 12);
    assert.equal(metrics.find(m => m.metricId === ids[3]).qc.validFraction, .8);
    assert.notEqual(metrics.find(m => m.metricId === ids[0]).value, metrics.find(m => m.metricId === ids[1]).value);
    assert.equal(metrics.find(m => m.metricId === ids[2]).value, null, 'nonadjacent high scores are not filled');
    assert.ok(buildSessionMetrics(session, { metricIds: ids, filters: { blockIds: ['p'] } }).every(x => x.value === null));
    const sameMethod = buildGroupSummary([session], { metricIds: [ids[3]], filters: { qcChannels: [] } });
    assert.equal(sameMethod.metrics[0].median, 12);
    const other = structuredClone(session);
    other.id = 2; other.participant_id = 'p2';
    const legacy = new codec.ChannelRecorder('respiration');
    legacy.record(0, 20, .8, 1500, 'respiration_luma.log_peak.v2');
    legacy.record(1000, 20, .8, 1500, 'respiration_luma.log_peak.v2');
    other.features_payload.physiology_intervals.physiologySeries.respiration = legacy.snapshot();
    const mixed = buildGroupSummary([session, other], { metricIds: [ids[3]], filters: { qcChannels: [] } });
    assert.equal(mixed.metrics[0].median, null);
    assert.equal(mixed.metrics[0].reason, 'physiology_methods_mixed');
});

test('derived profile statistics obey inclusive scores, time weighting and gaps', () => {
    const hr = new codec.ChannelRecorder('heartRate');
    for (const [t,bpm,c] of [[0,70,.8],[500,80,.8],[1000,90,.5],[1500,100,.9],[2000,110,.8],[2500,120,.21]])
        hr.record(t,bpm,c);
    const rr = new codec.ChannelRecorder('respiration');
    rr.record(0, 12, 0, 1500, codec.TORSO_METHOD);
    rr.record(1000, 18, .1, 1500, codec.TORSO_METHOD);
    rr.disconnect();
    rr.record(2000, 24, .9, 1500, codec.TORSO_METHOD);
    const data = { throughMs: 3000, physiologySeries: { schemaVersion: codec.VERSION, heartRate: hr.snapshot(), respiration: rr.snapshot() } };
    const [all, medium, high] = passive.heartRateConfidenceProfiles(data).profiles;
    assert.deepEqual([all.count,medium.count,high.count], [6,5,4]);
    assert.deepEqual([all.observedMs,medium.observedMs,high.observedMs],[2500,2000,1000]);
    assert.equal(high.median, 90);
    assert.equal(high.q1, 77.5);
    assert.equal(high.q3, 102.5);
    assert.equal(high.rows[2].connectsPrevious, false);
    assert.equal(high.timeWeightedMean, 90);
    const breath = passive.respirationSeriesSummary(data);
    assert.equal(breath.mean, 18);
    assert.equal(breath.timeWeightedMean, 15);
    assert.equal(breath.research, true);
    assert.equal(breath.rows[0].confidence, 0);
});

for (const cropped of [false, true]) test('torso uses only existing pixels at 25 fps and resets on loss; crop=' + cropped, () => {
    const lm = [];
    lm[1] = { x: .52, y: .46 }; lm[10] = { x: .52, y: .28 }; lm[152] = { x: .52, y: .58 };
    if (cropped) {
        lm[10].y = .276; lm[1].y = .516; lm[152].y = .682;
    }
    const regions = chestRegions(lm);
    assert.ok(regions);
    if (cropped) {
        assert.deepEqual(regions.map(r => [r[1], r[3]]), [[129,179],[129,179]]);
        assert.equal(chestRegions({...lm, 1: {x:.52,y:.59}}), null);
    }
    const c = new TorsoRespirationCollector(), width = 320, height = 180, data = new Uint8ClampedArray(width * height * 4);
    let estimates = 0;
    for (let t = 0; t < 23000; t += 40) {
        const strain = .025 * Math.sin(2 * Math.PI * .25 * t/1000);
        for (let y = 100; y < 180; y++) for (let x = 110; x < 210; x++) {
            const v = y - strain * (y - 128), i = (y * width + x) * 4;
            const n = 105 + 22*Math.sin(.28*x + .37*v) + 32*Math.cos(.26*x - .14*v);
            data[i] = data[i+1] = data[i+2] = n;
        }
        const out = c.update(t, lm, { width, height, data });
        if (t < 20000) assert.equal(c.coverageReason, 'warming_up');
        if (out?.rate != null) {
            assert.equal(c.coverageReason, null);
            assert.ok(t >= 20000 && Math.abs(out.rate - 15) < .7, String(out.rate));
            estimates++;
        }
    }
    assert.ok(estimates >= 2);
    assert.equal(c.update(23000, [], { width, height, data }).rate, null);
    assert.equal(c.coverageReason, 'chest_out_of_frame');
    assert.equal(c.update(23100, lm, { width, height, data }).rate, null);
    assert.equal(c.coverageReason, 'warming_up');
});
