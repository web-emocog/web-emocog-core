import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const participantUrl = '/apps/participant-web/mvp_with_precheck_1-updated.html';
test.beforeEach(async ({ page }) => {
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({ status: 401, json: {} }));
  await page.goto(participantUrl);
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.sessionRuntime);
});

test('participant downloads local fixation detail only in the full JSON', async ({page}) => {
  await page.evaluate(async () => {
    const {sessionData, runtime} = (window as any).__WECOG_STATE__;
    const {appendGazeHistory} = await import(new URL('js/session-runtime/gaze-history.mjs?v=20261214-return3', location.href).href);
    sessionData.ids = {session:'local-export', invitationCode:'fixture'};
    sessionData.finalizedPayload = {ids:sessionData.ids, version:'fixture'};
    sessionData.eyeTracking = [];
    for (let i=0; i<501; i++) {
      for (let j=0; j<3; j++) {
        const t=i*300+j*50;
        appendGazeHistory(sessionData, runtime, {t, tRelMs:t, phase:'cognitive_stimulus', blockId:'b', attempt:1,
          trialId:'t', stimulusId:'s', presentationId:'p', stimulusRect:{left:0,top:0,width:500,height:500},
          x:200,y:200,correctedX:200,correctedY:200,valid:true,onScreen:true,screenWidth:1000,screenHeight:1000});
      }
    }
    runtime.gazeHistory.accumulator.breakContinuity();
  });
  for (const aggregates of [false, true]) {
    const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(checked => {
      (document.getElementById('aggregatesOnlyCheckbox') as HTMLInputElement).checked = checked;
      document.getElementById('downloadBtn')!.click();
    }, aggregates)]);
    expect(download.suggestedFilename()).toBe('session_local-export' + (aggregates ? '_aggregates' : '') + '.json');
    const data = JSON.parse(await readFile((await download.path())!, 'utf8'));
    if (aggregates) expect(data).toEqual({ids:{session:'local-export', invitationCode:'fixture'}, version:'fixture'});
    else expect(data.localFixationExport).toMatchObject({exported:501, partial:false});
  }
});

test('recorded 200ms closure survives missing gaze in a rejected valid-time segment', async ({page}) => {
  const values = await page.evaluate(async () => {
    const w=window as any, state=w.__WECOG_STATE__;
    const { buildAttentionMetrics } = await import(new URL('js/gaze-tracker/attention-metrics.js?v=20261214-return3',location.href).href);
    state.flags.isRecording=true;
    state.runtime.validTimeTrial={deferGaze() { throw Error('lids must not use the gaze queue'); }};
    return [15,20,25,30,50,60].map(hz=>{
      state.sessionData.eyeSignals=[];
      for(let i=0;i<=3*hz;i++) {
        const ms=Math.round(i*1000/hz), closed=ms>=1000 && ms<1200;
        const ear=closed ? .08 : .3;
        w.handleEyeSignalUpdate({t:1700000000000+ms,frameTimestamp:ms,leftEAR:ear,rightEAR:ear,earAvg:ear,bothOpen:!closed});
      }
      const rows=state.sessionData.eyeSignals;
      const events=(eyeSignals:any[])=>buildAttentionMetrics({eyeSignals}).global.blinkDynamics.blinks;
      return [rows.length,events(rows.filter((r:any)=>r.bothOpen)).length,events(rows).map((b:any)=>b.durationMs)];
    });
  });
  expect(values).toEqual([15,20,25,30,50,60].map(hz=>[3*hz+1,0,[200]]));
});

test('precheck distinguishes an incomplete chest region from passing face checks', async ({page})=>{
  await page.setViewportSize({width:1280,height:720});
  const check=async (y:number)=>page.evaluate(async y=>{
    const s=(window as any).__WECOG_STATE__;
    document.querySelectorAll('.step').forEach(el=>el.classList.toggle('active',el.id==='step5'));
    document.getElementById('startPrecheckBtn')!.style.display='none';
    s.currentLang='ru';
    s.runtime.successFrames=50;
    s.indicatorsStatus={illumination:'passed',face:'passed',pose:'passed',visibility:'passed'};
    s.runtime.precheckData={face:{detected:true,bbox:{x:.38,y:y-.23,width:.24,height:.38}},
      pose:{status:'stable',yaw:0,pitch:0,roll:0},landmarks:{1:{x:.5,y},10:{x:.5,y:y-.23},152:{x:.5,y:y+.15}}};
    const ui=await import(new URL('js/web-page/precheck-updated.js?v=20261214-return3',location.href).href);
    ui.checkAllIndicators();
    return s.sessionData.precheck.pass_fail;
  },y);
  expect(await check(.64)).toBe(true);
  await expect(page.locator('#startCalibBtn')).toBeEnabled();
  await expect(page.locator('#statusMessage')).toContainText('без измерения дыхания');
  await expect(page.locator('#chestFramingHint')).toContainText('плечи');
  await expect(page.locator('#chestFramingHint')).toBeInViewport({ratio:1});
  expect(await check(.45)).toBe(true);
  await expect(page.locator('#chestFramingHint')).toContainText('в кадре');
  await expect(page.locator('#step5 .precheck-status')).toHaveClass(/success-bg/);
});

