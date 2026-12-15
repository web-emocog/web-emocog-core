import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createPassiveViewingTracker, PassiveValidTime, validTimeFrameReasons} from '../../participant-web/js/session-runtime/passive-valid-time.mjs';
import {PhysiologyIntervals} from '../../participant-web/js/session-runtime/physiology-intervals.mjs';
import passive from '../../shared/passive-metrics.js';
import timing from '../../shared/passive-valid-time.js';

function run(fault, legacy=false) {
  const intervals = new PhysiologyIntervals(null,true,true);
  let visualBreaks=0;
  const policy={startMs:0,targetMs:10000};
  const page={gazeHistory:{accumulator:{breakContinuity(){visualBreaks++;}}}};
  const tracker=legacy ? new PassiveValidTime({...policy,onBreak:()=>{visualBreaks++;intervals.breakContinuity();}})
    :createPassiveViewingTracker(policy,{physiologyIntervals:intervals},page);
  const input={frame:{face:{detected:true,status:'optimal'},pose:{status:'stable',yaw:0,pitch:0,roll:0},illumination:{status:'optimal'}},
    segmentation:{isComplete:true,faceVisibility:{isComplete:true}},
    metrics:{analysisFps:20,cameraFps:20},viewport:{width:1200,height:800},definition:{settings:{}}};
  const gaze={correctedX:200,correctedY:200,valid:true};
  for(let t=0;t<10000;t+=50){
    const missing=fault==='once'?t===2250:fault==='control'?false:t%500===250;
    const reasons=validTimeFrameReasons({...input,gaze:missing?null:gaze});
    if(missing&&fault==='mixed')reasons.push('face_missing');
    tracker.observe(t,reasons);
    if(t%500)continue;
    const heart={hrCandidateBpm:72,confidence:.9,hrCandidateMethodVersion:'research.pos_candidate_envelope.v1'};
    const breath=t%1000?{respirationPending:true}:{respirationEstimatedAtMs:t,respirationCadenceMs:1000,
      rrCandidateRate:15,rrCandidateScore:.9,rrCandidateMethodVersion:'research.torso_multiscale_bounded.v1'};
    intervals.record(t,{...heart,...breath},10000,20000,750);
  }
  const trial=tracker.snapshot(10000,true);
  assert.equal(timing.validateResult(trial),true);
  const payload={physiology_intervals:intervals.snapshot(10000)};
  const channel=id=>{
    const {n,observedMs,value}=passive.measurement(payload,id);
    return {n,observedMs,value};
  };
  return {trial,visualBreaks,heart:channel('physiology.hr_candidates_all'),rr:channel('physiology.rr_saved_series')};
}

test('the actual trial setup uses the tested tracker for passive experiments', async()=>{
  const text=await readFile(new URL('../../participant-web/js/web-page/experimental_task-updated.js',import.meta.url),'utf8');
  assert.match(text,/const validTime = createPassiveViewingTracker\(\{[^}]+\}, runtime, state\.runtime\)/);
  assert.match(text,/state\.runtime\.validTimeTrial = validTime/);
});
test('repeated gaze-only loss keeps optical series and leaves the entire exposure ledger unchanged',()=>{
  const old=run('repeated',true), next=run('repeated');
  assert.deepEqual(next.trial,old.trial);
  assert.equal(next.trial.acceptedMs,0);
  assert.deepEqual([old.heart.observedMs,old.rr.observedMs],[0,0]);
  assert.deepEqual(next.heart,{n:20,observedMs:9500,value:72});
  assert.deepEqual(next.rr,{n:10,observedMs:9000,value:15});
  assert.equal(next.visualBreaks,20);
});
test('healthy input and mixed failures behave identically; isolated gaze loss never restores exposure time',()=>{
  for(const mode of ['control','mixed'])assert.deepEqual(run(mode),run(mode,true));
  assert.deepEqual(run('once').trial,run('once',true).trial);
  assert.equal(run('once').heart.observedMs,9500);
  assert.equal(run('once').rr.observedMs,9000);
});
test('a change from gaze-only to another failure and a real observation gap both break optical continuity',()=>{
  let cuts=0;
  const tracker=createPassiveViewingTracker({startMs:0,targetMs:5000},
    {physiologyIntervals:{breakContinuity(){cuts++;}}},{});
  tracker.observe(0,[]);tracker.observe(50,['protocol_qc_gazeValid']);
  assert.equal(cuts,0);
  tracker.observe(100,['protocol_qc_gazeValid','face_missing']);
  assert.equal(cuts,1);
  tracker.observe(150,[]);tracker.observe(450,[]);
  assert.equal(cuts,2);
});

test('off-screen is tracked but never credited as viewing or a reason to reset optical history', () => {
  const input = {
    frame: { face: { detected: true }, pose: { status: 'stable', yaw: 0, pitch: 0, roll: 0 },
      illumination: { status: 'optimal' } },
    segmentation: { isComplete: true, faceVisibility: { isComplete: true } },
    viewport: { width: 1000, height: 500 }
  };
  const gaze = { valid: true, correctedX: 200, correctedY: 310, onScreen: true };
  const reasons = changes => validTimeFrameReasons({ ...input, gaze: { ...gaze, ...changes } });
  assert.deepEqual(reasons({}), []);
  assert.deepEqual(reasons({ valid: false }), ['protocol_qc_gazeValid']);
  const outside = reasons({ correctedX: 1060, onScreen: false, displayX: 900 });
  assert.deepEqual(outside, ['gaze_off_screen']);
  for (const change of [{ onScreen: false }, { correctedX: -1 }, { correctedY: 501 }]) {
    assert.deepEqual(reasons(change), outside);
  }
  let opticalBreaks = 0, visualBreaks = 0;
  const tracker = createPassiveViewingTracker({ startMs: 0, targetMs: 5000 },
    { physiologyIntervals: { breakContinuity() { opticalBreaks++; } } },
    { gazeHistory: { accumulator: { breakContinuity() { visualBreaks++; } } } });
  const stored = [];
  for (let t = 0; t <= 7000; t += 50) {
    tracker.deferGaze(t, sample => stored.push(sample), t);
    tracker.observe(t, t < 2000 ? outside : []);
    if (t === 1000) assert.equal(tracker.canAcquireWithoutGaze(t, t), true);
    if (t === 2000) assert.equal(tracker.acceptedMs(t), 0);
  }
  const result = tracker.snapshot(7000, true);
  assert.equal(result.acceptedMs, 5000);
  assert.deepEqual(result.excludedSegments, [{ startMs: 0, endMs: 2000, reasons: outside }]);
  assert.equal(stored[0], 2000);
  assert.equal(visualBreaks, 1);
  assert.equal(opticalBreaks, 0);
});
