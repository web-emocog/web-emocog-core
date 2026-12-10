import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { ingestAcknowledgement } from './helpers/ingestAcknowledgement';

test('ordinary participant finish offers a separate and local comparison download', async ({ page }) => {
  const uploaded: unknown[] = [];
  await page.route('http://127.0.0.1:3000/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/ingest' && request.method() === 'POST') {
      uploaded.push(request.postDataJSON());
      return route.fulfill({ json: ingestAcknowledgement(request) });
    }
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' },
      json: url.pathname.endsWith('/ingest-token') ? { token: 'test-ingest-token' } : {} });
  });
  await page.goto('/apps/participant-web/mvp_with_precheck_1-updated.html');
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.participantShellReady);
  const button = page.getByRole('button', { name: /скачать json сравнения gaze on target|download gaze on target comparison json/i });
  await expect(button).toBeHidden();
  const cleanPayload = await page.evaluate(async () => {
    const app = window as any, state = app.__WECOG_STATE__;
    state.sessionData.ids = { session: 'gaze-comparison-session', participant: 'P-gaze-comparison', invitationCode: 'NOT-IN-COMPARISON' };
    const definition = { blocks: [{ id: 'real-protocol-block', type: 'task' }] };
    state.runtime.invitationProtocolDefinition = definition;
    const moduleUrl = new URL('js/gaze-tracker/gaze-session-comparison.mjs?v=20261208-block-choice1', location.href).href;
    const { createGazeComparison } = await import(moduleUrl);
    state.runtime.gazeComparison = createGazeComparison({ definition,
      participantId: state.sessionData.ids.participant, sessionId: state.sessionData.ids.session,
    });
    state.runtime.gazeComparison.calibration({ primary: 'baseline', fallbackReason: 'validation_coverage_incomplete', models: {} });
    state.runtime.taskContext = { blockId: 'real-protocol-block', attempt: 1, presentationId: 'passive-presentation-1' };
    state.runtime.currentPhase = 'cognitive_stimulus';
    state.flags.isRecording = true;
    const baseline = { valid: true, frameTimestamp: 100, correctedX: 400, correctedY: 400, onScreen: true,
      displayX: 400, displayY: 400, featureMethod: 'same_eye_iris.v2' };
    app.handleGazeUpdate(baseline, { t: 100, primary: 'baseline', baseline, eyePatch: null,
      cornerWidth: { ...baseline, correctedX: 450 } });
    const { PassiveValidTime } = await import(new URL('js/session-runtime/passive-valid-time.mjs?v=20261210-delivery-boundary1', location.href).href);
    const validTime = new PassiveValidTime({ startMs: 100, targetMs: 1000 });
    validTime.observe(100, ['head_pose']);
    validTime.observe(300, []);
    state.sessionData.cognitiveResults = [{
      ...state.runtime.taskContext, validTime: validTime.snapshot(300, true),
    }];
    const finishUrl = new URL('js/web-page/tests-updated.js?v=20261210-delivery-boundary1', location.href).href;
    const { finishSession } = await import(finishUrl);
    await finishSession();
    return state.sessionData.finalizedPayload ?? state.sessionData.pendingFinalUpload?.payload;
  });
  expect(cleanPayload.lifecycle.status).toBe('completed');
  await expect(button).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()]);
  expect(download.suggestedFilename()).toBe('gaze_coparation_id-P-gaze-comparison.json');
  const report = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(report).toMatchObject({ schemaVersion: 'gaze_on_target_comparison.v1', participantId: 'P-gaze-comparison',
    primary: 'baseline', fallbackReason: 'validation_coverage_incomplete',
    headPoseExclusions: { source: 'passive_valid_time.v1', timeBase: 'presentation_onset_ms', reason: 'head_pose',
      presentationsWithValidTime: 1, intervals: [{ blockId: 'real-protocol-block', presentationId: 'passive-presentation-1',
        attempt: 1, startMs: 0, endMs: 200 }] },
    session: { frames: 1, models: { baseline: { valid: 1 }, eyePatch: { missing: 1 }, cornerWidth: { valid: 1 } } } });
  expect(JSON.stringify(report)).not.toContain('NOT-IN-COMPARISON');
  for (const payload of [cleanPayload, ...uploaded]) {
    expect(JSON.stringify(payload)).not.toMatch(/gaze_on_target_comparison|cornerWidth|validation_coverage_incomplete|headPoseExclusions/);
  }
});
