import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {AtlasPilotRun} from '../../participant-web/js/emotion/atlas/session-pilot.mjs';
import {validatePilotRecord,PILOT_CHANNELS,captureContext} from '../../participant-web/js/emotion/atlas/pilot-contract.mjs';
import {validAtlasPilot,atlasPilotMode} from '../../shared/atlas-pilot-config.mjs';
const catalog=JSON.parse(await readFile(new URL('../../participant-web/js/emotion/atlas/catalog.json',import.meta.url)));
function fixture(mode='record',store) {
  const records=[];
  return {records,run:new AtlasPilotRun({catalog,store:store??{append:async rs=>{
    for(const r of rs)assert.equal(validatePilotRecord(r),true,JSON.stringify(r));
    records.push(...structuredClone(rs));
  }},sessionId:'session-test',mode,inputMirrored:false,protocolHash:'a'.repeat(64),startMs:0,timeOrigin:1000})};
}
function frame(t,value=0.1) {
  return {timestamp:t,frameSize:{width:640,height:480},face:{detected:true,status:'optimal'},
    illumination:{status:'optimal'},pose:{status:'stable',isTilted:false,yaw:0,pitch:0,roll:0},
    landmarks:Array.from({length:478},(_,i)=>({x:.2+.6*((i*31)%478)/478,y:.2+.6*((i*7)%478)/478})),
    blendShapes:{sdkRaw:Object.fromEntries(catalog.channels.map(c=>[c.name,value]))}};
}
async function neutral(run){
  for(let t=0;t<15000;t+=50){run.observe(frame(t),true,{},t,true);await run.drain();}
  assert.equal(run.ready(15000),true);
  assert.equal(await run.beginTask(15000),true);
}
test('published opt-in is closed and defaults off',()=>{
  assert.equal(atlasPilotMode({}),'off');
  assert.equal(validAtlasPilot({version:'atlas_pilot.v1',mode:'record'}),true);
  for(const v of [null,true,{version:'atlas_pilot.v1',mode:'record',video:true},{version:'v2',mode:'record'}])assert.equal(validAtlasPilot(v),false);
});
test('fixed baseline, capture context, full precision, missingness and hold',async()=>{
  const {run,records}=fixture();await run.initialize();await neutral(run);
  const context={phase:'cognitive_stimulus',blockId:'block-a',trialId:'trial-a',presentationId:'p1',stimulusId:'s1',attempt:1,landmarks:['forbidden']};
  run.observe(frame(14975,.9),true,context,15001,true); // old capture discarded, not task
  for(const t of [15000,15050,15100])run.observe(frame(t,.12),true,context,t,true);
  const bad=frame(15150);bad.blendShapes.sdkRaw.mouthSmileLeft=NaN;
  run.observe(bad,true,context,15150,true);
  await run.stop('test',15200);
  const rows=records.filter(r=>r.type==='sample'&&r.phase==='task');
  assert.equal(rows.length,4);assert.deepEqual(rows[0].context,captureContext(context));
  assert.equal(rows[0].channels[0].baseline,.1);
  assert.ok(Math.abs(rows[0].channels[0].delta-.02)<1e-12);
  assert.equal(rows[0].channels[0].increase,false);assert.equal(rows[2].channels[0].increase,true);
  assert.equal(rows[3].channels[0].absolute,null);assert.equal(rows[3].channels[0].increase,null);
  assert.equal(records.at(-1).channelCoverage[0].valid,3);
  for(const extra of ['landmarks','video','imageData','token'])assert.equal(validatePilotRecord({...rows[0],[extra]:[]}),false);
  const nested=structuredClone(rows[0]);nested.channels[0].image='forbidden';assert.equal(validatePilotRecord(nested),false);
  const count=records.length;run.observe(frame(15300),true,context,15300,true);assert.equal(records.length,count);
  assert.deepEqual(records.find(r=>r.type==='baseline').channels.map(c=>c.channel),PILOT_CHANNELS);
});
test('compute mode keeps metadata only and a new segment requires new neutral',async()=>{
  const {run,records}=fixture('compute');await run.initialize();await neutral(run);
  run.observe(frame(15000),true,{},15000,true);await run.stop('test',15100);
  assert.deepEqual(records.map(r=>r.type),['header','baseline','recording','end']);
  assert.equal(records.find(r=>r.type==='recording').recordedSamples,0);
  const second=fixture('compute').run;
  assert.notEqual(second.identity.segmentId,run.identity.segmentId);assert.equal(second.ready(15000),false);
});
test('record only neutral and captured stimulus context; retain failed QC and repeated trials',async()=>{
  const {run,records}=fixture();await run.initialize();await neutral(run);
  const context={phase:'cognitive_stimulus',blockId:'b',trialId:'t',presentationId:'p:1',stimulusId:'s',attempt:1};
  for(const [i,phase] of ['calibration','validation','cognitive_instruction','final'].entries())
    run.observe(frame(15000+i*50),true,{...context,phase},15000+i*50,true);
  run.observe(frame(15200),true,context,15200,true);
  run.observe(frame(15250),false,{...context,presentationId:'p:2',attempt:2},15250,true);
  run.observe(frame(15300),true,{...context,presentationId:null},15300,true);
  const stopping=run.stop('test',15350);assert.equal(run.stop('again',15400),stopping);await stopping;
  const rows=records.filter(r=>r.type==='sample');
  assert.equal(rows.filter(r=>r.phase==='neutral').length,300);
  assert.deepEqual(rows.filter(r=>r.phase==='task').map(r=>r.context.attempt),[1,2]);
  assert.ok(rows.at(-1).quality.length);assert.equal(rows.at(-1).channels[0].delta,null);
  const diagnostic=records.find(r=>r.type==='recording');
  assert.equal(diagnostic.recordedSamples,302);assert.equal(diagnostic.omittedSamples,5);
  assert.equal(validatePilotRecord({...diagnostic,storage:{...diagnostic.storage,frames:[]}}),false);
  const legacy={...records[0],policyVersion:'atlas-pilot-subset.v1'};assert.equal(validatePilotRecord(legacy),true);
});
test('slow storage bounds queue and reports backpressure without throwing into pipeline',async()=>{
  let release;
  const {run}=fixture('record',{append:()=>new Promise(r=>{release=r;})});
  for(let t=0;t<4000;t+=50)run.observe(frame(t),true,{},t,true);
  assert.equal(run.error,'storage_backpressure');assert.equal(run.queue.length,0);
  release();await run.stop('test',4000);
});
