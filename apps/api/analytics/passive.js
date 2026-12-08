const { definitions, measurement, hasMixedMethods, MIN_COVERAGE_MS: MIN_REPORT_COVERAGE_MS } = require('../../shared/passive-metrics');
const IDS = new Set(definitions.map(item => item.id));
const CHANNELS = { 'physiology.bpm_mean': 'heartRate', 'physiology.respiration_mean': 'respiration' };
const incompatibleFilters = filters => ['stimulusIds', 'conditionIds', 'aoiIds'].some(key => filters[key]?.length);

function reportInterval(row, sampleScope) {
  const visible = (channel, key) => validSignal(channel, key, row.endMs - row.startMs)
    ? sampleScope !== 'mixed_scope' && channel.observedMs >= MIN_REPORT_COVERAGE_MS && !hasMixedMethods([channel.methodVersion])
      ? channel : { ...channel, mean: null }
    : { mean: null, count: 0, observedMs: 0 };
  return { ...row, heartRate: visible(row.heartRate, 'heartRate'), respiration: visible(row.respiration, 'respiration') };
}

function validSignal(signal, key, duration) {
  const [min, max] = key === 'heartRate' ? [45, 180] : [6, 24];
  return signal && Number.isSafeInteger(signal.count) && signal.count >= 0
    && Number.isFinite(signal.observedMs) && signal.observedMs >= 0
    && Number.isFinite(duration) && duration >= signal.observedMs
    && (signal.count === 0 ? signal.mean === null && signal.observedMs === 0
      : Number.isFinite(signal.mean) && signal.mean >= min && signal.mean <= max);
}

function intervalPayload(row) {
  const data = row.features_payload?.physiology_intervals;
  return data?.schemaVersion === 'physiology_intervals.v1' && Array.isArray(data.minutes) && Array.isArray(data.blocks) ? data : null;
}

function intervalData(row, query) {
  const data = intervalPayload(row);
  if (!data) return null;
  const filters = query.filters || {};
  if (incompatibleFilters(filters)) return null;
  const present = intervals => intervals.filter(interval => interval && typeof interval === 'object');
  const report = row => reportInterval(row, data.sampleScope);
  if (!filters.blockIds?.length) return { ...data, minutes: present(data.minutes).map(report), blocks: present(data.blocks).map(report) };
  const blockIds = new Set(filters.blockIds);
  const { heartRateCandidates, physiologySeries, gapLog, ...blockScoped } = data;
  return { ...blockScoped, minutes: [], blocks: present(data.blocks).filter(block => blockIds.has(block.blockId)).map(report) };
}

function blockMeasurement(row, query, channel) {
  const data = intervalPayload(row), rows = data?.blocks;
  const blockIds = new Set(query.filters.blockIds);
  let n = 0, observedMs = 0, durationMs = 0, sum = 0;
  const methods = new Set();
  for (const block of rows || []) {
    if (!block || block.status !== 'accepted' || !blockIds.has(block.blockId)) continue;
    const signal = block[channel];
    const duration = block.endMs - block.startMs;
    if (Number.isFinite(duration) && duration > 0) durationMs += duration;
    if (!validSignal(signal, channel, duration)) continue;
    observedMs += signal.observedMs;
    if (signal.observedMs < MIN_REPORT_COVERAGE_MS) continue;
    n += signal.count;
    sum += signal.mean * signal.count;
    if (signal.count > 0) methods.add(signal.methodVersion || 'legacy_summary');
  }
  const mixed = hasMixedMethods(methods);
  const mixedScope = data?.sampleScope === 'mixed_scope';
  const value = n && !mixed && !mixedScope ? sum / n : null;
  return { value, n, observedMs, status: value === null ? 'no_data' : 'computed',
    validFraction: durationMs > 0 ? observedMs / durationMs : null, sampleScope: data?.sampleScope ?? null,
    reason: mixed ? 'physiology_methods_mixed' : mixedScope ? 'physiology_scopes_mixed'
      : value !== null ? null : observedMs ? 'physiology_insufficient_coverage' : rows ? 'block_physiology_missing' : 'session_summary_not_interval',
    scope: 'accepted_blocks', methodVersion: methods.size > 1 ? 'mixed_methods' : [...methods][0] || 'legacy_summary' };
}

