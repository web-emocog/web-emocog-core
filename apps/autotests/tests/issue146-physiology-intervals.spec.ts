import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.beforeEach(async ({ page, baseURL }) => {
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === baseURL || ['blob:', 'data:'].includes(url.protocol) ? route.continue() : route.abort();
  });
});

test('the participant runtime counts sparse estimates and preserves the interrupted interval on reload', async ({ page }) => {
  await page.goto('/apps/participant-web/mvp_with_precheck_1-updated.html');
  await page.waitForFunction(() => Boolean((window as any).__WECOG_STATE__?.runtime?.sessionRuntime?.initialized));
  const before = await page.evaluate(async () => {
    const state = (window as any).__WECOG_STATE__;
    const runtime = state.runtime.sessionRuntime;
    // Wait for initial IndexedDB discovery before writing the test session.
    await runtime.checkpoints.load();
    state.sessionData.ids = { session: 'synthetic-interval-reload' };
    state.sessionData.startTime = Date.now();
    runtime.restorePhysiologyIntervals();
    runtime.beginBlock({ id: 'synthetic-rt', type: 'cognitive_task' });
    const start = performance.now();
    const cfg = { windowSec: 0, respiration: { windowSec: 0 }, updateEveryMs: 500 };
    const value = { published: true, bpm: 82, hrCandidateBpm: 83, confidence: .9, respRate: 14, respConf: .8,
      bpmMethodVersion: 'continuous_signals.v2', respMethodVersion: 'respiration_luma.log_peak.v2' };
    for (let i = 0; i <= 30; i++) {
      runtime.recordPhysiologyFrame(start + i * 50, i % 10 === 0 ? value : null, cfg, true);
    }
    // Missing face breaks coverage even when the next estimate is on schedule.
    runtime.recordPhysiologyFrame(start + 1750, null, cfg, false);
    runtime.recordPhysiologyFrame(start + 2000, value, cfg, true);
    await runtime.saveCheckpoint();
    const packet = await runtime.checkpointBuilder.build(state.sessionData);
    const intervals = state.sessionData.physiologyIntervals;
    const packed = intervals.physiologySeries, links: boolean[] = [];
    (window as any).WecogPhysiologySeries.walkChannel(packed.heartRate, 'heartRate', intervals.throughMs,
      (_t: number, _bpm: number, _score: number, connected: boolean) => links.push(connected));
    return { data: packet.physiology_intervals, storage: runtime.checkpoints.lastPersistenceMode, packed, links };
  });
  expect(before.storage).toBe('indexeddb');
  expect(before.data.blocks[0].status).toBe('in_progress');
  expect(before.data.physiologySeries).toBeUndefined();
  expect(before.links).toEqual([false, true, true, true, false]);
  expect(before.data.blocks[0].heartRate).toEqual({ mean: 82, count: 5, observedMs: 1500, methodVersion: 'continuous_signals.v2' });
  expect(before.data.blocks[0].respiration.methodVersion).toBe('respiration_luma.log_peak.v2');
  await page.reload();
  await expect.poll(() => page.evaluate(() => (window as any).__WECOG_STATE__?.runtime?.sessionRuntime?.reloadRecovery?.repeatRequired)).toBe(true);
  const after = await page.evaluate(() => {
    const state = (window as any).__WECOG_STATE__;
    const runtime = state.runtime.sessionRuntime;
    runtime.capturePhysiologyIntervals();
    return state.sessionData.physiologyIntervals;
  });
  expect(after.blocks[0]).toEqual({ ...before.data.blocks[0], status: 'interrupted' });
  expect(after.minutes[0].heartRate).toEqual(before.data.minutes[0].heartRate);
  expect(after.physiologySeries).toEqual(before.packed);
});

