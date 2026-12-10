import { test, expect } from '@playwright/test';
import { ingestAcknowledgement } from './helpers/ingestAcknowledgement';

const participant = '/apps/participant-web/mvp_with_precheck_1-updated.html';

test.beforeEach(async ({ page }) => {
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({
    headers: { 'Access-Control-Allow-Origin': '*' },
    json: route.request().url().endsWith('/ingest-token') ? { token: 'synthetic-recovery-token' } : {}
  }));
  await page.goto(participant);
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.participantShellReady);
});

test('recovery starts a new generation and finalizes each pipeline once without losing signal history', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const s = (window as any).__WECOG_STATE__, runtime = s.runtime.sessionRuntime;
    const { SessionFramePipeline } = await import(new URL('js/session-runtime/frame-pipeline.js?v=20261210-delivery-boundary1', location.href).href);
    const originalStart = SessionFramePipeline.prototype.start, originalStop = SessionFramePipeline.prototype.stop;
    let starts = 0, stops = 0, multimodalStarts = 0;
    SessionFramePipeline.prototype.start = async function () {
      this.active = true; this.neutralCalibration = null;
      const count = ++starts === 1 ? 2 : 3;
      this.bpm.snapshot = () => ({ ready: true, methodVersion: 'continuous_signals.v2',
        sampleCount: count, validSampleCount: count, bpmMean: count === 2 ? 60 : 80 });
      this.controller.setModuleStatus('bpm', 'running');
      return true;
    };
    SessionFramePipeline.prototype.stop = function (reason: string) {
      stops++; this.active = false;
      return { reason, sampleCount: this.bpm.snapshot().sampleCount };
    };
    try {
      await runtime.startContinuousModules();
      const generation = runtime.moduleGeneration;
      await runtime.startContinuousModules();
      if (runtime.moduleGeneration !== generation) throw new Error('An existing pipeline is not a new generation');
      const multimodal = runtime.multimodalCollector;
      const restart = multimodal.start.bind(multimodal);
      multimodal.start = () => { multimodalStarts++; return restart(); };
      await Promise.all([runtime.stopContinuousModules('calibration_recovery'), runtime.stopContinuousModules('calibration_recovery')]);
      await Promise.all([runtime.startContinuousModules(), runtime.startContinuousModules()]);
      const snapshot = runtime.getBpmSnapshot();
      await Promise.all([runtime.stopContinuousModules('session_finish'), runtime.stopContinuousModules('session_finish')]);
      return { starts, stops, runs: s.sessionData.bpmRuns.map((r: any) => r.sampleCount),
        samples: snapshot.sampleCount, valid: snapshot.validSampleCount, mean: snapshot.bpmMean,
        statuses: [...new Set(Object.values(runtime.moduleStatus))], multimodalStarts };
    } finally {
      SessionFramePipeline.prototype.start = originalStart;
      SessionFramePipeline.prototype.stop = originalStop;
    }
  });
  expect(result).toEqual({ starts: 2, stops: 2, runs: [2, 3], samples: 5, valid: 5, mean: 72,
    statuses: ['stopped'], multimodalStarts: 1 });
});

test('a late start cannot revive a stopped generation or stop its replacement', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const s = (window as any).__WECOG_STATE__, runtime = s.runtime.sessionRuntime;
    const { SessionFramePipeline } = await import(new URL('js/session-runtime/frame-pipeline.js?v=20261210-delivery-boundary1', location.href).href);
    const originalStart = SessionFramePipeline.prototype.start, originalStop = SessionFramePipeline.prototype.stop;
    let release!: () => void, starts = 0, stops = 0;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    SessionFramePipeline.prototype.start = async function () {
      this.active = true; this.neutralCalibration = null;
      this.bpm.snapshot = () => ({ ready: true, sampleCount: 0, validSampleCount: 0 });
      if (++starts === 1) await delayed;
      return true;
    };
    SessionFramePipeline.prototype.stop = function () { this.active = false; stops++; return null; };
    try {
      const old = runtime.startContinuousModules();
      await runtime.stopContinuousModules('calibration_recovery');
      const replacement = await runtime.startContinuousModules();
      release();
      const cancelled = await old;
      const running = runtime.isAnalysisRunning();
      await runtime.stopContinuousModules();
      return { starts, stops, replacement, cancelled, running };
    } finally { SessionFramePipeline.prototype.start = originalStart; SessionFramePipeline.prototype.stop = originalStop; }
  });
  expect(result).toEqual({ starts: 2, stops: 2, replacement: true, cancelled: false, running: true });
});

