import { test, expect } from '@playwright/test';
import payloadPolicy from '../../api/security/payload-policy.js';

const { validateSessionFeaturePayload } = payloadPolicy;

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === baseURL || ['blob:', 'data:'].includes(url.protocol) ? route.continue() : route.abort();
  });
  await page.goto('/apps/participant-web/tools/session-report.html');
});

test('real checkpoint worker preserves movement counters and eye classifications without exporting source arrays', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const load = (name: string) => import(`/apps/participant-web/js/${name}?v=20261202-signalaudit1`);
    const history = await load('session-runtime/gaze-history.mjs');
    const { buildAttentionMetrics } = await load('gaze-tracker/attention-metrics.js');
    const { CheckpointBuilder } = await load('session-runtime/checkpoint-builder.mjs');
    const session: any = { ids: { session: 'browser-signal-audit' }, user: {}, eyeTracking: [], eyeSignals: [],
      lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' } };
    const runtime = {};
    for (let i = 0; i < 80; i++) {
      const sample = { t: 1800000000000 + i * 50, correctedX: 150 + Math.min(i, 3) * 100,
        correctedY: 350, valid: true, onScreen: true, confidence: .9, screenWidth: 1000, screenHeight: 700,
        phase: 'cognitive_stimulus', blockId: 'main', trialId: 'trial', stimulusId: 'static',
        stimulusRect: { left: 0, top: 0, width: 1000, height: 700 } };
      history.appendGazeHistory(session, runtime, sample); session.eyeTracking.push(sample);
      const closed = i >= 24 && i < 28;
      session.eyeSignals.push({ t: sample.t, leftEAR: closed ? .08 : .3, rightEAR: closed ? .08 : .3, earAvg: closed ? .08 : .3 });
    }
    history.captureGazeHistory(session, runtime);
    session.eyeTracking = session.eyeTracking.slice(-10);
    const direct = buildAttentionMetrics(session);
    let workers = 0;
    const NativeWorker = globalThis.Worker;
    globalThis.Worker = class extends NativeWorker {
      constructor(...args: ConstructorParameters<typeof Worker>) { super(...args); workers++; }
    };
    try {
      const builder = new CheckpointBuilder();
      const full = await builder.build(session);
      const light = await builder.build(session, null, { activeMeasurement: true });
      return { full, light, workers, directBilateral: direct.global.blinkDynamics.bilateralBlinkCount };
    } finally { globalThis.Worker = NativeWorker; }
  });
  expect(result.workers).toBe(2);
  expect(result.directBilateral).toBe(1);
  expect(result.full.blink_summary.bilateralBlinkCount).toBe(1);
  for (const packet of [result.full, result.light]) {
    expect(validateSessionFeaturePayload(packet)).toEqual([]);
    expect(packet.gaze_analytics.streamMovements.saccadeCount).toBe(1);
    expect(packet.gaze_analytics.streamMovements.gazeDurationMs).toBe(3950);
    expect(packet.gazeMovementState).toBeUndefined();
    expect(packet.eyeSignals).toBeUndefined();
    expect(packet.eyeTracking).toBeUndefined();
  }
  expect(result.light.experimentMeta.checkpointBuild.reason).toBe('active_measurement_summary');
});

test('published runtime uses per-target validation, independent repair positions and final movement attachment', async ({ page }) => {
  const source = await page.request.get('/apps/participant-web/js/web-page/tests-updated.js');
  expect(source.ok()).toBe(true);
  const text = await source.text();
  expect(text).toContain('validationMeetsTargetLimits(selectedPoints, validationViewport)');
  expect(text).toContain('benchmarkPositions.map(target => calibrationCapturePolicy(target).minFrames)');
  expect(text).toContain('targetedPositions: trainingTargetsNear(worstTargets)');
  expect(text).toContain('attachMovementSummary(uploadPayload, state.sessionData)');
});
