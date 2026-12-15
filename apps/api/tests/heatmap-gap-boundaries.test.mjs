import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeatmapAccumulator } from '../../participant-web/js/web-page/heatmap.js';
import { appendGazeHistory, captureGazeHistory, buildCheckpointHeatmaps } from '../../participant-web/js/session-runtime/gaze-history.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';
import { localSessionBlob } from '../../participant-web/js/session-runtime/local-gaze-export.mjs';

const options={gridWidth:4,gridHeight:4};
function point(t, overrides={}) {
    return {t,tRelMs:t,phase:'cognitive_stimulus',blockId:'b',attempt:1,trialId:'t',
        stimulusId:'s',presentationId:'p',stimulusRect:{left:0,top:0,width:500,height:500},
        x:200,y:200,correctedX:200,correctedY:200,valid:true,onScreen:true,
        screenWidth:1000,screenHeight:1000,...overrides};
}
const missing={valid:false,onScreen:false,x:null,y:null,correctedX:null,correctedY:null};
const obs=(entry)=>entry.fixationPoints.map(p=>[p.startMs,p.durationMs]);
const total=(bins)=>bins.flat().reduce((a,b)=>a+b,0);

test('local fixation detail exceeds both wire limits, not the checkpoint, and reports missing ordinals after reload', async () => {
    const session = { ids: { session:'long' }, eyeTracking:[], events:[] };
    const runtime = {};
    let t = 0;
    function fixation(presentationId, end = true) {
        for (let i=0; i<3; i++, t+=50) appendGazeHistory(session, runtime, point(t,{ presentationId }));
        if (end) runtime.gazeHistory.accumulator.breakContinuity();
    }
    for (let i=0; i<9; i++) for (let j=0; j<502; j++) fixation('p'+i);
    fixation('p8', false);
    captureGazeHistory(session, runtime);
    const snapshot = structuredClone(session.heatmapState);
    assert.ok(snapshot.perStimulus.every(([,row]) => row.acc.fixations.length === 500));
    session.heatmaps = buildCheckpointHeatmaps(session);
    const load = async history => JSON.parse(await localSessionBlob(session,null,history).text()).localFixationExport;
    const full = await load(runtime.gazeHistory);
    assert.equal(full.exported, 4519);
    assert.equal(full.partial,false);
    assert.deepEqual(full.presentations.at(-1).fixationPoints.slice(-3).map(p=>p.ordinal),[501,502,503]);
    assert.deepEqual(await load(runtime.gazeHistory),full);
    assert.deepEqual(session.heatmapState,snapshot);
    assert.equal(session.localFixationExport,undefined);
    const wire = buildAggregatesPayload(session, { forIngest:true });
    const rows = wire.gaze_analytics.presentations;
    assert.equal(rows.length,9);
    assert.ok(rows.every(row=>row.fixationsTruncated && row.fixationCountTotal>=502));
    assert.ok(rows.reduce((n,row)=>n+row.fixationPoints.length,0)<=4000);
    assert.ok(!JSON.stringify(wire).includes('local_fixations'));
    const recovered = await load(null);
    assert.equal(recovered.partial,true);
    assert.equal(recovered.missingAtLeast,18);
    const compact = { ids: session.ids, heatmapState: snapshot };
    assert.deepEqual(JSON.parse(await localSessionBlob(compact).text()).localFixationExport, recovered);
    compact.heatmapState = { schemaVersion: 'invalid' };
    assert.equal(JSON.parse(await localSessionBlob(compact).text()).localFixationExport.reason, 'detail_unavailable');
    assert.deepEqual(await load({...runtime.gazeHistory,sessionId:'other'}), recovered);
    runtime.gazeHistory = null;
    t += 1000;
    fixation('p8');
    const resumed = await load(runtime.gazeHistory);
    assert.equal(resumed.missingAtLeast,18);
    assert.deepEqual(resumed.presentations.at(-1).fixationPoints.slice(-3).map(p=>p.ordinal),[500,503,504]);
});
function series(rejection=missing, reloadAfter=-1, begin=true) {
    let c=createHeatmapAccumulator(options);
    if(begin)c.breakContinuity();
    for(let t=0;t<=600;t+=50){
        c.add(point(t,t===200?rejection:{}));
        if(t===reloadAfter)c=createHeatmapAccumulator({},JSON.parse(JSON.stringify(c.snapshot())));
    }
    const result=c.finalize();
    assert.deepEqual(result,c.finalize());
    return result;
}