test('the replacement pipeline reconciles old QC from new measurements, not by erasing the issue history', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const s = (window as any).__WECOG_STATE__, runtime = s.runtime.sessionRuntime;
    const { SessionFramePipeline } = await import(new URL('js/session-runtime/frame-pipeline.js?v=20261210-delivery-boundary1', location.href).href);
    const old = runtime.reportIssue({ code: 'head_pose', kind: 'quality', invalidatesBlock: true, recoverable: true });
    runtime.reportIssue({ code: 'camera_frames_stalled', kind: 'technical', invalidatesBlock: true, recoverable: true });
    const video = document.getElementById('precheckVideo') as HTMLVideoElement;
    video.srcObject = new MediaStream();
    s.runtime.localAnalyzer = {};
    const pipeline = new SessionFramePipeline({ state: s, controller: runtime, video });
    pipeline._schedule = () => {};
    pipeline.bpm.start = async () => false;
    pipeline.bodyPose.start = async () => false;
    await pipeline.start();
    const waitingForCamera = pipeline.cameraStallReported;
    const unknown = pipeline.qualityDetector.update({ error: true }, null, 1000);
    const retained = runtime.getActiveIssues().some((x: any) => x.issueId === old.issueId);
    const fresh = pipeline.qualityDetector.update({ face: { detected: true }, pose: { status: 'stable', isStable: true, isTilted: false, yaw: 0, pitch: 0, roll: 0 } }, null, 1100);
    for (const code of fresh.resolved) runtime.resolveIssue(code);
    const beforeFrames = runtime.getActiveIssues().map((x: any) => x.code);
    pipeline.cameraFrames = 29;
    pipeline.cameraWindowStarted = performance.now() - 1100;
    pipeline._publishCameraFps(performance.now());
    pipeline.stop();
    return { unknown: unknown.resolved, retained, resolved: fresh.resolved, waitingForCamera, beforeFrames,
      active: runtime.getActiveIssues().map((x: any) => x.code),
      history: s.sessionData.events.filter((x: any) => ['session_issue_raised', 'session_issue_resolved'].includes(x.type)).map((x: any) => x.type) };
  });
  expect(result).toEqual({ unknown: [], retained: true, resolved: ['head_pose'], active: [],
    waitingForCamera: true, beforeFrames: ['camera_frames_stalled'],
    history: ['session_issue_raised', 'session_issue_raised', 'session_issue_resolved', 'session_issue_resolved'] });
});

test('a final packet describes its completed lifecycle before it is frozen for upload', async ({ page }) => {
  await page.route('**/ingest', route => {
    return route.fulfill({ json: ingestAcknowledgement(route.request()) });
  });
  const packet = await page.evaluate(async () => {
    const s = (window as any).__WECOG_STATE__;
    s.sessionData.ids = { session: 'generation-final', participant: 'synthetic', invitationCode: 'synthetic' };
    const { finishSession } = await import(new URL('js/web-page/tests-updated.js?v=20261210-delivery-boundary1', location.href).href);
    await finishSession();
    return s.sessionData.pendingFinalUpload?.payload || s.sessionData.finalizedPayload;
  });
  expect(packet.lifecycle.status).toBe('completed');
  expect(packet.quality_assessment.recordingIntegrity).toEqual({ status: 'complete', storage: 'local_prepared', reasons: [] });
});

test('a synchronous audio shutdown failure still stops frame and multimodal resources', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const runtime = (window as any).__WECOG_STATE__.runtime.sessionRuntime;
    const calls: string[] = [];
    runtime.getBpmSnapshot = () => ({ ready: false });
    runtime.audioCollector = { stop() { calls.push('audio'); throw new Error('synthetic shutdown'); } };
    runtime.framePipeline = { stop() { calls.push('frame'); return null; } };
    runtime.multimodalCollector = { stop() { calls.push('multimodal'); } };
    let failed = false;
    try { await runtime.stopContinuousModules(); } catch (_) { failed = true; }
    return { calls, failed, statuses: [...new Set(Object.values(runtime.moduleStatus))] };
  });
  expect(result).toEqual({ calls: ['audio', 'frame', 'multimodal'], failed: true, statuses: ['stopped'] });
});
