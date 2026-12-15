(function (global) {
  'use strict';

  const legacyAnalyticsView = global.AnalyticsView;
  const PROJECT_KEY = 'emocog_selected_project_id';
  const PROTOCOL_KEY = 'emocog_selected_protocol_id';
  const SESSION_KEY = 'emocog_selected_session_db_id';
  const QUERY_KEY = 'emocog_analytics_query_draft_v1';
  const RESULT_IMPORT_MAX_BYTES = 128 * 1024 * 1024;
  const INGEST_PAYLOAD_MAX_BYTES = 1750 * 1024;
  const stimulusMediaCache = new Map();
  const stimulusMediaSources = new Map();
  const stimulusMediaWaiters = [];
  let stimulusMediaFetches = 0;
  let stimulusMediaGeneration = 0;
  let resultImportGeneration = 0;
  let saveAnalyticsViewport = null;
  let cancelAnalyticsViewportRestore = null;
  const boundStimulusRetries = new WeakSet();
  const boundStimulusMedia = new WeakSet();
  const observedHeatmapCanvases = new WeakSet();
  const heatmapPaintState = new WeakMap();
  global.addEventListener?.('pagehide', () => saveAnalyticsViewport?.());
  for (const type of ['pointerdown', 'wheel', 'touchstart', 'keydown', 'input', 'change']) {
    global.addEventListener?.(type, event => cancelAnalyticsViewportRestore?.(event), { capture: true, passive: true });
  }
  ['hashchange', 'wecog:projectchange', 'wecog:researcherauthenticated', 'wecog:staffsessionblocked', 'pagehide']
    .forEach(type => global.addEventListener?.(type, () => { resultImportGeneration++; }));

  function clearStimulusMediaCache() {
    ++stimulusMediaGeneration;
    for (const request of stimulusMediaCache.values()) {
      request.then(media => URL.revokeObjectURL(media.url)).catch(() => {});
    }
    stimulusMediaCache.clear();
    stimulusMediaSources.clear();
  }

  const TABS = [
    { id: 'session-card', ru: 'Сессия', en: 'Session' },
    { id: 'group-comparison', ru: 'Группа', en: 'Group' },
    { id: 'data-quality', ru: 'Качество данных', en: 'Data quality' },
    { id: 'connectedness', ru: 'Связанность', en: 'Connectedness' }
  ];

  function isEnglish() {
    return typeof CURRENT_LANG !== 'undefined' && CURRENT_LANG === 'en';
  }

  function tr(ru, en) {
    return isEnglish() ? en : ru;
  }

  function parseApiError(response, fallback) {
    return response.json().catch(() => null).then(body => {
      const message = body && (body.message || body.error);
      const error = new Error(`${response.status}${message ? ` — ${message}` : ` — ${fallback}`}`);
      error.status = response.status;
      error.code = body && body.code || null;
      return error;
    });
  }

  function importApiUrl(path) {
    const base = String(global.API_BASE || '').replace(/\/$/, '');
    return base ? `${base}${path}` : path;
  }

  function stimulusContentUrl(value) {
    const path = String(value || '').trim();
    if (stimulusMediaSources.has(path) || /^data:image\/svg\+xml;charset=utf-8,/i.test(path)) return path;
    if (!/^\/stimuli\/[1-9]\d*\/content(?:\?version=[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?$/i.test(path)) return '';
    return importApiUrl(path);
  }

  function takeStimulusMediaSlot() {
    if (stimulusMediaFetches < 4) {
      stimulusMediaFetches++;
      return Promise.resolve();
    }
    return new Promise(resolve => stimulusMediaWaiters.push(resolve));
  }

  function releaseStimulusMediaSlot() {
    const next = stimulusMediaWaiters.shift();
    if (next) next(); else stimulusMediaFetches--;
  }

  async function hydrateStimulusMedia(stimulus) {
    const generation = stimulusMediaGeneration;
    if (!stimulus?.contentUrl) return stimulus;
    const url = stimulusContentUrl(stimulus.contentUrl);
    if (!url || /^(?:data:|blob:)/i.test(url)) {
      stimulus.contentUrl = url;
      return stimulus;
    }
    let request = stimulusMediaCache.get(url);
    if (!request) {
      request = (async () => {
        await takeStimulusMediaSlot();
        try {
          if (generation !== stimulusMediaGeneration) throw new Error('Stimulus media scope changed');
          const blob = await global.WecogHttp.blob(url, {
            headers: typeof global.apiRequestHeaders === 'function' ? global.apiRequestHeaders(false) : {},
            credentials: 'include',
            redirect: 'error'
          }, { scope: 'workspace', transfer: true });
          if (!blob.size) throw new Error(tr('Файл стимула пуст', 'Stimulus file is empty'));
          if (generation !== stimulusMediaGeneration) throw new Error('Stimulus media scope changed');
          const objectUrl = URL.createObjectURL(blob);
          stimulusMediaSources.set(objectUrl, url);
          return { url: objectUrl, type: blob.type || null };
        } finally { releaseStimulusMediaSlot(); }
      })().catch(error => {
        if (generation === stimulusMediaGeneration) stimulusMediaCache.delete(url);
        throw error;
      });
      stimulusMediaCache.set(url, request);
    }
    const media = await request;
    if (generation !== stimulusMediaGeneration) throw new Error('Stimulus media scope changed');
    stimulus.contentUrl = media.url;
    if (!stimulus.type && media.type) stimulus.type = media.type;
    return stimulus;
  }

  async function hydrateVisualResponse(response) {
    const generation = stimulusMediaGeneration;
    const contexts = Array.isArray(response?.data?.contexts) ? response.data.contexts : [];
    const stimuli = [...contexts.flatMap(context => [context?.stimulus, context?.heatmap?.stimulus]), response?.data?.stimulus].filter(Boolean);
    await Promise.all(stimuli.map(async stimulus => {
      try { await hydrateStimulusMedia(stimulus); }
      catch (error) {
        stimulus.contentError = error.message;
        stimulus.contentUrl = null;
      }
    }));
    if (generation !== stimulusMediaGeneration) throw new Error('Stimulus media scope changed');
    return response;
  }

  function stimulusFallbackHtml(visible = true) {
    return `<div class="analytics-stimulus-fallback" role="status" style="position:absolute;inset:0;display:${visible ? 'flex' : 'none'};flex-direction:column;gap:10px;align-items:center;justify-content:center;padding:12px;text-align:center;color:var(--muted);font-size:11px;z-index:3;background:rgba(248,250,252,.88);">${tr('Файл стимула недоступен. Данные анализа сохранены.', 'Stimulus file unavailable. Analysis data is preserved.')}<button type="button" class="quick-btn analytics-stimulus-retry">${tr('Повторить загрузку медиа','Retry loading media')}</button></div>`;
  }

  function stimulusMediaHtml(stimulus, className = 'analytics-stimulus-media') {
    if (stimulus?.contentError) return stimulusFallbackHtml();
    const url = stimulusContentUrl(stimulus?.contentUrl);
    if (!url) return stimulusFallbackHtml();
    const type = String(stimulus?.type || '').toLowerCase();
    if (type === 'video' || type.startsWith('video/')) {
      return stimulusFallbackHtml(false) + `<video class="${className} analytics-stimulus-media" src="${escapeHtml(url)}" muted controls playsinline preload="auto" aria-label="${escapeHtml(stimulus?.name || '')}" style="display:block;width:100%;height:100%;object-fit:contain;"></video>`;
    }
    return stimulusFallbackHtml(false) + `<img class="${className} analytics-stimulus-media" src="${escapeHtml(url)}" alt="${escapeHtml(stimulus?.name || '')}" style="display:block;width:100%;height:100%;object-fit:contain;">`;
  }

  function resultImportHeaders(idempotencyKey) {
    const headers = typeof global.apiRequestHeaders === 'function'
      ? global.apiRequestHeaders(true)
      : { 'Content-Type': 'application/json' };
    headers['Idempotency-Key'] = idempotencyKey;
    return headers;
  }

  function resultImportId(payload) {
    const existing = payload?.lifecycle?.finishAttemptId;
    if (existing) return String(existing);
    const random = global.crypto?.randomUUID
      ? global.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return `result-import-${random}`;
  }

  async function buildResultImportPayload(source) {
    const pending = source?.pendingFinalUpload?.payload || source?.finalizedPayload;
    if (pending?.schemaVersion === 'session_feature.v1' && pending.ids?.session === source?.ids?.session
      && pending.ids?.invitationCode === source?.ids?.invitationCode) source = pending;
    if (source?.schemaVersion === 'session_feature.v1') {
      // Repair only the known legacy alias; unknown categories still fail API validation.
      return { ...source, events: Array.isArray(source.events) ? source.events.map(event => (
        event?.category === 'session' ? { ...event, category: 'lifecycle' } : event
      )) : source.events };
    }
    const moduleUrl = new URL(
      '../participant-web/js/unified-aggregates-new.js?v=20261204-capacity1',
      global.location.href
    );
    const aggregates = await import(moduleUrl.href);
    const payload = aggregates.buildAggregatesPayload(source, { forIngest: true });
    if (!payload) throw new Error(tr('Файл не похож на результат сессии','The file is not a session result'));
    return payload;
  }

  function resultImportContext(state) {
    return JSON.stringify([global.localStorage.getItem('emocog_workspace_owner_v1'),
      global.localStorage.getItem(PROJECT_KEY), global.API_BASE,
      global.EmocogApiBase?.resolve?.(), global.location?.href,
      state.query.projectId, state.query.protocolId, resultImportGeneration]);
  }

  async function importResultJson(file, state) {
    const context = resultImportContext(state);
    const assertCurrent = () => {
      global.WecogStaffSession?.assertCurrent();
      if (context !== resultImportContext(state)) {
        throw Object.assign(new Error(tr('Контекст импорта изменился. Выберите файл заново.',
          'Import context changed. Select the file again.')), { code: 'request_context_changed' });
      }
    };
    if (!file || !file.name?.toLowerCase().endsWith('.json')) {
      throw new Error(tr('Выберите файл JSON','Select a JSON file'));
    }
    if (file.size > RESULT_IMPORT_MAX_BYTES) {
      throw new Error(tr('Файл превышает допустимый размер 128 МБ','The file exceeds the 128 MB limit'));
    }
    const projectId = Number(state.query.projectId);
    const protocolId = Number(state.query.protocolId);
    if (!Number.isInteger(projectId) || !Number.isInteger(protocolId)) {
      throw new Error(tr('Сначала выберите проект и протокол','Select a project and protocol first'));
    }

    let source;
    try {
      source = JSON.parse(await file.text());
    } catch (_) {
      throw new Error(tr('JSON повреждён или имеет неверный формат','The JSON is damaged or malformed'));
    }
    assertCurrent();
    const payload = await buildResultImportPayload(source);
    assertCurrent();
    if (payload.delivery?.kind === 'checkpoint') {
      throw new Error(tr('Это промежуточная копия незавершённой сессии. Она доступна в аналитике с включёнными незавершёнными сессиями.',
        'This is an interim copy of an incomplete session. Include incomplete sessions in analytics to view it.'));
    }
    payload.ids = payload.ids && typeof payload.ids === 'object' ? { ...payload.ids } : {};
    delete payload.ids.invitationCode;

    const sessionId = String(payload.ids.session || '').trim();
    if (!sessionId || sessionId.length > 64) {
      throw new Error(tr('В файле отсутствует корректный ID сессии','The file has no valid session ID'));
    }
    const participantId = payload.ids.participant == null
      ? null
      : String(payload.ids.participant).slice(0, 64);
    const idempotencyKey = resultImportId(payload);
    const completedAt = payload?.lifecycle?.completedAt || new Date().toISOString();
    payload.lifecycle = {
      ...(payload.lifecycle || {}),
      schemaVersion: 'session_lifecycle.v1',
      state: 'completed',
      status: 'completed',
      completedAt,
      finishAttemptId: idempotencyKey,
    };

    const encoded = JSON.stringify(payload);
    const payloadBytes = new TextEncoder().encode(encoded).byteLength;
    if (payloadBytes > INGEST_PAYLOAD_MAX_BYTES) {
      throw new Error(tr(
        'После безопасного сокращения результат всё ещё слишком велик для API',
        'The safely compacted result is still too large for the API'
      ));
    }

    await global.apiPost('/sessions/start', {
      session_id: sessionId,
      participant_id: participantId,
      project_id: projectId,
      protocol_id: protocolId,
    });
    assertCurrent();
    const { validIngestAcknowledgement } = await import('../participant-web/js/session-runtime/ingest-transport.mjs?v=20261214-return3');
    assertCurrent();
    const { response, result } = await global.WecogHttp.request(importApiUrl('/ingest'), {
      method: 'POST',
      headers: resultImportHeaders(idempotencyKey),
      credentials: 'include',
      body: encoded,
    }, async response => ({ response, result: await response.json().catch(() => null) }), { scope: 'page', transfer: true });
    assertCurrent();
    if (!response.ok) throw new Error(`${response.status} — ${result?.error || tr('Импорт отклонён','Import rejected')}`);
    if (![200, 201].includes(response.status) || !validIngestAcknowledgement(result, payload, idempotencyKey)) {
      throw new Error(tr('502 — Сервер не подтвердил сохранение этой сессии. Повторите импорт.', '502 — The server did not confirm saving this session. Retry the import.'));
    }
    return { sessionId, payloadBytes, result };
  }

  function localizedName(value, fallback) {
    if (!value || typeof value !== 'object') return fallback || '';
    return value[isEnglish() ? 'name_en' : 'name_ru']
      || value.name
      || value[isEnglish() ? 'name_ru' : 'name_en']
      || fallback
      || '';
  }

  function statusLabel(value) {
    const code = String(value || 'unknown').trim().toLowerCase().replace(/\s+/g, '_');
    const labels = {
      valid: ['Валидно', 'Valid'],
      borderline: ['Пограничное', 'Borderline'],
      invalid: ['Невалидно', 'Invalid'],
      completed: ['Завершена', 'Completed'],
      complete: ['Завершена', 'Completed'],
      in_progress: ['Выполняется', 'In progress'],
      running: ['Выполняется', 'In progress'],
      pending: ['Ожидает', 'Pending'],
      incomplete: ['Не завершена', 'Incomplete'],
      aborted: ['Прервана', 'Aborted'],
      failed: ['Ошибка', 'Failed'],
      error: ['Ошибка', 'Error'],
      computed: ['Рассчитано', 'Computed'],
      not_computed: ['Не рассчитано', 'Not computed'],
      no_data: ['Нет данных', 'No data'],
      no_event: ['Событие не наступило', 'No event'],
      insufficient_quality: ['Недостаточное качество', 'Insufficient quality'],
      not_configured: ['Не настроено', 'Not configured'],
      not_applicable: ['Неприменимо', 'Not applicable'],
      available: ['Доступно', 'Available'],
      insufficient_data: ['Недостаточно данных', 'Insufficient data'],
      confounded: ['Факторы смешаны', 'Confounded'],
      pass: ['Пройдено', 'Passed'],
      warning: ['Предупреждение', 'Warning'],
      blocked: ['Заблокировано', 'Blocked'],
      unknown: ['Не определено', 'Unknown']
    };
    const pair = labels[code];
    return pair
      ? pair[isEnglish() ? 1 : 0]
      : `${tr('Неизвестный статус','Unknown status')}: ${String(value)}`;
  }

  function channelLabel(value) {
    const code = String(value || 'unknown').trim().toLowerCase();
    const labels = {
      task: ['Задача', 'Task'],
      gaze: ['Взгляд / AOI', 'Gaze / AOI'],
      blink: ['Моргания', 'Blinks'],
      face: ['Мимика', 'Facial expression'],
      facial_expression: ['Мимика', 'Facial expression'],
      heart_rate: ['ЧСС', 'Heart rate'],
      heart_rate_candidates: ['ЧСС: исследовательские оценки', 'Heart rate: research estimates'],
      respiration_candidates: ['Дыхание: исследовательские оценки', 'Respiration: research estimates'],
      body_pose: ['Поза корпуса', 'Body pose'],
      head_hands: ['Голова и руки', 'Head and hands'],
      rppg: ['Пульс (rPPG)', 'Heart rate (rPPG)'],
      respiration: ['Дыхание', 'Respiration'],
      emotion: ['Индексы мимики', 'Facial-expression indices'],
      bpm: ['Пульс', 'Heart rate'],
      unknown: ['Канал не указан', 'Channel unknown']
    };
    const pair = labels[code];
    return pair
      ? pair[isEnglish() ? 1 : 0]
      : `${tr('Неизвестный канал','Unknown channel')}: ${String(value)}`;
  }

  function deviceClassLabel(value) {
    const code = String(value || '').trim().toLowerCase();
    const labels = {
      computer_webcam: ['Компьютер с веб-камерой', 'Computer with webcam'],
      desktop_browser: ['Компьютер, браузерная сессия', 'Computer, browser session'],
      desktop_webcam: ['Настольный компьютер с веб-камерой', 'Desktop with webcam'],
      laptop_webcam: ['Ноутбук со встроенной камерой', 'Laptop with built-in camera'],
      mobile_browser: ['Мобильное устройство', 'Mobile device'],
      unknown: ['Тип устройства не определён', 'Device type not detected']
    };
    const pair = labels[code] || labels.unknown;
    return pair[isEnglish() ? 1 : 0];
  }

  function reasonLabel(value) {
    const code = String(value || '').trim().toLowerCase();
    const labels = {
      fps_low: ['Частота анализа кадров ниже порога', 'Analysis frame rate below threshold'],
      camera_fps_low: ['Камера передавала слишком мало кадров', 'Camera frame rate too low'],
      analysis_fps_low: ['Частота анализа кадров ниже порога', 'Analysis frame rate below threshold'],
      face_not_detected: ['Лицо не видно', 'Face not visible'],
      face_lost: ['Лицо не видно', 'Face not visible'],
      low_valid_task_fraction: ['Слишком мало пригодных проб', 'Too few usable trials'],
      gaze_fixation_duration_inconsistent: ['Длительность фиксаций превышает пригодное время взгляда', 'Fixation duration exceeds usable gaze time'],
      low_valid_gaze_fraction: ['Недостаточная доля валидного взгляда', 'Low valid-gaze fraction'],
      gaze_spatial_validation_failed: ['Проверка пространственной точности не пройдена; AOI-метрики недоступны', 'Spatial validation failed; AOI metrics are unavailable'],
      gaze_spatial_validation_missing: ['Нет сохранённого результата проверки пространственной точности', 'No recorded spatial-validation outcome'],
      gaze_aoi_accuracy_unestablished: ['Пригодность точности для размеров этих AOI не установлена', 'Accuracy suitability for these AOI sizes is not established'],
      gaze_drift_not_measured: ['Дрейф взгляда во время задания не измерялся', 'Gaze drift during the task was not measured'],
      protocol_qc_gazevalid: ['Доля валидного взгляда ниже порога протокола', 'Valid-gaze fraction is below the protocol threshold'],
      protocol_qc_fpsstable: ['Частота анализа ниже порога протокола', 'Analysis frame rate is below the protocol threshold'],
      protocol_qc_facedetected: ['Лицо недостаточно видно для требований протокола', 'Face visibility is below the protocol threshold'],
      protocol_qc_lighting: ['Освещение не соответствует требованиям протокола', 'Lighting is below the protocol threshold'],
      presentation_attempt_ambiguous: ['Старые данные не позволяют разделить попытки; исключено из итогового расчёта', 'Legacy data cannot separate attempts; excluded from default statistics'],
      trial_result_missing: ['Попытка не завершена; исключена из итогового расчёта', 'Attempt is incomplete; excluded from default statistics'],
      page_reloaded: ['Попытка прервана перезагрузкой страницы', 'Attempt was interrupted by a page reload'],
      valid_time_limit_reached: ['Недостаточно принятого времени до предела показа', 'Insufficient accepted time before the presentation limit'],
      valid_time_incomplete: ['Проба завершена до набора принятого времени', 'Trial ended before the accepted-time target was met'],
      valid_time_deadline: ['Время после предельной длительности исключено', 'Time after the presentation deadline was excluded'],
      valid_time_invalid: ['Некорректное разбиение времени показа', 'Invalid presentation time partition'],
      valid_time_alignment_missing: ['Нельзя сопоставить время фиксаций с началом показа', 'Fixation time cannot be aligned to presentation onset'],
      valid_time_gaze_missing: ['В принятых интервалах нет пригодных фиксаций', 'No usable fixations in accepted intervals'],
      valid_time_fixation_invalid: ['Время фиксаций не согласуется с показом', 'Fixation timing is inconsistent with the presentation'],
      valid_time_segment_too_short: ['Непрерывный пригодный участок короче секунды', 'Continuous usable interval is shorter than one second'],
      valid_time_segment_limit: ['Слишком много разрывов измерения', 'Too many interruptions in measurement'],
      measurement_gap: ['Измерения перестали поступать', 'Measurements stopped arriving'],
      measurement_unobserved: ['Участок без подтверждённых измерений', 'Interval without confirmed measurements'],
      qc_unobserved: ['Качество ещё не подтверждено', 'Quality has not been confirmed yet'],
      face_visibility_unavailable: ['Нет свежего подтверждения видимости областей лица', 'No fresh confirmation of facial-region visibility'],
      face_missing: ['Лицо не видно', 'Face not visible'],
      head_pose: ['Положение головы мешает измерению', 'Head position interferes with measurement'],
      face_occluded: ['Часть лица закрыта', 'Part of the face is covered'],
      low_light: ['Неподходящее освещение', 'Unsuitable lighting'],
      low_fps: ['Камера передавала слишком мало кадров', 'Camera frame rate was too low'],
      gaze_presentation_missing: ['Для этого показа нет данных взгляда', 'Gaze data is missing for this presentation'],
      low_signal_confidence: ['Низкая надёжность сигнала', 'Low signal confidence'],
      response_before_rt_min: ['Ответ раньше минимально допустимого RT', 'Response before minimum RT'],
      target_not_reached_before_presentation_end: ['AOI не достигнута до конца показа', 'AOI was not reached before presentation end'],
      fixation_onset_missing: ['Нет времени начала первой фиксации', 'First fixation onset is missing'],
      off_screen: ['Взгляд вне экрана', 'Gaze off screen'],
      outside_stimulus: ['Взгляд вне стимула', 'Gaze outside stimulus'],
      missing_samples: ['Нет необходимых сэмплов', 'Required samples are missing'],
      signal_data_missing: ['Нет опубликованных измерений этого канала', 'No published measurements for this channel'],
      signal_history_incomplete: ['История сигналов восстановлена не полностью; сводка скрыта', 'Signal history is incomplete after recovery; summary hidden'],
      qc_history_incomplete: ['Часть истории качества до перезагрузки недоступна', 'Part of the quality history before reload is unavailable'],
      signal_summary_invalid: ['Некорректная сводка сигнала', 'Invalid signal summary'],
      insufficient_window_duration: ['Недостаточно данных для полного окна 60 секунд', 'Insufficient data for a full 60-second window'],
      session_summary_not_interval: ['Сводка относится ко всей сессии. Для неё снимите фильтр блока, стимула или условия; оконные данные смотрите в связанности.', 'This is a whole-session summary. Clear block, stimulus or condition filters; use Connectedness for trial windows.'],
      block_physiology_missing: ['Нет измерений в засчитанных попытках выбранного блока', 'No measurements in accepted attempts of the selected block'],
      physiology_insufficient_coverage: ['Слишком мало непрерывных измерений для сводки', 'Not enough continuous measurements for a summary'],
      physiology_scopes_mixed: ['В сессии смешаны разные правила отбора физиологических интервалов', 'The session mixes different physiology interval policies'],
      physiology_independent_of_gaze_qc: ['Пригодность физиологии оценена отдельно от взгляда', 'Physiology eligibility was assessed separately from gaze'],
      summary_not_independent_validation: ['Сводка не является независимой проверкой точности канала', 'A summary is not independent channel-accuracy validation'],
      respiration_lighting_confound_unchecked: ['Влияние яркости стимулов на оценку дыхания не исключено', 'Stimulus-brightness interference with respiration has not been excluded'],
      physiology_methods_mixed: ['Использованы разные методы измерения. Выберите сессии и интервалы одного метода; общая оценка не рассчитывается.', 'Different measurement methods were used. Select sessions and intervals using one method; no pooled estimate is computed.'],
      gaze_fixations_truncated: ['Карта накоплена за весь показ. Список фиксаций сокращён до 500 или из-за общего лимита размера отчёта; показатели AOI для этого показа недоступны.', 'The map covers the entire presentation. The fixation list is limited to 500 or shortened by the overall report size limit; AOI metrics for this presentation are unavailable.'],
      gaze_presentations_truncated: ['Сохранена только часть показов: достигнут лимит отчёта в 200 показов. Общая статистика взгляда сохранена; не используйте эту выборку как полную историю стимулов.', 'Only some presentations were retained: the 200-presentation report limit was reached. Overall gaze statistics are retained; do not treat this as the complete stimulus history.'],
      stimulus_versions_mixed: ['В этих сессиях показаны разные версии файла. Выберите сессии одной версии или откройте их тепловые карты отдельно.', 'These sessions used different file versions. Select sessions with one version or open their heatmaps separately.'],
      gaze_coordinate_mappings_mixed: ['В сессиях использованы разные способы расчёта координат стимула. Откройте карты отдельно или выберите сессии одной версии расчёта.', 'These sessions use different stimulus coordinate mappings. Open heatmaps separately or select sessions using one mapping version.'],
      gaze_qc_invalid: ['Сессия исключена по gaze QC', 'Session excluded by gaze QC'],
      group_is_confounded_with_camera_model: ['Группа полностью совпадает с моделью камеры', 'Group is fully confounded with camera model'],
      camera_model_segregated_by_group: ['Модели камер распределены по группам неравномерно', 'Camera models are segregated by group'],
      borderline_gaze_sessions_included: ['Включены сессии с пограничным качеством взгляда', 'Borderline gaze-quality sessions are included'],
      insufficient_participants: ['Недостаточно участников для выбранного сравнения', 'Insufficient participants for the selected comparison'],
      face_occluded: ['Лицо было частично закрыто или не полностью видно', 'The face was partly covered or not fully visible'],
      head_pose: ['Положение головы вышло за допустимый диапазон', 'Head position moved outside the allowed range'],
      quality_invalid: ['Проба не прошла контроль качества записи', 'The trial did not pass recording quality checks'],
      low_pose_ok_pct: ['Положение головы было стабильным недостаточную часть сессии', 'Head position was stable for too little of the session'],
      low_fps_time: ['Частота обработки кадров временно снижалась', 'Frame processing rate temporarily dropped'],
      consecutive_low_fps: ['Зафиксирован непрерывный эпизод низкой частоты кадров', 'A continuous low-frame-rate episode was detected'],
      high_omission_rate: ['В задании пропущено много требуемых ответов', 'Too many required responses were missed'],
      high_rt_outlier_frac: ['Слишком много ответов имеют нетипичное время реакции', 'Too many responses have atypical reaction times']
    };
    const pair = labels[code];
    return pair ? pair[isEnglish() ? 1 : 0] : tr('Причина не уточнена','Reason not specified');
  }

  function qualityCheckLabel(value) {
    const labels = {
      duration: ['Длительность записи', 'Recording duration'],
      faceVisible: ['Лицо обнаружено', 'Face detected'],
      faceOk: ['Лицо полностью видно', 'Face fully visible'],
      poseOk: ['Положение головы', 'Head position'],
      illuminationOk: ['Освещение', 'Lighting'],
      eyesOpen: ['Глаза доступны для анализа', 'Eyes available for analysis'],
      occlusion: ['Нет перекрытия лица', 'Face is not occluded'],
      gazeValid: ['Валидность взгляда', 'Gaze validity'],
      gazeOnScreen: ['Взгляд в области экрана', 'Gaze within screen area'],
      lowFps: ['Стабильность FPS', 'FPS stability'],
      consecutiveLowFps: ['Нет длительного падения FPS', 'No prolonged FPS drop'],
      gazeAccuracy: ['Точность калибровки взгляда', 'Gaze calibration accuracy'],
      gazePrecision: ['Стабильность точки взгляда', 'Gaze-point stability']
    };
    const pair = labels[value];
    return pair ? pair[isEnglish() ? 1 : 0] : String(value || '').replace(/_/g, ' ');
  }

  function qcModeLabel(value) {
    if (value === 'valid_only') return tr('Только валидные','Valid only');
    if (value === 'all') return tr('Все, включая невалидные','All, including invalid');
    return tr('Валидные + пограничные','Valid + borderline');
  }

  function formatDateTime(value) {
    if (!value) return tr('Нет данных','No data');
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return String(value);
    return new Intl.DateTimeFormat(isEnglish() ? 'en-US' : 'ru-RU', {
      dateStyle: 'medium', timeStyle: 'short'
    }).format(date);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function analyticsPathSegment(value) {
    const text = String(value == null ? '' : value);
    // encodeURIComponent leaves dot segments intact; URL normalization would consume them.
    if (!text || text === '.' || text === '..') throw new Error('400 - invalid analytics identifier');
    return encodeURIComponent(text);
  }

  function stimulusAspectRatio(stimulus) {
    const width = Number(stimulus?.intrinsicWidth), height = Number(stimulus?.intrinsicHeight);
    return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
      ? `${width}/${height}` : '16/9';
  }

  function listFromResponse(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== 'object') return [];
    const candidate = payload.items || payload.results || payload.data || payload.sessions || payload.protocols || payload.projects;
    return Array.isArray(candidate) ? candidate : [];
  }

  function selectedStored(key) {
    try { return global.localStorage.getItem(key) || ''; } catch (_) { return ''; }
  }

  function storeSelected(key, value) {
    try {
      if (value == null || value === '') global.localStorage.removeItem(key);
      else global.localStorage.setItem(key, String(value));
    } catch (_) {}
  }

  function storedJson(key, fallback) {
    try {
      const value = JSON.parse(global.localStorage.getItem(key) || 'null');
      return value && typeof value === 'object' ? value : fallback;
    } catch (_) { return fallback; }
  }

  function coerceId(value) {
    const text = String(value == null ? '' : value);
    return /^\d+$/.test(text) ? Number(text) : text;
  }

  function normalizeOptions(payload) {
    const value = payload && payload.data && !Array.isArray(payload.data) ? payload.data : payload;
    return {
      blocks: Array.isArray(value && value.blocks) ? value.blocks : [],
      stimuli: Array.isArray(value && value.stimuli) ? value.stimuli : [],
      aois: Array.isArray(value && value.aois) ? value.aois : [],
      groups: Array.isArray(value && value.groups) ? value.groups : [],
      conditions: Array.isArray(value && value.conditions) ? value.conditions : [],
      comparisons: Array.isArray(value && value.comparisons) ? value.comparisons : [],
      selectedMetricIds: Array.isArray(value?.selectedMetricIds) ? value.selectedMetricIds : [],
      qcChannels: Array.isArray(value && value.qcChannels) ? value.qcChannels : ['task', 'gaze'],
      dateMin: value && value.dateMin || '',
      dateMax: value && value.dateMax || ''
    };
  }

  function hasAuth() {
    return !!global.EmocogAnalyticsPreviewFixture
      || (typeof global.hasResearcherApiToken === 'function' && global.hasResearcherApiToken())
      || selectedStored('emocog_developer_auth') === '1';
  }

  function errorStatus(error) {
    const match = String(error && error.message || error || '').match(/^\s*(\d{3})\b/);
    return match ? Number(match[1]) : null;
  }

  function validateAnalyticsResponse(payload, kind, snapshotId) {
    const value = payload && payload.data && payload.kind == null && payload.data.kind ? payload.data : payload;
    if (!value || value.kind !== kind || !value.data || !value.snapshot) {
      throw new Error(`502 — invalid ${kind} analytics response`);
    }
    if (snapshotId && String(value.snapshot.id) !== String(snapshotId)) {
      throw new Error('409 — analytics response belongs to another snapshot');
    }
    return value;
  }

  function previewSessionSummary(sessionId, snapshot) {
    const fixture = global.EmocogAnalyticsPreviewFixture;
    const row = fixture.sessions.find(item => String(item.id) === String(sessionId)) || fixture.sessions[0];
    const summary = row.analytics_summary || {};
    const channels = (summary.qcChannels || []).map(channel => Object.assign({
      signalConfidence: null,
      ruleVersion: `${channel.channel || 'unknown'}-qc-1.0.0`
    }, channel));
    const channelById = Object.fromEntries(channels.map(channel => [channel.channel, channel]));
    const metrics = (summary.metrics || []).map(metric => {
      const channelId = String(metric.metricId || '').startsWith('qc.') || String(metric.metricId || '').startsWith('aoi.') ? 'gaze' : 'task';
      const qc = metric.qc && metric.qc.channel ? metric.qc : channelById[channelId] || null;
      return Object.assign({
        reason: null,
        numerator: null,
        denominator: null,
        observationDurationMs: 72000,
        nParticipants: 1,
        nObservations: 0,
        signalConfidence: null,
        distribution: null
      }, metric, {
        scope: Object.assign({ sessionId: row.id, blockId: 'main-block', trialId: null, presentationId: null, stimulusId: null, aoiId: null }, metric.scope || {}),
        qc: qc ? Object.assign({ channel: channelId, validFraction: null, signalConfidence: null, reasons: [], ruleVersion: `${channelId}-qc-1.0.0` }, qc) : null,
        algorithm: Object.assign({ id: channelId === 'task' ? 'task-performance' : 'gaze-validity', version: '1.0.0', parametersHash: null }, metric.algorithm || {})
      });
    });
    return {
      contractVersion: '1.0',
      kind: 'session_summary',
      generatedAt: new Date().toISOString(),
      snapshot,
      data: {
        session: {
          sessionId: row.id,
          participantAlias: row.participant_alias || row.participant_id || '—',
          startedAt: row.started_at,
          completedAt: row.stopped_at || null,
          completionStatus: row.status === 'completed' ? 'completed' : (row.status || 'in_progress'),
          protocolId: coerceId(snapshot.queryEcho.protocolId),
          protocolVersion: row.protocol_version || snapshot.queryEcho.protocolVersion,
          deviceClass: row.device_class || null,
          resolution: row.resolution || null,
          actualFps: row.actual_fps == null ? null : row.actual_fps
        },
        qcChannels: channels,
        physiologyIntervals: summary.physiologyIntervals || null,
        connectedness: summary.connectedness || null,
        metrics,
        exclusions: Array.isArray(summary.exclusions) ? summary.exclusions : []
      }
    };
  }

  function previewStimulus() {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#eef2ff"/><stop offset="1" stop-color="#dbeafe"/></linearGradient></defs><rect width="1200" height="675" fill="url(#bg)"/><circle cx="260" cy="330" r="105" fill="#93c5fd"/><rect x="475" y="220" width="250" height="235" rx="24" fill="#5c66bd"/><path d="M900 190 1040 455 765 455Z" fill="#f59e0b"/><text x="600" y="615" text-anchor="middle" font-family="Arial" font-size="28" fill="#64748b">Preview stimulus · normalized AOI space</text></svg>`;
    return { id: 'stimulus-42', version: '1', name: 'Target image', type: 'image', contentUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg), intrinsicWidth: 1200, intrinsicHeight: 675 };
  }

  function previewAoiMetric(metricId, value, unit, status, aoiId, options) {
    const extra = options || {};
    return {
      metricId, value: status === 'computed' ? value : null, unit, status, reason: extra.reason || null,
      numerator: extra.numerator == null ? null : extra.numerator,
      denominator: extra.denominator == null ? null : extra.denominator,
      observationDurationMs: 2240, nParticipants: 1,
      nObservations: extra.nObservations == null ? 1 : extra.nObservations,
      signalConfidence: 0.78, distribution: extra.distribution || null,
      scope: { sessionId: 105, blockId: 'main-block', trialId: 'trial-7', presentationId: 'presentation-7', stimulusId: 'stimulus-42', aoiId },
      qc: { channel: 'gaze', status: 'borderline', validFraction: 0.747, signalConfidence: 0.78, reasons: ['low_valid_gaze_fraction'], ruleVersion: 'gaze-qc-1.0.0' },
      algorithm: { id: 'gaze-aoi', version: '1.0.0', parametersHash: 'sha256:gaze-aoi-default-v1' }
    };
  }

  function previewSessionAoi(snapshot) {
    const rows = [
      {
        aoi: { id: 'aoi-target', name: isEnglish() ? 'Target AOI' : 'Целевая область', shape: 'rectangle', points: [{ x: 0.40, y: 0.31 }, { x: 0.61, y: 0.68 }], order: 1, isTarget: true, validityInterval: { startMs: 0, endMs: 3000 } },
        metrics: [
          previewAoiMetric('aoi.target_reached', true, 'boolean', 'computed', 'aoi-target', { numerator: 1, denominator: 1 }),
          previewAoiMetric('aoi.dwell_time_ms', 1320, 'ms', 'computed', 'aoi-target', { denominator: 2240, nObservations: 6 }),
          previewAoiMetric('aoi.dwell_time_pct', 58.9, 'pct', 'computed', 'aoi-target', { numerator: 1320, denominator: 2240, nObservations: 6 }),
          previewAoiMetric('aoi.fixation_count', 6, 'count', 'computed', 'aoi-target', { nObservations: 6 }),
          previewAoiMetric('aoi.fixation_rate_per_min', 160.7, 'count_per_min', 'computed', 'aoi-target', { nObservations: 6 }),
          previewAoiMetric('aoi.fixation_duration_median_ms', 218, 'ms', 'computed', 'aoi-target', { nObservations: 6, distribution: { n: 6, mean: 220, sd: 38, median: 218, q1: 190, q3: 246, min: 172, max: 281 } }),
          previewAoiMetric('aoi.ttff_ms', 410, 'ms', 'computed', 'aoi-target', { denominator: 1, distribution: { n: 1, mean: 410, sd: 0, median: 410, q1: 410, q3: 410, min: 410, max: 410 } }),
          previewAoiMetric('aoi.visit_count', 3, 'count', 'computed', 'aoi-target', { nObservations: 3 }),
          previewAoiMetric('aoi.revisit_count', 2, 'count', 'computed', 'aoi-target', { nObservations: 2 })
        ]
      },
      {
        aoi: { id: 'aoi-distractor', name: isEnglish() ? 'Distractor' : 'Дистрактор', shape: 'polygon', points: [{ x: 0.63, y: 0.27 }, { x: 0.88, y: 0.27 }, { x: 0.75, y: 0.70 }], order: 2, isTarget: false, validityInterval: { startMs: 0, endMs: 3000 } },
        metrics: [
          previewAoiMetric('aoi.target_reached', false, 'boolean', 'computed', 'aoi-distractor', { numerator: 0, denominator: 1 }),
          previewAoiMetric('aoi.dwell_time_ms', 0, 'ms', 'computed', 'aoi-distractor', { numerator: 0, denominator: 2240, nObservations: 0 }),
          previewAoiMetric('aoi.dwell_time_pct', 0, 'pct', 'computed', 'aoi-distractor', { numerator: 0, denominator: 2240, nObservations: 0 }),
          previewAoiMetric('aoi.fixation_count', 0, 'count', 'computed', 'aoi-distractor', { nObservations: 0 }),
          previewAoiMetric('aoi.fixation_rate_per_min', 0, 'count_per_min', 'computed', 'aoi-distractor', { nObservations: 0 }),
          previewAoiMetric('aoi.fixation_duration_median_ms', null, 'ms', 'no_event', 'aoi-distractor', { reason: 'target_not_reached_before_presentation_end', nObservations: 0 }),
          previewAoiMetric('aoi.ttff_ms', null, 'ms', 'no_event', 'aoi-distractor', { reason: 'target_not_reached_before_presentation_end', denominator: 1, nObservations: 1 }),
          previewAoiMetric('aoi.visit_count', 0, 'count', 'computed', 'aoi-distractor', { nObservations: 0 }),
          previewAoiMetric('aoi.revisit_count', 0, 'count', 'computed', 'aoi-distractor', { nObservations: 0 })
        ]
      }
    ];
    const selectedAois = snapshot.queryEcho.filters.aoiIds || [];
    return { contractVersion: '1.0', kind: 'session_aoi', generatedAt: new Date().toISOString(), snapshot, data: { sessionId: 105, blockId: 'main-block', presentationId: 'presentation-7', stimulus: previewStimulus(), coordinateSpace: 'stimulus_normalized_0_1', aoiRows: selectedAois.length ? rows.filter(row => selectedAois.includes(row.aoi.id)) : rows } };
  }

  function previewSessionHeatmap(snapshot) {
    const width = 12, height = 7;
    const values = [];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const target = Math.exp(-((x - 5.5) ** 2 + (y - 3.2) ** 2) / 3.2);
      const secondary = 0.45 * Math.exp(-((x - 2.4) ** 2 + (y - 3.3) ** 2) / 2.2);
      values.push(Number(Math.min(1, target + secondary).toFixed(4)));
    }
    return { contractVersion: '1.0', kind: 'heatmap', generatedAt: new Date().toISOString(), snapshot, data: { aggregationLevel: 'session', stimulus: previewStimulus(), coordinateSpace: 'stimulus_normalized_0_1', normalizationMode: 'fixation_duration_weighted', smoothing: { method: 'gaussian', bandwidthNorm: 0.04 }, equalParticipantWeight: false, grid: { width, height, values, maxValue: 1 }, fixationPoints: [{ x: 0.23, y: 0.49, durationMs: 185, signalConfidence: 0.82 }, { x: 0.45, y: 0.42, durationMs: 240, signalConfidence: 0.80 }, { x: 0.52, y: 0.51, durationMs: 310, signalConfidence: 0.79 }, { x: 0.56, y: 0.59, durationMs: 205, signalConfidence: 0.76 }], nParticipants: 1, nSessions: 1, nFixations: 10, validObservationDurationMs: 2240, algorithm: { id: 'fixation-heatmap', version: '1.0.0', parametersHash: 'sha256:heatmap-default-v1' } } };
  }

  function previewSessionVisuals(snapshot) {
    const aoi = previewSessionAoi(snapshot);
    const heatmap = previewSessionHeatmap(snapshot);
    return {
      contractVersion: '1.0',
      kind: 'session_visuals',
      generatedAt: new Date().toISOString(),
      snapshot,
      data: {
        status: 'computed',
        reason: null,
        sessionId: aoi.data.sessionId,
        participantAlias: 'P-042',
        contexts: [{
          status: 'computed',
          reason: null,
          blockId: aoi.data.blockId,
          blockName: isEnglish() ? 'Main task' : 'Основная задача',
          presentationId: aoi.data.presentationId,
          stimulus: aoi.data.stimulus,
          coordinateSpace: aoi.data.coordinateSpace,
          aoiRows: aoi.data.aoiRows,
          heatmap: heatmap.data,
        }],
      },
    };
  }

  function previewGroupMetric(metricId, unit, values, summary) {
    return {
      metricId, unit, status: 'computed', reason: null,
      nParticipants: values.length,
      nObservations: summary.nObservations,
      numerator: summary.numerator == null ? null : summary.numerator,
      denominator: summary.denominator == null ? null : summary.denominator,
      observationDurationMs: summary.observationDurationMs || null,
      median: summary.median, q1: summary.q1, q3: summary.q3,
      mean: summary.mean, sd: summary.sd, min: Math.min(...values), max: Math.max(...values),
      estimateCi95: { value: summary.mean, lower: summary.ciLow, upper: summary.ciHigh, confidenceLevel: 0.95, method: 'participant_cluster_bootstrap' },
      participantValues: values.map((value, index) => ({ participantId: `P-${String(index + 1).padStart(3, '0')}`, value, nObservations: summary.perParticipantObservations || 24 })),
      scope: { sessionId: null, blockId: 'main-block', trialId: null, presentationId: null, stimulusId: String(metricId).startsWith('aoi.') ? 'stimulus-42' : null, aoiId: String(metricId).startsWith('aoi.') ? 'aoi-target' : null },
      algorithm: { id: String(metricId).startsWith('task.') ? 'task-performance' : 'gaze-aoi', version: '1.0.0', parametersHash: null }
    };
  }

  function previewGroupSummary(snapshot) {
    const accuracy = [71, 75, 77, 79, 81, 82, 84, 85, 87, 89, 91, 94];
    const dwell = [540, 590, 610, 650, 690, 720, 760, 790, 820, 870, 910, 980];
    const reached = [67, 71, 75, 79, 83, 83, 87, 88, 92, 92, 96, 100];
    return {
      contractVersion: '1.0', kind: 'group_summary', generatedAt: new Date().toISOString(), snapshot,
      data: {
        nParticipants: 12, nSessions: 12, nObservations: 288,
        qcCounts: { valid: 8, borderline: 4, invalid: 2, notComputed: 0 },
        qcByChannel: [{ channel: 'task', valid: 11, borderline: 1, invalid: 0, notComputed: 0 }, { channel: 'gaze', valid: 8, borderline: 4, invalid: 2, notComputed: 0 }],
        deviceCounts: [{ deviceClass: 'desktop_webcam', participantCount: 12, sessionCount: 12 }],
        missingness: [{ reasonCode: 'gaze_qc_invalid', count: 2 }, { reasonCode: 'target_not_reached_before_presentation_end', count: 26 }, { reasonCode: 'low_signal_confidence', count: 17 }],
        metrics: [
          previewGroupMetric('task.accuracy_pct', 'pct', accuracy, { nObservations: 288, numerator: 242, denominator: 288, median: 83, q1: 78.5, q3: 88, mean: 82.9, sd: 7.1, ciLow: 78.8, ciHigh: 87.1 }),
          previewGroupMetric('aoi.dwell_time_ms', 'ms', dwell, { nObservations: 254, denominator: 254, observationDurationMs: 645120, median: 740, q1: 640, q3: 832.5, mean: 744.2, sd: 137.6, ciLow: 663, ciHigh: 827, perParticipantObservations: 21 }),
          previewGroupMetric('aoi.target_reached_pct', 'pct', reached, { nObservations: 288, numerator: 262, denominator: 288, observationDurationMs: 645120, median: 85, q1: 78, q3: 92, mean: 84.4, sd: 9.8, ciLow: 78.7, ciHigh: 90.1 })
        ]
      }
    };
  }

  function previewGroupHeatmap(snapshot) {
    const response = previewSessionHeatmap(snapshot);
    response.data.aggregationLevel = 'group';
    response.data.equalParticipantWeight = true;
    response.data.fixationPoints = [];
    response.data.nParticipants = 12;
    response.data.nSessions = 12;
    response.data.nFixations = 680;
    response.data.validObservationDurationMs = 645120;
    return response;
  }

  function previewModelResult(snapshot, comparisonId) {
    const fixture = global.EmocogAnalyticsPreviewFixture;
    if (comparisonId === 'custom' && snapshot.queryEcho.comparison?.design && fixture?.customComparison) {
      return { contractVersion: '1.0', kind: 'model_result', generatedAt: new Date().toISOString(), snapshot,
        data: fixture.customComparison(snapshot.queryEcho.comparison) };
    }
    const options = fixture?.filterOptions;
    const comparison = options && Array.isArray(options.comparisons)
      ? options.comparisons.find(item => String(item.id) === String(comparisonId))
      : null;
    const confounded = comparison && comparison.previewResult === 'confounded';
    const common = {
      metricId: comparison && comparison.metricId || 'aoi.dwell_time_ms',
      modelId: 'linear-mixed-model',
      modelVersion: '1.0.0',
      effectUnit: 'ms',
      effectLabel: 'clinical_minus_control',
      referenceLevel: 'control',
      comparisonLevel: 'clinical',
      nParticipants: 12,
      nObservations: 254,
      adjustmentMethod: 'holm'
    };
    const data = confounded ? Object.assign(common, {
      readiness: 'confounded',
      reason: 'group_is_confounded_with_camera_model',
      formula: 'dwell_time_ms ~ group + camera_model + (1 | participant) + (1 | stimulus)',
      effect: null,
      estimateCi95: { value: null, lower: null, upper: null, confidenceLevel: 0.95, method: 'not_computed' },
      pValueAdjusted: null,
      warnings: ['camera_model_segregated_by_group'],
      readinessChecks: [
        { id: 'sample_size', status: 'pass', reason: null },
        { id: 'repeated_measures', status: 'pass', reason: null },
        { id: 'channel_compatibility', status: 'pass', reason: null },
        { id: 'version_compatibility', status: 'pass', reason: null },
        { id: 'technical_confounding', status: 'blocked', reason: 'group_is_confounded_with_camera_model' }
      ]
    }) : Object.assign(common, {
      readiness: 'available',
      reason: null,
      formula: 'dwell_time_ms ~ group + (1 | participant) + (1 | stimulus)',
      effect: 118,
      estimateCi95: { value: 118, lower: 42, upper: 194, confidenceLevel: 0.95, method: 'participant_cluster_bootstrap' },
      pValueAdjusted: 0.018,
      warnings: ['borderline_gaze_sessions_included'],
      readinessChecks: [
        { id: 'sample_size', status: 'pass', reason: null },
        { id: 'repeated_measures', status: 'pass', reason: null },
        { id: 'channel_compatibility', status: 'warning', reason: 'borderline_gaze_sessions_included' },
        { id: 'version_compatibility', status: 'pass', reason: null },
        { id: 'technical_confounding', status: 'pass', reason: null }
      ]
    });
    return { contractVersion: '1.0', kind: 'model_result', generatedAt: new Date().toISOString(), snapshot, data };
  }

  function exportMetricRows(state) {
    const rows = [];
    const append = (metric, context) => {
      if (!metric || !metric.metricId) return;
      const hasDirectValue = metric.value !== null && metric.value !== undefined;
      const hasMedian = metric.median !== null && metric.median !== undefined;
      rows.push(Object.assign({
        metricId: metric.metricId,
        value: hasDirectValue ? metric.value : (hasMedian ? metric.median : null),
        statistic: hasDirectValue ? 'value' : (hasMedian ? 'median' : null),
        unit: metric.unit || null,
        status: metric.status || 'computed',
        reason: metric.reason || null,
        numerator: metric.numerator == null ? null : metric.numerator,
        denominator: metric.denominator == null ? null : metric.denominator,
        nParticipants: metric.nParticipants == null ? null : metric.nParticipants,
        nObservations: metric.nObservations == null ? null : metric.nObservations,
        observationDurationMs: metric.observationDurationMs == null ? null : metric.observationDurationMs,
        scope: metric.scope || null,
        algorithm: metric.algorithm || null
      }, context || {}));
    };
    const sessionData = state.summaryResponse && state.summaryResponse.data;
    (sessionData && sessionData.metrics || []).forEach(metric => append(metric, { sourceKind: 'session_summary' }));
    (sessionData?.trialAttempts || []).forEach(attempt => append({
      metricId: 'task.presentation_duration_ms', value: attempt.actualDurationMs, unit: 'ms',
      status: attempt.actualDurationMs == null ? 'no_data' : 'computed',
      reason: attempt.actualDurationMs == null ? 'presentation_timing_missing' : null,
      observationDurationMs: attempt.actualDurationMs,
    }, { ...attempt, sourceKind: 'task_attempt' }));
    const groupData = state.groupResponse && state.groupResponse.data;
    (groupData && groupData.metrics || []).forEach(metric => append(metric, { sourceKind: 'group_summary' }));
    const visualData = state.visualResponse && state.visualResponse.data;
    (visualData && visualData.contexts || []).forEach(context => (
      context.aoiRows || []
    ).forEach(row => (row.metrics || []).forEach(metric => append(metric, {
      sourceKind: 'session_aoi',
      presentationId: context.presentationId, trialId: context.trialId, trialLabel: context.trialLabel,
      attempt: context.attempt, attemptStatus: context.attemptStatus, qualityIssueCodes: context.qualityIssueCodes,
      validTimePresent: context.validTimePresent, validTime: context.validTime,
      actualDurationMs: context.actualDurationMs, validTimeReason: context.validTimeReason,
      aoiId: row.aoi && row.aoi.id || null,
      aoiName: row.aoi && row.aoi.name || null,
      aoiOrder: row.aoi && row.aoi.order == null ? null : row.aoi.order
    }))));
    const modelData = state.comparisonResponse && state.comparisonResponse.data;
    if (modelData && modelData.metricId) append({
      metricId: modelData.metricId,
      value: modelData.effect,
      unit: modelData.effectUnit,
      status: modelData.readiness === 'available' ? 'computed' : modelData.readiness,
      reason: modelData.reason,
      nParticipants: modelData.nParticipants,
      nObservations: modelData.nObservations,
      algorithm: { id: modelData.modelId, version: modelData.modelVersion }
    }, { sourceKind: 'model_result' });
    return rows;
  }

  function buildExportBundle(state, content) {
    const snapshot = state.snapshot;
    if (!snapshot || state.dirty) throw new Error(tr('Сначала примените фильтры и зафиксируйте выборку','Apply filters and fix the selection first'));
    const metricDefinitions = global.EmocogAnalyticsPlan && global.EmocogAnalyticsPlan.metrics || [];
    const selectedIds = snapshot.queryEcho && snapshot.queryEcho.metricIds || [];
    const dictionary = selectedIds.map(id => {
      const definition = metricDefinitions.find(item => item.id === id) || {};
      return { metricId: id, label: definition.label || null, unit: definition.unit || null, description: definition.description || null };
    });
    const group = state.groupResponse && state.groupResponse.data;
    const session = state.summaryResponse && state.summaryResponse.data;
    const rows = exportMetricRows(state);
    const sessionMetrics = session && Array.isArray(session.metrics) ? session.metrics : [];
    const validTrials = sessionMetrics.find(metric => metric.metricId === 'task.trial_count_valid');
    const excludedTrials = sessionMetrics.find(metric => metric.metricId === 'task.trial_count_excluded');
    const sessionObservations = validTrials && validTrials.denominator != null
      ? Number(validTrials.denominator)
      : Number(validTrials && validTrials.value || 0) + Number(excludedTrials && excludedTrials.value || 0);
    return {
      contractVersion: '1.0',
      kind: 'analytics_export',
      generatedAt: new Date().toISOString(),
      content,
      snapshot: {
        id: snapshot.id,
        datasetHash: snapshot.datasetHash,
        createdAt: snapshot.createdAt,
        queryEcho: snapshot.queryEcho,
        versions: snapshot.versions,
        includedParticipantIds: snapshot.includedParticipantIds || [],
        includedSessionIds: snapshot.includedSessionIds || [],
        excludedSessions: snapshot.excludedSessions || []
      },
      counts: {
        participants: group && group.nParticipants != null ? group.nParticipants : (snapshot.includedParticipantIds || []).length,
        sessions: group && group.nSessions != null ? group.nSessions : (snapshot.includedSessionIds || []).length,
        observations: group && group.nObservations != null ? group.nObservations : sessionObservations
      },
      summary: content === 'long' ? null : {
        session: session || null,
        group: group || null,
        modelResult: state.comparisonResponse && state.comparisonResponse.data || null
      },
      longData: content === 'summary' ? null : rows,
      dataDictionary: dictionary,
      provenance: { frontend: 'researcher-web', exportContract: '1.0', source: 'analysis_snapshot' }
    };
  }

  function exportFilename(state, format) {
    const protocol = selectedProtocol(state);
    const name = localizedName(protocol, protocol && protocol.id || 'protocol').replace(/[^a-zA-Zа-яА-ЯёЁ0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'protocol';
    const version = String(state.snapshot && state.snapshot.queryEcho && state.snapshot.queryEcho.protocolVersion || 'version').replace(/[^a-zA-Z0-9_.-]/g, '-');
    const snapshotId = String(state.snapshot && state.snapshot.id || 'snapshot').replace(/[^a-zA-Z0-9_.-]/g, '-');
    return `emocog-${name}-v${version}-${snapshotId}.${format}`;
  }

  function csvCell(value) {
    if (value == null) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function exportBundleCsv(bundle) {
    const headers = ['rowType','snapshotId','datasetHash','metricId','value','unit','status','reason','numerator','denominator','nParticipants','nSessions','nObservations','label','details'];
    const base = [bundle.snapshot.id, bundle.snapshot.datasetHash];
    const rows = [
      ['counts', ...base, '', '', '', 'computed', '', '', '', bundle.counts.participants, bundle.counts.sessions, bundle.counts.observations, '', JSON.stringify({ versions: bundle.snapshot.versions, queryEcho: bundle.snapshot.queryEcho, provenance: bundle.provenance })]
    ];
    (bundle.dataDictionary || []).forEach(item => rows.push(['dictionary', ...base, item.metricId, '', item.unit, 'not_applicable', '', '', '', '', '', '', JSON.stringify(item.label), JSON.stringify(item.description)]));
    (bundle.longData || []).forEach(item => rows.push(['metric', ...base, item.metricId, item.value, item.unit, item.status, item.reason, item.numerator, item.denominator, item.nParticipants, '', item.nObservations, item.aoiName || '', JSON.stringify({ statistic: item.statistic, sourceKind: item.sourceKind, scope: item.scope, algorithm: item.algorithm, observationDurationMs: item.observationDurationMs, aoiId: item.aoiId, aoiOrder: item.aoiOrder,
      presentationId: item.presentationId, trialId: item.trialId, trialLabel: item.trialLabel,
      attempt: item.attempt, attemptStatus: item.attemptStatus, qualityIssueCodes: item.qualityIssueCodes,
      validTimePresent: item.validTimePresent, validTime: item.validTime,
      actualDurationMs: item.actualDurationMs, validTimeReason: item.validTimeReason })]));
    return [headers, ...rows].map(row => row.map(csvCell).join(',')).join('\r\n');
  }

  const api = {
    async projects() {
      if (global.EmocogAnalyticsPreviewFixture) return global.EmocogAnalyticsPreviewFixture.projects;
      return listFromResponse(await global.apiGet('/projects'));
    },
    async protocols(projectId) {
      if (global.EmocogAnalyticsPreviewFixture) return global.EmocogAnalyticsPreviewFixture.protocols;
      const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
      return listFromResponse(await global.apiGet('/protocols' + query));
    },
    async sessions(query) {
      if (global.EmocogAnalyticsPreviewFixture) {
        const fixture = global.EmocogAnalyticsPreviewFixture;
        return query.mode === 'group' && fixture.groupSessions ? fixture.groupSessions : fixture.sessions;
      }
      const params = new URLSearchParams();
      if (query.projectId) params.set('project_id', query.projectId);
      if (query.protocolId) params.set('protocol_id', query.protocolId);
      if (query.protocolVersion) params.set('protocol_version', query.protocolVersion);
      params.set('include_incomplete', query.mode !== 'session' || query.includeIncompleteSessions ? 'true' : 'false');
      const suffix = params.toString() ? `?${params}` : '';
      return listFromResponse(await global.apiGet('/sessions' + suffix));
    },
    async filterOptions(query) {
      if (global.EmocogAnalyticsPreviewFixture) return normalizeOptions(global.EmocogAnalyticsPreviewFixture.filterOptions);
      const params = new URLSearchParams();
      if (query.projectId) params.set('project_id', query.projectId);
      if (query.protocolId) params.set('protocol_id', query.protocolId);
      if (query.protocolVersion) params.set('protocol_version', query.protocolVersion);
      return normalizeOptions(await global.apiGet('/analytics/v1/filter-options?' + params.toString()));
    },
    async createSnapshot(query) {
      if (global.EmocogAnalyticsPreviewFixture) {
        const sessionIds = query.filters.sessionIds.slice();
        const participants = query.filters.participantIds.slice();
        const groupMode = query.mode === 'group';
        return {
          id: 'preview-snapshot-001',
          datasetHash: 'sha256:preview-interface-only',
          createdAt: new Date().toISOString(),
          queryEcho: query,
          includedParticipantIds: participants.length ? participants : (groupMode ? Array.from({ length: 12 }, (_, index) => `P-${String(index + 1).padStart(3, '0')}`) : ['P-042']),
          includedSessionIds: sessionIds.length ? sessionIds : (groupMode ? Array.from({ length: 12 }, (_, index) => 201 + index) : [105]),
          excludedSessions: groupMode ? [{ sessionId: 213, reasonCode: 'gaze_qc_invalid', channel: 'gaze' }, { sessionId: 214, reasonCode: 'gaze_qc_invalid', channel: 'gaze' }] : [],
          versions: { protocol: query.protocolVersion, aoiSchema: '1.2', metricsCatalog: '1.0', qcRules: 'qc-rules-1.0.0', frontend: 'researcher-web', backend: 'preview' }
        };
      }
      if (typeof global.apiPost !== 'function') throw new Error('501 — analytics snapshot API is unavailable');
      return global.apiPost('/analytics/v1/snapshots', query);
    },
    async sessionSummary(sessionId, snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewSessionSummary(sessionId, snapshot);
      const path = `/analytics/v1/sessions/${analyticsPathSegment(sessionId)}/summary?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      return validateAnalyticsResponse(await global.apiGet(path), 'session_summary', snapshot.id);
    },
    async sessionAoi(sessionId, snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewSessionAoi(snapshot);
      const path = `/analytics/v1/sessions/${analyticsPathSegment(sessionId)}/aoi?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      return hydrateVisualResponse(validateAnalyticsResponse(await global.apiGet(path), 'session_aoi', snapshot.id));
    },
    async sessionHeatmap(sessionId, snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewSessionHeatmap(snapshot);
      const path = `/analytics/v1/sessions/${analyticsPathSegment(sessionId)}/heatmap?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      return hydrateVisualResponse(validateAnalyticsResponse(await global.apiGet(path), 'heatmap', snapshot.id));
    },
    async sessionVisuals(sessionId, snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewSessionVisuals(snapshot);
      const path = `/analytics/v1/sessions/${analyticsPathSegment(sessionId)}/visuals?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      return hydrateVisualResponse(validateAnalyticsResponse(await global.apiGet(path), 'session_visuals', snapshot.id));
    },
    async groupSummary(snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewGroupSummary(snapshot);
      const path = `/analytics/v1/groups/summary?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      return validateAnalyticsResponse(await global.apiGet(path), 'group_summary', snapshot.id);
    },
    async groupHeatmap(snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewGroupHeatmap(snapshot);
      const path = `/analytics/v1/groups/heatmap?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      const response = validateAnalyticsResponse(await global.apiGet(path), 'heatmap', snapshot.id);
      return hydrateVisualResponse(response);
    },
    async comparison(comparisonId, snapshot) {
      if (global.EmocogAnalyticsPreviewFixture) return previewModelResult(snapshot, comparisonId);
      const path = `/analytics/v1/comparisons/${analyticsPathSegment(comparisonId)}?snapshot_id=${encodeURIComponent(snapshot.id)}`;
      return validateAnalyticsResponse(await global.apiGet(path), 'model_result', snapshot.id);
    },
    async exportSnapshot(state, format, content) {
      const snapshot = state.snapshot;
      if (!snapshot || state.dirty) throw new Error(tr('Нет зафиксированной выборки','No fixed selection'));
      if (global.EmocogAnalyticsPreviewFixture) {
        const bundle = buildExportBundle(state, content);
        const body = format === 'json' ? JSON.stringify(bundle, null, 2) : exportBundleCsv(bundle);
        return { blob: new Blob([body], { type: format === 'json' ? 'application/json' : 'text/csv;charset=utf-8' }), filename: exportFilename(state, format), bundle };
      }
      const params = new URLSearchParams({ snapshot_id: snapshot.id, format, content });
      const base = String(global.API_BASE || '').replace(/\/$/, '');
      return global.WecogHttp.request(`${base}/analytics/v1/exports?${params.toString()}`, {
        headers: typeof global.apiRequestHeaders === 'function' ? global.apiRequestHeaders(false) : {},
        credentials: 'include', redirect: 'error'
      }, async response => {
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const responseSnapshot = response.headers.get('X-Analysis-Snapshot-Id');
      const responseHash = response.headers.get('X-Dataset-Hash');
      if (!responseSnapshot || String(responseSnapshot) !== String(snapshot.id)) throw new Error('409 — export snapshot does not match the screen');
      if (!responseHash || String(responseHash) !== String(snapshot.datasetHash)) throw new Error('409 — export dataset hash does not match the screen');
      return { blob: await response.blob(), filename: exportFilename(state, format), bundle: null };
      }, { scope: 'workspace', transfer: true });
    }
  };

  function chooseId(rows, savedId) {
    const saved = String(savedId || '');
    const found = rows.find(row => String(row && row.id) === saved);
    return found ? String(found.id) : (rows[0] && rows[0].id != null ? String(rows[0].id) : '');
  }

  const defaultDraft = {
    mode: 'session', protocolVersion: '', blockId: '', stimulusId: '', aoiId: '',
    groupId: '', conditionId: '', comparisonId: '',
    comparisonDesign: 'paired', comparisonAxis: 'block', comparisonMetric: 'task.rt_mean_ms',
    referenceLevel: '', comparisonLevel: '', referenceParticipants: [], comparisonParticipants: [],
    qcMode: 'valid_and_borderline', qcChannels: ['task', 'gaze'],
    dateFrom: '', dateTo: '', includeIncompleteSessions: false
  };
  const knownQcChannels = new Set(['task', 'gaze', 'blink', 'face', 'head_hands', 'rppg', 'respiration']);
  const comparisonMetrics = new Set(['task.rt_mean_ms', 'task.rt_median_ms', 'task.accuracy_pct', 'physiology.bpm_mean', 'physiology.respiration_mean']);
  const savedDraft = (() => {
    const saved = storedJson(QUERY_KEY, {});
    const draft = {};
    for (const [key, fallback] of Object.entries(defaultDraft)) {
      const value = saved[key];
      if (Array.isArray(fallback)) {
        if (Array.isArray(value)) draft[key] = [...new Set(value.filter(item => typeof item === 'string' && item.length <= 128))];
      } else if (typeof value === typeof fallback) draft[key] = value;
    }
    if (Array.isArray(draft.qcChannels)) {
      const known = draft.qcChannels.filter(channel => knownQcChannels.has(channel));
      draft.qcChannels = draft.qcChannels.length && !known.length ? defaultDraft.qcChannels.slice() : known;
    }
    if (!['valid_only', 'valid_and_borderline', 'all'].includes(draft.qcMode)) delete draft.qcMode;
    if (!['paired', 'independent'].includes(draft.comparisonDesign)) delete draft.comparisonDesign;
    if (!['block', 'condition'].includes(draft.comparisonAxis)) delete draft.comparisonAxis;
    if (!comparisonMetrics.has(draft.comparisonMetric)) delete draft.comparisonMetric;
    if (saved.analysisLevel === 'level_2') draft.analysisLevel = saved.analysisLevel;
    return draft;
  })();

  function selectedProtocol(state) {
    return state.protocols.find(row => String(row.id) === String(state.query.protocolId)) || null;
  }

  function protocolVersions(protocol) {
    if (!protocol) return [];
    const values = [];
    if (Array.isArray(protocol.versions)) protocol.versions.forEach(item => values.push(typeof item === 'object' ? item.version : item));
    if (values.length) return [...new Set(values.filter(Boolean).map(String))];
    values.push(protocol.version, protocol.protocol_version, protocol.definition && (protocol.definition.version || protocol.definition.schemaVersion));
    return [...new Set(values.filter(Boolean).map(String))];
  }

  function protocolVersionLabel(version) {
    if (/^publication:/.test(version)) return tr('Публикация ', 'Publication ') + version.split(':')[1];
    if (/^invitation:/.test(version)) return tr('Историческая версия ', 'Historical version ') + version.split(':')[1];
    if (version === 'legacy') return tr('Без подтверждённой версии', 'Unverified version');
    return version;
  }

  function metricIdsForState(state) {
    const passive = (global.EmocogPassiveMetrics?.definitions || []).map(item => item.id);
    const metrics = global.EmocogAnalyticsPlan?.metrics || [];
    const supported = new Set([...metrics.map(item => item.id), ...passive]);
    const protocol = selectedProtocol(state);
    const plan = protocol && (protocol.analyticsPlan || protocol.analytics_plan || protocol.definition && protocol.definition.analyticsPlan);
    const stored = state.filterOptions?.selectedMetricIds?.length ? state.filterOptions.selectedMetricIds : plan?.selectedMetricIds || plan?.metricIds;
    const selected = Array.isArray(stored) ? stored.filter(id => supported.has(id)) : [];
    const defaults = metrics.filter(item => item.defaultSelected || item.mandatory).map(item => item.id);
    return [...new Set([...(selected.length ? selected : defaults), ...passive])];
  }

  function dateBoundary(value, endOfDay) {
    if (!value) return null;
    const suffix = endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z';
    const parsed = new Date(value + suffix);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
  }

  function buildAnalyticsQuery(state) {
    const row = selectedSession(state);
    const sessionMode = state.query.mode === 'session';
    const comparison = state.filterOptions.comparisons.find(item => String(item.id) === String(state.query.comparisonId));
    const levelTwo = !sessionMode && state.groupLevel === 'level-2';
    const query = {
      schemaVersion: '1.0',
      mode: state.query.mode,
      analysisLevel: state.query.mode === 'session' ? 'level_1' : state.groupLevel.replace('-', '_'),
      projectId: coerceId(state.query.projectId),
      protocolId: coerceId(state.query.protocolId),
      protocolVersion: state.query.protocolVersion,
      metricIds: metricIdsForState(state),
      filters: {
        participantIds: [],
        sessionIds: sessionMode && row ? [coerceId(row.id)] : [],
        groupIds: levelTwo && comparison ? (comparison.groupIds || []).slice() : (state.query.groupId ? [state.query.groupId] : []),
        conditionIds: state.query.conditionId ? [state.query.conditionId] : (levelTwo && comparison && Array.isArray(comparison.conditionIds) ? comparison.conditionIds.slice() : []),
        blockIds: !sessionMode && state.query.blockId ? [state.query.blockId] : [],
        stimulusIds: !sessionMode && state.query.stimulusId ? [state.query.stimulusId] : [],
        aoiIds: !sessionMode && state.query.aoiId ? [state.query.aoiId] : [],
        // A deliberately selected session must remain inspectable even when QC marked it invalid.
        qcMode: sessionMode ? 'all' : state.query.qcMode,
        qcChannels: state.query.qcChannels.slice(),
        minValidFraction: null,
        minSignalConfidence: null,
        dateFrom: sessionMode ? null : dateBoundary(state.query.dateFrom, false),
        dateTo: sessionMode ? null : dateBoundary(state.query.dateTo, true),
        includeIncompleteSessions: sessionMode || state.query.includeIncompleteSessions === true
      }
    };
    if (levelTwo && state.query.comparisonId === 'custom') {
      const draft = state.query;
      query.metricIds = [draft.comparisonMetric];
      ['groupIds', 'conditionIds', 'blockIds', 'stimulusIds', 'aoiIds'].forEach(key => { query.filters[key] = []; });
      query.comparison = draft.comparisonDesign === 'independent'
        ? { design: 'independent', metricId: draft.comparisonMetric, referenceParticipantIds: draft.referenceParticipants.slice(), comparisonParticipantIds: draft.comparisonParticipants.slice() }
        : { design: 'paired', metricId: draft.comparisonMetric, axis: draft.comparisonAxis, referenceId: draft.referenceLevel, comparisonId: draft.comparisonLevel };
    } else if (levelTwo && comparison) query.comparison = { factorIds: (comparison.factorIds || []).slice(), contrastIds: (comparison.contrastIds || []).slice() };
    return query;
  }

  function comparisonIssue(state) {
    const q = state.query;
    if (q.mode !== 'group' || state.groupLevel !== 'level-2') return '';
    if (!q.comparisonId) return tr('Настройте сравнение ниже.', 'Configure a comparison below.');
    if (q.comparisonId !== 'custom') return '';
    if (q.comparisonDesign === 'paired') {
      if (!q.referenceLevel || !q.comparisonLevel || q.referenceLevel === q.comparisonLevel) return tr('Выберите два разных блока или условия.', 'Select two different blocks or conditions.');
      if (q.comparisonMetric.startsWith('physiology.') && q.comparisonAxis !== 'block') return tr('Для ЧСС и дыхания выберите сравнение блоков.', 'For heart rate and respiration, compare recorded blocks.');
    } else {
      if (!q.referenceParticipants.length || !q.comparisonParticipants.length) return tr('Выберите участников обеих групп.', 'Select participants for both groups.');
      if (q.referenceParticipants.some(id => q.comparisonParticipants.includes(id))) return tr('Участник не может входить в обе независимые группы.', 'A participant cannot belong to both independent groups.');
      const current = new Set(state.sessions.map(row => String(row.participant_id)).filter(id => id !== 'undefined' && id !== 'null'));
      if ([...q.referenceParticipants, ...q.comparisonParticipants].some(id => !current.has(id))) {
        return tr('Некоторые участники недоступны в выбранной версии. Выберите группы заново.', 'Some participants are unavailable in this version. Select the groups again.');
      }
    }
    return '';
  }

  const store = {
    state: {
      status: 'idle',
      emptyKind: '',
      refinementOpen: null,
      error: null,
      projects: [],
      protocols: [],
      sessions: [],
      filterOptions: normalizeOptions(null),
      filterOptionsError: null,
      query: Object.assign({}, defaultDraft, savedDraft, {
        projectId: selectedStored(PROJECT_KEY),
        protocolId: selectedStored(PROTOCOL_KEY),
        sessionId: selectedStored(SESSION_KEY)
      }),
      groupLevel: savedDraft.analysisLevel === 'level_2' ? 'level-2' : 'level-1',
      dirty: true,
      snapshotStatus: 'idle',
      snapshot: null,
      snapshotError: null,
      summaryStatus: 'idle',
      summaryResponse: null,
      summaryError: null,
      visualStatus: 'idle',
      visualResponse: null,
      aoiResponse: null,
      heatmapResponse: null,
      visualError: null,
      layers: { heatmap: true, aoi: true, fixations: true },
      groupStatus: 'idle',
      groupResponse: null,
      groupError: null,
      groupHeatmapStatus: 'idle',
      groupHeatmapResponse: null,
      groupHeatmapError: null,
      comparisonStatus: 'idle',
      comparisonResponse: null,
      comparisonError: null,
      importStatus: 'idle',
      importMessage: ''
    },
    listeners: new Set(),
    requestId: 0,
    applyRequestId: 0,
    summaryRequestId: 0,
    visualRequestId: 0,
    groupRequestId: 0,
    groupHeatmapRequestId: 0,
    comparisonRequestId: 0,
    importRequestId: 0,
    initialized: false,

    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    },

    emit() {
      this.listeners.forEach(listener => listener(this.state));
    },

    persist() {
      try {
        global.localStorage.setItem(QUERY_KEY, JSON.stringify(Object.assign({}, this.state.query, { analysisLevel: this.state.groupLevel.replace('-', '_') })));
      } catch (_) {}
    },

    changed() {
      ++this.applyRequestId;
      if (this.state.snapshotStatus === 'creating') this.state.snapshotStatus = 'idle';
      this.state.dirty = true;
      this.state.snapshotError = null;
      this.persist();
      this.emit();
    },

    invalidateStaleSnapshot(error) {
      if (error?.code !== 'analytics_snapshot_stale') return false;
      ++this.applyRequestId;
      for (const prefix of ['summary', 'visual', 'group', 'groupHeatmap', 'comparison']) {
        ++this[prefix + 'RequestId'];
        this.state[prefix + 'Status'] = 'idle';
        this.state[prefix + 'Response'] = null;
        this.state[prefix + 'Error'] = null;
      }
      this.state.aoiResponse = null;
      this.state.heatmapResponse = null;
      this.state.snapshot = null;
      this.state.dirty = true;
      this.state.snapshotStatus = 'error';
      this.state.snapshotError = error;
      this.persist();
      this.emit();
      return true;
    },

    setStatus(status, patch) {
      Object.assign(this.state, patch || {}, { status });
      this.emit();
    },

    async initialize(force) {
      const currentProjectId = selectedStored(PROJECT_KEY);
      if (currentProjectId && String(currentProjectId) !== String(this.state.query.projectId || '')) {
        this.state.query.projectId = String(currentProjectId);
        this.state.query.protocolId = '';
        this.state.query.protocolVersion = '';
        this.state.query.sessionId = '';
        this.state.snapshot = null;
        this.state.summaryResponse = null;
        this.state.visualResponse = null;
        this.state.aoiResponse = null;
        this.state.heatmapResponse = null;
        this.state.dirty = true;
        force = true;
      }
      if (this.initialized && !force) {
        this.emit();
        return;
      }
      this.initialized = true;
      if (!Array.isArray(this.state.query.qcChannels)) this.state.query.qcChannels = defaultDraft.qcChannels.slice();
      ['referenceParticipants', 'comparisonParticipants'].forEach(key => {
        if (!Array.isArray(this.state.query[key])) this.state.query[key] = [];
      });
      if (!hasAuth() || (!global.EmocogAnalyticsPreviewFixture && typeof global.apiGet !== 'function')) {
        this.setStatus('unauthorized', { error: null, projects: [], protocols: [], sessions: [] });
        return;
      }
      const requestId = ++this.requestId;
      this.setStatus('loading', { error: null, emptyKind: '' });
      try {
        const projects = await api.projects();
        if (requestId !== this.requestId) return;
        if (!projects.length) {
          this.state.query.projectId = '';
          this.state.query.protocolId = '';
          this.state.query.sessionId = '';
          this.state.query.protocolVersion = '';
          this.setStatus('empty', { projects: [], protocols: [], sessions: [], emptyKind: 'projects' });
          return;
        }
        const projectId = chooseId(projects, this.state.query.projectId);
        this.state.projects = projects;
        this.state.query.projectId = projectId;
        storeSelected(PROJECT_KEY, projectId);
        await this.loadProjectContext(requestId);
      } catch (error) {
        if (requestId !== this.requestId) return;
        this.handleError(error);
      }
    },

    async importResult(file) {
      if (this.state.importStatus === 'loading') return;
      const importRequestId = ++this.importRequestId;
      const context = resultImportContext(this.state);
      const current = () => importRequestId === this.importRequestId && context === resultImportContext(this.state);
      this.state.importStatus = 'loading';
      this.state.importMessage = tr('Проверяем и отправляем результат…','Validating and uploading the result…');
      this.emit();
      try {
        const imported = await importResultJson(file, this.state);
        if (!current()) return;
        const allSessions = await api.sessions({ ...this.state.query, protocolVersion: '', mode: 'group', includeIncompleteSessions: true });
        if (!current()) return;
        const versionRow = allSessions.find(row => String(row.session_id) === imported.sessionId);
        if (versionRow?.protocol_version) this.state.query.protocolVersion = versionRow.protocol_version;
        const importedQc = String(imported.result?.qc_validity || '').toLowerCase();
        if (importedQc === 'invalid') this.state.query.qcMode = 'all';
        else if (importedQc === 'borderline' && this.state.query.qcMode === 'valid_only') {
          this.state.query.qcMode = 'valid_and_borderline';
        }
        this.persist();
        const qcSuffix = importedQc
          ? ` · QC: ${statusLabel(importedQc)}`
          : '';
        this.state.importStatus = 'success';
        this.state.importMessage = `${tr('Результат принят и добавлен','Result accepted and imported')} · ${imported.sessionId}${qcSuffix}`;
        await this.initialize(true);
        if (!current()) return;
        const importedRow = this.state.sessions.find(row => (
          String(row.session_id || '') === imported.sessionId
        ));
        if (importedRow) {
          this.state.query.sessionId = String(importedRow.id);
          storeSelected(SESSION_KEY, this.state.query.sessionId);
          this.persist();
        }
        this.state.importStatus = 'success';
        this.state.importMessage = `${tr('Результат принят и добавлен','Result accepted and imported')} · ${imported.sessionId}${qcSuffix}`;
        this.emit();
      } catch (error) {
        if (!current()) return;
        this.state.importStatus = 'error';
        this.state.importMessage = `${tr('Не удалось импортировать','Import failed')}: ${error.message}`;
        this.emit();
      } finally {
        if (!current() && importRequestId === this.importRequestId && this.state.importStatus === 'loading') {
          this.state.importStatus = 'idle';
          this.state.importMessage = '';
          this.emit();
        }
      }
    },

    async loadProjectContext(parentRequestId) {
      const requestId = parentRequestId || ++this.requestId;
      if (!parentRequestId) this.setStatus('loading', { error: null, emptyKind: '' });
      try {
        const protocols = await api.protocols(this.state.query.projectId);
        if (requestId !== this.requestId) return;
        this.state.protocols = protocols;
        this.state.query.protocolId = chooseId(protocols, this.state.query.protocolId);
        const versions = protocolVersions(selectedProtocol(this.state));
        this.state.query.protocolVersion = versions.includes(this.state.query.protocolVersion) ? this.state.query.protocolVersion : (versions[0] || '');
        this.clearDefinitionFilters();
        this.state.query.sessionId = '';
        storeSelected(PROTOCOL_KEY, this.state.query.protocolId);
        storeSelected(SESSION_KEY, '');
        await this.loadSessions(requestId);
      } catch (error) {
        if (requestId !== this.requestId) return;
        this.handleError(error);
      }
    },

    async loadSessions(parentRequestId) {
      const requestId = parentRequestId || ++this.requestId;
      if (!parentRequestId) this.setStatus('loading', { error: null, emptyKind: '' });
      try {
        this.state.filterOptionsError = null;
        const results = await Promise.all([
          api.sessions(this.state.query),
          api.filterOptions(this.state.query).catch(error => {
            if (requestId === this.requestId) this.state.filterOptionsError = error;
            return normalizeOptions(null);
          })
        ]);
        const sessions = results[0];
        if (requestId !== this.requestId) return;
        this.state.sessions = sessions;
        this.state.filterOptions = results[1];
        this.state.query.sessionId = chooseId(sessions, this.state.query.sessionId || selectedStored(SESSION_KEY));
        storeSelected(SESSION_KEY, this.state.query.sessionId);
        if (!sessions.length) {
          this.setStatus('empty', { error: null, emptyKind: 'sessions' });
        } else {
          this.persist();
          this.setStatus('ready', { error: null, emptyKind: '' });
        }
      } catch (error) {
        if (requestId !== this.requestId) return;
        this.handleError(error);
      }
    },

    handleError(error) {
      const status = errorStatus(error);
      if (status === 401 || status === 403) {
        this.setStatus('unauthorized', { error });
      } else {
        this.setStatus('error', { error });
      }
    },

    setProject(projectId) {
      this.state.query.projectId = String(projectId || '');
      this.state.query.protocolId = '';
      this.state.query.sessionId = '';
      this.state.query.protocolVersion = '';
      this.clearDefinitionFilters();
      storeSelected(PROJECT_KEY, this.state.query.projectId);
      this.loadProjectContext();
    },

    setProtocol(protocolId) {
      this.state.query.protocolId = String(protocolId || '');
      this.state.query.sessionId = '';
      const versions = protocolVersions(selectedProtocol(this.state));
      this.state.query.protocolVersion = versions[0] || '';
      this.clearDefinitionFilters();
      storeSelected(PROTOCOL_KEY, this.state.query.protocolId);
      this.loadSessions();
    },

    setProtocolVersion(version) {
      this.state.query.protocolVersion = String(version || '');
      this.clearDefinitionFilters();
      this.loadSessions();
    },

    setSession(sessionId) {
      this.state.query.sessionId = String(sessionId || '');
      storeSelected(SESSION_KEY, this.state.query.sessionId);
      this.changed();
    },

    clearDefinitionFilters() {
      this.state.importStatus = 'idle';
      this.state.importMessage = '';
      this.state.query.groupId = '';
      this.state.query.conditionId = '';
      this.state.query.comparisonId = '';
      this.state.query.referenceLevel = '';
      this.state.query.comparisonLevel = '';
      this.state.query.referenceParticipants = [];
      this.state.query.comparisonParticipants = [];
      this.state.query.blockId = '';
      this.state.query.stimulusId = '';
      this.state.query.aoiId = '';
      this.state.filterOptions = normalizeOptions(null);
      this.state.dirty = true;
    },

    setFilter(name, value) {
      if (!(name in defaultDraft)) return;
      this.state.query[name] = ['referenceParticipants', 'comparisonParticipants'].includes(name)
        ? [...new Set(Array.isArray(value) ? value.map(String) : [])]
        : name === 'includeIncompleteSessions' ? value === true : String(value || '');
      if (name === 'comparisonAxis') {
        this.state.query.referenceLevel = '';
        this.state.query.comparisonLevel = '';
      }
      if (name === 'includeIncompleteSessions' && this.state.query.mode === 'session') {
        this.changed();
        this.loadSessions();
        return;
      }
      if (name === 'blockId') {
        this.state.query.stimulusId = '';
        this.state.query.aoiId = '';
      }
      if (name === 'stimulusId') this.state.query.aoiId = '';
      if (name === 'comparisonId') {
        const comparison = this.state.filterOptions.comparisons.find(item => String(item.id) === this.state.query.comparisonId);
        if (comparison && Array.isArray(comparison.conditionIds) && comparison.conditionIds.length === 1) {
          this.state.query.conditionId = String(comparison.conditionIds[0]);
        }
      }
      this.changed();
    },

    toggleChannel(channel, checked) {
      const values = new Set(this.state.query.qcChannels);
      if (checked) values.add(channel); else values.delete(channel);
      this.state.query.qcChannels = [...values];
      this.changed();
    },

    setMode(mode) {
      this.state.query.mode = mode === 'group' ? 'group' : 'session';
      this.changed();
    },

    resetFilters() {
      ++this.summaryRequestId;
      ++this.visualRequestId;
      ++this.groupRequestId;
      ++this.groupHeatmapRequestId;
      ++this.comparisonRequestId;
      Object.assign(this.state.query, defaultDraft, {
        projectId: this.state.query.projectId,
        protocolId: this.state.query.protocolId,
        protocolVersion: protocolVersions(selectedProtocol(this.state))[0] || '',
        sessionId: ''
      });
      this.clearDefinitionFilters();
      this.state.sessions = [];
      this.state.status = 'loading';
      storeSelected(SESSION_KEY, '');
      this.state.snapshot = null;
      this.state.snapshotStatus = 'idle';
      this.state.summaryStatus = 'idle';
      this.state.summaryResponse = null;
      this.state.summaryError = null;
      this.state.visualStatus = 'idle';
      this.state.visualResponse = null;
      this.state.aoiResponse = null;
      this.state.heatmapResponse = null;
      this.state.visualError = null;
      this.state.groupStatus = 'idle';
      this.state.groupResponse = null;
      this.state.groupError = null;
      this.state.groupHeatmapStatus = 'idle';
      this.state.groupHeatmapResponse = null;
      this.state.groupHeatmapError = null;
      this.state.comparisonStatus = 'idle';
      this.state.comparisonResponse = null;
      this.state.comparisonError = null;
      this.changed();
      return this.loadSessions();
    },

    async apply() {
      if (this.state.status === 'loading') return;
      if (this.state.query.mode === 'session' && !selectedSession(this.state)) return;
      if (this.state.query.mode === 'session') {
        this.state.query.blockId = '';
        this.state.query.stimulusId = '';
        this.state.query.aoiId = '';
      }
      if (this.state.query.mode !== 'session' && this.state.query.dateFrom && this.state.query.dateTo && this.state.query.dateFrom > this.state.query.dateTo) {
        this.state.snapshotStatus = 'error';
        this.state.snapshotError = new Error(tr('Дата начала не может быть позже даты окончания','Start date cannot be later than end date'));
        this.emit();
        return;
      }
      if (!this.state.query.qcChannels.length) {
        this.state.snapshotStatus = 'error';
        this.state.snapshotError = new Error(tr('Выберите хотя бы один QC-канал','Select at least one QC channel'));
        this.emit();
        return;
      }
      if (comparisonIssue(this.state)) {
        this.state.snapshotStatus = 'error';
        this.state.snapshotError = new Error(comparisonIssue(this.state));
        this.emit();
        return;
      }
      const applyRequestId = ++this.applyRequestId;
      const submittedQuery = buildAnalyticsQuery(this.state);
      const queryFingerprint = JSON.stringify(submittedQuery);
      const currentApply = () => applyRequestId === this.applyRequestId && queryFingerprint === JSON.stringify(buildAnalyticsQuery(this.state));
      ++this.summaryRequestId;
      ++this.visualRequestId;
      ++this.groupRequestId;
      ++this.groupHeatmapRequestId;
      ++this.comparisonRequestId;
      this.state.dirty = true;
      this.state.snapshotStatus = 'creating';
      this.state.snapshotError = null;
      this.state.summaryStatus = 'idle';
      this.state.summaryResponse = null;
      this.state.summaryError = null;
      this.state.visualStatus = 'idle';
      this.state.visualResponse = null;
      this.state.aoiResponse = null;
      this.state.heatmapResponse = null;
      this.state.visualError = null;
      this.state.groupStatus = 'idle';
      this.state.groupResponse = null;
      this.state.groupError = null;
      this.state.groupHeatmapStatus = 'idle';
      this.state.groupHeatmapResponse = null;
      this.state.groupHeatmapError = null;
      this.state.comparisonStatus = 'idle';
      this.state.comparisonResponse = null;
      this.state.comparisonError = null;
      this.emit();
      try {
        const response = await api.createSnapshot(submittedQuery);
        if (!currentApply()) return;
        this.state.snapshot = response && response.data && !response.id ? response.data : response;
        this.state.snapshotStatus = 'ready';
        this.state.dirty = false;
        this.persist();
        this.emit();
        if (this.state.query.mode === 'session') await Promise.all([this.loadSessionSummary(), this.loadVisualAnalytics()]);
        else if (this.state.groupLevel === 'level-2') await this.loadComparison();
        else await Promise.all([this.loadGroupSummary(), this.loadGroupHeatmap()]);
      } catch (error) {
        if (!currentApply()) return;
        this.state.snapshotStatus = 'error';
        this.state.snapshotError = error;
        this.emit();
      }
    },

    async loadSessionSummary() {
      const row = selectedSession(this.state);
      if (!row || !this.state.snapshot) return;
      const requestId = ++this.summaryRequestId;
      this.state.summaryStatus = 'loading';
      this.state.summaryError = null;
      this.emit();
      try {
        const response = await api.sessionSummary(row.id, this.state.snapshot);
        if (requestId !== this.summaryRequestId || this.state.dirty) return;
        this.state.summaryResponse = response;
        this.state.summaryStatus = 'ready';
        this.emit();
      } catch (error) {
        if (requestId !== this.summaryRequestId) return;
        if (this.invalidateStaleSnapshot(error)) return;
        if (global.console && typeof global.console.error === 'function') {
          global.console.error(
            '[analytics][session-summary] request failed:',
            error && error.message ? String(error.message) : String(error)
          );
        }
        this.state.summaryResponse = null;
        this.state.summaryStatus = 'error';
        this.state.summaryError = error;
        this.emit();
      }
    },

    async loadVisualAnalytics() {
      const row = selectedSession(this.state);
      if (!row || !this.state.snapshot) return;
      const requestId = ++this.visualRequestId;
      this.state.visualStatus = 'loading';
      this.state.visualError = null;
      this.emit();
      try {
        const response = await api.sessionVisuals(row.id, this.state.snapshot);
        if (requestId !== this.visualRequestId || this.state.dirty) return;
        this.state.visualResponse = response;
        this.state.aoiResponse = null;
        this.state.heatmapResponse = null;
        this.state.visualStatus = 'ready';
        this.emit();
      } catch (error) {
        if (requestId !== this.visualRequestId) return;
        if (this.invalidateStaleSnapshot(error)) return;
        this.state.visualResponse = null;
        this.state.aoiResponse = null;
        this.state.heatmapResponse = null;
        this.state.visualStatus = 'error';
        this.state.visualError = error;
        this.emit();
      }
    },

    setLayer(name, checked) {
      if (!(name in this.state.layers)) return;
      this.state.layers[name] = checked === true;
      this.emit();
    },

    async loadGroupSummary() {
      if (!this.state.snapshot) return;
      const requestId = ++this.groupRequestId;
      this.state.groupStatus = 'loading';
      this.state.groupError = null;
      this.emit();
      try {
        const response = await api.groupSummary(this.state.snapshot);
        if (requestId !== this.groupRequestId || this.state.dirty) return;
        this.state.groupResponse = response;
        this.state.groupStatus = 'ready';
        this.emit();
      } catch (error) {
        if (requestId !== this.groupRequestId) return;
        if (this.invalidateStaleSnapshot(error)) return;
        this.state.groupResponse = null;
        this.state.groupStatus = 'error';
        this.state.groupError = error;
        this.emit();
      }
    },

    async loadGroupHeatmap() {
      if (!this.state.snapshot) return;
      if (!metricIdsForState(this.state).includes('viz.heatmap')) {
        this.state.groupHeatmapStatus = 'not_configured';
        this.emit();
        return;
      }
      if (!this.state.query.blockId || !this.state.query.stimulusId) {
        this.state.groupHeatmapStatus = 'context_required';
        this.emit();
        return;
      }
      const requestId = ++this.groupHeatmapRequestId;
      this.state.groupHeatmapStatus = 'loading';
      this.state.groupHeatmapError = null;
      this.emit();
      try {
        const response = await api.groupHeatmap(this.state.snapshot);
        if (requestId !== this.groupHeatmapRequestId || this.state.dirty) return;
        if (response.data && response.data.equalParticipantWeight !== true) throw new Error('409 — group heatmap must use equal participant weight');
        this.state.groupHeatmapResponse = response;
        this.state.groupHeatmapStatus = 'ready';
        this.emit();
      } catch (error) {
        if (requestId !== this.groupHeatmapRequestId) return;
        if (this.invalidateStaleSnapshot(error)) return;
        this.state.groupHeatmapResponse = null;
        this.state.groupHeatmapStatus = 'error';
        this.state.groupHeatmapError = error;
        this.emit();
      }
    },

    async loadComparison() {
      if (!this.state.snapshot || !this.state.query.comparisonId) return;
      const requestId = ++this.comparisonRequestId;
      this.state.comparisonStatus = 'loading';
      this.state.comparisonError = null;
      this.emit();
      try {
        const response = await api.comparison(this.state.query.comparisonId, this.state.snapshot);
        if (requestId !== this.comparisonRequestId || this.state.dirty) return;
        this.state.comparisonResponse = response;
        this.state.comparisonStatus = 'ready';
        this.emit();
      } catch (error) {
        if (requestId !== this.comparisonRequestId) return;
        if (this.invalidateStaleSnapshot(error)) return;
        this.state.comparisonResponse = null;
        this.state.comparisonStatus = 'error';
        this.state.comparisonError = error;
        this.emit();
      }
    },

    setGroupLevel(level) {
      if (level === 'level-3') return;
      this.state.groupLevel = level;
      if (level === 'level-2' && !this.state.query.comparisonId) this.state.query.comparisonId = 'custom';
      this.changed();
    }
  };

  function optionLabel(row, kind) {
    if (kind === 'project') return localizedName(row, row.title || `${tr('Проект','Project')} ${row.id}`);
    if (kind === 'protocol') return localizedName(row, row.title || row.definition?.title || `${tr('Протокол','Protocol')} ${row.id}`);
    const alias = row.participant_alias || row.participant_id;
    const participant = alias && !internalLabel(alias) ? alias : tr('Сессия', 'Session') + (row.id != null ? ' ' + row.id : '');
    const started = row.started_at ? new Date(row.started_at) : null;
    const date = started && Number.isFinite(started.getTime()) ? ` · ${new Intl.DateTimeFormat(isEnglish() ? 'en-US' : 'ru-RU').format(started)}` : '';
    const completion = row.status || row.completion_status ? ` · ${statusLabel(row.status || row.completion_status)}` : '';
    return `${participant}${date}${completion}`;
  }

  function internalLabel(value) {
    return /^(?:std_|(?:block|trial|presentation|stimulus)[_-]\d|api:)|^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$|^\d+$/i.test(String(value ?? ''));
  }

  function reportLabels(state) {
    const summary = state.summaryResponse?.data;
    const visuals = state.visualResponse?.data?.contexts || [];
    const blocks = new Map(), stimuli = new Map(), people = new Map(), areas = new Map();
    const add = (map, id, name) => {
      if (id == null || id === '') return;
      const key = String(id);
      if (!map.has(key) || !map.get(key)) map.set(key, name && !internalLabel(name) && name !== key ? name : '');
    };
    for (const row of state.filterOptions.blocks) add(blocks, row.id, localizedName(row, ''));
    for (const row of state.filterOptions.stimuli) add(stimuli, row.id, localizedName(row, ''));
    for (const row of state.filterOptions.aois) add(areas, row.id, localizedName(row, ''));
    for (const row of state.sessions) add(people, row.participant_id, row.participant_alias);
    for (const metric of state.groupResponse?.data?.metrics || []) {
      for (const row of metric.participantValues || []) add(people, row.participantId);
    }
    for (const row of state.comparisonResponse?.data?.pairs || []) add(people, row.participantId);
    for (const row of visuals) {
      add(blocks, row.blockId, row.blockName);
      add(stimuli, row.stimulus?.id, row.stimulus?.name);
    }
    for (const row of summary?.physiologyIntervals?.blocks || []) add(blocks, row.blockId);
    for (const row of summary?.connectedness?.trials || []) add(blocks, row.blockId);
    const ordinal = new Map([...blocks.keys()].map((id, index) => [id, index + 1]));
    const personOrdinal = new Map([...people.keys()].map((id, index) => [id, index + 1]));
    const areaOrdinal = new Map([...areas.keys()].map((id, index) => [id, index + 1]));
    const standard = new Map([
      ['std_simple_black_square', tr('Чёрный квадрат', 'Black square')],
      ['std_go_green_circle', tr('Зелёный круг', 'Green circle')],
      ['std_nogo_red_circle', tr('Красный круг', 'Red circle')],
    ]);
    return {
      participant: id => people.get(String(id)) || (internalLabel(id)
        ? `${tr('Участник', 'Participant')} ${personOrdinal.get(String(id)) || '—'}` : String(id ?? '—')),
      area: id => areas.get(String(id)) || `${tr('Область', 'Area')} ${areaOrdinal.get(String(id)) || '—'}`,
      block: id => blocks.get(String(id)) || (ordinal.has(String(id)) ? tr('Блок', 'Block') + ' ' + ordinal.get(String(id)) : tr('Блок не указан', 'Block not specified')),
      stimulus: (id, name) => name && !internalLabel(name) ? name
        : stimuli.get(String(id)) || standard.get(String(id)) || tr('Стимул', 'Stimulus'),
    };
  }

  function selectHtml(id, label, rows, value, kind, disabled) {
    return `<label style="display:flex;flex-direction:column;gap:5px;min-width:${kind === 'session' ? '260px' : '190px'};flex:1;">
      <span style="font-size:10px;font-weight:750;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">${label}</span>
      <select id="${id}" ${disabled ? 'disabled' : ''} style="width:100%;padding:9px 10px;border:1px solid var(--stroke);border-radius:10px;background:var(--card-bg);color:var(--text);font-size:12px;">
        ${rows.length ? rows.map(row => `<option value="${escapeHtml(row.id)}" ${String(row.id) === String(value) ? 'selected' : ''}>${escapeHtml(optionLabel(row, kind))}</option>`).join('') : `<option value="">${tr('Нет доступных вариантов','No options available')}</option>`}
      </select>
    </label>`;
  }

  function simpleSelectHtml(id, label, rows, value, disabled, allLabel) {
    return `<label style="display:flex;flex-direction:column;gap:5px;min-width:170px;flex:1;">
      <span style="font-size:10px;font-weight:750;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">${label}</span>
      <select id="${id}" ${disabled ? 'disabled' : ''} style="width:100%;padding:9px 10px;border:1px solid var(--stroke);border-radius:10px;background:var(--card-bg);color:var(--text);font-size:12px;">
        ${allLabel == null ? '' : `<option value="">${allLabel}</option>`}
        ${rows.map(row => `<option value="${escapeHtml(row.id)}" ${String(row.id) === String(value) ? 'selected' : ''}>${escapeHtml(localizedName(row, row.label || row.id))}</option>`).join('')}
      </select>
    </label>`;
  }

  function appliedChipsHtml(state) {
    const snapshot = state.snapshot;
    const source = snapshot && !state.dirty && snapshot.queryEcho || buildAnalyticsQuery(state);
    const filters = source.filters;
    const optionName = (rows, id) => localizedName(rows.find(row => String(row.id) === String(id)), id);
    const chips = [
      optionName(state.projects, source.projectId),
      `${optionName(state.protocols, source.protocolId)} · ${protocolVersionLabel(source.protocolVersion)}`,
      source.mode === 'session' ? optionLabel(selectedSession(state) || {}, 'session') : tr('Все подходящие сессии','All matching sessions'),
      source.mode === 'group' && state.query.comparisonId && optionName(state.filterOptions.comparisons, state.query.comparisonId),
      filters.groupIds.length && filters.groupIds.map(id => optionName(state.filterOptions.groups, id)).join(' + '),
      filters.conditionIds.length && filters.conditionIds.map(id => optionName(state.filterOptions.conditions, id)).join(', '),
      filters.blockIds[0] && optionName(state.filterOptions.blocks, filters.blockIds[0]),
      filters.stimulusIds[0] && optionName(state.filterOptions.stimuli, filters.stimulusIds[0]),
      filters.aoiIds[0] && optionName(state.filterOptions.aois, filters.aoiIds[0]),
      qcModeLabel(filters.qcMode)
    ].filter(Boolean);
    return `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:0 2px;">
      <span style="font-size:9px;color:var(--muted);font-weight:750;text-transform:uppercase;">${state.snapshot && !state.dirty ? tr('Применённая выборка','Applied selection') : tr('Черновик выборки','Selection draft')}</span>
      ${chips.map(value => `<span style="padding:4px 8px;border-radius:999px;background:rgba(92,102,189,.08);color:var(--accent);font-size:9px;">${escapeHtml(value)}</span>`).join('')}
    </div>`;
  }

  function snapshotStateHtml(state) {
    if (state.snapshotStatus === 'creating') return `<div class="ab-filter-status" role="status">${tr('Подготавливаем выборку…','Preparing the selection…')}</div>`;
    if (state.snapshotStatus === 'error') {
      const messages = new Map([
        ['analytics_snapshot_stale', tr('Данные или методы расчёта обновились. Нажмите «Применить», чтобы обновить отчёт. Настройки выборки сохранены.', 'Data or calculation methods changed. Select Apply to refresh the report. Your selection settings are preserved.')],
        ['comparison_participant_out_of_scope', tr('Состав доступных участников изменился. Обновите страницу и выберите группы заново.', 'The available participants changed. Reload and select the groups again.')],
        ['analytics_session_limit', tr('Слишком много сессий для одного отчёта. Укажите более короткий период.', 'Too many sessions for one report. Narrow the date range.')],
        ['analytics_payload_limit', tr('Слишком большой объём данных. Сузьте период или выберите меньше сессий.', 'Too much data. Narrow the date range or select fewer sessions.')],
        ['analytics_query_invalid', tr('Сохранённые фильтры не подходят для этого отчёта. Нажмите «Сбросить» и выберите данные заново.', 'The saved filters are not valid for this report. Reset and select the data again.')],
      ]);
      const error = state.snapshotError;
      return `<div class="ab-filter-status" role="alert">${escapeHtml(messages.get(error?.code)
        || (error && !error.status ? error.message : null)
        || tr('Не удалось применить выборку. Проверьте фильтры и повторите.', 'Could not apply the selection. Check the filters and try again.'))}</div>`;
    }
    if (state.snapshot && !state.dirty) {
      const included = Array.isArray(state.snapshot.includedSessionIds) ? state.snapshot.includedSessionIds.length : 0;
      return `<div class="ab-filter-status" role="status">${tr('Сессий в выборке','Sessions in selection')}: <strong>${included}</strong></div>`;
    }
    return `<div style="font-size:10px;color:var(--muted);">${tr('Есть неприменённые изменения','There are unapplied changes')}</div>`;
  }

  function validateExportBundle(bundle, state) {
    const snapshot = state.snapshot;
    if (!bundle || bundle.kind !== 'analytics_export') throw new Error('502 — invalid analytics export');
    if (String(bundle.snapshot && bundle.snapshot.id) !== String(snapshot && snapshot.id)) throw new Error('409 — export snapshot does not match the screen');
    if (String(bundle.snapshot && bundle.snapshot.datasetHash) !== String(snapshot && snapshot.datasetHash)) throw new Error('409 — export dataset hash does not match the screen');
    const screenQc = snapshot && snapshot.queryEcho && snapshot.queryEcho.filters && snapshot.queryEcho.filters.qcMode;
    const exportQc = bundle.snapshot && bundle.snapshot.queryEcho && bundle.snapshot.queryEcho.filters && bundle.snapshot.queryEcho.filters.qcMode;
    if (screenQc !== exportQc) throw new Error('409 — export QC mode does not match the screen');
    const group = state.groupResponse && state.groupResponse.data;
    if (group && (bundle.counts.participants !== group.nParticipants || bundle.counts.sessions !== group.nSessions || bundle.counts.observations !== group.nObservations)) {
      throw new Error('409 — export counts do not match the screen');
    }
    (bundle.longData || []).forEach(row => {
      if (row.value == null && row.status === 'computed') throw new Error(`422 — nullable metric ${row.metricId} requires a non-computed status`);
    });
    return true;
  }

  function triggerDownload(blob, filename) {
    const url = global.URL.createObjectURL(blob);
    const anchor = global.document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.style.display = 'none';
    global.document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => global.URL.revokeObjectURL(url), 0);
  }

  function AnalyticsExportView() {
    const pageTitle = global.document.getElementById('pageTitle');
    if (pageTitle) pageTitle.textContent = tr('Экспорт аналитики','Analytics export');
    if (typeof global.setChips === 'function') global.setChips([tr('Единая выборка','Fixed selection')]);
    const root = global.document.createElement('div');
    const state = store.state;
    root.className = 'grid';
    if (!hasAuth() || (!global.EmocogAnalyticsPreviewFixture && typeof global.fetch !== 'function')) {
      root.innerHTML = `<div style="grid-column:span 12;">${stateCard('unauthorized', tr('Нужна авторизация исследователя','Researcher sign-in required'), tr('Production export не создаёт демонстрационные файлы без авторизации.','Production export does not create demo files without authorization.'))}</div>`;
      return root;
    }
    if (!state.snapshot || state.dirty) {
      root.innerHTML = `<div style="grid-column:span 12;">${stateCard('empty', tr('Нет зафиксированной выборки','No fixed selection'), tr('Откройте аналитику, примените фильтры и только затем создайте export. Собственные фильтры на странице export отсутствуют.','Open analytics, apply the filters, and only then create an export. The export page has no independent filters.'), tr('Вернуться к аналитике','Return to analytics'))}</div>`;
      root.querySelector('#analyticsStateAction')?.addEventListener('click', () => global.navigate && global.navigate('#/analytics/session-card'));
      return root;
    }
    const snapshot = state.snapshot;
    const query = snapshot.queryEcho || {};
    const filters = query.filters || {};
    const counts = buildExportBundle(state, 'both').counts;
    root.innerHTML = `<div class="card" style="grid-column:span 12;padding:0;overflow:hidden;">
      <header style="padding:17px 18px;border-bottom:1px solid var(--stroke);display:flex;justify-content:space-between;gap:14px;align-items:flex-start;flex-wrap:wrap;"><div><h2 style="font-size:17px;color:var(--text);margin:0;">${tr('Экспорт зафиксированной выборки','Fixed-selection export')}</h2><p style="font-size:11px;color:var(--muted);line-height:1.55;margin:6px 0 0;max-width:700px;">${tr('Файл содержит данные и настройки текущего отчёта. Изменить выборку можно в аналитике.','The file contains the data and settings of the current report. Change the selection in analytics.')}</p></div>${global.EmocogAnalyticsPreviewFixture ? `<span style="padding:5px 8px;border-radius:999px;background:rgba(245,158,11,.10);color:var(--warn);font-size:9px;font-weight:700;">${tr('Пример · вымышленные данные','Preview · fictional data')}</span>` : ''}</header>
      <section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:9px;">${[[tr('Snapshot','Snapshot'),snapshot.id],[tr('Dataset hash','Dataset hash'),snapshot.datasetHash],[tr('Участники','Participants'),counts.participants],[tr('Сессии','Sessions'),counts.sessions],[tr('Наблюдения','Observations'),counts.observations],[tr('QC-режим','QC mode'),qcModeLabel(filters.qcMode)]].map(([label,value]) => `<div style="padding:10px;border:1px solid var(--stroke);border-radius:10px;"><div style="font-size:9px;color:var(--muted);text-transform:uppercase;">${escapeHtml(label)}</div><div style="font-size:12px;font-weight:700;color:var(--text);margin-top:4px;word-break:break-word;">${escapeHtml(value)}</div></div>`).join('')}</div><div style="font-size:9px;color:var(--muted);line-height:1.6;margin-top:9px;">${tr('Создан','Created')}: ${escapeHtml(formatDateTime(snapshot.createdAt))} · ${tr('Протокол','Protocol')} ${escapeHtml(query.protocolId)} ${escapeHtml(protocolVersionLabel(query.protocolVersion))} · ${tr('Каналы','Channels')}: ${escapeHtml((filters.qcChannels || []).map(channelLabel).join(', '))}<br>${Object.entries(snapshot.versions || {}).map(([key,value]) => `${escapeHtml(key)}=${escapeHtml(value == null ? '—' : value)}`).join(' · ')}</div></section>
      <form id="analyticsExportForm" style="padding:16px 18px;display:flex;gap:11px;align-items:flex-end;flex-wrap:wrap;">
        <label style="display:flex;flex-direction:column;gap:5px;min-width:180px;"><span style="font-size:10px;font-weight:700;color:var(--muted);">${tr('Формат','Format')}</span><select id="analyticsExportFormat" style="padding:9px;border:1px solid var(--stroke);border-radius:9px;background:var(--card-bg);color:var(--text);"><option value="csv">CSV</option><option value="json">JSON</option></select></label>
        <label style="display:flex;flex-direction:column;gap:5px;min-width:230px;"><span style="font-size:10px;font-weight:700;color:var(--muted);">${tr('Состав','Contents')}</span><select id="analyticsExportContent" style="padding:9px;border:1px solid var(--stroke);border-radius:9px;background:var(--card-bg);color:var(--text);"><option value="both">${tr('Сводка + длинный формат','Summary + long format')}</option><option value="summary">${tr('Сводка','Summary')}</option><option value="long">${tr('Длинный формат','Long format')}</option></select></label>
        <button id="analyticsExportDownload" type="submit" class="quick-btn" style="padding:10px 16px;background:var(--accent);border-color:var(--accent);color:white;">${tr('Скачать','Download')}</button>
        <button id="analyticsExportBack" type="button" class="quick-btn" style="padding:10px 14px;">${tr('Вернуться к аналитике','Return to analytics')}</button>
        <div id="analyticsExportStatus" role="status" aria-live="polite" style="width:100%;font-size:10px;color:var(--muted);"></div>
      </form>
      <details style="padding:12px 18px;border-top:1px solid var(--stroke);"><summary style="cursor:pointer;font-size:10px;font-weight:700;">${tr('Что входит в файл','What the file contains')}</summary><div style="font-size:9px;color:var(--muted);line-height:1.7;margin-top:7px;">${tr('Data dictionary, versions, query echo, N, numerator/denominator, status/reason для nullable-метрик и provenance. CSV использует отдельные строки counts, dictionary и metric.','Data dictionary, versions, query echo, N, numerator/denominator, nullable metric status/reason, and provenance. CSV uses separate counts, dictionary, and metric rows.')}</div></details>
    </div>`;
    const form = root.querySelector('#analyticsExportForm');
    const status = root.querySelector('#analyticsExportStatus');
    root.querySelector('#analyticsExportBack').addEventListener('click', () => global.navigate && global.navigate(query.mode === 'group' ? '#/analytics/group-comparison' : '#/analytics/session-card'));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const format = root.querySelector('#analyticsExportFormat').value;
      const content = root.querySelector('#analyticsExportContent').value;
      const button = root.querySelector('#analyticsExportDownload');
      button.disabled = true;
      status.style.color = 'var(--muted)';
      status.textContent = tr('Backend формирует файл…','Backend is creating the file…');
      try {
        const result = await api.exportSnapshot(state, format, content);
        if (result.bundle) validateExportBundle(result.bundle, state);
        triggerDownload(result.blob, result.filename);
        status.style.color = 'var(--good)';
        status.textContent = `${tr('Готово','Ready')} · ${result.filename} · snapshot ${snapshot.id}`;
      } catch (error) {
        status.style.color = 'var(--bad)';
        status.textContent = `${tr('Не удалось скачать файл','Could not download the file')}: ${error.message}`;
      } finally {
        button.disabled = false;
      }
    });
    return root;
  }

  function comparisonDesignerHtml(state, disabled) {
    const q = state.query;
    if (q.mode !== 'group' || state.groupLevel !== 'level-2') return '';
    const levels = q.comparisonAxis === 'condition' ? state.filterOptions.conditions
      : state.filterOptions.blocks.filter(block => q.comparisonMetric.startsWith('physiology.') || block.hasTrials !== false);
    const roster = [...new Map(state.sessions.filter(row => row.participant_id).map(row => [String(row.participant_id), row])).values()]
      .map((row, index) => ({ id: String(row.participant_id), label: row.participant_alias
        || `${tr('Участник', 'Participant')} ${index + 1}` }));
    const multi = (id, label, chosen) => `<label style="display:flex;flex-direction:column;gap:6px;min-width:220px;flex:1;"><span>${escapeHtml(label)}</span><select id="${id}" multiple size="5" aria-label="${escapeHtml(label)}" style="padding:8px;border:1px solid var(--stroke);border-radius:10px;background:var(--card-bg);color:var(--text);" ${disabled ? 'disabled' : ''}>${roster.map(row => `<option value="${escapeHtml(row.id)}" ${chosen.includes(row.id) ? 'selected' : ''}>${escapeHtml(row.label)}</option>`).join('')}</select></label>`;
    return `<section id="analyticsComparisonDesigner" style="padding:14px;border:1px solid var(--stroke);border-radius:12px;">
      <h3 style="font-size:14px;margin:0 0 10px;">${tr('Настройка сравнения', 'Comparison setup')}</h3>
      <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:end;">
      ${simpleSelectHtml('analyticsComparisonFilter', tr('Расчёт', 'Calculation'), [{ id: 'custom', label: tr('Своё описательное сравнение', 'Custom descriptive comparison') }, ...state.filterOptions.comparisons], q.comparisonId, disabled, null)}
      ${q.comparisonId === 'custom' ? `${simpleSelectHtml('analyticsComparisonDesign', tr('Дизайн', 'Design'), [{ id: 'paired', label: tr('Одни и те же участники', 'Same participants') }, { id: 'independent', label: tr('Независимые группы', 'Independent groups') }], q.comparisonDesign, disabled, null)}
      ${simpleSelectHtml('analyticsComparisonMetric', tr('Показатель', 'Metric'), [...comparisonMetrics].map(id => ({ id, label: metricLabel(id) })), q.comparisonMetric, disabled, null)}
      ${q.comparisonDesign === 'paired'
        ? `${simpleSelectHtml('analyticsComparisonAxis', tr('Сравнить', 'Compare'), [{ id: 'block', label: tr('Блоки', 'Blocks') }, { id: 'condition', label: tr('Условия', 'Conditions') }], q.comparisonAxis, disabled, null)}${simpleSelectHtml('analyticsReferenceLevel', 'A', levels, q.referenceLevel, disabled, tr('Выберите A', 'Select A'))}${simpleSelectHtml('analyticsComparisonLevel', 'B', levels, q.comparisonLevel, disabled, tr('Выберите B', 'Select B'))}`
        : `${multi('analyticsReferenceParticipants', tr('Группа A · участники', 'Group A · participants'), q.referenceParticipants)}${multi('analyticsComparisonParticipants', tr('Группа B · участники', 'Group B · participants'), q.comparisonParticipants)}`}` : ''}
      </div><p style="font-size:11px;color:var(--muted);line-height:1.6;margin:12px 0 0;">${tr('Разница B − A. У каждого участника равный вес; повторные сессии объединяются. Для времени реакции используются правильные валидные ответы. При достаточных данных показывается поисковый 95% ДИ, без p-value. Для групп удерживайте Ctrl/Cmd, чтобы выбрать несколько участников.', 'Difference B − A. Participants receive equal weight; repeated sessions are pooled. Reaction time uses correct valid responses. An exploratory 95% CI is shown when supported, without a p-value. Hold Ctrl/Cmd to select multiple group members.')}</p>
    </section>`;
  }

  function filtersHtml(state) {
    const disabled = state.status === 'loading';
    const protocol = selectedProtocol(state);
    const versions = protocolVersions(protocol).map(id => ({ id, label: protocolVersionLabel(id) }));
    const blocks = state.filterOptions.blocks;
    const stimuli = state.filterOptions.stimuli.filter(row => !state.query.blockId || String(row.blockId || row.block_id) === state.query.blockId);
    const aois = state.filterOptions.aois.filter(row => !state.query.stimulusId || String(row.stimulusId || row.stimulus_id) === state.query.stimulusId);
    const groups = state.filterOptions.groups;
    const conditions = state.filterOptions.conditions;
    const comparisons = state.filterOptions.comparisons;
    const channels = state.filterOptions.qcChannels.length ? state.filterOptions.qcChannels : ['task', 'gaze'];
    return `<div class="card" style="padding:13px 14px;display:flex;flex-direction:column;gap:12px;">
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;">
        ${selectHtml('analyticsProjectFilter', tr('Текущий проект','Current project'), state.projects, state.query.projectId, 'project', true)}
        ${selectHtml('analyticsProtocolFilter', tr('Протокол','Protocol'), state.protocols, state.query.protocolId, 'protocol', disabled)}
        ${simpleSelectHtml('analyticsVersionFilter', tr('Версия','Version'), versions, state.query.protocolVersion, disabled, null)}
        ${state.query.mode === 'session' ? selectHtml('analyticsSessionFilter', tr('Сессия','Session'), state.sessions, state.query.sessionId, 'session', disabled) : ''}
        ${state.query.mode === 'session' ? `<div style="display:flex;flex-direction:column;gap:5px;min-width:180px;"><span style="font-size:10px;font-weight:750;color:var(--muted);text-transform:uppercase;">${tr('Локальный результат','Local result')}</span><input id="analyticsResultImportFile" type="file" accept="application/json,.json" hidden><button id="analyticsResultImport" type="button" class="quick-btn" ${disabled || state.importStatus === 'loading' ? 'disabled' : ''}>${tr('Добавить JSON','Import JSON')}</button></div>` : ''}
      </div>
      ${state.query.mode === 'session' && state.importMessage ? `<div id="analyticsResultImportStatus" role="status" aria-live="polite" style="font-size:10px;color:${state.importStatus === 'error' ? 'var(--bad)' : state.importStatus === 'success' ? 'var(--good)' : 'var(--muted)'};">${escapeHtml(state.importMessage)}</div>` : ''}
      ${state.query.mode === 'group' ? `<div style="display:flex;gap:6px;flex-wrap:wrap;border-top:1px solid var(--stroke);padding-top:10px;"><button type="button" class="quick-btn analytics-level" data-level="level-1" style="${state.groupLevel==='level-1'?'background:rgba(92,102,189,.12);color:var(--accent);border-color:rgba(92,102,189,.3);':''}">${tr('Распределения','Distributions')}</button><button type="button" class="quick-btn analytics-level" data-level="level-2" style="${state.groupLevel==='level-2'?'background:rgba(92,102,189,.12);color:var(--accent);border-color:rgba(92,102,189,.3);':''}">${tr('Сравнить группы и блоки','Compare groups and blocks')}</button></div>` : ''}
      ${state.query.protocolVersion === 'legacy' ? `<p role="status" style="font-size:12px;color:var(--warn);">${tr('У этих сессий нет подтверждённой версии публикации. Показатели доступны, но восстановить исходные AOI и медиа достоверно нельзя; последняя версия не подставляется.', 'These sessions have no verified publication version. Metrics remain available, but original AOIs and media cannot be reliably reconstructed; the latest version is not substituted.')}</p>` : ''}
      ${comparisonDesignerHtml(state, disabled)}
      <details id="analyticsRefinement" ${(state.refinementOpen ?? Boolean(state.query.groupId || state.query.conditionId || state.query.comparisonId || state.query.blockId || state.query.stimulusId || state.query.aoiId || state.query.dateFrom || state.query.dateTo || state.query.includeIncompleteSessions || state.query.qcMode !== defaultDraft.qcMode || state.query.qcChannels.join(',') !== defaultDraft.qcChannels.join(','))) ? 'open' : ''} style="border-top:1px solid var(--stroke);padding-top:10px;">
        <summary style="cursor:pointer;font-size:11px;font-weight:700;color:var(--text);">${tr('Уточнить выборку','Refine selection')}</summary>
        <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin-top:11px;">

          ${state.query.mode === 'group' && state.groupLevel === 'level-1' ? simpleSelectHtml('analyticsGroupFilter', tr('Группа','Group'), groups, state.query.groupId, disabled, tr('Все группы','All groups')) : ''}
          ${state.query.mode === 'group' && state.groupLevel !== 'level-2' ? simpleSelectHtml('analyticsConditionFilter', tr('Условие','Condition'), conditions, state.query.conditionId, disabled, tr('Все условия','All conditions')) : ''}
          ${state.query.mode === 'group' && state.groupLevel !== 'level-2' ? simpleSelectHtml('analyticsBlockFilter', tr('Блок / задача','Block / task'), blocks, state.query.blockId, disabled, tr('Все блоки','All blocks')) : ''}
          ${state.query.mode === 'group' && state.groupLevel !== 'level-2' ? simpleSelectHtml('analyticsStimulusFilter', tr('Стимул','Stimulus'), stimuli, state.query.stimulusId, disabled || !state.query.blockId, tr('Все стимулы','All stimuli')) : ''}
          ${state.query.mode === 'group' && state.groupLevel !== 'level-2' ? simpleSelectHtml('analyticsAoiFilter', 'AOI', aois, state.query.aoiId, disabled || !state.query.stimulusId, tr('Все AOI','All AOIs')) : ''}
          ${state.query.mode === 'session'
            ? `<p class="ab-static-filter"><strong>${tr('Проверка качества', 'Quality filter')}</strong><span>${tr('Выбранная сессия включена независимо от качества записи.', 'The selected session is included regardless of recording quality.')}</span></p>`
            : `<label style="display:flex;flex-direction:column;gap:5px;min-width:190px;flex:1;"><span style="font-size:10px;font-weight:750;color:var(--muted);text-transform:uppercase;">QC</span><select id="analyticsQcMode" style="padding:9px 10px;border:1px solid var(--stroke);border-radius:10px;background:var(--card-bg);color:var(--text);font-size:12px;"><option value="valid_only" ${state.query.qcMode === 'valid_only' ? 'selected' : ''}>${tr('Только валидные','Valid only')}</option><option value="valid_and_borderline" ${state.query.qcMode === 'valid_and_borderline' ? 'selected' : ''}>${tr('Валидные + пограничные','Valid + borderline')}</option><option value="all" ${state.query.qcMode === 'all' ? 'selected' : ''}>${tr('Все, включая невалидные','All, including invalid')}</option></select></label>`}
        </div>
        <div style="display:flex;gap:16px;align-items:end;flex-wrap:wrap;margin-top:11px;">
          <fieldset style="border:0;padding:0;margin:0;min-width:220px;"><legend style="font-size:10px;font-weight:750;color:var(--muted);text-transform:uppercase;margin-bottom:6px;">${tr('QC-каналы','QC channels')}</legend><div style="display:flex;gap:10px;flex-wrap:wrap;">${channels.map(channel => `<label style="font-size:11px;color:var(--text);display:flex;gap:5px;align-items:center;"><input class="analytics-qc-channel" type="checkbox" value="${escapeHtml(channel)}" ${state.query.qcChannels.includes(channel) ? 'checked' : ''}>${escapeHtml(channelLabel(channel))}</label>`).join('')}</div></fieldset>
          ${state.query.mode === 'group' ? `<label style="font-size:10px;color:var(--muted);">${tr('С','From')}<input id="analyticsDateFrom" type="date" value="${escapeHtml(state.query.dateFrom)}" style="display:block;margin-top:5px;padding:8px;border:1px solid var(--stroke);border-radius:9px;"></label>
          <label style="font-size:10px;color:var(--muted);">${tr('По','To')}<input id="analyticsDateTo" type="date" value="${escapeHtml(state.query.dateTo)}" style="display:block;margin-top:5px;padding:8px;border:1px solid var(--stroke);border-radius:9px;"></label>` : `<div style="font-size:10px;color:var(--muted);">${tr('Показана выбранная сессия; даты и фильтр участника не исключают её из отчёта.', 'The selected session is shown; dates and participant filters do not exclude it from the report.')}</div>`}
          <label style="font-size:11px;color:var(--text);display:flex;gap:6px;align-items:center;padding-bottom:8px;"><input id="analyticsIncludeIncomplete" type="checkbox" ${state.query.includeIncompleteSessions ? 'checked' : ''}>${tr('Включить незавершённые','Include incomplete')}</label>
        </div>
      </details>
      ${state.filterOptionsError ? `<div style="font-size:9px;color:var(--warn);">${tr('Backend пока не отдал варианты block/stimulus/AOI. Основные фильтры доступны.','Backend has not returned block/stimulus/AOI options yet. Core filters remain available.')}</div>` : ''}
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">${comparisonIssue(state) ? `<div style="font-size:10px;color:var(--warn);">${escapeHtml(comparisonIssue(state))}</div>` : snapshotStateHtml(state)}<div style="display:flex;gap:7px;flex-wrap:wrap;">${state.snapshot && !state.dirty ? `<button id="analyticsOpenExport" type="button" class="quick-btn">${tr('Экспорт выборки','Export selection')}</button>` : ''}<button id="analyticsResetFilters" type="button" class="quick-btn">${tr('Сбросить','Reset')}</button><button id="analyticsApplyFilters" type="button" class="quick-btn" ${state.snapshotStatus === 'creating' || (state.query.mode === 'session' && !state.query.sessionId) || comparisonIssue(state) ? 'disabled' : ''} style="background:var(--accent);border-color:var(--accent);color:white;">${tr('Применить','Apply')}</button></div></div>
    </div>${appliedChipsHtml(state)}`;
  }

  function previewBannerHtml(state) {
    if (!global.EmocogAnalyticsPreviewFixture) return '';
    const description = state && state.query.mode === 'group'
      ? tr('Показана условная группа из 12 участников в формате будущего API. Эти значения не являются результатами реального исследования.','A fictional group of 12 participants is shown in the future API shape. These values are not results from a real study.')
      : tr('Показана одна условная завершённая сессия в формате будущего API. Эти значения не являются результатами реального участника.','One fictional completed session is shown in the future API shape. These values are not results from a real participant.');
    return `<div style="padding:10px 13px;border:1px solid rgba(245,158,11,.28);border-radius:12px;background:rgba(245,158,11,.08);color:#9a6700;font-size:10px;line-height:1.5;"><strong>${tr('Предпросмотр интерфейса.','Interface preview.')}</strong> ${description}</div>`;
  }

  function localPreviewUrl() {
    try {
      const url = new URL(global.location.href);
      url.searchParams.set('analyticsPreview', '1');
      url.hash = '#/analytics/session-card';
      return url.href;
    } catch (_) {
      return '?analyticsPreview=1#/analytics/session-card';
    }
  }

  function canOfferLocalPreview() {
    const protocol = global.location && global.location.protocol;
    const hostname = global.location && global.location.hostname;
    return protocol === 'file:' || hostname === 'localhost' || hostname === '127.0.0.1';
  }

  function stateCard(kind, title, description, actionLabel) {
    const icons = { loading: '◌', unauthorized: '◇', empty: '○', error: '!' };
    return `<div class="card" data-analytics-state="${kind}" style="min-height:310px;display:flex;align-items:center;justify-content:center;text-align:center;padding:28px;">
      <div style="max-width:500px;">
        <div style="width:46px;height:46px;margin:0 auto 14px;border-radius:15px;background:rgba(92,102,189,.09);color:var(--accent);display:flex;align-items:center;justify-content:center;font-size:23px;">${icons[kind] || '○'}</div>
        <h2 style="font-size:17px;color:var(--text);margin:0;">${title}</h2>
        <p style="font-size:12px;line-height:1.6;color:var(--muted);margin:9px 0 0;">${description}</p>
        ${actionLabel ? `<button type="button" id="analyticsStateAction" class="quick-btn" style="width:max-content;margin:16px auto 0;justify-content:center;background:rgba(92,102,189,.12);border-color:rgba(92,102,189,.3);color:var(--accent);font-weight:700;">${actionLabel}</button>` : ''}
      </div>
    </div>`;
  }

  function selectedSession(state) {
    return state.sessions.find(row => String(row.id) === String(state.query.sessionId)) || state.sessions[0] || null;
  }

  function metricLabel(metricId) {
    const plainGaze = {
      'qc.sample_count_total': ['Всего измерений взгляда','Total gaze measurements'],
      'qc.sample_count_valid': ['Пригодные измерения взгляда','Usable gaze measurements'],
      'qc.valid_gaze_pct': ['Доля пригодных измерений взгляда','Share of usable gaze measurements'],
      'qc.low_confidence_pct': ['Доля ненадёжных измерений взгляда','Share of low-confidence gaze measurements'],
    }[metricId];
    if (plainGaze) return tr(...plainGaze);
    const definitions = [...(global.EmocogAnalyticsPlan?.metrics || []), ...(global.EmocogPassiveMetrics?.definitions || [])];
    const definition = definitions.find(item => item.id === metricId);
    return definition && definition.label
      ? (definition.label[isEnglish() ? 'en' : 'ru'] || definition.label.ru || metricId)
      : metricId;
  }

  function metricValue(metric) {
    if (!metric || metric.status !== 'computed' || metric.value === null || metric.value === undefined) {
      return tr('Нет данных', 'No data');
    }
    if (metric.unit === 'pct') return `${Number(metric.value).toLocaleString(isEnglish() ? 'en-US' : 'ru-RU')}%`;
    if (metric.unit === 'ms') return `${Number(metric.value).toLocaleString(isEnglish() ? 'en-US' : 'ru-RU')} ${tr('мс','ms')}`;
    if (metric.unit === 'boolean') return metric.value ? tr('Да','Yes') : tr('Нет','No');
    return String(metric.value);
  }

  function qcTone(status) {
    if (status === 'valid') return { color: 'var(--good)', bg: 'rgba(16,185,129,.09)' };
    if (status === 'borderline') return { color: 'var(--warn)', bg: 'rgba(245,158,11,.10)' };
    if (status === 'invalid') return { color: 'var(--bad)', bg: 'rgba(239,68,68,.09)' };
    return { color: 'var(--muted)', bg: 'rgba(100,116,139,.08)' };
  }

  function previewSummaryHtml(summary) {
    if (!summary) return '';
    const metrics = Array.isArray(summary.metrics) ? summary.metrics : [];
    const channels = Array.isArray(summary.qcChannels) ? summary.qcChannels : [];
    const blocks = Array.isArray(summary.blocks) ? summary.blocks : [];
    return `
      <section style="padding:0 18px 18px;">
        <div style="font-size:12px;font-weight:750;color:var(--text);margin:2px 0 9px;">${tr('Качество каналов','Channel quality')}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          ${channels.map(channel => {
            const tone = qcTone(channel.status);
            const valid = Number.isFinite(Number(channel.validFraction)) ? ` · ${Math.round(Number(channel.validFraction) * 100)}%` : '';
            return `<div style="padding:8px 10px;border-radius:10px;background:${tone.bg};color:${tone.color};font-size:10px;font-weight:700;">${escapeHtml(channelLabel(channel.channel))} · ${escapeHtml(statusLabel(channel.status))}${valid}</div>`;
          }).join('')}
        </div>
      </section>
      <section style="padding:16px 18px;border-top:1px solid var(--stroke);">
        <div style="display:flex;justify-content:space-between;gap:12px;align-items:end;margin-bottom:10px;"><div><div style="font-size:13px;font-weight:750;color:var(--text);">${tr('Основные показатели сессии','Session highlights')}</div><div style="font-size:10px;color:var(--muted);margin-top:3px;">${tr('Каждая карточка показывает N, QC и версию алгоритма','Every card shows N, QC, and algorithm version')}</div></div></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:9px;">
          ${metrics.map(metric => {
            const tone = qcTone(metric.qc && metric.qc.status);
            const denominator = metric.numerator != null && metric.denominator != null
              ? `${metric.numerator}/${metric.denominator}`
              : (metric.denominator != null ? `N=${metric.denominator}` : `N=${metric.nObservations == null ? '—' : metric.nObservations}`);
            return `<article style="padding:12px 13px;border:1px solid var(--stroke);border-radius:12px;background:rgba(255,255,255,.32);">
              <div style="font-size:10px;color:var(--muted);min-height:28px;line-height:1.35;">${escapeHtml(metricLabel(metric.metricId))}</div>
              <div style="font-size:21px;font-weight:780;color:var(--text);margin-top:5px;">${escapeHtml(metricValue(metric))}</div>
              <div style="display:flex;justify-content:space-between;gap:7px;align-items:center;margin-top:9px;font-size:9px;color:var(--muted);"><span>${escapeHtml(denominator)}</span><span style="padding:3px 6px;border-radius:999px;background:${tone.bg};color:${tone.color};font-weight:700;">${escapeHtml(statusLabel(metric.qc && metric.qc.status))}</span></div>

            </article>`;
          }).join('')}
        </div>
      </section>
      <section style="padding:16px 18px;border-top:1px solid var(--stroke);">
        <div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:10px;">${tr('Блоки эксперимента','Experiment blocks')}</div>
        <div style="overflow:auto;border:1px solid var(--stroke);border-radius:11px;">
          <table style="width:100%;border-collapse:collapse;font-size:10px;">
            <thead><tr style="background:rgba(92,102,189,.05);color:var(--muted);"><th style="padding:9px;text-align:left;">${tr('Блок','Block')}</th><th>${tr('Валидные пробы','Valid trials')}</th><th>${tr('Точность','Accuracy')}</th><th>${tr('Медиана RT','Median RT')}</th><th>QC</th></tr></thead>
            <tbody>${blocks.map(block => `<tr style="border-top:1px solid var(--stroke);"><td style="padding:10px;font-weight:650;color:var(--text);">${escapeHtml(localizedName(block, block.id))}</td><td style="text-align:center;">${block.validTrials}/${block.trials}</td><td style="text-align:center;">${block.accuracy}%</td><td style="text-align:center;">${block.rtMedianMs} ${tr('мс','ms')}</td><td style="text-align:center;">${escapeHtml(statusLabel(block.qc))}</td></tr>`).join('')}</tbody>
          </table>
        </div>
      </section>
      <div style="padding:11px 18px;border-top:1px solid var(--stroke);font-size:9px;color:var(--muted);">${tr('снимок выборки','snapshot')} ${escapeHtml(summary.snapshotId || '—')} · ${tr('контракт','contract')} ${escapeHtml(summary.contractVersion || '—')} · ${tr('сервер аналитики','analytics backend')} ${escapeHtml(summary.algorithmVersion || '—')}</div>`;
  }

  function formatMetricNumber(value, digits) {
    return Number(value).toLocaleString(isEnglish() ? 'en-US' : 'ru-RU', { maximumFractionDigits: digits == null ? 1 : digits });
  }

  function metricPresentation(metric) {
    if (!metric || metric.status !== 'computed' || metric.value === null || metric.value === undefined) {
      return { value: statusLabel(metric && metric.status || 'no_data'), detail: metric && metric.reason ? reasonLabel(metric.reason) : '' };
    }
    if (metric.unit === 'pct') {
      if (metric.numerator == null || metric.denominator == null) return { value: statusLabel('no_data'), detail: tr('API не передал числитель и знаменатель','API did not provide numerator and denominator') };
      return { value: `${formatMetricNumber(metric.numerator)}/${formatMetricNumber(metric.denominator)} (${formatMetricNumber(metric.value)}%)`, detail: '' };
    }
    if (metric.unit === 'ms') {
      const distribution = metric.distribution;
      const iqr = distribution && distribution.q1 != null && distribution.q3 != null
        ? ` [${formatMetricNumber(distribution.q1)}–${formatMetricNumber(distribution.q3)}]`
        : '';
      return { value: `${formatMetricNumber(metric.value)} ${tr('мс','ms')}${iqr}`, detail: distribution && distribution.mean != null && distribution.sd != null ? `${tr('Среднее','Mean')} ${formatMetricNumber(distribution.mean)} ± ${formatMetricNumber(distribution.sd)} ${tr('мс','ms')}` : '' };
    }
    if (metric.unit === 'boolean') return { value: metric.value ? tr('Да','Yes') : tr('Нет','No'), detail: '' };
    return { value: formatMetricNumber(metric.value), detail: '' };
  }

  function scopeLabel(metric) {
    const scope = metric && metric.scope || {};
    return [scope.blockId && `${tr('блок','block')}: ${scope.blockId}`, scope.trialId && `${tr('проба','trial')}: ${scope.trialId}`].filter(Boolean).join(' · ') || tr('вся сессия','whole session');
  }

  function metricCardHtml(metric) {
    const shown = metricPresentation(metric);
    const tone = qcTone(metric.qc && metric.qc.status);
    const n = metric.nObservations == null ? '—' : metric.nObservations;
    return `<article style="padding:12px 13px;border:1px solid var(--stroke);border-radius:12px;background:rgba(255,255,255,.32);min-width:0;">
      <div style="font-size:10px;color:var(--muted);min-height:27px;line-height:1.35;">${escapeHtml(metricLabel(metric.metricId))}</div>
      <div style="font-size:18px;font-weight:760;color:var(--text);margin-top:5px;overflow-wrap:anywhere;">${escapeHtml(shown.value)}</div>
      ${shown.detail ? `<div style="font-size:9px;color:var(--muted);margin-top:4px;">${escapeHtml(shown.detail)}</div>` : ''}
      <div style="display:flex;justify-content:space-between;gap:7px;align-items:center;margin-top:9px;font-size:9px;color:var(--muted);"><span>N=${escapeHtml(n)} · ${escapeHtml(scopeLabel(metric))}</span><span style="padding:3px 6px;border-radius:999px;background:${tone.bg};color:${tone.color};font-weight:700;">QC: ${escapeHtml(statusLabel(metric.qc && metric.qc.status))}</span></div>

    </article>`;
  }

  function metricFromAoiRow(row, metricId) {
    return (row.metrics || []).find(metric => metric.metricId === metricId) || null;
  }

  function aoiMetricText(row, metricId, targetReached) {
    const metric = metricFromAoiRow(row, metricId);
    if (!metric) return statusLabel('not_configured');
    if (targetReached && metric.presentationCoverage) {
      const reachRate = metricFromAoiRow(row, 'aoi.target_reached_pct');
      const value = reachRate ? metricPresentation(reachRate).value : metricPresentation(metric).value;
      return [value, presentationCoverageLabel(metric)].filter(Boolean).join(' · ');
    }
    if (targetReached && metric.status === 'computed') {
      const fraction = metric.numerator != null && metric.denominator != null ? `${metric.numerator}/${metric.denominator} · ` : '';
      return fraction + (metric.value ? tr('Да','Yes') : tr('Нет','No'));
    }
    return metricPresentation(metric).value;
  }

  function presentationCoverageLabel(metric) {
    const coverage = metric?.presentationCoverage;
    if (!Number.isInteger(coverage?.observed) || !Number.isInteger(coverage?.total)) return '';
    return `${tr('покрытие показов','presentation coverage')}: ${coverage.observed}/${coverage.total}`;
  }

  function aoiFixationText(row) {
    const count = aoiMetricText(row, 'aoi.fixation_count');
    const rate = aoiMetricText(row, 'aoi.fixation_rate_per_min');
    return `${count} · ${rate}/${tr('мин','min')}`;
  }

  function aoiOverlayHtml(rows, fixationPoints, layers) {
    const validPoint = point => Number.isFinite(point?.x) && Number.isFinite(point?.y)
      && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1;
    // Invalid geometry is omitted, never partially repaired into a different AOI.
    rows = rows.filter(row => Array.isArray(row.aoi?.points) && row.aoi.points.length && row.aoi.points.every(validPoint));
    fixationPoints = fixationPoints.filter(validPoint);
    const shapes = rows.map(row => {
      const aoi = row.aoi || {};
      const points = Array.isArray(aoi.points) ? aoi.points : [];
      if (aoi.shape === 'rectangle' && points.length >= 2) {
        const x = Math.min(points[0].x, points[1].x) * 1000;
        const y = Math.min(points[0].y, points[1].y) * 1000;
        const width = Math.abs(points[1].x - points[0].x) * 1000;
        const height = Math.abs(points[1].y - points[0].y) * 1000;
        return `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="7" fill="rgba(92,102,189,.10)" stroke="#5c66bd" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      }
      if (aoi.shape === 'ellipse' && points.length >= 2) {
        const minX = Math.min(points[0].x, points[1].x) * 1000;
        const minY = Math.min(points[0].y, points[1].y) * 1000;
        const maxX = Math.max(points[0].x, points[1].x) * 1000;
        const maxY = Math.max(points[0].y, points[1].y) * 1000;
        return `<ellipse cx="${(minX + maxX) / 2}" cy="${(minY + maxY) / 2}" rx="${(maxX - minX) / 2}" ry="${(maxY - minY) / 2}" fill="rgba(16,185,129,.10)" stroke="#059669" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      }
      if (aoi.shape === 'polygon' && points.length >= 3) return `<polygon points="${points.map(point => `${point.x * 1000},${point.y * 1000}`).join(' ')}" fill="rgba(245,158,11,.10)" stroke="#d97706" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
      return '';
    }).join('');
    const labels = rows.map(row => {
      const points = row.aoi && row.aoi.points || [];
      if (!points.length) return '';
      const x = points.reduce((sum, point) => sum + point.x, 0) / points.length;
      const y = points.reduce((sum, point) => sum + point.y, 0) / points.length;
      return `<span style="position:absolute;left:${x * 100}%;top:${y * 100}%;transform:translate(-50%,-50%);max-width:145px;padding:3px 7px;border:1px solid rgba(255,255,255,.9);border-radius:999px;background:rgba(255,255,255,.88);box-shadow:0 2px 7px rgba(15,23,42,.12);color:#334155;font-size:10px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(row.aoi.order)} · ${escapeHtml(row.aoi.name)}</span>`;
    }).join('');
    const fixations = fixationPoints.map((point, index) => `<g><circle cx="${point.x * 1000}" cy="${point.y * 1000}" r="${Math.max(7, Math.min(16, Number(point.durationMs || 0) / 22))}" fill="rgba(15,23,42,.68)" stroke="white" stroke-width="1.5" vector-effect="non-scaling-stroke"/><text x="${point.x * 1000}" y="${point.y * 1000 + 4}" text-anchor="middle" font-size="11" fill="white">${index + 1}</text></g>`).join('');
    return `<svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;display:${layers.aoi || layers.fixations ? 'block' : 'none'};">${layers.aoi ? shapes : ''}${layers.fixations ? fixations : ''}</svg>${layers.aoi ? `<div style="position:absolute;inset:0;pointer-events:none;">${labels}</div>` : ''}`;
  }

  function visualAnalyticsHtml(state) {
    if (state.visualStatus === 'context_required') return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);">${tr('AOI и тепловая карта','AOI and heatmap')}</div><div style="margin-top:9px;padding:12px;border:1px dashed var(--stroke);border-radius:11px;color:var(--muted);font-size:10px;line-height:1.5;">${tr('Выберите конкретные блок и стимул в разделе «Уточнить выборку», затем примените фильтры. Это предотвращает объединение training/main и повторных показов.','Select a specific block and stimulus under “Refine selection”, then apply the filters. This prevents training/main and repeated presentations from being combined.')}</div></section>`;
    if (state.visualStatus === 'loading' || state.visualStatus === 'idle') return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);font-size:10px;color:var(--muted);">${tr('Загружаем AOI и heatmap для выбранного показа…','Loading AOI and heatmap for the selected presentation…')}</section>`;
    if (state.visualStatus === 'error') return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:12px;font-weight:700;color:var(--bad);">${tr('Не удалось загрузить AOI/heatmap','Could not load AOI/heatmap')}</div><div style="font-size:9px;color:var(--muted);margin-top:5px;">${escapeHtml(state.visualError && state.visualError.message || '')}</div><button id="analyticsVisualRetry" class="quick-btn" type="button" style="margin-top:9px;">${tr('Повторить','Retry')}</button></section>`;
    const aoiResponse = state.aoiResponse;
    const heatmapResponse = state.heatmapResponse;
    const aoiData = aoiResponse && aoiResponse.data;
    const heatmap = heatmapResponse && heatmapResponse.data;
    if (!aoiData || !heatmap) return '';
    const rows = Array.isArray(aoiData.aoiRows) ? aoiData.aoiRows : [];
    const points = Array.isArray(heatmap.fixationPoints) ? heatmap.fixationPoints : [];
    const stimulus = aoiData.stimulus;
    const heatmapHasData = heatmap.nFixations > 0 && heatmap.grid && heatmap.grid.maxValue > 0;
    const ratio = stimulusAspectRatio(stimulus);
    return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);">
      <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;margin-bottom:10px;"><div><div style="font-size:13px;font-weight:750;color:var(--text);">${tr('AOI и тепловая карта','AOI and heatmap')}</div><div style="font-size:9px;color:var(--muted);margin-top:3px;">${escapeHtml(stimulus.name)} · v${escapeHtml(stimulus.version)} · ${escapeHtml(aoiData.blockId)} · ${escapeHtml(aoiData.presentationId)}</div></div><div style="display:flex;gap:10px;flex-wrap:wrap;font-size:10px;color:var(--text);"><label><input class="analytics-layer-toggle" data-layer="heatmap" type="checkbox" ${state.layers.heatmap ? 'checked' : ''} ${heatmapHasData ? '' : 'disabled'}> Heatmap</label><label><input class="analytics-layer-toggle" data-layer="aoi" type="checkbox" ${state.layers.aoi ? 'checked' : ''}> AOI</label><label><input class="analytics-layer-toggle" data-layer="fixations" type="checkbox" ${state.layers.fixations ? 'checked' : ''} ${points.length ? '' : 'disabled'}> ${tr('Фиксации','Fixations')}</label></div></div>
      <div style="max-width:920px;margin:0 auto;position:relative;box-sizing:content-box;aspect-ratio:${ratio};overflow:hidden;border:1px solid var(--stroke);border-radius:12px;background:#eef2f7;">
        ${(stimulus.contentUrl || stimulus.contentError) ? stimulusMediaHtml(stimulus) : `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:11px;">${tr('Медиафайл стимула недоступен','Stimulus media is unavailable')}</div>`}
        ${state.layers.heatmap && heatmapHasData ? `<canvas class="analytics-heatmap-canvas" role="img" aria-label="${escapeHtml(tr('Heatmap фиксаций одной сессии; числовые значения доступны в AOI-таблице ниже','Session fixation heatmap; numeric values are available in the AOI table below'))}" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:.66;"></canvas>` : ''}
        ${state.layers.heatmap && !heatmapHasData ? `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.78);color:var(--muted);font-size:11px;">${tr('Нет валидных фиксаций для heatmap','No valid fixations for the heatmap')}</div>` : ''}
        ${aoiOverlayHtml(rows, points, state.layers)}
      </div>
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;margin-top:9px;font-size:9px;color:var(--muted);"><span>${escapeHtml(heatmap.coordinateSpace)} · ${escapeHtml(heatmap.normalizationMode)} · ${escapeHtml(heatmap.smoothing.method)} bandwidth=${escapeHtml(heatmap.smoothing.bandwidthNorm)}</span><span>N ${tr('фиксаций','fixations')}=${escapeHtml(heatmap.nFixations)} · ${tr('валидное время','valid time')}=${escapeHtml(heatmap.validObservationDurationMs)} ${tr('мс','ms')} · ${escapeHtml(heatmap.algorithm.id)} v${escapeHtml(heatmap.algorithm.version)}</span></div>
      ${rows.length ? `<div style="overflow:auto;margin-top:13px;border:1px solid var(--stroke);border-radius:11px;"><table style="width:100%;min-width:1160px;border-collapse:collapse;font-size:9px;"><thead><tr style="background:rgba(92,102,189,.05);color:var(--muted);"><th style="padding:8px;text-align:left;">AOI</th><th>${tr('Достигнута','Reached')}</th><th>TTFF</th><th>${tr('Время','Dwell')}</th><th>${tr('Доля','Share')}</th><th>${tr('Фиксации / мин','Fixations / min')}</th><th>${tr('Медиана фиксации','Fixation median')}</th><th>${tr('Посещения','Visits')}</th><th>${tr('Возвраты','Revisits')}</th><th>${tr('Валидность / QC','Validity / QC')}</th></tr></thead><tbody>${rows.map(row => { const qc = (row.metrics || []).find(metric => metric.qc) && (row.metrics || []).find(metric => metric.qc).qc; return `<tr style="border-top:1px solid var(--stroke);"><td style="padding:9px;font-weight:650;color:var(--text);">${escapeHtml(row.aoi.order)} · ${escapeHtml(row.aoi.name)}${row.aoi.isTarget ? ` <span style="color:var(--accent);">${tr('цель','target')}</span>` : ''}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.target_reached', true))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.ttff_ms'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.dwell_time_ms'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.dwell_time_pct'))}</td><td style="text-align:center;">${escapeHtml(aoiFixationText(row))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.fixation_duration_median_ms'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.visit_count'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.revisit_count'))}</td><td style="text-align:center;">${qc && qc.validFraction != null ? Math.round(qc.validFraction * 100) + '%' : '—'} · ${escapeHtml(statusLabel(qc && qc.status))}</td></tr>`; }).join('')}</tbody></table></div>` : `<div style="margin-top:12px;font-size:10px;color:var(--muted);">${tr('Для выбранного стимула AOI не настроены.','No AOIs are configured for the selected stimulus.')}</div>`}
    </section>`;
  }

  function validTimeDetailsHtml(item) {
    if (item?.validTimePresent !== true) return '';
    const value = item.validTime;
    if (!value || ![value.targetMs, value.acceptedMs, value.actualMs, value.maxDurationMs].every(Number.isSafeInteger)) {
      return `<p data-valid-time="invalid">${escapeHtml(reasonLabel('valid_time_invalid'))}</p>`;
    }
    const seconds = ms => `${formatMetricNumber(ms / 1000, 2)} ${tr('с', 's')}`;
    const text = [
      `${tr('Целевое время', 'Target time')}: ${seconds(value.targetMs)}`,
      `${tr('Принятое время', 'Accepted time')}: ${seconds(value.acceptedMs)}`,
      `${tr('Фактическая длительность', 'Actual duration')}: ${seconds(value.actualMs)}`,
      `${tr('Предельная длительность', 'Duration limit')}: ${seconds(value.maxDurationMs)}`,
      value.extended ? tr('Показ продлён', 'Presentation extended') : tr('Без продления', 'Not extended'),
      value.limitReached ? tr('Недостаточно принятого времени: предел достигнут', 'Accepted-time target unmet: limit reached') : '',
    ].filter(Boolean).join(' · ');
    const exclusions = value.excludedSegments || [];
    const details = exclusions.length ? `<details><summary>${tr('Исключённые участки', 'Excluded intervals')}: ${escapeHtml(exclusions.length)}</summary><ul>${exclusions.slice(0, 12).map(segment => `<li>${escapeHtml(seconds(segment.startMs))} – ${escapeHtml(seconds(segment.endMs))}: ${escapeHtml((segment.reasons || []).map(reasonLabel).join('; '))}</li>`).join('')}</ul>${exclusions.length > 12 ? `<p>${tr('Все участки доступны в выгрузке.', 'All intervals are available in the export.')}</p>` : ''}</details>` : '';
    return `<p data-valid-time="present" style="font-size:11px;overflow-wrap:anywhere;">${escapeHtml(text)}</p>${details}`;
  }

  function validTimeTrialsHtml(data) {
    const attempts = (Array.isArray(data?.trialAttempts) ? data.trialAttempts : []).filter(item => item.validTimePresent === true);
    if (!attempts.length) return '';
    return `<section data-valid-time-trials style="padding:14px 18px;border-bottom:1px solid var(--stroke);"><h3>${tr('Время пассивных проб', 'Passive trial timing')}</h3>
      <p>${tr('Принятое время не равно длительности доступных фиксаций. Полное разбиение интервалов сохранено в выгрузке.', 'Accepted time is not the duration of available fixations. The full interval partition is retained in the export.')}</p>
      ${attempts.map(item => `<article><strong>${escapeHtml(attemptLabel(item))} · ${escapeHtml(attemptStatusLabel(item))}</strong>${validTimeDetailsHtml(item)}</article>`).join('')}</section>`;
  }

  function visualContextHtml(context, state, index, names) {
    const rows = Array.isArray(context?.aoiRows) ? context.aoiRows : [];
    const heatmap = context?.heatmap || {};
    const points = Array.isArray(heatmap.fixationPoints) ? heatmap.fixationPoints : [];
    const stimulus = context?.stimulus || heatmap.stimulus || {};
    const heatmapHasData = heatmap.nFixations > 0 && heatmap.grid && heatmap.grid.maxValue > 0;
    if (!heatmapHasData && !points.length) {
      const explanation = [...new Set((context.qualityIssueCodes || []).map(reasonLabel))].join('; ')
        || (heatmap.reason ? reasonLabel(heatmap.reason) : tr('Нет пригодных фиксаций для карты', 'No usable fixations for a map'));
      return `<article class="ab-heatmap-empty" data-attempt-status="${escapeHtml(context.attemptStatus || 'unknown')}">
        <strong>${escapeHtml(names.stimulus(stimulus.id, stimulus.name))}</strong>
        <p>${escapeHtml([attemptLabel(context), attemptStatusLabel(context), explanation].filter(Boolean).join(' · '))}</p>
        ${validTimeDetailsHtml(context)}
      </article>`;
    }
    const ratio = stimulusAspectRatio(stimulus);
    const contentUrl = stimulusContentUrl(stimulus.contentUrl);
    return `<article style="padding:14px 0;border-top:${index ? '1px solid var(--stroke)' : '0'};">
      ${context.presentationId ? `<p data-attempt-status="${escapeHtml(context.attemptStatus || 'unknown')}" style="font-size:11px;overflow-wrap:anywhere;color:${context.includedInDefault === false ? 'var(--bad)' : 'var(--muted)'};">${escapeHtml(attemptLabel(context))} · ${escapeHtml(attemptStatusLabel(context))}${context.qualityIssueCodes?.length ? ` · ${escapeHtml(context.qualityIssueCodes.map(reasonLabel).join('; '))}` : ''}</p>` : ''}
      ${heatmap.reason ? `<p role="status" style="color:var(--warn);font-size:11px;">${escapeHtml(reasonLabel(heatmap.reason))}</p>` : ''}
      ${validTimeDetailsHtml(context)}
      <header class="ab-heatmap-heading"><div><h3>${escapeHtml(names.stimulus(stimulus.id, stimulus.name))}</h3>
        <p>${escapeHtml(names.block(context.blockId))}</p></div>
        <span>${context.status === 'computed' ? tr('Есть фиксации','Fixations available') : tr('Нет данных взгляда','No gaze data')}</span></header>
      <div style="max-width:920px;margin:0 auto;position:relative;box-sizing:content-box;aspect-ratio:${ratio};overflow:hidden;border:1px solid var(--stroke);border-radius:12px;background:#eef2f7;">
        ${stimulusMediaHtml({ ...stimulus, name: names.stimulus(stimulus.id, stimulus.name), contentUrl }, 'analytics-stimulus-image')}
        ${state.layers.heatmap && heatmapHasData ? `<canvas class="analytics-heatmap-canvas" data-heatmap-kind="session-list" data-visual-index="${index}" role="img" aria-label="${escapeHtml(tr('Тепловая карта фиксаций участника','Participant fixation heatmap'))}" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:.66;"></canvas>` : ''}
        ${state.layers.heatmap && !heatmapHasData ? `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.78);color:var(--muted);font-size:11px;">${tr('Нет валидных фиксаций для тепловой карты','No valid fixations for the heatmap')}</div>` : ''}
        ${aoiOverlayHtml(rows, points, state.layers)}
      </div>
      <div class="ab-heatmap-summary"><span>${tr('Фиксации', 'Fixations')}: <strong>${escapeHtml(heatmap.nFixations ?? '—')}</strong></span><span>${tr('Пригодное время', 'Usable time')}: <strong>${Number.isFinite(heatmap.validObservationDurationMs) ? escapeHtml(formatMetricNumber(heatmap.validObservationDurationMs / 1000, 1) + tr(' с', ' s')) : '—'}</strong></span></div>
      ${reportDisclosure(tr('Параметры показа', 'Presentation details'), `<p class="ab-provenance">${escapeHtml(context.presentationId)} · ${escapeHtml(heatmap.coordinateSpace || context.coordinateSpace)} · ${escapeHtml(heatmap.normalizationMode)}</p>`)}
      ${rows.length ? `<div style="overflow:auto;margin-top:11px;border:1px solid var(--stroke);border-radius:11px;"><table style="width:100%;min-width:1160px;border-collapse:collapse;font-size:9px;"><thead><tr style="background:rgba(92,102,189,.05);color:var(--muted);"><th style="padding:8px;text-align:left;">AOI</th><th>${tr('Достигнута','Reached')}</th><th>TTFF</th><th>${tr('Время','Dwell')}</th><th>${tr('Доля','Share')}</th><th>${tr('Фиксации / мин','Fixations / min')}</th><th>${tr('Медиана фиксации','Fixation median')}</th><th>${tr('Посещения','Visits')}</th><th>${tr('Возвраты','Revisits')}</th><th>${tr('Валидность / QC','Validity / QC')}</th></tr></thead><tbody>${rows.map(row => { const qcMetric = (row.metrics || []).find(metric => metric.qc); const qc = qcMetric && qcMetric.qc; return `<tr style="border-top:1px solid var(--stroke);"><td style="padding:9px;font-weight:650;color:var(--text);">${escapeHtml(row.aoi.order)} · ${escapeHtml(row.aoi.name)}${row.aoi.isTarget ? ` <span style="color:var(--accent);">${tr('цель','target')}</span>` : ''}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.target_reached', true))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.ttff_ms'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.dwell_time_ms'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.dwell_time_pct'))}</td><td style="text-align:center;">${escapeHtml(aoiFixationText(row))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.fixation_duration_median_ms'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.visit_count'))}</td><td style="text-align:center;">${escapeHtml(aoiMetricText(row, 'aoi.revisit_count'))}</td><td style="text-align:center;">${qc && qc.validFraction != null ? Math.round(qc.validFraction * 100) + '%' : '—'} · ${escapeHtml(statusLabel(qc && qc.status))}</td></tr>`; }).join('')}</tbody></table></div>` : ''}
    </article>`;
  }

  function gazeSpatialNoticeHtml(state) {
    const channels = state.summaryResponse?.data?.qcChannels || [];
    const accuracy = channels.find(channel => channel.channel === 'gaze')?.spatialAccuracy;
    const meanPx = typeof accuracy?.meanErrorPx === 'number' && Number.isFinite(accuracy.meanErrorPx)
      ? `${accuracy.meanErrorPx.toFixed(1)} px` : tr('нет данных', 'not recorded');
    const meanPct = typeof accuracy?.meanErrorPct === 'number' && Number.isFinite(accuracy.meanErrorPct)
      ? ` (${accuracy.meanErrorPct.toFixed(1)}%)` : '';
    return `<aside data-gaze-spatial-qc class="ab-spatial-note">
      <strong>${tr('Ошибка проверки взгляда', 'Gaze validation error')}: ${escapeHtml(meanPx + meanPct)}</strong>
      ${accuracy?.validationStatus === 'failed' ? `<p role="status">${escapeHtml(reasonLabel('gaze_spatial_validation_failed'))}</p>` : ''}
      <details><summary>${tr('Что это значит?', 'What does this mean?')}</summary><p>${tr('Видимость взгляда не доказывает точность. Для небольших областей ошибка может быть существенной; сдвиг во время задания не измерялся.', 'Gaze availability does not establish accuracy. The error may matter for small areas; drift during the task was not measured.')}</p></details>
    </aside>`;
  }

  function sessionVisualAnalyticsHtml(state) {
    if (state.visualStatus === 'loading' || state.visualStatus === 'idle') return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);font-size:10px;color:var(--muted);">${tr('Загружаем все тепловые карты участника…','Loading all participant heatmaps…')}</section>`;
    if (state.visualStatus === 'error') return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:12px;font-weight:700;color:var(--bad);">${tr('Не удалось загрузить AOI/тепловые карты','Could not load AOI/heatmaps')}</div><div style="font-size:9px;color:var(--muted);margin-top:5px;">${escapeHtml(state.visualError && state.visualError.message || '')}</div><button id="analyticsVisualRetry" class="quick-btn" type="button" style="margin-top:9px;">${tr('Повторить','Retry')}</button></section>`;
    const data = state.visualResponse && state.visualResponse.data;
    const contexts = Array.isArray(data?.contexts) ? data.contexts : [];
    if (!contexts.length) return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);">${tr('Тепловые карты участника','Participant heatmaps')}</div><div style="font-size:10px;color:var(--muted);margin-top:6px;">${tr('В протоколе нет стимулов с размеченными AOI.','The protocol has no stimuli with AOI annotations.')}</div></section>`;
    const names = reportLabels(state);
    return `<section style="padding:16px 18px;border-bottom:1px solid var(--stroke);"><details open><summary style="cursor:pointer;font-size:13px;font-weight:750;color:var(--text);">${tr('Тепловые карты участника','Participant heatmaps')} (${contexts.length})</summary>${gazeSpatialNoticeHtml(state)}<div style="display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;margin-top:10px;font-size:10px;color:var(--text);"><label><input class="analytics-layer-toggle" data-layer="heatmap" type="checkbox" ${state.layers.heatmap ? 'checked' : ''}>${tr('Тепловая карта', 'Heatmap')}</label><label><input class="analytics-layer-toggle" data-layer="aoi" type="checkbox" ${state.layers.aoi ? 'checked' : ''}>${tr('Области', 'Areas of interest')}</label><label><input class="analytics-layer-toggle" data-layer="fixations" type="checkbox" ${state.layers.fixations ? 'checked' : ''}> ${tr('Фиксации','Fixations')}</label></div>${data.reason ? `<p role="status" style="color:var(--warn);font-size:11px;">${escapeHtml(reasonLabel(data.reason))}</p>` : ''}${contexts.map((context, index) => visualContextHtml(context, state, index, names)).join('')}</details></section>`;
  }

  function resolutionLabel(value) {
    return value && value.width && value.height
      ? `${value.width}×${value.height}`
      : tr('Нет данных','No data');
  }

  function technicalDetailsHtml(session) {
    const cadence = session.analysisCadence;
    const below = Number.isFinite(cadence?.belowThresholdMs) && cadence.observedMs > 0
      ? `${formatMetricNumber(100 * cadence.belowThresholdMs / cadence.observedMs, 1)}% · ${tr('порог','threshold')} ${cadence.threshold}` : null;
    const timerRows = Array.isArray(session.protocolTimers)
      ? session.protocolTimers
        .filter(timer => Number.isFinite(Number(timer.durationMs)))
        .map(timer => [
          `${tr('Таймер','Timer')}: ${timer.name || timer.id}`,
          `${(Number(timer.durationMs) / 1000).toFixed(1)} ${tr('с','s')}`
        ])
      : [];
    const rows = [
      [tr('Устройство','Device'), deviceClassLabel(session.deviceClass)],
      [tr('Экран','Screen'), resolutionLabel(session.resolution)],
      [tr('Камера','Camera'), resolutionLabel(session.cameraResolution)],
      [tr('Камера, кадров/с','Camera, frames/s'), session.cameraFps],
      [tr('Анализ, кадров/с','Analysis, frames/s'), cadence && Number.isFinite(cadence.meanFps) ? formatMetricNumber(cadence.meanFps, 1) : session.analysisFps],
      [tr('Частота без указания источника, кадров/с','Frame rate (source not recorded), frames/s'), !cadence && session.analysisFps == null ? session.actualFps : null],
      [tr('Доля измеренного времени ниже порога частоты','Measured time below the frame-rate threshold'), below],
      [tr('Браузер','Browser'), session.browserFamily],
      [tr('Язык браузера','Browser language'), session.browserLanguage],
      [tr('Плотность пикселей','Pixel ratio'), session.pixelRatio],
      [tr('Класс процессора','Processor class'), session.processorClass],
      ...timerRows
    ].filter(([, value]) => value !== null && value !== undefined && value !== '');
    return `${session.synthetic ? `<p>${tr('Частоты в демонстрационной выборке заданы искусственно, а не измерены на устройстве.', 'Frame rates in the demo selection are simulated, not measured from the device.')}</p>` : ''}<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px;margin-top:10px;">${rows.map(([label, value]) => `<div style="padding:9px 10px;border:1px solid var(--stroke);border-radius:9px;background:rgba(100,116,139,.04);"><div style="font-size:8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;">${escapeHtml(label)}</div><div style="font-size:10px;font-weight:650;color:var(--text);margin-top:4px;">${escapeHtml(value)}</div></div>`).join('')}</div>`;
  }

  function exclusionRowsHtml(exclusions) {
    return exclusions.map(item => `<div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr) minmax(0,.55fr);gap:14px;align-items:start;padding:10px 12px;border-top:1px solid var(--stroke);font-size:10px;overflow-wrap:anywhere;"><span style="font-weight:700;color:var(--text);">${escapeHtml(attemptLabel(item))}<br></span><span style="color:var(--muted);line-height:1.45;">${escapeHtml((item.qualityIssueCodes?.length ? item.qualityIssueCodes : [item.reasonCode]).map(reasonLabel).join('; '))}</span><span style="color:var(--muted);">${escapeHtml(item.channel ? channelLabel(item.channel) : tr('Канал не указан','Channel unknown'))}</span></div>`).join('');
  }

  function attemptLabel(item) {
    const trial = Number.isSafeInteger(item.sourceTrialIndex) ? `${tr('Проба','Trial')} ${item.sourceTrialIndex + 1}` : item.trialId || '';
    const show = Number.isSafeInteger(item.presentationIndex) ? `${tr('Показ','Presentation')} ${item.presentationIndex}` : '';
    const attempt = Number.isSafeInteger(item.attempt) ? `${tr('Попытка','Attempt')} ${item.attempt}${item.attempt > 1 ? tr(' (повтор)',' (repeat)') : ''}` : tr('Номер попытки неизвестен','Attempt number unknown');
    return [show, trial, attempt].filter(Boolean).join(' · ');
  }

  function attemptStatusLabel(item) {
    if (item.attemptStatus === 'excluded') return tr('Исключена из итоговых метрик','Excluded from default metrics');
    if (item.attemptStatus === 'accepted') return tr('Засчитана','Accepted');
    if (item.attemptStatus === 'ambiguous') return reasonLabel('presentation_attempt_ambiguous');
    if (item.attemptStatus === 'incomplete') return reasonLabel('trial_result_missing');
    if (item.attemptStatus === 'interrupted') return tr('Прервана', 'Interrupted');
    return tr('Статус попытки не сохранён (старые данные)','Attempt status was not recorded (legacy data)');
  }

  function passiveAnalyticsHtml(data, group = false, groupBlockSelected = false) {
    const definitions = global.EmocogPassiveMetrics?.definitions || [];
    const metrics = Array.isArray(data?.metrics) ? data.metrics : [];
    const cards = definitions.map(definition => {
      const metric = metrics.find(item => item.metricId === definition.id);
      const profile = group ? /^physiology\.hr_candidates_(all|medium|high)$/.exec(definition.id)?.[1] : null;
      const observed = metric?.status === 'computed' && Number.isFinite(group ? metric.median : metric.value);
      const value = observed ? formatMetricNumber(group ? metric.median : metric.value) : tr('Нет данных','No data');
      const count = group ? metric?.nParticipants : metric?.denominator;
      const coverage = !group && definition.id.startsWith('physiology.') && Number.isFinite(metric?.qc?.validFraction)
        ? formatMetricNumber(metric.qc.validFraction * 100) : null;
      const scope = !definition.defaultSelected
        ? tr('сохранённый ряд сессии','stored session series')
        : metric?.algorithm?.id === 'passive-accepted_blocks' || (groupBlockSelected && definition.id.startsWith('physiology.'))
        ? tr('засчитанные попытки блока','accepted block attempts')
        : definition.id === 'body.velocity_p95' ? tr('сохранённое окно','retained window') : tr('вся измеренная сессия','whole measured session');
      const unit = { pct: '%', bpm: tr('уд/мин','bpm'), 'breaths/min': tr('дых/мин','breaths/min'),
        count: tr('шт.','count'), 'blinks/min': tr('морганий/мин','blinks/min'),
        'torso/s': tr('длины корпуса/с','torso/s'), index: tr('индекс','index') }[definition.unit] || definition.unit;
      return `<article data-passive-metric="${escapeHtml(definition.id)}" ${profile ? `data-hr-group-card="${profile}" ${profile === 'all' ? '' : 'hidden'}` : ''} style="padding:13px;border:1px solid var(--stroke);border-radius:12px;min-width:0;overflow-wrap:anywhere;">
        <h3 style="font-size:12px;margin:0 0 8px;color:var(--text);">${escapeHtml(definition.label[isEnglish() ? 'en' : 'ru'])}</h3>
        ${definition.id === 'physiology.respiration_mean' ? `<p data-respiration-limitation style="font-size:11px;color:var(--muted);">${escapeHtml(definition.description[isEnglish() ? 'en' : 'ru'])}</p>` : ''}
        <div style="font-size:23px;font-weight:750;color:var(--text);">${escapeHtml(value)}${observed ? ` <small style="font-size:11px;">${escapeHtml(unit)}</small>` : ''}</div>
        <p style="font-size:10px;color:var(--muted);">${group ? tr('Участников','Participants') : tr('Наблюдений','Observations')}: ${count == null ? tr('неизвестно','unknown') : escapeHtml(count)} · ${scope}</p>
        ${coverage === null ? '' : `<p style="font-size:10px;color:var(--muted);">${tr('Покрытие свежими оценками','Fresh estimate coverage')}: ${escapeHtml(coverage)}%</p>`}
        ${!group && observed ? `<p style="font-size:10px;color:var(--muted);">${tr('Метод','Method')}: ${escapeHtml(metric.algorithm?.version || tr('неизвестно','unknown'))}</p>` : ''}
        ${!observed ? `<p style="font-size:10px;">${escapeHtml(reasonLabel(metric?.reason || 'signal_data_missing'))}</p>` : ''}
      </article>`;
    }).join('');
    return `<section id="analyticsPassiveSignals" style="padding:16px 18px;border-bottom:1px solid var(--stroke);">
      <h2 style="font-size:16px;color:var(--text);">${tr('Фоновые показатели','Background signals')}</h2>
      ${group ? `<label>${tr('Групповой профиль кандидатов ЧСС','Group HR candidate profile')}
        <select data-hr-group-profile>
          <option value="all">${tr('Все (>20%)','All (>20%)')}</option>
          <option value="medium">${tr('Среднее доверие (≥50%)','Medium confidence (≥50%)')}</option>
          <option value="high">${tr('Высокое доверие (≥80%)','High confidence (≥80%)')}</option>
        </select></label>` : ''}
      <p style="font-size:12px;color:var(--muted);">${tr('Собираются без отдельного теста, пока активен анализ камеры; доступность зависит от согласий, настроек и качества сигнала.','Collected without a separate test while camera analysis is active; availability depends on consent, settings and signal quality.')}</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:10px;">${cards}</div>
      <p style="font-size:11px;color:var(--muted);">${group ? tr('Сначала среднее по сессиям каждого участника, затем медиана с равным весом участников.','First average sessions within each participant, then take the median with equal participant weight.') : tr('ЧСС и дыхание — скользящие оценки, не мгновенный ответ на стимул. Удержанные значения не считаются новыми измерениями.','Heart rate and respiration are rolling estimates, not an instantaneous stimulus response. Held values are not fresh measurements.')} ${tr('Число наблюдений не равно числу независимых участников. Мимика — proxy, не настроение; PERCLOS не доказывает микросон. HRV, стресс и диагнозы здесь не вычисляются.','Observation counts are not counts of independent participants. Facial expression is a proxy, not mood; PERCLOS does not prove microsleep. HRV, stress and diagnoses are not computed here.')}</p>
      <a href="#/analytics/connectedness">${tr('Открыть связанность с RT и деталями проб','Open RT connectedness and trial details')}</a>
    </section>`;
  }

  const HR_CONFIDENCE_PAGE_SIZE = 50;

  function heartRateConfidenceRows(rows) {
    return rows.map(({ tMs, bpm, confidence }) => `<tr>
      <td>${escapeHtml(formatMetricNumber(tMs / 1000, 3))}</td>
      <td>${escapeHtml(formatMetricNumber(bpm, 2))}</td>
      <td>${escapeHtml(formatMetricNumber(100 * confidence, 2))}%</td>
    </tr>`).join('');
  }

  function rateSeriesStatistics(profile, unit) {
    const number = value => Number.isFinite(value) ? formatMetricNumber(value, 2) : '—';
    const percent = profile.coveragePct === null ? '—' :
      profile.coveragePct > 0 && profile.coveragePct < .1 ? '<0.1%' : formatMetricNumber(profile.coveragePct, 1) + '%';
    return [
      [tr('Оценки', 'Estimates'), String(profile.count)],
      [tr('Покрытие', 'Coverage'), percent],
      [tr('Среднее по оценкам', 'Sample mean'), number(profile.mean)],
      [tr('Среднее по наблюдённому времени', 'Observed-time mean'), number(profile.timeWeightedMean)],
      [tr('Медиана', 'Median'), number(profile.median)],
      [tr('Квартили', 'Quartiles'), number(profile.q1) + ' / ' + number(profile.q3)],
      [tr('Мин / макс', 'Min / max'), number(profile.min) + ' / ' + number(profile.max)]
    ].map(([label, value], i) => `<span style="display:inline-block;margin:0 12px 4px 0;">${escapeHtml(label)}:
      <strong>${escapeHtml(value + (i >= 2 && profile.count ? ' ' + unit : ''))}</strong></span>`).join('');
  }

  function heartRateConfidenceHtml(intervals) {
    const result = global.EmocogPassiveMetrics?.heartRateConfidenceProfiles(intervals);
    if (!result?.profiles[0]?.count) return '';
    const names = [tr('Все (>20%)','All (>20%)'), tr('Среднее доверие (≥50%)','Medium confidence (≥50%)'),
      tr('Высокое доверие (≥80%)','High confidence (≥80%)')];
    const describe = ({ coveragePct }) => coveragePct === null ? '—' :
      (global.ResearcherPhysiologyExplorer?.percentText || ((value, fmt) => fmt(value, 1) + '%'))(coveragePct, formatMetricNumber);
    const [all] = result.profiles;
    return `<details data-hr-confidence style="margin-top:9px;">
      <summary style="cursor:pointer;font-weight:700;">${tr('Профили доверия ЧСС','Heart-rate confidence profiles')}</summary>
      <p>${tr('Это оценки до фильтра публикации, а не принятые замеры. Балл доверия не гарантирует точность. Покрытие считается от длительности сессии, только между соседними оценками, прошедшими тот же порог.','These are pre-publication estimates, not accepted measurements. The confidence score does not guarantee accuracy. Coverage is relative to the session duration and counts only adjacent estimates that meet the same threshold.')}</p>
      ${result.truncated ? `<p role="status">${tr('Ряд неполный: показанное покрытие может быть ниже фактического.','The series is incomplete; displayed coverage can be lower than actual coverage.')}</p>` : ''}
      ${result.methodVersion ? `<p>${tr('Метод','Method')}: ${escapeHtml(result.methodVersion)}</p>` : ''}
      <label>${tr('Профиль','Profile')}
        <select data-hr-profile>
          ${result.profiles.map((profile, i) => `<option value="${profile.id}">${escapeHtml(names[i] + ' · ' + describe(profile))}</option>`).join('')}
        </select>
      </label>
      <p data-rate-statistics aria-live="polite">${rateSeriesStatistics(all, tr('уд/мин','bpm'))}</p>
      <p aria-live="polite" data-hr-page-status></p>
      <div style="overflow:auto;max-height:420px;">
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead><tr><th scope="col">${tr('От начала, с','From start, s')}</th><th scope="col">${tr('ЧСС, уд/мин','Heart rate, bpm')}</th>
            <th scope="col">${tr('Балл доверия','Confidence score')}</th></tr></thead>
          <tbody data-hr-rows>${heartRateConfidenceRows(all.rows.slice(0, HR_CONFIDENCE_PAGE_SIZE))}</tbody>
        </table>
      </div>
      <button type="button" class="btn" data-hr-prev disabled>${tr('Назад','Previous')}</button>
      <button type="button" class="btn" data-hr-next ${all.rows.length > HR_CONFIDENCE_PAGE_SIZE ? '' : 'disabled'}>${tr('Далее','Next')}</button>
    </details>`;
  }

  function bindHeartRateConfidence(host, intervals, preferredProfile, changeProfile) {
    if (!host) return;
    const result = global.EmocogPassiveMetrics?.heartRateConfidenceProfiles(intervals);
    if (!result) return;
    const select = host.querySelector('[data-hr-profile]');
    select.value = preferredProfile;
    const status = host.querySelector('[data-hr-page-status]');
    const body = host.querySelector('[data-hr-rows]');
    const previous = host.querySelector('[data-hr-prev]');
    const next = host.querySelector('[data-hr-next]');
    let start = 0;
    const render = () => {
      const profile = result.profiles.find(profile => profile.id === select.value) ?? result.profiles[0];
      const { rows } = profile;
      host.querySelector('[data-rate-statistics]').innerHTML = rateSeriesStatistics(profile, tr('уд/мин','bpm'));
      const stop = Math.min(start + HR_CONFIDENCE_PAGE_SIZE, rows.length);
      body.innerHTML = heartRateConfidenceRows(rows.slice(start, stop));
      status.textContent = rows.length ? `${start + 1}–${stop} / ${rows.length}` : tr('Нет оценок','No estimates');
      previous.disabled = start === 0;
      next.disabled = stop === rows.length;
    };
    select.addEventListener('change', () => { start = 0; changeProfile(select.value); render(); });
    previous.addEventListener('click', () => { start = Math.max(0, start - HR_CONFIDENCE_PAGE_SIZE); render(); });
    next.addEventListener('click', () => { if (!next.disabled) { start += HR_CONFIDENCE_PAGE_SIZE; render(); } });
    render();
    return value => {
      if (select.value !== value) { select.value = value; start = 0; render(); }
    };
  }

  function respirationPointTable(series) {
    const unit = tr('дых/мин','breaths/min');
    return `<details data-respiration-points>
      <summary>${tr('Точки и статистика дыхания','Respiration points and statistics')}</summary>
      ${series.methodVersion ? `<p>${tr('Метод','Method')}: ${escapeHtml(series.methodVersion)}</p>` : ''}
      ${series.research ? `<p>${tr('Исследовательский ряд. Балл характеризует сигнал, а не точность; значения не заменяют принятые замеры.',
        'Research series. The score describes the signal, not accuracy; these values do not replace accepted measurements.')}</p>` : ''}
      <p data-rate-statistics>${rateSeriesStatistics(series, unit)}</p>
      <p data-rr-page-status aria-live="polite"></p>
      <div style="overflow:auto;max-height:420px;">
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead><tr><th scope="col">${tr('От начала, с','From start, s')}</th><th scope="col">${tr('Дыхание, дых/мин','Respiration, breaths/min')}</th>
            <th scope="col">${tr('Балл сигнала','Signal score')}</th></tr></thead>
          <tbody data-rr-rows>${heartRateConfidenceRows(series.rows.slice(0, HR_CONFIDENCE_PAGE_SIZE))}</tbody>
        </table>
      </div>
      <button type="button" class="btn" data-rr-prev disabled>${tr('Назад','Previous')}</button>
      <button type="button" class="btn" data-rr-next ${series.count > HR_CONFIDENCE_PAGE_SIZE ? '' : 'disabled'}>${tr('Далее','Next')}</button>
    </details>`;
  }

  function bindRespirationPoints(host, intervals) {
    if (!host) return;
    const series = global.EmocogPassiveMetrics?.respirationSeriesSummary(intervals);
    if (!series) return;
    const previous = host.querySelector('[data-rr-prev]'), next = host.querySelector('[data-rr-next]');
    let start = 0;
    const render = () => {
      const stop = Math.min(start + HR_CONFIDENCE_PAGE_SIZE, series.count);
      host.querySelector('[data-rr-rows]').innerHTML = heartRateConfidenceRows(series.rows.slice(start, stop));
      host.querySelector('[data-rr-page-status]').textContent = series.count ? `${start + 1}–${stop} / ${series.count}`
        : tr('Нет оценок','No estimates');
      previous.disabled = start === 0;
      next.disabled = stop === series.count;
    };
    previous.addEventListener('click', () => { start = Math.max(0, start - HR_CONFIDENCE_PAGE_SIZE); render(); });
    next.addEventListener('click', () => { if (!next.disabled) { start += HR_CONFIDENCE_PAGE_SIZE; render(); } });
    render();
  }

  function physiologyIntervalsHtml(data, blockOptions = []) {
    const intervals = data?.physiologyIntervals;
    if (!intervals) return '';
    const respirationSeries = global.EmocogPassiveMetrics?.respirationSeriesSummary(intervals);
    const elapsed = ms => {
      const secs = Math.floor(ms / 1000);
      return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    };
    const coverageDuration = ms => (global.ResearcherPhysiologyExplorer?.durationText || elapsed)(ms, tr, formatMetricNumber);
    const coveragePercent = value => (global.ResearcherPhysiologyExplorer?.percentText ||
      ((pct, fmt) => fmt(pct, 1) + '%'))(value, formatMetricNumber);
    const cell = (channel, duration, unit) => {
      const coverage = duration > 0 ? 100 * channel.observedMs / duration : 0;
      const value = channel.observedMs > 0 && Number.isFinite(channel.mean)
        ? `${formatMetricNumber(channel.mean, 1)} ${unit}` : tr('Нет данных','No data');
      const coverageTime = [channel.observedMs, duration].map(coverageDuration).join(' / ');
      return `<td style="padding:7px 10px;"><strong>${escapeHtml(value)}</strong><br><small>${tr('Замеров','Estimates')}: ${escapeHtml(channel.count)} · ${tr('Покрытие','Coverage')}: ${escapeHtml(coverageTime)} · ${escapeHtml(coveragePercent(coverage))}</small>
        ${channel.count > 0 ? `<br><small data-interval-method>${tr('Метод','Method')}: ${escapeHtml(channel.methodVersion || tr('не записан','not recorded'))}</small>` : ''}</td>`;
    };
    const statuses = {
      accepted: tr('Засчитана','Accepted'), repeat_required: tr('Потребовался повтор','Repeat required'),
      interrupted: tr('Прервана','Interrupted'), in_progress: tr('В процессе','In progress')
    };
    const table = (rows, label, block) => {
      if (!rows.length) return '';
      return `<details data-physiology-intervals="${block ? 'blocks' : 'minutes'}" style="margin-top:9px;">
        <summary style="cursor:pointer;font-weight:700;">${label} (${rows.length})</summary>
        <div style="overflow:auto;max-height:420px;margin-top:6px;">
          <table style="width:100%;min-width:430px;border-collapse:collapse;font-size:12px;">
            <thead><tr><th scope="col">${tr('Интервал','Interval')}</th><th scope="col">${tr('ЧСС','Heart rate')}</th><th scope="col">${tr('Дыхание','Respiration')}</th></tr></thead>
            <tbody>${rows.map(row => {
              const name = block ? localizedName(blockOptions.find(item => String(item.id) === row.blockId), row.blockId) : '';
              return `<tr style="border-top:1px solid var(--stroke);">
                <th scope="row" style="text-align:left;padding:7px 10px;overflow-wrap:anywhere;">
                  ${block ? `${escapeHtml(name)} · ${tr('Попытка','Attempt')} ${escapeHtml(row.attempt)} · ${escapeHtml(statuses[row.status] || '')}<br>` : ''}
                  ${escapeHtml(elapsed(row.startMs))}–${escapeHtml(elapsed(row.endMs))}
                </th>
                ${cell(row.heartRate, row.endMs - row.startMs, tr('уд/мин','bpm'))}
                ${cell(row.respiration, row.endMs - row.startMs, tr('дых/мин','breaths/min'))}
              </tr>`;
            }).join('')}</tbody>
          </table>
        </div>
      </details>`;
    };
    return `<section id="analyticsPhysiologyIntervals" style="padding:16px 18px;border-bottom:1px solid var(--stroke);">
      <h2 style="font-size:16px;">${tr('ЧСС и дыхание во времени','Heart rate and respiration over time')}</h2>
      <p style="font-size:12px;color:var(--muted);">${tr('Покрытие — доля интервала между соседними свежими оценками. Среднее не показывается, если покрыто меньше секунды. В начале блока исключается длина окна расчёта.','Coverage is the share of the interval between adjacent fresh estimates. No mean is reported below one second of coverage. The initial analysis window is excluded from each block.')}</p>
      <p data-physiology-limitation style="font-size:12px;color:var(--muted);">${tr('Среднее описывает только покрытую часть интервала, а не всю минуту или блок. При малом покрытии не делайте вывод о всём интервале. Периодические изменения яркости стимулов могут имитировать дыхание; независимая проверка с дыхательным поясом пока не проведена.','The mean describes only the covered part, not the entire minute or block. Low coverage cannot support a conclusion about the entire interval. Periodic stimulus-brightness changes may mimic breathing; independent respiratory-belt validation has not yet been performed.')}</p>
      <p data-physiology-valid-time style="font-size:12px;color:var(--muted);">${intervals.sampleScope === 'independent_optical'
        ? tr('Качество взгляда не управляет непрерывным сбором физиологии. Разрывы оптического сигнала и удержанные значения не заполняются искусственно.','Gaze quality does not control continuous physiology collection. Optical gaps and held values are not filled.')
        : tr('В старых записях отбор валидного взгляда при доборе мог прерывать окно ЧСС и дыхания. Разрывы и удержанные значения не заполняются.','In older recordings, valid-gaze filtering could interrupt heart-rate and respiration windows. Gaps and held values are not filled.')}</p>
      ${intervals.truncated ? `<p role="status">${tr('История интервалов неполная.','Interval history is incomplete.')}</p>` : ''}
      ${(intervals.physiologySeries || intervals.heartRateCandidates)
        ? global.ResearcherPhysiologyExplorer?.html(tr) || '' : ''}
      ${heartRateConfidenceHtml(intervals)}
      ${respirationSeries ? `<p data-respiration-series style="font-size:12px;color:var(--muted);">
        ${tr('Сохранённый ряд дыхания','Saved respiration series')}: ${respirationSeries.count ? escapeHtml(respirationSeries.count) +
          ' · ' + tr('Покрытие сессии','Session coverage') + ': ' + (respirationSeries.coveragePct === null ? '—' : escapeHtml(
            coverageDuration(respirationSeries.observedMs) + ' / ' + coverageDuration(intervals.throughMs) + ' · ' + coveragePercent(respirationSeries.coveragePct))) :
          tr('Нет сохранённого ряда','No saved series')}
        ${respirationSeries.truncated ? ` · ${tr('Ряд неполный','Incomplete series')}` : ''}
      </p>` : ''}
      ${respirationSeries?.count ? respirationPointTable(respirationSeries) : ''}
      ${table(intervals.minutes || [], tr('По минутам','By minute'), false)}
      ${table(intervals.blocks || [], tr('По блокам и попыткам','By block and attempt'), true)}
    </section>`;
  }

  function audioAnalyticsHtml(audio) {
    if (!audio) return '';
    const hasNumber = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
    const percent = value => hasNumber(value) ? `${Math.round(Number(value) * 100)}%` : '—';
    const seconds = value => hasNumber(value) ? `${(Number(value) / 1000).toFixed(1)} ${tr('с','s')}` : '—';
    const recordingLabel = audio.status === 'completed' && audio.windowCount > 0 && !audio.acceptedWindowCount
      ? tr('Нет пригодных отрезков', 'No usable segments') : statusLabel(audio.status || 'not_computed');
    const cards = [
      [tr('Результат записи','Recording outcome'), recordingLabel],
      [tr('Пригодные отрезки','Usable segments'), `${audio.acceptedWindowCount ?? 0}/${audio.windowCount ?? 0}`],
      [tr('Качество сигнала','Signal quality'), percent(audio.qualityMean)],
      [tr('Надёжность признаков','Feature reliability'), percent(audio.reliabilityMean)],
      [tr('Проанализировано','Analyzed'), seconds(audio.durationMs)]
    ];
    const tests = Array.isArray(audio.tests) ? audio.tests : [];
    const taskTypeLabel = type => ({
      reading: tr('Чтение фразы','Phrase reading'),
      sustained_vowel: tr('Протяжный звук «а»','Sustained “ah”'),
      oral_ddk: tr('Повторение «па-та-ка»','“Pa-ta-ka” repetition'),
      free_speech: tr('Свободная речь','Free speech')
    })[type] || tr('Голосовое задание','Voice task');
    const taskStatusLabel = status => ({
      completed: tr('рассчитано','scored'),
      insufficient_signal: tr('мало качественного сигнала','insufficient signal'),
      not_recorded: tr('нет записи','not recorded'),
      audio_unavailable: tr('микрофон недоступен','microphone unavailable')
    })[status] || statusLabel(status || 'not_computed');
    const taskMetricSummary = test => {
      const metrics = test?.metrics || {};
      const parts = [];
      if (hasNumber(metrics.speechCoverage)) parts.push(`${tr('речь','speech')} ${percent(metrics.speechCoverage)}`);
      if (hasNumber(metrics.pitchMeanHz)) parts.push(`F0 ${Number(metrics.pitchMeanHz).toFixed(1)} Hz`);
      if (hasNumber(metrics.pauseRate)) parts.push(`${tr('паузы','pauses')} ${Number(metrics.pauseRate).toFixed(2)}/${tr('с','s')}`);
      return parts.join(' · ') || '—';
    };
    const taskMetricDetails = test => {
      const metrics = test?.metrics || {};
      const rows = [
        [tr('Качество записи','Recording quality'), metrics.recordingQuality, percent],
        [tr('Надёжность признаков','Feature reliability'), metrics.featureReliability, percent],
        [tr('Доля речи','Speech coverage'), metrics.speechCoverage, percent],
        ['RMS', metrics.rmsMean, value => Number(value).toFixed(4)],
        [tr('Клиппинг','Clipping'), metrics.clippingRatioMean, percent],
        ['SNR proxy', metrics.snrProxyDb, value => `${Number(value).toFixed(1)} dB`],
        [tr('Средняя F0','Mean F0'), metrics.pitchMeanHz, value => `${Number(value).toFixed(1)} Hz`],
        ['F0 SD', metrics.pitchStdHz, value => `${Number(value).toFixed(1)} Hz`],
        [tr('Вариативность F0','F0 variability'), metrics.pitchVariability, percent],
        ['Jitter local', metrics.jitterLocal, percent],
        ['Shimmer local', metrics.shimmerLocal, percent],
        ['HNR', metrics.hnrDb, value => `${Number(value).toFixed(1)} dB`],
        [tr('Частота пауз','Pause rate'), metrics.pauseRate, value => `${Number(value).toFixed(2)}/${tr('с','s')}`],
        [tr('Средняя пауза','Mean pause'), metrics.averagePauseDuration, value => `${Number(value).toFixed(2)} ${tr('с','s')}`],
        [tr('Максимальная пауза','Maximum pause'), metrics.maximumPauseDuration, value => `${Number(value).toFixed(2)} ${tr('с','s')}`],
        [tr('Среднее число пауз в окне','Mean pauses per window'), metrics.pauseCountMean, value => Number(value).toFixed(1)],
        [tr('Средняя длительность высказывания','Mean utterance duration'), metrics.meanUtteranceDuration, value => `${Number(value).toFixed(2)} ${tr('с','s')}`]
      ].filter(([, value]) => hasNumber(value));
      if (!rows.length) return escapeHtml(taskMetricSummary(test));
      return `<details style="min-width:220px;"><summary style="cursor:pointer;white-space:nowrap;">${escapeHtml(taskMetricSummary(test))}</summary><div style="display:grid;grid-template-columns:minmax(135px,1fr) auto;gap:5px 12px;margin-top:7px;padding:8px;border:1px solid var(--stroke);border-radius:8px;background:var(--card-bg);text-align:left;">${rows.map(([label, value, formatter]) => `<span style="color:var(--muted);">${escapeHtml(label)}</span><strong style="color:var(--text);text-align:right;">${escapeHtml(formatter(value))}</strong>`).join('')}</div></details>`;
    };
    return `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);">
      <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;"><div><div style="font-size:13px;font-weight:750;color:var(--text);">${tr('Голосовые задания','Audio tests and voice features')}</div><div style="font-size:9px;color:var(--muted);margin-top:4px;">${tr('Показаны измерения голоса. Сама запись не сохраняется и не передаётся.','Voice measurements only. Audio is not stored or transmitted.')}</div></div><span style="font-size:9px;color:${audio.consentGranted ? 'var(--good)' : 'var(--muted)'};">${audio.consentGranted ? tr('Согласие получено','Consent granted') : tr('Нет согласия или аудио отключено','No consent or audio disabled')}</span></div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:10px;">${cards.map(([label, value]) => `<div style="padding:10px;border:1px solid var(--stroke);border-radius:10px;background:rgba(15,118,110,.04);"><div style="font-size:8px;color:var(--muted);text-transform:uppercase;">${escapeHtml(label)}</div><div style="font-size:14px;font-weight:750;color:var(--text);margin-top:4px;">${escapeHtml(value)}</div></div>`).join('')}</div>
      ${tests.length ? `<div style="overflow:auto;border:1px solid var(--stroke);border-radius:10px;margin-top:10px;"><table style="width:100%;min-width:900px;border-collapse:collapse;font-size:9px;"><thead><tr style="background:rgba(15,118,110,.05);color:var(--muted);"><th style="padding:8px;text-align:left;">${tr('Задание','Task')}</th><th>${tr('Длительность','Duration')}</th><th>${tr('Отрезки','Segments')}</th><th>${tr('Оценка качества','Quality score')}</th><th>${tr('Показатели','Metrics')}</th><th>${tr('Статус','Status')}</th></tr></thead><tbody>${tests.map(test => `<tr style="border-top:1px solid var(--stroke);vertical-align:top;"><td style="padding:8px;color:var(--text);font-weight:650;">${escapeHtml(test.title && !internalLabel(test.title) && test.title !== test.testType ? test.title : taskTypeLabel(test.testType))}</td><td style="padding-top:9px;text-align:center;">${escapeHtml(seconds(test.durationMs))}</td><td style="padding-top:9px;text-align:center;">${escapeHtml(`${test.acceptedWindowCount ?? 0}/${test.windowCount ?? 0}`)}</td><td style="padding-top:9px;text-align:center;font-weight:700;">${escapeHtml(percent(test.metrics?.completionScore))}</td><td style="padding:8px;text-align:center;">${taskMetricDetails(test)}</td><td style="padding-top:9px;text-align:center;color:${test.status === 'completed' ? 'var(--good)' : 'var(--warn)'};">${escapeHtml(taskStatusLabel(test.status))}</td></tr>`).join('')}</tbody></table></div>` : `<div style="font-size:10px;color:var(--muted);margin-top:9px;">${tr('В протоколе этой сессии нет отдельных аудиотестов.','This session protocol has no dedicated audio tests.')}</div>`}

    </section>`;
  }

  function reportDisclosure(title, content) {
    return content ? `<details class="ab-disclosure"><summary>${escapeHtml(title)}</summary><div class="ab-disclosure-body">${content}</div></details>` : '';
  }

  function reportProvenance(response, extra = '') {
    return reportDisclosure(tr('Условия записи', 'Recording conditions'),
      `${extra}<p class="ab-provenance">${tr('Сформировано', 'Generated')}: ${escapeHtml(formatDateTime(response.generatedAt))}. ${tr('Технические сведения доступны в JSON.', 'Technical details are available in JSON.')}</p>`);
  }

  function reportIntro(section, title, caption, cards) {
    return `<header class="ab-report-intro"><div class="ab-eyebrow">${escapeHtml(section)}</div>
      <h2>${escapeHtml(title)}</h2><p>${escapeHtml(caption)}</p>
      <dl class="ab-kpis">${cards.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value ?? '—')}</dd></div>`).join('')}</dl></header>`;
  }

  function measurementNoticeHtml(assessment) {
    const messages = [];
    if (assessment?.recordingIntegrity?.status === 'partial') messages.push(tr('Запись неполная.', 'The recording is partial.'));
    if (assessment?.protocolQuality === 'failed') messages.push(tr('Не все правила качества протокола выполнены.', 'Some protocol quality rules did not pass.'));
    if (assessment?.limits?.some(limit => limit.truncated)) messages.push(tr('Часть наблюдений не вошла в отчёт из-за ограничения хранения.', 'Some observations are not in the report because of retention limits.'));
    return messages.length ? `<p class="ab-research-notice" role="status">${escapeHtml(messages.join(' '))}</p>` : '';
  }

  function analyticsGlossaryHtml() {
    const terms = [
      ['RT', tr('Время реакции: от появления стимула до ответа.', 'Reaction time: from stimulus onset to response.')],
      ['AOI', tr('Область интереса на стимуле.', 'Area of interest on the stimulus.')],
      ['QC', tr('Проверка качества данных; не подтверждает точность измерения.', 'Data quality check; it does not establish measurement accuracy.')],
      ['ЧСС / BPM', tr('Оценка частоты пульса в ударах в минуту.', 'Estimated heart rate in beats per minute.')],
      ['TTFF', tr('Время до первой фиксации в области интереса.', 'Time to first fixation in the area of interest.')],
      ['N / n', tr('N — число независимых участников; n — число наблюдений, например проб.', 'N is the number of independent participants; n is the number of observations, such as trials.')],
      ['IQR', tr('Средние 50% значений расположены между первым и третьим квартилем.', 'The middle 50% of values lie between the first and third quartiles.')],
      ['SD', tr('Стандартное отклонение показывает разброс значений.', 'Standard deviation describes the spread of values.')],
      ['95% ДИ / CI', tr('Интервал неопределённости оценки. Поисковый интервал не заменяет подтверждающую проверку.', 'Uncertainty interval for an estimate. An exploratory interval is not a confirmatory test.')],
      ['PERCLOS', tr('Доля времени, когда глаза были закрыты, по доступным наблюдениям.', 'Share of observed time with eyes closed.')],
    ];
    return `<details class="ab-glossary"><summary>${tr('Обозначения', 'Glossary')}</summary>
      <label>${tr('Найти термин', 'Find a term')} <input id="analyticsGlossarySearch" type="search"></label>
      <dl>${terms.map(([term, definition]) => `<div><dt>${escapeHtml(term)}</dt><dd>${escapeHtml(definition)}</dd></div>`).join('')}</dl>
      <p id="analyticsGlossaryEmpty" hidden>${tr('Ничего не найдено', 'No matching terms')}</p></details>`;
  }

  function sessionShellHtml(state) {
    if (state.summaryStatus === 'loading' || state.summaryStatus === 'idle') return stateCard('loading', tr('Загружаем карточку сессии','Loading session dashboard'), tr('Получаем task metrics и channel QC для зафиксированного snapshot.','Fetching task metrics and channel QC for the fixed snapshot.'));
    if (state.summaryStatus === 'error') return `<div class="card" style="min-height:260px;display:flex;align-items:center;justify-content:center;text-align:center;padding:28px;"><div style="max-width:520px;"><h2 style="font-size:16px;color:var(--text);margin:0;">${tr('Карточка сессии недоступна','Session dashboard is unavailable')}</h2><p style="font-size:12px;line-height:1.6;color:var(--muted);">${state.snapshot?.includedSessionIds?.length === 0 ? escapeHtml(tr('Сессия не вошла в выбранную версию или выборку. Выберите её версию публикации и примените выборку заново.', 'The session is outside this publication version or selection. Select its publication version and apply again.')) : escapeHtml(tr('Не удалось получить данные. Попробуйте повторную загрузку; если ошибка повторится, обновите выборку.', 'Unable to fetch data. Retry loading; if the error persists, reapply the selection.'))}</p><button id="analyticsSummaryRetry" class="quick-btn" type="button" style="margin:14px auto 0;background:rgba(92,102,189,.12);color:var(--accent);">${tr('Повторить загрузку','Retry loading')}</button></div></div>`;
    const response = state.summaryResponse;
    const data = response && response.data;
    if (!data || !data.session) return stateCard('empty', tr('Нет данных карточки сессии','No session dashboard data'), tr('Backend вернул snapshot без session summary. Это не нулевой результат.','Backend returned a snapshot without a session summary. This is not a zero result.'));
    const session = data.session;
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const taskMetrics = metrics.filter(metric => String(metric.metricId).startsWith('task.') && !String(metric.metricId).startsWith('task.trial_count_'));
    const qcMetrics = metrics.filter(metric => String(metric.metricId).startsWith('qc.'));
    const trialValid = metrics.find(metric => metric.metricId === 'task.trial_count_valid');
    const trialExcluded = metrics.find(metric => metric.metricId === 'task.trial_count_excluded');
    const validCount = Number.isSafeInteger(data.trialCounts?.valid) ? data.trialCounts.valid
      : trialValid?.status === 'computed' ? trialValid.value : null;
    const excludedCount = Number.isSafeInteger(data.trialCounts?.excluded) ? data.trialCounts.excluded
      : trialExcluded?.status === 'computed' ? trialExcluded.value : null;
    const exclusions = Array.isArray(data.exclusions) ? data.exclusions : [];
    const channels = Array.isArray(data.qcChannels) ? data.qcChannels : [];
    const protocol = selectedProtocol(state);
    const valueFor = (id, unit) => {
      const metric = metrics.find(item => item.metricId === id && item.status === 'computed' && Number.isFinite(item.value));
      return metric ? `${formatMetricNumber(metric.value, 1)}${unit}` : null;
    };
    const summaryCards = [
      [tr('Состояние записи', 'Recording status'), statusLabel(session.completionStatus)],
      [tr('Медиана времени реакции', 'Median reaction time'), valueFor('task.rt_median_ms', tr(' мс', ' ms'))],
      [tr('Точность ответов', 'Response accuracy'), valueFor('task.accuracy_pct', '%')],
      [tr('Засчитанные пробы', 'Eligible trials'), validCount],
    ];
    return `<div class="card" style="padding:0;overflow:hidden;">
      ${reportIntro(tr('Сессия', 'Session'), session.participantAlias && !internalLabel(session.participantAlias)
        ? tr('Участник', 'Participant') + ' ' + session.participantAlias : tr('Сессия', 'Session') + ' ' + session.sessionId,
        localizedName(protocol, protocol && protocol.name || session.protocolId) + ' · ' + formatDateTime(session.startedAt), summaryCards)}
      ${measurementNoticeHtml(data.qualityAssessment)}
      <div id="analyticsSessionBlocks"></div>
      <div id="analyticsRtDistribution"></div>
      ${sessionVisualAnalyticsHtml(state)}
      ${reportDisclosure(tr('Все показатели задачи', 'All task metrics'), `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:10px;">${tr('Выполнение задачи','Task performance')}</div>${taskMetrics.length ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:9px;">${taskMetrics.map(metricCardHtml).join('')}</div>` : `<div style="font-size:11px;color:var(--muted);">${tr('Метрики задачи не настроены для этого протокола.','Task metrics are not configured for this protocol.')}</div>`}</section>`)}
      ${reportDisclosure(tr('Физиология и другие сигналы', 'Physiology and other signals'), passiveAnalyticsHtml(data) + physiologyIntervalsHtml(data, state.filterOptions?.blocks))}
      ${validTimeTrialsHtml(data)}
      ${reportDisclosure(tr('Аудиоизмерения', 'Audio measurements'), audioAnalyticsHtml(data.audio))}
      ${reportDisclosure(tr('Пробы и причины исключений', 'Trials and exclusion reasons'), `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:9px;">${tr('Пробы и исключения','Trials and exclusions')}</div><div style="display:flex;gap:8px;flex-wrap:wrap;"><span style="padding:7px 10px;border-radius:9px;background:rgba(16,185,129,.09);color:var(--good);font-size:10px;">${tr('Валидные','Valid')}: ${validCount === null ? '—' : escapeHtml(validCount)}</span><span style="padding:7px 10px;border-radius:9px;background:rgba(239,68,68,.08);color:var(--bad);font-size:10px;">${tr('Исключённые','Excluded')}: ${excludedCount === null ? exclusions.length : escapeHtml(excludedCount)}</span>${data.trialCounts?.interrupted ? `<span data-interrupted-count style="padding:7px 10px;font-size:10px;">${tr('Прерванные','Interrupted')}: ${escapeHtml(data.trialCounts.interrupted)}</span>` : ''}</div>${exclusions.length ? `<details style="margin-top:10px;"><summary style="cursor:pointer;font-size:10px;font-weight:700;color:var(--text);">${tr('Показать причины исключения','Show exclusion reasons')} (${exclusions.length})</summary><div style="margin-top:7px;border:1px solid var(--stroke);border-radius:10px;overflow:hidden;"><div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.5fr) minmax(0,.55fr);gap:14px;padding:8px 12px;background:rgba(100,116,139,.05);font-size:8px;font-weight:750;color:var(--muted);text-transform:uppercase;"><span>${tr('Проба','Trial')}</span><span>${tr('Почему исключена','Why excluded')}</span><span>${tr('Канал','Channel')}</span></div>${exclusionRowsHtml(exclusions)}</div></details>` : `<div style="font-size:10px;color:var(--muted);margin-top:8px;">${tr('Исключений нет','No exclusions')}</div>`}</section>`)}
      ${reportDisclosure(tr('Качество измерений', 'Measurement quality'), `
        ${measurementStatusHtml(data, state)}
        <section style="padding:14px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:12px;font-weight:750;color:var(--text);margin-bottom:9px;">${tr('Качество каналов','Channel quality')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;">${channels.map(channel => { const tone = qcTone(channel.status); const reasons = (channel.reasons || []).map(reasonLabel); return `<article style="padding:10px 11px;border-radius:11px;background:${tone.bg};color:${tone.color};"><div style="display:flex;justify-content:space-between;gap:8px;font-size:10px;font-weight:750;"><span>${escapeHtml(channelLabel(channel.channel))}</span><span>${escapeHtml(statusLabel(channel.status))}</span></div><div style="font-size:9px;margin-top:6px;">${tr('Валидность','Validity')}: ${channel.validFraction == null ? '—' : Math.round(channel.validFraction * 100) + '%'}${channel.signalConfidence == null ? '' : ` · ${tr('надёжность', 'confidence')} ${Math.round(channel.signalConfidence * 100)}%`}</div>${reasons.length ? `<div style="font-size:9px;margin-top:5px;">${escapeHtml(reasons.join('; '))}</div>` : ''}</article>`; }).join('')}</div></section>
        ${qcMetrics.length ? `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:10px;">${tr('Показатели качества данных','Data quality metrics')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:9px;">${qcMetrics.map(metricCardHtml).join('')}</div></section>` : ''}`)}
      ${reportProvenance(response, technicalDetailsHtml(session))}
    </div>`;
  }

  function measurementStatusHtml(data, state) {
    const assessment = data.qualityAssessment;
    if (!assessment) return '';
    const { recordingIntegrity, protocolQuality, signals = [], limits = [] } = assessment;
    const signalLabel = channel => {
      if (signals.some(item => item.channel === channel + '_candidates')) {
        return channelLabel(channel) + tr(': принятые значения', ': accepted values');
      }
      return channelLabel(channel);
    };
    const available = value => value === 'available' ? tr('Есть наблюдения', 'Observed')
      : value === 'missing' ? tr('Нет наблюдений', 'No observations') : tr('Не установлено', 'Unknown');
    const names = {
      rt_alignment_limit: tr('Попытки RT в связности', 'RT attempts in connectedness'),
      physiology_minute_limit: tr('Минуты физиологии', 'Physiology minutes'),
      physiology_attempt_limit: tr('Попытки блоков физиологии', 'Physiology block attempts'),
      gaze_presentation_limit: tr('Показы в отчёте взгляда', 'Presentations in the gaze report')
    };
    const session = data.session;
    const projectId = state?.snapshot?.queryEcho?.projectId ?? state?.query?.projectId;
    const protocolId = session?.protocolId;
    const sessionRef = session?.sessionId;
    const selection = { project_id: projectId, protocol_id: protocolId, session_db_id: sessionRef };
    const download = Object.values(selection).every(value => Number.isSafeInteger(Number(value)) && Number(value) > 0)
      && !state?.previewMode;
    // The export is deliberately session-scoped, not a filtered analytics snapshot.
    const link = download ? importApiUrl(`/export/reproducibility?${new URLSearchParams(selection)}`) : null;
    return `<section data-measurement-status style="padding:15px 18px;border-bottom:1px solid var(--stroke);">
      <h3>${tr('Запись, сигнал и интерпретация', 'Recording, signal and interpretation')}</h3>
      <div class="ab-quality-facts"><span>${recordingIntegrity?.storage === 'server_acknowledged' ? tr('Запись сохранена', 'Recording saved') : tr('Сохранение не подтверждено', 'Storage not confirmed')}</span>
      <span>${protocolQuality === 'passed' ? tr('Правила протокола выполнены', 'Protocol checks passed') : protocolQuality === 'failed' ? tr('Не все правила выполнены', 'Some protocol checks failed') : tr('Правила не проверены', 'Checks not confirmed')}</span></div>
      <dl class="ab-signal-coverage">${signals.map(signal => `<div><dt>${escapeHtml(signalLabel(signal.channel))}</dt><dd>${escapeHtml(available(signal.status))}${Number.isFinite(signal.coverageFraction) ? ` · ${escapeHtml(formatMetricNumber(signal.coverageFraction * 100, 1))}%` : ''}</dd></div>`).join('')}</dl>
      <p class="ab-caption">${tr('Проверки качества не заменяют проверку точности оценок.', 'Quality checks do not establish measurement accuracy.')}</p>
      <details ${limits.some(limit => limit.truncated) ? 'open' : ''}><summary>${tr('Ограничения отчёта', 'Report limits')}</summary><ul>${limits.map(limit => `<li>${escapeHtml(names[limit.code] || limit.code)}: ${tr('предел', 'cap')} ${escapeHtml(limit.limit)}${Number.isFinite(limit.retained) ? ` · ${tr('сохранено', 'retained')} ${escapeHtml(limit.retained)}` : ''}${Number.isFinite(limit.total) ? ` / ${escapeHtml(limit.total)}` : ''}${limit.truncated ? ` · <strong>${tr('данные неполные', 'data incomplete')}</strong>` : ''}</li>`).join('')}</ul>
      <p>${tr('Выгрузка содержит сохранённые наблюдения; данные, не собранные из-за лимита, восстановить нельзя.', 'The export contains retained observations; data not collected because of a limit cannot be recovered.')}</p>
      ${link ? `<a class="btn" href="${escapeHtml(link)}" download>${tr('Скачать план, пробы и интервалы (JSON)', 'Download plan, attempts and intervals (JSON)')}</a>` : ''}</details>
    </section>`;
  }

  function groupMetricPrimary(metric) {
    if (!metric || metric.status !== 'computed' || metric.median == null) return statusLabel(metric && metric.status || 'no_data');
    const unit = metric.unit === 'pct' ? '%' : metric.unit === 'ms' ? ` ${tr('мс','ms')}` : '';
    const iqr = metric.q1 != null && metric.q3 != null ? ` [${formatMetricNumber(metric.q1)}–${formatMetricNumber(metric.q3)}]` : '';
    return `${formatMetricNumber(metric.median)}${iqr}${unit}`;
  }

  function groupMetricCardHtml(metric, names) {
    const suffix = metric.unit === 'pct' ? '%' : metric.unit === 'ms' ? ' ' + tr('мс','ms') : '';
    const scope = metric.scope || {};
    const context = [scope.aoiId && names.area(scope.aoiId), scope.blockId && names.block(scope.blockId),
      scope.stimulusId && names.stimulus(scope.stimulusId)].filter(Boolean).join(' / ');
    const ci = metric.estimateCi95;
    return `<article class="ab-group-metric"><span>${escapeHtml(metricLabel(metric.metricId))}</span>
      ${context ? `<small>${escapeHtml(context)}</small>` : ''}
      <strong>${escapeHtml(groupMetricPrimary(metric))}</strong><span>${tr('Участников','Participants')}: ${escapeHtml(metric.nParticipants)}</span>
      <details><summary>${tr('Подробности','Details')}</summary><p>${tr('Среднее','Mean')}: ${escapeHtml(metric.mean == null ? '—' : formatMetricNumber(metric.mean) + suffix)} · ${tr('Наблюдений','Observations')}: ${escapeHtml(metric.nObservations)}</p>
      ${ci?.lower == null ? '' : `<p>${tr('95% доверительный интервал','95% confidence interval')}: ${escapeHtml(formatMetricNumber(ci.lower))}–${escapeHtml(formatMetricNumber(ci.upper))}${suffix}</p>`}</details></article>`;
  }

  function groupHeatmapHtml(state) {
    if (state.groupHeatmapStatus === 'not_configured') return `<section style="padding:15px 18px;border-top:1px solid var(--stroke);"><div style="font-size:12px;font-weight:700;color:var(--text);">${tr('Групповая heatmap не настроена','Group heatmap is not configured')}</div><div style="font-size:9px;color:var(--muted);margin-top:4px;">${tr('Метрика viz.heatmap не выбрана в плане аналитики протокола.','The viz.heatmap metric is not selected in the protocol analytics plan.')}</div></section>`;
    if (state.groupHeatmapStatus === 'context_required') return `<section style="padding:15px 18px;border-top:1px solid var(--stroke);"><div style="font-size:12px;font-weight:700;color:var(--text);">${tr('Групповая тепловая карта','Group heatmap')}</div><div style="font-size:9px;color:var(--muted);margin-top:5px;">${tr('Выберите конкретные block и stimulus и примените фильтры.','Select a specific block and stimulus, then apply the filters.')}</div></section>`;
    if (state.groupHeatmapStatus === 'loading' || state.groupHeatmapStatus === 'idle') return `<section style="padding:15px 18px;border-top:1px solid var(--stroke);font-size:10px;color:var(--muted);">${tr('Загружаем групповую heatmap…','Loading group heatmap…')}</section>`;
    if (state.groupHeatmapStatus === 'error') return `<section style="padding:15px 18px;border-top:1px solid var(--stroke);"><div style="font-size:10px;color:var(--bad);">${escapeHtml(state.groupHeatmapError && state.groupHeatmapError.message || '')}</div><button id="analyticsGroupHeatmapRetry" class="quick-btn" type="button" style="margin-top:8px;">${tr('Повторить','Retry')}</button></section>`;
    const response = state.groupHeatmapResponse;
    const heatmap = response && response.data;
    if (!heatmap) return '';
    const stimulus = heatmap.stimulus;
    const hasData = heatmap.nFixations > 0 && heatmap.grid && heatmap.grid.maxValue > 0;
    if (!hasData) return `<section class="ab-heatmap-empty"><strong>${tr('Групповая тепловая карта','Group heatmap')}</strong>
      <p>${escapeHtml(heatmap.reason ? reasonLabel(heatmap.reason) : tr('Нет пригодных фиксаций для карты', 'No usable fixations for a map'))}</p></section>`;
    const ratio = stimulusAspectRatio(stimulus);
    return `<section style="padding:15px 18px;border-top:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:9px;">${tr('Групповая тепловая карта','Group heatmap')} · ${escapeHtml(stimulus.name)}</div><div style="max-width:820px;margin:0 auto;position:relative;box-sizing:content-box;aspect-ratio:${ratio};overflow:hidden;border:1px solid var(--stroke);border-radius:12px;background:#eef2f7;">${(stimulus.contentUrl || stimulus.contentError) ? stimulusMediaHtml(stimulus) : ''}${hasData ? `<canvas class="analytics-heatmap-canvas" data-heatmap-kind="group" role="img" aria-label="${escapeHtml(tr('Групповая heatmap с равным весом участников; параметры и N указаны под изображением','Group heatmap with equal participant weight; parameters and N are listed below'))}" style="position:absolute;inset:0;width:100%;height:100%;opacity:.66;"></canvas>` : `<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(255,255,255,.8);color:var(--muted);font-size:10px;">${heatmap.reason ? escapeHtml(reasonLabel(heatmap.reason)) : tr('Недостаточно валидных фиксаций','Insufficient valid fixations')}</div>`}</div><div style="display:flex;justify-content:space-between;gap:9px;flex-wrap:wrap;margin-top:8px;font-size:9px;color:var(--muted);"><span>${escapeHtml(heatmap.coordinateSpace)} · ${escapeHtml(heatmap.normalizationMode)} · ${escapeHtml(heatmap.smoothing.method)} ${escapeHtml(heatmap.smoothing.bandwidthNorm)}</span><span>${tr('Равный вес участников','Equal participant weight')}: ${heatmap.equalParticipantWeight ? tr('да','yes') : tr('нет','no')} · N=${escapeHtml(heatmap.nParticipants)} · ${tr('сессий','sessions')}=${escapeHtml(heatmap.nSessions)} · ${tr('фиксаций','fixations')}=${escapeHtml(heatmap.nFixations)} · ${escapeHtml(heatmap.algorithm.id)} v${escapeHtml(heatmap.algorithm.version)}</span></div></section>`;
  }

  function groupDashboardHtml(state) {
    if (state.groupStatus === 'loading' || state.groupStatus === 'idle') return stateCard('loading', tr('Загружаем групповую аналитику','Loading group analytics'), tr('Backend рассчитывает participant-weighted описательные статистики для snapshot.','Backend is returning participant-weighted descriptive statistics for the snapshot.'));
    if (state.groupStatus === 'error') return `<div style="min-height:260px;display:flex;align-items:center;justify-content:center;text-align:center;padding:25px;"><div><div style="font-size:12px;color:var(--bad);">${escapeHtml(state.groupError && state.groupError.message || '')}</div><button id="analyticsGroupRetry" class="quick-btn" type="button" style="margin-top:9px;">${tr('Повторить','Retry')}</button></div></div>`;
    const response = state.groupResponse;
    const data = response && response.data;
    if (!data || data.nParticipants === 0) return stateCard('empty', tr('Недостаточно групповых данных','Insufficient group data'), tr('В выбранных данных нет участников для расчёта.','The selection contains no participants for calculation.'));
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const aoiMetrics = metrics.filter(metric => String(metric.metricId).startsWith('aoi.'));
    const snapshot = response.snapshot;
    return `<div>
      ${reportIntro(tr('Группа', 'Group'), tr('Состав выборки', 'Sample composition'),
        tr('Сколько людей вошло в отчёт и как различаются их результаты.', 'Who is represented in the report and how their results vary.'),
        [[tr('Участники','Participants'), data.nParticipants], [tr('Сессии','Sessions'), data.nSessions],
         [tr('Наблюдения','Observations'), data.nObservations], [tr('Исключённые сессии','Excluded sessions'), (snapshot.excludedSessions || []).length]])}
      <div id="analyticsGroupDistribution"></div>
      <details class="ab-disclosure" id="analyticsParticipantRelation" hidden><summary>${tr('Связь двух показателей', 'Relationship between two metrics')}</summary><div></div></details>
      ${groupHeatmapHtml(state)}
      ${reportDisclosure(tr('Физиология и другие сигналы', 'Physiology and other signals'), passiveAnalyticsHtml(data, true, Boolean(snapshot.queryEcho?.filters?.blockIds?.length))
        + (data.physiologyCoverage?.entries?.length ? global.ResearcherPhysiologyExplorer?.groupHtml(tr) || '' : ''))}
      ${reportDisclosure(tr('Качество выборки и исключения', 'Selection quality and exclusions'), `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:9px;">${tr('Качество отдельных сигналов','Quality by signal')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;">${(data.qcByChannel||[]).map(channel=>`<article style="padding:10px;border:1px solid var(--stroke);border-radius:10px;"><div style="font-size:10px;font-weight:700;color:var(--text);">${escapeHtml(channelLabel(channel.channel))}</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:9px;"><span style="color:var(--good);">${statusLabel('valid')}: ${escapeHtml(channel.valid)}</span><span style="color:var(--warn);">${statusLabel('borderline')}: ${escapeHtml(channel.borderline)}</span><span style="color:var(--bad);">${statusLabel('invalid')}: ${escapeHtml(channel.invalid)}</span><span style="color:var(--muted);">${statusLabel('not_computed')}: ${escapeHtml(channel.notComputed)}</span></div></article>`).join('')}</div><details style="margin-top:10px;"><summary style="font-size:10px;font-weight:700;cursor:pointer;">${tr('Пропуски и причины исключения','Missingness and exclusion reasons')}</summary><div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:8px;">${(data.missingness||[]).map(item=>`<span style="padding:6px 8px;border-radius:8px;background:rgba(100,116,139,.08);font-size:9px;color:var(--muted);">${escapeHtml(reasonLabel(item.reasonCode))}: ${escapeHtml(item.count)}</span>`).join('')}</div>${(snapshot.excludedSessions||[]).map(item=>`<div style="font-size:9px;color:var(--muted);margin-top:6px;">${tr('Сессия','Session')} ${escapeHtml(item.sessionId)} · ${escapeHtml(reasonLabel(item.reasonCode))} · ${escapeHtml(item.channel?channelLabel(item.channel):'—')}</div>`).join('')}</details></section>`)}
      ${reportDisclosure(tr('Все групповые показатели', 'All group metrics'), `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:10px;">${tr('Описательные групповые показатели','Group descriptive metrics')}</div><div style="font-size:9px;color:var(--muted);margin:-5px 0 10px;">${tr('Точки — значения участников; рамка — IQR; тёмная линия — медиана.','Dots are participant values; the box is IQR; the dark line is the median.')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:10px;">${metrics.map(metric => groupMetricCardHtml(metric, reportLabels(state))).join('')}</div></section>`)}
      ${reportDisclosure(tr('Таблица областей интереса', 'Area-of-interest table'), `${aoiMetrics.length?`<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:9px;">${tr('AOI-таблица','AOI table')}</div><div style="overflow:auto;border:1px solid var(--stroke);border-radius:10px;"><table style="width:100%;min-width:720px;border-collapse:collapse;font-size:9px;"><thead><tr style="background:rgba(92,102,189,.05);color:var(--muted);"><th style="padding:8px;text-align:left;">${tr('Метрика','Metric')}</th><th>AOI</th><th>${tr('Медиана [IQR]','Median [IQR]')}</th><th>n/N</th><th>N ${tr('участников','participants')}</th><th>N ${tr('наблюдений','observations')}</th></tr></thead><tbody>${aoiMetrics.map(metric=>`<tr style="border-top:1px solid var(--stroke);"><td style="padding:8px;color:var(--text);font-weight:650;">${escapeHtml(metricLabel(metric.metricId))}</td><td style="text-align:center;">${escapeHtml(metric.scope&&metric.scope.aoiId||'—')}</td><td style="text-align:center;">${escapeHtml(groupMetricPrimary(metric))}</td><td style="text-align:center;">${metric.numerator!=null&&metric.denominator!=null?`${escapeHtml(metric.numerator)}/${escapeHtml(metric.denominator)}`:'—'}</td><td style="text-align:center;">${escapeHtml(metric.nParticipants)}</td><td style="text-align:center;">${escapeHtml(metric.nObservations)}</td></tr>`).join('')}</tbody></table></div></section>`:''}`)}
      ${reportProvenance(response, `<details style="padding:12px 18px;border-top:1px solid var(--stroke);"><summary style="font-size:10px;font-weight:700;cursor:pointer;">${tr('Технический состав и версии','Technical composition and versions')}</summary><div style="margin-top:8px;font-size:9px;color:var(--muted);">${(data.deviceCounts||[]).map(item=>`${escapeHtml(item.deviceClass)}: ${escapeHtml(item.participantCount)} ${tr('участников','participants')}, ${escapeHtml(item.sessionCount)} ${tr('сессий','sessions')}`).join(' · ')||'—'}<br>${Object.entries(snapshot.versions||{}).map(([key,value])=>`${escapeHtml(key)}=${escapeHtml(value==null?'—':value)}`).join(' · ')}</div></details>`)}
    </div>`;
  }

  function readinessCheckLabel(id) {
    const labels = {
      sample_size: ['Размер выборки', 'Sample size'],
      repeated_measures: ['Повторные измерения', 'Repeated measures'],
      channel_compatibility: ['Совместимость QC-каналов', 'QC channel compatibility'],
      version_compatibility: ['Совместимость версий', 'Version compatibility'],
      physiology_method_compatibility: ['Совместимость методов физиологии', 'Physiology method compatibility'],
      technical_confounding: ['Техническое смешение', 'Technical confounding']
    };
    const pair = labels[id];
    return pair ? pair[isEnglish() ? 1 : 0] : String(id || '').replace(/_/g, ' ');
  }

  function readinessTone(status) {
    if (status === 'available' || status === 'pass') return { color: 'var(--good)', bg: 'rgba(16,185,129,.09)', border: 'rgba(16,185,129,.25)' };
    if (status === 'confounded' || status === 'blocked') return { color: 'var(--bad)', bg: 'rgba(239,68,68,.08)', border: 'rgba(239,68,68,.24)' };
    if (status === 'insufficient_data' || status === 'warning') return { color: 'var(--warn)', bg: 'rgba(245,158,11,.09)', border: 'rgba(245,158,11,.25)' };
    return { color: 'var(--muted)', bg: 'rgba(100,116,139,.07)', border: 'var(--stroke)' };
  }

  function comparisonSideNames(spec, filterOptions) {
    if (spec?.design !== 'paired') return [tr('Группа A', 'Group A'), tr('Группа B', 'Group B')];
    const options = spec.axis === 'condition' ? filterOptions.conditions : filterOptions.blocks;
    return [spec.referenceId, spec.comparisonId].map(id =>
      localizedName(options.find(item => String(item.id) === String(id)), id || '—'));
  }

  function descriptiveComparisonHtml(response, filterOptions) {
    const data = response.data;
    const spec = response.snapshot?.queryEcho?.comparison || {};
    const sideNames = comparisonSideNames(spec, filterOptions);
    const unit = data.effectUnit === 'pct' ? tr('п.п.', 'pp') : data.effectUnit === 'bpm' ? tr('уд/мин', 'bpm')
      : data.effectUnit === 'breaths/min' ? tr('дых/мин', 'breaths/min') : tr('мс', 'ms');
    const number = (value, suffix = unit) => value == null ? tr('Нет данных', 'No data') : `${formatMetricNumber(value)} ${suffix}`;
    const rawUnit = data.effectUnit === 'pct' ? '%' : unit;
    const ci = data.estimateCi95;
    const ciAvailable = Number.isFinite(ci?.lower) && Number.isFinite(ci?.upper);
    const ciReason = data.warnings?.find(code => typeof code === 'string' && (code.startsWith('interval_') || code === 'physiology_comparison_descriptive_only'));
    const ciReasons = {
      interval_not_supported_for_accuracy: tr('ДИ для точности ответа пока не рассчитывается.', 'A CI is not yet computed for response accuracy.'),
      interval_requires_three_participants_per_side: tr('Для ДИ нужно не менее трёх полных пар или трёх участников в каждой группе.', 'A CI requires at least three complete pairs or three participants per group.'),
      interval_variability_unavailable: tr('ДИ не рассчитывается при отсутствии оценимого разброса.', 'A CI is not computed when variability cannot be estimated.'),
      physiology_comparison_descriptive_only: tr('Участники имеют равный вес. Повторные сессии усредняются внутри участника; в сравнении блоков используются только засчитанные попытки. Это описательное сравнение оценок.', 'Participants have equal weight. Repeated sessions are averaged within participants; block comparisons use accepted attempts only. This is a descriptive comparison of estimates.'),
    };
    const distributionRow = (label, stats, suffix) => {
      if (!stats || stats.median == null) return '';
      return `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(number(stats.median, suffix))}</td>
        <td>${escapeHtml(number(stats.q1, suffix))} – ${escapeHtml(number(stats.q3, suffix))}</td><td>${escapeHtml(number(stats.sd, suffix))}</td>
        <td>${escapeHtml(stats.nObservations ?? '—')}</td></tr>`;
    };
    return `<article id="analyticsDescriptiveComparison" style="padding:18px;">
      <h2 style="font-size:18px;margin:0;">${tr('Описательное сравнение', 'Descriptive comparison')} · ${escapeHtml(metricLabel(data.metricId))}</h2>
      <p style="font-size:12px;color:var(--muted);">${data.design === 'paired' ? tr('Одни и те же участники · только полные пары', 'Same participants · complete pairs only') : tr('Две независимые группы участников', 'Two independent participant groups')}</p>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;">${[
        [spec.design === 'paired' ? `A · ${sideNames[0]}` : sideNames[0], `${number(data.reference.mean, rawUnit)} · N=${data.reference.nParticipants}`],
        [spec.design === 'paired' ? `B · ${sideNames[1]}` : sideNames[1], `${number(data.comparison.mean, rawUnit)} · N=${data.comparison.nParticipants}`],
        ['B − A', number(data.effect)]
      ].map(([title, value]) => `<div style="padding:14px;border:1px solid var(--stroke);border-radius:10px;"><div style="font-size:12px;color:var(--muted);">${escapeHtml(title)}</div><strong style="font-size:19px;display:block;margin-top:8px;">${escapeHtml(value)}</strong></div>`).join('')}</div>
      <p style="font-size:12px;line-height:1.6;">${ciAvailable
        ? tr('Каждый участник имеет равный вес. 95% ДИ поисковый: предпосылки не проверены, p-value не рассчитывается.', 'Participants have equal weight. The 95% CI is exploratory: assumptions are unchecked and no p-value is computed.')
        : escapeHtml(ciReasons[ciReason] || tr('Каждый участник имеет равный вес. p-value и доверительные интервалы не рассчитывались.', 'Each participant has equal weight. P-values and confidence intervals were not computed.'))}</p>
      ${ciAvailable ? `<p class="ab-interval"><strong>${tr('95% ДИ', '95% CI')}:</strong> ${escapeHtml(number(ci.lower))} … ${escapeHtml(number(ci.upper))}
        · ${data.design === 'paired' ? tr('парный t-интервал', 'paired t interval') : tr('t-интервал Уэлча', 'Welch t interval')}</p>
        <details><summary>${tr('Что предполагает расчёт?', 'What does the calculation assume?')}</summary>
        <p>${tr('Участники независимы; распределение разностей в парах или значений внутри групп не должно быть сильно асимметричным при малом N. Критическое значение округляется по таблице NIST. Интервал не учитывает множественные сравнения.', 'Participants are independent; paired differences or values within groups should not be strongly skewed at small N. Critical values use the NIST table. The interval does not adjust for multiple comparisons.')}</p></details>` : ''}
      ${data.readiness !== 'available' ? `<p role="status">${tr('Недостаточно данных для обеих сторон. Отсутствующие результаты не заменяются нулями.', 'Insufficient data for both sides. Missing results are not replaced with zeros.')}</p>` : ''}
      <p style="font-size:12px;color:var(--muted);">${tr('Участники', 'Participants')}: ${escapeHtml(data.nParticipants)} · ${tr('Наблюдения', 'Observations')}: ${escapeHtml(data.nObservations)} · ${tr('Не вошли из-за неполных данных', 'Excluded for missing data')}: ${data.excludedParticipants.length}</p>
      ${data.unidentifiedSessionCount ? `<p role="status">${tr('Исключено сессий без идентификатора участника', 'Sessions excluded for missing participant ID')}: ${escapeHtml(data.unidentifiedSessionCount)}</p>` : ''}
      <div id="analyticsBlockComparison"></div>
      ${data.pairs.length ? `<details class="ab-stat-details"><summary>${tr('Таблица пар', 'Pair table')} (${data.pairs.length})</summary><div data-ab-pair-viz></div><div style="overflow:auto;"><table style="width:100%;font-size:12px;"><thead><tr><th>${tr('Участник', 'Participant')}</th><th>A</th><th>B</th><th>B − A</th></tr></thead><tbody>${data.pairs.map(pair => `<tr><td>${escapeHtml(pair.participantId)}</td><td>${escapeHtml(number(pair.reference, rawUnit))}</td><td>${escapeHtml(number(pair.comparison, rawUnit))}</td><td>${escapeHtml(number(pair.difference))}</td></tr>`).join('')}</tbody></table></div></details>` : ''}
      ${data.reference.q1 != null || data.comparison.q1 != null ? `<details class="ab-stat-details"><summary>${tr('Разброс и число наблюдений', 'Spread and observation counts')}</summary>
        <div style="overflow:auto;"><table><thead><tr><th>${tr('Сторона', 'Side')}</th><th>${tr('Медиана', 'Median')}</th><th>Q1 – Q3</th><th>SD</th><th>n</th></tr></thead>
        <tbody>${distributionRow('A', data.reference, rawUnit)}${distributionRow('B', data.comparison, rawUnit)}${distributionRow('B − A', data.pairedDifferences, unit)}</tbody></table></div>
        <p>${tr('Q1–Q3: средние 50% значений. SD: стандартное отклонение. n: измерения, не участники.', 'Q1–Q3: middle 50% of values. SD: sample standard deviation. n: observations, not participants.')}</p></details>` : ''}
      ${reportProvenance(response, `<p class="ab-provenance">${escapeHtml(data.formula)} · ${escapeHtml(data.modelVersion)}</p>`)}
    </article>`;
  }

  function comparisonDashboardHtml(state) {
    if (!state.query.comparisonId) return stateCard('empty', tr('Настройте сравнение','Configure a comparison'), tr('Выберите дизайн и две сравниваемые стороны выше.', 'Choose the design and two comparison sides above.'));
    if (!state.snapshot || state.dirty) return stateCard('empty', tr('Примените выборку','Apply the selection'), tr('Примените выборку, чтобы рассчитать сравнение.','Apply the selection to calculate the comparison.'));
    if (state.comparisonStatus === 'loading' || state.comparisonStatus === 'idle') return stateCard('loading', tr('Проверяем готовность сравнения','Checking comparison readiness'), tr('Проверяем выбранные данные.','Checking the selected data.'));
    if (state.comparisonStatus === 'error') return `<div style="min-height:260px;display:flex;align-items:center;justify-content:center;text-align:center;padding:25px;"><div><div style="font-size:12px;color:var(--bad);">${escapeHtml(state.comparisonError && state.comparisonError.message || '')}</div><button id="analyticsComparisonRetry" class="quick-btn" type="button" style="margin-top:9px;">${tr('Повторить','Retry')}</button></div></div>`;
    const response = state.comparisonResponse;
    const data = response && response.data;
    if (!data) return stateCard('empty', tr('Нет результата сравнения','No comparison result'), tr('Результат недоступен. Попробуйте обновить отчёт.','The result is unavailable. Try refreshing the report.'));
    if (data.modelId === 'descriptive-participant-difference') return descriptiveComparisonHtml(response, state.filterOptions);
    const tone = readinessTone(data.readiness);
    const checks = Array.isArray(data.readinessChecks) ? data.readinessChecks : [];
    const warnings = Array.isArray(data.warnings) ? data.warnings : [];
    const available = data.readiness === 'available';
    const ci = data.estimateCi95 || {};
    const comparisonName = localizedName(state.filterOptions.comparisons.find(item => String(item.id) === String(state.query.comparisonId)), state.query.comparisonId);
    const effect = available && data.effect != null ? `${data.effect > 0 ? '+' : ''}${formatMetricNumber(data.effect)} ${data.effectUnit === 'ms' ? tr('мс','ms') : data.effectUnit || ''}` : '—';
    const ciText = available && ci.lower != null && ci.upper != null ? `${formatMetricNumber(ci.lower)}–${formatMetricNumber(ci.upper)} ${data.effectUnit === 'ms' ? tr('мс','ms') : data.effectUnit || ''}` : '—';
    const snapshot = response.snapshot || {};
    const queryEcho = snapshot.queryEcho || {};
    const filters = queryEcho.filters || {};
    return `<div>
      <section style="padding:16px 18px;border-bottom:1px solid var(--stroke);">
        <div style="padding:13px 14px;border:1px solid ${tone.border};border-radius:12px;background:${tone.bg};color:${tone.color};display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap;"><div><div style="font-size:13px;font-weight:760;">${escapeHtml(statusLabel(data.readiness))}</div><div style="font-size:10px;line-height:1.5;margin-top:4px;">${data.reason ? escapeHtml(reasonLabel(data.reason)) : tr('Данные готовы для заранее настроенного сравнения.','Data are ready for the predefined comparison.')}</div></div><div style="font-size:10px;font-weight:700;">${escapeHtml(comparisonName)}</div></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;margin-top:10px;">${checks.map(check => { const checkTone = readinessTone(check.status); return `<article style="padding:10px;border:1px solid ${checkTone.border};border-radius:10px;background:${checkTone.bg};"><div style="font-size:10px;font-weight:700;color:var(--text);">${escapeHtml(readinessCheckLabel(check.id))}</div><div style="font-size:9px;color:${checkTone.color};margin-top:5px;">${escapeHtml(statusLabel(check.status))}${check.reason ? ` · ${escapeHtml(reasonLabel(check.reason))}` : ''}</div></article>`; }).join('')}</div>
      </section>
      ${available ? `<section style="padding:18px;border-bottom:1px solid var(--stroke);"><div style="font-size:10px;color:var(--muted);">${escapeHtml(metricLabel(data.metricId))} · ${escapeHtml(data.comparisonLevel || tr('сравниваемая группа','comparison group'))} − ${escapeHtml(data.referenceLevel || tr('референсная группа','reference group'))}</div><div style="font-size:32px;font-weight:790;color:var(--text);margin-top:7px;">${escapeHtml(effect)}</div><div style="font-size:12px;color:var(--muted);margin-top:4px;">95% CI: ${escapeHtml(ciText)} · ${escapeHtml(ci.method || '—')}</div><div style="display:flex;gap:9px;flex-wrap:wrap;margin-top:13px;font-size:10px;color:var(--muted);"><span style="padding:7px 9px;border:1px solid var(--stroke);border-radius:9px;">adjusted p = ${data.pValueAdjusted == null ? '—' : escapeHtml(formatMetricNumber(data.pValueAdjusted, 4))}</span><span style="padding:7px 9px;border:1px solid var(--stroke);border-radius:9px;">N ${tr('участников','participants')} = ${escapeHtml(data.nParticipants)}</span><span style="padding:7px 9px;border:1px solid var(--stroke);border-radius:9px;">N ${tr('наблюдений','observations')} = ${escapeHtml(data.nObservations)}</span></div></section>` : `<section style="padding:20px 18px;border-bottom:1px solid var(--stroke);text-align:center;"><div style="font-size:15px;font-weight:750;color:var(--text);">${tr('Расчёт эффекта заблокирован','Effect calculation is blocked')}</div><div style="font-size:11px;color:var(--muted);line-height:1.6;margin-top:6px;">${tr('Эффект, доверительный интервал и p-value не вычисляются и не заменяются нулями.','Effect, confidence interval, and p-value are not computed and are not replaced with zeros.')}</div></section>`}
      ${warnings.length ? `<section style="padding:13px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:10px;font-weight:700;color:var(--warn);">${tr('Предупреждения','Warnings')}</div>${warnings.map(item => `<div style="font-size:9px;color:var(--muted);margin-top:5px;">${escapeHtml(reasonLabel(item))}</div>`).join('')}</section>` : ''}
      <details style="padding:12px 18px;border-top:1px solid var(--stroke);"><summary style="font-size:10px;font-weight:700;cursor:pointer;">${tr('Модель, выборка и версии','Model, sample, and versions')}</summary><div style="margin-top:8px;font-size:9px;line-height:1.7;color:var(--muted);">${escapeHtml(data.modelId)} v${escapeHtml(data.modelVersion)} · ${escapeHtml(data.formula || '—')}<br>${tr('Коррекция','Adjustment')}: ${escapeHtml(data.adjustmentMethod || '—')} · QC: ${escapeHtml(filters.qcMode || '—')} · ${tr('каналы','channels')}: ${escapeHtml((filters.qcChannels || []).map(channelLabel).join(', ') || '—')}<br>${Object.entries(snapshot.versions || {}).map(([key,value]) => `${escapeHtml(key)}=${escapeHtml(value == null ? '—' : value)}`).join(' · ')}</div></details>
      <footer style="padding:10px 18px;border-top:1px solid var(--stroke);font-size:9px;color:var(--muted);">snapshot ${escapeHtml(snapshot.id || '—')} · ${escapeHtml(snapshot.datasetHash || '')} · contract ${escapeHtml(response.contractVersion)} · ${tr('сформировано','generated')} ${escapeHtml(formatDateTime(response.generatedAt))}</footer>
    </div>`;
  }

  function groupShellHtml(state) {
    const level = state.groupLevel;
    return `<div class="card" style="padding:0;overflow:hidden;">${level==='level-1'?groupDashboardHtml(state):comparisonDashboardHtml(state)}</div>`;
  }

  function dataQualityShellHtml(state) {
    if (state.summaryStatus === 'loading' || state.summaryStatus === 'idle') {
      return stateCard('loading', tr('Загружаем качество данных','Loading data quality'), tr('Получаем QC, технические параметры и причины исключения для зафиксированной сессии.','Fetching QC, technical details, and exclusion reasons for the fixed session.'));
    }
    if (state.summaryStatus === 'error') {
      return `<div class="card" style="min-height:260px;display:flex;align-items:center;justify-content:center;text-align:center;padding:28px;"><div><h2 style="font-size:16px;color:var(--text);margin:0;">${tr('Качество данных недоступно','Data quality is unavailable')}</h2><button id="analyticsSummaryRetry" class="quick-btn" type="button" style="margin:14px auto 0;">${tr('Повторить загрузку','Retry loading')}</button></div></div>`;
    }
    const response = state.summaryResponse;
    const data = response && response.data;
    if (!data || !data.session) {
      return stateCard('empty', tr('Нет данных о качестве','No quality data'), tr('Для этой сессии нет отчёта о качестве.','There is no quality report for this session.'));
    }
    const session = data.session;
    const quality = data.quality || {};
    const channels = Array.isArray(data.qcChannels) ? data.qcChannels : [];
    const exclusions = Array.isArray(data.exclusions) ? data.exclusions : [];
    const metrics = Array.isArray(data.metrics) ? data.metrics : [];
    const checks = Object.entries(quality.checks || {});
    const percentages = [
      ['faceVisible', tr('Лицо обнаружено','Face detected')],
      ['faceOk', tr('Лицо полностью видно','Face fully visible')],
      ['poseOk', tr('Положение головы','Head position')],
      ['illuminationOk', tr('Освещение','Lighting')],
      ['eyesOpen', tr('Глаза доступны','Eyes available')],
      ['gazeValid', tr('Доступный сигнал взгляда','Available gaze signal')],
      ['gazeOnScreen', tr('Взгляд на экране','Gaze on screen')],
      ['lowFps', tr('Кадры с низким FPS','Low-FPS frames')]
    ].filter(([key]) => Number.isFinite(quality.percentages?.[key]));
    const duration = Number.isFinite(quality.durationMs)
      ? `${Math.round(Number(quality.durationMs) / 1000)} ${tr('с','s')}`
      : tr('Нет данных','No data');
    const overview = [
      [tr('QC условий записи','Recording-condition QC'), statusLabel(quality.status)],
      [tr('QC-оценка','QC score'), Number.isFinite(quality.score) ? `${quality.score}%` : tr('Нет данных','No data')],
      [tr('Пройдено проверок','Checks passed'), quality.passedChecks != null && quality.totalChecks != null ? `${quality.passedChecks}/${quality.totalChecks}` : tr('Нет данных','No data')],
      [tr('Длительность','Duration'), duration]
    ];
    return `<div class="card" style="padding:0;overflow:hidden;">
      ${reportIntro(tr('Качество данных', 'Data quality'), tr('Какие данные пригодны для отчёта?', 'Which data are usable in the report?'),
        tr('Условия записи и качество отдельных каналов оцениваются раздельно.', 'Recording conditions and individual channels are assessed separately.'),
        [overview[0], overview[2], overview[3]])}
      ${gazeSpatialNoticeHtml(state)}
      ${measurementNoticeHtml(data.qualityAssessment)}
      <div id="analyticsChannelQuality"></div>
      ${(quality.failReasons || []).length ? `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);">${tr('Что требует внимания','What needs attention')}</div>${quality.failReasons.map(reason => `<div style="margin-top:7px;padding:9px 10px;border-radius:9px;background:rgba(245,158,11,.08);color:var(--text);font-size:10px;line-height:1.45;">${escapeHtml(reasonLabel(reason))}</div>`).join('')}</section>` : ''}
      ${reportDisclosure(tr('Покрытие, проверки и ограничения', 'Coverage, checks and limitations'), `
        ${measurementStatusHtml(data, state)}
        <section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:9px;">${overview.map(([label,value], index) => `<article style="padding:12px;border:1px solid var(--stroke);border-radius:11px;background:${index === 0 ? qcTone(quality.status).bg : 'rgba(100,116,139,.04)'};"><div style="font-size:8px;color:var(--muted);text-transform:uppercase;">${escapeHtml(label)}</div><div style="font-size:18px;font-weight:770;color:${index === 0 ? qcTone(quality.status).color : 'var(--text)'};margin-top:5px;">${escapeHtml(value)}</div></article>`).join('')}</div></section>
        ${percentages.length ? `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:10px;">${tr('Доля качественных кадров','Share of quality frames')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:8px;">${percentages.map(([key,label]) => { const value = Number(quality.percentages[key]); const inverse = key === 'lowFps'; const good = inverse ? value <= 5 : value >= 80; return `<article style="padding:10px;border:1px solid var(--stroke);border-radius:10px;"><div style="display:flex;justify-content:space-between;gap:8px;font-size:9px;color:var(--muted);"><span>${escapeHtml(label)}</span><strong style="color:${good ? 'var(--good)' : 'var(--warn)'};">${escapeHtml(value)}%</strong></div><div style="height:6px;border-radius:999px;background:rgba(100,116,139,.12);margin-top:7px;overflow:hidden;"><span style="display:block;height:100%;width:${Math.max(0,Math.min(100,value))}%;background:${good ? 'var(--good)' : 'var(--warn)'};"></span></div></article>`; }).join('')}</div></section>` : ''}
        ${checks.length ? `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:10px;">${tr('Проверки условий записи','Recording-condition checks')}</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;">${checks.map(([key,passed]) => `<div style="padding:9px 10px;border:1px solid var(--stroke);border-radius:9px;display:flex;justify-content:space-between;gap:9px;align-items:center;"><span style="font-size:9px;color:var(--text);">${escapeHtml(qualityCheckLabel(key))}</span><strong style="font-size:9px;color:${passed ? 'var(--good)' : 'var(--warn)'};">${passed ? tr('Пройдено','Passed') : tr('Требует внимания','Needs attention')}</strong></div>`).join('')}</div></section>` : ''}`)}
      ${reportDisclosure(tr('Пробы и причины исключений', 'Trials and exclusion reasons'), `${exclusions.length ? `<section style="padding:15px 18px;border-bottom:1px solid var(--stroke);"><div style="font-size:13px;font-weight:750;color:var(--text);margin-bottom:9px;">${tr('Исключённые пробы','Excluded trials')} (${exclusions.length})</div><div style="border:1px solid var(--stroke);border-radius:10px;overflow:hidden;">${exclusionRowsHtml(exclusions)}</div></section>` : ''}`)}
      ${reportProvenance(response, technicalDetailsHtml(session))}
    </div>`;
  }

  function roadmapShellHtml(tab) {
    const title = tr('Связанность','Connectedness');
    const text = tr('Модуль связанности зарезервирован в roadmap и не показывает условных или демонстрационных коэффициентов.','The connectedness module is reserved in the roadmap and does not show placeholder or demo coefficients.');
    return `<div class="card" style="min-height:310px;display:flex;align-items:center;justify-content:center;text-align:center;padding:28px;"><div style="max-width:520px;"><h2 style="font-size:16px;color:var(--text);margin:0;">${title}</h2><p style="font-size:12px;line-height:1.6;color:var(--muted);margin:9px 0 0;">${text}</p><span style="display:inline-block;margin-top:14px;padding:5px 9px;border-radius:999px;background:rgba(245,158,11,.10);color:var(--warn);font-size:10px;font-weight:750;">ROADMAP</span></div></div>`;
  }

  function heatmapColor(value) {
    const t = Math.max(0, Math.min(1, value));
    if (t < 0.33) {
      const p = t / 0.33;
      return [Math.round(37 + 10 * p), Math.round(99 + 120 * p), Math.round(235 - 140 * p), Math.round(210 * Math.pow(t, .65))];
    }
    if (t < 0.66) {
      const p = (t - 0.33) / 0.33;
      return [Math.round(47 + 198 * p), Math.round(219 - 61 * p), Math.round(95 - 84 * p), Math.round(210 * Math.pow(t, .65))];
    }
    const p = (t - 0.66) / 0.34;
    return [Math.round(245 - 6 * p), Math.round(158 - 90 * p), Math.round(11 + 57 * p), Math.round(210 * Math.pow(t, .65))];
  }

  function drawHeatmapCanvas(canvas) {
    let data = null;
    if (canvas && canvas.dataset.heatmapKind === 'group') {
      data = store.state.groupHeatmapResponse && store.state.groupHeatmapResponse.data;
    } else if (canvas && canvas.dataset.heatmapKind === 'session-list') {
      const index = Number.parseInt(canvas.dataset.visualIndex, 10);
      data = store.state.visualResponse?.data?.contexts?.[index]?.heatmap || null;
    } else {
      data = store.state.heatmapResponse && store.state.heatmapResponse.data;
    }
    const grid = data && data.grid;
    if (!canvas || !grid || !grid.width || !grid.height || !Array.isArray(grid.values) || grid.values.length !== grid.width * grid.height) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(2, global.devicePixelRatio || 1);
    const previous = heatmapPaintState.get(canvas);
    if (previous?.data === data && previous.grid === grid && previous.width === rect.width
      && previous.height === rect.height && previous.dpr === dpr) return;
    heatmapPaintState.set(canvas, { data, grid, width: rect.width, height: rect.height, dpr });
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    const source = global.document.createElement('canvas');
    source.width = grid.width;
    source.height = grid.height;
    const sourceContext = source.getContext('2d');
    const pixels = sourceContext.createImageData(grid.width, grid.height);
    const max = Number(grid.maxValue) || 1;
    grid.values.forEach((value, index) => {
      const color = heatmapColor(Number(value) / max);
      pixels.data[index * 4] = color[0];
      pixels.data[index * 4 + 1] = color[1];
      pixels.data[index * 4 + 2] = color[2];
      pixels.data[index * 4 + 3] = color[3];
    });
    sourceContext.putImageData(pixels, 0, 0);
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
  }

  function bindHeatmapCanvases(root) {
    root.querySelectorAll('.analytics-stimulus-retry').forEach(button => {
      if (boundStimulusRetries.has(button)) return;
      boundStimulusRetries.add(button);
      button.addEventListener('click', () => {
        if (store.state.query.mode === 'group') store.loadGroupHeatmap();
        else store.loadVisualAnalytics();
      });
    });
    root.querySelectorAll('.analytics-stimulus-media').forEach(image => {
      if (boundStimulusMedia.has(image)) return;
      boundStimulusMedia.add(image);
      let readinessTimeout;
      const showFallback = () => {
        clearTimeout(readinessTimeout);
        if (!image.isConnected) return;
        const objectUrl = image.currentSrc || image.src;
        const source = stimulusMediaSources.get(objectUrl);
        if (source) {
          stimulusMediaCache.delete(source);
          stimulusMediaSources.delete(objectUrl);
          URL.revokeObjectURL(objectUrl);
        }
        image.style.display = 'none';
        const fallback = image.parentElement?.querySelector('.analytics-stimulus-fallback');
        if (fallback) fallback.style.display = 'flex';
      };
      image.addEventListener('error', showFallback, { once: true });
      if (image.tagName === 'IMG' && image.complete && !image.naturalWidth) showFallback();
      if (image.tagName === 'VIDEO' && image.readyState < 2) {
        image.addEventListener('loadeddata', () => clearTimeout(readinessTimeout), { once: true });
        readinessTimeout = setTimeout(showFallback, 15000);
        image.load();
      }
    });
    root.querySelectorAll('.analytics-heatmap-canvas').forEach(canvas => {
      drawHeatmapCanvas(canvas);
      if (typeof global.ResizeObserver === 'function' && !observedHeatmapCanvases.has(canvas)) {
        observedHeatmapCanvases.add(canvas);
        const observer = new global.ResizeObserver(() => {
          if (!canvas.isConnected) return observer.disconnect();
          drawHeatmapCanvas(canvas);
        });
        observer.observe(canvas);
      }
    });
  }

  function AnalyticsProductionView(sub) {
    const demoEnabled = global.__EMOCOG_ANALYTICS_DEMO__ === true
      || new URLSearchParams(global.location && global.location.search || '').get('analyticsDemo') === '1';
    if (demoEnabled && typeof legacyAnalyticsView === 'function') {
      return legacyAnalyticsView(sub);
    }
    const activeTab = TABS.some(tab => tab.id === sub) ? sub : 'session-card';
    const intendedMode = activeTab === 'group-comparison' ? 'group' : 'session';
    if (store.state.query.mode !== intendedMode) {
      store.state.query.mode = intendedMode;
      store.state.dirty = true;
      store.persist();
    }
    const pageTitle = global.document.getElementById('pageTitle');
    if (pageTitle) pageTitle.textContent = tr('Аналитика исследования','Research analytics');
    if (typeof global.setChips === 'function') global.setChips([]);

    const wrapper = global.document.createElement('div');
    wrapper.className = 'ab-workspace';
    wrapper.style.cssText = 'display:flex;flex-direction:column;min-height:100%;margin:-20px;';
    wrapper.innerHTML = `<nav class="analytics-tabs" aria-label="${tr('Разделы аналитики','Analytics sections')}" role="tablist">${TABS.map(tab => `<button type="button" role="tab" aria-selected="${tab.id === activeTab}" class="analytics-tab ${tab.id === activeTab ? 'active' : ''}" data-tab="${tab.id}" style="border:0;background:transparent;">${tr(tab.ru, tab.en)}</button>`).join('')}</nav><main id="analyticsProductionBody" class="analytics-view-body" style="display:flex;flex-direction:column;gap:12px;"></main>`;
    const body = wrapper.querySelector('#analyticsProductionBody');
    const visualizations = global.WecogAnalyticsVisualizations?.workspace(tr);
    body.__chartManifest = () => visualizations?.manifest() || [];
    let unsubscribe = null;
    let physiologyProfile = 'all';
    let pdfInProgress = false;
    let explorerHost = null;
    let explorerContext = null;
    let renderedGeneration = stimulusMediaGeneration;
    const renderedMarkup = new WeakMap();
    const mountedDashboards = new WeakMap();
    const viewportKey = 'emocog_analytics_viewport_v1';
    let reloadViewport = null;

    function viewportFingerprint() {
      let account = global.WecogStaffSession?.getAccountId();
      if (!account) {
        try { account = JSON.parse(selectedStored('emocog_api_user') || 'null')?.id; } catch (_) {}
      }
      if (!account && global.EmocogAnalyticsPreviewFixture) account = 'local-preview';
      return account ? JSON.stringify([String(account), global.location.pathname, global.location.search,
        activeTab, isEnglish(), store.state.query, store.state.groupLevel]) : null;
    }

    try {
      const saved = JSON.parse(global.sessionStorage.getItem(viewportKey) || 'null');
      // Some engines report a reload of an SPA route as a new navigation.
      if (saved && (!saved.url || saved.url === global.location.href)
        && Date.now() - saved.at < 30 * 60 * 1000 && Array.isArray(saved.scrolls)) reloadViewport = saved;
    } catch (_) {}

    saveAnalyticsViewport = () => {
      if (!body.isConnected || store.state.status !== 'ready' || !hasAuth()) return;
      const fingerprint = viewportFingerprint();
      if (!fingerprint) return;
      const scrolls = [];
      for (let node = body.parentElement; node; node = node.parentElement) {
        if (!node.scrollTop && !node.scrollLeft && node !== global.document.scrollingElement) continue;
        const path = [];
        let anchor = node;
        while (anchor !== global.document.documentElement && !anchor.id) {
          path.unshift([Array.prototype.indexOf.call(anchor.parentElement.children, anchor), anchor.tagName]);
          anchor = anchor.parentElement;
        }
        scrolls.push({ id: anchor.id, path, top: node.scrollTop, left: node.scrollLeft });
      }
      const active = global.document.activeElement;
      try {
        global.sessionStorage.setItem(viewportKey, JSON.stringify({ fingerprint, url: global.location.href, datasetHash: store.state.snapshot?.datasetHash, at: Date.now(), scrolls,
          controls: [...body.querySelectorAll('.ab-dashboard select[id]')].slice(0, 48).map(node => ({ id: node.id, value: node.value })),
          focusId: body.contains(active) ? active.id : '' }));
      } catch (_) {}
    };

    function restoreReloadViewport() {
      if (!reloadViewport || store.state.status !== 'ready' || store.state.dirty || !store.state.snapshot) return;
      if (body.querySelector('#analyticsExplorer .ax-loading')) return;
      const required = activeTab === 'group-comparison'
        ? (store.state.groupLevel === 'level-2' ? store.state.comparisonStatus : store.state.groupStatus)
        : store.state.summaryStatus;
      if (required !== 'ready') return;
      const saved = reloadViewport;
      reloadViewport = null;
      try { global.sessionStorage.removeItem(viewportKey); } catch (_) {}
      if (saved.fingerprint !== viewportFingerprint() || (saved.datasetHash && saved.datasetHash !== store.state.snapshot.datasetHash)) return;
      for (const control of (saved.controls || []).slice(0, 48)) {
        if (!/^ab[A-Za-z]{1,60}$/.test(control.id) || typeof control.value !== 'string' || control.value.length > 1024) continue;
        const select = global.document.getElementById(control.id);
        if (body.contains(select) && select.tagName === 'SELECT' && [...select.options].some(option => option.value === control.value) && select.value !== control.value) {
          select.value = control.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      if (saved.focusId && global.document.activeElement === global.document.body) {
        const focus = global.document.getElementById(saved.focusId);
        if (body.contains(focus) && !focus.disabled) focus.focus({ preventScroll: true });
      }
      for (const position of saved.scrolls.slice(0, 20)) {
        let node = position.id ? global.document.getElementById(position.id) : global.document.documentElement;
        for (const [index, tag] of position.path || []) {
          node = node?.children[index];
          if (node?.tagName !== tag) { node = null; break; }
        }
        if (node?.contains(body) && Number.isFinite(position.left) && Number.isFinite(position.top)) {
          node.scrollTo({ left: position.left, top: position.top, behavior: 'instant' });
        }
      }
    }

    cancelAnalyticsViewportRestore = event => {
      if (!body.isConnected || !event.isTrusted) return;
      if (event.target.closest?.('#analyticsApplyFilters') && !['input', 'change', 'wheel', 'touchstart'].includes(event.type)) return;
      reloadViewport = null;
      try { global.sessionStorage.removeItem(viewportKey); } catch (_) {}
    };
    function updatePdfReady() {
      const button = body.querySelector('#analyticsPdfDownload');
      const explorer = body.querySelector('#analyticsExplorer');
      if (!button) return;
      button.hidden = Boolean(explorer?.querySelector('[data-export=pdf]'));
      button.disabled = pdfInProgress || button.dataset.legacyReady !== 'true' || Boolean(explorer
        && (explorer.__analyticsPdfPending || (!explorer.__analyticsPdfSource && !explorer.querySelector('.ax-unready'))));
      const visibleButton = explorer?.querySelector('[data-export=pdf]');
      if (visibleButton) visibleButton.disabled = button.disabled;
    }
    body.addEventListener('wecog:analytics-rendered', () => { restoreReloadViewport(); updatePdfReady(); });

    function mountDashboard(host, data, paint) {
      if (!host) return;
      const previous = mountedDashboards.get(host);
      const en = isEnglish();
      if (previous && previous.data === data && previous.en === en && previous.generation === stimulusMediaGeneration
        && previous.snapshot === store.state.snapshot) return;
      paint();
      global.WecogAnalyticsVisualizations?.zoomWithin(host, tr);
      mountedDashboards.set(host, { data, en, generation: stimulusMediaGeneration, snapshot: store.state.snapshot });
    }
    body.addEventListener('click', async event => {
      const button = event.target.closest('[data-ab-save-chart]');
      if (!button || button.disabled) return;
      const state = store.state;
      const snapshot = state.snapshot;
      const generation = stimulusMediaGeneration;
      const card = button.closest('.ab-card');
      const chart = card?.querySelector('svg.ab-chart');
      const status = card?.querySelector('.ab-chart-status');
      if (!snapshot || state.dirty || !chart || !status) return;
      button.disabled = true;
      status.textContent = tr('Готовим изображение…', 'Preparing image…');
      try {
        const result = await api.exportSnapshot(state, 'json', 'summary');
        validateExportBundle(JSON.parse(await result.blob.text()), state);
        const stillCurrent = () => chart.isConnected && !store.state.dirty && store.state.snapshot === snapshot && generation === stimulusMediaGeneration;
        if (!stillCurrent()) return;
        const png = await global.EmocogAnalyticsPdf.chartImage(chart, Boolean(global.EmocogAnalyticsPreviewFixture));
        if (!stillCurrent()) return;
        triggerDownload(png, card.dataset.vizId
          ? `wecog-${isEnglish() ? 'chart' : 'график'}-${card.dataset.vizId}.png` : exportFilename(state, 'png'));
        status.textContent = tr('График скачан', 'Chart downloaded');
      } catch (_) {
        if (status.isConnected) status.textContent = tr('Не удалось скачать график. Проверьте доступ к экспорту.', 'Chart download failed. Check export permissions.');
      } finally {
        button.disabled = false;
      }
    });

    function renderState(state) {
      if (!body.isConnected) {
        if (unsubscribe) unsubscribe();
        return;
      }
      const restoreViewport = global.EmocogBlockDashboard?.viewportState(body);
      const content = global.document.createElement('div');
      visualizations?.reset(!state.dirty ? state.snapshot : null);
      const refinement = body.querySelector('#analyticsRefinement');
      if (refinement) state.refinementOpen = refinement.open;
      if (typeof global.setChips === 'function') {
        const statusLabel = global.EmocogAnalyticsPreviewFixture
          ? (state.query.mode === 'group' ? tr('Предпросмотр · 12 участников','Preview · 12 participants') : tr('Предпросмотр · 1 сессия','Preview · 1 session'))
          : (state.status === 'ready' ? null : tr('Данные не загружены','Data not loaded'));
        global.setChips(statusLabel ? [statusLabel] : []);
      }
      if (state.status === 'unauthorized') {
        content.innerHTML = stateCard('unauthorized', tr('Нужна авторизация исследователя','Researcher sign-in required'), tr('Без API production-аналитика не показывает числа и не переключается на демонстрационные данные. Войдите в систему и повторите запрос.','Without the API, production analytics shows no numbers and never falls back to demo data. Sign in and retry.'), tr('Повторить проверку','Retry'));
        if (canOfferLocalPreview()) {
          content.querySelector('#analyticsStateAction')?.insertAdjacentHTML('afterend', `<a href="${escapeHtml(localPreviewUrl())}" style="display:block;width:max-content;margin:9px auto 0;color:var(--accent);font-size:11px;font-weight:650;text-decoration:none;">${tr('Посмотреть preview с одной сессией','View one-session preview')}</a>`);
        }
      } else if (state.status === 'loading' || state.status === 'idle') {
        content.innerHTML = stateCard('loading', tr('Загружаем выборку','Loading selection'), tr('Получаем проекты, протоколы и сессии из API. Демонстрационные значения в этот момент не отображаются.','Fetching projects, protocols, and sessions from the API. No demo values are displayed while loading.'));
      } else if (state.status === 'error') {
        content.innerHTML = stateCard('error', tr('Не удалось загрузить аналитику','Analytics could not be loaded'), `${tr('Ответ API:','API response:')} ${escapeHtml(state.error && state.error.message || tr('неизвестная ошибка','unknown error'))}. ${tr('Старые данные не отображаются.','Stale data is not displayed.')}`, tr('Повторить','Retry'));
      } else {
        content.innerHTML = filtersHtml(state);
        content.insertAdjacentHTML('beforeend', previewBannerHtml(state));
        if (state.status === 'empty') {
          const title = state.emptyKind === 'projects' ? tr('Нет доступных проектов','No projects available') : tr('По выбранным фильтрам нет сессий','No sessions match the filters');
          const description = state.emptyKind === 'projects' ? tr('Создайте проект или попросите предоставить к нему доступ.','Create a project or request access to one.') : tr('Это состояние «нет данных», а не нулевой результат. Измените протокол или QC-фильтр.','This is a no-data state, not a zero result. Change the protocol or QC filter.');
          content.insertAdjacentHTML('beforeend', stateCard('empty', title, description));
        } else if (!state.snapshot || state.dirty) {
          content.insertAdjacentHTML('beforeend', stateCard('empty', tr('Примените фильтры','Apply the filters'), tr('Нажмите «Применить», чтобы обновить графики и статистику.','Select Apply to update the charts and statistics.')));
        } else if (activeTab === 'session-card') {
          content.insertAdjacentHTML('beforeend', sessionShellHtml(state));
        } else if (activeTab === 'group-comparison') {
          content.insertAdjacentHTML('beforeend', groupShellHtml(state));
        } else if (activeTab === 'data-quality') {
          content.insertAdjacentHTML('beforeend', dataQualityShellHtml(state));
        } else {
          if (state.summaryStatus === 'loading' || state.summaryStatus === 'idle') {
            content.insertAdjacentHTML('beforeend', stateCard('loading', tr('Загружаем связанность','Loading connectedness'), tr('Загружаем пробы выбранной сессии.','Loading trials from the selected session.')));
          } else if (state.summaryStatus === 'error') {
            content.insertAdjacentHTML('beforeend', stateCard('error', tr('Не удалось загрузить связанность','Could not load connectedness'), tr('Старые результаты скрыты. Повторите применение выборки.','Stale results are hidden. Apply the selection again.')));
          } else {
            const connectednessHost = global.document.createElement('div');
            connectednessHost.id = 'analyticsConnectedness';
            content.appendChild(connectednessHost);
          }
        }
      }
      if (state.status === 'ready' && state.snapshot && !state.dirty) {
        if (global.WecogAnalyticsExplorer && !global.EmocogAnalyticsPreviewFixture) {
          const explorer = global.document.createElement('section');
          explorer.id = 'analyticsExplorer';
          content.firstElementChild?.insertAdjacentElement('afterend', explorer);
        }
        if (visualizations) content.insertAdjacentHTML('beforeend', '<section class="ax-viz-collection" hidden></section>');
        const requiredStatus = activeTab === 'group-comparison'
          ? (state.groupLevel === 'level-2' ? state.comparisonStatus : state.groupStatus)
          : state.summaryStatus;
        const graphicsBusy = activeTab === 'session-card' ? state.visualStatus === 'loading'
          : activeTab === 'group-comparison' && (state.groupHeatmapStatus === 'loading' || state.comparisonStatus === 'loading');
        const ready = requiredStatus === 'ready' && !graphicsBusy;
        content.firstElementChild?.insertAdjacentHTML('beforeend', `<div class="ab-report-tools"><button id="analyticsPdfDownload" type="button" class="quick-btn" data-legacy-ready="${ready}" ${!ready || pdfInProgress ? 'disabled' : ''}>${tr('Скачать PDF','Download PDF')}</button><span id="analyticsPdfStatus" role="status"></span>${analyticsGlossaryHtml()}</div>`);
      }
      const nextExplorerContext = [state.snapshot, state.snapshot?.datasetHash, stimulusMediaGeneration, isEnglish()];
      const reuseExplorer = explorerHost && explorerContext?.every((value, index) => value === nextExplorerContext[index]);
      const previous = [...body.children];
      const inserted = [];
      // Compare the generated shell, not the interactive DOM modified by dashboards.
      const next = [...content.children].map((node, index) => {
        if (node.id === 'analyticsExplorer') {
          if (reuseExplorer) return explorerHost;
          inserted.push(node);
          return node;
        }
        const markup = node.outerHTML;
        if (renderedGeneration === stimulusMediaGeneration && renderedMarkup.get(previous[index]) === markup) return previous[index];
        renderedMarkup.set(node, markup);
        inserted.push(node);
        return node;
      });
      const retained = new Set(next);
      for (const node of previous) {
        if (!retained.has(node)) node.remove();
      }
      for (const [index, node] of next.entries()) {
        if (body.children[index] !== node) body.insertBefore(node, body.children[index] || null);
      }
      visualizations?.mount(body.querySelector('.ax-viz-collection'));
      renderedGeneration = stimulusMediaGeneration;
      const nextExplorer = body.querySelector('#analyticsExplorer');
      if (nextExplorer !== explorerHost) {
        body.__analyticsPdfSource = null;
        explorerHost = nextExplorer;
        explorerContext = nextExplorer ? nextExplorerContext : null;
        if (nextExplorer) global.WecogAnalyticsExplorer.mount(nextExplorer, state, { en: isEnglish(), tab: activeTab, labels: reportLabels(state), visualizations });
      }
      if (!state.snapshot || state.dirty || state.status !== 'ready') body.__analyticsPdfSource = null;
      if (state.status === 'unauthorized' || state.status === 'error') reloadViewport = null;
      const dashboard = global.EmocogBlockDashboard;
      const connectednessHost = body.querySelector('#analyticsConnectedness');
      mountDashboard(connectednessHost, state.summaryResponse, () => global.EmocogConnectedness.render(connectednessHost, state.summaryResponse, isEnglish(), reportLabels(state)));
      const sessionHost = body.querySelector('#analyticsSessionBlocks');
      const comparisonHost = body.querySelector('#analyticsBlockComparison');
      const qualityHost = body.querySelector('#analyticsChannelQuality');
      const groupHost = body.querySelector('#analyticsGroupDistribution');
      const relationHost = body.querySelector('#analyticsParticipantRelation');
      const rtHost = body.querySelector('#analyticsRtDistribution');
      mountDashboard(sessionHost, state.summaryResponse, () => dashboard?.session(sessionHost, state.summaryResponse.data, {
        en: isEnglish(), labels: reportLabels(state), visualizations,
        hasAoiFilter: Boolean(state.snapshot.queryEcho?.filters?.aoiIds?.length),
      }));
      mountDashboard(comparisonHost, state.comparisonResponse, () => dashboard?.comparison(comparisonHost, state.comparisonResponse.data, {
        en: isEnglish(), metric: metricLabel(state.comparisonResponse.data.metricId), labels: reportLabels(state),
        sideNames: comparisonSideNames(state.comparisonResponse.snapshot?.queryEcho?.comparison, state.filterOptions),
      }));
      const pairChart = body.querySelector('[data-ab-pair-viz]');
      mountDashboard(pairChart, state.comparisonResponse, () => {
        const data = state.comparisonResponse.data;
        const unit = ({ pct: '%', bpm: tr('уд/мин', 'bpm'), 'breaths/min': tr('дых/мин', 'breaths/min') })[data.effectUnit] || tr('мс', 'ms');
        visualizations?.attachTable(pairChart, { title: metricLabel(data.metricId), en: isEnglish(),
          columns: [['A', 'reference', unit], ['B', 'comparison', unit], ['B − A', 'difference', data.effectUnit === 'pct' ? tr('п.п.', 'pp') : unit]]
            .map(([label, key, unit]) => ({ label, unit, values: data.pairs.map(pair => pair[key]) })) });
      });
      mountDashboard(qualityHost, state.summaryResponse, () => dashboard?.quality(qualityHost, state.summaryResponse.data, {
        en: isEnglish(), channelLabel, reasonLabel, statusLabel,
      }));
      const groupOptions = { en: isEnglish(), metricLabel, labels: reportLabels(state), visualizations,
        unitLabel: unit => ({ pct: '%', ms: tr('мс', 'ms'), bpm: tr('уд/мин', 'bpm'), 'breaths/min': tr('дых/мин', 'breaths/min'), count: '', boolean: '' })[unit] ?? unit ?? '',
      };
      mountDashboard(groupHost, state.groupResponse, () => dashboard?.group(groupHost, state.groupResponse.data, groupOptions));
      if (relationHost && dashboard) {
        mountDashboard(relationHost.lastElementChild, state.groupResponse, () => dashboard.participantRelation(relationHost.lastElementChild, state.groupResponse.data, groupOptions));
        relationHost.hidden = !relationHost.lastElementChild.firstElementChild;
      }
      if (rtHost && !state.snapshot.queryEcho?.filters?.aoiIds?.length) mountDashboard(rtHost, state.summaryResponse, () => dashboard?.rtDistribution(rtHost,
        state.summaryResponse.data.connectedness, { en: isEnglish() }));
      inserted.forEach(node => bindBodyEvents(node));
      restoreViewport?.();
      restoreReloadViewport();
      updatePdfReady();
      global.requestAnimationFrame(() => { if (body.isConnected) bindHeatmapCanvases(body); });
    }

    function bindBodyEvents(root) {
      const query = selector => root.matches(selector) ? root : root.querySelector(selector);
      const queryAll = selector => [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)];
      const sessionPhysiology = store.state.summaryResponse?.data;
      const explorer = global.ResearcherPhysiologyExplorer;
      const options = { tr, escapeHtml, formatMetricNumber, triggerDownload, initial: physiologyProfile };
      const updateTable = bindHeartRateConfidence(query('[data-hr-confidence]'), sessionPhysiology?.physiologyIntervals,
        physiologyProfile, value => { physiologyProfile = value; updateExplorer?.(value); });
      const updateExplorer = explorer?.bind(query('[data-physio-explorer]'), sessionPhysiology, {
        ...options, changeProfile: value => { physiologyProfile = value; updateTable?.(value); }
      });
      bindRespirationPoints(query('[data-respiration-points]'), sessionPhysiology?.physiologyIntervals);
      const groupPhysiology = query('[data-hr-group-profile]');
      if (groupPhysiology) {
        const updateMatrix = explorer?.bindGroup(query('[data-physio-matrix]'), store.state.groupResponse?.data?.physiologyCoverage, {
          ...options, blockName: id => localizedName(store.state.filterOptions?.blocks?.find(item => String(item.id) === id), id)
        });
        groupPhysiology.value = physiologyProfile;
        const cards = groupPhysiology.closest('#analyticsPassiveSignals').querySelectorAll('[data-hr-group-card]');
        const update = () => {
          physiologyProfile = groupPhysiology.value;
          cards.forEach(card => { card.hidden = card.dataset.hrGroupCard !== physiologyProfile; });
          updateMatrix?.(physiologyProfile);
        };
        groupPhysiology.addEventListener('change', update);
        update();
      }
      query('#analyticsGlossarySearch')?.addEventListener('input', event => {
        const search = event.target;
        const term = search.value.trim().toLowerCase();
        const glossary = search.closest('details');
        let matches = 0;
        for (const row of glossary.querySelectorAll('dl > div')) {
          row.hidden = !row.textContent.toLowerCase().includes(term);
          if (!row.hidden) matches++;
        }
        glossary.querySelector('#analyticsGlossaryEmpty').hidden = matches > 0;
      });
      query('#analyticsPdfDownload')?.addEventListener('click', async event => {
        if (pdfInProgress) return;
        const state = store.state;
        const snapshot = state.snapshot;
        const generation = stimulusMediaGeneration;
        const snapshotId = snapshot?.id;
        const button = event.currentTarget;
        const status = query('#analyticsPdfStatus');
        const en = isEnglish();
        const controls = JSON.stringify(global.EmocogAnalyticsPdf.selection(body));
        const savedCharts = JSON.stringify(visualizations?.manifest() || []);
        pdfInProgress = true;
        updatePdfReady();
        status.textContent = tr('Формируем текущий отчёт…', 'Preparing the current report…');
        try {
          await new Promise(resolve => global.requestAnimationFrame(resolve));
          const capture = global.EmocogAnalyticsPdf.capture(body);
          // Reauthorize export on the backend; viewing analytics does not grant export rights.
          const result = await api.exportSnapshot(state, 'json', 'both');
          const bundle = JSON.parse(await result.blob.text());
          validateExportBundle(bundle, state);
          const assertCurrent = () => {
            if (!body.isConnected || state.dirty || generation !== stimulusMediaGeneration || store.state.snapshot?.id !== snapshotId
              || store.state.snapshot?.datasetHash !== snapshot.datasetHash || controls !== JSON.stringify(global.EmocogAnalyticsPdf.selection(body))
              || savedCharts !== JSON.stringify(visualizations?.manifest() || [])
              || body.querySelector('#analyticsExplorer')?.__analyticsPdfPending
              || capture.analysisPlanKey !== JSON.stringify((body.querySelector('#analyticsExplorer')?.__analyticsPdfSource || body.__analyticsPdfSource)?.plan || null)) throw new Error(tr('Выборка или аккаунт изменились. Сформируйте отчёт заново.', 'Selection or account changed. Generate the report again.'));
          };
          assertCurrent();
          const tab = TABS.find(item => item.id === activeTab);
          const blob = await global.EmocogAnalyticsPdf.create({ capture, title: en ? tab.en : tab.ru,
            snapshot: bundle.snapshot, counts: bundle.counts, generatedAt: bundle.generatedAt,
            en, preview: !!global.EmocogAnalyticsPreviewFixture });
          assertCurrent();
          const filename = (en ? tab.en : tab.ru).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
          triggerDownload(blob, `wecog-${filename}-${new Date().toISOString().slice(0,10)}.pdf`);
          status.textContent = tr('PDF скачан: текущий отчёт и применённая выборка.', 'PDF downloaded: current report and applied selection.');
        } catch (error) {
          if (status.isConnected) status.textContent = tr('Не удалось скачать PDF: ', 'PDF download failed: ') + error.message;
        } finally {
          pdfInProgress = false;
          const mirror = body.querySelector('[data-export=pdf]')?.parentElement.querySelector('.ax-export-status');
          if (mirror) mirror.textContent = status.textContent;
          if (button.isConnected) updatePdfReady();
        }
      });
      const refinement = query('#analyticsRefinement');
      refinement?.addEventListener('toggle', () => {
        if (refinement.isConnected) store.state.refinementOpen = refinement.open;
      });
      query('#analyticsStateAction')?.addEventListener('click', () => store.initialize(true));
      query('#analyticsProjectFilter')?.addEventListener('change', event => store.setProject(event.target.value));
      query('#analyticsProtocolFilter')?.addEventListener('change', event => store.setProtocol(event.target.value));
      query('#analyticsVersionFilter')?.addEventListener('change', event => store.setProtocolVersion(event.target.value));
      query('#analyticsSessionFilter')?.addEventListener('change', event => store.setSession(event.target.value));
      query('#analyticsGroupFilter')?.addEventListener('change', event => store.setFilter('groupId', event.target.value));
      query('#analyticsConditionFilter')?.addEventListener('change', event => store.setFilter('conditionId', event.target.value));
      [['analyticsComparisonDesign','comparisonDesign'],['analyticsComparisonMetric','comparisonMetric'],['analyticsComparisonAxis','comparisonAxis'],['analyticsReferenceLevel','referenceLevel'],['analyticsComparisonLevel','comparisonLevel']].forEach(([id, field]) => query('#' + id)?.addEventListener('change', event => store.setFilter(field, event.target.value)));
      [['analyticsReferenceParticipants','referenceParticipants'],['analyticsComparisonParticipants','comparisonParticipants']].forEach(([id, field]) => query('#' + id)?.addEventListener('change', event => store.setFilter(field, [...event.target.selectedOptions].map(option => option.value))));
      query('#analyticsComparisonFilter')?.addEventListener('change', event => store.setFilter('comparisonId', event.target.value));
      query('#analyticsBlockFilter')?.addEventListener('change', event => store.setFilter('blockId', event.target.value));
      query('#analyticsStimulusFilter')?.addEventListener('change', event => store.setFilter('stimulusId', event.target.value));
      query('#analyticsAoiFilter')?.addEventListener('change', event => store.setFilter('aoiId', event.target.value));
      query('#analyticsQcMode')?.addEventListener('change', event => store.setFilter('qcMode', event.target.value));
      query('#analyticsDateFrom')?.addEventListener('change', event => store.setFilter('dateFrom', event.target.value));
      query('#analyticsDateTo')?.addEventListener('change', event => store.setFilter('dateTo', event.target.value));
      query('#analyticsIncludeIncomplete')?.addEventListener('change', event => store.setFilter('includeIncompleteSessions', event.target.checked));
      queryAll('.analytics-qc-channel').forEach(input => input.addEventListener('change', () => store.toggleChannel(input.value, input.checked)));
      query('#analyticsResetFilters')?.addEventListener('click', () => store.resetFilters());
      query('#analyticsApplyFilters')?.addEventListener('click', () => store.apply());
      query('#analyticsResultImport')?.addEventListener('click', () => query('#analyticsResultImportFile')?.click());
      query('#analyticsResultImportFile')?.addEventListener('change', event => {
        const file = event.target.files && event.target.files[0];
        if (file) store.importResult(file);
        event.target.value = '';
      });
      query('#analyticsOpenExport')?.addEventListener('click', () => global.navigate && global.navigate('#/export'));
      query('#analyticsSummaryRetry')?.addEventListener('click', () => store.loadSessionSummary());
      query('#analyticsVisualRetry')?.addEventListener('click', () => store.loadVisualAnalytics());
      query('#analyticsGroupRetry')?.addEventListener('click', () => store.loadGroupSummary());
      query('#analyticsGroupHeatmapRetry')?.addEventListener('click', () => store.loadGroupHeatmap());
      query('#analyticsComparisonRetry')?.addEventListener('click', () => store.loadComparison());
      queryAll('.analytics-layer-toggle').forEach(input => input.addEventListener('change', () => store.setLayer(input.dataset.layer, input.checked)));
      queryAll('.analytics-level').forEach(button => button.addEventListener('click', () => store.setGroupLevel(button.dataset.level)));
    }

    wrapper.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => {
      if (button.dataset.tab === activeTab) return;
      if (typeof global.navigate === 'function') global.navigate('#/analytics/' + button.dataset.tab);
    }));

    unsubscribe = store.subscribe(renderState);
    setTimeout(async () => {
      await store.initialize(false);
      if (!body.isConnected || !hasAuth() || store.state.status !== 'ready') return;
      // Storage can request a refresh of the authorized view, not authorize a request.
      if (reloadViewport?.fingerprint && reloadViewport.fingerprint === viewportFingerprint()) await store.apply();
    }, 0);
    return wrapper;
  }

  global.EmocogAnalyticsProduction = { api, store, view: AnalyticsProductionView, exportView: AnalyticsExportView, hasAuth, buildAnalyticsQuery, buildExportBundle, validateExportBundle, exportBundleCsv, importResultJson, stimulusContentUrl };
  global.addEventListener?.('wecog:projectchange', () => {
    clearStimulusMediaCache();
    if (store.listeners.size) store.initialize(true);
  });
  global.addEventListener?.('wecog:researcherauthenticated', clearStimulusMediaCache);
  global.addEventListener?.('wecog:staffsessionblocked', clearStimulusMediaCache);
  global.AnalyticsView = AnalyticsProductionView;
  global.SessionCardView = function () { return AnalyticsProductionView('session-card'); };
})(typeof window !== 'undefined' ? window : globalThis);
