import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const BASE = process.env.EMOCOG_WEB_URL || '/apps/web';
const researcher = (route: string) => `${BASE}/researcher.html?analyticsPreview=1#/${route}`;

test.beforeEach(async ({ page }) => {
  await page.goto(researcher('analytics/session-card'));
  await page.evaluate(() => {
    localStorage.removeItem('emocog_analytics_query_draft_v1');
    localStorage.removeItem('emocog_analytics_plan_draft');
  });
  await page.reload();
  await expect(page.locator('#analyticsProjectFilter')).toBeVisible();
});

test('research estimates and accepted observations have separate coverage in the session', async ({page}) => {
  await page.locator('#analyticsApplyFilters').click();
  await page.waitForFunction(() => (window as any).EmocogAnalyticsProduction.store.state.summaryStatus === 'ready');
  await page.evaluate(() => {
    const w = window as any;
    w.setLang('en');
    const store = w.EmocogAnalyticsProduction.store;
    store.state.summaryResponse.data.qualityAssessment = { signals: [
      { channel: 'heart_rate', status: 'missing', coverageFraction: 0 },
      { channel: 'respiration', status: 'missing', coverageFraction: 0 },
      { channel: 'heart_rate_candidates', status: 'available', coverageFraction: .7538 },
      { channel: 'respiration_candidates', status: 'available', coverageFraction: .662 }
    ] };
    store.emit();
  });
  const rows = page.locator('[data-measurement-status] .ab-signal-coverage div');
  await expect(rows.filter({hasText:'Heart rate: accepted values'})).toContainText('No observations');
  await expect(rows.filter({hasText:'Respiration: accepted values'})).toContainText('No observations');
  await expect(rows.filter({hasText:'Heart rate: research estimates'})).toContainText('75.4%');
  await expect(rows.filter({hasText:'Respiration: research estimates'})).toContainText('66.2%');
});

test('reset reloads the newest publication roster and metrics, ignoring a late older response', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { api, store, buildAnalyticsQuery } = (window as any).EmocogAnalyticsProduction;
    const s = store.state;
    s.protocols = [{ id: 9, versions: ['publication:2', 'publication:1'] }];
    Object.assign(s.query, { projectId: '1', protocolId: '9', protocolVersion: 'publication:1',
      sessionId: '11', includeIncompleteSessions: true });
    s.sessions = [{ id: 11 }];
    s.filterOptions = { ...s.filterOptions, selectedMetricIds: ['task.rt_mean_ms'] };
    const requests: string[] = [];
    let releaseOld!: (rows: unknown[]) => void, releaseNew!: (rows: unknown[]) => void;
    api.sessions = (query: any) => {
      requests.push(`roster:${query.protocolVersion}:${query.includeIncompleteSessions}`);
      return new Promise(resolve => {
        if (query.protocolVersion === 'publication:1') releaseOld = resolve;
        else releaseNew = resolve;
      });
    };
    api.filterOptions = async (query: any) => {
      requests.push(`options:${query.protocolVersion}`);
      return { ...s.filterOptions, selectedMetricIds: [query.protocolVersion === 'publication:2' ? 'task.accuracy_pct' : 'task.rt_mean_ms'] };
    };
    let prematureApply = false;
    api.createSnapshot = async () => { prematureApply = true; };
    const old = store.loadSessions();
    const reset = store.resetFilters();
    await store.apply();
    const during = { version: s.query.protocolVersion, session: s.query.sessionId, roster: s.sessions.length, status: s.status };
    releaseNew([{ id: 22, protocol_version: 'publication:2' }]);
    await reset;
    releaseOld([{ id: 11, protocol_version: 'publication:1' }]);
    await old;
    const query = buildAnalyticsQuery(s);
    return { during, requests, prematureApply, version: query.protocolVersion, sessions: query.filters.sessionIds,
      newMetric: query.metricIds.includes('task.accuracy_pct'), oldMetric: query.metricIds.includes('task.rt_mean_ms') };
  });
  expect(result).toEqual({
    during: { version: 'publication:2', session: '', roster: 0, status: 'loading' },
    requests: ['roster:publication:1:true', 'options:publication:1', 'roster:publication:2:false', 'options:publication:2'],
    prematureApply: false, version: 'publication:2', sessions: [22], newMetric: true, oldMetric: false,
  });
});

