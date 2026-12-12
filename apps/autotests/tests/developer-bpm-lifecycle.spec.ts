import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

async function downloadEmotionSnapshot(page: Page) {
  const pending = page.waitForEvent('download');
  await page.locator('#emotionDownload').focus();
  await page.keyboard.press('Enter');
  const file = await pending;
  expect(file.suggestedFilename()).toMatch(/^wecog-emotion-.*\.json$/);
  return JSON.parse(await readFile((await file.path())!, 'utf8'));
}

// Ownership/lifecycle tests only: no real sensors, models, face recording or physiological claims.
const origin = process.env.EMOCOG_WEB_ORIGIN || 'http://127.0.0.1:4173';
const engineModule = `
export class RppgEngine { update() { window.__updates++; return window.__output || null; } }
export class SessionReporter {
  constructor(options) { window.__reporterOptions = options; window.__reporters++; }
  push(value) { window.__reported.push(value); }
  finalize() { window.__finalized++; if (window.__reporterFailure) throw new Error('synthetic private finalize error'); return { samples: [] }; }
}
`;
const visionModule = `
export const FilesetResolver = { forVisionTasks: async path => { window.__wasmPath = path; return {}; } };
export const FaceLandmarker = { createFromOptions: async (resolver, options) => {
  window.__models++;
  window.__modelPath = options.baseOptions.modelAssetPath;
  window.__faceOptions = options;
  const task = { close() { window.__closed++; }, detectForVideo() {
    return { faceLandmarks: window.__landmarks ? [window.__landmarks] : [],
      facialTransformationMatrixes: window.__landmarks
        ? [{ data: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }] : [] };
  } };
  if (window.__stage === 'model') return new Promise((resolve, reject) => {
    window.__finishModel = () => resolve(task); window.__failModel = reject;
  });
  return task;
} };
export const ImageSegmenter = { createFromOptions: async () => ({
  close() {}, segmentForVideo(_frame, _time, callback) { callback({}); }
}) };
export const PoseLandmarker = { createFromOptions: async () => ({
  close() {}, detectForVideo() { return { landmarks: [] }; }
}) };
`;

async function boot(page: Page, stage = 'running', prefix = '', target = '/apps/web/developer/bpm-test.html', documentPolicy?: string) {
  let role = 'developer';
  await page.addInitScript(stage => {
    const w = window as any;
    localStorage.setItem('emocog_workspace_owner_v1', '1');
    localStorage.setItem('emocog_api_user', JSON.stringify({ id: 1, role: 'developer', email: 'synthetic@example.test' }));
    w.__stage = stage; w.__models = 0; w.__closed = 0; w.__cameraCalls = 0;
    w.__updates = 0; w.__reporters = 0; w.__finalized = 0; w.__streams = []; w.__reported = [];
    Object.defineProperty(window, 'Worker', { configurable: true, value: undefined });
    let presentedFrames = 0;
    HTMLVideoElement.prototype.requestVideoFrameCallback = function(callback) {
      return window.setTimeout(() => {
        if (!w.__pauseFrames) callback(performance.now(), { presentedFrames: ++presentedFrames } as VideoFrameCallbackMetadata);
      }, 33);
    };
    HTMLVideoElement.prototype.cancelVideoFrameCallback = handle => window.clearTimeout(handle);
    const nativeDraw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args: any[]) {
      if (!(args[0] instanceof HTMLVideoElement)) (nativeDraw as any).apply(this, args);
    };
    const objects = new WeakMap();
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      configurable: true, get() { return objects.get(this) || null; }, set(value) { objects.set(this, value); }
    });
    Object.defineProperty(HTMLMediaElement.prototype, 'readyState', { configurable: true, get: () => w.__stage === 'metadata' ? 0 : 2 });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => w.__stage === 'metadata' ? 0 : 320 });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => w.__stage === 'metadata' ? 0 : 240 });
    HTMLMediaElement.prototype.pause = () => {};
    HTMLMediaElement.prototype.play = () => w.__stage === 'play'
      ? new Promise(resolve => { w.__finishPlay = resolve; }) : Promise.resolve();
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getUserMedia: (constraints: MediaStreamConstraints) => {
        w.__cameraCalls++; w.__constraints = constraints;
        const track = Object.assign(new EventTarget(), { stops: 0, stop() { this.stops++; }, getSettings: () => ({ width: 320, height: 240, frameRate: 30 }) });
        const stream = { getTracks: () => [track], getVideoTracks: () => [track], track }; w.__streams.push(stream);
        if (w.__stage === 'camera') return new Promise(resolve => { w.__finishCamera = () => resolve(stream); });
        return Promise.resolve(stream);
      }
    } });
  }, stage);
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === 'http://127.0.0.1:3000') {
      const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,OPTIONS' };
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      return route.fulfill({ headers, json: url.pathname === '/auth/me'
        ? { id: 1, role, email: 'synthetic@example.test', csrf_token: 'synthetic-csrf' } : {} });
    }
    if (url.origin !== origin) return route.abort();
    if (stage === 'module-missing' && url.pathname.endsWith('/bpm-test.js')) return route.abort();
    if (url.pathname.includes('/rppg_alg/index.js')) return route.fulfill({ contentType: 'text/javascript', body: engineModule });
    if (url.pathname.endsWith('/vision_bundle.mjs')) return route.fulfill({ contentType: 'text/javascript', body: visionModule });
    if (documentPolicy && route.request().isNavigationRequest() && url.pathname === prefix + target) {
      const response = await route.fetch({ url: origin + target + url.search });
      return route.fulfill({ response, headers: { ...response.headers(), 'Permissions-Policy': documentPolicy } });
    }
    if (prefix && url.pathname.startsWith(prefix + '/')) {
      const response = await route.fetch({ url: origin + url.pathname.slice(prefix.length) + url.search });
      return route.fulfill({ response });
    }
    return route.continue();
  });
  await page.goto(origin + prefix + target);
  await expect(page.locator('#btnStart, #startBtn')).toBeVisible();
  const profile = page.locator('#diagnosticSignalProfile');
  if (await profile.count()) await profile.selectOption('protocol_signals.v1');
  return { setRole: (value: string) => { role = value; } };
}

