import { test, expect } from '@playwright/test';
import { createRequire } from 'node:module';
import path from 'node:path';

const requireApi = createRequire(path.resolve(__dirname, '../../api/package.json'));
const { buildSessionMetrics, buildGroupSummary } = requireApi('./analytics/metrics');
const { definitions } = requireApi('../shared/passive-metrics');
const web = process.env.EMOCOG_WEB_URL || 'http://127.0.0.1:4173/apps/web';
const base = web + '/researcher.html?analyticsPreview=1';
const query = { metricIds: definitions.map((item: any) => item.id), filters: { qcChannels: ['task', 'gaze'] } };
const measured = { id: 105, participant_id: 'synthetic', features_payload: {
  bpm_summary: { bpmMean: 80, validSampleCount: 30, methodVersion: 'continuous_signals.v2' },
  respiration_summary: { resp_rate_mean: 12, resp_sample_count: 20, resp_available: true },
  blink_summary: { blinkCount: 0, blinkRatePerMin: 0 },
  attentionMetrics: { sampleCounts: { eyeSignals: 1800 }, global: { eyeDurationMs: 60000 } },
  perclos_summary: { windows: { '60s': { meanPct: 0 } } },
  body_pose_summary: { enabled: true, validSampleCount: 300, retainedValidSampleCount: 40,
    movementVelocityMean: .1, movementVelocityP95: .3 },
  emotion_summary: { n: 50, valence_mean: 0, arousal_mean: .2 }
} };

for (const language of ['ru', 'en']) test(`accepted-time trial shows actual seconds and readable exclusion reasons in ${language}`, async ({ page }) => {
  await page.goto(`${base}#/analytics/session-card`);
  await expect(page.locator('#analyticsApplyFilters')).toBeVisible();
  if (language === 'en') await page.locator('#langEn').click();
  await page.evaluate(() => {
    const api = (window as any).EmocogAnalyticsProduction, load = api.api.sessionSummary;
    api.api.sessionSummary = async (...args: any[]) => {
      const response = await load(...args);
      response.data.trialAttempts = [{ validTimePresent: true, presentationId: 'synthetic-valid-time',
        presentationIndex: 1, trialId: 'one', blockId: 'passive', attempt: 1, qualityValid: true, attemptStatus: 'accepted',
        validTime: { schemaVersion: 'passive_valid_time.v1', targetMs: 180000, acceptedMs: 180000,
          actualMs: 185000, maxDurationMs: 270000, extended: true, limitReached: false,
          acceptedSegments: [{ startMs: 0, endMs: 60000 }, { startMs: 65000, endMs: 185000 }],
          excludedSegments: [{ startMs: 60000, endMs: 65000, reasons: ['protocol_qc_fpsStable'] }] } }];
      return response;
    };
  });
  await page.locator('#analyticsApplyFilters').click();
  const timing = page.locator('[data-valid-time-trials]');
  await expect(timing).toBeVisible();
  await expect(timing).toContainText(language === 'en' ? 'Actual duration: 185 s' : 'Фактическая длительность: 185 с');
  await expect(timing).toContainText(language === 'en' ? 'Target time: 180 s' : 'Целевое время: 180 с');
  await timing.locator('summary').click();
  await expect(timing.locator('li')).toContainText(language === 'en' ? 'Analysis frame rate is below the protocol threshold' : 'Частота анализа ниже порога протокола');
  await expect(timing).not.toContainText('protocol_qc_fpsStable');
});

