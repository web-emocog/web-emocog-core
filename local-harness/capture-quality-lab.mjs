import { PrecheckAnalyzer } from '../apps/participant-web/js/precheck-analyzer/index.js?v=20261210-delivery-boundary1';
import { ContinuousBpmCollector } from '../apps/participant-web/js/session-runtime/continuous-bpm.js';
import { getFramePixels } from '../apps/participant-web/js/session-runtime/frame-pixels.mjs';
import { observeVideoFrames } from '../apps/participant-web/js/session-runtime/video-frames.mjs';
import { ILLUMINATION_THRESHOLDS as LIGHT } from '../apps/participant-web/js/precheck-analyzer/thresholds.js?v=20261210-delivery-boundary1';
import { physiologyCaptureReasons } from '../apps/participant-web/js/session-runtime/physiology-capture-policy.mjs?v=20261204-capacity1';
import { precheckFrameReasons } from './capture-quality-policies.mjs';
import { createPublicationJournal, freshPublicationValues, observeFresh, JOURNAL_LIMIT } from './capture-quality-journal.mjs';
export { observeFresh } from './capture-quality-journal.mjs';

const MAX_MS = 15 * 60 * 1000;
const ROW_LIMIT = 1800;
const REGIONS = [
  ['leftCheek', 'Левая щека'], ['rightCheek', 'Правая щека'], ['forehead', 'Лоб'],
  ['leftPeriocular', 'Левая область глаз'], ['rightPeriocular', 'Правая область глаз'],
];
const COLUMNS = ['tMs', 'yaw', 'pitch', 'roll', 'qualityAllowed', 'hrFresh', 'rrFresh',
  'hrConfidence', 'rrConfidence', 'hrObservedMs', 'rrObservedMs', 'analyzed', 'delivered',
  'leftCheekMean', 'rightCheekMean', 'foreheadMean', 'leftPeriocularMean', 'rightPeriocularMean',
  'regionalRatio', 'sideDifference', 'leftEyeToCheekRatio', 'rightEyeToCheekRatio', 'maxClippedFraction',
  'captureRejectMask', 'poseStable', 'eyesCentered', 'eyeOffsetX', 'eyeOffsetY',
  'engineCalls', 'engineEmissions', 'hrWarmupRemainingMs', 'rrWarmupRemainingMs', 'phase', 'precheckRejectMask'];
const REASONS = {
  analysis_error: 'Ошибка анализа кадра', face_missing: 'Лицо не обнаружено',
  pose_unmeasured: 'Положение головы не измерено', pose_tilted: 'Поворот или наклон превышает 8°/8°/6°',
  pose_unstable: 'Голова ещё нестабильна', light_too_dark: 'Недостаточно света',
  light_too_bright: 'Слишком яркий свет на коже', light_uneven: 'Неравномерный свет на лице',
  light_eye_shadow: 'Тени под глазами', light_glare: 'Сработал порог засвета на коже',
  light_unmeasured: 'Не все области освещения измерены', capture_data_missing: 'Нет данных того же кадра',
  capture_clock_mismatch: 'Не совпадают временные метки кадра', capture_result_stale: 'Результат кадра устарел',
  engine_unavailable: 'Модуль физиологии не готов', capture_rejected: 'Кадр отклонён модулем физиологии',
  capture_before_measurement: 'Кадр получен до явного старта измерения',
  precheck_distance: 'Расположите лицо целиком в кадре на подходящем расстоянии',
  precheck_centering: 'Для пречека расположите глаза ближе к центру кадра',
  precheck_pose: 'Для пречека держите лицо прямо и неподвижно',
  precheck_eyes: 'Для пречека нужны измеренные открытые глаза',
  precheck_camera_pending: 'Для оценки частоты камеры нужна секунда наблюдения',
  precheck_camera_fps: 'Доставка кадров камеры ниже 22 FPS',
};
const REASON_KEYS = Object.keys(REASONS);
const mask = reasons => reasons.reduce((value, code) => {
  const index = REASON_KEYS.indexOf(code); return index < 0 ? value : value | (1 << index);
}, 0);
const count = (counts, key) => { counts[key] = (Object.hasOwn(counts, key) ? counts[key] : 0) + 1; };
const finite = value => Number.isFinite(value) ? value : null;
const fmt = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits) : 'нет данных';
const safely = fn => { try { fn(); } catch { /* Cleanup must continue after a closed resource. */ } };
const localHost = host => ['localhost', '127.0.0.1', '[::1]'].includes(host);
const lightText = {
  optimal: 'условия допустимы', too_dark: 'слишком темно', too_bright: 'слишком ярко',
  glare: 'засвет / блики', eye_shadow: 'тени вокруг глаз', uneven: 'неравномерный свет',
  insufficient_data: 'недостаточно региональных данных', error: 'ошибка анализа', unknown: 'нет данных',
};

