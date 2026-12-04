import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

type LabFixture = {
  requests: number; stops: number; analyses: number; active: number; maximum: number; processed: number;
  observers: number; observerStops: number; disposals: number; finalizes: number;
  starts: number; qualityChecks: number; frame: Record<string, any>;
  hidden: boolean; allowed: boolean; pendingCamera: boolean; pendingInit: boolean;
  pendingFrame: boolean; failCamera: boolean; samePixels: boolean;
  pixels: { width: number; height: number };
  sample: unknown; engineOutput: unknown; engineInputs: number; payload: unknown; src: unknown;
  constraints: MediaStreamConstraints | null;
  cameraResolve: (() => void) | null;
};

// Every request is fulfilled in memory. No server, camera, model or external network.
const root = path.resolve(__dirname, '../../..');
const origin = 'http://127.0.0.1:8080';
test.use({ trace: 'off', video: 'off', screenshot: 'off', permissions: [] });
test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-03T00:00:00Z') });
  // Pause before loading the app, at a future instant beyond the test timeout.
  // Pausing at install time races the still-running clock, particularly in Firefox.
  await page.clock.pauseAt(new Date('2026-12-03T00:01:00Z'));
  await page.addInitScript(() => {
    const w = window as any;
    const s: LabFixture = { requests: 0, stops: 0, analyses: 0, active: 0, maximum: 0, processed: 0,
      observers: 0, observerStops: 0, disposals: 0, finalizes: 0, starts: 0, qualityChecks: 0,
      hidden: false, allowed: true,
      frame: { face: { detected: true, bbox: { x: .35, y: .35, width: .3, height: .3 } },
        pose: { yaw: 0, pitch: 0, roll: 0, status: 'stable', isStable: true, isTilted: false,
          eyesCentering: { centered: true, deviation: { x: 0, y: 0 } } },
        eyes: { bothOpen: true }, landmarks: [],
        illumination: { status: 'optimal', diagnostics: { regions: {
          leftCheek: { mean: 150, sampleCount: 12, clippedFraction: 0 },
          rightCheek: { mean: 150, sampleCount: 12, clippedFraction: 0 },
          forehead: { mean: 150, sampleCount: 12, clippedFraction: 0 },
          leftPeriocular: { mean: 150, sampleCount: 12, clippedFraction: 0 },
          rightPeriocular: { mean: 150, sampleCount: 12, clippedFraction: 0 },
        }, regionalRatio: 1, sideDifference: 0, leftEyeToCheekRatio: 1,
        rightEyeToCheekRatio: 1, maxClippedFraction: 0 } } },
      pixels: { width: 2, height: 2 }, sample: null, engineOutput: null, engineInputs: 0, pendingCamera: false, pendingInit: false,
      pendingFrame: false, failCamera: false, samePixels: true, payload: null,
      constraints: null, cameraResolve: null, src: null };
    w.__lab = s;
    const stream = () => ({ getTracks: () => [track] });
    const track = { stop() { s.stops++; }, addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(navigator, 'mediaDevices', { value: {
      getUserMedia(constraints: MediaStreamConstraints) {
        s.requests++; s.constraints = constraints;
        if (s.failCamera) return Promise.reject(new Error('mock denied'));
        if (s.pendingCamera) return new Promise(resolve => { s.cameraResolve = () => resolve(stream()); });
        return Promise.resolve(stream());
      },
    } });
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', { get() { return s.src; }, set(value) { s.src = value; }, configurable: true });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    HTMLMediaElement.prototype.pause = () => {};
    Object.defineProperty(document, 'hidden', { get: () => s.hidden, configurable: true });
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob: Blob) => { void blob.text().then(text => { s.payload = JSON.parse(text); }); return create(blob); };
  });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const p = url.pathname;
    let body: string;
    if (['/local-harness/capture-quality-lab.html', '/local-harness/capture-quality-lab.mjs',
      '/local-harness/capture-quality-policies.mjs',
      '/local-harness/capture-quality-journal.mjs',
      '/apps/participant-web/js/session-runtime/physiology-capture-policy.mjs',
      '/apps/participant-web/js/precheck-status.mjs',
      '/apps/participant-web/js/precheck-analyzer/thresholds.js'].includes(p)) {
      body = await readFile(path.join(root, p), 'utf8');
    } else if (p.endsWith('/precheck-analyzer/index.js')) {
      body = `export class PrecheckAnalyzer {
        async initialize() { const s=window.__lab; if(s.pendingInit) await new Promise(r=>s.initResolve=r); return true; }
        async analyzeFrame(video,capture) {
          const s=window.__lab; s.analyses++; s.active++; s.maximum=Math.max(s.maximum,s.active);
          if(s.pendingFrame) await new Promise(r=>s.frameResolve=r);
          s.active--;
          return {...structuredClone(s.frame), ...capture};
        }
        dispose() { window.__lab.disposals++; }
      }`;
    } else if (p.endsWith('/continuous-bpm.js')) {
      body = `export class ContinuousBpmCollector {
        constructor() {this.engine={cfg:{updateEveryMs:500,minWindowSec:5,windowSec:10,respiration:{minWindowSec:10,windowSec:20}},
          update(input){const s=window.__lab;s.engineInputs++;const output=s.engineOutput;s.engineOutput=null;return output;}};}
        async start(){window.__lab.starts++;this.ready=true;return true;}
        setCaptureQuality(frame){window.__lab.qualityChecks++;window.__lab.qualityFrame=frame; return window.__lab.allowed;}
        process(video,landmarks,t,pixels,wall){const s=window.__lab; s.processed++;
          s.identityOK=pixels===s.pixels && landmarks===s.qualityFrame.landmarks && t===s.qualityFrame.timestamp && wall===s.qualityFrame.wallTimestamp;
          this.engine.update({timestampMs:t});const sample=s.sample;s.sample=null;return sample;}
        finalize(){window.__lab.finalizes++;}
      }`;
    } else if (p.endsWith('/frame-pixels.mjs')) {
      body = 'export const getFramePixels=()=>window.__lab.samePixels ? window.__lab.pixels : null;';
    } else if (p.endsWith('/video-frames.mjs')) {
      body = `export function observeVideoFrames(video,fn){const s=window.__lab;s.observers++;
        s.emit=(count=1)=>fn(performance.now(),count,'video-frame-callback');
        return {stop(){s.observerStops++;}};}`;
    } else if (p.endsWith('/vision_bundle.mjs')) {
      body = 'export const FilesetResolver={};export const FaceLandmarker={};';
    } else {
      await route.abort(); return;
    }
    await route.fulfill({ contentType: p.endsWith('.html') ? 'text/html' : 'text/javascript', body });
  });
  await page.goto(`${origin}/local-harness/capture-quality-lab.html`);
});