async function start(page: Page) {
  await page.locator('#btnStart').click();
}

for (const [target, expected] of [['facial-atlas-test.html', true], ['emotion-test.html', false]] as const) {
  test(`v2 ${target} requests blendshapes only when required by the atlas`, async ({ page }) => {
    await boot(page, 'model', '', `/apps/web/developer/${target}`);
    await page.locator('#diagnosticSignalProfile').selectOption('protocol_signals.v2');
    await page.locator('#btnStart, #startBtn').click();
    await expect.poll(() => page.evaluate(() => (window as any).__faceOptions?.outputFaceBlendshapes)).toBe(expected);
    await page.locator('#btnStop, #stopBtn').click();
    await page.evaluate(() => (window as any).__finishModel());
  });
}

test('pagehide during pending camera acquisition cannot resurrect the test and stops late tracks', async ({ page }) => {
  await boot(page, 'camera'); await start(page);
  await expect.poll(() => page.evaluate(() => (window as any).__cameraCalls)).toBe(1);
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    (window as any).__finishCamera();
  });
  await expect(page.locator('#screen')).not.toHaveClass(/running/);
  await expect.poll(() => page.evaluate(() => (window as any).__streams[0].track.stops)).toBe(1);
  expect(await page.locator('#video').evaluate((video: HTMLVideoElement) => video.srcObject)).toBeNull();
});