for (const language of ['ru', 'en']) test(`session exposes real background metrics and preserves zero vs missing in ${language}`, async ({ page }) => {
  await page.goto(`${base}#/analytics/session-card`);
  await expect(page.locator('#analyticsApplyFilters')).toBeVisible();
  if (language === 'en') await page.locator('#langEn').click();
  await page.evaluate(metrics => {
    const api = (window as any).EmocogAnalyticsProduction, load = api.api.sessionSummary;
    api.api.sessionSummary = async (...args: any[]) => {
      const response = await load(...args); response.data.metrics = metrics; return response;
    };
  }, buildSessionMetrics(measured, query));
  await page.locator('#analyticsApplyFilters').click();
  await page.locator('.ab-disclosure > summary').filter({ hasText: /Физиология и другие сигналы|Physiology and other signals/ }).click();
  const signals = page.locator('#analyticsPassiveSignals');
  await expect(signals.locator('[data-passive-metric]')).toHaveCount(definitions.length);
  await expect(signals.locator('[data-passive-metric="physiology.bpm_mean"]')).toContainText('80');
  await expect(signals.locator('[data-passive-metric="physiology.bpm_mean"]')).toContainText('continuous_signals.v2');
  await expect(signals.locator('[data-passive-metric="physiology.respiration_mean"]')).toContainText('12');
  await expect(signals.locator('[data-passive-metric="blink.count"]')).toContainText('0');
  const selected = await page.evaluate(() => {
    const api = (window as any).EmocogAnalyticsProduction; return api.buildAnalyticsQuery(api.store.state).metricIds;
  });
  expect(selected).toEqual(expect.arrayContaining(definitions.map((item: any) => item.id)));
  await page.evaluate(async metrics => {
    const api = (window as any).EmocogAnalyticsProduction, load = api.api.sessionSummary;
    api.api.sessionSummary = async (...args: any[]) => {
      const response = await load(...args); response.data.metrics = metrics; return response;
    };
    await api.store.loadSessionSummary();
  }, buildSessionMetrics({ ...measured, features_payload: {} }, query));
  await page.locator('.ab-disclosure > summary').filter({ hasText: /Физиология и другие сигналы|Physiology and other signals/ }).click();
  await expect(signals.locator('[data-passive-metric="physiology.bpm_mean"]')).toContainText(language === 'en' ? 'No data' : 'Нет данных');
  await expect(signals.locator('[data-passive-metric="physiology.respiration_mean"]')).not.toContainText('>0<');
  await signals.locator('a').click();
  await expect(page).toHaveURL(/analytics\/connectedness/);
});

test('group background metrics give each participant equal weight, not each frame', async ({ page }) => {
  const second = structuredClone(measured); second.id = 106; second.participant_id = 'second';
  second.features_payload.bpm_summary.bpmMean = 100;
  second.features_payload.bpm_summary.validSampleCount = 10000;
  await page.goto(`${base}#/analytics/group-comparison`);
  await expect(page.locator('#analyticsApplyFilters')).toBeVisible();
  await page.evaluate(metrics => {
    const api = (window as any).EmocogAnalyticsProduction, load = api.api.groupSummary;
    api.api.groupSummary = async (...args: any[]) => {
      const response = await load(...args); response.data.metrics = metrics;
      const rate = (percent: number) => ({ percent, observedMs: 10 * percent, measuredDurationMs: 1000, partial: false });
      response.data.physiologyCoverage = { truncated: false, entries: [{
        participantId: 'synthetic', blockId: 'passive-synthetic', durationMs: 1000,
        heartRate: { all: rate(90), medium: rate(70), high: rate(40) }, respiration: rate(75)
      }, {
        participantId: 'zero', blockId: 'passive-synthetic', durationMs: 2000,
        heartRate: { all: rate(0), medium: rate(0), high: rate(0) }, respiration: { ...rate(90), partial: true }
      }, {
        participantId: 'missing', blockId: 'passive-synthetic', durationMs: 1000,
        heartRate: { all: null, medium: null, high: null }, respiration: null
      }] };
      return response;
    };
  }, buildGroupSummary([measured, second], query).metrics);
  await page.locator('#analyticsApplyFilters').click();
  await page.locator('.ab-disclosure > summary').filter({ hasText: 'Физиология и другие сигналы' }).click();
  const pulse = page.locator('#analyticsPassiveSignals [data-passive-metric="physiology.bpm_mean"]');
  await expect(pulse).toContainText('90');
  await expect(pulse).toContainText('Участников: 2');
  const chooser = page.locator('#analyticsPassiveSignals select[data-hr-group-profile]');
  const matrix = page.locator('[data-physio-matrix]');
  await matrix.locator(':scope > summary').click();
  const member = (name: string) => matrix.getByRole('row').filter({ has: page.getByRole('rowheader', { name, exact: true }) });
  await expect(member('synthetic').locator('[data-physio-matrix-hr]')).toContainText('90%');
  await expect(member('synthetic').locator('[data-physio-matrix-rr]')).toContainText('75%');
  await expect(member('zero').locator('[data-physio-matrix-hr] meter')).toHaveAttribute('value', '0');
  await expect(member('zero').locator('[data-physio-matrix-rr]')).toContainText('Часть попыток: 00:01 / 00:02');
  await expect(member('missing').locator('[data-physio-matrix-hr]')).toContainText('Нет данных');
  await expect(member('missing').locator('meter')).toHaveCount(0);
  await matrix.locator('[data-physio-sort]').selectOption('hr');
  await expect(matrix.getByRole('rowheader')).toHaveText(['zero', 'synthetic', 'missing']);
  await matrix.locator('[data-physio-sort]').selectOption('rr');
  await expect(matrix.getByRole('rowheader')).toHaveText(['synthetic', 'zero', 'missing']);
  await expect(member('synthetic').getByRole('rowheader')).toHaveCSS('position', 'sticky');
  await expect(matrix.getByRole('columnheader').last()).toHaveCSS('position', 'sticky');
  await chooser.selectOption('high');
  await expect(member('synthetic').locator('[data-physio-matrix-hr]')).toContainText('40%');
  await expect(member('synthetic').locator('[data-physio-matrix-rr]')).toContainText('75%');
  await expect(page.locator('[data-hr-group-card="high"]')).toBeVisible();
  await expect(page.locator('[data-hr-group-card="all"]')).toBeHidden();
});