async function camera(page: Page) {
  await page.locator('#start').click();
  await expect(page.locator('#status')).toContainText('Пречек');
  await expect(page.locator('#measure')).toBeDisabled();
}
async function frame(page: Page, sample: any = null, count = 1) {
  await page.evaluate(({ sample, count }: any) => { const s = (window as any).__lab; s.sample = sample; s.emit(count); }, { sample, count });
  await page.evaluate(() => new Promise(resolve => queueMicrotask(() => resolve(null))));
}
async function frames(page: Page, count = 40, intervalMs = 40, delivered = 1) {
  for (let i = 0; i < count; i++) {
    await page.clock.runFor(intervalMs);
    await frame(page, null, delivered);
  }
}
async function collectorCounts(page: Page) {
  return page.evaluate(() => {
    const s = (window as any).__lab;
    return { starts: s.starts, processed: s.processed, qualityChecks: s.qualityChecks };
  });
}
async function downloadPayload(page: Page) {
  await page.evaluate(() => { (window as any).__lab.payload = null; });
  await page.locator('#download').click();
  await expect.poll(() => page.evaluate(() => (window as any).__lab.payload !== null)).toBe(true);
  return page.evaluate(() => (window as any).__lab.payload);
}
async function start(page: Page) {
  const before = await collectorCounts(page);
  await camera(page);
  await frames(page);
  await expect(page.locator('#measure')).toBeEnabled();
  expect(await collectorCounts(page)).toEqual(before);
  await page.locator('#measure').click();
  await expect(page.locator('#status')).toContainText('Измерение активно');
  expect(await collectorCounts(page)).toMatchObject({ starts: before.starts + 1, processed: before.processed });
}