for (const stage of ['model', 'camera', 'play', 'metadata']) {
  test(`Stop cancels ${stage}, releases resources, and a new run ignores the old result`, async ({ page }) => {
    await boot(page, stage); await start(page);
    await expect.poll(() => page.evaluate(stage => stage === 'model' ? (window as any).__models
      : stage === 'play' ? Number(!!(window as any).__finishPlay) : (window as any).__cameraCalls, stage)).toBe(1);
    await page.locator('#btnStop').click();
    await expect(page.locator('#btnStart')).toBeEnabled();
    await page.evaluate(stage => {
      const w = window as any;
      w.__late = stage === 'model' ? w.__finishModel : stage === 'camera' ? w.__finishCamera : stage === 'play' ? w.__finishPlay : () => document.getElementById('video')!.dispatchEvent(new Event('loadeddata'));
      w.__stage = 'running';
    }, stage);
    await start(page);
    if (stage === 'model' || stage === 'camera') {
      expect(await page.evaluate(stage => stage === 'model' ? (window as any).__models : (window as any).__cameraCalls, stage)).toBe(1);
      await page.evaluate(() => (window as any).__late());
    }
    await expect(page.locator('#screen')).toHaveClass(/running/);
    if (stage === 'play' || stage === 'metadata') await page.evaluate(() => (window as any).__late());
    await page.locator('#btnStop').click();
    await expect.poll(() => page.evaluate(() => (window as any).__closed)).toBe(2);
    expect(await page.evaluate(() => (window as any).__streams.map((stream: any) => stream.track.stops)))
      .toEqual(stage === 'model' ? [1] : [1, 1]);
    await expect(page.locator('#btnStart')).toBeEnabled();
    await expect(page.locator('#screen')).not.toHaveClass(/running/);
  });
}

for (const prefix of ['', '/audit-prefix']) {
  test(`same-origin module assets resolve at ${prefix || 'root'} without probing guessed ancestors`, async ({ page }) => {
    const probes: string[] = [];
    page.on('request', request => { if (request.url().includes('/rppg_alg/index.js')) probes.push(new URL(request.url()).pathname); });
    await boot(page, 'running', prefix); await start(page);
    await expect(page.locator('#screen')).toHaveClass(/running/);
    expect([...new Set(probes)]).toEqual([prefix + '/lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/index.js']);
    const paths = await page.evaluate(() => ({ wasm: (window as any).__wasmPath, model: (window as any).__modelPath }));
    expect(new URL(paths.wasm, origin + prefix + '/apps/web/developer/bpm-test.html').pathname)
      .toBe(prefix + '/apps/participant-web/js/vendor/mediapipe/wasm');
    expect(new URL(paths.model, origin + prefix + '/apps/web/developer/bpm-test.html').pathname)
      .toBe(prefix + '/apps/participant-web/js/vendor/mediapipe/models/face_landmarker.task');
    await page.locator('#btnStop').click();
  });
}

test('100 start/stop cycles retain no stage timers or video listeners and late frame callbacks cannot restart them', async ({ page }) => {
  await boot(page);
  const result = await page.evaluate(async () => {
    const w = window as any, frames = new Map(), timers = new Map(), listeners = new Set();
    const video = document.getElementById('video')!, nativeTimeout = window.setTimeout, nativeClear = window.clearTimeout;
    const add = video.addEventListener.bind(video), remove = video.removeEventListener.bind(video);
    video.addEventListener = ((type: string, fn: any, options: any) => { listeners.add(fn); add(type, fn, options); }) as any;
    video.removeEventListener = ((type: string, fn: any, options: any) => { listeners.delete(fn); remove(type, fn, options); }) as any;
    let id = 0;
    (video as HTMLVideoElement).requestVideoFrameCallback = fn => { frames.set(id, fn); return id++; };
    (video as HTMLVideoElement).cancelVideoFrameCallback = handle => { frames.delete(handle); };
    window.setTimeout = ((fn: any, ms: number) => {
      const handle = nativeTimeout(() => { timers.delete(handle); fn(); }, ms === 2000 ? 0 : ms); timers.set(handle, ms); return handle;
    }) as any;
    window.clearTimeout = handle => { timers.delete(handle); nativeClear(handle); };
    for (let i = 0; i < 100; i++) {
      document.getElementById('btnStart')!.click();
      let spins = 0;
      while (!document.getElementById('screen')!.classList.contains('running') || w.__reporters !== i + 1) {
        if (++spins > 1000) throw new Error('Synthetic start did not complete');
        await new Promise(resolve => nativeTimeout(resolve, 2));
      }
      const late = Array.from(frames.values())[0] as VideoFrameRequestCallback;
      if (frames.size !== 1 || typeof late !== 'function') throw new Error('A fully started run must own one video callback');
      document.getElementById('btnStop')!.click(); late(performance.now(), { presentedFrames: 1 } as VideoFrameCallbackMetadata);
      if (frames.size || timers.size || listeners.size) return { clean: false, iteration: i };
    }
    return { clean: true, models: w.__models, closed: w.__closed, finalized: w.__finalized,
      stopped: w.__streams.every((stream: any) => stream.track.stops === 1),
      cap: w.__reporterOptions.maxSamples, frames: frames.size, timers: timers.size, listeners: listeners.size };
  });
  expect(result).toEqual({ clean: true, models: 100, closed: 100, finalized: 100,
    stopped: true, cap: 7200, frames: 0, timers: 0, listeners: 0 });
});

