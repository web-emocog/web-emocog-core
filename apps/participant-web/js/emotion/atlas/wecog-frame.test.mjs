import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createWecogRecording, frameQuality } from './wecog-frame.mjs';
import { extractBlendShapes } from '../../precheck-analyzer/face-parser.js';
import {createDirectionalTracker,assessNeutral} from './directional.mjs';

test('direction, capture-time holds, hysteresis and gaps do not turn missing data into events',()=>{
    const update=createDirectionalTracker();
    assert.equal(update('x',0,.2,.1).increase[100],false);
    assert.equal(update('x',100,.2,.1).increase[100],true);
    assert.equal(update('x',150,.08,.1).increase[100],true);
    assert.equal(update('x',200,.06,.1).increase[100],false);
    const negative=update('x',250,-.2,.1);
    assert.equal(negative.increase[0],false); assert.equal(negative.decrease[0],true);
    assert.equal(update('x',300,null,.1).decrease[100],null);
    assert.equal(update('x',350,-.2,.1).decrease[100],false);
    assert.equal(update('x',600,-.2,.1).decrease[100],false);
});

test('exit hysteresis is independent of entry hold, including zero hold',()=>{
    for(const hold of [0,100,200]) {
        const strict=createDirectionalTracker(1,false), hysteresis=createDirectionalTracker(.7,false);
        for(let t=0;t<=200;t+=50) {strict('x',t,.2,.1);hysteresis('x',t,.2,.1);}
        assert.equal(strict('x',250,.08,.1).increase[hold],false);
        assert.equal(hysteresis('x',250,.08,.1).increase[hold],true);
        assert.equal(hysteresis('x',300,.06,.1).increase[hold],false);
    }
});

test('target neutral excludes unrelated channels and reports signed baseline shift',()=>{
    const samples=Array.from({length:100},(_,i)=>({timestampMs:i*50,sensitivity:[
        {channel:'target',exceeds:false,delta:.01,threshold:.1},
        {channel:'other',exceeds:true,delta:-.3,threshold:.1}]}));
    const target=assessNeutral(samples,['target'],0,5000,20);
    assert.equal(target.status,'consistent');
    assert.equal(target.channels.target.medianDelta,.01);
    assert.ok(Math.abs(target.channels.target.signedShiftToThreshold-.1)<1e-12);
    assert.equal(assessNeutral(samples,['target','other'],0,5000,20).status,'baseline_mismatch');
    assert.throws(()=>createWecogRecording(catalog,{...options,targetChannels:['unknown']}));
});

test('independent initial neutral distinguishes mismatch from missing data without modifying samples',()=>{
    const samples=Array.from({length:100},(_,i)=>({timestampMs:i*50,
        sensitivity:[{channel:'x',exceeds:true}]}));
    const before=JSON.stringify(samples);
    assert.equal(assessNeutral(samples,['x'],0,4999,20).status,'collecting');
    assert.equal(assessNeutral(samples,['x'],0,5000,20).status,'baseline_mismatch');
    assert.equal(assessNeutral([],['x'],0,5000,20).status,'insufficient_data');
    assert.equal(JSON.stringify(samples),before);
});

const catalog = JSON.parse(await readFile(new URL('./catalog.json', import.meta.url),'utf8'));
const options = {participantId:'P-test', blockId:'B-test', inputMirrored:false, enabledZones:['mouth_left','mouth_right']};
const modelFrame = (timestamp, smile = .23) => ({
    timestamp, frameSize:{width:640,height:480}, face:{detected:true,status:'optimal'},
    illumination:{status:'optimal'}, pose:{status:'stable',isTilted:false,yaw:0,pitch:0,roll:0},
    landmarks:Array.from({length:478},(_,i)=>({x:0.2 + 0.6*((i*31)%478)/478,y:0.2+0.6*((i*7)%478)/478})),
    blendShapes:Object.fromEntries(catalog.channels.map(c=>[c.name,c.name === 'mouthSmileLeft' ? smile : .1])),
    pixels:'MUST_NOT_BE_EXPORTED',
});

test('actual WECog frame contract: neutral → calibrated, sided expression → local export without mesh', () => {
    const recording = createWecogRecording(catalog, options);
    assert.equal(recording.startTask(0),false);
    for(let t=0;t<5000;t+=50) recording.observe(modelFrame(t),true,{visible:true,now:t+10});
    assert.equal(recording.startTask(5000),true);
    recording.observe(modelFrame(5000,.73),true,{visible:true,now:5010});
    recording.observe(modelFrame(5050,.73),false,{visible:true,now:5060});
    recording.stop('operator', 5090);
    const lines = recording.exportLines();
    assert.doesNotMatch(lines.join(''), /MUST_NOT_BE_EXPORTED|"landmarks"|"pixels"/);
    const header = JSON.parse(lines[0]), valid = JSON.parse(lines.at(-2)), invalid = JSON.parse(lines.at(-1));
    assert.equal(header.taskStartMs,5000); assert.equal(header.stopMs,5090);
    assert.equal(header.calibration.frozen,true); assert.equal(header.frameCount,102);
    assert.equal(valid.raw.mouthSmileLeft,.73);
    assert.ok(Math.abs(valid.observations.find(o=>o.channel==='mouthSmileLeft').delta-.5)<1e-9);
    assert.equal(valid.observations.find(o=>o.channel==='mouthSmileRight').delta,0);
    assert.equal(invalid.status,'insufficient_data');
    assert.ok(invalid.captureReasons.includes('segmentation_incomplete_or_stale'));
    assert.equal(recording.status(5110).latestBoxes,null);
});

