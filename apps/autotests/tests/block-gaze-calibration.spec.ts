import { test, expect } from '@playwright/test';
import { landmarksForGaze } from '../../api/tests/fixtures/gaze-topology';

const builderUrl = '/apps/web/researcher.html?analyticsPreview=1';
const participantUrl = '/apps/participant-web/mvp_with_precheck_1-updated.html';

test('step 3 keeps the optional gaze toggle across re-open, undo and draft save', async ({ page }) => {
  await page.goto(builderUrl + '#/overview');
  await page.evaluate(() => {
    localStorage.setItem('emocog_my_experiments', JSON.stringify([{
      id: 'gaze-checks', status: 'draft', savedStep: 2, blocks: [],
      updatedAt: '2026-12-08T12:00:00Z', metadata: { title: 'Calibration' }
    }]));
  });
  await page.goto(builderUrl + '#/experiments/edit/gaze-checks');
  const option = page.locator('#additionalGazeCalibration');
  await expect(option).not.toBeChecked();
  await expect(option).toHaveAccessibleName(/Добавить дополнительные калибровки|Add extra gaze calibrations/);
  await expect(option).toHaveAccessibleDescription(/рекомендуется для глазодвигательных исследований|recommended for eye movement studies/i);
  await option.check();
  await page.locator('#undoProtocolBtn').click();
  await expect(option).not.toBeChecked();
  await option.check();
  await page.reload();
  await expect(option).toBeChecked();
  await page.locator('#saveDraftGlobalBtn').click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('emocog_my_experiments') || '[]')
    .find((entry: any) => entry.id === 'gaze-checks')?.metadata?.additionalGazeCalibration)).toBe(true);
  await page.reload();
  await expect(option).toBeChecked();
  await option.uncheck();
  await page.reload();
  await expect(option).not.toBeChecked();
});