for (const stage of ['model', 'camera', 'play', 'metadata']) {
test(`a pending ${stage} times out and late native results cannot change the error screen`, async ({ page }) => {
  await boot(page, stage);
  await page.clock.install(); await page.clock.pauseAt(new Date(Date.now() + 1000));
  await page.evaluate(() => document.getElementById('btnStart')!.click());
  await expect.poll(() => page.evaluate(stage => stage === 'model' ? (window as any).__models
    : stage === 'play' ? Number(!!(window as any).__finishPlay) : (window as any).__cameraCalls, stage)).toBe(1);
  await page.clock.runFor(31000);
  await expect(page.locator('#btnStart')).toBeEnabled();
  await expect(page.locator('#status')).toContainText('Время ожидания');
  await page.evaluate(stage => {
    const w = window as any;
    if (stage === 'model') w.__finishModel();
    if (stage === 'camera') w.__finishCamera();
    if (stage === 'play') w.__finishPlay();
    if (stage === 'metadata') document.getElementById('video')!.dispatchEvent(new Event('loadeddata'));
  }, stage);
  if (stage !== 'model') await expect.poll(() => page.evaluate(() => (window as any).__streams[0].track.stops)).toBe(1);
  await expect(page.locator('#screen')).not.toHaveClass(/running/);
  await expect.poll(() => page.evaluate(() => (window as any).__closed)).toBe(1);
});
}

test('stopping during a held model import never requests the camera or restarts after the import completes', async ({ page }) => {
  let pending = false, release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await boot(page);
  await page.route('**/vision_bundle.mjs', async route => {
    pending = true; await held;
    return route.fulfill({ contentType: 'text/javascript', body: visionModule });
  });
  await start(page); await expect.poll(() => pending).toBe(true);
  await page.locator('#btnStop').click();
  await expect.poll(() => page.evaluate(() => (window as any).WecogHttp.pendingCount())).toBe(0);
  release();
  await expect(page.locator('#btnStart')).toBeEnabled();
  expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(0);
  await expect(page.locator('#status')).toHaveText('Остановлено');
});

test('a stopped model failure does not trigger CPU fallback or expose its raw error', async ({ page }) => {
  await boot(page, 'model'); await start(page);
  await expect.poll(() => page.evaluate(() => (window as any).__models)).toBe(1);
  await page.locator('#btnStop').click();
  await page.evaluate(() => (window as any).__failModel(new Error('private@example.test /private/credential-fixture')));
  await expect(page.locator('#status')).toHaveText('Остановлено');
  expect(await page.evaluate(() => ({ models: (window as any).__models, camera: (window as any).__cameraCalls })))
    .toEqual({ models: 1, camera: 0 });
  await expect(page.locator('#status')).not.toContainText('credential-fixture');
});

test('canonical face settings are used and reporter failure cannot retain the camera', async ({ page }) => {
  await boot(page); await start(page);
  await expect(page.locator('#screen')).toHaveClass(/running/);
  expect(await page.evaluate(() => (window as any).__faceOptions)).toMatchObject({
    baseOptions: { delegate: 'GPU' }, numFaces: 1, minFaceDetectionConfidence: .5,
    minFacePresenceConfidence: .5, minTrackingConfidence: .5,
    outputFaceBlendshapes: true, outputFacialTransformationMatrixes: true
  });
  await page.evaluate(() => { (window as any).__reporterFailure = true; });
  await page.locator('#btnStop').click();
  await expect(page.locator('#btnStart')).toBeEnabled();
  expect(await page.evaluate(() => ({ closed: (window as any).__closed, stops: (window as any).__streams[0].track.stops })))
    .toEqual({ closed: 1, stops: 1 });
  await expect(page.locator('#status')).not.toContainText('synthetic private');
});

