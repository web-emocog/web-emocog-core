export const JOURNAL_LIMIT = 1800;
const finite = value => Number.isFinite(value) ? value : null;
const flag = value => typeof value === 'boolean' ? Number(value) : null;

// Only known codes cross the diagnostic boundary; never retain arbitrary error text.
export const REASON_CODES = Object.freeze([
  'unspecified', 'ok', 'candidate', 'accepted', 'rejected', 'held', 'pending', 'no_estimate',
  'confidence_unavailable', 'low_confidence', 'low_conf', 'no_bpm', 'low_agreement',
  'hold_low_conf', 'hold_no_bpm', 'hold_low_agreement', 'upshift_guard', 'downshift_guard',
  'delta_limit', 'physio_limit', 'low_sqi', 'low_continuity', 'high_motion',
  'high_luma_change', 'low_exposure', 'high_exposure', 'high_luma_std', 'high_specular',
  'low_skin_pixels', 'high_clipping', 'subharmonic_guard', 'low_resp_coupling', 'low_snr',
  'high_agreement_delta', 'low_pqi', 'streak', 'unstable', 'engine_rejected',
  'outside_physiological_range', 'hold_without_current_confirmation', 'held_last_valid',
  'high_confidence', 'low_requires_confirmation', 'high_requires_confirmation',
  'low_confirmed', 'high_confirmed', 'valid_time_warmup', 'constant_roi_rgb', 'roi_rgb_reacquiring',
  'publication_clock_invalid', 'publication_confidence_invalid', 'publication_quality_conflict',
]);
export const STATE_CODES = Object.freeze({ no_estimate: 0, candidate: 1, rejected: 2,
  accepted: 3, held: 4, pending: 5, no_collector_sample: 6 });
const reasonCode = value => Math.max(0, REASON_CODES.indexOf(value));
const PUBLICATION_COLUMNS = ['sourceTimestampMs', 'sourceWallTimestampMs', 'tMs', 'value', 'confidence'];
const FEATURE_COLUMNS = ['snrDb', 'signal01', 'peakRatio', 'fftAcDelta', 'specEntropy', 'nsqi',
  'agreement01', 'agreementDeltaBpm', 'continuity01', 'motionAvg', 'lumaDeltaAvg',
  'lumaMeanAvg', 'lumaStdAvg', 'clippedRatioAvg', 'specularRatioAvg', 'qAvg',
  'respSnrDb', 'respPeakRatio', 'subharmonicAltBpm', 'subharmonicAltScoreRatio',
  'subharmonicAltPowerRatio', 'subharmonicAltSnrDelta', 'subharmonicBlock'];
const ENGINE_COLUMNS = ['sourceTimestampMs', 'sourceWallTimestampMs', 'tMs',
  'bpmRaw', 'bpmSmoothed', 'bpmCandidate', 'bpmPublished', 'hrConfidence',
  'enginePublished', 'engineValid', 'hrSmoothingHeld', 'engineReasonCode', 'gateFailReason',
  'safeGatePresent', 'safeGateOk', 'safeGateReasonCode', 'hrCandidateState',
  'rrRaw', 'rrEngineRate', 'rrConfidence', 'rrEnginePublished', 'rrHeld', 'rrReasonCode', 'rrCandidateState',
  ...FEATURE_COLUMNS, 'gatePass01', 'gateStreakCount', 'gateStd3', 'gateMaxStep3', 'pqiUsed', 'halfFreqRescue',
  'collectorHr', 'collectorRr', 'collectorHrState', 'collectorRrState', 'collectorHrReasonCode'];
const index = Object.fromEntries(ENGINE_COLUMNS.map((key, i) => [key, i]));

export function freshPublicationValues(sample) {
  return {
    hr: sample?.published === true && sample?.held !== true ? finite(sample.bpm) : null,
    rr: sample?.respirationPending !== true ? finite(sample?.respRate) : null,
  };
}

// Coverage owns only source-clock intervals, never held values or extrapolated tails.
export function observeFresh(channel, value, timestamp, cadence) {
  if (!Number.isFinite(value)) { channel.previous = null; channel.fresh = false; return; }
  const gap = channel.previous === null ? 0 : timestamp - channel.previous;
  if (gap > 0 && gap <= cadence + Math.min(250, cadence / 2)) channel.observedMs += gap;
  channel.previous = timestamp;
  channel.last = { value, timestamp };
  channel.fresh = true;
}

function boundedSeries(columns) {
  const rows = [];
  let total = 0;
  return {
    append(row) {
      rows[total % JOURNAL_LIMIT] = row;
      total++;
      return row;
    },
    latest() { return total ? rows[(total - 1) % JOURNAL_LIMIT] : null; },
    snapshot() {
      const start = total > JOURNAL_LIMIT ? total % JOURNAL_LIMIT : 0;
      return { columns: [...columns], rows: [...rows.slice(start), ...rows.slice(0, start)].map(row => [...row]),
        total, retained: rows.length, dropped: total - rows.length, truncated: total > rows.length };
    },
  };
}