test('idle is camera-free; same capture goes to collector; no ROI data is not zero', async ({ page }) => {
  expect(await page.evaluate(() => (window as any).__lab.requests)).toBe(0);
  await expect(page.locator('#measure')).toBeDisabled();
  await start(page);
  await frame(page);
  const s = await page.evaluate(() => { const s = (window as any).__lab; return { constraints: s.constraints, identityOK: s.identityOK, observers: s.observers }; });
  expect(s.constraints.audio).toBe(false); expect(s.identityOK).toBe(true); expect(s.observers).toBe(1);
  await page.evaluate(() => {
    const f = (window as any).__lab.frame;
    f.pose.pitch = null;
    f.illumination.diagnostics.regions.leftCheek.mean = 0;
    delete f.illumination.diagnostics.regions.rightCheek;
  });
  await frame(page);
  await expect(page.locator('#angles')).toContainText('Yaw: 0.0°; pitch: нет данных');
  await expect(page.locator('#regions tr').first()).toContainText('0.0');
  await expect(page.locator('#regions tr').nth(1)).toContainText('нет данных ROI');
  await page.locator('#stop').click();
  expect(await page.evaluate(() => (window as any).__lab.src)).toBeNull();
});

test('valid precheck needs source history and an explicit measurement click before collector start', async ({ page }) => {
  await expect(page.locator('#measure')).toBeDisabled();
  await camera(page);
  await expect(page.locator('#precheck-state')).toBeVisible();
  await frames(page, 14);
  await expect(page.locator('#measure')).toBeDisabled();
  await frames(page, 1);
  await expect(page.locator('#measure')).toBeDisabled();
  await frames(page, 25);
  await expect(page.locator('#measure')).toBeEnabled();
  await expect(page.locator('#precheck-state')).toContainText('Пречек пройден');
  await expect(page.locator('#status')).toContainText('Пречек');
  expect(await collectorCounts(page)).toEqual({ starts: 0, processed: 0, qualityChecks: 0 });
  expect(await page.evaluate(() => (window as any).__lab.payload)).toBeNull();
  await page.locator('#measure').click();
  await expect(page.locator('#status')).toContainText('Измерение активно');
  await expect(page.locator('#measure')).toBeDisabled();
  expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: 0 });
  await frame(page);
  expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: 1 });
  await page.locator('#stop').click();
});

for (const condition of [
  { name: 'off-center eyes', pose: { status: 'off_center', eyesCentering: { centered: false } } },
  { name: 'eye shadows', illumination: { status: 'eye_shadow' } },
  { name: 'glare', illumination: { status: 'glare' } },
]) {
  test(`precheck rejects ${condition.name} without starting or processing physiology`, async ({ page }) => {
    await page.evaluate(condition => {
      const f = (window as any).__lab.frame;
      Object.assign(f.pose, condition.pose || {});
      Object.assign(f.illumination, condition.illumination || {});
    }, condition);
    await camera(page);
    await frames(page);
    await expect(page.locator('#measure')).toBeDisabled();
    await expect(page.locator('#precheck-reasons')).not.toHaveText('');
    await expect(page.locator('#status')).toContainText('Пречек');
    // A programmatic click must not bypass admission either.
    await page.locator('#measure').dispatchEvent('click');
    expect(await collectorCounts(page)).toEqual({ starts: 0, processed: 0, qualityChecks: 0 });
    await page.locator('#stop').click();
  });
}