test('staff blocking stops a pending run, and a denied admission never requests camera access', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => { (window as any).WecogBpmAccess = Promise.resolve({ ok: false }); });
  await start(page);
  await expect(page.locator('#status')).toContainText('доступ');
  expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(0);
  await page.evaluate(() => {
    const w = window as any; w.WecogBpmAccess = Promise.resolve({ ok: true, user: { id: 1, role: 'developer' } }); w.__stage = 'camera';
  });
  await start(page);
  await expect.poll(() => page.evaluate(() => (window as any).__cameraCalls)).toBe(1);
  await page.evaluate(() => { window.dispatchEvent(new Event('wecog:staffsessionblocked')); (window as any).__finishCamera(); });
  await expect(page.locator('#btnStart')).toBeDisabled();
  await expect.poll(() => page.evaluate(() => (window as any).__streams[0].track.stops)).toBe(1);
  await expect(page.locator('#screen')).not.toHaveClass(/running/);
});

test('module loading failure has a visible bounded recovery state instead of an active dead Start button', async ({ page }) => {
  await boot(page, 'module-missing');
  await expect(page.locator('#status')).toContainText('Не удалось загрузить модуль');
  await expect(page.locator('#btnStart')).toBeDisabled();
  expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(0);
});

test('fresh server role revocation prevents camera access despite cached developer admission', async ({ page }) => {
  const auth = await boot(page); auth.setRole('researcher');
  await start(page);
  await expect(page.locator('#status')).toContainText('доступ');
  expect(await page.evaluate(() => ({ models: (window as any).__models, camera: (window as any).__cameraCalls })))
    .toEqual({ models: 0, camera: 0 });
});

test('server camera policy is reported accurately without weakening it or requesting a device', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => Object.defineProperty(document, 'permissionsPolicy', {
    configurable: true, value: { allowsFeature: () => false }
  }));
  await start(page);
  await expect(page.locator('#status')).toContainText('политикой этого сервера');
  expect(await page.evaluate(() => ({ models: (window as any).__models, camera: (window as any).__cameraCalls })))
    .toEqual({ models: 0, camera: 0 });
});

test('Emotion Test starts after staff admission with a camera-only document policy and stops its track', async ({ page }) => {
  await boot(page, 'running', '', '/apps/web/developer/emotion-test.html',
    'camera=(self), microphone=(), geolocation=()');
  await page.evaluate(() => (window as any).WecogDiagnosticAccess);
  expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(0);
  await page.locator('#startBtn').click();
  await expect(page.locator('#profilePerformance')).toContainText('FPS');
  expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(1);
  await page.locator('#stopBtn').click();
  expect(await page.evaluate(() => (window as any).__streams[0].track.stops)).toBe(1);
});

