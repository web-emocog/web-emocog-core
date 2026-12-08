import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test('413 retains the frozen final packet through reload, then retries it unchanged', async ({ page, baseURL }) => {
  let fixed = false, uploads = 0, firstBody = '';
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({ status: 401, json: {} }));
  await page.route('**/api/ingest', async route => {
    const body = route.request().postData()!;
    if (!firstBody) firstBody = body;
    expect(body).toBe(firstBody);
    const payload = JSON.parse(body);
    expect(route.request().headers()['idempotency-key']).toBe(payload.lifecycle.finishAttemptId);
    uploads++;
    return route.fulfill({ status: fixed ? 200 : 413, json: fixed
      ? { ingested: true, session_id: payload.ids.session, idempotent: true, proxy_ready: false,
        qc_validity: null, idempotency_key: payload.lifecycle.finishAttemptId,
        lifecycle_status: 'completed', completed_at: payload.lifecycle.completedAt }
      : { code: 'payload_too_large' } });
  });
  await page.goto(baseURL + '/apps/web/researcher.html?analyticsPreview=1#/overview');
  const before = await page.evaluate(async () => {
    const base = location.origin + '/apps/participant-web/js/session-runtime/';
    const { sendSessionFeature } = await import(base + 'ingest-transport.mjs?v=20261204-capacity1');
    const { SessionCheckpointStore } = await import(base + 'checkpoint-store.mjs');
    const { persistenceErrorCode, persistenceMessage } = await import(base + 'persistence-ui.mjs?v=20261130-size1');
    const { MAX_INGEST_BODY_BYTES } = await import(base + 'long-session-build-limits.mjs?v=20261204-capacity1');
    const { CheckpointBuilder } = await import(base + 'checkpoint-builder.mjs?v=20261204-capacity1');
    const { FrameScheduling } = await import(base + 'frame-scheduling.mjs?v=20261201-recovery1');
    const scheduling = new FrameScheduling(0);
    scheduling.source(1, 1); scheduling.start(2); scheduling.complete(12);
    const data = { schemaVersion: 'session_feature.v1', ids: { session: 'synthetic-browser-413', invitationCode: 'synthetic-only' },
      meta: { tech: { framePipeline: { version: 'frame_pipeline.v2', scheduling: scheduling.snapshot(5000) } } },
      lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
        finishAttemptId: 'synthetic-stable-finish', completedAt: '2026-11-30T12:00:00Z' }, events: [],
      cognitiveResults: Array.from({ length: 2500 }, (_, i) => ({ blockId: 'b', trialId: `trial-${i}`.padEnd(128, 't'),
        presentationId: `presentation-${i}`.padEnd(128, 'p'), stimulusId: 'synthetic'.padEnd(128, 's'),
        condition: 'synthetic'.padEnd(128, 'c'), expectedResponse: 'synthetic'.padEnd(128, 'e'),
        response: 'synthetic'.padEnd(128, 'r'), rt: null, qualityValid: true })) };
    sessionStorage.setItem('wecog_ingest_token:synthetic-browser-413:synthetic-only', 'synthetic-token');
    const wire = JSON.stringify(data);
    const result = await sendSessionFeature(data, { apiBase: location.origin + '/api', retries: 4, idempotencyKey: data.lifecycle.finishAttemptId });
    const session = { ids: data.ids, lifecycle: data.lifecycle, upload: { ok: false, httpStatus: 413 },
      pendingFinalUpload: { finishAttemptId: data.lifecycle.finishAttemptId, payload: data } };
    const store = new SessionCheckpointStore();
    await store.save(data.ids.session, session, { state: 'completed' });
    return { status: result.status, bytes: new TextEncoder().encode(wire).byteLength,
      code: persistenceErrorCode({ status: result.status }), message: persistenceMessage('tooLarge', 'ru'),
      unchanged: wire === JSON.stringify(data), mode: store.lastPersistenceMode,
      limit: MAX_INGEST_BODY_BYTES, checkpointLimit: new CheckpointBuilder().maxPayloadBytes };
  });
  expect(before.status).toBe(413);
  expect(before.code).toBe('tooLarge');
  expect(before.message).toContain('413');
  expect(before.unchanged).toBe(true);
  expect(before.mode).toBe('indexeddb');
  expect(before.bytes).toBeGreaterThan(2 * 1024 ** 2);
  expect(before.limit).toBe(24 * 1024 ** 2);
  expect(before.checkpointLimit).toBe(before.limit);
  expect(uploads).toBe(1);
  await page.reload();
  fixed = true;
  const after = await page.evaluate(async () => {
    const base = location.origin + '/apps/participant-web/js/session-runtime/';
    const { SessionCheckpointStore } = await import(base + 'checkpoint-store.mjs');
    const { sendSessionFeature } = await import(base + 'ingest-transport.mjs?v=20261204-capacity1');
    const store = new SessionCheckpointStore();
    const restored = await store.load('synthetic-browser-413');
    const saved = restored.sessionData.pendingFinalUpload;
    const wire = JSON.stringify(saved.payload);
    const result = await sendSessionFeature(saved.payload, { apiBase: location.origin + '/api', idempotencyKey: saved.finishAttemptId });
    if (result.ok) await store.clear('synthetic-browser-413');
    return { ok: result.ok, count: saved.payload.cognitiveResults.length,
      unchanged: wire === JSON.stringify(saved.payload), restoredStatus: restored.sessionData.upload.httpStatus,
      diagnosticFrames: saved.payload.meta.tech.framePipeline.scheduling.completedFrames };
  });
  expect(after).toEqual({ ok: true, count: 2500, unchanged: true, restoredStatus: 413, diagnosticFrames: 1 });
  expect(uploads).toBe(2);
});

test('the full-size participant result survives IndexedDB and a full JSON download', async ({ page, baseURL }) => {
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({ status: 401, json: {} }));
  await page.goto(baseURL + '/apps/participant-web/mvp_with_precheck_1-updated.html');
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.participantShellReady === true);
  const ready = await page.evaluate(async () => {
    const root = location.origin + '/apps/';
    const { capacitySession } = await import(root + 'api/tests/fixtures/capacity-session.mjs');
    const { SessionCheckpointStore } = await import(root + 'participant-web/js/session-runtime/checkpoint-store.mjs');
    const input = capacitySession();
    const options = { databaseName: 'wecog-capacity-e2e', sessionStorage: null };
    const writer = new SessionCheckpointStore(options);
    await writer.save(input.ids.session, input, { state: 'completed' });
    const reader = new SessionCheckpointStore(options);
    const stored = await reader.load(input.ids.session);
    Object.assign((window as any).__WECOG_STATE__.sessionData, stored.sessionData);
    return writer.lastPersistenceMode;
  });
  expect(ready).toBe('indexeddb');
  const pending = page.waitForEvent('download');
  await page.evaluate(() => (window as any).downloadData());
  const download = await pending;
  expect(download.suggestedFilename()).toBe('session_synthetic-capacity.json');
  const body = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(body.cognitiveResults).toHaveLength(5000);
  expect(body.experimentMeta.presentationPlan.actual).toHaveLength(5000);
  expect(body.physiologyIntervals.physiologySeries.heartRate.chunks).toHaveLength(192);
  expect(body.physiologyIntervals.physiologySeries.respiration.chunks).toHaveLength(192);
  expect(body.physiologyIntervals.gapLog.spans).toHaveLength(2000);
});