test('AOI remains block-scoped when training and main share one stimulus', async ({ page }) => {
  await page.evaluate(() => {
    // @ts-expect-error application globals
    stimuliList = [{ id: 'shared-stimulus', name: 'Shared stimulus', type: 'image', url: '' }];
    // @ts-expect-error application test state
    window.__trainingAois = [];
    // @ts-expect-error application test state
    window.__mainAois = [];
    // @ts-expect-error application global
    openAoiEditor('shared-stimulus', {
      initialAois: [],
      // @ts-expect-error application test state
      onPersist: (aois: unknown[]) => { window.__mainAois = JSON.parse(JSON.stringify(aois)); }
    });
  });
  await page.locator('#aoiRect').click();
  const stage = page.locator('#aoiSvg');
  const box = await stage.boundingBox();
  if (!box) throw new Error('AOI stage has no bounding box');
  await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.25);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.65, { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('#aoiName')).toBeVisible();
  await page.locator('#aoiName').fill('Main target');
  await page.locator('#aoiTarget').check();
  await page.locator('#aoiSave').click();
  const scoped = await page.evaluate(() => ({
    // @ts-expect-error application test state
    training: window.__trainingAois,
    // @ts-expect-error application test state
    main: window.__mainAois
  }));
  expect(scoped.training).toEqual([]);
  expect(scoped.main).toHaveLength(1);
  expect(scoped.main[0]).toMatchObject({ name: 'Main target', shape: 'rectangle', isTarget: true });
  for (const point of scoped.main[0].points) {
    expect(point.x).toBeGreaterThanOrEqual(0);
    expect(point.x).toBeLessThanOrEqual(1);
    expect(point.y).toBeGreaterThanOrEqual(0);
    expect(point.y).toBeLessThanOrEqual(1);
  }
});

test('analytics plan preserves training/main overrides', async ({ page }) => {
  const result = await page.evaluate(() => {
    const blocks = [
      { id: 'training', type: 'cognitive_task', content: { useAOI: false, aoiDefinitions: {} } },
      { id: 'main', type: 'cognitive_task', content: { useAOI: true, aoiDefinitions: { shared: [{ id: 'aoi-1' }] } } }
    ];
    // @ts-expect-error application global
    const api = window.EmocogAnalyticsPlan;
    const plan = api.normalizePlan({
      schemaVersion: '1.0',
      defaultPackages: ['data_quality', 'task_performance'],
      selectedMetricIds: ['task.accuracy_pct'],
      blockOverrides: {
        training: { packages: ['data_quality'], selectedMetricIds: ['qc.valid_gaze_pct'] },
        main: { packages: ['data_quality', 'aoi_attention'], selectedMetricIds: ['qc.valid_gaze_pct', 'aoi.dwell_time_ms'] }
      }
    }, blocks);
    api.save('e2e-plan', plan, blocks);
    return api.load('e2e-plan', blocks);
  });
  expect(result.blockOverrides.training.selectedMetricIds).not.toContain('aoi.dwell_time_ms');
  expect(result.blockOverrides.main.selectedMetricIds).toContain('aoi.dwell_time_ms');
});

test('existing runtime-shaped protocols restore their stimuli in the editor', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('emocog_my_experiments', JSON.stringify([{
      id: 'runtime-shaped-edit',
      title: 'Published protocol',
      protocolId: 'published-protocol',
      status: 'draft',
      savedStep: 3,
      blocks: [{
        id: 'published-task',
        type: 'cognitive_task',
        label: 'Published task',
        taskType: 'simple_rt',
        blockConfig: {
          taskType: 'simple_rt',
          stimulusDuration: 1200,
          stimuliSource: 'library',
        },
        trials: [{
          stimulusId: 'std_simple_black_square',
          condition: 'target',
          action: 'space',
          duration: 1200,
          repetitions: 3,
        }],
      }],
    }]));
    // @ts-expect-error application global
    const builder = ExperimentBuilderView({
      experimentId: 'runtime-shaped-edit',
      startStep: 3,
    });
    document.getElementById('view')?.replaceChildren(builder);
  });

  await expect(page.locator('#view')).toContainText('Published task');
  await expect(page.locator('#view')).toContainText('3 проб');
  await page.locator('.open-trials-btn').click();
  await expect(page.locator('#trialsContainer')).toBeVisible();
  await expect(page.locator('.t-stimulus').first()).toHaveValue('std_simple_black_square');
});

