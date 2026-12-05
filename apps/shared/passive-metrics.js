(function (root, factory) {
  const series = typeof module === 'object' && module.exports ? require('./physiology-series') : root.WecogPhysiologySeries;
  const api = factory(series);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.EmocogPassiveMetrics = api;
})(typeof globalThis === 'object' ? globalThis : this, function (codec) {
  'use strict';
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const MIN_COVERAGE_MS = 1000;
  const RESEARCH_SERIES = Object.freeze({
    'physiology.hr_candidates_all': 'all',
    'physiology.hr_candidates_medium': 'medium',
    'physiology.hr_candidates_high': 'high',
    'physiology.rr_saved_series': 'respiration'
  });
  const derivedSeriesCache = new WeakMap();
  function hasMixedMethods(versions) {
    const methods = new Set(Array.from(versions, version => typeof version === 'string' && version ? version : 'legacy_summary'));
    return methods.size > 1 || [...methods].some(version => /(?:^|[._:-])mixed(?:$|[._:-])/.test(version));
  }
  const definitions = [
    ['physiology.bpm_mean', 'ЧСС: средняя оценка', 'Heart rate: mean estimate', 'bpm', 'rppg'],
    ['physiology.respiration_mean', 'Дыхание: средняя частота', 'Respiration: mean rate', 'breaths/min', 'respiration'],
    ['physiology.hr_candidates_all', 'Кандидаты ЧСС: все (>20%)', 'HR candidates: all (>20%)', 'bpm', 'rppg'],
    ['physiology.hr_candidates_medium', 'Кандидаты ЧСС: доверие ≥50%', 'HR candidates: confidence ≥50%', 'bpm', 'rppg'],
    ['physiology.hr_candidates_high', 'Кандидаты ЧСС: доверие ≥80%', 'HR candidates: confidence ≥80%', 'bpm', 'rppg'],
    ['physiology.rr_saved_series', 'Сохранённый ряд дыхания: среднее', 'Saved respiration series: mean', 'breaths/min', 'respiration'],
    ['blink.count', 'Количество морганий', 'Blink count', 'count', 'blink'],
    ['blink.rate_per_min', 'Частота морганий', 'Blink rate', 'blinks/min', 'blink'],
    ['blink.perclos60_pct', 'PERCLOS: среднее по окнам 60 с', 'PERCLOS: mean of 60 s windows', 'pct', 'blink'],
    ['body.velocity_mean', 'Движение корпуса: средняя скорость', 'Body movement: mean velocity', 'torso/s', 'head_hands'],
    ['body.velocity_p95', 'Движение корпуса: P95 сохранённого окна', 'Body movement: retained-window P95', 'torso/s', 'head_hands'],
    ['face.valence_mean', 'Мимика: валентность (proxy)', 'Facial expression: valence (proxy)', 'index', 'face'],
    ['face.arousal_mean', 'Мимика: индекс активности', 'Facial expression: activity index', 'index', 'face']
  ].map(([id, ru, en, unit, channel]) => ({ id, label: { ru, en }, unit, channel,
    packageId: 'continuous_signals', defaultSelected: !Object.hasOwn(RESEARCH_SERIES, id),
    description: Object.hasOwn(RESEARCH_SERIES, id) ? {
      ru: 'Среднее по наблюдённому времени сохранённого ряда; пропуски не заполняются. Исследовательские оценки не равны принятым измерениям.',
      en: 'Observed-time mean of the stored series; gaps are not filled. Research estimates are not equivalent to accepted measurements.'
    } : id === 'physiology.respiration_mean' ? {
      ru: 'Оценка дыхания по видео: периодические изменения освещения могут имитировать дыхание. Без сравнения с дыхательным поясом влияние яркости стимулов не исключено.',
      en: 'Video-derived respiration estimate: periodic illumination changes may mimic breathing. Stimulus-brightness interference is not excluded without a respiratory-belt reference.'
    } : { ru: 'Фоновая сводка измеренных данных; не диагноз и не мгновенный ответ на стимул.',
      en: 'Background summary of observed data; not a diagnosis or an instantaneous stimulus response.' } }));

  function measurement(payload, id) {
    if (Object.hasOwn(RESEARCH_SERIES, id)) return seriesMeasurement(payload.physiology_intervals, RESEARCH_SERIES[id]);
    const bpm = payload.bpm_summary || {}, respiration = payload.respiration_summary || {};
    const blink = payload.blink_summary || payload.attentionMetrics?.global?.blinkDynamics || {};
    const perclos = payload.perclos_summary || payload.attentionMetrics?.global?.perclos || {};
    const body = payload.body_pose_summary || {}, face = payload.emotion_summary || {};
    const eyeCount = payload.attentionMetrics?.sampleCounts?.eyeSignals ?? payload.attentionMetrics?.global?.sampleCount;
    const eyeDuration = payload.attentionMetrics?.global?.eyeDurationMs ?? payload.attentionMetrics?.global?.durationMs;
    const source = {
      'physiology.bpm_mean': [bpm.bpmMean, bpm.validSampleCount ?? bpm.sampleCount, 'bpm_summary'],
      'physiology.respiration_mean': [respiration.resp_rate_mean, respiration.resp_sample_count, 'respiration_summary'],
      'blink.count': [blink.blinkCount, eyeCount, 'blink_summary'],
      'blink.rate_per_min': [blink.blinkRatePerMin, eyeCount, 'blink_summary'],
      'blink.perclos60_pct': [perclos.windows?.['60s']?.meanPct, eyeCount, 'perclos_summary'],
      'body.velocity_mean': [body.movementVelocityMean, body.validSampleCount, 'body_pose_summary'],
      'body.velocity_p95': [body.movementVelocityP95, body.retainedValidSampleCount, 'body_pose_summary'],
      'face.valence_mean': [face.valence_mean, face.n, 'emotion_summary'],
      'face.arousal_mean': [face.arousal_mean, face.n, 'emotion_summary']
    }[id];
    if (!source) return null;
    const [raw, count, field] = source;
    const n = finite(count) && count >= 0 ? Math.floor(count) : null;
    const disabled = (id.startsWith('body.') && body.enabled === false)
      || (id === 'physiology.respiration_mean' && respiration.resp_available === false);
    const incompleteEyes = id.startsWith('blink.') && payload.experimentMeta?.storageRecovery?.signalSeriesIncomplete;
    const shortWindow = id === 'blink.perclos60_pct' && !(eyeDuration >= 60000);
    const value = !disabled && !incompleteEyes && !shortWindow && n !== 0 && finite(raw) ? raw : null;
    const definition = definitions.find(item => item.id === id);
    const invalidRange = value != null && ((definition.unit === 'pct' && (value < 0 || value > 100))
      || (id === 'physiology.bpm_mean' && (value < 45 || value > 180))
      || (id === 'physiology.respiration_mean' && (value < 6 || value > 24))
      || (id.startsWith('face.') && (value < -1 || value > 1))
      || ((id.startsWith('body.') || id === 'blink.count' || id === 'blink.rate_per_min') && value < 0));
    const methodVersion = id === 'physiology.respiration_mean' ? respiration.methodVersion || 'legacy_summary'
      : id === 'physiology.bpm_mean' ? bpm.methodVersion || 'legacy_summary' : 'passive-summary.v1';
    const mixed = id.startsWith('physiology.') && hasMixedMethods([methodVersion]);
    const intervals = payload.physiology_intervals;
    const channel = id === 'physiology.bpm_mean' ? 'heartRate' : id === 'physiology.respiration_mean' ? 'respiration' : null;
    const measured = !!channel && intervals?.schemaVersion === 'physiology_intervals.v1'
      && finite(intervals.throughMs) && Array.isArray(intervals.minutes);
    const observedMs = measured ? intervals.minutes.reduce((sum, minute) => {
      const observed = minute?.[channel]?.observedMs;
      return sum + (finite(observed) && observed >= 0 ? observed : 0);
    }, 0) : null;
    const badScope = measured && intervals.sampleScope === 'mixed_scope';
    const smallCoverage = measured && observedMs < MIN_COVERAGE_MS;
    const valid = value != null && !invalidRange && !mixed && !badScope && !smallCoverage;
    return { value: valid ? value : null, n,
      observedMs, validFraction: measured && intervals.throughMs > 0
        ? Math.min(1, observedMs / intervals.throughMs) : null,
      sampleScope: measured ? intervals.sampleScope ?? null : null,
      status: valid ? 'computed' : 'no_data',
      reason: mixed ? 'physiology_methods_mixed' : badScope ? 'physiology_scopes_mixed'
        : smallCoverage && value != null ? 'physiology_insufficient_coverage'
        : incompleteEyes ? 'signal_history_incomplete' : shortWindow ? 'insufficient_window_duration' : invalidRange ? 'signal_summary_invalid'
        : value == null ? 'signal_data_missing' : null,
      source: field, scope: id === 'body.velocity_p95' ? 'retained_samples' : 'whole_measured_session',
      methodVersion,
      countsKnown: n !== null };
  }

  function seriesMeasurement(intervals, profile) {
    let derived = intervals && derivedSeriesCache.get(intervals);
    if (!derived && intervals && typeof intervals === 'object') {
      const hr = heartRateConfidenceProfiles(intervals), rr = respirationSeriesSummary(intervals);
      const stripRows = ({ rows, ...summary }) => summary;
      derived = {
        ...Object.fromEntries((hr?.profiles || []).map(p => [p.id,
          { ...stripRows(p), methodVersion: hr.methodVersion || 'rppg_raw_engine_score.v1', truncated: hr.truncated }])),
        respiration: rr ? stripRows(rr) : null,
      };
      derivedSeriesCache.set(intervals, derived);
    }
    const data = derived?.[profile], methodVersion = data?.methodVersion || 'legacy_summary';
    const mixed = hasMixedMethods([methodVersion]), mixedScope = intervals?.sampleScope === 'mixed_scope';
    const value = Number.isFinite(data?.timeWeightedMean) && data.observedMs >= MIN_COVERAGE_MS
      && !mixed && !mixedScope && !data.truncated ? data.timeWeightedMean : null;
    return { value, n: data?.count ?? 0, observedMs: data?.observedMs ?? null,
      validFraction: data?.coveragePct == null ? null : data.coveragePct / 100,
      sampleScope: intervals?.sampleScope ?? null, methodVersion, status: value === null ? 'no_data' : 'computed',
      reason: mixed ? 'physiology_methods_mixed' : mixedScope ? 'physiology_scopes_mixed'
        : data?.truncated ? 'signal_history_incomplete' : value !== null ? null
          : data?.count ? 'physiology_insufficient_coverage' : 'signal_data_missing',
      source: 'physiology_intervals', scope: 'stored_session_series', countsKnown: true };
  }
  function heartRateConfidenceProfiles(intervals) {
    const throughMs = intervals?.throughMs;
    if (!Number.isSafeInteger(throughMs) || throughMs < 0) return null;
    const packed = intervals.physiologySeries;
    const series = packed?.schemaVersion === codec?.VERSION && packed ? packed.heartRate : intervals.heartRateCandidates;
    if (!series) return null;
    let rows = series.samples;
    if (packed) {
      rows = [];
      if (!codec?.walkChannel(series, 'heartRate', throughMs, (tMs, bpm, confidence, connectsPrevious) => {
        rows.push({ tMs, bpm, confidence, connectsPrevious });
      })) return null;
    } else if (series.schemaVersion !== 'heart_rate_candidates.v1' || series.methodVersion !== 'rppg_raw_engine_score.v1'
      || !Array.isArray(rows) || rows.length > 5000) return null;
    const profiles = [['all', .2], ['medium', .5], ['high', .8]].map(([id, threshold]) => ({
      id, threshold, rows: [], observedMs: 0, rateMs: 0
    }));
    let previous = null;
    for (const row of rows) {
      if (!Number.isSafeInteger(row?.tMs) || row.tMs < 0 || row.tMs >= intervals.throughMs
        || (previous !== null && row.tMs <= previous.tMs) || !finite(row.bpm) || row.bpm < 1 || row.bpm > 300
        || !finite(row.confidence) || row.confidence <= .2 || row.confidence > 1) return null;
      const gap = previous === null ? 0 : row.tMs - previous.tMs;
      for (const profile of profiles) {
        if (row.confidence < profile.threshold) continue;
        const connectsPrevious = row.connectsPrevious === true && gap > 0 && gap <= 750
          && previous.confidence >= profile.threshold;
        profile.rows.push({ ...row, connectsPrevious });
        if (connectsPrevious) {
          profile.observedMs += gap;
          profile.rateMs += gap * (previous.bpm + row.bpm) / 2;
        }
      }
      previous = row;
    }
    return { truncated: series.truncated === true, methodVersion: series.methodVersion || null,
      profiles: profiles.map(profile => describeRateSeries(profile, throughMs)) };
  }

  function describeRateSeries({ rows, observedMs, rateMs, id, threshold }, throughMs) {
    const sorted = rows.map(row => row.bpm).sort((a,b) => a - b);
    const count = sorted.length;
    const quantile = fraction => {
      if (!count) return null;
      const position = (count - 1) * fraction, low = Math.floor(position), high = Math.ceil(position);
      return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
    };
    return { id, threshold, rows, observedMs, count,
      coveragePct: throughMs > 0 ? 100 * observedMs / throughMs : null,
      firstMs: rows[0]?.tMs ?? null, lastMs: rows.at(-1)?.tMs ?? null,
      mean: count ? sorted.reduce((sum,v) => sum + v, 0) / count : null,
      timeWeightedMean: observedMs ? rateMs / observedMs : null,
      median: quantile(.5), q1: quantile(.25), q3: quantile(.75),
      min: sorted[0] ?? null, max: sorted.at(-1) ?? null };
  }

  function respirationSeriesSummary(intervals) {
    const series = intervals?.physiologySeries, throughMs = intervals?.throughMs;
    if (!series || series.schemaVersion !== codec?.VERSION) return null;
    const rows = [];
    let observedMs = 0, rateMs = 0;
    if (!codec.walkChannel(series.respiration, 'respiration', throughMs, (tMs, bpm, confidence, connectsPrevious) => {
      const previous = rows.at(-1);
      if (connectsPrevious) {
        const gap = tMs - previous.tMs;
        observedMs += gap;
        rateMs += gap * (previous.bpm + bpm) / 2;
      }
      rows.push({ tMs, bpm, confidence, connectsPrevious });
    })) return null;
    const methodVersion = series.respiration.methodVersion || null;
    return { ...describeRateSeries({ rows, observedMs, rateMs }, throughMs),
      methodVersion, research: methodVersion === codec.TORSO_METHOD || methodVersion === 'mixed_methods',
      truncated: series.respiration.truncated === true };
  }
  return { definitions, measurement, hasMixedMethods, heartRateConfidenceProfiles, respirationSeriesSummary, MIN_COVERAGE_MS };
});