for (const type of ['passive', 'cognitive_task']) test(`${type} waits for nine accepted clicks and independent validation without resetting gaze QC`, async ({ page }) => {
  test.setTimeout(150_000);
  await page.clock.install({ time: new Date('2026-12-08T12:00:00Z') });
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({ status: 401, json: {} }));
  await page.goto(participantUrl);
  await page.bringToFront();
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.sessionRuntime);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
  await page.evaluate(async ({ landmarks, type }) => {
    const w = window as any, s = w.__WECOG_STATE__, r = s.runtime.sessionRuntime;
    await w.GazeTrackerReady;
    s.sessionData.precheck = { pass_fail: true, timestamp: Date.now() };
    w.checkedAt = s.sessionData.precheck.timestamp;
    r.policyShown = true;
    r.saveCheckpoint = async () => true;
    r.startContinuousModules = async () => true;
    r.isAnalysisRunning = () => true;
    s.runtime.localAnalyzer = {};
    if (type === 'passive') {
      // The incumbent sees the same held-out capture stamps as the new oracle.
      // Use a perfect incumbent so a tie cannot replace the active calibration.
      const { getContentViewport } = await import(new URL('js/gaze-tracker/viewport-coordinates.mjs', location.href).href);
      s.runtime.acceptedGazeGeometry = { ...getContentViewport(), dpr: devicePixelRatio };
      w.previousTracker = s.runtime.gazeTracker = {
        isCalibrated: () => true, updateScreenSize() {}, resetSmoothingState() {}, reset() { w.incumbentDisposed = true; },
        predict(_landmarks: unknown, { timestamp }: { timestamp: number }) {
          const rect = document.getElementById('fullscreenCalibPoint')!.getBoundingClientRect();
          const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
          return { rawX: x, rawY: y, correctedX: x, correctedY: y, frameTimestamp: timestamp, valid: true };
        },
      };
      const { acceptReference } = await import(new URL('js/gaze-tracker/head-alignment.mjs?v=20261216-oval1',location.href).href);
      acceptReference(w.previousTracker,Array(9).fill({x:.45,y:.48,w:.32,h:.44,eyeX:.45,eyeY:.425,yaw:2,pitch:1,roll:0,aspect:4/3}));
    }
    w.qcPaused = 0;
    w.qcReset = 0;
    s.runtime.qcMetrics = {
      pauseGazeAvailability: () => { w.qcPaused++; }, resetGazeAvailability: () => { w.qcReset++; },
      setValidationData() {}, getSummary: () => ({}), isRunning: () => false,
    };
    w.captureTimer = setInterval(() => {
      s.runtime.lastPrecheckResult = { timestamp: performance.now(), landmarks,
        face: {detected:true,bbox:{x:.2,y:.2,width:.6,height:.65}},frameSize:{width:640,height:480},eyes: { bothOpen: !w.rejectFrames },
        pose: { status: 'stable', yaw: 0, pitch: 0, roll: 0 } };
    }, 33);
    s.runtime.invitationProtocolDefinition = {
      version: 'v2.0-scheduled-gaze', settings: { additionalGazeCalibration: true },
      blocks: [
        { id: 'first-instruction', type: 'instruction', content: { title: 'Start first task', text: 'First task instructions.' } },
        { id: 'first', type: 'passive', content: { useFixation: false, slideDuration: 1000,
          trials: [{ stimulusId: 'std_simple_black_square', duration: 1000 }] } },
        ...(type === 'passive' ? [{ id: 'view-instruction', type: 'instruction',
          content: { title: 'Next task instructions', text: 'Next task instructions.' } }] : []),
        type === 'passive'
        ? { id: 'view', type, content: { useFixation: false, slideDuration: 10000,
          trials: [{ stimulusId: 'std_simple_black_square', duration: 10000 }] } }
        : { id: 'view', type, taskType: 'simple_rt', blockConfig: { useFixation: false },
          trials: [{ stimulusId: 'std_simple_black_square', duration: 10000, action: 'Space' }] }],
    };
    const { loadAndStartCognitiveTask } = await import(new URL(
      'js/web-page/experimental_task-updated.js?v=20261216-oval1', location.href).href);
    await loadAndStartCognitiveTask({ protocol: s.runtime.invitationProtocolDefinition, autoFinishSession: false });
  }, { landmarks: landmarksForGaze(0, 0), type });
  const start = page.locator('#cogStartBtn');
  await expect(page.locator('#cogText')).toContainText('First task instructions.');
  await expect(page.locator('#calibrationIntro')).not.toBeVisible();
  await expect(start).toBeEnabled();
  await start.evaluate((button: HTMLElement) => button.click());
  await page.clock.runFor(4500);
  await expect(page.locator('[data-session-modal-action]')).toBeVisible();
  await page.locator('[data-session-modal-action]').evaluate((button: HTMLElement) => button.click());
  await expect(page.locator('#calibrationIntro')).toBeVisible();
  await expect(page.getByText('Next task instructions.', { exact: true })).not.toBeVisible();
  await expect(page.locator('#calibrationIntroText')).toContainText(/девяти.*один раз|nine.*once/);
  await page.locator('#calibrationIntroStartBtn').evaluate((button: HTMLElement) => button.click());
  const point = page.locator('#fullscreenCalibPoint');
  await expect(page.locator('#calibProgressText')).toContainText('(0/1)');
  await page.evaluate(() => { (window as any).rejectFrames = true; });
  await point.evaluate((element: HTMLElement) => element.click());
  await page.clock.runFor(2200);
  await expect(page.locator('#calibProgressText')).toContainText(/1\s+.*9\s+\(0\/1\)/);
  await page.evaluate(() => { (window as any).rejectFrames = false; });
  const targets = new Set<string>();
  for (let i = 0; i < 9; i++) {
    const target = await point.evaluate((element: HTMLElement) => {
      const target = element.style.left + ':' + element.style.top;
      element.click(); element.click(); // An extra click during capture cannot advance another point.
      return target;
    });
    targets.add(target);
    await page.clock.runFor(1200);
  }
  expect(targets.size).toBe(9);
  await page.clock.runFor(1600);
  await expect(page.locator('#validationIntro')).toBeVisible();
  const before = await page.evaluate(() => {
    const w = window as any, s = w.__WECOG_STATE__;
    return { fitted: s.runtime.gazeTracker.isCalibrated(), points: s.runtime.gazeTracker.getStatus().calibrationPoints,
      paused: w.qcPaused, measuredBlock: s.runtime.sessionRuntime.getCurrentBlock(),
      done: s.sessionData.completedBlockGazeCalibrations || [],
      attempts: s.sessionData.events.filter((e: any) => e.type === 'session_block_attempt_start').length };
  });
  expect(before).toEqual({ fitted: true, points: 9, paused: 1, measuredBlock: null, done: [], attempts: 1 });
  await page.evaluate(() => {
    const w = window as any, s = w.__WECOG_STATE__;
    clearInterval(w.captureTimer);
    w.challengerTracker = s.runtime.gazeTracker;
    // Synthetic validation oracle for sequencing only, not a test of accuracy.
    Object.defineProperty(s.runtime, 'currentGazePrediction', { configurable: true, set() {}, get() {
      const rect = document.getElementById('fullscreenCalibPoint')!.getBoundingClientRect();
      const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
      const stamp = Math.floor(performance.now() / 67) * 67;
      return { rawX: x, rawY: y, correctedX: x, correctedY: y,
        frameTimestamp: stamp, timestamp: Date.now() - (performance.now() - stamp), valid: true };
    } });
    if (w.previousTracker) w.previousCaptureTimer = setInterval(() => {
      const stamp = Math.floor(performance.now() / 67) * 67;
      s.runtime.observePreviousCalibrationFrame?.({ timestamp: stamp, landmarks: [] },
        {width: innerWidth, height: innerHeight});
    }, 67);
    document.getElementById('validationIntroStartBtn')!.click();
  });
  const check = await page.evaluate(() => {
    const w=window as any, d=w.__WECOG_STATE__.sessionData;
    const start=d.events.find((e:any)=>e.type==='validation_start');
    return [d.precheck.timestamp===w.checkedAt, d.events.find((e:any)=>e.type==='calibration_targeted_start').trialId,
      start.correctionPointCount,start.benchmarkPointCount];
  });
  expect(check).toEqual([true,null,type==='passive'?0:9,5]);
  await page.clock.runFor(type==='passive'?18000:46000);
  const validation = await page.evaluate(() => {
    const result = (window as any).__WECOG_STATE__.sessionData.gazeValidation;
    return { passed: result?.passed, coverage: result?.coverage, technicalError: result?.technicalError };
  });
  expect(validation, JSON.stringify(validation)).toMatchObject({ passed: true });
  await expect(page.locator('#continueAfterValidationBtn')).toBeVisible();
  const reference = await page.evaluate(async () => {
    const { referenceFor } = await import(new URL('js/gaze-tracker/head-alignment.mjs?v=20261216-oval1',location.href).href);
    const { getHeadPoseGuideSnapshot } = await import(new URL('js/gaze-tracker/head-pose-guide.js?v=20261216-oval1',location.href).href);
    return { selected:referenceFor((window as any).__WECOG_STATE__.runtime.gazeTracker), hint:getHeadPoseGuideSnapshot().reference };
  });
  if (type !== 'passive') {
    // The outline is measured by subtracting normalized coordinates (e.g. .8 - .2).
    expect(reference.selected.w).toBeCloseTo(.6, 12);
    expect(reference.selected.h).toBeCloseTo(.65, 12);
  }
  else expect(reference.selected).toMatchObject({w:.32,h:.44,yaw:2}); // Incumbent won.
  expect(reference.hint).toMatchObject({centerX:reference.selected.x,centerY:reference.selected.y,
    width:reference.selected.w,height:reference.selected.h,yaw:reference.selected.yaw});
  await page.locator('#continueAfterValidationBtn').evaluate((button: HTMLElement) => button.click());
  await page.clock.runFor(100);
  if (type === 'passive') await expect(page.locator('#cogText')).toContainText('Next task instructions.');
  await expect(start).toBeVisible();
  await expect(start).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__WECOG_STATE__.runtime.sessionRuntime.getCurrentBlock())).toBeNull();
  await start.evaluate((button: HTMLElement) => button.click());
  await page.clock.runFor(1000);
  const after = await page.evaluate(async () => {
    const w = window as any, s = w.__WECOG_STATE__, r = s.runtime.sessionRuntime;
    clearInterval(w.previousCaptureTimer);
    const skipped = await r.ensureGazeCalibration({ scheduledBlock: { id: 'view', type: 'cognitive_task' } });
    const { buildAggregatesPayload } = await import(new URL('js/unified-aggregates-new.js?v=20261214-return3', location.href).href);
    return { done: s.sessionData.completedBlockGazeCalibrations, reset: w.qcReset, block: r.getCurrentBlock()?.blockId,
      skipped, phase: s.runtime.currentPhase,
      incumbentKept: !!w.previousTracker && !w.incumbentDisposed && s.runtime.gazeTracker === w.previousTracker,
      challengerDisposed: !w.challengerTracker.isCalibrated(), observerReleased: !s.runtime.observePreviousCalibrationFrame,
      extraWireField: 'completedBlockGazeCalibrations' in buildAggregatesPayload(s.sessionData, { forIngest: true }) };
  });
  expect(after).toEqual({ done: ['view'], reset: 0, block: 'view', skipped: true,
    phase: 'cognitive_stimulus', extraWireField: false, incumbentKept: type === 'passive',
    challengerDisposed: type === 'passive', observerReleased: true });
});