test('session dashboard hides backend failure details but logs them technically', async ({ page }) => {
  const technicalLogs: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error') technicalLogs.push(message.text());
  });
  await page.evaluate(async () => {
    // @ts-expect-error application global
    const production = window.EmocogAnalyticsProduction;
    production.store.state.snapshot = { id: 'snapshot-error-regression' };
    production.store.state.dirty = false;
    production.api.sessionSummary = async () => {
      throw new Error('404 — Session is not included in the snapshot');
    };
    await production.store.loadSessionSummary();
  });

  await expect(page.getByRole('heading', { name: 'Карточка сессии недоступна' })).toBeVisible();
  await expect(page.getByText('Session is not included in the snapshot')).toHaveCount(0);
  await expect(page.locator('#analyticsSummaryRetry')).toBeVisible();
  expect(technicalLogs.some(line => line.includes('Session is not included in the snapshot'))).toBeTruthy();
});

test('uploaded heatmap media is authenticated and one unavailable file does not discard other contexts', async ({ page }) => {
  await page.locator('#analyticsApplyFilters').click();
  await expect(page.locator('.analytics-heatmap-canvas')).toBeVisible();
  const template = await page.evaluate(async () => {
    const production = (window as any).EmocogAnalyticsProduction;
    const snapshot = production.store.state.snapshot;
    const response = await production.api.sessionVisuals(105, snapshot);
    const first = response.data.contexts[0];
    first.stimulus.contentUrl = '/stimuli/42/content';
    if (first.heatmap?.stimulus) first.heatmap.stimulus.contentUrl = '/stimuli/42/content';
    const unavailable = structuredClone(first);
    unavailable.stimulus.contentUrl = '/stimuli/404/content';
    if (unavailable.heatmap?.stimulus) unavailable.heatmap.stimulus.contentUrl = '/stimuli/404/content';
    response.data.contexts = [first, unavailable];
    return response;
  });
  let contentRequests = 0;
  await page.route('**/stimuli/42/content', route => {
    contentRequests += 1;
    return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') });
  });
  await page.route('**/stimuli/404/content', route => route.fulfill({ status: 503, json: { error: 'Media unavailable' } }));
  const media = await page.evaluate(async template => {
    const production = (window as any).EmocogAnalyticsProduction;
    (window as any).EmocogAnalyticsPreviewFixture = null;
    (window as any).apiGet = async () => structuredClone(template);
    const response = await production.api.sessionVisuals(105, production.store.state.snapshot);
    production.store.state.visualResponse = response;
    production.store.state.visualStatus = 'ready';
    production.store.emit();
    return response.data.contexts.map((context: any) => ({ url: context.stimulus.contentUrl, error: context.stimulus.contentError }));
  }, template);
  expect(contentRequests).toBe(1);
  expect(media[0].url).toMatch(/^blob:/);
  expect(media[1].url).toBeNull();
  expect(media[1].error).toContain('503');
  await expect(page.locator('.analytics-stimulus-media').first()).toBeVisible();
  await expect(page.locator('.analytics-stimulus-fallback:visible')).toHaveCount(1);
  await expect(page.locator('.analytics-stimulus-fallback:visible')).toContainText('Данные анализа сохранены');
  await expect(page.locator('.analytics-heatmap-canvas').first()).toBeVisible();
});