test('rejected observation ends the open fixation, including missing coordinates, finite invalid gaze and offscreen',()=>{
    for(const override of [missing,{valid:false},{correctedX:null},{valid:true,onScreen:false},{x:null,correctedX:null,valid:false}]){
        const result=series(override),p=result.perStimulus[0];
        assert.deepEqual(obs(p),[[0,150],[250,350]]);
        assert.equal(p.validObservationDurationMs,500);
        assert.equal(total(p.grid.values),500);
        assert.equal(result.session.weightedTotalMs,500);
        assert.equal(result.perBlock[0].weightedTotalMs,500);
        assert.equal(result.accumulation.summary.sampleCountTotal,13);
        assert.equal(result.accumulation.summary.sampleCountValid,12);
        assert.equal(p.sampleCountValid,12);
        assert.equal(p.sampleCountTotal,13);
        assert.deepEqual(series(override,200),result);
        assert.deepEqual(series(override,150),result);
    }
});
test('repeated bad frames and duplicate/out-of-order times never re-credit bad support',()=>{
    const c=createHeatmapAccumulator(options);c.breakContinuity();
    for (const t of [0,50,100,150]) c.add(point(t));
    c.add(point(150,missing));c.add(point(143,missing));
    c.add(point(200)); c.add(point(250,missing)); c.add(point(300,missing));
    for (const t of [350,400,450]) c.add(point(t));
    const r=c.finalize(),p=r.perStimulus[0];
    assert.deepEqual(obs(p),[[0,200],[350,100]]);
    assert.equal(p.validObservationDurationMs,300);
    assert.equal(r.accumulation.summary.ignoredTimestamps,2);
});
test('a valid gaze outside the stimulus interrupts stimulus fixation only',()=>{
    const r=series({x:900,correctedX:900}),p=r.perStimulus[0];
    assert.equal(p.validObservationDurationMs,600);
    assert.equal(r.session.weightedTotalMs,600);
    assert.equal(p.outsideStimulusCount,1);
    assert.equal(p.sampleCountValid,13);
    assert.deepEqual(obs(p),[[0,150],[250,350]]);
    assert.equal(total(p.grid.values),500);
});
test('normal start retains its historical initial weight only once, while resumed gaps have no extra 33 ms',()=>{
    const r=series(missing,-1,false),p=r.perStimulus[0];
    assert.equal(p.validObservationDurationMs,533);
    assert.equal(total(p.grid.values),500);
    assert.deepEqual(series(missing,200,false),r);
    const uninterrupted=series({},-1,false).perStimulus[0];
    assert.deepEqual(obs(uninterrupted),[[0,600]]);
    assert.equal(uninterrupted.validObservationDurationMs,633);
});
test('checkpoint and wire outputs retain split fixations and QC counters after raw window eviction',()=>{
    const d={ids:{session:'synthetic'},user:{},lifecycle:{schemaVersion:'session_lifecycle.v1',state:'running',status:'in_progress'},eyeTracking:[]};
    const runtime={};
    for(let t=0;t<=600;t+=50){
        const p=point(t,t===200?missing:{});
        appendGazeHistory(d,runtime,p);
        d.eyeTracking.push(p);
        if(t===200)captureGazeHistory(d,runtime);
    }
    d.eyeTracking.splice(0,8);
    captureGazeHistory(d,runtime);
    d.heatmaps=buildCheckpointHeatmaps(d);
    const entry=buildAggregatesPayload(d,{forIngest:true}).gaze_analytics.presentations[0];
    assert.equal(entry.sampleCountTotal,13);
    assert.equal(entry.sampleCountValid,12);
    assert.equal(entry.validObservationDurationMs,533);
    assert.equal(entry.fixationCountTotal,2);
    assert.deepEqual(obs(entry),[[0,150],[250,350]]);
    assert.equal(total(entry.grid.values),500);
});
test('legacy v1 snapshots keep their historical treatment of missing frames',()=>{
    const old=createHeatmapAccumulator(options).snapshot();
    old.schemaVersion='heatmap_accumulator.v1';
    const c=createHeatmapAccumulator({},old);c.breakContinuity();
    for(let t=0;t<=600;t+=50)c.add(point(t,t===200?missing:{}));
    const p=c.finalize().perStimulus[0];
    assert.equal(p.algorithm.version,'1.2.0');
    assert.deepEqual(obs(p),[[0,600]]);
});
test('developer diagnostic agrees with participant heatmap for a single rejected frame inside 100 ms',async()=>{
    const {AOI_PRESENTATIONS,aoiTrialLayout,createAoiTrialRecorder,validAoiFixationDiagnostics}=
        await import('../../web/developer/gaze-continuous-aoi.mjs');
    const trial=AOI_PRESENTATIONS[0],viewport={width:1000,height:800};
    const recorder=createAoiTrialRecorder(trial,{board:{left:0,top:0,...viewport},...aoiTrialLayout(trial)},viewport,0,createHeatmapAccumulator);
    for(let t=700;t<=1300;t+=50){
        const p=t===900?null:{valid:true,onScreen:true,confidence:1,correctedX:150,correctedY:128,rawX:150,rawY:128};
        recorder.observe(t,{baseline:p,eye_patch:p});
    }
    const signal=recorder.finish(6000).signals['baseline.corrected'];
    assert.equal(signal.fixation.fixationCount,2);
    assert.equal(signal.fixationDiagnostics.grouping.gapContext.missing,1);
    assert.equal(validAoiFixationDiagnostics(signal.fixationDiagnostics,signal.frames,signal.fixation,6000),true);
});