test('the session shows coverage, missing measurements and separate attempts in both languages', async ({ page }) => {
  await page.goto('/apps/web/researcher.html?analyticsPreview=1#/analytics/session-card');
  await expect(page.locator('#analyticsApplyFilters')).toBeVisible();
  await page.locator('#analyticsApplyFilters').click();
  await page.waitForFunction(() => (window as any).EmocogAnalyticsProduction?.store.state.summaryStatus === 'ready');
  await page.evaluate(() => {
    const w = window as any;
    w.setLang('en');
    const store = w.EmocogAnalyticsProduction.store;
    const data = store.state.summaryResponse.data;
    const row = { startMs: 0, endMs: 60000, heartRate: { mean: 81, count: 60, observedMs: 30000 },
      respiration: { mean: null, count: 0, observedMs: 0 } };
    const blockId = '<img src=x onerror="window.__physiologyXss=true">';
    data.physiologyIntervals = { schemaVersion: 'physiology_intervals.v1', throughMs: 120000, truncated: true, minutes: [row],
      blocks: [{ ...row, blockId, attempt: 1, status: 'repeat_required' },
        { ...row, startMs: 60000, endMs: 120000, blockId, attempt: 2, status: 'accepted' }] };
    data.physiologyIntervals.minutes.push({ ...row, startMs: 60000, endMs: 120000,
      heartRate: { mean: 83, count: 4, observedMs: 2000 },
      respiration: { mean: 9.375, count: 3, observedMs: 1800, methodVersion: 'respiration_luma.log_peak.v2' } });
    store.emit();
  });
  const panel = page.locator('#analyticsPhysiologyIntervals');
  const section = page.locator('.ab-disclosure').filter({ has: panel });
  await section.locator(':scope > summary').click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Interval history is incomplete');
  await expect(panel.locator('[data-physiology-limitation]')).toContainText('only the covered part');
  await expect(panel.locator('[data-physiology-limitation]')).toContainText('brightness');
  await expect(panel.locator('[data-physiology-valid-time]')).toContainText('could interrupt');
  await expect(page.locator('[data-respiration-limitation]')).toContainText('illumination');
  await panel.getByText('By minute').click();
  const minutes = panel.locator('[data-physiology-intervals="minutes"]');
  await expect(minutes.getByText('81 bpm')).toBeVisible();
  await expect(minutes.getByText('Estimates: 60 · Coverage: 00:30 / 01:00 · 50%')).toBeVisible();
  await expect(minutes.getByText('No data')).toBeVisible();
  await expect(minutes.getByText('Estimates: 3 · Coverage: 00:01.8 / 01:00 · 3%')).toBeVisible();
  await expect(minutes.getByText('9.4 breaths/min')).toBeVisible();
  await expect(minutes.locator('[data-interval-method]').filter({ hasText: 'respiration_luma.log_peak.v2' })).toBeVisible();
  await panel.getByText('By block and attempt').click();
  await expect(panel.getByText('Attempt 1 · Repeat required')).toBeVisible();
  await expect(panel.getByText('Attempt 2 · Accepted')).toBeVisible();
  await expect(panel.locator('[onerror]')).toHaveCount(0);
  await page.evaluate(() => { const w = window as any; w.setLang('ru'); w.EmocogAnalyticsProduction.store.emit(); });
  await section.locator(':scope > summary').click();
  await panel.getByText('По блокам и попыткам').click();
  await expect(panel.getByText('Попытка 1 · Потребовался повтор')).toBeVisible();
  await expect(panel.locator('[data-physiology-limitation]')).toContainText('только покрытую часть');
  await expect(panel.locator('[data-physiology-valid-time]')).toContainText('мог прерывать окно ЧСС и дыхания');
  await expect(page.locator('[data-respiration-limitation]')).toContainText('освещения');
});