function intervalExportRows(data, metricIds, context) {
  if (!data) return [];
  const rows = [];
  for (const metricId of metricIds) {
    if (!Object.hasOwn(CHANNELS, metricId)) continue;
    const definition = definitions.find(item => item.id === metricId);
    for (const [kind, intervals] of [['minute', data.minutes], ['block', data.blocks]]) {
      for (const interval of intervals) {
        const { mean, count, observedMs, methodVersion } = interval[CHANNELS[metricId]];
        const duration = interval.endMs - interval.startMs;
        const mixed = hasMixedMethods([methodVersion]);
        const mixedScope = data.sampleScope === 'mixed_scope';
        const hasData = count > 0 && Number.isFinite(mean) && !mixed && !mixedScope;
        rows.push({ ...context, metricId, value: hasData ? mean : null, unit: definition.unit,
          status: hasData ? 'computed' : 'no_data', reason: mixed ? 'physiology_methods_mixed'
            : mixedScope ? 'physiology_scopes_mixed' : hasData ? null : observedMs > 0 ? 'physiology_insufficient_coverage' : 'interval_signal_missing',
          denominator: count, nObservations: count, observationDurationMs: observedMs,
          sourceKind: 'physiology_' + kind, intervalStartMs: interval.startMs, intervalEndMs: interval.endMs,
          coveragePct: duration > 0 ? observedMs / duration * 100 : 0,
          blockId: interval.blockId, attempt: interval.attempt, attemptStatus: interval.status,
          algorithm: { id: 'physiology-intervals', version: methodVersion || 'legacy_summary', parametersHash: null } });
      }
    }
  }
  return rows;
}

function passiveMetric(metricId, row, query) {
  const definition = definitions.find(item => item.id === metricId);
  if (!definition) return null;
  const filters = query.filters || {};
  const blockSelected = Boolean(filters.blockIds?.length);
  const channel = Object.hasOwn(CHANNELS, metricId) ? CHANNELS[metricId] : null;
  const blocked = incompatibleFilters(filters) || (blockSelected && !channel);
  const result = blocked ? { value: null, status: 'no_data', reason: 'session_summary_not_interval',
    n: null, scope: 'whole_measured_session', methodVersion: null }
    : blockSelected ? blockMeasurement(row, query, channel) : measurement(row.features_payload || {}, metricId);
  const value = result.value;
  return { metricId, value, unit: definition.unit, status: value == null ? 'no_data' : result.status,
    reason: result.reason,
    numerator: null, denominator: result.n, observationDurationMs: result.observedMs ?? null,
    nParticipants: value == null ? 0 : 1, nObservations: value == null ? 0 : (result.n ?? 0), signalConfidence: null,
    scope: { sessionId: row.id, blockId: blockSelected && !blocked && filters.blockIds.length === 1 ? filters.blockIds[0] : null,
      trialId: null, presentationId: null, stimulusId: null, aoiId: null },
    qc: { channel: definition.channel, status: 'not_computed', validFraction: result.validFraction ?? null, signalConfidence: null,
      reasons: [value == null ? result.reason : 'summary_not_independent_validation',
        ...(result.sampleScope === 'independent_optical' ? ['physiology_independent_of_gaze_qc'] : []),
        ...(metricId === 'physiology.respiration_mean' && !result.methodVersion?.startsWith('respiration_motion.')
          ? ['respiration_lighting_confound_unchecked'] : [])],
      ruleVersion: 'passive-summary-qc.v1' },
    algorithm: { id: `passive-${result.scope}`, version: result.methodVersion, parametersHash: null } };
}
module.exports = { IDS, passiveMetric, intervalData, intervalExportRows };
