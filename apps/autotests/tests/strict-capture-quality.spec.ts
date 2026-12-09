import { expect, test } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.route('**/strict-capture-test', route => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><html><body><div id="LightIndicator"><div id="LightProgress"></div><span id="LightStatus"></span></div><div id="PoseIndicator"><div id="PoseProgress"></div><span id="PoseStatus"></span></div></body></html>' }));
  await page.goto('/strict-capture-test');
});

test('real browser modules reject regional shadows/glare and strict small head deviations without camera access', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const lighting = await import(String('/apps/participant-web/js/precheck-analyzer/illumination.js'));
    const constants = await import(String('/apps/participant-web/js/precheck-analyzer/constants.js'));
    const policy = await import(String('/apps/participant-web/js/precheck-status.mjs'));
    const points = Array.from({ length: 478 }, () => ({ x: .5, y: .5, z: 0 }));
    for (const [i, x, y] of [[10, .5, .1], [152, .5, .9], [234, .15, .5], [454, .85, .5], [61, .35, .7], [291, .65, .7]])
      points[i] = { x, y, z: 0 };
    for (const [indices, x0, x1] of [[constants.EYE_LANDMARK_INDICES.left, .625, .75],
      [constants.EYE_LANDMARK_INDICES.right, .25, .375]]) {
      const [a, b, c, d, e, f] = indices;
      for (const [i, x, y] of [[a, x0, .37], [d, x1, .37], [b, x0 + .03, .35], [c, x1 - .03, .35],
        [e, x0 + .03, .3875], [f, x1 - .03, .3875]]) points[i] = { x, y, z: 0 };
    }
    const image = new ImageData(400, 400);
    const paint = (x0: number, x1: number, y0: number, y1: number, value: number) => {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) image.data.set([value, value, value, 255], (y * 400 + x) * 4);
    };
    paint(0, 400, 0, 400, 150);
    const good = lighting.analyzeIllumination(image, undefined, points);
    paint(0, 200, 0, 400, 65);
    const shadow = lighting.analyzeIllumination(image, undefined, points);
    paint(0, 400, 0, 400, 150); paint(80, 175, 170, 245, 255);
    const glare = lighting.analyzeIllumination(image, undefined, points);
    const participant = lighting.analyzeParticipantIllumination(image, undefined, points);
    const neutral = { status: 'stable', isStable: true, yaw: 0, pitch: 0, roll: 0 };
    return { good: good.status, shadow: shadow.status, glareIssues: glare.issues, participant: participant.status,
      boundedSamples: good.diagnostics.sampleCount, neutral: policy.precheckPoseStatus(neutral),
      moderate: policy.precheckPoseStatus({ ...neutral, yaw: 8.5 }),
      tilted: policy.precheckPoseStatus({ ...neutral, yaw: 10.5 }), unknown: policy.precheckPoseStatus({ status: 'stable' }) };
  });
  expect(result.good).toBe('optimal'); expect(result.shadow).not.toBe('optimal');
  expect(result.glareIssues).toContain('glare'); expect(result.boundedSamples).toBeLessThanOrEqual(1280);
  expect(result.participant).toBe('optimal');
  expect(result.neutral).toBe('passed'); expect(result.moderate).toBe('passed');
  expect(result.tilted).toBe('failed'); expect(result.unknown).toBe('failed');
});

test('lighting UI never gives a green pass to shadow, glare, unknown or missing measurements', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const ui = await import(String('/apps/participant-web/js/web-page/precheck-updated.js'));
    return ['optimal', 'eye_shadow', 'uneven', 'glare', 'insufficient_data', 'unknown', 'error'].map(status => {
      ui.updateIlluminationIndicator({ status, value: status === 'insufficient_data' ? null : 55 });
      return { status, className: document.getElementById('LightIndicator')!.className,
        text: document.getElementById('LightStatus')!.textContent };
    });
  });
  expect(results[0].className).toContain('passed');
  for (const result of results.slice(1)) {
    expect(result.className).toContain('failed'); expect(result.text?.length).toBeGreaterThan(0);
  }
});

test('pose UI cannot pass a stale stable label or missing angles', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const ui = await import(String('/apps/participant-web/js/web-page/precheck-updated.js'));
    const good = { status: 'stable', isStable: true, yaw: 0, pitch: 0, roll: 0 };
    return [{ ...good, yaw: 8.5, roll: 6.5 }, { status: 'stable' }, { ...good, yaw: 10.5 }, { ...good, roll: 8.5 },
      { ...good, isStable: false }, { status: 'unknown' }].map(pose => {
      ui.updatePoseIndicator(pose);
      return { className: document.getElementById('PoseIndicator')!.className,
        progress: document.getElementById('PoseProgress')!.style.width };
    });
  });
  expect(results[0]).toEqual({ className: 'indicator passed', progress: '100%' });
  for (const result of results.slice(1)) {
    expect(result.className).not.toContain('passed'); expect(result.progress).toBe('0%');
  }
});

test('capture-condition loss clears held HR once and recovery cannot publish before fresh full windows', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { ContinuousBpmCollector } = await import(String('/apps/participant-web/js/session-runtime/continuous-bpm.js'));
    let constructions = 0;
    class Engine {
      cfg: any;
      constructor(cfg: any) { this.cfg = cfg; constructions++; }
      update() { return { published: true, bpmPublished: 80, confidence: .9,
        features: { respRate: 12, respConf: .9, respPublished: true } }; }
    }
    const collector = new ContinuousBpmCollector();
    Object.assign(collector, { ready: true, context: {}, engine: new Engine({ windowSec: 10, minWindowSec: 5,
      respiration: { windowSec: 20, minWindowSec: 10 } }) });
    const frame = { face: { detected: true }, pose: { status: 'stable', isStable: true, yaw: 0, pitch: 0, roll: 0 }, illumination: { status: 'optimal' } };
    const points = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
    const pixels = new ImageData(10, 10);
    const feed = (t: number) => collector.process(null, points, t, pixels, 1800000000000 + t);
    collector.setCaptureQuality(frame); feed(0);
    const bad = { ...frame, pose: { ...frame.pose, yaw: 9 } };
    for (let i = 0; i < 10; i++) collector.setCaptureQuality(bad);
    const resets = constructions;
    collector.setCaptureQuality(frame);
    let early = 0;
    for (let t = 1000; t < 6000; t += 100) if (feed(t)?.published) early++;
    const recovered = feed(6000);
    for (let t = 6100; t < 11000; t += 100) if (feed(t)?.respRate != null) early++;
    const breath = feed(11000);
    return { resets, constructions, early, published: recovered?.published, held: recovered?.held,
      breathing: recovered?.respRate, freshBreathing: breath?.respRate };
  });
  expect(result.resets).toBe(2); expect(result.constructions).toBe(2); expect(result.early).toBe(0);
  expect(result.published).toBe(true); expect(result.held).toBe(false); expect(result.breathing).toBeNull();
  expect(result.freshBreathing).toBe(12);
});
