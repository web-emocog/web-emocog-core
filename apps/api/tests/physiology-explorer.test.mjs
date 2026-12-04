import test from 'node:test';
import assert from 'node:assert/strict';
import explorer from '../../shared/physiology-explorer.js';
import passive from '../../shared/passive-metrics.js';
import codec from '../../shared/physiology-series.js';
import { PhysiologyIntervals } from '../../participant-web/js/session-runtime/physiology-intervals.mjs';
import coverage from '../analytics/physiology-coverage.js';
import metrics from '../analytics/metrics.js';
import security from '../security/physiology-intervals.js';

const hrMethod = 'research.pos_candidate_envelope.v1';
const empty = { mean:null, count:0, observedMs:0 };
const block = (startMs,endMs,id='block-a', status='accepted') => ({
    blockId:id, attempt:1, startMs,endMs,status,heartRate:empty,respiration:empty
});
function fixture() {
    const hr = new codec.ChannelRecorder('heartRate'), rr = new codec.ChannelRecorder('respiration');
    hr.record(0,80,.81,750,hrMethod); hr.record(500,82,.6,750,hrMethod);
    hr.record(1000,90,.2,750,hrMethod); hr.record(1500,92,.8,750,hrMethod);
    hr.record(2000,94,.8,750,hrMethod);
    rr.record(0,11,0,1500,codec.TORSO_METHOD); rr.record(1000,12,.1,1500,codec.TORSO_METHOD);
    return { schemaVersion:'physiology_intervals.v1', throughMs:3000, truncated:false, minutes:[],
        blocks:[block(250,1750),block(1750,2500,'excluded','repeat_required')],
        physiologySeries:{ schemaVersion:codec.VERSION, heartRate:hr.snapshot(), respiration:rr.snapshot() } };
}

test('slice coverage clips edges and diagnostics never invent a reason for uncovered time', () => {
    const input = fixture();
    const [all, , high] = passive.heartRateConfidenceProfiles(input).profiles;
    const known = [{ startMs: 550, endMs: 750, reason:'face_missing' }];
    const dropped = explorer.rejectedEdges(all.rows, high, 250, 1750);
    assert.equal(explorer.covered(all.rows,250,1750),500);
    assert.equal(explorer.covered(high.rows,250,1750),250);
    assert.deepEqual(explorer.attributedGaps(high.rows,250,1750,known,dropped), [
        { startMs:250,endMs:500,reason:'profile_threshold' },
        { startMs:500,endMs:550,reason:'unknown' },
        { startMs:550,endMs:750,reason:'face_missing' },
        { startMs:750,endMs:1500,reason:'unknown' }
    ]);
    const rr = passive.respirationSeriesSummary(input);
    assert.equal(explorer.covered(rr.rows,250,1750),750);
});

test('coverage matrix is duration-weighted, excludes retries, scopes filters and marks missing input', () => {
    const first = fixture(), second = structuredClone(first), old = structuredClone(first);
    second.blocks = [block(2000, 3000)];
    delete old.physiologySeries;
    const row = (id, participant_id, physiology_intervals) => ({ id, participant_id, features_payload:{ physiology_intervals } });
    const data = [row(1,'p1',first),row(2,'p1',second),row(3,'p2',old),row(4,'p1',old)];
    const { entries } = coverage.groupPhysiologyCoverage(data);
    assert.equal(entries.length,2);
    assert.deepEqual(entries[0].heartRate.all, { percent:20, observedMs:500, measuredDurationMs:2500, partial:true });
    assert.equal(entries[0].heartRate.high.percent, 10);
    assert.equal(entries[0].respiration.percent, 30);
    assert.equal(entries[1].respiration, null);
    assert.equal(coverage.groupPhysiologyCoverage(data, { blockIds:['excluded'] }),null);
    assert.equal(coverage.groupPhysiologyCoverage(data, { stimulusIds:['img'] }),null);
    assert.deepEqual(metrics.buildGroupSummary(data,{ metricIds:[],filters:{ qcChannels:[] } }).physiologyCoverage.entries, entries);
});

test('CSV preserves gaps, method, profile, units and quoted fields without joining a slice to an outside estimate', () => {
    const [all] = passive.heartRateConfidenceProfiles(fixture()).profiles;
    const csv = explorer.csv({ start:200, end:1700, profile:'all', channels:[{
        id:'heartRate',rows:all.rows,gaps:explorer.attributedGaps(all.rows,200,1700),method:'=literal,"value"',unit:'beats/min'
    }] });
    assert.match(csv,/estimate,heartRate,all,"'=literal,""value""",beats\/min,500,,82,0.6,false,,200,1700/);
    assert.match(csv,/gap,heartRate,all,.*,beats\/min,500,1500,,,,unknown,200,1700/);
    assert.doesNotMatch(csv,/beats\/min,(?:0|2000),,/);
});

test('CSV preserves clipped coverage and provenance without exporting out-of-slice points', () => {
    const [all] = passive.heartRateConfidenceProfiles(fixture()).profiles;
    const csv = explorer.csv({ start:100, end:200, profile:'all', sampleScope:'independent_optical',
        gapLogIncomplete:true, channels:[{ id:'heartRate', rows:all.rows, gaps:[], method:hrMethod,
            unit:'beats/min', truncated:true }] });
    const [header, edge, rest] = csv.trim().split('\r\n');
    assert.match(header, /sample_scope,series_incomplete,gap_log_incomplete$/);
    assert.equal(edge, `covered_boundary,heartRate,all,${hrMethod},beats/min,100,200,,,,,100,200,independent_optical,true,true`);
    assert.equal(rest, undefined);
});