const measuredSource = source => source?.phase === 'measuring' && Number.isFinite(source.timestamp)
  && Number.isFinite(source.began) && Number.isFinite(source.measurementBegan)
  && source.timestamp >= source.measurementBegan;
const sourceValues = source => [source.timestamp, finite(source.wallTimestamp), source.timestamp - source.began];

export function createPublicationJournal() {
  const hr = boundedSeries(PUBLICATION_COLUMNS), rr = boundedSeries(PUBLICATION_COLUMNS);
  const emissions = boundedSeries(ENGINE_COLUMNS);
  return {
    recordSample(sample, source) {
      if (!sample || !measuredSource(source)) return;
      const values = freshPublicationValues(sample);
      if (values.hr !== null) hr.append([...sourceValues(source), values.hr, finite(sample.confidence)]);
      if (values.rr !== null) rr.append([...sourceValues(source), values.rr, finite(sample.respConf)]);
    },
    recordEngine(output, source) {
      if (!output || !measuredSource(source)) return null;
      const f = output.features || {};
      const hrReason = REASON_CODES[reasonCode(output.publishReason)];
      const rrReason = f.respHeld === true ? 'held' : !Number.isFinite(f.respRateRaw) ? 'no_estimate'
        : !Number.isFinite(f.respConf) ? 'confidence_unavailable' : f.respConf < .20 ? 'low_confidence'
        : f.respPublished === false ? 'rejected' : 'candidate';
      const hrState = hrReason.startsWith('hold_') ? 'held' : output.published === true ? 'candidate'
        : [output.bpmRaw, output.bpmCandidate, output.bpmPublished].some(Number.isFinite) ? 'rejected' : 'no_estimate';
      const rrState = rrReason === 'held' ? 'held' : rrReason === 'candidate' ? 'candidate'
        : Number.isFinite(f.respRateRaw) ? 'rejected' : 'no_estimate';
      const row = emissions.append([...sourceValues(source),
        ...['bpmRaw', 'bpmSmoothed', 'bpmCandidate', 'bpmPublished', 'confidence'].map(key => finite(output[key])),
        flag(output.published), flag(output.valid), flag(f.hrSmoothingHeld), reasonCode(hrReason), reasonCode(output.gateFailReason),
        Number(output.safeGate != null), flag(output.safeGate?.ok), reasonCode(output.safeGate?.reason), STATE_CODES[hrState],
        finite(f.respRateRaw), finite(f.respRate), finite(f.respConf), flag(f.respPublished), flag(f.respHeld),
        reasonCode(rrReason), STATE_CODES[rrState], ...FEATURE_COLUMNS.map(key => finite(f[key])),
        ...['gatePass01', 'gateStreakCount', 'gateStd3', 'gateMaxStep3', 'pqiUsed'].map(key => finite(output[key])),
        typeof output.halfFreqRescue === 'boolean' ? Number(output.halfFreqRescue) : finite(output.halfFreqRescue),
        null, null, STATE_CODES.no_collector_sample, STATE_CODES.no_collector_sample, reasonCode('unspecified')]);
      return { row, hrReason, rrReason };
    },
    completeEmission(emission, sample) {
      if (!emission || !sample) return;
      const values = freshPublicationValues(sample), row = emission.row;
      row[index.collectorHr] = values.hr;
      row[index.collectorRr] = values.rr;
      row[index.collectorHrState] = STATE_CODES[values.hr !== null ? 'accepted' : sample.held === true ? 'held' : 'rejected'];
      row[index.collectorRrState] = STATE_CODES[values.rr !== null ? 'accepted' : sample.respirationPending === true ? 'pending' : 'rejected'];
      row[index.collectorHrReasonCode] = reasonCode(sample.publicationReason);
    },
    latest() { return { hr: hr.latest(), rr: rr.latest() }; },
    snapshot() {
      return { sourceClock: 'capture_performance_ms', elapsedOrigin: 'camera_start',
        acceptance: 'collector_fresh_same_as_observeFresh',
        diagnosticScope: 'engine_candidates_are_not_collector_acceptance',
        reasonCodes: [...REASON_CODES], stateCodes: { ...STATE_CODES },
        reasonColumns: ['engineReasonCode', 'gateFailReason', 'safeGateReasonCode', 'rrReasonCode', 'collectorHrReasonCode'],
        hr: hr.snapshot(), rr: rr.snapshot(), engine: emissions.snapshot() };
    },
  };
}
