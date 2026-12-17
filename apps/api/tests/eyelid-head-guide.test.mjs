import test from 'node:test';
import assert from 'node:assert/strict';
import { cameraPose, livePose, alignmentWindow, acceptReference, referenceFor, aligns } from '../../participant-web/js/gaze-tracker/head-alignment.mjs';
import { inspectProtocolPreflight } from '../../shared/protocol-preflight.mjs';
import { extractEyeSignalSample } from '../../participant-web/js/web-page/eye-signal.js';
import { buildAttentionMetrics, liveBlinkSnapshot } from '../../participant-web/js/gaze-tracker/attention-metrics.js';
import { archiveGazePrefix, localSessionBlob, observeLabRelease } from '../../participant-web/js/session-runtime/local-gaze-export.mjs';
import { releaseAnchors } from '../../../scripts/reference-data/eyelid-timing.mjs';
import { ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { RppgEngine, roiMotion } from '../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js';
import fixture from './helpers/face-landmarks.js';

test('changing one ROI grid never contaminates another engine or its restart', () => {
    const first = new RppgEngine(), second = new RppgEngine(), restarted = new RppgEngine(first.cfg);
    first.cfg.roiSamplingOverrides.cheekL.sampleStep = 1;
    for (const other of [second, restarted, new RppgEngine()]) {
        assert.equal(other.cfg.roiSamplingOverrides.cheekL.sampleStep, 2);
        assert.equal(other.cfg.roiSamplingOverrides.cheekL.minSkinPixels, 140);
    }
});

const frame = (timestamp, yaw = 0) => ({
    face:{ detected:true, bbox:{x:.23,y:.3,width:.25,height:.34} },
    timestamp, pose:{status:'stable', yaw, pitch:0, roll:0}, frameSize:{width:640,height:480},
    landmarks:Object.assign(Array.from({length:468},()=>({x:.35,y:.45})), {
        234:{x:.23,y:.45},454:{x:.48,y:.45},10:{x:.35,y:.30},152:{x:.35,y:.64}
    })
});

test('clock markers stay in the local download, accept only dedicated UI releases, and never leak into a new session',async()=>{
    const session={startTime:performance.timeOrigin - 500,ids:{session:'a'},eyeTracking:[]};
    const click={button:0,pointerType:'mouse',isTrusted:true,timeStamp:1,target:{closest:()=>({id:'cogStartBtn'})}};
    for (const change of [{isTrusted:false},{button:2},{pointerType:'touch'},{pointerType:'pen'},
        {timeStamp:NaN},{isPrimary:false},{target:{closest:()=>({id:'survey'})}}])
        observeLabRelease(session,{...click,...change});
    const load=async()=>JSON.parse(await localSessionBlob(session).text());
    assert.equal((await load()).localClockSync,undefined);
    observeLabRelease(session,click);
    observeLabRelease(session,click);
    assert.deepEqual((await load()).localClockSync.releasesMs,[501]);
    observeLabRelease(session,{...click,timeStamp:Date.now()});
    const sync=(await load()).localClockSync;
    assert.deepEqual(sync.dispatchTimeIndices,[1]);
    assert.ok(sync.releasesMs[1] <= Math.round(performance.now()+500));
    assert.deepEqual(sync.unknownPointerIndices,[]);
    assert.equal(session.localClockSync,undefined);
    session.ids.session='b';
    assert.equal((await load()).localClockSync,undefined);
});

test('synchronization rejects ambiguous release markers and keeps separate control points',()=>{
    const sync={version:'navigation_releases.v1',releasesMs:[0,200,500,700,1100]};
    assert.deepEqual(releaseAnchors(sync,[1000,1201,1500,1700,2100,2101],1000),{fit:[0,500],check:[200,700]});
    assert.equal(releaseAnchors(sync,[1000,1200,1500],1000),null);
    assert.equal(releaseAnchors({...sync,releasesMs:[1,1]},[],0).error,'invalid_sync');
});

test('mirrored pose belongs to the validated tracker; stale, hidden and duplicate frames cannot release a gate',()=>{
    const tracker={}, pose=cameraPose(frame(0));
    acceptReference(tracker,[pose,pose,{...pose,x:.01}]);
    assert.equal(referenceFor(tracker),undefined);
    acceptReference(tracker,[pose,pose,pose,{...pose,x:.01}]);
    assert.deepEqual(referenceFor(tracker),pose);
    assert.equal(referenceFor({}),undefined);
    assert.equal(pose.eyeX,.65);
    const gazeChange=frame(1);
    gazeChange.landmarks[468]={x:.39,y:.45};
    gazeChange.landmarks[473]={x:.32,y:.45};
    assert.deepEqual(cameraPose(gazeChange),pose);
    gazeChange.pose.status='unknown';
    assert.equal(cameraPose(gazeChange),null);
    assert.equal(aligns(cameraPose(frame(1,11)),pose),false);
    assert.equal(aligns({...pose,x:pose.x+.1},pose),false);
    assert.equal(aligns({...pose,x:pose.x+.025},pose),false);
    assert.equal(aligns({...pose,y:pose.y+.04},pose),false);
    assert.equal(aligns({...pose,w:pose.w*1.12},pose),false);
    assert.equal(aligns({...pose,yaw:7},pose),false);
    const check=alignmentWindow(pose,100);
    for(const [stamp,now,shown] of [[95,100,true],[100,100,true],[300,300,true],[300,500,true],
        [400,400,false],[501,501,true],[701,1000,true],[1100,1100,true],[1300,1300,true]])
        assert.equal(check(frame(stamp),now,shown),false);
    assert.equal(check(frame(1500),1500,true),false);
    for (const t of [1600,1700,1800]) assert.equal(check(frame(t),t,true),false);
    assert.equal(check(frame(1900),1900,true),true);
    const sweep=alignmentWindow(pose,0);
    for (const t of [0,100,200,300,400]) assert.equal(sweep(frame(t,t/50-4),t,true),false);
    acceptReference(tracker,[pose,pose,{...pose,x:.4},{...pose,x:.4}]);
    assert.equal(referenceFor(tracker),undefined);
    acceptReference(tracker,[]);
    assert.equal(referenceFor(tracker),undefined);
});

test('only the calibration dot uses eye corners; blinks cannot move the oval or reset its hold',()=>{
    const ref=cameraPose(frame(0)), original=livePose(frame(0)), check=alignmentWindow(ref,0);
    for (const t of [0,100,200,300,400]) {
        const f=frame(t);
        if (t>0) {
            f.eyes={bothOpen:false};
            for (const id of [33,133,362,263,159,145,386,374,468,473]) f.landmarks[id]={x:.25,y:.38};
            f.face.bbox={x:.01,y:.03,width:.96,height:.89};
            assert.notEqual(cameraPose(f).eyeY,ref.eyeY);
            assert.deepEqual(livePose(f),original);
            assert.equal(aligns(cameraPose(f),ref),true);
        }
        assert.equal(check(f,t,true),t===400);
    }
    const moved=frame(500);
    moved.landmarks[454].x+=.09;
    assert.equal(aligns(livePose(moved),ref),false);
    moved.landmarks[454]=null;
    assert.equal(livePose(moved),null);
});

test('a detector placeholder is not an eyelid closure',()=>{
    const f=frame(123);
    f.eyes={left:{ear:0},right:{ear:0}};
    f.face.detected=false;
    const sample=extractEyeSignalSample(f,9999);
    assert.equal(sample.earAvg,null);
    assert.equal(sample.t,9999);
    assert.equal(sample.frameTimestamp,123);
});

test('only a covered eye loses its signal; the remaining eye cannot stand in for a pair', () => {
    const f = { ...frame(123), eyes: { left: { ear: .1 }, right: { ear: .3 }, bothOpen: true } };
    const sample = mask => extractEyeSignalSample(f, 9999, mask);
    const left = sample({ faceVisibility: { regions: { leftEye: { reason: 'hand_occlusion' } } } });
    assert.equal(left.leftEAR, null);
    assert.equal(left.rightEAR, .3);
    assert.equal(left.bothOpen, false);
    assert.equal(left.earAvg, null);
    const right = sample({ issues: ['right_eye_hand_occluded'] });
    assert.equal(right.rightEAR, null);
    assert.equal(right.leftEAR, .1);
    assert.equal(right.earAvg, null);
    assert.equal(f.eyes.left.ear, .1);
    const mask = { issues: ['left_eye_hand_occluded'] };
    for (const age of [-1, 1001, NaN]) {
        assert.deepEqual(extractEyeSignalSample(f, 9999, mask, age), sample(null));
    }
});

test('regional hand evidence interrupts blink detection without suppressing real gaze-independent blinks', () => {
    const series = issues => Array.from({ length: 81 }, (_, i) => {
        const t = i * 50, low = t >= 1200 && t < 1400 || t >= 3000 && t < 3200;
        const ear = low ? .08 : .3;
        const input = { timestamp: t, face: { detected: true }, eyes: { left: { ear }, right: { ear }, bothOpen: !low } };
        // A single obscured frame in the first closure must be a gap, not a dropped row.
        return extractEyeSignalSample(input, t, t === 1300 ? { isComplete: false, faceVisibility: { issues } } : null);
    });
    const count = eyeSignals => buildAttentionMetrics({ eyeSignals }).global.blinkDynamics;
    const covered = series(['left_eye_hand_occluded', 'right_eye_hand_occluded']);
    assert.equal(covered[26].t, 1300);
    assert.equal(covered[26].earAvg, null);
    assert.equal(count(covered).blinkCount, 1);
    assert.equal(count(covered).bilateralBlinkCount, 1);
    assert.equal(liveBlinkSnapshot(covered, 4000).bilateralBlinkCount, 1);
    assert.equal(count(series(['hand_on_face', 'left_cheek_hand_occluded'])).bilateralBlinkCount, 2);
    assert.equal(count(series(['left_eye_hand_occluded'])).bilateralBlinkCount, 1);
});

test('guide config validated on publication; only passive images may be replaced',()=>{
    const headGuide={before:true,during:false,between:true};
    const protocol={version:'v2.0',blocks:[{id:'p',type:'passive',blockConfig:{headGuide},
        trials:[{stimulusId:'std_head_alignment',duration:3000}]}]};
    const inspect=()=>inspectProtocolPreflight(protocol);
    assert.deepEqual(inspect().errors,[]);
    headGuide.before=1;
    assert.ok(inspect().errors.some(e=>e.code==='head_guide_invalid'));
    headGuide.before=true;
    protocol.blocks[0].type='cognitive_task';
    assert.ok(inspect().errors.some(e=>e.code==='head_guide_stimulus_invalid'));
});

test('pre-trial alignment allows static top-up but an alignment stimulus never does',()=>{
    const blockConfig={headGuide:{before:false,during:true,between:false},
        validTime:{schemaVersion:'passive_valid_time.v1',enabled:true,maxExtensionRatio:.25,minSegmentMs:1000}};
    const trial={stimulusId:'std_simple_black_square',duration:3000};
    const inspect=()=>inspectProtocolPreflight({version:'v2.0',blocks:[{id:'p',type:'passive',blockConfig,trials:[trial]}]});
    assert.deepEqual(inspect().errors,[]);
    trial.stimulusId='std_head_alignment';
    assert.ok(inspect().errors.some(e=>e.code==='passive_valid_time_invalid'));
});

test('ROI motion uses elapsed frame time across 15/30/60Hz switches',()=>{
    let p={x:0,y:0,t:0};
    for (const hz of [15,30,60,15,60]) {
        const c={x:p.x+60/hz,y:0,t:p.t+1000/hz};
        assert.ok(Math.abs(roiMotion(p,c,480)-.075)<1e-10);
        p=c;
    }
    assert.equal(roiMotion(p,p,480),1);
    assert.equal(roiMotion(p,{...p,t:p.t+251},480),1);
});

test('isolated 13 degree yaw skips heart only; second rejects history, face loss resets both',()=>{
    let feeds=0, torsoFeeds=0, resets=0;
    class Heart {
        constructor(){this.cfg={minWindowSec:5,windowSec:10,respiration:{minWindowSec:10}};}
        update(){ feeds++; return {bpmRaw:78,confidence:.85,features:{}}; }
    }
    const c=new ContinuousBpmCollector({heartRateMethod:'pos_candidates',respirationMethod:'torso'});
    const points=fixture.faceLandmarks();
    Object.assign(c,{ready:true,context:{},engine:new Heart(),torsoRespiration:{cfg:{updateEveryMs:1000},
        reset(){resets++;},update(t){torsoFeeds++;return {estimatedAtMs:t,rate:15,score:.8};}}});
    const feed=(t,yaw)=>{
        assert.equal(c.setCaptureQuality(frame(t,yaw)),true);
        return c.process(null,points,t,{width:640,height:480},t);
    };
    const first=c.engine;
    assert.equal(feed(0,12).hrCandidateBpm,78);
    assert.equal(feed(34,13).rrCandidateRate,15);
    assert.equal(c.coverageReasons(true).heartRate,'face_position');
    assert.equal(c.engine,first);
    assert.equal(feed(67,0).hrCandidateBpm,78);
    feed(100,13);
    assert.equal(feed(134,13).rrCandidateRate,15);
    assert.notEqual(c.engine,first);
    assert.equal(feeds,2);
    assert.equal(torsoFeeds,5);
    assert.equal(resets,0);
    assert.equal(feed(167,0).hrCandidateBpm,undefined);
    assert.equal(c.setCaptureQuality({face:{detected:false}}),false);
    assert.equal(resets,1);
});

test('local JSON includes all 6003 evicted gaze points in order, never alters server data, discloses recovery loss',async()=>{
    const source=Array.from({length:36003},(_,i)=>({t:i,x:i%100,valid:i%4!==0}));
    const session={ids:{session:'A'},eyeTracking:source.slice()};
    for(let i=0;i<3;i++) archiveGazePrefix(session,session.eyeTracking.splice(0,2001));
    const result=JSON.parse(await localSessionBlob(session).text());
    assert.deepEqual(result.eyeTracking,source);
    assert.equal(result.localGazeExport.archived,6003);
    assert.equal(result.localGazeExport.partial,false);
    assert.equal(session.eyeTracking.length,30000);
    assert.equal(session.localGazeExport,undefined);
    const restored={...session,eyeTracking:session.eyeTracking.slice(),experimentMeta:{
        checkpointRetention:{eyeTracking:{sourceWindowEvictedCount:6003}}}};
    const recovery=JSON.parse(await localSessionBlob(restored).text());
    assert.equal(recovery.localGazeExport.missingAtLeast,6003);
    assert.equal(recovery.eyeTracking.length,30000);
});
