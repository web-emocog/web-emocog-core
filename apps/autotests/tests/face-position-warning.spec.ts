import { test, expect } from '@playwright/test';

const guideUrl = '/apps/participant-web/js/gaze-tracker/head-pose-guide.js?v=20261210-delivery-boundary1';
const overlayUrl = '/apps/participant-web/js/qc-pause-overlay-new.js?v=20261210-delivery-boundary1';

test('precheck letterboxing keeps the full camera frame and its source contour aligned', async ({ page }) => {
  const result = await page.evaluate(async guideUrl => {
    document.body.innerHTML = '<video id="precheckVideo" style="object-fit:contain"></video><canvas id="overlayCanvas" width="640" height="360" style="width:640px;height:360px"></canvas>';
    const video = document.getElementById('precheckVideo') as HTMLVideoElement;
    Object.defineProperty(video, 'videoWidth', { value: 640 });
    Object.defineProperty(video, 'videoHeight', { value: 480 });
    const ctx = (document.getElementById('overlayCanvas') as HTMLCanvasElement).getContext('2d')!;
    const original = ctx.bezierCurveTo.bind(ctx), curves: number[][] = [];
    ctx.bezierCurveTo = (a, b, c, d, e, f) => {
      const m = ctx.getTransform(); curves.push([m.e, m.f, a, b]); original(a, b, c, d, e, f);
    };
    const guide = await import(guideUrl);
    guide.resetHeadPoseReference(); guide.setHeadPoseGuideMode('precheck');
    guide.updateHeadPoseGuide({ face: { detected: true, bbox: { x: .2, y: .25, width: .2, height: .3 } },
      pose: { status: 'stable', isStable: true, yaw: 0, pitch: 0, roll: 0 } });
    const ratio = devicePixelRatio > 2 ? 2 : devicePixelRatio;
    return { point: curves[0].map((x, i) => i < 2 ? x / ratio : x), fit: getComputedStyle(video).objectFit };
  }, guideUrl);
  expect(result.fit).toBe('contain');
  expect(result.point[0]).toBeCloseTo(416, 5);
  expect(result.point[1]).toBeCloseTo(144, 5);
  expect(result.point[2]).toBeCloseTo(-48, 5);
  expect(result.point[3]).toBeCloseTo(-34.56, 5);
});

test.beforeEach(async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    (window as any).__cameraCalls = 0;
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
      (window as any).__cameraCalls++;
      throw new Error('No camera allowed in synthetic warning tests');
    };
  });
  await page.route('**/*', route => new URL(route.request().url()).origin === baseURL
    ? route.continue() : route.abort());
  await page.goto('/apps/participant-web/tools/session-report.html');
});

