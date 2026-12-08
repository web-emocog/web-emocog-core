import { test, expect } from '@playwright/test';

const { assertPublishedPassiveValidTime } = require('../../api/security/passive-valid-time.js');

test('five-minute passive capture with QC breaks produces ingest-compatible fixation support after reload', async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).__sensorRequests = 0;
    navigator.mediaDevices.getUserMedia = async () => {
      (window as any).__sensorRequests++;
      throw new Error('No physical capture in this regression');
    };
  });
  await page.goto('/apps/participant-web/mvp_with_precheck_1-updated.html');
  const result = await page.evaluate(async () => {
    const { PassiveValidTime } = await import(new URL('/apps/participant-web/js/session-runtime/passive-valid-time.mjs?v=20261122-validtime1', location.href).href);
    const { appendGazeHistory, buildSessionHeatmaps } = await import(new URL('/apps/participant-web/js/session-runtime/gaze-history.mjs?v=20261130-fixations1', location.href).href);
    const { createHeatmapAccumulator } = await import(new URL('/apps/participant-web/js/web-page/heatmap.js?v=20261130-fixations1', location.href).href);
    const { buildAggregatesPayload } = await import(new URL('/apps/participant-web/js/unified-aggregates-new.js?v=20261122-validtime1', location.href).href);
    const policy = { schemaVersion: 'passive_valid_time.v1', enabled: true, maxExtensionRatio: .5, minSegmentMs: 1000 };
    const data: any = { ids: { session: 'synthetic-long-capture' }, eyeTracking: [], events: [],
      lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' } };
    const runtime: any = {};
    const tracker = new PassiveValidTime({ startMs: 0, targetMs: 300000,
      onBreak: () => runtime.gazeHistory?.accumulator.breakContinuity() });
    runtime.validTimeTrial = tracker;
    let capture = 0;
    for (let index = 0; index < 14000; index++) {
      capture = Math.floor(index * 1000 / 30);
      const x = Math.floor(capture / 2000) % 2 ? 70 : 50;
      const sample = { t: 10000 + capture, tRelMs: capture, correctedX: x, correctedY: 50, x, y: 50,
        screenWidth: 100, screenHeight: 100, valid: true, onScreen: true, phase: 'cognitive_stimulus',
        blockId: 'b', trialId: 't', presentationId: 'p', stimulusId: 'std_simple_black_square',
        stimulusRect: { left: 0, top: 0, width: 100, height: 100 } };
      tracker.deferGaze(sample, row => appendGazeHistory(data, runtime, row), capture);
      tracker.observe(capture, capture % 20000 >= 19500 ? ['head_pose'] : []);
      if (tracker.done(capture)) break;
    }
    const validTime = tracker.snapshot(capture + 30, true);
    data.cognitiveResults = [{ blockId: 'b', trialId: 't', presentationId: 'p', stimulusId: 'std_simple_black_square',
      onsetMs: 0, responseMode: 'none', task_id: 'passive_viewing', qualityValid: true, validTime }];
    data.heatmaps = buildSessionHeatmaps(data, runtime);
    const restored = createHeatmapAccumulator({}, JSON.parse(JSON.stringify(data.heatmapState))).finalize();
    return { packet: buildAggregatesPayload(data, { forIngest: true }),
      definition: { blocks: [{ id: 'b', type: 'passive', content: { validTime: policy, responseMode: 'none',
        slides: [{ stimulusId: 'std_simple_black_square', duration: 300000 }] } }] },
      identicalRestore: JSON.stringify(restored) === JSON.stringify(data.heatmaps),
      sensorRequests: (window as any).__sensorRequests };
  });
  expect(result.sensorRequests).toBe(0);
  expect(result.identicalRestore).toBe(true);
  const trial = result.packet.cognitiveResults[0], entry = result.packet.gaze_analytics.presentations[0];
  expect(trial.validTime.acceptedMs).toBeGreaterThanOrEqual(300000);
  expect(trial.validTime.excludedSegments.length).toBeGreaterThan(10);
  expect(entry.fixationPoints.length).toBeGreaterThan(100);
  expect(entry.algorithm.version).toBe('1.3.0');
  expect(() => assertPublishedPassiveValidTime(result.packet, result.definition)).not.toThrow();
});