test('failed scheduled calibration does not reveal the next instruction and can be retried', async ({ page }) => {
  await page.goto(participantUrl);
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.sessionRuntime);
  await page.evaluate(async () => {
    const w = window as any, s = w.__WECOG_STATE__, r = s.runtime.sessionRuntime;
    r.policyShown = true;
    r.saveCheckpoint = async () => true;
    w.boundaryCalls = [];
    r.ensureGazeCalibration = async ({ scheduledBlock }: any = {}) => {
      if (!scheduledBlock) return true;
      w.boundaryCalls.push(scheduledBlock.id);
      if (w.boundaryCalls.length === 1) throw Error('local_retry_fixture');
      s.sessionData.completedBlockGazeCalibrations = [scheduledBlock.id];
      return true;
    };
    s.runtime.invitationProtocolDefinition = {
      version: 'v2.0-scheduled-gaze', settings: { additionalGazeCalibration: true },
      blocks: [
        { id: 'first', type: 'passive', content: { useFixation: false, slideDuration: 1000,
          trials: [{ stimulusId: 'std_simple_black_square', duration: 1000 }] } },
        { id: 'next-instruction', type: 'instruction', content: { title: 'Second task', text: 'Read this after calibration.' } },
        { id: 'second', type: 'passive', content: { useFixation: false, slideDuration: 1000,
          trials: [{ stimulusId: 'std_simple_black_square', duration: 1000 }] } },
      ]
    };
    const { loadAndStartCognitiveTask } = await import(new URL(
      'js/web-page/experimental_task-updated.js?v=20261216-oval1', location.href).href);
    await loadAndStartCognitiveTask({ protocol: s.runtime.invitationProtocolDefinition, autoFinishSession: false });
  });
  await page.locator('#cogStartBtn').click();
  await page.locator('[data-session-modal-action]').click();
  await expect(page.locator('#cogText')).toContainText(/Инструкция и пробы ещё не начались|instructions and trials have not started/);
  await expect(page.getByText('Read this after calibration.', { exact: true })).not.toBeVisible();
  await page.locator('#cogStartBtn').click();
  await expect(page.locator('#cogText')).toContainText('Read this after calibration.');
  expect(await page.evaluate(() => (window as any).boundaryCalls)).toEqual(['second', 'second']);
});

test('scheduled calibration does not add a gate to non-task blocks or old protocols', async ({ page }) => {
  await page.goto(participantUrl);
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.sessionRuntime);
  const result = await page.evaluate(async () => {
    const s = (window as any).__WECOG_STATE__, r = s.runtime.sessionRuntime;
    let checkpoints = 0;
    r.saveCheckpoint = async () => { checkpoints++; return false; };
    await r.ensureGazeCalibration({ scheduledBlock: { id: 'old', type: 'cognitive_task' } });
    s.runtime.invitationProtocolDefinition = { settings: { additionalGazeCalibration: true } };
    for (const type of ['survey', 'instruction', 'rest', 'audio_test', 'timer']) {
      await r.ensureGazeCalibration({ scheduledBlock: { id: type, type } });
    }
    let refused = false;
    try { await r.ensureGazeCalibration({ scheduledBlock: { id: 'rt', type: 'cognitive_task' } }); }
    catch (_) { refused = true; }
    return { checkpoints, refused, done: s.sessionData.completedBlockGazeCalibrations || [] };
  });
  expect(result).toEqual({ checkpoints: 1, refused: true, done: [] });
});