test('unavailable position, illumination, pose, page and stale detection have explicit reasons', () => {
    const f = modelFrame(50);
    assert.deepEqual(frameQuality(f,true,true,51),[]);
    const reasons = frameQuality({...f, pose:{},illumination:{},face:{}},false,false,1280);
    for (const code of ['segmentation_incomplete_or_stale','page_hidden','face_missing','lighting','head_pose','timestamp_or_stale_frame'])
        assert.ok(reasons.includes(code));
});

test('stopped block ignores later frames, including new participant/session',()=>{
    const recording = createWecogRecording(catalog,options);
    recording.observe(modelFrame(0),true,{visible:true,now:1});
    recording.stop('camera_or_session_ended');
    recording.observe(modelFrame(50),true,{visible:true,now:55});
    assert.equal(recording.status(60).count,1);
    assert.equal(JSON.parse(recording.exportLines()[0]).stopReason,'camera_or_session_ended');
});

test('actual task interval is represented even during a complete tracking outage',()=>{
    const recording = createWecogRecording(catalog,{...options,neutralStartMs:20});
    recording.observe(modelFrame(0),true,{visible:true,now:30});  // pre-button capture
    for(let t=20;t<5020;t+=50) recording.observe(modelFrame(t),true,{visible:true,now:t+5});
    assert.equal(recording.startTask(5020),true);
    recording.observe(modelFrame(5000),true,{visible:true,now:5025}); // in-flight neutral frame
    recording.stop('operator',7020);
    const rows=recording.exportLines().map(JSON.parse);
    assert.deepEqual([rows[0].neutralStartMs,rows[0].taskStartMs,rows[0].stopMs],[20,5020,7020]);
    assert.equal(rows.length,101); // The late capture belongs to an already recorded sampling slot.
    assert.ok(rows.slice(1).every(row=>row.phase==='neutral'));
});

test('all required channels must have a baseline; an available opposite side is insufficient', () => {
    const recording = createWecogRecording(catalog,options);
    for(let t=0;t<5000;t+=50) {
        const frame=modelFrame(t); delete frame.blendShapes.mouthSmileRight;
        recording.observe(frame,true,{visible:true,now:t+1});
    }
    const ready=recording.status(5000).ready;
    assert.equal(ready.readyAny,true);
    assert.equal(ready.readyRequired,false);
    assert.equal(recording.startTask(5000),false);
    assert.ok(ready.channels.mouthSmileRight.reasons.includes('neutral_count'));
});

test('fixed capture slots retain at most one source frame and do not fabricate missed samples', () => {
    const recording=createWecogRecording(catalog,{...options,neutralStartMs:0,expectedFps:20});
    for(let t=0;t<1000;t+=10) recording.observe(modelFrame(t),true,{visible:true,now:t+1});
    assert.equal(recording.status(1000).count,20);
    recording.observe(modelFrame(2000),true,{visible:true,now:2001});
    assert.equal(recording.status(2001).count,21);
    recording.stop('operator',2002);
    const header=JSON.parse(recording.exportLines()[0]);
    assert.equal(header.samplingMethod,'capture-time-slots.v1');
    assert.equal(header.integrationBaseCommit,'6a9f73e');
    assert.ok(header.model.sha256);
});

test('slow stream can use an explicitly longer neutral window; negative delta is retained', () => {
    const recording=createWecogRecording(catalog,{...options,expectedFps:5,neutralDurationMs:10000});
    for(let t=0;t<=10000;t+=250) recording.observe(modelFrame(t,.5),true,{visible:true,now:t+1});
    assert.equal(recording.startTask(10001),true);
    recording.observe(modelFrame(10250,.1),true,{visible:true,now:10251});
    const sample=recording.status(10252).observations.find(o=>o.channel==='mouthSmileLeft');
    assert.ok(Math.abs(sample.delta+.4)<1e-9);
    recording.stop('operator',10253);
    assert.equal(recording.series('mouthSmileLeft').at(-1).delta,sample.delta);
});

test('failed calibration stops after bounded time and remains downloadable', () => {
    const recording=createWecogRecording(catalog,options);
    for(let t=0;t<=31000;t+=100) recording.observe(modelFrame(t),false,{visible:true,now:t+1});
    assert.equal(recording.status(31000).stopReason,'neutral_timeout');
    assert.ok(recording.exportLines().length>1);
});

test('a stalled camera cannot leave neutral collection waiting indefinitely', () => {
    const recording=createWecogRecording(catalog,{...options,neutralStartMs:100});
    assert.equal(recording.status(30100).stopReason,'neutral_timeout');
    assert.equal(JSON.parse(recording.exportLines()[0]).frameCount,0);
});