const channel = () => ({ previous: null, last: null, observedMs: 0, fresh: false });

export function createCaptureQualityLab(doc = document, win = window) {
  const el = id => doc.getElementById(id);
  const video = el('video');
  let current = null, report = null, disposed = false;
  const set = (id, value) => { el(id).textContent = value; };
  const live = run => current === run && !run.stopped && !disposed;
  const now = () => win.performance.now();
  const clearFresh = run => {
    for (const c of [run.hr, run.rr]) { c.previous = null; c.fresh = false; }
  };
  function disposeModels(run) {
    safely(() => run.analyzer?.dispose());
    safely(() => run.collector?.finalize('local_stop'));
    run.analyzer = null;
    run.collector = null;
    run.diagnosticEngine = null;
  }
  function releaseStream(stream) {
    for (const track of stream?.getTracks() || []) safely(() => track.stop());
  }
  function stop(message = 'Остановлено. Камера выключена.') {
    const run = current;
    if (!run) return;
    run.stopped = true;
    run.ended = now();
    current = null;
    run.abort.abort();
    safely(() => run.observer?.stop());
    win.clearInterval(run.timer);
    win.clearTimeout(run.deadline);
    for (const track of run.stream?.getTracks() || []) track.removeEventListener('ended', run.onEnded);
    releaseStream(run.stream);
    run.stream = null;
    video.pause();
    video.srcObject = null;
    clearFresh(run);
    disposeModels(run);
    render(run);
    set('status', message);
    el('start').disabled = disposed || doc.hidden || !localHost(win.location.hostname);
    el('stop').disabled = true;
    el('measure').disabled = true;
  }
  function bounded(promise, run, ms = 30000) {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        win.clearTimeout(timer);
        run.abort.signal.removeEventListener('abort', aborted);
        error ? reject(error) : resolve(value);
      };
      const aborted = () => finish(new Error('cancelled'));
      const timer = win.setTimeout(() => finish(new Error('timeout')), ms);
      run.abort.signal.addEventListener('abort', aborted, { once: true });
      Promise.resolve(promise).then(value => finish(null, value), error => finish(error));
      if (run.abort.signal.aborted) aborted();
    });
  }
  function renderRegions(illumination) {
    const d = illumination?.diagnostics;
    const body = el('regions');
    body.replaceChildren();
    for (const [key, name] of REGIONS) {
      const r = d?.regions?.[key];
      const measured = Number.isFinite(r?.mean) && r?.sampleCount >= LIGHT.minRegionalPixels;
      const issues = [];
      if (measured) {
        if (r.mean < LIGHT.tooDark) issues.push('темно');
        if (r.mean > LIGHT.tooBright) issues.push('ярко');
        if (r.clippedFraction > LIGHT.maxClippedFraction) issues.push('засвет');
        const ratio = key === 'leftPeriocular' ? d.leftEyeToCheekRatio
          : key === 'rightPeriocular' ? d.rightEyeToCheekRatio : null;
        if (Number.isFinite(ratio) && ratio < LIGHT.minEyeToCheekRatio) issues.push('тень');
      }
      const row = doc.createElement('tr');
      for (const text of [name, fmt(measured ? r.mean : null),
        !measured ? 'нет данных ROI' : issues.join(', ') || 'локально без нарушений']) {
        const cell = doc.createElement('td'); cell.textContent = text; row.append(cell);
      }
      body.append(row);
    }
    set('lighting', `Освещение кожи по изображению: ${lightText[illumination?.status] || 'нет данных'}`);
    set('light-details', `Отношение регионов: ${fmt(d?.regionalRatio, 2)}; разница сторон: ${fmt(d?.sideDifference, 2)}; глаза / щека: ${fmt(d?.leftEyeToCheekRatio, 2)} / ${fmt(d?.rightEyeToCheekRatio, 2)}; засвет: ${fmt(Number.isFinite(d?.maxClippedFraction) ? d.maxClippedFraction * 100 : null)}%.`);
  }
  function renderQuality(run, frame, acceptable) {
    const clock = now();
    const signature = run.reasons.join(',');
    if (clock - run.lastQualityUi < 250 && run.lastQualityAllowed === acceptable && run.lastReasonSignature === signature) return;
    run.lastQualityUi = clock;
    run.lastQualityAllowed = acceptable;
    run.lastReasonSignature = signature;
    set('quality', run.phase !== 'measuring' ? 'Внутренние модули ещё не обрабатывают кадры.' : acceptable ? 'Кадр передан внутренним проверкам ЧСС и дыхания.'
      : `Расчёт не получает кадры: ${run.reasons.map(code => REASONS[code]).join('; ')}.`);
    set('framing', frame.face?.detected === true && ['yaw', 'pitch', 'roll'].every(axis => Number.isFinite(frame.pose?.[axis]))
      && frame.pose?.eyesCentering?.centered === false
      ? 'Глаза смещены от центра картинки. Это подсказка для пречека/взгляда, а не причина остановки ЧСС и дыхания.' : '');
    set('angles', `Yaw: ${fmt(frame.pose?.yaw)}°; pitch: ${fmt(frame.pose?.pitch)}°; roll: ${fmt(frame.pose?.roll)}°`);
    renderRegions(frame.illumination);
  }
  function render(run) {
    const clock = run.ended ?? now();
    const elapsed = run.began === null ? 0 : Math.max(0, clock - run.began);
    const measuredMs = run.measurementBegan === null ? 0 : Math.max(0, clock - run.measurementBegan);
    set('elapsed', `Камера: ${fmt(elapsed / 1000)} с; измерение: ${fmt(measuredMs / 1000)} с (лимит 15 минут от «Старт»)`);
    set('analysis-fps', fmt(elapsed > 0 ? run.analyzed * 1000 / elapsed : null));
    set('delivered-fps', fmt(elapsed > 0 ? run.delivered * 1000 / elapsed : null));
    if (run.phase !== 'measuring') set('signal-state', 'Измерение ещё не запущено: пройдите пречек и нажмите «Начать измерение».');
    else if (run.reasons.length) set('signal-state', 'Сначала нужны пригодные кадры. Минимальное окно после восстановления: ЧСС 5 с, дыхание 10 с.');
    else if (run.warmup.hr > 0 || run.warmup.rr > 0) set('signal-state',
      `Накопление свежих данных: ЧСС ещё минимум ${fmt(run.warmup.hr / 1000)} с; дыхание ${fmt(run.warmup.rr / 1000)} с. Это не гарантия публикации.`);
    else set('signal-state', `Минимальное время накоплено. Вызовов движка: ${run.engineCalls}; расчётов: ${run.engineEmissions}; последняя причина ЧСС: ${run.engineReason || 'ещё нет ответа'}; дыхание: ${run.respReason || 'ещё нет ответа'}.`);
    const methods = { 'video-frame-callback': 'счётчик доставленных кадров',
      'decoded-frame-counter': 'счётчик декодирования (может включать пропуски)',
      'media-time-estimate': 'оценка по медиавремени, не точный FPS',
      'video-callback-count': 'число уведомлений, нижняя оценка' };
    set('cadence', `Доставка: ${methods[run.method] || 'ещё нет кадров'}. FPS анализа не равен FPS доставки.`);
    for (const [id, c] of [['hr', run.hr], ['rr', run.rr]]) {
      const age = c.last ? Math.max(0, clock - c.last.timestamp) : null;
      const fresh = !run.stopped && c.fresh && age <= run.cadence + Math.min(250, run.cadence / 2);
      set(id, c.last ? `${fmt(c.last.value)}; ${fresh ? 'свежая' : 'не свежая'}; возраст ${fmt(age / 1000)} с` : 'Нет свежих данных');
      const coverage = measuredMs > 0 ? `${fmt(c.observedMs / measuredMs * 100)}%` : 'нет данных';
      set(`${id}-coverage`, `${fmt(c.observedMs / 1000)} с / ${fmt(measuredMs / 1000)} с (${coverage})`);
    }
    if (run.stopped || run.lastCapture === null || clock - run.lastCapture > 1000) {
      run.lastQualityAllowed = null;
      set('quality', 'Нет свежего кадра. Прежние условия не подтверждены.');
      set('angles', 'Yaw: нет данных; pitch: нет данных; roll: нет данных');
      renderRegions(null);
      run.precheck.ready = false;
      el('measure').disabled = true;
    }
    renderPublications(run);
    el('download').disabled = run.rows.length === 0;
  }
  function renderPublications(run) {
    const latest = run.journal.latest();
    const signature = JSON.stringify(latest);
    if (signature === run.lastPublicationUi) return;
    run.lastPublicationUi = signature;
    for (const id of ['hr', 'rr']) {
      const row = latest[id];
      set(`accepted-${id}-value`, row ? fmt(row[3]) : 'Нет публикаций');
      set(`accepted-${id}-time`, row ? `${fmt(row[2] / 1000)} с` : 'нет данных');
    }
  }
  function retain(run, frame, allowed, sample) {
    if (frame.timestamp - run.lastRow < 500) return;
    run.lastRow = frame.timestamp;
    run.rowCount++;
    const d = frame.illumination?.diagnostics;
    const values = freshPublicationValues(sample);
    run.rows.push([
      frame.timestamp - run.began, finite(frame.pose?.yaw), finite(frame.pose?.pitch), finite(frame.pose?.roll),
      allowed ? 1 : 0, values.hr, values.rr, finite(sample?.confidence), finite(sample?.respConf),
      run.hr.observedMs, run.rr.observedMs, run.analyzed, run.delivered,
      ...REGIONS.map(([key]) => finite(d?.regions?.[key]?.mean)),
      ...['regionalRatio', 'sideDifference', 'leftEyeToCheekRatio', 'rightEyeToCheekRatio', 'maxClippedFraction'].map(key => finite(d?.[key])),
      mask(run.reasons), frame.pose?.isStable === undefined ? null : Number(frame.pose.isStable === true),
      frame.pose?.eyesCentering?.centered === undefined ? null : Number(frame.pose.eyesCentering.centered === true),
      finite(frame.pose?.eyesCentering?.deviation?.x), finite(frame.pose?.eyesCentering?.deviation?.y),
      run.engineCalls, run.engineEmissions, finite(run.warmup.hr), finite(run.warmup.rr),
      run.phase === 'measuring' ? 1 : 0, mask(run.precheck.reasons),
    ]);
    if (run.rows.length > ROW_LIMIT) run.rows.shift();
  }
  function instrumentEngine(run) {
    const engine = run.collector?.engine;
    if (!engine || run.diagnosticEngine === engine || typeof engine.update !== 'function') return;
    run.diagnosticEngine = engine;
    run.engineReason = null; run.respReason = null;
    const update = engine.update.bind(engine);
    engine.update = input => {
      run.engineCalls++;
      const output = update(input);
      if (output) {
        run.engineEmissions++;
        const emission = run.journal.recordEngine(output, { ...run.emissionSource, timestamp: input.timestampMs });
        run.pendingEmission = emission;
        const code = emission?.hrReason ?? 'unspecified';
        run.engineReason = code;
        run.respReason = emission?.rrReason ?? 'unspecified';
        if (Object.hasOwn(run.engineReasons, code) || Object.keys(run.engineReasons).length < 64) count(run.engineReasons, code);
        count(run.respReasons, run.respReason);
      }
      return output;
    };
  }
  function updatePrecheck(run, frame, timestamp, sameCapture, hasData) {
    const state = run.precheck;
    state.reasons = precheckFrameReasons(frame);
    const elapsed = timestamp - run.began;
    if (elapsed < 1000) state.reasons.push('precheck_camera_pending');
    else if (run.delivered * 1000 / elapsed < 22) state.reasons.push('precheck_camera_fps');
    if (!sameCapture) state.reasons.push('capture_clock_mismatch');
    if (!hasData) state.reasons.push('capture_data_missing');
    if (now() - timestamp > 1000) state.reasons.push('capture_result_stale');
    if (state.reasons.length || (state.lastTimestamp !== null && timestamp - state.lastTimestamp > 250)) {
      state.streak = 0; state.since = null;
    }
    if (state.reasons.length === 0 && (state.lastTimestamp === null || timestamp > state.lastTimestamp)) {
      state.since ??= timestamp; state.streak++;
    }
    state.lastTimestamp = timestamp;
    state.ready = state.reasons.length === 0 && state.streak >= 15 && timestamp - state.since >= 400;
    if (run.phase === 'precheck') {
      state.frames++;
      for (const reason of state.reasons) count(state.rejections, reason);
    }
    set('precheck-state', run.phase === 'measuring' ? 'Пречек завершён перед стартом. Текущие индикаторы ниже не заменяют проверки модулей.'
      : state.ready ? 'Пречек пройден. Можно начать измерение.' : `Пречек: подготовка (${state.streak}/15 устойчивых кадров).`);
    set('precheck-reasons', state.reasons.length ? state.reasons.map(code => REASONS[code]).join('; ')
      : state.ready ? 'Условия подготовки соблюдены.' : 'Удерживайте условия до устойчивого прохождения.');
    el('measure').disabled = run.phase !== 'precheck' || !state.ready;
  }
  async function analyze(run, timestamp, wallTimestamp) {
    run.inFlight = true;
    try {
      const frame = await run.analyzer.analyzeFrame(video, { timestamp, wallTimestamp });
      if (!live(run)) return;
      if (now() >= run.expires) { stop('Лимит 15 минут достигнут. Камера выключена.'); return; }
      run.analyzed++;
      const pixels = getFramePixels(frame);
      const sameCapture = frame?.timestamp === timestamp && frame?.wallTimestamp === wallTimestamp;
      updatePrecheck(run, frame, timestamp, sameCapture, !!pixels);
      const measuring = run.phase === 'measuring';
      const allowed = measuring && run.collector.setCaptureQuality(frame);
      run.reasons = physiologyCaptureReasons(frame);
      if (!pixels) run.reasons.push('capture_data_missing');
      if (!sameCapture) run.reasons.push('capture_clock_mismatch');
      if (now() - timestamp > 1000) run.reasons.push('capture_result_stale');
      if (measuring && timestamp < run.measurementBegan) run.reasons.push('capture_before_measurement');
      if (measuring && !run.collector.ready && run.collector.ready !== undefined) run.reasons.push('engine_unavailable');
      if (measuring && !allowed && run.reasons.length === 0) run.reasons.push('capture_rejected');
      const usable = allowed && run.reasons.length === 0;
      if (measuring) for (const reason of run.reasons) count(run.captureRejections, reason);
      if (usable) {
        run.captureAccepted++;
        if (run.goodSince === null || (run.lastAnalyzed !== null && timestamp - run.lastAnalyzed > 250)) run.goodSince = timestamp;
        run.longestGoodSpanMs = Math.max(run.longestGoodSpanMs, timestamp - run.goodSince);
      } else run.goodSince = null;
      const span = run.goodSince === null ? 0 : timestamp - run.goodSince;
      run.warmup = { hr: Math.max(0, 5000 - span), rr: Math.max(0, 10000 - span) };
      if (!usable
        || (run.lastAnalyzed !== null && timestamp - run.lastAnalyzed > 250)) clearFresh(run);
      run.lastAnalyzed = timestamp;
      // Never let the collector re-read a later live video frame as a fallback.
      instrumentEngine(run);
      run.emissionSource = { phase: run.phase, timestamp, wallTimestamp, began: run.began,
        measurementBegan: run.measurementBegan };
      run.pendingEmission = null;
      const sample = usable
        ? run.collector.process(video, frame.landmarks, frame.timestamp, pixels, frame.wallTimestamp) : null;
      run.journal.completeEmission(run.pendingEmission, sample);
      if (sample) {
        const values = freshPublicationValues(sample);
        observeFresh(run.hr, values.hr, timestamp, run.cadence);
        observeFresh(run.rr, values.rr, timestamp, run.cadence);
        run.journal.recordSample(sample, run.emissionSource);
      }
      renderQuality(run, frame, usable);
      retain(run, frame, usable, sample);
    } catch {
      if (live(run)) stop('Ошибка обработки. Камера выключена; повторите «Старт» явно.');
    } finally { run.inFlight = false; }
  }
  async function start() {
    if (current || disposed || doc.hidden || !localHost(win.location.hostname)) return;
    const run = { stopped: false, abort: new AbortController(), stream: null, analyzer: null, collector: null,
      observer: null, inFlight: false, began: null, ended: null, lastCapture: null, lastAnalyzed: null,
      expires: now() + MAX_MS, lastRow: -Infinity, lastQualityUi: -Infinity, lastQualityAllowed: null,
      phase: 'initializing', measurementBegan: null, admissionPassedAt: null,
      precheck: { frames: 0, ready: false, reasons: [], rejections: Object.create(null), streak: 0, since: null, lastTimestamp: null },
      lastReasonSignature: null, reasons: [], captureRejections: Object.create(null), captureAccepted: 0,
      diagnosticEngine: null, engineCalls: 0, engineEmissions: 0, engineReason: null, respReason: null,
      journal: createPublicationJournal(), emissionSource: null, pendingEmission: null, lastPublicationUi: null, rowCount: 0,
      engineReasons: Object.create(null), respReasons: Object.create(null), goodSince: null, longestGoodSpanMs: 0, warmup: { hr: 5000, rr: 10000 },
      analyzed: 0, delivered: 0, method: null, cadence: 500, hr: channel(), rr: channel(), rows: [] };
    current = report = run;
    el('start').disabled = true; el('stop').disabled = false; el('download').disabled = true;
    set('status', 'Подготовка камеры и локальных моделей. Можно остановить в любой момент.');
    render(run);
    run.deadline = win.setTimeout(() => { if (live(run)) stop('Лимит 15 минут достигнут. Камера выключена.'); }, MAX_MS);
    try {
      const camera = win.navigator.mediaDevices.getUserMedia({ audio: false,
        video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 }, facingMode: 'user' } });
      // An aborted getUserMedia cannot be cancelled by the browser; close its late result.
      camera.then(stream => { if (!live(run)) releaseStream(stream); }, () => {});
      const stream = await bounded(camera, run);
      if (!live(run)) { releaseStream(stream); return; }
      run.stream = stream;
      run.onEnded = () => { if (live(run)) stop('Камера отключена устройством. Нужен новый явный старт.'); };
      for (const track of stream.getTracks()) track.addEventListener('ended', run.onEnded);
      video.srcObject = stream;
      await bounded(video.play(), run, 10000);
      if (!live(run)) return;
      const vision = await bounded(import('../apps/participant-web/js/vendor/mediapipe/vision_bundle.mjs'), run);
      if (!live(run)) return;
      // Required only by the canonical main-thread fallback; all assets are same-origin.
      win.FilesetResolver = vision.FilesetResolver;
      win.FaceLandmarker = vision.FaceLandmarker;
      run.analyzer = new PrecheckAnalyzer({ strictCaptureDiagnostics: true });
      const analyzer = run.analyzer;
      const initializing = analyzer.initialize();
      initializing.finally(() => {
        if (!live(run)) safely(() => analyzer.dispose());
      }).catch(() => {});
      if (!await bounded(initializing, run, 45000)) throw new Error('model_unavailable');
      if (!live(run)) return;
      run.phase = 'precheck';
      run.began = now();
      run.observer = observeVideoFrames(video, (timestamp, count, method) => {
        if (!live(run)) return;
        if (now() >= run.expires) { stop('Лимит 15 минут достигнут. Камера выключена.'); return; }
        if (doc.hidden) { stop('Вкладка скрыта. Камера выключена.'); return; }
        if (run.lastCapture !== null && timestamp - run.lastCapture > 250) clearFresh(run);
        run.delivered += count; run.method = method; run.lastCapture = timestamp;
        if (!run.inFlight) void analyze(run, timestamp, Date.now());
      });
      run.timer = win.setInterval(() => {
        if (!live(run)) return;
        if (run.lastCapture !== null && now() - run.lastCapture > 250) clearFresh(run);
        render(run);
      }, 500);
      set('status', 'Пречек: настройте свет и положение лица. ЧСС и дыхание пока не запущены.');
    } catch {
      if (live(run)) stop('Подготовка не удалась или истекло время ожидания. Камера выключена. Проверьте разрешение и локальные модели, затем нажмите «Старт».');
    }
  }
  async function beginMeasurement() {
    const run = current;
    if (!run || !live(run) || run.phase !== 'precheck' || !run.precheck.ready
        || run.lastAnalyzed === null || now() - run.lastAnalyzed > 250) return;
    run.phase = 'starting_measurement';
    el('measure').disabled = true;
    set('status', 'Подготовка модулей после пречека. Камера остаётся включена.');
    const collector = new ContinuousBpmCollector({
      getFps: () => run.began !== null && run.lastCapture > run.began
        ? run.analyzed * 1000 / (run.lastCapture - run.began) : 0,
      onError: () => { if (live(run)) stop('Модуль физиологии недоступен. Камера выключена.'); },
    });
    run.collector = collector;
    const initializing = collector.start();
    initializing.finally(() => { if (!live(run)) safely(() => collector.finalize('local_stop')); }).catch(() => {});
    try {
      if (!await bounded(initializing, run, 30000)) throw new Error('physiology_unavailable');
      if (!live(run)) return;
      if (!run.precheck.ready || now() - run.lastAnalyzed > 250) {
        safely(() => collector.finalize('precheck_changed')); run.collector = null;
        run.phase = 'precheck';
        set('status', 'Пречек: условия изменились. Восстановите их и нажмите «Начать измерение» снова.');
        return;
      }
      run.phase = 'measuring'; run.measurementBegan = now(); run.admissionPassedAt = run.measurementBegan;
      run.goodSince = null; run.lastQualityUi = -Infinity;
      run.cadence = collector.engine?.cfg?.updateEveryMs ?? 500;
      set('status', 'Измерение активно. Пречек завершён; публикациями управляют внутренние проверки модулей.');
    } catch { if (live(run)) stop('Не удалось запустить физиологию. Камера выключена.'); }
  }
  let downloadUrl = null, downloadTimer = null;
  function revokeDownload() {
    if (downloadUrl) win.URL.revokeObjectURL(downloadUrl);
    downloadUrl = null; win.clearTimeout(downloadTimer);
  }
  function download() {
    if (!report?.rows.length) return;
    revokeDownload();
    const end = report.ended ?? now();
    const durationMs = report.measurementBegan === null ? 0 : Math.max(0, end - report.measurementBegan);
    const payload = { schema: 'local_capture_quality.v5', limits: { maxDurationMs: MAX_MS, maxRows: ROW_LIMIT,
      maxPublicationsPerChannel: JOURNAL_LIMIT, maxEngineRows: JOURNAL_LIMIT },
      methods: { hr: 'pos', rr: 'luma', coverage: 'adjacent_fresh_source_time_no_hold_no_tail' },
      configuredLightingPolicy: { method: 'regional_skin.v2', thresholds: { ...LIGHT } },
      durationMs, hrObservedMs: report.hr.observedMs, rrObservedMs: report.rr.observedMs,
      captureDurationMs: report.began === null ? 0 : Math.max(0, end - report.began),
      precheck: { admitted: report.admissionPassedAt !== null, frames: report.precheck.frames,
        rejectedReasons: report.precheck.rejections, lastReasons: report.precheck.reasons },
      phaseCodes: { preparation: 0, measurement: 1 },
      capture: { analyzed: report.analyzed, accepted: report.captureAccepted, rejectedReasons: report.captureRejections,
        longestGoodSpanMs: report.longestGoodSpanMs, rejectionMaskCodes: REASON_KEYS },
      engine: { calls: report.engineCalls, emissions: report.engineEmissions,
        reasonScope: 'engine_candidates_not_collector_acceptance',
        heartReasons: report.engineReasons, respirationReasons: report.respReasons },
      publicationJournal: report.journal.snapshot(),
      snapshots: { scope: 'sparse_per_frame_diagnostics_not_publication_history', intervalMs: 500,
        total: report.rowCount, retained: report.rows.length, dropped: report.rowCount - report.rows.length,
        truncated: report.rowCount > report.rows.length },
      columns: COLUMNS, rows: report.rows };
    downloadUrl = win.URL.createObjectURL(new Blob([JSON.stringify(payload)], { type: 'application/json' }));
    const link = doc.createElement('a'); link.href = downloadUrl; link.download = 'capture-quality-local.json';
    doc.body.append(link); link.click(); link.remove();
    downloadTimer = win.setTimeout(revokeDownload, 1000);
  }
  const visibility = () => {
    if (doc.hidden) stop('Вкладка скрыта. Камера выключена. Для продолжения нажмите «Старт».');
    el('start').disabled = !!current || disposed || doc.hidden || !localHost(win.location.hostname);
  };
  const pagehide = () => { stop('Страница закрыта. Камера выключена.'); revokeDownload(); };
  const startClick = () => { void start(); };
  const measureClick = () => { void beginMeasurement(); };
  const stopClick = () => stop();
  el('start').addEventListener('click', startClick);
  el('measure').addEventListener('click', measureClick);
  el('stop').addEventListener('click', stopClick);
  el('download').addEventListener('click', download);
  doc.addEventListener('visibilitychange', visibility);
  win.addEventListener('pagehide', pagehide);
  renderRegions(null);
  visibility();
  if (!localHost(win.location.hostname)) set('status', 'Запуск разрешён только на localhost / 127.0.0.1 / ::1. Камера выключена.');
  return { stop, dispose() {
    disposed = true; stop(); revokeDownload();
    el('start').removeEventListener('click', startClick); el('stop').removeEventListener('click', stopClick);
    el('measure').removeEventListener('click', measureClick);
    el('download').removeEventListener('click', download);
    doc.removeEventListener('visibilitychange', visibility); win.removeEventListener('pagehide', pagehide);
  } };
}

if (typeof document !== 'undefined') createCaptureQualityLab();