async function prepareGuidedTask(page: Page, reaction = false) {
  await page.evaluate(async reaction=>{
    const w=window as any, s=w.__WECOG_STATE__, r=s.runtime.sessionRuntime;
    await w.GazeTrackerReady;
    s.sessionData.startTime=Date.now();
    s.sessionData.ids.session='synthetic-guide-session';
    s.sessionData.precheck={pass_fail:true};
    r.policyShown=true;
    r.saveCheckpoint=async()=>true;
    r.startContinuousModules=async()=>true;
    r.isAnalysisRunning=()=>true;
    s.runtime.localAnalyzer={};
    const tracker=s.runtime.gazeTracker={ isCalibrated:()=>true,updateScreenSize(){},resetSmoothingState(){} };
    const {acceptReference,cameraPose}=await import(new URL('js/gaze-tracker/head-alignment.mjs?v=20261214-return3',location.href).href);
    const frame=(x:number)=>({face:{detected:true,bbox:{x,y:.28,width:.24,height:.37}},timestamp:performance.now(),
      pose:{yaw:0,pitch:0,roll:0},frameSize:{width:640,height:480},landmarks:Array.from({length:468},()=>({x:x+.12,y:.42}))});
    acceptReference(tracker,Array(9).fill(cameraPose(frame(.38))));
    w.timer=setInterval(()=>{
      const live=frame(w.aligned ? .38 : .16);
      for (const i of [33,133,362,263]) live.landmarks[i].x+=w.eyeShift ?? 0;
      s.runtime.lastPrecheckResult=live;
    },33);
    s.runtime.invitationProtocolDefinition={version:'v2.0',blocks:[
      {id:'intro',type:'instruction',content:{text:'Test the guide.'}},
      reaction ? {id:'rt',type:'cognitive_task',taskType:'simple_rt',
        blockConfig:{headGuide:{before:true},responseMode:'keyboard',useFixation:false,randomize:false,rtWindow:3000},
        trials:[{stimulusId:'std_simple_black_square',correctResponse:'Space',duration:3000}]} :
      {id:'view',type:'passive',blockConfig:{headGuide:{before:false,between:false,during:true},useFixation:false,randomize:false},
        trials:[{stimulusId:'std_simple_black_square',duration:1500},{stimulusId:'std_head_alignment',duration:1000},
          {stimulusId:'std_simple_black_square',duration:1500}]}
    ]};
    const task=await import(new URL('js/web-page/experimental_task-updated.js?v=20261214-return3',location.href).href);
    w.cleanup=task.stopCognitiveStimulusPlayback;
    await task.loadAndStartCognitiveTask({protocol:s.runtime.invitationProtocolDefinition,autoFinishSession:false});
  }, reaction);
  await expect(page.locator('#cogText')).toContainText(/овалы|ovals/);
  await expect(page.locator('#cogText')).not.toContainText(/в углу|small guide/);
  await page.locator('#cogStartBtn').click();
  const markers = await page.evaluate(async () => {
    const data = (window as any).__WECOG_STATE__.sessionData;
    const mod = await import(new URL('js/session-runtime/local-gaze-export.mjs?v=20261214-return3',location.href).href);
    const download = JSON.parse(await mod.localSessionBlob(data).text());
    return {count:download.localClockSync?.releasesMs?.length, onWire: !!data.localClockSync};
  });
  expect(markers).toEqual({count:1,onWire:false});
}

test('alignment cannot collect a response or add its delay to reaction time', async ({page})=>{
  await prepareGuidedTask(page, true);
  await expect(page.locator('#wecogHeadGuide')).toHaveAttribute('data-mode','wait');
  await page.keyboard.press('Space');
  await page.waitForTimeout(650);
  const rows=()=>page.evaluate(()=>(window as any).__WECOG_STATE__.sessionData.cognitiveResults);
  expect(await rows()).toHaveLength(0);
  await page.evaluate(()=>{(window as any).aligned=true;});
  await page.waitForFunction(()=>(window as any).__WECOG_STATE__.sessionData.events.some((e:any)=>e.type==='stimulus_on'));
  await expect(page.locator('#wecogHeadGuide')).toHaveCount(0);
  await page.waitForTimeout(180);
  await page.keyboard.press('Space');
  await expect.poll(rows).toHaveLength(1);
  const [result]=await rows();
  expect(result).toMatchObject({response:'Space', correct:true});
  expect(result.rt).toBeGreaterThan(0);
  expect(result.rt).toBeLessThan(650);
  await expect(page.locator('html')).not.toHaveClass(/cognitive-measuring|cognitive-aligning/);
  const after = await page.evaluate(()=>{
    const s=(window as any).__WECOG_STATE__;
    return {context:s.runtime.taskContext, end:s.sessionData.events.find((e:any)=>e.type==='trial_end')};
  });
  expect(after.end.trialId).toBe(result.trialId);
  expect(after.context).toMatchObject({trialId:null,stimulusId:null,presentationId:null});
  await page.evaluate(()=>{const w=window as any; clearInterval(w.timer);w.cleanup();});
});