test('SDK precision is diagnostic only; zeros, missing values and constant channels remain distinct', () => {
    const scores=extractBlendShapes({faceBlendshapes:[{categories:[
        {categoryName:'mouthSmileLeft',score:0.0000123456789},
        {categoryName:'mouthSmileRight',score:0},
        {categoryName:'cheekPuff',score:NaN},
    ]}]});
    assert.equal(scores.mouthSmileLeft,0);
    assert.equal(scores.sdkRaw.mouthSmileLeft,0.0000123456789);
    assert.equal(scores.sdkRaw.mouthSmileRight,0);
    assert.equal(scores.sdkRaw.cheekPuff,null);
    assert.equal({...scores}.sdkRaw,undefined);
    assert.doesNotMatch(JSON.stringify(scores),/sdkRaw/);
    const r=createWecogRecording(catalog,options);
    for(let t=0;t<5000;t+=50) r.observe(modelFrame(t),true,{visible:true,now:t+1});
    assert.equal(r.startTask(5000),true);
    for(let t=5000;t<=5050;t+=50) r.observe({...modelFrame(t),blendShapes:scores},true,{visible:true,now:t+1});
    r.stop('operator',5100);
    const rows=r.exportLines().map(JSON.parse), last=rows.at(-1);
    assert.equal(last.raw.mouthSmileLeft,0);
    assert.equal(last.sdkRaw.mouthSmileLeft,0.0000123456789);
    assert.equal(last.sdkRaw.mouthPucker,null);
    assert.deepEqual(rows[0].responseStats.mouthSmileRight,{valid:2,missing:0,min:0,max:0});
    assert.equal(rows[0].responseStats.mouthFrownLeft.missing,2);
});

test('guided steps use actual prompt times and stop without fabricating delayed prompts', () => {
    const make=()=>{
        const r=createWecogRecording(catalog,{...options,taskSteps:[
            {label:'neutral',durationMs:5000},{label:'smile',durationMs:5000}]});
        for(let t=0;t<5000;t+=50) r.observe(modelFrame(t),true,{visible:true,now:t+1});
        assert.equal(r.startTask(5000),true);
        return r;
    };
    const r=make();
    r.advanceTask(10200);
    r.observe(modelFrame(10100),true,{visible:true,now:10201});
    r.observe(modelFrame(10250),true,{visible:true,now:10260});
    r.advanceTask(15200);
    const rows=r.exportLines().map(JSON.parse);
    assert.equal(rows[0].stopReason,'guided_task_complete');
    assert.deepEqual(rows[0].actionEvents.map(e=>e.timestampMs),[5000,10200]);
    assert.equal(rows.at(-2).instructionIndex,0);
    assert.equal(rows.at(-1).instructionIndex,1);
    const delayed=make(); delayed.advanceTask(12500);
    assert.equal(delayed.status(12500).stopReason,'guided_timer_delayed');
    assert.equal(JSON.parse(delayed.exportLines()[0]).actionEvents.length,1);
    const hidden=make(); hidden.advanceTask(6000,false);
    assert.equal(hidden.status(6000).stopReason,'guided_task_hidden');
});

test('precise neutral thresholds preserve tiny signed changes, freeze baseline and abstain on QC loss',()=>{
    const r=createWecogRecording(catalog,{...options,sensitivityK:3,sensitivityFloor:0.0001,
        sensitivityByChannel:{mouthSmileRight:{k:2,floor:.02}}});
    const frame=(t,v)=>{
        const f=modelFrame(t,0.2);
        Object.defineProperty(f.blendShapes,'sdkRaw',{value:{...f.blendShapes,mouthSmileLeft:v}});
        return f;
    };
    for(let t=0;t<5000;t+=50) r.observe(frame(t,.20001),true,{visible:true,now:t+1});
    assert.equal(r.startTask(5000),true);
    r.observe(frame(5000,.20021),true,{visible:true,now:5001});
    let c=r.status(5001).sensitivity.find(o=>o.channel==='mouthSmileLeft');
    assert.equal(c.baseline,.20001); assert.equal(c.threshold,.0001);
    assert.equal(r.status(5001).sensitivity.find(o=>o.channel==='mouthSmileRight').threshold,.02);
    assert.ok(Math.abs(c.delta-.0002)<1e-12); assert.equal(c.exceeds,true);
    assert.equal(r.status(5001).observations.find(o=>o.channel==='mouthSmileLeft').delta,0);
    r.observe(frame(5050,.19981),true,{visible:true,now:5051});
    c=r.status(5051).sensitivity.find(o=>o.channel==='mouthSmileLeft');
    assert.equal(c.baseline,.20001); assert.ok(c.delta<0); assert.equal(c.exceeds,true);
    r.observe(frame(5100,.9),false,{visible:true,now:5101});
    c=r.status(5101).sensitivity.find(o=>o.channel==='mouthSmileLeft');
    assert.equal(c.exceeds,null); assert.equal(c.delta,null);
});