for (const changeAccount of [false, true]) test(`heatmap backgrounds share four download slots and deduplicate versions${changeAccount ? ' across account changes' : ''}`, async ({ page }) => {
  await page.locator('#analyticsApplyFilters').click();
  await expect(page.locator('.analytics-heatmap-canvas')).toBeVisible();
  const result = await page.evaluate(async changeAccount => {
    const app = window as any;
    const production = app.EmocogAnalyticsProduction;
    const snapshot = production.store.state.snapshot;
    const template = await production.api.sessionVisuals(105, snapshot);
    const first = template.data.contexts[0];
    template.data.contexts = Array.from({ length: 24 }, (_, index) => {
      const context = structuredClone(first);
      context.stimulus.contentUrl = `/stimuli/${500 + index}/content`;
      if (context.heatmap?.stimulus) context.heatmap.stimulus.contentUrl = context.stimulus.contentUrl;
      return context;
    });
    app.EmocogAnalyticsPreviewFixture = null;
    app.apiGet = async () => structuredClone(template);
    let active = 0, peak = 0, calls = 0;
    const pending: (() => void)[] = [];
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    app.WecogHttp.blob = async () => {
      calls++;
      peak = Math.max(peak, ++active);
      if (changeAccount) await new Promise<void>(resolve => pending.push(resolve));
      else await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return new Blob([bytes], { type: 'image/png' });
    };
    const loading = production.api.sessionVisuals(105, snapshot).then((value: any) => ({ value, error: '' }),
      (error: Error) => ({ value: null, error: error.message }));
    if (!changeAccount) {
      const loaded = await loading;
      return { calls, peak, urls: loaded.value.data.contexts.map((c: any) => c.stimulus.contentUrl), error: loaded.error };
    }
    for (let count = 0; calls < 4 && count < 100; count++) await new Promise(resolve => setTimeout(resolve, 5));
    if (calls !== 4) throw new Error('The download queue did not reach four active requests');
    app.dispatchEvent(new Event('wecog:researcherauthenticated'));
    pending.forEach(resolve => resolve());
    const old = await loading;
    const retiredCalls = calls;
    app.WecogHttp.blob = async () => {
      calls++;
      return new Blob([bytes], { type: 'image/png' });
    };
    const current = await production.api.sessionVisuals(105, snapshot);
    return { calls, peak, retiredCalls, urls: current.data.contexts.map((c: any) => c.stimulus.contentUrl), error: old.error };
  }, changeAccount);
  expect(result.peak).toBe(4);
  expect(result.calls).toBe(changeAccount ? 28 : 24);
  expect(result.urls).toHaveLength(24);
  expect(new Set(result.urls).size).toBe(24);
  expect(result.urls.every((url: string) => url.startsWith('blob:'))).toBe(true);
  if (changeAccount) {
    expect(result.retiredCalls).toBe(4);
    expect(result.error).toContain('scope changed');
  } else expect(result.error).toBe('');
});

