const { METRIC_CATALOG } = require('./query');
const { buildConnectedness } = require('./connectedness');
const { IDS: PASSIVE_IDS, passiveMetric, intervalData, intervalExportRows } = require('./passive');
const { definitions: passiveDefinitions, measurement, hasMixedMethods } = require('../../shared/passive-metrics');
const { build: assessMetricQuality } = require('../../shared/metric-quality');
const { presentationAttempts, attemptMetadata, trialSummary, trialAttemptDetails, taskTrials, matchesTrialFilters } = require('./attempts');
const { normalizeStimulusId, sha256 } = require('./snapshots');
const { passive, noGo, responseRequired } = require('../../shared/task-response-semantics');
const { taskObservationDuration, taskObservationIndex } = require('./task-observations');
const { validTimeMetadata } = require('./valid-time');
const { HttpError } = require('../security/http-error');
const { groupPhysiologyCoverage } = require('./physiology-coverage');

const CATALOG_BY_ID = new Map((METRIC_CATALOG.metrics || []).map(metric => [metric.id, metric]));
const GAZE_ALGORITHM = Object.freeze({
  id: 'gaze-aoi',
  version: '1.0.0',
  parametersHash: sha256({ fixation: 'idt', dispersionNorm: 0.04, minDurationMs: 100, maxGapMs: 100 }),
});

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values) {
  const numbers = values.filter(Number.isFinite);
  return numbers.length ? numbers.reduce((sum, value) => sum + value, 0) / numbers.length : null;
}

function quantile(values, q) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function distribution(values) {
  const numbers = values.filter(Number.isFinite);
  if (!numbers.length) return null;
  const avg = mean(numbers);
  const variance = numbers.length > 1
    ? numbers.reduce((sum, value) => sum + ((value - avg) ** 2), 0) / (numbers.length - 1)
    : 0;
  return {
    n: numbers.length,
    mean: round(avg),
    sd: round(Math.sqrt(variance)),
    median: round(quantile(numbers, 0.5)),
    q1: round(quantile(numbers, 0.25)),
    q3: round(quantile(numbers, 0.75)),
    min: round(Math.min(...numbers)),
    max: round(Math.max(...numbers)),
  };
}

function sessionDurationMs(row) {
  if (!row.started_at || !row.stopped_at) return null;
  return Math.max(0, new Date(row.stopped_at) - new Date(row.started_at));
}

function gazeAnalytics(row) {
  const value = row.features_payload?.gaze_analytics;
  return value && value.schemaVersion === 'gaze_analytics.v1' ? value : null;
}

function gazeSpatialAccuracy(row) {
  const validation = row.features_payload?.gazeValidation;
  const nonnegative = value => finite(value) != null && value >= 0 ? value : null;
  return {
    version: 'gaze_spatial_qc.v1',
    validationStatus: validation?.passed === true ? 'passed' : validation?.passed === false ? 'failed' : 'not_recorded',
    meanErrorPx: nonnegative(validation?.metrics?.accuracyPx),
    meanErrorPct: nonnegative(validation?.metrics?.accuracyPct),
    // The current validation reports SD of radial errors, not spatial jitter.
    radialErrorSdPx: nonnegative(validation?.metrics?.precisionPx),
    scope: 'pre_session_only',
    driftStatus: 'not_measured',
    aoiSuitability: 'not_established',
  };
}

function channelQc(row, channel) {
  const overall = String(row.qc_validity || 'not_computed').toLowerCase();
  if (channel === 'gaze') {
    const summary = gazeAnalytics(row)?.summary || null;
    const validFraction = finite(summary?.validFraction);
    const signalConfidence = finite(summary?.meanConfidence);
    let status = overall;
    const reasons = [];
    if (validFraction == null) status = 'not_computed';
    else if (validFraction < 0.6) {
      status = 'invalid';
      reasons.push('low_valid_gaze_fraction');
    } else if (validFraction < 0.8 || (signalConfidence != null && signalConfidence < 0.65)) {
      status = 'borderline';
      if (validFraction < 0.8) reasons.push('low_valid_gaze_fraction');
      if (signalConfidence != null && signalConfidence < 0.65) reasons.push('low_signal_confidence');
    } else if (!['invalid', 'borderline'].includes(overall)) {
      status = 'valid';
    }
    const spatialAccuracy = gazeSpatialAccuracy(row);
    if (spatialAccuracy.validationStatus === 'failed') {
      status = 'invalid';
      reasons.push('gaze_spatial_validation_failed');
    } else if (spatialAccuracy.validationStatus === 'not_recorded') {
      reasons.push('gaze_spatial_validation_missing');
    }
    // Availability/confidence cannot establish accuracy at an AOI or stability
    // over time. Never infer drift from how often an AOI was visited.
    reasons.push('gaze_aoi_accuracy_unestablished', 'gaze_drift_not_measured');
    return {
      channel,
      status: ['valid', 'borderline', 'invalid'].includes(status) ? status : 'not_computed',
      validFraction,
      signalConfidence,
      reasons,
      ruleVersion: 'gaze-qc-1.1.0',
      spatialAccuracy,
    };
  }
  if (channel === 'task') {
    const trials = taskTrials(row);
    const valid = trials.filter(trial => trial?.qualityValid !== false).length;
    const validFraction = trials.length ? valid / trials.length : null;
    let status = 'not_computed';
    const reasons = [];
    if (validFraction != null) {
      if (validFraction < 0.6) {
        status = 'invalid';
        reasons.push('low_valid_task_fraction');
      } else if (validFraction < 0.8) {
        status = 'borderline';
        reasons.push('low_valid_task_fraction');
      } else {
        status = 'valid';
      }
    }
    return {
      channel,
      status,
      validFraction,
      signalConfidence: null,
      reasons,
      ruleVersion: 'task-qc-1.1.0',
    };
  }
  const available = passiveDefinitions.some(definition => definition.channel === channel
    && measurement(row.features_payload || {}, definition.id).value != null);
  return {
    channel,
    status: available && overall === 'invalid' ? 'invalid' : 'not_computed',
    validFraction: null,
    signalConfidence: null,
    reasons: [available ? 'summary_not_independent_validation' : 'signal_data_missing'],
    ruleVersion: 'passive-summary-qc.v1',
  };
}

function metricBase(metricId, row, options = {}) {
  const catalog = CATALOG_BY_ID.get(metricId) || {};
  const channel = metricId.startsWith('task.') ? 'task' : 'gaze';
  return {
    metricId,
    value: options.value ?? null,
    unit: catalog.unit ?? null,
    status: options.status || 'no_data',
    reason: options.reason || null,
    numerator: options.numerator ?? null,
    denominator: options.denominator ?? null,
    observationDurationMs: Object.hasOwn(options, 'observationDurationMs') ? options.observationDurationMs
      : metricId.startsWith('aoi.') ? null : sessionDurationMs(row),
    nParticipants: options.nParticipants ?? (row?.participant_id ? 1 : 0),
    nObservations: options.nObservations ?? 0,
    ...(options.presentationCoverage ? { presentationCoverage: options.presentationCoverage } : {}),
    signalConfidence: options.signalConfidence ?? null,
    ...(options.distribution ? { distribution: options.distribution } : {}),
    scope: {
      sessionId: row?.id ?? null,
      blockId: options.blockId ?? null,
      trialId: options.trialId ?? null,
      presentationId: options.presentationId ?? null,
      stimulusId: options.stimulusId ?? null,
      aoiId: options.aoiId ?? null,
    },
    qc: options.qc || channelQc(row, channel),
    algorithm: options.algorithm || {
      id: channel === 'task' ? 'task-performance' : 'gaze-validity',
      version: channel === 'task' ? '1.1.0' : '1.0.0',
      parametersHash: null,
    },
  };
}