async function checkScrollLock(page: Page) {
  const y=await page.evaluate(()=>window.scrollY);
  await expect(page.locator('html')).toHaveCSS('overflow-y','hidden');
  await page.mouse.move(160,170);
  await page.mouse.wheel(0,700);
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(200);
  expect(await page.evaluate(()=>window.scrollY)).toBe(y);
}

test('guide gates trials without overlaying the task; only the guide stimulus shows ovals', async ({page})=>{
  await page.setViewportSize({width:1024,height:540});
  await prepareGuidedTask(page);
  const guide=page.locator('#wecogHeadGuide');
  const align=async(value:boolean)=>page.evaluate(value=>{(window as any).aligned=value;},value);
  await expect(guide).toHaveAttribute('data-mode','wait');
  await checkScrollLock(page);
  await page.evaluate(()=>{const w=window as any; w.eyeShift=.035; w.aligned=true;});
  await page.waitForTimeout(650);
  await expect(guide).toHaveAttribute('data-mode','wait');
  await page.evaluate(()=>{(window as any).eyeShift=0;});
  await expect(page.locator('#cogShape')).toBeVisible();
  await expect(guide).toHaveCount(0);
  await expect(page.locator('#calibrationHeadPoseGuide')).toBeHidden();
  const stage = page.locator('#cognitiveStimulusArea');
  const box = await stage.boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.height).toBeGreaterThan(300);
  expect(box!.y + box!.height).toBeLessThanOrEqual(540);
  expect(await page.evaluate(()=>window.scrollY)).toBe(0);
  await align(false);
  await checkScrollLock(page);
  expect(await stage.boundingBox()).toEqual(box);
  await expect(guide).toHaveCount(0);
  await expect(guide).toHaveAttribute('data-mode','wait',{timeout:8000});
  const first = await page.evaluate(()=>{
    const s=(window as any).__WECOG_STATE__.sessionData;
    return {result:s.cognitiveResults[0],on:s.events.find((e:any)=>e.type==='stimulus_on')};
  });
  expect(first.result).toMatchObject({correct:null,responseMode:'none',rt:null,qualityValid:true});
  expect(first.on).toMatchObject({timeout_ms:1500,stimulus_duration_ms:1500});
  await align(true);
  await expect(guide).toHaveAttribute('data-mode','full');
  await align(false);
  await expect(guide).toHaveAttribute('data-mode','wait');
  await align(true);
  await expect(page.locator('#cogShape')).toBeVisible();
  await expect(guide).toHaveCount(0);
  await page.evaluate(()=>{const w=window as any; clearInterval(w.timer);w.cleanup();});
  await expect(guide).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveClass(/cognitive-measuring|cognitive-aligning/);
  await expect(page.locator('html')).not.toHaveCSS('overflow-y','hidden');
  // WebKit still hit-tests the previous compositor frame until the unlocked page paints.
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await page.mouse.wheel(0,700);
  await expect.poll(()=>page.evaluate(()=>window.scrollY)).toBeGreaterThan(0);
});

test('mobile: a frozen frame offers keyboard retry, never starts a trial, and cancels cleanly', async ({page})=>{
  await page.setViewportSize({width:390,height:844});
  await page.clock.install();
  await page.evaluate(async ()=>{
    const w=window as any;
    const {acceptReference,cameraPose,createHeadGuide}=await import(new URL('js/gaze-tracker/head-alignment.mjs?v=20261214-return3',location.href).href);
    const frame={face:{detected:true,bbox:{x:.38,y:.28,width:.24,height:.37}},timestamp:performance.now(),
      pose:{yaw:0,pitch:0,roll:0},frameSize:{width:640,height:480},landmarks:Array.from({length:468},()=>({x:.5,y:.42}))};
    const runtime={gazeTracker:{},lastPrecheckResult:frame};
    acceptReference(runtime.gazeTracker,Array(9).fill(cameraPose(frame)));
    w.guide=createHeadGuide(runtime,'en');
    w.outcome='waiting';
    w.guide.show('wait').then((ok:boolean)=>{w.outcome=ok;});
  });
  await page.clock.fastForward(31000);
  const retry=page.getByRole('button',{name:/click to retry alignment/i});
  await expect(retry).toBeVisible();
  await expect(page.locator('html')).toHaveCSS('overflow-y','hidden');
  await retry.press('Enter');
  await expect(page.locator('#wecogHeadGuide')).toBeVisible();
  expect(await page.evaluate(()=> (window as any).outcome)).toBe('waiting');
  await page.evaluate(()=> (window as any).guide.hide());
  expect(await page.evaluate(()=> (window as any).outcome)).toBe(false);
  await expect(retry).toHaveCount(0);
  await expect(page.locator('html')).not.toHaveCSS('overflow-y','hidden');
});