test('guide and trial QC tolerate the former baseline displacement without accepting missing pose', async ({ page }) => {
  const result = await page.evaluate(async ({ guideUrl, overlayUrl }) => {
    const guide = await import(guideUrl), overlay = await import(overlayUrl);
    const runtimeBase = '/apps/participant-web/js/session-runtime/';
    const { SessionQualityDetector } = await import(runtimeBase + 'quality-detector.mjs');
    const { physiologyCaptureReasons } = await import(runtimeBase + 'physiology-capture-policy.mjs');
    document.body.innerHTML = '<canvas id="overlayCanvas" width="640" height="480"></canvas>';
    const f = { face: { detected: true, status: 'ok', bbox: { x: .3, y: .25, width: .4, height: .4 } },
      pose: { status: 'stable', isStable: true, yaw: 0, pitch: 0, roll: 0 }, illumination: { status: 'optimal' } };
    guide.resetHeadPoseReference(); guide.captureHeadPoseReference(f);
    const baseline = guide.getHeadPoseGuideSnapshot().reference;
    guide.setHeadPoseGuideMode('instruction');
    const shifted = { ...f, face: { ...f.face, bbox: { ...f.face.bbox, x: .34 } } };
    for (let i = 0; i < 80; i++) guide.updateHeadPoseGuide(shifted);
    const shiftedSnapshot = guide.getHeadPoseGuideSnapshot();
    const instructionGuide = document.getElementById('calibrationHeadPoseGuide')?.classList.contains('active') ?? false;
    const detector = new SessionQualityDetector();
    detector.update(shifted, null, 0);
    const warned = detector.update(shifted, null, 2500).raised.map((issue: any) => issue.code);
    const maskAccepts = overlay.isCurrentFrameAcceptable(shifted);
    for (let i = 0; i < 80; i++) guide.updateHeadPoseGuide({ ...f, face: { ...f.face, bbox: { ...f.face.bbox, x: .42 } } });
    const largeShiftGuide = document.getElementById('calibrationHeadPoseGuide')?.classList.contains('active') ?? false;
    guide.setHeadPoseGuideMode('hidden');
    const activeGuideHidden = !document.getElementById('calibrationHeadPoseGuide')?.classList.contains('active');
    const incomplete = { ...f, pose: { status: 'stable' } };
    const missing = guide.updateHeadPoseGuide(incomplete);
    const refusedReference = guide.captureHeadPoseReference(incomplete);
    const staleFrame = { ...f, wallTimestamp: Date.now() - 1001 };
    const stale = guide.updateHeadPoseGuide(staleFrame);
    const staleAccepts = overlay.isCurrentFrameAcceptable(staleFrame);
    const restored = guide.updateHeadPoseGuide(f);
    return { instructionGuide, largeShiftGuide, activeGuideHidden, shiftedSnapshot, warned, maskAccepts, missing, refusedReference,
      restored, stale, staleAccepts, baselineUnchanged: JSON.stringify(baseline) === JSON.stringify(restored.reference),
      opticalReasons: physiologyCaptureReasons(shifted), cameraCalls: (window as any).__cameraCalls };
  }, { guideUrl, overlayUrl });
  expect(result.shiftedSnapshot.deviation.status).toBe('aligned');
  expect(result.instructionGuide).toBe(false);
  expect(result.largeShiftGuide).toBe(true);
  expect(result.activeGuideHidden).toBe(true);
  expect(result.warned).toEqual([]);
  expect(result.maskAccepts).toBe(true);
  expect(result.opticalReasons).toEqual([]);
  expect(result.missing.current).toBeNull();
  expect(result.missing.deviation.status).toBe('missing');
  expect(result.refusedReference).toBeNull();
  expect(result.stale.current).toBeNull();
  expect(result.stale.deviation.status).toBe('missing');
  expect(result.staleAccepts).toBe(false);
  expect(result.restored.deviation.status).toBe('aligned');
  expect(result.baselineUnchanged).toBe(true);
  expect(result.cameraCalls).toBe(0);
});

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`moderate pose avoids the mask and a low-QC advisory leaves the active stimulus available (${viewport.width}px)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.clock.install({ time: new Date('2026-12-03T12:00:00Z') });
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.evaluate(async ({ guideUrl, overlayUrl }) => {
      const guide = await import(guideUrl), overlay = await import(overlayUrl);
      guide.resetHeadPoseReference();
      document.body.innerHTML = '<button id="stimulus" style="position:fixed;left:40%;top:40%;width:20%;height:20%">Respond</button>';
      (window as any).__responses = 0;
      document.getElementById('stimulus')!.onclick = () => (window as any).__responses++;
      overlay.init({ getLang: () => 'en', autoPauseStimulus: true });
      const f = { face: { detected: true, status: 'ok' },
        pose: { status: 'stable', isStable: true, yaw: 8.1, pitch: 0, roll: 0 }, illumination: { status: 'optimal' } };
      (window as any).__warningFrame = f;
      overlay.updateFromMetrics({ qcScore: .99, illuminationOkPct: 100 }, f);
    }, { guideUrl, overlayUrl });
    await page.clock.runFor(2500);
    await page.evaluate(async overlayUrl => (await import(overlayUrl)).updateFromMetrics({ qcScore: .99 }, (window as any).__warningFrame), overlayUrl);
    await expect(page.locator('#qc-pause-overlay')).toBeHidden();
    await page.evaluate(async overlayUrl => {
      const f = (window as any).__warningFrame;
      (await import(overlayUrl)).updateFromMetrics({ qcScore: .2 }, { ...f, pose: { ...f.pose, yaw: 10.1 } });
    }, overlayUrl);
    const warning = page.locator('#qc-pause-overlay');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('face position');
    await expect(warning).toHaveCSS('pointer-events', 'none');
    await page.locator('#stimulus').click();
    await page.locator('#stimulus').focus();
    await page.keyboard.press('Enter');
    const result = await page.evaluate(async overlayUrl => {
      const overlay = await import(overlayUrl);
      overlay.setAutoPauseStimulus(true);
      const stimulus = document.getElementById('stimulus')!.getBoundingClientRect();
      const warning = document.getElementById('qc-pause-overlay')!.getBoundingClientRect();
      return { responses: (window as any).__responses, autoPause: overlay.shouldAutoPause(),
        fits: warning.left >= 0 && warning.right <= innerWidth && warning.bottom <= innerHeight,
        centerClear: warning.top >= stimulus.bottom, cameraCalls: (window as any).__cameraCalls };
    }, overlayUrl);
    expect(result).toEqual({ responses: 2, autoPause: false, fits: true, centerClear: true, cameraCalls: 0 });
    await page.evaluate(async overlayUrl => {
      const overlay = await import(overlayUrl), f = (window as any).__warningFrame;
      for (let i = 0; i < 3; i++) overlay.updateFromMetrics({ qcScore: .99 }, { ...f, pose: { ...f.pose, yaw: 0 } });
      overlay.updateFromMetrics({ qcScore: .99 }, { ...f, pose: undefined });
    }, overlayUrl);
    await page.clock.runFor(450);
    await expect(warning).toBeVisible();
    await page.evaluate(async overlayUrl => {
      const overlay = await import(overlayUrl), f = (window as any).__warningFrame;
      for (let i = 0; i < 3; i++) overlay.updateFromMetrics({ qcScore: .99 }, { ...f, pose: { ...f.pose, yaw: 0 } });
    }, overlayUrl);
    await page.clock.runFor(400);
    await expect(warning).toBeHidden();
  });
}

test('sustained warning keeps trial and quality UI alive; repeat is deferred until completion', async ({ page }) => {
  const result = await page.evaluate(async guideUrl => {
    const guide = await import(guideUrl); guide.resetHeadPoseReference();
    const runtimeBase = '/apps/participant-web/js/session-runtime/';
    const { SessionQualityDetector } = await import(runtimeBase + 'quality-detector.mjs');
    const { SessionStateMachine } = await import(runtimeBase + 'session-state-machine.mjs');
    const { SessionRuntimeUI } = await import(runtimeBase + 'runtime-ui.js');
    const machine = new SessionStateMachine(), ui = new SessionRuntimeUI({ getLanguage: () => 'en' });
    machine.start(); machine.enterInstruction(); machine.beginBlock({ blockId: 'live', blockType: 'cognitive_task' });
    const d = new SessionQualityDetector(), f = { face: { detected: true },
      pose: { status: 'stable', isStable: true, yaw: 10.1, pitch: 0, roll: 0 } };
    d.update(f, null, 0);
    const [issue] = d.update(f, null, 2500).raised;
    machine.reportIssue(issue); ui.updateState(machine.snapshot()); ui.showIssue(issue, true, 'cognitive_task');
    const during = { id: machine.currentBlock.blockId, stage: machine.currentBlock.stage,
      queued: machine.repeatQueue.length, pauseAllowed: machine.requestPause().accepted,
      alert: document.querySelector('[data-session-alert-message]')!.textContent,
      modalDisplay: (document.getElementById('wecog-session-modal') as HTMLElement).style.display,
      pauseDisplay: (document.getElementById('wecog-session-pause') as HTMLElement).style.display };
    const completed = machine.completeBlock({ success: true });
    d.reset([issue]);
    const unknown = d.update({ face: { detected: true } }, null, 2600).resolved;
    const resolved = d.update({ ...f, pose: { ...f.pose, yaw: 0 } }, null, 2700).resolved;
    ui.suspend();
    return { during, completed: completed.completed, repeated: completed.repeatRequired,
      queued: machine.repeatQueue.map((item: any) => item.blockId), unknown, resolved,
      cameraCalls: (window as any).__cameraCalls };
  }, guideUrl);
  expect(result.during.id).toBe('live');
  expect(result.during.stage).toBe('trial');
  expect(result.during.queued).toBe(0);
  expect(result.during.pauseAllowed).toBe(false);
  expect(result.during.pauseDisplay).toBe('none');
  expect(result.during.modalDisplay).not.toBe('flex');
  expect(result.during.alert).toMatch(/invalid trials/);
  expect(result.completed).toBe(true);
  expect(result.repeated).toBe(true);
  expect(result.queued).toEqual(['live']);
  expect(result.unknown).toEqual([]);
  expect(result.resolved).toEqual(['head_pose']);
  expect(result.cameraCalls).toBe(0);
});