test('matrix does not merge different capture methods or sample scopes across sessions', () => {
    const first = fixture(), second = structuredClone(first), otherScope = structuredClone(first);
    const rr = new codec.ChannelRecorder('respiration');
    rr.record(0, 11, .8, 1500, 'respiration_luma.log_peak.v2');
    rr.record(1000, 12, .8, 1500, 'respiration_luma.log_peak.v2');
    second.physiologySeries.respiration = rr.snapshot();
    const row = physiology_intervals => ({ participant_id:'p1', features_payload:{ physiology_intervals } });
    const [methods] = coverage.groupPhysiologyCoverage([row(first), row(second)]).entries;
    assert.deepEqual(methods.mixedChannels, ['respiration']);
    assert.equal(methods.respiration, null);
    assert.equal(methods.heartRate.all.observedMs, 1000);
    otherScope.sampleScope = 'independent_optical';
    const [scope] = coverage.groupPhysiologyCoverage([row(first), row(otherScope)]).entries;
    assert.deepEqual(scope.mixedChannels, ['heartRate', 'respiration']);
    assert.equal(scope.heartRate.all, null);
    otherScope.sampleScope = 'mixed_scope';
    const [alreadyMixed] = coverage.groupPhysiologyCoverage([row(otherScope)]).entries;
    assert.deepEqual(alreadyMixed.mixedChannels, ['heartRate', 'respiration']);
    assert.equal(alreadyMixed.respiration, null);
});

test('bounded diagnostic history preserves observed spans, pauses and resume gaps through restore', () => {
    const recorder = new PhysiologyIntervals(null,true,true);
    recorder.markGaps(50,{ heartRate:'face_missing',respiration:'face_missing' });
    recorder.markGaps(100,{ heartRate:'face_missing',respiration:'chest_out_of_frame' });
    recorder.markGaps(150,{ respiration:'chest_out_of_frame' });
    recorder.markPause(170,true);
    recorder.markPause(3000,false);
    recorder.markGaps(3100,{ heartRate:'warming_up' });
    recorder.markGaps(3200,{ heartRate:'warming_up' });
    recorder.markGaps(3600,{ heartRate:'warming_up' });
    recorder.markGaps(3700,{});
    const result = recorder.snapshot(4000);
    assert.equal(codec.validGapLog(result.gapLog,4000),true);
    assert.deepEqual(result.gapLog.spans.filter(x => x.channel === 'heartRate'),[
        { channel:'heartRate',startMs:50,endMs:150,reason:'face_missing' },
        { channel:'heartRate',startMs:170,endMs:3000,reason:'paused' },
        { channel:'heartRate',startMs:3100,endMs:3200,reason:'warming_up' },
        { channel:'heartRate',startMs:3600,endMs:3700,reason:'warming_up' }
    ]);
    assert.deepEqual(new PhysiologyIntervals(result,true,true).snapshot().gapLog,result.gapLog);
    assert.deepEqual(security.validatePhysiologyIntervals(result),[]);
    assert.notDeepEqual(security.validatePhysiologyIntervals({ ...result,gapLog:{ truncated:false,spans:[
        { channel:'heartRate',startMs:170,endMs:3000,reason:'paused' },
        { channel:'heartRate',startMs:250,endMs:350,reason:'paused' }
    ] } }),[]);
    const big = new PhysiologyIntervals(null,true,true);
    for (let i=0;i<2200;i++) big.markGaps(i*25,{ heartRate:i%2 ? 'face_missing' : 'warming_up' });
    const capped = big.snapshot();
    assert.equal(capped.gapLog.spans.length,2000);
    assert.equal(capped.gapLog.truncated,true);
    assert.equal(codec.validGapLog(capped.gapLog,capped.throughMs),true);
});

test('zoom clamps a centered range at both ends and does not invent time in a short session', () => {
    assert.deepEqual(explorer.zoomRange(120000, 60000, 15000), { start: 52500, end: 67500 });
    assert.deepEqual(explorer.zoomRange(120000, 0, 15000), { start: 0, end: 15000 });
    assert.deepEqual(explorer.zoomRange(120000, 120000, 15000), { start: 105000, end: 120000 });
    assert.deepEqual(explorer.zoomRange(9000, 8500, 60000), { start: 0, end: 9000 });
});

test('coverage sorting weights by time, ranks measured zero and excludes missing duration', () => {
    const score = (...items) => explorer.coverageOrder(items);
    assert.equal(score(null, undefined), Infinity);
    assert.equal(score({ percent: 0, observedMs: 0, measuredDurationMs: 100 }, null), 0);
    assert.equal(score({ percent: 100, observedMs: 100, measuredDurationMs: 100 },
        { percent: 0, observedMs: 0, measuredDurationMs: 900 }, null), .1);
    assert.equal(score({ percent: 0, observedMs: 1, measuredDurationMs: 6000 }), 1 / 6000);
});