test('strict precheck failures reset admission and require 15 consecutive frames spanning 400 ms', async ({ page }) => {
  await camera(page);
  await frames(page);
  await expect(page.locator('#measure')).toBeEnabled();
  const good = await page.evaluate(() => (window as any).__lab.frame);
  for (const height of [.15, .52]) {
    await page.evaluate(({ good, height }) => {
      (window as any).__lab.frame = { ...good, face: { ...good.face, bbox: { ...good.face.bbox, height } } };
    }, { good, height });
    await frames(page, 1);
    await expect(page.locator('#measure')).toBeEnabled();
  }
  for (const patch of [
    { face: { ...good.face, bbox: { ...good.face.bbox, height: .149 } } },
    { face: { ...good.face, bbox: { ...good.face.bbox, height: .53 } } },
    { face: { ...good.face, detected: false } },
    { pose: { ...good.pose, pitch: null } },
    { pose: { ...good.pose, yaw: 9 } },
    { pose: { ...good.pose, pitch: 9 } },
    { pose: { ...good.pose, roll: 7 } },
    { pose: { ...good.pose, isTilted: true } },
    { pose: { ...good.pose, isStable: false, status: 'unstable' } },
    { eyes: { bothOpen: false } },
    { illumination: { ...good.illumination, status: 'unknown' } },
  ]) {
    await page.evaluate(({ good, patch }) => { (window as any).__lab.frame = { ...good, ...patch }; }, { good, patch });
    await frames(page, 1);
    await expect(page.locator('#measure')).toBeDisabled();
    await expect(page.locator('#precheck-reasons')).not.toHaveText('');
  }
  await page.evaluate(good => { (window as any).__lab.frame = good; }, good);
  await frames(page, 14);
  await expect(page.locator('#measure')).toBeDisabled();
  await frames(page, 1);
  await expect(page.locator('#measure')).toBeEnabled();

  await page.evaluate(() => { (window as any).__lab.frame.eyes.bothOpen = false; });
  await frames(page, 1);
  await page.evaluate(() => { (window as any).__lab.frame.eyes.bothOpen = true; });
  await frames(page, 15, 10);
  await expect(page.locator('#measure')).toBeDisabled();
  await frames(page, 26, 10);
  await expect(page.locator('#measure')).toBeEnabled();
  expect(await collectorCounts(page)).toEqual({ starts: 0, processed: 0, qualityChecks: 0 });
  await page.locator('#stop').click();
});

test('precheck requires observed source FPS of at least 22 with a full source history', async ({ page }) => {
  await camera(page);
  await frames(page, 31, 50);
  await expect(page.locator('#measure')).toBeDisabled();
  expect(await collectorCounts(page)).toEqual({ starts: 0, processed: 0, qualityChecks: 0 });
  await frames(page, 61, 40);
  await expect(page.locator('#measure')).toBeEnabled();
  expect(await collectorCounts(page)).toEqual({ starts: 0, processed: 0, qualityChecks: 0 });
  await page.locator('#stop').click();
});

test('stale readiness cannot admit measurement without fresh precheck frames', async ({ page }) => {
  await camera(page);
  await frames(page);
  await expect(page.locator('#measure')).toBeEnabled();
  await page.clock.runFor(1500);
  await page.locator('#measure').dispatchEvent('click');
  await expect(page.locator('#measure')).toBeDisabled();
  await expect(page.locator('#status')).toContainText('Пречек');
  expect(await collectorCounts(page)).toEqual({ starts: 0, processed: 0, qualityChecks: 0 });
  await page.locator('#stop').click();
});

test('post-measurement precheck labels remain visible but never reapply admission', async ({ page }) => {
  await start(page);
  const good = await page.evaluate(() => (window as any).__lab.frame);
  const conditions = [
    { pose: { ...good.pose, status: 'off_center', eyesCentering: { centered: false } } },
    { pose: { ...good.pose, status: 'unstable', isStable: false } },
    { pose: { ...good.pose, isTilted: true } },
    ...['eye_shadow', 'glare', 'uneven', 'too_dark', 'too_bright', 'insufficient_data'].map(status =>
      ({ illumination: { ...good.illumination, status } })),
    { eyes: { bothOpen: false } },
    { face: { ...good.face, bbox: { ...good.face.bbox, height: .16 } } },
  ];
  for (let i = 0; i < conditions.length; i++) {
    await page.evaluate(({ good, patch }) => { (window as any).__lab.frame = { ...good, ...patch }; }, { good, patch: conditions[i] });
    await frames(page, 1);
    await expect(page.locator('#precheck-state')).toContainText('Пречек завершён');
    await expect(page.locator('#precheck-reasons')).not.toHaveText('');
    await expect(page.locator('#measure')).toBeDisabled();
    await expect(page.locator('#status')).toContainText('Измерение активно');
    expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: i + 1 });
  }
  await page.locator('#measure').dispatchEvent('click');
  expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: conditions.length });
  await page.locator('#stop').click();
});