test('completed session shows every AOI heatmap without selection filters and exports the same snapshot', async ({ page }) => {
  await expect(page.locator('#analyticsBlockFilter')).toHaveCount(0);
  await expect(page.locator('#analyticsStimulusFilter')).toHaveCount(0);
  const uploadedStimulusLocation = await page.evaluate(() => {
    const appWindow = window as typeof window & {
      API_BASE?: string;
      EmocogAnalyticsProduction: { stimulusContentUrl: (path: string) => string };
    };
    return {
      apiBase: String(appWindow.API_BASE || '').replace(/\/$/, ''),
      contentUrl: appWindow.EmocogAnalyticsProduction.stimulusContentUrl('/stimuli/58/content'),
    };
  });
  expect(uploadedStimulusLocation.contentUrl).toBe(`${uploadedStimulusLocation.apiBase}/stimuli/58/content`);
  await page.locator('#analyticsApplyFilters').click();
  await expect(page.getByText(/Тепловые карты участника/).first()).toBeVisible();
  await expect(page.locator('.analytics-stimulus-image')).toBeVisible();
  await expect(page.locator('.analytics-heatmap-canvas')).toBeVisible();
  const targetAoiRow = page.locator('td').filter({ hasText: 'Целевая область' }).first();
  await targetAoiRow.scrollIntoViewIfNeeded();
  await expect(targetAoiRow).toBeVisible();
  await expect(page.locator('.analytics-layer-toggle[data-layer="aoi"]')).toBeVisible();
  const snapshot = await page.evaluate(() => {
    // @ts-expect-error application global
    const state = window.EmocogAnalyticsProduction.store.state;
    return { id: state.snapshot.id, hash: state.snapshot.datasetHash, qcMode: state.snapshot.queryEcho.filters.qcMode };
  });
  expect(snapshot.qcMode).toBe('all');
  const canvas = page.locator('.analytics-heatmap-canvas');
  const before = await canvas.boundingBox();
  await page.setViewportSize({ width: 980, height: 760 });
  await page.waitForTimeout(150);
  const after = await canvas.boundingBox();
  expect(before && after && before.width).not.toBe(after && after.width);
  expect(after && after.width).toBeGreaterThan(0);
  await page.locator('#analyticsOpenExport').click();
  await expect(page.getByText(snapshot.id, { exact: true })).toBeVisible();
  await page.locator('#analyticsExportFormat').selectOption('json');
  await page.locator('#analyticsExportContent').selectOption('both');
  const downloadPromise = page.waitForEvent('download');
  await page.locator('#analyticsExportDownload').click();
  const download = await downloadPromise;
  const path = await download.path();
  if (!path) throw new Error('Export download path is unavailable');
  const bundle = JSON.parse(await readFile(path, 'utf8'));
  expect(bundle.snapshot.id).toBe(snapshot.id);
  expect(bundle.snapshot.datasetHash).toBe(snapshot.hash);
  expect(bundle.snapshot.queryEcho.filters.qcMode).toBe(snapshot.qcMode);
  expect(bundle.counts.sessions).toBe(1);
  expect(bundle.longData.some((row: { value: unknown; status: string }) => row.value === null && row.status !== 'computed')).toBeTruthy();
  expect(bundle.longData.every((row: { value: unknown; status: string }) => row.value !== null || row.status !== 'computed')).toBeTruthy();
  expect(bundle.dataDictionary.length).toBeGreaterThan(0);
  const csv = await page.evaluate(() => {
    // @ts-expect-error application global
    const api = window.EmocogAnalyticsProduction;
    return api.exportBundleCsv(api.buildExportBundle(api.store.state, 'both'));
  });
  expect(csv).toContain('rowType,snapshotId,datasetHash');
  expect(csv).toContain('dictionary');
  expect(csv).not.toContain('undefined');
});

test('group N and export N match; Russian and English status text is available', async ({ page }) => {
  await page.goto(researcher('analytics/group-comparison'));
  await expect(page.locator('#analyticsApplyFilters')).toBeVisible();
  await page.locator('details > summary').first().click();
  await page.locator('#analyticsBlockFilter').selectOption('main-block');
  await page.locator('#analyticsStimulusFilter').selectOption('stimulus-42');
  await page.locator('#analyticsApplyFilters').click();
  await expect(page.getByText('Состав выборки')).toBeVisible();
  const relation = page.locator('#analyticsParticipantRelation');
  await relation.locator('summary').click();
  await expect(relation.locator('.ab-mark')).toHaveCount(12);
  await relation.locator('#abRelationY').selectOption('0');
  await expect(relation).toContainText('Выберите два разных показателя');
  const counts = await page.evaluate(() => {
    // @ts-expect-error application global
    const state = window.EmocogAnalyticsProduction.store.state;
    // @ts-expect-error application global
    const api = window.EmocogAnalyticsProduction;
    const bundle = api.buildExportBundle(state, 'both');
    api.validateExportBundle(bundle, state);
    return bundle.counts;
  });
  expect(counts).toEqual({ participants: 12, sessions: 12, observations: 288 });
  await page.locator('#langEn').click();
  await expect(page.getByText('Sample composition')).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Group' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.analytics-heatmap-canvas')).toHaveAttribute('role', 'img');
});
