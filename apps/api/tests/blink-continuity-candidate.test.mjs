import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {buildAttentionMetrics,liveBlinkSnapshot} from '../../participant-web/js/gaze-tracker/attention-metrics.js';
import {buildAggregatesPayload} from '../../participant-web/js/unified-aggregates-new.js';
const {validateSessionFeaturePayload}=createRequire(import.meta.url)('../security/payload-policy');
const candidate={continuousBlinks:true};
const compute=eyeSignals=>buildAttentionMetrics({eyeSignals},candidate);
const summary=rows=>compute(rows).global.blinkDynamics;
const at=(t,c=t>=1000&&t<1200)=>{
  const ear=c ? .08 : .3;
  return {t,leftEAR:ear,rightEAR:ear,earAvg:ear,phase:'cognitive_stimulus',trialId:1,blockId:'ab'};
};
const regular=hz=>Array.from({length:hz*3+1},(_,i)=>at(Math.round(i*1000/hz)));
test('first opening defines the endpoint across aligned rates; two confirmations still required',()=>{
  for(const hz of [10,15,20,25,30,40,50,60]){
    const rows=regular(hz), b=summary(rows);
    assert.equal(b.blinkCount,1);assert.equal(b.bilateralBlinkCount,1);
    assert.equal(b.blinks[0].durationMs,200);
    assert.equal(b.blinks[0].endMs,1200);
    assert.equal(summary(rows.filter(r=>r.t<=1200)).blinkCount,0);
    const partial=rows.filter(r=>r.t<=1200);partial.push(partial.at(-1));
    assert.equal(summary(partial).blinkCount,0);
  }
});
test('irregular timing uses the first sustained opening, including its amplitude',()=>{
  const rows=regular(20).filter(r=>r.t<1000);
  rows.push(...[1001,1024,1060,1117,1159,1198,1222,1278].map(t=>at(t,t!==1117&&t<1222)));
  rows.at(-1).leftEAR=.36; rows.at(-1).rightEAR=.36;
  const [b]=summary(rows).blinks;
  assert.equal(b.durationMs,221); assert.equal(b.endMs,1222);
  assert.equal(b.postOpenRelative,1);
});
test('continuous exposure is independent of trial, attempt and stimulus labels',()=>{
  const rows=regular(20);
  const split=rows.map(s=>({...s,trialId:Math.floor(s.t/550),attempt:s.t>=1100?2:1,presentationId:'p'+Math.floor(s.t/450)}));
  const before=summary(rows),after=summary(split);
  assert.equal(before.blinkObservedMs,2500);
  for(const k of ['blinkCount','bilateralBlinkCount','bilateralEyeObservedMs','blinkRatePerMin','blinkObservedMs'])
    assert.equal(before[k],after[k]);
  assert.equal(liveBlinkSnapshot(split,3000,candidate).bilateralBlinkCount,1);
});
test('recorded invalid point and physical gaps both interrupt a closure and the denominator',()=>{
  const rows=regular(20);
  const invalid=rows.map(r=>r.t===1100?{...r,valid:false}:r);
  const missing=rows.map(r=>r.t===1100?{...r,leftEAR:null,rightEAR:null,earAvg:null}:r);
  const gap=rows.filter(r=>r.t<=1050||r.t>=1400);
  for(const row of [invalid,missing,gap]){
    assert.equal(summary(row).blinkCount,0);
    assert.ok(summary(row).blinkObservedMs<2500);
  }
  assert.equal(summary(invalid).blinkObservedMs,1900);
  assert.equal(summary(gap).blinkObservedMs,1650);
});
test('a closure already underway at first usable sample does not qualify as a complete event',()=>{
  assert.equal(summary(regular(20).map(({t})=>at(t,t>=450&&t<=600))).blinkCount,0);
  assert.equal(summary(regular(20).slice(0,9)).blinkRatePerMin,null);
});
test('a group crossing a block edge belongs to global only; subset selection cannot bridge a missing row',()=>{
  const blocks=compute(regular(20).map(r=>({...r,blockId:r.t<1100?'a':'b'})));
  assert.equal(blocks.global.blinkDynamics.blinkCount,1);
  assert.equal(blocks.perBlock.a.blinkDynamics.blinkCount,0);
  assert.equal(blocks.perBlock.b.blinkDynamics.blinkCount,0);
  const filtered=compute(regular(20).map(r=>r.t===1100?{...r,phase:'instruction'}:r));
  assert.equal(filtered.focus.cognitiveStimulus.blinkDynamics.blinkCount,0);
  assert.equal(filtered.focus.cognitiveStimulus.blinkDynamics.blinkObservedMs,2400);
  assert.equal(filtered.global.blinkDynamics.blinkCount,1);
});
test('unilateral and unknown closures never inflate bilateral counts',()=>{
  const one=summary(regular(20).map(r=>({...r,rightEAR:.3})));
  assert.equal(one.unilateralClosureCount,1);assert.equal(one.bilateralBlinkCount,0);
  const partial=summary(regular(20).map(r=>r.t===1050?{...r,rightEAR:null}:r));
  assert.equal(partial.blinkCount,1);assert.equal(partial.bilateralBlinkCount,0);assert.equal(partial.unclassifiedClosureCount,1);
  const avg=summary(regular(20).map(({t,earAvg})=>({t,earAvg})));
  assert.equal(avg.blinkCount,1);assert.equal(avg.bilateralBlinkCount,null);assert.equal(avg.unclassifiedClosureCount,1);
});
test('published method and PERCLOS stay distinct; a compact candidate packet retains its method tag',()=>{
  const eyeSignals=regular(20);
  const original=buildAttentionMetrics({eyeSignals},{continuousBlinks:false}), result=compute(eyeSignals);
  assert.equal(original.version,'2.5.0');
  assert.equal(original.global.blinkDynamics.durationMs.mean,250);
  assert.deepEqual(result.global.perclos,original.global.perclos);
  const p=buildAggregatesPayload({ids:{session:'synthetic-eye-control'}, user:{},
    lifecycle:{schemaVersion:'session_lifecycle.v1',state:'running',status:'in_progress'},
    attentionMetrics:result,blinkSummary:result.global.blinkDynamics,perclosSummary:result.global.perclos},{forIngest:true});
  assert.equal(p.attentionMetrics.version,'2.6.0');
  assert.equal(p.blink_summary.durationMs.mean,200);
  assert.deepEqual(p.blink_summary.bilateralHalfDuration,
    {version:'bilateral_ear_half.v1',count:1,meanMs:200,medianMs:200});
  assert.equal(original.global.blinkDynamics.bilateralHalfDuration,undefined);
  assert.equal(p.blink_summary.blinks,undefined);
  assert.deepEqual(validateSessionFeaturePayload(p),[]);
  for (const patch of [{count:2}, {count:0}, {version:'invalid'}, {meanMs:99999}, {medianMs:null},
    {samples:[1]}, {meanMs:123}]) {
    const bad=structuredClone(p);
    Object.assign(bad.blink_summary.bilateralHalfDuration,patch);
    assert.ok(validateSessionFeaturePayload(bad).some(e=>e.path.includes('bilateralHalfDuration')));
  }
});

test('half amplitude measures the two slopes, not unilateral closures or missing evidence',()=>{
  const ramp = regular(20).map(row=>{
    const ear = ({1000:.24,1050:.18,1100:.06,1150:.18})[row.t] ?? .3;
    return {...row,leftEAR:ear,rightEAR:ear,earAvg:ear};
  });
  const full = summary(ramp);
  assert.equal(full.durationMs.mean,200);
  assert.equal(full.bilateralHalfDuration.meanMs,100);
  assert.equal(summary([...ramp,ramp[1]]).bilateralHalfDuration.count,1);
  for(const rows of [ramp.map(r=>({...r,rightEAR:.3})), ramp.map(r=>r.t===1100?{...r,earAvg:null}:r),
    ramp.filter(r=>r.t<950 || r.t>1200)]) {
    assert.equal(summary(rows).bilateralHalfDuration.count,0);
    assert.equal(summary(rows).bilateralHalfDuration.meanMs,null);
  }
});