function taskMetricValues(row, query) {
  const all = taskTrials(row, query);
  const valid = all.filter(trial => trial?.qualityValid !== false);
  const scored = valid.filter(trial => !passive(trial));
  const required = scored.filter(responseRequired);
  const excluded = all.length - valid.length;
  const correct = scored.filter(trial => trial?.correct === true).length;
  const errors = scored.filter(trial => trial?.correct === false).length;
  const omissions = required.filter(trial => trial?.response == null).length;
  const withholding = scored.filter(noGo);
  const commissions = withholding.filter(trial => trial?.response != null).length;
  const rtValues = scored.map(trial => finite(trial?.rt)).filter(value => value !== null && value >= 0);
  return { all, valid, scored, required, excluded, correct, errors, omissions, noGo: withholding, commissions, rtValues };
}

function buildTaskMetric(metricId, row, query) {
  const task = taskMetricValues(row, query);
  if (!task.all.length) return metricBase(metricId, row, { reason: 'task_data_missing' });
  const hasScored = task.all.some(trial => !passive(trial));
  const hasRequired = task.all.some(responseRequired);
  const common = { status: task.scored.length ? 'computed' : hasScored ? 'no_data' : 'not_applicable',
    reason: task.scored.length ? null : hasScored ? 'no_valid_task_trials' : 'response_not_required',
    nObservations: task.scored.length, denominator: task.scored.length,
    observationDurationMs: taskObservationDuration(row, task.valid) };
  const omission = { ...common, denominator: task.required.length, nObservations: task.required.length,
    status: task.required.length ? 'computed' : hasRequired ? 'no_data' : 'not_applicable',
    reason: task.required.length ? null : hasRequired ? 'no_valid_task_trials' : 'response_not_required' };
  switch (metricId) {
    case 'task.accuracy_pct':
      return metricBase(metricId, row, { ...common, value: task.scored.length ? round(task.correct / task.scored.length * 100) : null, numerator: task.correct });
    case 'task.rt_median_ms':
      return metricBase(metricId, row, { ...common, value: round(quantile(task.rtValues, 0.5)), denominator: task.rtValues.length, nObservations: task.rtValues.length, distribution: distribution(task.rtValues) });
    case 'task.rt_mean_ms':
      return metricBase(metricId, row, { ...common, value: round(mean(task.rtValues)), denominator: task.rtValues.length, nObservations: task.rtValues.length, distribution: distribution(task.rtValues) });
    case 'task.correct_count': return metricBase(metricId, row, { ...common, value: task.scored.length ? task.correct : null, numerator: task.correct });
    case 'task.error_count': return metricBase(metricId, row, { ...common, value: task.scored.length ? task.errors : null, numerator: task.errors });
    case 'task.omission_count': return metricBase(metricId, row, { ...omission, value: task.required.length ? task.omissions : null, numerator: task.omissions });
    case 'task.omission_rate_pct': return metricBase(metricId, row, { ...omission, value: task.required.length ? round(task.omissions / task.required.length * 100) : null, numerator: task.omissions });
    case 'task.commission_count': return metricBase(metricId, row, { ...common, value: task.noGo.length ? task.commissions : null,
      numerator: task.commissions, denominator: task.noGo.length,
      status: task.noGo.length ? 'computed' : 'not_applicable', reason: task.noGo.length ? null : 'no_nogo_trials' });
    case 'task.commission_rate_pct': return metricBase(metricId, row, { ...common, value: task.noGo.length ? round(task.commissions / task.noGo.length * 100) : null, numerator: task.commissions, denominator: task.noGo.length, status: task.noGo.length ? 'computed' : 'not_applicable', reason: task.noGo.length ? null : 'no_nogo_trials' });
    case 'task.trial_count_valid': return metricBase(metricId, row, { ...common, status: 'computed', reason: null, denominator: task.valid.length, nObservations: task.valid.length, value: task.valid.length, numerator: task.valid.length });
    case 'task.trial_count_excluded': return metricBase(metricId, row, { ...common, status: 'computed', reason: null, value: task.excluded, numerator: task.excluded, denominator: task.all.length, nObservations: task.all.length, observationDurationMs: taskObservationDuration(row, task.all) });
    default: return metricBase(metricId, row, { reason: 'metric_not_supported' });
  }
}

function buildQcMetric(metricId, row) {
  const analytics = gazeAnalytics(row);
  const summary = analytics?.summary;
  if (!summary) return metricBase(metricId, row, { reason: 'gaze_analytics_missing' });
  const total = finite(summary.sampleCountTotal) ?? 0;
  const valid = finite(summary.sampleCountValid) ?? 0;
  const low = finite(summary.lowConfidenceCount) ?? 0;
  const off = finite(summary.offScreenCount) ?? 0;
  const outside = finite(summary.outsideStimulusCount) ?? 0;
  if (total <= 0) {
    return metricBase(metricId, row, {
      reason: 'gaze_samples_missing',
      denominator: 0,
      nObservations: 0,
      observationDurationMs: finite(summary.observationDurationMs),
      signalConfidence: finite(summary.meanConfidence),
    });
  }
  const common = {
    status: 'computed',
    denominator: total,
    nObservations: total,
    observationDurationMs: finite(summary.observationDurationMs),
    signalConfidence: finite(summary.meanConfidence),
  };
  const values = {
    'qc.sample_count_total': [total, total],
    'qc.sample_count_valid': [valid, valid],
    'qc.valid_gaze_pct': [total ? round(valid / total * 100) : 0, valid],
    'qc.low_confidence_pct': [total ? round(low / total * 100) : 0, low],
    'qc.off_screen_pct': [total ? round(off / total * 100) : 0, off],
    'qc.outside_stimulus_pct': [total ? round(outside / total * 100) : 0, outside],
  };
  const pair = values[metricId];
  return pair
    ? metricBase(metricId, row, { ...common, value: pair[0], numerator: pair[1] })
    : metricBase(metricId, row, { reason: 'metric_not_supported' });
}

function buildSessionMetrics(row, query) {
  return query.metricIds
    .filter(metricId => metricId !== 'viz.heatmap' && !metricId.startsWith('aoi.'))
    .map(metricId => {
      if (PASSIVE_IDS.has(metricId)) return passiveMetric(metricId, row, query);
      if (metricId.startsWith('task.')) return buildTaskMetric(metricId, row, query);
      if (metricId.startsWith('qc.')) return buildQcMetric(metricId, row);
      return metricBase(metricId, row, { reason: 'metric_not_supported' });
    });
}