test('runtime still rejects measured 9 degree deviation and technical failures without readmission', async ({ page }) => {
  await start(page);
  const good = await page.evaluate(() => (window as any).__lab.frame);
  for (const patch of [
    { pose: { ...good.pose, yaw: 9 } },
    { pose: { ...good.pose, pitch: 9 } },
    { pose: { ...good.pose, roll: 7 } },
    { pose: { ...good.pose, yaw: null } },
    { face: { ...good.face, detected: false } },
    { error: true },
  ]) {
    await page.evaluate(({ good, patch }) => { (window as any).__lab.frame = { ...good, ...patch }; }, { good, patch });
    await frames(page, 1);
    expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: 0 });
    await expect(page.locator('#status')).toContainText('Измерение активно');
  }
  await page.evaluate(good => {
    (window as any).__lab.frame = { ...good,
      pose: { ...good.pose, yaw: 8, pitch: 8, roll: 6, status: 'off_center', isStable: false,
        eyesCentering: { centered: false } }, illumination: { ...good.illumination, status: 'glare' } };
  }, good);
  await frames(page, 1);
  expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: 1 });
  await expect(page.locator('#measure')).toBeDisabled();
  await expect(page.locator('#status')).toContainText('Измерение активно');
  await page.locator('#stop').click();
});

test('late permission result closes tracks without reviving a stopped run', async ({ page }) => {
  await page.evaluate(() => { (window as any).__lab.pendingCamera = true; });
  await page.locator('#start').click(); await page.locator('#stop').click();
  await page.evaluate(() => (window as any).__lab.cameraResolve());
  expect(await page.evaluate(() => (window as any).__lab.stops)).toBe(1);
  expect(await page.evaluate(() => (window as any).__lab.observers)).toBe(0);
  await expect(page.locator('#start')).toBeEnabled();
});

test('late model initialization cannot affect a restarted run', async ({ page }) => {
  await page.evaluate(() => { (window as any).__lab.pendingInit = true; });
  await page.locator('#start').click();
  await expect.poll(() => page.evaluate(() => typeof (window as any).__lab.initResolve)).toBe('function');
  await page.locator('#stop').click();
  await page.evaluate(() => { const s = (window as any).__lab; s.pendingInit = false; });
  await start(page);
  await page.evaluate(() => (window as any).__lab.initResolve());
  await expect(page.locator('#status')).toContainText('Измерение активно');
  expect(await page.evaluate(() => (window as any).__lab.observers)).toBe(1);
  await page.locator('#stop').click();
});

test('single-flight and late analysis after stop never publish', async ({ page }) => {
  await start(page);
  await page.evaluate(() => { const s = (window as any).__lab; s.pendingFrame = true; s.emit(); s.emit(); s.emit(); });
  expect(await page.evaluate(() => (window as any).__lab.maximum)).toBe(1);
  await page.locator('#stop').click();
  const downloadDisabled = await page.locator('#download').isDisabled();
  const hr = await page.locator('#hr').textContent();
  await page.evaluate(() => (window as any).__lab.frameResolve());
  expect(await page.evaluate(() => (window as any).__lab.processed)).toBe(0);
  expect(await page.locator('#download').isDisabled()).toBe(downloadDisabled);
  expect(await page.locator('#hr').textContent()).toBe(hr);
});