for (const width of [1280, 390]) {
  test(`Emotion diagnostic JSON reports missing data and survives stop at width ${width}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await boot(page, 'running', '', '/apps/web/developer/emotion-test.html');
    await expect(page.locator('#emotionDownload')).toBeDisabled();
    await page.locator('#startBtn').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#emotionCalibrationStatus')).toContainText('Сохраняйте нейтральное лицо');
    await expect(page.locator('#emotionSampleStatus')).toContainText('Пропуск: нет точек лица');
    await expect(page.locator('#emotion-raw-AU4')).toHaveText('—');
    await expect(page.locator('#emotion-adjusted-AU12')).toHaveText('—');
    await expect(page.locator('#emotion-candidate-adjusted-AU12')).toHaveText('—');
    await expect(page.locator('#emotionTrialStart')).toBeDisabled();
    const output = await downloadEmotionSnapshot(page);
    expect(output.latest.status).toBe('missing_landmarks');
    expect(output.counts.attempts).toBeGreaterThan(0);
    expect(output.counts.success).toBe(0);
    expect(output.latest.valence).toBeNull();
    expect(output.latest.rawAU).toBeNull();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.locator('#stopBtn').focus();
    await page.keyboard.press('Enter');
    const stopped = await downloadEmotionSnapshot(page);
    await expect(page.locator('#status')).toHaveText('Остановлено');
    await expect(page.locator('#emotionSampleStatus')).toContainText('последний снимок');
    await expect(page.locator('#qc-pause-overlay')).not.toBeVisible();
    expect(await downloadEmotionSnapshot(page)).toEqual(stopped);
    expect(await page.evaluate(() => (window as any).__streams[0].track.stops)).toBe(1);
    await page.locator('#emotionLiveDiagnostics').screenshot({path:testInfo.outputPath('emotion-comparison.png')});
  });
}

test('Emotion comparison uses shared frames and completes a labelled neutral trial', async ({page})=>{
  await boot(page,'running','','/apps/web/developer/emotion-test.html');
  await page.evaluate(()=>{
    const lm=Array.from({length:478},()=>({x:.5,y:.5,z:0}));
    const points: Record<string,number[]>={234:[.3,.5],454:[.7,.5],10:[.5,.25],152:[.5,.75],
      33:[.4,.42],133:[.46,.42],362:[.54,.42],263:[.6,.42],159:[.43,.4],145:[.43,.44],386:[.57,.4],374:[.57,.44],
      61:[.44,.62],291:[.56,.62],13:[.5,.61],14:[.5,.63],0:[.5,.6],17:[.5,.65],18:[.5,.68],1:[.5,.55],2:[.5,.57],
      107:[.44,.37],336:[.56,.37],70:[.38,.37],300:[.62,.37],117:[.38,.52],346:[.62,.52],203:[.47,.57],423:[.53,.57]};
    for(const [i,p] of Object.entries(points)) lm[Number(i)]={x:p[0],y:p[1],z:0};
    (window as any).__landmarks=lm;
    let time=0;
    Object.defineProperty(HTMLMediaElement.prototype,'currentTime',{configurable:true,get:()=>time+=1/30});
  });
  await page.locator('#startBtn').click();
  await expect(page.locator('#emotionTrialStart')).toBeEnabled({timeout:15000});
  await expect(page.locator('#emotionCandidateStatus')).toContainText('neutral');
  await expect(page.locator('#emotion-candidate-adjusted-AU4')).toHaveText('0.000');
  await page.locator('#emotionTrialStart').click();
  await expect(page.locator('#emotionTrialLabel')).toBeDisabled();
  await expect(page.locator('#emotionTrialStatus')).toContainText('Сохранено проб: 1',{timeout:8000});
  await page.locator('#stopBtn').click();
  const snapshot=await downloadEmotionSnapshot(page);
  expect(snapshot.schema).toBe('emotion_comparison.v1');
  expect(snapshot.counts.attempts).toBe(snapshot.candidate.counts.attempts);
  expect(snapshot.trials[0].commonValid).toBeGreaterThan(0);
  expect(snapshot.trials[0].candidateFalsePositiveFraction).toBe(0);
  expect(snapshot.trials[0].status).toBe('completed');
  expect(snapshot.candidate.latest.legacyUnclippedAU.AU1).toBeGreaterThan(1);
  expect(await page.evaluate(()=>(window as any).__models)).toBe(1);
  // Restart must not reuse either baseline or recorded trials.
  await page.locator('#startBtn').click();
  await expect(page.locator('#emotionDownload')).toBeEnabled();
  expect((await downloadEmotionSnapshot(page)).trials).toEqual([]);
  await page.locator('#stopBtn').click();
});

test('Emotion Test respects native Chromium document policy denial before models or device requests', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'Native Permissions-Policy enforcement regression for Chrome/Edge engine');
  await boot(page, 'running', '', '/apps/web/developer/emotion-test.html',
    'camera=(), microphone=(), geolocation=()');
  await page.evaluate(() => (window as any).WecogDiagnosticAccess);
  await page.locator('#startBtn').click();
  await expect(page.locator('#status')).toContainText('политикой этого сервера');
  expect(await page.evaluate(() => ({ models: (window as any).__models, camera: (window as any).__cameraCalls })))
    .toEqual({ models: 0, camera: 0 });
});

test('Emotion camera policy does not bypass a revoked developer role', async ({ page }) => {
  const auth = await boot(page, 'running', '', '/apps/web/developer/emotion-test.html',
    'camera=(self), microphone=(), geolocation=()');
  await page.evaluate(() => (window as any).WecogDiagnosticAccess);
  auth.setRole('researcher');
  await page.locator('#startBtn').click();
  await expect(page.locator('#status')).toContainText('доступ');
  expect(await page.evaluate(() => ({ models: (window as any).__models, camera: (window as any).__cameraCalls })))
    .toEqual({ models: 0, camera: 0 });
});

test('developer summaries never promote raw/held respiration or a held BPM to fresh measurements', async ({ page }) => {
  await boot(page);
  await page.evaluate(() => {
    const w = window as any;
    w.__landmarks = Array.from({ length: 478 }, (_, i) => ({ x: .3 + (i % 5) * .08, y: .25 + (i % 7) * .07, z: .01 }));
    let time = 0;
    Object.defineProperty(HTMLMediaElement.prototype, 'currentTime', { configurable: true, get: () => (time += 1 / 30) });
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(...args: any[]) {
      if (args[0] instanceof HTMLVideoElement) return;
      return (draw as any).apply(this, args);
    };
    w.__output = { published: false, bpmPublished: 70, publishReason: 'hold_last', confidence: .9,
      features: { respRateRaw: 18, respRate: 18, respConf: .9, respHeld: true } };
  });
  await start(page);
  await expect.poll(() => page.evaluate(() => (window as any).__reported.length)).toBeGreaterThan(0);
  await expect(page.locator('#respirationV')).toHaveText('—');
  expect(await page.evaluate(() => (window as any).__reported.every((row: any) => !row.published && row.features.respRate === null))).toBe(true);
  await page.evaluate(() => {
    const w = window as any; w.__reported = [];
    w.__output = { published: true, bpmPublished: 70, publishReason: 'ok', confidence: .9,
      features: { respRate: 16, respConf: .9, respHeld: false, respPublished: true } };
  });
  await expect(page.locator('#respirationV')).toHaveText('16.0');
  expect(await page.evaluate(() => (window as any).__reported.every((row: any) => row.published && row.features.respRate === 16))).toBe(true);
  await page.locator('#btnStop').click();
});

for (const [pagePath, button] of [
  ['/apps/web/developer/emotion-test.html', '#startBtn'],
  ['/apps/web/developer/body-pose-test.html', '#startBtn'],
  ['/apps/participant-web/test-qc-metrics.html', '#btnStart']
]) {
  test(`${pagePath} uses the protocol camera and one face analyzer; no measurement uploads`, async ({ page }) => {
    const writes: string[] = [];
    page.on('request', request => {
      if (['POST', 'PATCH', 'PUT'].includes(request.method())) writes.push(new URL(request.url()).pathname);
    });
    await boot(page, 'running', '', pagePath);
    expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(0);
    await page.locator(button).click();
    await expect(page.locator('#profilePerformance')).toContainText('FPS');
    const result = await page.evaluate(() => {
      const w = window as any;
      return { constraints: w.__constraints, calls: w.__cameraCalls, models: w.__models };
    });
    expect(result).toEqual({ calls: 1, models: 1, constraints: {
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, min: 15 } }
    } });
    await page.locator('#btnStop, #stopBtn').click();
    expect(await page.evaluate(() => (window as any).__streams[0].track.stops)).toBe(1);
    expect(writes).toEqual([]);
  });
}

test('audio diagnostic denies the microphone when the staff role changes', async ({ page }) => {
  const auth = await boot(page, 'running', '', '/apps/web/developer/audio-test.html');
  auth.setRole('researcher');
  await page.locator('#startBtn').click();
  await expect(page.locator('#status')).toContainText('Аудиомодуль недоступен');
  expect(await page.evaluate(() => (window as any).__cameraCalls)).toBe(0);
});

test('stalled video does not display the last completed analysis FPS as current', async ({ page }) => {
  await boot(page); await start(page);
  const performance = page.locator('#profilePerformance');
  await expect(performance).toContainText(/анализ: [1-9]\d* FPS/);
  await page.evaluate(() => { (window as any).__pauseFrames = true; });
  await expect(performance).toContainText('анализ: нет свежего окна', { timeout: 6000 });
  await expect(performance).toContainText('Источник: 0 FPS');
  await expect(performance).toContainText('Расчётная верхняя граница: — FPS');
  await page.locator('#btnStop').click();
});