test('heart-rate confidence profiles expose all rows without counting lower-confidence gaps', async ({ page }) => {
  await page.goto('/apps/web/researcher.html?analyticsPreview=1#/analytics/session-card');
  await page.locator('#analyticsApplyFilters').click();
  await page.waitForFunction(() => (window as any).EmocogAnalyticsProduction?.store.state.summaryStatus === 'ready');
  await page.evaluate(() => {
    const w = window as any;
    w.setLang('en');
    const store = w.EmocogAnalyticsProduction.store;
    const codec = w.WecogPhysiologySeries;
    const heart = new codec.ChannelRecorder('heartRate');
    const respiration = new codec.ChannelRecorder('respiration');
    for (let i = 0; i < 60; i++) heart.record(i * 500, [80,80,100,120][i % 4],
      [0.8, 0.9, 0.5, 0.25][i % 4], 750, 'research.pos_candidate_envelope.v1');
    for (let i = 0; i < 30; i++) respiration.record(i * 1000, 15, .13, 1500, codec.TORSO_METHOD);
    store.state.summaryResponse.data.physiologyIntervals = {
      schemaVersion: 'physiology_intervals.v1', throughMs: 30000, minutes: [], blocks: [],
      physiologySeries: { schemaVersion: codec.VERSION, heartRate: heart.snapshot(), respiration: respiration.snapshot() },
      gapLog: { truncated: false, spans: [{ channel: 'respiration', startMs: 29000, endMs: 30000, reason: 'chest_out_of_frame' }] },
    };
    store.state.summaryResponse.data.trialAttempts = [
      { presentationId: 'fixture-probe', presentationIndex: 3, presentationStartMs: 14000, presentationEndMs: 16000 }
    ];
    store.state.summaryResponse.data.connectedness = { trials: [{ trialIndex: 3, onsetMs: 0, endMs: 2000 }] };
    store.emit();
  });
  const panel = page.locator('#analyticsPhysiologyIntervals');
  await page.locator('.ab-disclosure').filter({ has: panel }).locator(':scope > summary').click();
  const profiles = panel.locator('[data-hr-confidence]');
  await profiles.locator('summary').click();
  await expect(panel.locator('[data-respiration-series]')).toContainText('Saved respiration series: 30 · Session coverage: 00:29 / 00:30 · 96.7%');
  await expect(profiles).toContainText('does not guarantee accuracy');
  await expect(profiles.locator('[data-rate-statistics]')).toContainText('Median: 90 bpm');
  await expect(profiles.locator('option')).toHaveText([
    'All (>20%) · 98.3%', 'Medium confidence (≥50%) · 50%', 'High confidence (≥80%) · 25%',
  ]);
  await expect(profiles.locator('tbody tr')).toHaveCount(50);
  await profiles.getByRole('button', { name: 'Next' }).click();
  await expect(profiles.locator('tbody tr')).toHaveCount(10);
  const select = profiles.getByRole('combobox');
  await select.selectOption('medium');
  await expect(profiles.locator('tbody tr')).toHaveCount(45);
  await select.selectOption('high');
  await expect(profiles.locator('tbody tr')).toHaveCount(30);
  await expect(profiles.locator('[data-rate-statistics]')).toContainText('Median: 80 bpm');
  await expect(profiles.locator('tbody')).not.toContainText('50%');
  await expect(profiles.getByRole('button', { name: 'Next' })).toBeDisabled();
  const respiration = panel.locator('[data-respiration-points]');
  await respiration.locator('summary').click();
  await expect(respiration).toContainText('Research series');
  await expect(respiration.locator('tbody tr')).toHaveCount(30);
  await expect(respiration.locator('[data-rate-statistics]')).toContainText('Observed-time mean: 15 breaths/min');
  const explorer = panel.locator('[data-physio-explorer]');
  await explorer.locator(':scope > summary').click();
  await expect(explorer.locator('[data-physio-profile-card]')).toHaveCount(3);
  await expect(explorer.locator('[data-physio-profile]')).toHaveValue('high');
  await explorer.locator('[data-physio-profile]').selectOption('medium');
  await expect(select).toHaveValue('medium');
  await expect(explorer.locator('[data-physio-coverage-channel="hr"]')).toContainText('00:15 / 00:30 · 50%');
  await expect(explorer.locator('[data-physio-coverage-channel="rr"]')).toContainText('00:29 / 00:30 · 96.7%');
  await expect(explorer.getByRole('list', { name: 'Gap legend' })).toContainText('Cause not recorded');
  await explorer.getByRole('button', { name: '15 s', exact: true }).click();
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('max', '15000');
  await expect(explorer.getByRole('combobox', { name: 'Jump to trial' }).locator('option')).toHaveCount(2);
  await explorer.getByRole('combobox', { name: 'Jump to trial' }).selectOption({ label: 'Trial 3 · 14 s' });
  await expect(explorer.getByRole('spinbutton', { name: 'From, s' })).toHaveValue('13');
  await expect(explorer.getByRole('spinbutton', { name: 'To, s' })).toHaveValue('17');
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('aria-valuetext', /^14 s · HR:/);
  await explorer.getByRole('button', { name: 'Whole session' }).click();
  await explorer.locator('.physio-explorer-gaps > summary').click();
  await expect(explorer.locator('[data-physio-gaps]')).toContainText('Chest region out of frame');
  await expect(explorer.locator('[data-physio-gaps]')).toContainText('Below profile threshold');
  await explorer.getByRole('spinbutton', { name: 'From, s' }).fill('0.5');
  await explorer.getByRole('spinbutton', { name: 'To, s' }).fill('4');
  await explorer.getByRole('button', { name: 'Show interval' }).click();
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('max', '3500');
  await explorer.locator('[data-physio-cursor]').press('End');
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('aria-valuetext', '4 s · End of slice (excluded)');
  const [download] = await Promise.all([page.waitForEvent('download'), explorer.getByRole('button', { name:'Download slice CSV' }).click()]);
  expect(download.suggestedFilename()).toBe('physiology-slice.csv');
  const content = await readFile((await download.path())!, 'utf8');
  expect(content).toContain('estimate,heartRate,medium,research.pos_candidate_envelope.v1,beats/min,500,,80,0.9,false,,500,4000');
  expect(content).toContain('profile_threshold,500,4000');
  expect(content).toContain('estimate,respiration,,research.torso_multiscale_bounded.v1,breaths/min,1000,,15,0.13,false,,500,4000');
  await explorer.getByRole('spinbutton', { name: 'From, s' }).fill('5');
  await explorer.getByRole('button', { name: 'Show interval' }).click();
  await expect(explorer.locator('[data-physio-status]')).toContainText('start must precede end');
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('max', '3500');
  await explorer.getByRole('spinbutton', { name: 'From, s' }).fill('0.1');
  await explorer.getByRole('spinbutton', { name: 'To, s' }).fill('0.2');
  await explorer.getByRole('button', { name: 'Show interval' }).click();
  await explorer.locator('[data-physio-cursor]').press('Home');
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('aria-valuetext', /HR: Covered time; no recorded point in the slice/);
  await expect(explorer.locator('[data-physio-coverage-channel="hr"]')).toContainText('100%');
  await page.setViewportSize({ width: 600, height: 900 });
  const plots = explorer.getByRole('region', { name: 'Heart rate and respiration plots' });
  expect(await plots.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
});

test('empty optical channels retain diagnostic causes but do not claim zero measured coverage', async ({ page }) => {
  await page.goto('/apps/web/researcher.html?analyticsPreview=1#/analytics/session-card');
  await page.locator('#analyticsApplyFilters').click();
  await page.waitForFunction(() => (window as any).EmocogAnalyticsProduction?.store.state.summaryStatus === 'ready');
  await page.evaluate(() => {
    const w = window as any, store = w.EmocogAnalyticsProduction.store, codec = w.WecogPhysiologySeries;
    w.setLang('en');
    store.state.summaryResponse.data.physiologyIntervals = { throughMs: 10000, minutes: [], blocks: [],
      physiologySeries: { schemaVersion: codec.VERSION, heartRate: new codec.ChannelRecorder('heartRate').snapshot(),
        respiration: new codec.ChannelRecorder('respiration').snapshot() },
      gapLog: { spans: [{ channel: 'respiration', startMs: 0, endMs: 5000, reason: 'chest_out_of_frame' }] },
    };
    store.emit();
  });
  const panel = page.locator('#analyticsPhysiologyIntervals');
  await page.locator('.ab-disclosure').filter({ has: panel }).locator(':scope > summary').click();
  const explorer = panel.locator('[data-physio-explorer]');
  await explorer.locator(':scope > summary').click();
  await expect(explorer.locator('[data-physio-profile]')).toBeDisabled();
  await expect(explorer.locator('[data-physio-coverage-channel] span')).toHaveText(['No saved series', 'No saved series']);
  await expect(explorer.locator('[data-physio-cursor]')).toHaveAttribute('aria-valuetext', /Respiration: Chest region out of frame/);
  await expect(panel.locator('[data-respiration-series]')).toContainText('No saved series');
});

test('respiration peak refinement is identical in the browser engine and preserves publication gates', async ({ page }) => {
  await page.goto('/apps/participant-web/run_new.html');
  const result = await page.evaluate(async () => {
    const base = location.origin + '/lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/';
    const { estimateRespirationRate, RESPIRATION_METHOD_VERSION } = await import(base + 'signal/respiration.js?v=20261107-resp1');
    const { publishedRespiration } = await import(location.origin + '/apps/participant-web/js/session-runtime/continuous-bpm.js?v=20261204-capacity1');
    const { RppgEngine } = await import(base + 'index.js?v=20261204-capacity1');
    const { RppgEngine: Direct } = await import(base + 'RppgEngine.js?v=20261204-capacity1');
    const estimate = estimateRespirationRate(Array.from({ length: 200 }, (_, i) => Math.sin(2 * Math.PI * 9 / 60 * i / 10)), 10);
    const features = { respRate: estimate.bpm, respConf: estimate.conf, respPublished: true };
    return { rate: estimate.bpm, confidence: estimate.conf, method: RESPIRATION_METHOD_VERSION,
      sameEngine: RppgEngine === Direct, fresh: publishedRespiration(features),
      held: publishedRespiration({ ...features, respHeld: true }),
      rejected: publishedRespiration({ ...features, respConf: .19 }) };
  });
  expect(result.method).toBe('respiration_luma.log_peak.v2');
  expect(result.sameEngine).toBe(true);
  expect(result.rate).toBeCloseTo(8.93324160235, 8);
  expect(result.confidence).toBeCloseTo(.38362911935, 8);
  expect(result.fresh).toBe(result.rate);
  expect(result.held).toBeNull();
  expect(result.rejected).toBeNull();
});