test('visibility and pagehide stop capture and never auto-resume', async ({ page }) => {
  await start(page);
  await page.evaluate(() => { (window as any).__lab.hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('#start')).toBeDisabled();
  await page.evaluate(() => { (window as any).__lab.hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
  await expect(page.locator('#start')).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__lab.requests)).toBe(1);
  await start(page);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  expect(await page.evaluate(() => (window as any).__lab.stops)).toBe(2);
  expect(await page.evaluate(() => (window as any).__lab.src)).toBeNull();
});

test('fresh coverage counts observed source time, excludes holds, gaps and tails', async ({ page }) => {
  await start(page);
  // Keep actual analyzed capture continuous between publication instants.
  const fresh = { published: true, held: false, bpm: 72, respRate: 12, confidence: .9, respConf: .8 };
  await frame(page, fresh, 10);
  for (let i = 1; i <= 5; i++) { await page.clock.runFor(100); await frame(page, i === 5 ? fresh : null, 10); }
  await page.clock.runFor(1);
  await page.evaluate(() => (window as any).__lab.emit());
  await page.clock.runFor(500);
  await expect(page.locator('#hr-coverage')).toContainText('0.5 с');
  await frame(page, { ...fresh, published: false, held: true, respRate: null });
  await page.clock.runFor(500);
  await frame(page, fresh);
  await page.clock.runFor(500);
  await expect(page.locator('#hr-coverage')).toContainText('0.5 с');
  await expect(page.locator('#rr-coverage')).toContainText('0.5 с');
  await expect(page.locator('#delivered-fps')).not.toHaveText(await page.locator('#analysis-fps').textContent() || '');
  await page.locator('#stop').click();
});

test('quality rejection and missing shared pixels never use live-video fallback', async ({ page }) => {
  await start(page);
  await page.evaluate(() => { (window as any).__lab.allowed = false; }); await frame(page);
  await page.evaluate(() => { const s = (window as any).__lab; s.allowed = true; s.samePixels = false; }); await frame(page);
  expect(await page.evaluate(() => (window as any).__lab.processed)).toBe(0);
  await page.locator('#stop').click();
});

test('phase-offset emissions survive independently of all-null sparse snapshots', async ({ page }) => {
  await start(page);
  const sample = { published: true, held: false, bpm: 72, respRate: 12, confidence: .9, respConf: .8,
    publicationReason: 'ok' };
  for (let t = 100; t <= 1500; t += 100) {
    await page.clock.runFor(100);
    const emits = t % 500 === 100;
    if (emits) await page.evaluate(() => { (window as any).__lab.engineOutput = {
      published: true, publishReason: 'ok', bpmRaw: 71, bpmSmoothed: 72, bpmCandidate: 72, bpmPublished: 72,
      confidence: .9, pqiUsed: .8, halfFreqRescue: false, gatePass01: 1,
      features: { respRateRaw: 12, respRate: 12, respConf: .8, respPublished: true, signal01: .9 } }; });
    await frame(page, emits ? sample : null);
  }
  await expect(page.locator('#accepted-hr-value')).toHaveText('72.0');
  await expect(page.locator('#accepted-rr-value')).toHaveText('12.0');
  const payload = await downloadPayload(page);
  expect(payload.rows.every((row: any[]) => row[payload.columns.indexOf('hrFresh')] === null
    && row[payload.columns.indexOf('rrFresh')] === null)).toBe(true);
  expect(payload.hrObservedMs).toBe(1000);
  expect(payload.rrObservedMs).toBe(1000);
  const j = payload.publicationJournal;
  expect(j.hr).toMatchObject({ total: 3, retained: 3, dropped: 0, truncated: false });
  expect(j.rr.total).toBe(3);
  expect(j.hr.rows.map((row: any[]) => row[3])).toEqual([72, 72, 72]);
  expect(j.hr.rows[1][0] - j.hr.rows[0][0]).toBe(500);
  expect(j.hr.rows[1][1] - j.hr.rows[0][1]).toBe(500);
  expect(j.engine.total).toBe(3);
  expect(j.engine.rows.every((row: any[]) => row[j.engine.columns.indexOf('enginePublished')] === 1
    && row[j.engine.columns.indexOf('hrCandidateState')] === j.stateCodes.candidate
    && row[j.engine.columns.indexOf('collectorHrState')] === j.stateCodes.accepted)).toBe(true);
  expect(payload.precheck.frames).toBe(40);
  expect(await collectorCounts(page)).toMatchObject({ starts: 1, processed: 15 });
  await page.locator('#stop').click();
});

test('only collector acceptance enters table and journal; RR is independent of HR, holds and pending RR', async ({ page }) => {
  await camera(page);
  await frames(page);
  const prepared = await downloadPayload(page);
  expect(prepared.publicationJournal.hr.total).toBe(0);
  expect(prepared.publicationJournal.rr.total).toBe(0);
  expect(prepared.publicationJournal.engine.total).toBe(0);
  await page.locator('#measure').click();
  await expect(page.locator('#status')).toContainText('Измерение активно');
  await page.evaluate(() => { (window as any).__lab.engineOutput = { published: true, publishReason: 'ok',
    bpmPublished: 150, bpmCandidate: 150, confidence: .9, features: { respRateRaw: 13, respConf: .9 } }; });
  await frame(page, { published: false, held: false, bpm: 150, respRate: 13, publicationReason: 'high_requires_confirmation' });
  await page.clock.runFor(500);
  await expect(page.locator('#accepted-hr-value')).toHaveText('Нет публикаций');
  await expect(page.locator('#accepted-rr-value')).toHaveText('13.0');
  await frame(page, { published: true, held: true, bpm: 80, respRate: 14, respirationPending: true });
  // Snapshot-time held/pending values must stay null too.
  await page.clock.runFor(500);
  await frame(page, { published: true, held: true, bpm: 80, respRate: 14, respirationPending: true });
  const payload = await downloadPayload(page), j = payload.publicationJournal;
  expect(j.hr.total).toBe(0); expect(j.rr.total).toBe(1);
  const engine = j.engine, row = engine.rows[0];
  expect(row[engine.columns.indexOf('enginePublished')]).toBe(1);
  expect(row[engine.columns.indexOf('collectorHrState')]).toBe(j.stateCodes.rejected);
  expect(j.reasonCodes[row[engine.columns.indexOf('collectorHrReasonCode')]]).toBe('high_requires_confirmation');
  expect(payload.rows.every((row: any[]) => row[payload.columns.indexOf('hrFresh')] === null)).toBe(true);
  expect(payload.rows.at(-1)[payload.columns.indexOf('rrFresh')]).toBeNull();
  expect(payload.hrObservedMs).toBe(0); expect(payload.rrObservedMs).toBe(0);
  await page.locator('#stop').click();
  await start(page);
  const restarted = await downloadPayload(page);
  expect(restarted.publicationJournal.rr.total).toBe(0);
  await expect(page.locator('#accepted-rr-value')).toHaveText('Нет публикаций');
  await page.locator('#stop').click();
});

test('accepted publication display is bounded without dropping per-frame events', async ({ page }) => {
  await start(page);
  await page.evaluate(() => {
    const s = (window as any).__lab; s.publicationMutations = 0;
    s.publicationObserver = new MutationObserver(records => { s.publicationMutations += records.length; });
    s.publicationObserver.observe(document.getElementById('accepted-publications'), { childList: true, subtree: true });
  });
  for (let i = 0; i < 30; i++) {
    await page.clock.runFor(33);
    await frame(page, { published: true, held: false, bpm: 70 + i, respRate: 12 });
  }
  const mutations = await page.evaluate(() => (window as any).__lab.publicationMutations);
  expect(mutations).toBeGreaterThan(0);
  expect(mutations).toBeLessThanOrEqual(8); // Four fixed cells, at most two timer ticks.
  const payload = await downloadPayload(page);
  expect(payload.publicationJournal.hr.total).toBe(30);
  expect(payload.publicationJournal.rr.total).toBe(30);
  expect(await page.evaluate(() => (window as any).__lab.observers)).toBe(1);
  await page.evaluate(() => (window as any).__lab.publicationObserver.disconnect());
  await page.locator('#stop').click();
});

test('quality DOM refresh is bounded while every frame is processed and transitions are immediate', async ({ page }) => {
  await start(page);
  const before = await page.evaluate(() => (window as any).__lab.analyses);
  await page.evaluate(() => {
    const s = (window as any).__lab;
    s.regionRebuilds = 0;
    s.domObserver = new MutationObserver(records => {
      s.regionRebuilds += records.filter(record => record.removedNodes.length > 0).length;
    });
    s.domObserver.observe(document.getElementById('regions'), { childList: true });
  });
  for (let i = 0; i < 30; i++) {
    await page.clock.runFor(33);
    await frame(page);
  }
  const counts = await page.evaluate(() => {
    const s = (window as any).__lab;
    return { analyses: s.analyses, processed: s.processed, rebuilds: s.regionRebuilds };
  });
  expect(counts.analyses - before).toBe(30);
  expect(counts.processed).toBe(30);
  expect(counts.rebuilds).toBeGreaterThan(0);
  expect(counts.rebuilds).toBeLessThanOrEqual(4);
  // Both transitions occur without advancing the clock or waiting for the UI interval.
  await page.evaluate(() => { (window as any).__lab.allowed = false; });
  await frame(page);
  await expect(page.locator('#quality')).toContainText('Кадр отклонён модулем физиологии');
  await page.evaluate(() => { (window as any).__lab.allowed = true; });
  await frame(page);
  await expect(page.locator('#quality')).toContainText('Кадр передан внутренним проверкам ЧСС и дыхания');
  expect(await page.evaluate(() => (window as any).__lab.regionRebuilds)).toBe(counts.rebuilds + 2);
  await page.evaluate(() => (window as any).__lab.domObserver.disconnect());
  await page.locator('#stop').click();
});

test('permission failure and timeout permit an explicit retry', async ({ page }) => {
  await page.evaluate(() => { (window as any).__lab.failCamera = true; });
  await page.locator('#start').click(); await expect(page.locator('#start')).toBeEnabled();
  await page.evaluate(() => { const s = (window as any).__lab; s.failCamera = false; s.pendingCamera = true; });
  await page.locator('#start').click(); await page.clock.runFor(30001);
  await expect(page.locator('#start')).toBeEnabled();
  await page.evaluate(() => (window as any).__lab.cameraResolve());
  expect(await page.evaluate(() => (window as any).__lab.stops)).toBe(1);
  expect(await page.evaluate(() => (window as any).__lab.payload)).toBeNull();
});

test('15 minute cap stops camera; explicit JSON contains only compact numeric rows', async ({ page }) => {
  await start(page); await frames(page, 1, 500);
  await page.clock.runFor(15 * 60 * 1000);
  await expect(page.locator('#status')).toContainText('Лимит 15 минут');
  expect(await page.evaluate(() => (window as any).__lab.stops)).toBe(1);
  expect(await page.evaluate(() => (window as any).__lab.payload)).toBeNull();
  await page.locator('#download').click();
  await expect.poll(() => page.evaluate(() => (window as any).__lab.payload !== null)).toBe(true);
  const payload = await page.evaluate(() => (window as any).__lab.payload);
  expect(payload.rows.length).toBeLessThanOrEqual(1800);
  expect(payload.schema).toBe('local_capture_quality.v5');
  expect(payload.configuredLightingPolicy.method).toBe('regional_skin.v2');
  expect(payload.configuredLightingPolicy.thresholds).toMatchObject({
    tooDark: 55, tooBright: 205, brightPixelThreshold: 251, maxSideDifference: .15, minEyeToCheekRatio: .70,
  });
  expect(payload.snapshots).toMatchObject({ total: payload.rows.length, retained: payload.rows.length, dropped: 0, truncated: false });
  expect(payload.limits).toMatchObject({ maxPublicationsPerChannel: 1800, maxEngineRows: 1800 });
  expect(payload.phaseCodes).toEqual({ preparation: 0, measurement: 1 });
  expect(payload.precheck).toMatchObject({ admitted: true, frames: 40 });
  expect(payload.precheck).toHaveProperty('rejectedReasons');
  expect(payload.rows[0][payload.columns.indexOf('yaw')]).toBe(0);
  expect(payload.columns).toContain('phase');
  const phases = payload.rows.map((row: number[]) => row[payload.columns.indexOf('phase')]);
  expect(phases).toContain(payload.phaseCodes.preparation);
  expect(phases).toContain(payload.phaseCodes.measurement);
  expect(payload.rows.flat().every((v: any) => v === null || (typeof v === 'number' && Number.isFinite(v)))).toBe(true);
  expect(JSON.stringify(payload)).not.toMatch(/"(?:landmarks|imageData|pixels|errors?|stack)"\s*:/);
});

test('mobile layout fits viewport without camera', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.evaluate(() => (window as any).__lab.requests)).toBe(0);
});