test('coverage matrix pages reset scrolling and retain keyboard focus at both ends', async ({ page }) => {
  await page.route('**/matrix-harness', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><main></main>' }));
  await page.goto('/matrix-harness');
  await page.addStyleTag({ url: '/apps/web/researcher-physiology-explorer.css' });
  await page.addScriptTag({ url: '/apps/shared/physiology-explorer.js' });
  await page.addScriptTag({ url: '/apps/web/researcher-physiology-explorer.js' });
  await page.evaluate(() => {
    const w = window as any, explorer = w.ResearcherPhysiologyExplorer;
    const main = document.querySelector('main')!;
    const tr = (_ru: string, en: string) => en;
    main.innerHTML = explorer.groupHtml(tr);
    const host = main.querySelector('details')!;
    host.open = true;
    const rate = { percent: 40, observedMs: 400, measuredDurationMs: 1000, partial: false };
    const entries = Array.from({ length: 48 }, (_, i) => ({
      participantId: 'P' + (i + 1), blockId: 'Block A', durationMs: 1000,
      heartRate: { all: rate, medium: null, high: null }, respiration: rate
    }));
    explorer.bindGroup(host, { entries }, { tr, escapeHtml: String, formatMetricNumber: String, blockName: String });
  });
  const viewport = page.getByRole('region', { name: 'Coverage table by block' });
  const status = page.locator('[data-physio-matrix-page]');
  const next = page.getByRole('button', { name: 'Next', exact: true });
  const previous = page.getByRole('button', { name: 'Previous', exact: true });
  await next.focus();
  await viewport.evaluate(el => { el.scrollTop = 500; });
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('25–48 / 48 participants');
  await expect(previous).toBeFocused();
  expect(await viewport.evaluate(el => el.scrollTop)).toBe(0);
  await viewport.evaluate(el => { el.scrollTop = 500; });
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('1–24 / 48 participants');
  await expect(next).toBeFocused();
  expect(await viewport.evaluate(el => el.scrollTop)).toBe(0);
});

test('active physiology reaches the aggregate worker once, before and after finalization', async ({ page }) => {
  await page.route('http://127.0.0.1:3000/**', route => route.fulfill({ status: 401, json: {} }));
  await page.goto(new URL('../participant-web/mvp_with_precheck_1-updated.html', web + '/').href);
  await page.waitForFunction(() => (window as any).__WECOG_STATE__?.runtime?.sessionRuntime);
  const result = await page.evaluate(async () => {
    const shared = (window as any).__WECOG_STATE__, runtime = shared.runtime.sessionRuntime;
    shared.sessionData.ids = { session: 'synthetic-active-physiology', participant: 'synthetic-participant' };
    shared.sessionData.events = [
      { type: 'stimulus_on', timestamp: 1000, blockId: 'b', trialId: 't', response_mode: 'keyboard' },
      { type: 'response', timestamp: 1400, blockId: 'b', trialId: 't', responded: true, rtMs: 400 },
      { type: 'trial_end', timestamp: 1400, blockId: 'b', trialId: 't', qualityValid: true, correct: true }
    ];
    const samples = [{ t: 1100, bpm: 80, published: true, respRate: 12, respConf: .8 }];
    const collector = { finalized: false, samples };
    runtime.framePipeline = { bpm: collector, getBpmSnapshot: () => ({ ready: true,
      sampleCount: 1, validSampleCount: 1, bpmMean: 80, validRespSampleCount: 1, respRateMean: 12 }) };
    const interim = await runtime.delivery.build();
    shared.sessionData.bpmRuns = [{ samples }]; collector.finalized = true;
    const final = await runtime.delivery.build();
    return [interim, final].map(packet => ({
      bpm: packet.rt_alignment.trials[0].windows.response.channels.bpm,
      respiration: packet.rt_alignment.trials[0].windows.response.channels.respiration,
      rawSent: !!packet.bpmRuns || !!packet.eyeTracking || !!packet.continuousSignalState,
      mean: packet.bpm_summary.bpmMean
    }));
  });
  for (const packet of result) {
    expect(packet.bpm).toMatchObject({ value: 80, n: 1, nValid: 1 });
    expect(packet.respiration).toMatchObject({ value: 12, n: 1, nValid: 1 });
    expect(packet.rawSent).toBe(false);
    expect(packet.mean).toBe(80);
  }
});