function pointInPolygon(point, points) {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    const intersects = ((yi > point.y) !== (yj > point.y))
      && (point.x < ((xj - xi) * (point.y - yi)) / ((yj - yi) || Number.EPSILON) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function fixationInsideAoi(fixation, aoi) {
  const points = Array.isArray(aoi?.points) ? aoi.points : [];
  if (!Number.isFinite(fixation?.x) || !Number.isFinite(fixation?.y) || points.length < 2) return false;
  if (aoi.shape === 'rectangle' && points.length >= 2) {
    const xs = points.map(point => Number(point.x));
    const ys = points.map(point => Number(point.y));
    return fixation.x >= Math.min(...xs) && fixation.x <= Math.max(...xs)
      && fixation.y >= Math.min(...ys) && fixation.y <= Math.max(...ys);
  }
  if (aoi.shape === 'ellipse' && points.length >= 2) {
    const minX = Math.min(points[0].x, points[1].x);
    const maxX = Math.max(points[0].x, points[1].x);
    const minY = Math.min(points[0].y, points[1].y);
    const maxY = Math.max(points[0].y, points[1].y);
    const rx = (maxX - minX) / 2;
    const ry = (maxY - minY) / 2;
    if (!(rx > 0 && ry > 0)) return false;
    const cx = minX + rx;
    const cy = minY + ry;
    return (((fixation.x - cx) / rx) ** 2) + (((fixation.y - cy) / ry) ** 2) <= 1;
  }
  return points.length >= 3 && pointInPolygon(fixation, points);
}

function protocolAois(protocol, query) {
  const rows = [];
  const blocks = Array.isArray(protocol?.definition?.blocks) ? protocol.definition.blocks : [];
  blocks.forEach((block, blockIndex) => {
    const blockId = String(block?.id || `block-${blockIndex + 1}`);
    if (query.filters.blockIds.length && !query.filters.blockIds.some(id => String(id) === blockId)) return;
    const definitions = block?.blockConfig?.aoiDefinitions || block?.content?.aoiDefinitions || {};
    Object.entries(definitions).forEach(([stimulusRef, aois]) => {
      const stimulusId = normalizeStimulusId(stimulusRef);
      if (query.filters.stimulusIds.length && !query.filters.stimulusIds.some(id => normalizeStimulusId(id) === stimulusId)) return;
      (Array.isArray(aois) ? aois : []).forEach((aoi, index) => {
        const id = String(aoi?.id || `${blockId}-${stimulusId}-aoi-${index + 1}`);
        if (query.filters.aoiIds.length && !query.filters.aoiIds.some(filterId => String(filterId) === id)) return;
        rows.push({
          blockId,
          blockName: block?.title || block?.label || block?.content?.title || blockId,
          stimulusId,
          aoi: { ...aoi, id, order: Number(aoi?.order || index + 1) },
        });
      });
    });
  });
  return rows;
}

function presentationScopeKey(entry) {
  return JSON.stringify([String(entry.blockId), normalizeStimulusId(entry.stimulusId)]);
}

function indexPresentationScopes(presentations) {
  const byScope = new Map();
  for (const presentation of presentations) {
    const key = presentationScopeKey(presentation);
    if (!byScope.has(key)) byScope.set(key, []);
    byScope.get(key).push(presentation);
  }
  return byScope;
}

function coordinateMappings(presentations) {
  return new Set(presentations.map(presentation => {
    const algorithm = presentation.algorithm;
    let method = 'legacy-grid';
    if (presentation.validTimePresent) method = `accepted-fixation-grid.v1:${algorithm?.parameters?.sourceVersion || 'legacy'}`;
    else if (algorithm?.version === '1.3.0') method = 'fixation-grid.v1.3';
    else if (algorithm?.version === '1.2.0') method = 'fixation-grid.v1';
    return `${algorithm?.parameters?.coordinateMappingVersion || 'stage-rect.legacy'}:${method}`;
  }));
}

function gazeAlgorithm(presentation, id = GAZE_ALGORITHM.id) {
  if (presentation?.validTimePresent) {
    const parameters = presentation.algorithm?.parameters || { validTime: 'passive_valid_time.v1' };
    return { id: `${id}-accepted-time`, version: '1.0.0', parametersHash: sha256(parameters), parameters };
  }
  const mapping = presentation?.algorithm?.parameters?.coordinateMappingVersion;
    if (['1.2.0', '1.3.0'].includes(presentation?.algorithm?.version)) {
      const parameters = { fixation: 'centroid-dispersion', dispersionNorm: 0.04, minDurationMs: 100,
        maxGapMs: 100, accumulation: 'streaming_heatmap.v1', qualityWeighting: 'latest_validated_segment',
        ...(mapping ? { coordinateMappingVersion: mapping } : {}) };
      return { id, version: presentation.algorithm.version, parametersHash: sha256(parameters), parameters };
    }
  if (!mapping) return { ...GAZE_ALGORITHM, id };
  const parameters = { fixation: 'idt', dispersionNorm: 0.04, minDurationMs: 100,
    maxGapMs: 100, coordinateMappingVersion: mapping };
  return { id, version: '1.1.0', parametersHash: sha256(parameters), parameters };
}

function inconsistentFixationDuration(presentation, points = presentation.fixationPoints) {
  const observation = finite(presentation.validObservationDurationMs);
  if (observation === null || !Array.isArray(points)) return false;
  // The producer rounds total observation time to integer milliseconds, but keeps fixation durations unrounded.
  const tolerance = Number.isInteger(observation) ? 0.5 : 0.001;
  return points.reduce((sum, point) => sum + Math.max(0, finite(point?.durationMs) ?? 0), 0) > observation + tolerance;
}

function aoiMetric(metricId, row, aoiRow, presentations) {
  const reachMetric = ['aoi.target_reached', 'aoi.target_reached_pct'].includes(metricId);
  const totalPresentations = presentations.length;
  const validTimeReason = presentations.find(item => item.validTimeReason)?.validTimeReason;
  if (validTimeReason) return metricBase(metricId, row, {
    blockId: aoiRow.blockId, stimulusId: aoiRow.stimulusId, aoiId: aoiRow.aoi.id,
    status: 'no_data', reason: validTimeReason, observationDurationMs: null,
  });
  const observationWasReported = presentations.some(item => !item.gazeMissing && finite(item.validObservationDurationMs) !== null);
  presentations = presentations.filter(item => (finite(item.validObservationDurationMs) ?? 0) > 0);
  const inconsistent = presentations.some(item => inconsistentFixationDuration(item));
  const presentationCoverage = reachMetric
    ? { total: totalPresentations, observed: presentations.length } : null;
  const reachAlgorithm = reachMetric ? (() => {
    const fixation = gazeAlgorithm(presentations[0]);
    const parameters = { fixationVersion: fixation.version, fixationParametersHash: fixation.parametersHash,
      denominator: 'positive_valid_observation_presentations' };
    return { id: 'gaze-aoi-observed-reach', version: '1.0.0', parametersHash: sha256(parameters), parameters };
  })() : null;
  const scope = { blockId: aoiRow.blockId, stimulusId: aoiRow.stimulusId, aoiId: aoiRow.aoi.id,
    ...(presentationCoverage ? { presentationCoverage, algorithm: reachAlgorithm } : {}),
    presentationId: totalPresentations === 1 ? presentations[0]?.presentationId : null,
    trialId: totalPresentations === 1 ? presentations[0]?.trialId : null };
  if (inconsistent) return metricBase(metricId, row, {
    ...scope, status: 'insufficient_quality', reason: 'gaze_fixation_duration_inconsistent',
  });
  if (gazeSpatialAccuracy(row).validationStatus === 'failed') return metricBase(metricId, row, {
    ...scope, status: 'insufficient_quality', reason: 'gaze_spatial_validation_failed',
  });
  if (presentations.some(item => item.fixationsTruncated === true)) return metricBase(metricId, row, {
    ...scope, reason: 'gaze_fixations_truncated',
  });
  const mixedMappings = coordinateMappings(presentations).size > 1;
  if (!presentations.length || mixedMappings) return metricBase(metricId, row, {
    ...scope, observationDurationMs: !presentations.length && observationWasReported ? 0 : null,
    reason: mixedMappings ? 'gaze_coordinate_mappings_mixed'
      : totalPresentations ? 'valid_observation_missing' : 'gaze_presentation_missing',
    blockId: aoiRow.blockId,
    stimulusId: aoiRow.stimulusId,
    aoiId: aoiRow.aoi.id,
  });
  const validity = aoiRow.aoi.validityInterval || {};
  const start = Number.isFinite(validity.startMs) ? validity.startMs : 0;
  const end = Number.isFinite(validity.endMs) ? validity.endMs : Infinity;
  const presentationRows = presentations.map(presentation => {
    const allFixations = Array.isArray(presentation.fixationPoints) ? presentation.fixationPoints : [];
    const fixations = allFixations.filter(fixation => {
      const at = finite(fixation.startMs) ?? 0;
      return at >= start && at <= end;
    });
    const insideFlags = fixations.map(fixation => fixationInsideAoi(fixation, aoiRow.aoi));
    const inside = fixations.filter((_fixation, index) => insideFlags[index]);
    let visits = 0;
    insideFlags.forEach((isInside, index) => {
      if (isInside && (index === 0 || !insideFlags[index - 1]
        || fixations[index].acceptedSegmentIndex !== fixations[index - 1].acceptedSegmentIndex)) visits += 1;
    });
    return {
      presentation,
      fixations,
      inside,
      visits,
      reached: inside.length > 0,
      first: inside.length ? finite(inside[0].startMs) : null,
      observation: finite(presentation.validObservationDurationMs) ?? 0,
    };
  });
  const fixations = presentationRows.flatMap(item => item.fixations);
  const inside = presentationRows.flatMap(item => item.inside);
  const durations = inside.map(fixation => finite(fixation.durationMs)).filter(Number.isFinite);
  const dwell = durations.reduce((sum, value) => sum + value, 0);
  const observation = presentationRows.reduce((sum, item) => sum + item.observation, 0);
  const shareDwell = presentationRows.reduce((sum, item) => sum + Math.min(item.observation,
    item.inside.reduce((total, point) => total + Math.max(0, finite(point.durationMs) ?? 0), 0)), 0);
  const confidence = mean(presentations.map(item => finite(item.meanConfidence)));
  const visits = presentationRows.reduce((sum, item) => sum + item.visits, 0);
  const revisits = presentationRows.reduce((sum, item) => sum + Math.max(0, item.visits - 1), 0);
  const reachedCount = presentationRows.filter(item => item.reached).length;
  const reached = reachedCount > 0;
  const first = quantile(presentationRows.map(item => item.first).filter(Number.isFinite), 0.5);
  if (observation <= 0) return metricBase(metricId, row, {
    ...scope, observationDurationMs: presentations.some(item => Number.isFinite(item.validObservationDurationMs)) ? 0 : null,
    reason: 'valid_observation_missing',
    blockId: aoiRow.blockId,
    stimulusId: aoiRow.stimulusId,
    aoiId: aoiRow.aoi.id,
    nObservations: 0,
  });
  const common = {
    ...scope,
    status: 'computed',
    observationDurationMs: observation,
    nObservations: reachMetric ? presentations.length : fixations.length,
    signalConfidence: confidence,
    blockId: aoiRow.blockId,
    stimulusId: aoiRow.stimulusId,
    aoiId: aoiRow.aoi.id,
    algorithm: reachAlgorithm || gazeAlgorithm(presentations[0]),
    presentationCoverage,
  };
  const values = {
    'aoi.gaze_on_target_pct': [round(shareDwell / observation * 100), shareDwell, observation],
    'aoi.dwell_time_ms': [round(dwell), dwell, observation],
    'aoi.dwell_time_pct': [round(shareDwell / observation * 100), shareDwell, observation],
    'aoi.fixation_count': [inside.length, inside.length, fixations.length],
    'aoi.fixation_rate_per_min': [observation ? round(inside.length * 60000 / observation) : 0, inside.length, observation],
    'aoi.fixation_duration_median_ms': [round(quantile(durations, 0.5)), null, durations.length],
    'aoi.fixation_duration_mean_ms': [round(mean(durations)), null, durations.length],
    'aoi.target_reached': [reached, reached ? 1 : 0, 1],
    'aoi.target_reached_pct': [round(reachedCount / presentations.length * 100), reachedCount, presentations.length],
    'aoi.visit_count': [visits, visits, fixations.length],
    'aoi.revisit_count': [revisits, revisits, fixations.length],
  };
  if (metricId === 'aoi.ttff_ms') {
    if (presentationRows.some(item => item.reached && item.first == null)) {
      return metricBase(metricId, row, { ...common, status: 'no_data', reason: 'fixation_onset_missing' });
    }
    return metricBase(metricId, row, {
      ...common,
      value: first,
      status: reached ? 'computed' : 'no_event',
      reason: reached ? null : 'target_not_reached_before_presentation_end',
      numerator: first,
      denominator: 1,
    });
  }
  const value = values[metricId];
  if (!value) return metricBase(metricId, row, { ...common, reason: 'metric_not_supported' });
  return metricBase(metricId, row, {
    ...common,
    value: value[0],
    numerator: value[1],
    denominator: value[2],
    status: value[0] == null ? (inside.length ? 'failed' : 'no_event') : 'computed',
    reason: value[0] == null ? (inside.length ? 'metric_calculation_failed' : 'no_fixation_in_aoi') : null,
  });
}

function buildAoiRows(row, protocol, query, selectedPresentations) {
  const available = (selectedPresentations ?? presentationAttempts(row).filter(entry => entry.includedInDefault))
    .filter(entry => matchesTrialFilters(entry, query));
  const byScope = indexPresentationScopes(available);
  const requested = query.metricIds.filter(metricId => metricId.startsWith('aoi.'));
  return protocolAois(protocol, query).map(aoiRow => {
    const presentations = byScope.get(presentationScopeKey(aoiRow)) || [];
    return {
      aoi: aoiRow.aoi,
      metrics: requested.map(metricId => aoiMetric(metricId, row, aoiRow, presentations)),
      blockId: aoiRow.blockId,
      stimulusId: aoiRow.stimulusId,
      presentation: presentations[0] || null,
      presentations,
    };
  });
}

function selectPresentation(row, query) {
  return presentationAttempts(row).find(entry => entry.includedInDefault && matchesTrialFilters(entry, query)) || null;
}

function selectPresentations(row, query) {
  const available = presentationAttempts(row).filter(entry => entry.includedInDefault && matchesTrialFilters(entry, query));
  const first = available[0];
  if (!first) return [];
  return available.filter(presentation => (
    String(presentation.blockId) === String(first.blockId)
    && normalizeStimulusId(presentation.stimulusId) === normalizeStimulusId(first.stimulusId)
  ));
}

function aggregatePresentationGrid(presentations) {
  const first = presentations[0];
  const width = Number(first?.grid?.width || 0);
  const height = Number(first?.grid?.height || 0);
  const expected = width * height;
  if (!width || !height || !expected) return { width: 0, height: 0, values: [], maxValue: 0 };
  const values = new Array(expected).fill(0);
  presentations.forEach(presentation => {
    const grid = presentation?.grid || {};
    if (Number(grid.width) !== width || Number(grid.height) !== height || !Array.isArray(grid.values) || grid.values.length !== expected) return;
    grid.values.forEach((value, index) => { values[index] += finite(value) ?? 0; });
  });
  const maxValue = Math.max(...values, 0);
  return {
    width,
    height,
    values: maxValue > 0 ? values.map(value => round(value / maxValue, 6)) : values,
    maxValue: maxValue > 0 ? 1 : 0,
  };
}

function normalizedGrid(presentation) {
  const grid = presentation?.grid || {};
  const values = Array.isArray(grid.values) ? grid.values.map(value => finite(value) ?? 0) : [];
  const maxValue = values.length ? Math.max(...values, 0) : 0;
  return {
    width: Number(grid.width || 0),
    height: Number(grid.height || 0),
    values: maxValue > 0 ? values.map(value => round(value / maxValue, 6)) : values,
    maxValue: maxValue > 0 ? 1 : 0,
  };
}

function stimulusDescriptor(presentation) {
  const id = normalizeStimulusId(presentation?.stimulusId);
  return {
    id,
    version: String(presentation?.stimulusVersion || '1'),
    name: presentation?.stimulusName || id,
    type: presentation?.stimulusType || 'image',
    contentUrl: /^\d+$/.test(id) ? `/stimuli/${id}/content` : null,
    intrinsicWidth: finite(presentation?.intrinsicWidth),
    intrinsicHeight: finite(presentation?.intrinsicHeight),
  };
}

function buildHeatmapData(row, query, selectedPresentations) {
  const presentations = selectedPresentations ?? selectPresentations(row, query);
  const presentation = presentations[0] || null;
  const missing = presentations.find(item => item.validTimePresent && item.validTimeReason);
  if (!presentation || presentation.gazeMissing === true || missing) {
    return {
      status: 'no_data',
      reason: missing?.validTimeReason || presentation?.validTimeReason || 'gaze_presentation_missing',
      aggregationLevel: 'session',
      stimulus: presentation ? stimulusDescriptor(presentation) : null,
      coordinateSpace: 'stimulus_normalized_0_1',
      normalizationMode: 'fixation_duration_weighted',
      smoothing: { method: 'none', bandwidthNorm: null },
      equalParticipantWeight: false,
      grid: { width: 0, height: 0, values: [], maxValue: 0 },
      fixationPoints: [],
      nParticipants: row.participant_id ? 1 : 0,
      nSessions: 1,
      nFixations: 0,
      validObservationDurationMs: presentation?.validTimePresent ? null : 0,
      algorithm: GAZE_ALGORITHM,
    };
  }
  if (coordinateMappings(presentations).size > 1) return {
    ...buildHeatmapData({ ...row, features_payload: {} }, query),
    reason: 'gaze_coordinate_mappings_mixed', stimulus: stimulusDescriptor(presentation), nParticipants: 0,
  };
  const fixations = presentations.flatMap(item => Array.isArray(item.fixationPoints) ? item.fixationPoints : [])
    .map(fixation => ({
      x: round(finite(fixation.x), 6),
      y: round(finite(fixation.y), 6),
      durationMs: round(finite(fixation.durationMs)),
      signalConfidence: round(finite(fixation.signalConfidence), 4),
      startMs: round(finite(fixation.startMs)),
    }));
  return {
    status: 'computed',
    reason: presentations.some(item => item.fixationsTruncated === true) ? 'gaze_fixations_truncated' : null,
    aggregationLevel: 'session',
    stimulus: stimulusDescriptor(presentation),
    coordinateSpace: 'stimulus_normalized_0_1',
    normalizationMode: 'fixation_duration_weighted',
    smoothing: { method: 'none', bandwidthNorm: null },
    equalParticipantWeight: false,
    grid: aggregatePresentationGrid(presentations),
    fixationPoints: fixations,
    nParticipants: row.participant_id ? 1 : 0,
    nSessions: 1,
    nFixations: presentations.reduce((sum, item) => sum + (finite(item.fixationCountTotal) ?? item.fixationPoints?.length ?? 0), 0),
    validObservationDurationMs: presentations.reduce((sum, item) => sum + (finite(item.validObservationDurationMs) ?? 0), 0),
    algorithm: presentation.algorithm || GAZE_ALGORITHM,
  };
}

function buildSessionVisuals(row, protocol, query, { respectFilters = false, presentations = presentationAttempts(row) } = {}) {
  const unfilteredQuery = {
    ...query,
    filters: {
      ...query.filters,
      blockIds: [],
      stimulusIds: [],
      aoiIds: [],
      conditionIds: [],
    },
  };
  const contexts = new Map();
  const visualQuery = respectFilters ? query : unfilteredQuery;
  protocolAois(protocol, visualQuery).forEach(aoiRow => {
    const key = JSON.stringify([aoiRow.blockId, aoiRow.stimulusId]);
    if (!contexts.has(key)) contexts.set(key, aoiRow);
  });
  const byScope = indexPresentationScopes(presentations.filter(entry => matchesTrialFilters(entry, visualQuery)));
  const visuals = [];
  for (const context of contexts.values()) {
    const scopedQuery = {
      ...visualQuery,
      filters: {
        ...visualQuery.filters,
        blockIds: [context.blockId],
        stimulusIds: [context.stimulusId],
      },
    };
    const matches = byScope.get(presentationScopeKey(context)) || [];
    if (!matches.length && visualQuery.filters.conditionIds?.length) continue;
    for (const presentation of matches.length ? matches : [null]) {
      const selected = presentation ? [presentation] : [];
      const rows = buildAoiRows(row, protocol, scopedQuery, selected);
      const heatmap = buildHeatmapData(row, scopedQuery, selected);
      const stimulus = heatmap.stimulus || {
        id: context.stimulusId,
        version: '1',
        name: context.stimulusId,
        type: 'image',
        contentUrl: /^\d+$/.test(context.stimulusId) ? `/stimuli/${context.stimulusId}/content` : null,
        intrinsicWidth: null,
        intrinsicHeight: null,
      };
      visuals.push({
        ...attemptMetadata(presentation),
        status: heatmap.status,
        reason: heatmap.reason,
        blockId: context.blockId,
        blockName: context.blockName,
        presentationId: presentation?.presentationId || null,
        stimulus,
        coordinateSpace: 'stimulus_normalized_0_1',
        aoiRows: rows.map(item => ({ aoi: item.aoi, metrics: item.metrics })),
        heatmap: { ...heatmap, stimulus },
      });
    }
  }
  return visuals.sort((a, b) => (a.presentationIndex ?? Infinity) - (b.presentationIndex ?? Infinity));
}

function numericMetricValue(metric) {
  if (typeof metric?.value === 'boolean') return metric.value ? 1 : 0;
  return finite(metric?.value);
}

function sumMetricField(records, field) {
  const values = records.map(record => finite(record.metric?.[field])).filter(Number.isFinite);
  return values.length ? round(values.reduce((sum, value) => sum + value, 0)) : null;
}

function estimateCi95(values) {
  const stats = distribution(values);
  if (!stats || stats.n < 2) {
    return {
      value: stats?.mean ?? null,
      lower: null,
      upper: null,
      confidenceLevel: 0.95,
      method: 'insufficient_participants',
    };
  }
  const margin = 1.96 * stats.sd / Math.sqrt(stats.n);
  return {
    value: stats.mean,
    lower: round(stats.mean - margin),
    upper: round(stats.mean + margin),
    confidenceLevel: 0.95,
    method: 'normal_approximation_participant_means',
  };
}

function groupAlgorithm(records) {
  const contributing = records.filter(record => numericMetricValue(record.metric) != null);
  const methods = new Map();
  // Match the existing value contributors; missing sessions must not label their measurements.
  for (const record of contributing.length ? contributing : records) {
    const source = record.metric?.algorithm;
    const algorithm = {
      ...source,
      id: source?.id || 'participant-equal-summary',
      version: source?.version || 'legacy_summary',
      parametersHash: source?.parametersHash ?? null,
    };
    methods.set(sha256(algorithm), algorithm);
  }
  const algorithms = [...methods.keys()].sort().map(key => methods.get(key));
  if (!algorithms.length) return { id: 'participant-equal-summary', version: 'legacy_summary', parametersHash: null };
  if (algorithms.length === 1) return algorithms[0];
  return {
    id: algorithms.every(algorithm => algorithm.id === algorithms[0].id) ? algorithms[0].id : 'participant-equal-summary',
    version: 'mixed_versions',
    parametersHash: sha256({ methods: algorithms }),
  };
}

function buildGroupMetric(metricId, records, scope = null) {
  if (metricId.startsWith('physiology.') && hasMixedMethods(records
    .filter(record => numericMetricValue(record.metric) != null
      || record.metric?.reason === 'physiology_methods_mixed' && record.metric.denominator > 0)
    .map(record => record.metric?.algorithm?.version))) {
    records = records.map(record => ({ ...record, metric: { ...record.metric,
      value: null, status: 'no_data', reason: 'physiology_methods_mixed', nObservations: 0,
      numerator: null, denominator: null, observationDurationMs: null } }));
  }
  const participantRecords = new Map();
  records.forEach(record => {
    if (!participantRecords.has(record.participantId)) participantRecords.set(record.participantId, []);
    participantRecords.get(record.participantId).push(record);
  });
  const participantValues = [];
  participantRecords.forEach((participantMetrics, participantId) => {
    const usable = participantMetrics.filter(record => numericMetricValue(record.metric) != null);
    const value = mean(usable.map(record => numericMetricValue(record.metric)));
    if (value == null) return;
    participantValues.push({
      participantId,
      value: round(value),
      nObservations: usable.reduce((sum, record) => sum + (record.metric.nObservations || 0), 0),
    });
  });
  const values = participantValues.map(item => item.value);
  const stats = distribution(values);
  const statuses = [...new Set(records.map(record => record.metric?.status).filter(Boolean))];
  const status = values.length
    ? 'computed'
    : (statuses.length === 1 ? statuses[0] : 'no_data');
  const reason = values.length
    ? null
    : (records.find(record => record.metric?.reason)?.metric.reason || 'metric_data_missing');
  const measurementRecords = records.filter(record => ['computed', 'no_event'].includes(record.metric?.status));
  const coverage = records.map(record => record.metric?.presentationCoverage).filter(Boolean);
  return {
    metricId,
    unit: CATALOG_BY_ID.get(metricId)?.unit ?? null,
    status,
    reason,
    nParticipants: participantValues.length,
    nObservations: records.reduce((sum, record) => sum + (record.metric?.nObservations || 0), 0),
    numerator: sumMetricField(measurementRecords, 'numerator'),
    denominator: sumMetricField(measurementRecords, 'denominator'),
    observationDurationMs: sumMetricField(measurementRecords, 'observationDurationMs'),
    ...(coverage.length ? { presentationCoverage: {
      total: coverage.reduce((sum, item) => sum + item.total, 0),
      observed: coverage.reduce((sum, item) => sum + item.observed, 0),
    } } : {}),
    median: stats?.median ?? null,
    q1: stats?.q1 ?? null,
    q3: stats?.q3 ?? null,
    mean: stats?.mean ?? null,
    sd: stats?.sd ?? null,
    min: stats?.min ?? null,
    max: stats?.max ?? null,
    estimateCi95: estimateCi95(values),
    participantValues,
    ...(scope ? { scope } : {}),
    algorithm: groupAlgorithm(records),
  };
}

function qcCountTemplate() {
  return { valid: 0, borderline: 0, invalid: 0, notComputed: 0 };
}

function addQcCount(counts, status) {
  const key = status === 'not_computed' ? 'notComputed' : status;
  if (Object.hasOwn(counts, key)) counts[key] += 1;
  else counts.notComputed += 1;
}

function deviceClass(row) {
  const tech = row.features_payload?.meta?.tech || {};
  return String(tech.deviceClass || tech.device || 'unknown').slice(0, 64);
}

function buildGroupSummary(rows, query, protocol = null, excludedSessions = []) {
  const participantMap = new Map();
  rows.forEach(row => {
    const participant = String(row.participant_id || `session-${row.id}`);
    if (!participantMap.has(participant)) participantMap.set(participant, []);
    participantMap.get(participant).push(row);
  });
  const metricRecords = [];
  const metrics = query.metricIds.filter(id => id !== 'viz.heatmap' && !id.startsWith('aoi.')).map(metricId => {
    const records = rows.map(row => ({
      participantId: String(row.participant_id || `session-${row.id}`),
      metric: buildSessionMetrics(row, { ...query, metricIds: [metricId] })[0],
    }));
    metricRecords.push(...records);
    return buildGroupMetric(metricId, records);
  });

  if (protocol) {
    const aoiMetricIds = query.metricIds.filter(metricId => metricId.startsWith('aoi.'));
    const groupedAoiRecords = new Map();
    const mappingsByScope = new Map();
    const aoiRows = protocolAois(protocol, query);
    aoiRows.forEach(aoiRow => aoiMetricIds.forEach(metricId => {
      groupedAoiRecords.set(JSON.stringify([
        metricId, aoiRow.blockId, aoiRow.stimulusId, aoiRow.aoi.id,
      ]), []);
    }));
    rows.forEach(row => {
      const participantId = String(row.participant_id || `session-${row.id}`);
      buildAoiRows(row, protocol, query).forEach(aoiRow => {
        const scope = presentationScopeKey(aoiRow);
        if (!mappingsByScope.has(scope)) mappingsByScope.set(scope, new Set());
        const mappings = mappingsByScope.get(scope);
        for (const mapping of coordinateMappings(aoiRow.presentations)) mappings.add(mapping);
        aoiRow.metrics.forEach(metric => {
          const key = JSON.stringify([metric.metricId, aoiRow.blockId, aoiRow.stimulusId, aoiRow.aoi.id]);
          groupedAoiRecords.get(key)?.push({ participantId, metric });
        });
      });
    });
    aoiRows.forEach(aoiRow => {
      aoiMetricIds.forEach(metricId => {
        const key = JSON.stringify([
          metricId, aoiRow.blockId, aoiRow.stimulusId, aoiRow.aoi.id,
        ]);
        const records = groupedAoiRecords.get(key) || [];
        if (mappingsByScope.get(presentationScopeKey(aoiRow))?.size > 1) records.forEach(record => {
          record.metric = { ...record.metric, value: null, status: 'no_data', reason: 'gaze_coordinate_mappings_mixed',
            nObservations: 0, numerator: null, denominator: null, observationDurationMs: null };
        });
        metricRecords.push(...records);
        metrics.push(buildGroupMetric(metricId, records, {
          sessionId: null,
          blockId: aoiRow.blockId,
          trialId: null,
          presentationId: null,
          stimulusId: aoiRow.stimulusId,
          aoiId: aoiRow.aoi.id,
        }));
      });
    });
  }

  const qcCounts = qcCountTemplate();
  rows.forEach(row => addQcCount(qcCounts, String(row.qc_validity || 'not_computed').toLowerCase()));
  const qcByChannel = query.filters.qcChannels.map(channel => {
    const counts = { channel, ...qcCountTemplate() };
    rows.forEach(row => addQcCount(counts, channelQc(row, channel).status));
    return counts;
  });

  const devices = new Map();
  rows.forEach(row => {
    const key = deviceClass(row);
    if (!devices.has(key)) devices.set(key, { participants: new Set(), sessions: 0 });
    const bucket = devices.get(key);
    bucket.participants.add(String(row.participant_id || `session-${row.id}`));
    bucket.sessions += 1;
  });
  const deviceCounts = Array.from(devices, ([key, value]) => ({
    deviceClass: key,
    participantCount: value.participants.size,
    sessionCount: value.sessions,
  }));

  const missingReasons = new Map();
  const countMissing = reason => {
    if (!reason) return;
    missingReasons.set(reason, (missingReasons.get(reason) || 0) + 1);
  };
  metricRecords.forEach(record => {
    if (record.metric?.status !== 'computed') countMissing(record.metric?.reason || record.metric?.status);
  });
  excludedSessions.forEach(item => countMissing(item?.reasonCode));
  const missingness = Array.from(missingReasons, ([reasonCode, count]) => ({ reasonCode, count }));
  const physiologyCoverage = groupPhysiologyCoverage(rows, query.filters);

  return {
    nParticipants: participantMap.size,
    nSessions: rows.length,
    nObservations: metrics.reduce((maximum, metric) => Math.max(maximum, metric.nObservations || 0), 0),
    qcCounts,
    qcByChannel,
    deviceCounts,
    missingness,
    ...(physiologyCoverage ? { physiologyCoverage } : {}),
    metrics,
  };
}

function buildGroupHeatmap(rows, query) {
  const selected = rows.map(row => ({ row, presentations: selectPresentations(row, query) }));
  const mappings = coordinateMappings(selected.flatMap(item => item.presentations));
  if (mappings.size > 1) return {
    ...buildHeatmapData(rows[0] || { features_payload: {} }, query, selected[0]?.presentations || []),
    status: 'no_data', reason: 'gaze_coordinate_mappings_mixed', aggregationLevel: 'group',
    equalParticipantWeight: true, nParticipants: 0, nSessions: rows.length,
    grid: { width: 0, height: 0, values: [], maxValue: 0 }, fixationPoints: [], nFixations: 0, validObservationDurationMs: 0,
  };
  const participantGrids = new Map();
  let template = null;
  selected.forEach(({ row, presentations }) => {
    const presentation = presentations[0];
    const sessionHeatmap = buildHeatmapData(row, query, presentations);
    if (!presentation || sessionHeatmap.status !== 'computed') return;
    const grid = sessionHeatmap.grid;
    if (!grid.width || !grid.height || !grid.values.length) return;
    if (!template) template = { presentation, grid };
    if (grid.width !== template.grid.width || grid.height !== template.grid.height) return;
    const participant = String(row.participant_id || `session-${row.id}`);
    if (!participantGrids.has(participant)) participantGrids.set(participant, []);
    participantGrids.get(participant).push(grid.values);
  });
  if (!template) {
    return {
      ...buildHeatmapData(rows[0] || { features_payload: {} }, query, selected[0]?.presentations || []),
      aggregationLevel: 'group',
      equalParticipantWeight: true,
      nParticipants: 0,
      nSessions: rows.length,
    };
  }
  const perParticipant = [];
  participantGrids.forEach(grids => {
    perParticipant.push(template.grid.values.map((_value, index) => mean(grids.map(grid => grid[index])) || 0));
  });
  const values = template.grid.values.map((_value, index) => mean(perParticipant.map(grid => grid[index])) || 0);
  const maxValue = Math.max(...values, 0);
  return {
    status: 'computed',
    reason: null,
    aggregationLevel: 'group',
    stimulus: stimulusDescriptor(template.presentation),
    coordinateSpace: 'stimulus_normalized_0_1',
    normalizationMode: 'fixation_duration_weighted',
    smoothing: { method: 'none', bandwidthNorm: null },
    equalParticipantWeight: true,
    grid: {
      width: template.grid.width,
      height: template.grid.height,
      values: maxValue ? values.map(value => round(value / maxValue, 6)) : values,
      maxValue: maxValue ? 1 : 0,
    },
    fixationPoints: [],
    nParticipants: perParticipant.length,
    nSessions: rows.length,
    nFixations: selected.reduce((sum, { presentations }) => sum + presentations
      .reduce((count, presentation) => count + (finite(presentation.fixationCountTotal) ?? presentation.fixationPoints?.length ?? 0), 0), 0),
    validObservationDurationMs: selected.reduce((sum, { presentations }) => sum + presentations
      .reduce((duration, presentation) => duration + (finite(presentation.validObservationDurationMs) || 0), 0), 0),
    algorithm: gazeAlgorithm(template.presentation, 'participant-equal-heatmap'),
  };
}

function exportMetric(metric, sourceKind, context = {}) {
  return {
    metricId: metric.metricId,
    value: metric.value ?? metric.median ?? null,
    unit: metric.unit ?? null,
    status: metric.status,
    reason: metric.reason ?? null,
    numerator: metric.numerator ?? null,
    denominator: metric.denominator ?? null,
    nParticipants: metric.nParticipants ?? null,
    nObservations: metric.nObservations ?? null,
    observationDurationMs: metric.observationDurationMs ?? null,
    ...(metric.presentationCoverage ? { presentationCoverage: metric.presentationCoverage } : {}),
    scope: metric.scope || null,
    algorithm: metric.algorithm || null,
    sourceKind,
    ...context,
  };
}

function taskAttemptExportRows(row, query, presentations, budget) {
  if (query.filters?.aoiIds?.length) return [];
  const identity = entry => JSON.stringify([textId(entry.presentationId), textId(entry.blockId ?? entry.block), textId(entry.trialId)]);
  const byIdentity = new Map();
  for (const entry of presentations) {
    const key = identity(entry);
    byIdentity.set(key, byIdentity.has(key) ? null : entry);
  }
  const sources = taskTrials(row, query).map(result => ({ result,
    entry: result.presentationId == null ? null : byIdentity.get(identity(result)) }));
  sources.push(...presentations.filter(entry => entry.attemptStatus === 'interrupted' && matchesTrialFilters(entry, query))
    .map(entry => ({ result: null, entry })));
  if (sources.length * 3 > budget.remaining) {
    throw new HttpError(413, 'Select fewer sessions or a shorter date range', 'export_output_limit');
  }
  budget.remaining -= sources.length * 3;
  const observationIndex = taskObservationIndex(row);
  return sources.flatMap(({ result, entry }) => {
    const passiveTrial = result && passive(result);
    const required = result ? responseRequired(result) : null;
    const ambiguous = entry?.attemptStatus === 'ambiguous' || result?.presentationId != null
      && byIdentity.has(identity(result)) && byIdentity.get(identity(result)) === null;
    const context = { ...attemptMetadata(entry), ...validTimeMetadata(result),
      presentationId: result?.presentationId ?? entry?.presentationId ?? null,
      attempt: result?.attempt ?? entry?.attempt ?? null,
      attemptStatus: ambiguous ? 'ambiguous'
        : result ? result.qualityValid === false ? 'excluded' : result.qualityValid === true ? 'accepted' : 'unknown' : 'interrupted',
      qualityValid: ambiguous ? null : result?.qualityValid ?? null,
      qualityIssueCodes: ambiguous ? ['presentation_attempt_ambiguous'] : result?.qualityIssueCodes ?? entry?.qualityIssueCodes ?? [],
      includedInDefault: Boolean(result && result.qualityValid !== false && !ambiguous),
      sourceKind: 'task_attempt', sessionId: Number(row.id), participantId: row.participant_id ?? null,
      trialLabel: { ru: `Проба ${result?.sourceTrialIndex != null ? result.sourceTrialIndex + 1 : result?.trialId ?? entry?.trialId ?? ''}`,
        en: `Trial ${result?.sourceTrialIndex != null ? result.sourceTrialIndex + 1 : result?.trialId ?? entry?.trialId ?? ''}` },
      observationDurationMs: result ? taskObservationDuration(row, [result], observationIndex) : null,
      nParticipants: row.participant_id ? 1 : 0, nObservations: result ? 1 : 0, responseRequired: required,
      scope: { sessionId: Number(row.id), blockId: textId(result?.blockId ?? result?.block ?? entry?.blockId),
        trialId: textId(result?.trialId ?? entry?.trialId), presentationId: textId(result?.presentationId ?? entry?.presentationId),
        stimulusId: textId(result?.stimulusId ?? entry?.stimulusId), aoiId: null },
      algorithm: { id: 'recorded-task-attempt', version: '1.0.0', parametersHash: null } };
    const recordedRt = result && !passiveTrial && finite(result.rt) !== null && result.rt >= 0 ? result.rt : null;
    return [['task.rt_ms', recordedRt, 'ms'],
      ['task.correct', result && !passiveTrial && typeof result.correct === 'boolean' ? result.correct : null, 'boolean'],
      ['task.responded', result && !passiveTrial ? result.response != null : null, 'boolean']].map(([metricId, value, unit]) => ({
        ...context, metricId, value, unit,
        status: !result ? 'no_data' : passiveTrial ? 'not_applicable' : value === null ? 'no_data' : 'computed',
        reason: !result ? context.qualityIssueCodes[0] || 'trial_result_missing' : passiveTrial ? 'response_not_required'
          : value === null ? required && result.response == null ? 'no_response' : 'rt_not_recorded' : null,
      }));
  });
}

const textId = value => value == null ? null : String(value);

function buildExportBundle(hydrated, content = 'both') {
  const { snapshot, sessionRows, protocol } = hydrated;
  const query = snapshot.queryEcho;
  const attemptBudget = { remaining: 25000 };
  const attemptRows = content === 'summary' ? null : sessionRows.flatMap(row =>
    taskAttemptExportRows(row, query, presentationAttempts(row), attemptBudget));
  const sessions = sessionRows.map(row => {
    const presentations = presentationAttempts(row);
    const trials = trialSummary(row, query, presentations);
    return {
      sessionId: Number(row.id),
      participantId: row.participant_id || null,
      metrics: buildSessionMetrics(row, query),
      qualityAssessment: assessMetricQuality(row.features_payload || {}, { serverAcknowledged: !!row.features_payload }),
      connectedness: buildConnectedness(row, query),
      ...(query.mode === 'session' ? { physiologyIntervals: intervalData(row, query) } : {}),
      trialCounts: trials.counts,
      trialAttempts: trialAttemptDetails(row, query),
      exclusions: trials.exclusions,
      presentations: buildSessionVisuals(row, protocol, query, { respectFilters: true, presentations }).map(({ heatmap, ...context }) => context),
      aoiRows: buildAoiRows(row, protocol, query, presentations.filter(entry => entry.includedInDefault))
        .map(item => ({ aoi: item.aoi, metrics: item.metrics })),
    };
  });
  const group = query.mode === 'group'
    ? buildGroupSummary(sessionRows, query, protocol, snapshot.excludedSessions)
    : null;
  const dataDictionary = query.metricIds.map(metricId => {
    const metric = CATALOG_BY_ID.get(metricId) || {};
    return {
      metricId,
      label: metric.label || { ru: metricId, en: metricId },
      unit: metric.unit ?? null,
      description: metric.description || null,
    };
  });
  if (content !== 'summary') dataDictionary.push(
    { metricId: 'task.rt_ms', label: { ru: 'Время реакции отдельной попытки', en: 'Recorded attempt reaction time' }, unit: 'ms', description: null },
    { metricId: 'task.correct', label: { ru: 'Правильность ответа попытки', en: 'Recorded attempt correctness' }, unit: 'boolean', description: null },
    { metricId: 'task.responded', label: { ru: 'Ответ в попытке', en: 'Recorded attempt response presence' }, unit: 'boolean', description: null });
  const observations = sessions.reduce((sum, session) => (
    sum + session.metrics.reduce((metricSum, metric) => metricSum + (metric.nObservations || 0), 0)
  ), 0);
  return {
    contractVersion: '1.0',
    kind: 'analytics_export',
    generatedAt: new Date().toISOString(),
    content,
    snapshot,
    counts: {
      participants: snapshot.includedParticipantIds.length,
      sessions: snapshot.includedSessionIds.length,
      observations: group?.nObservations ?? observations,
    },
    summary: content === 'long' ? null : {
      session: query.mode === 'session' ? (sessions[0] || null) : null,
      group,
      modelResult: null,
    },
    longData: content === 'summary' ? null : [
      ...attemptRows,
      ...sessions.flatMap(session => [
        ...session.metrics.map(metric => exportMetric(metric, 'session_summary', {
          sessionId: session.sessionId,
          participantId: session.participantId,
        })),
        ...intervalExportRows(session.physiologyIntervals, query.metricIds, {
          sessionId: session.sessionId,
          participantId: session.participantId,
        }),
        ...session.presentations.flatMap(presentation => presentation.aoiRows.flatMap(aoiRow => aoiRow.metrics.map(metric => exportMetric(metric, 'session_aoi', {
          ...attemptMetadata(presentation),
          sessionId: session.sessionId,
          participantId: session.participantId,
          aoiId: aoiRow.aoi.id,
          aoiName: aoiRow.aoi.name,
          aoiOrder: aoiRow.aoi.order,
        })))),
      ]),
      ...(group ? group.metrics.map(metric => exportMetric(metric, 'group_summary', {
        statistic: 'participant_median',
      })) : []),
    ],
    dataDictionary,
    provenance: {
      source: 'analysis_snapshot',
      attemptMethod: 'presentation_attempts.v1',
      defaultAttemptPolicy: 'exclude_rejected_and_ambiguous',
      frontend: snapshot.versions.frontend,
      exportContract: '1.0',
      backend: snapshot.versions.backend,
      metricsCatalog: snapshot.versions.metricsCatalog,
      qcRules: snapshot.versions.qcRules,
    },
  };
}

module.exports = {
  CATALOG_BY_ID,
  GAZE_ALGORITHM,
  buildAoiRows,
  buildExportBundle,
  buildGroupHeatmap,
  buildGroupSummary,
  buildHeatmapData,
  buildSessionVisuals,
  buildSessionMetrics,
  channelQc,
  distribution,
  finite,
  fixationInsideAoi,
  inconsistentFixationDuration,
  metricBase,
  normalizedGrid,
  protocolAois,
  quantile,
  round,
  selectPresentation,
  selectPresentations,
};
