const { heartRateConfidenceProfiles, respirationSeriesSummary } = require('../../shared/passive-metrics');
const { covered } = require('../../shared/physiology-explorer');

const MAX_CELLS = 1200;
const PROFILE_IDS = ['all', 'medium', 'high'];
function channelCoverage(totals, duration, mixed) {
  return totals.map(total => total.duration === 0 || mixed ? null : {
    percent: Math.round(1000 * total.observed / total.duration) / 10,
    observedMs: total.observed,
    measuredDurationMs: total.duration,
    partial: total.duration !== duration
  });
}

function groupPhysiologyCoverage(rows, filters = {}) {
  if (['stimulusIds', 'conditionIds', 'aoiIds'].some(key => filters[key]?.length)) return null;
  const blockIds = filters.blockIds?.length ? new Set(filters.blockIds) : null;
  const matrix = new Map();
  let truncated = false, hasData = false;
  for (const row of rows) {
    const data = row.features_payload?.physiology_intervals;
    if (data?.schemaVersion !== 'physiology_intervals.v1' || !row.participant_id || !Array.isArray(data.blocks)) continue;
    const blocks = data.blocks.filter(block => block?.status === 'accepted' && typeof block.blockId === 'string'
      && (!blockIds || blockIds.has(block.blockId)) && Number.isSafeInteger(block.startMs) && Number.isSafeInteger(block.endMs)
      && block.startMs >= 0 && block.endMs <= data.throughMs && block.endMs > block.startMs);
    if (!blocks.length) continue;
    const heart = heartRateConfidenceProfiles(data), breath = respirationSeriesSummary(data);
    const usable = [heart?.methodVersion && !heart.truncated && heart.methodVersion !== 'mixed_methods',
      breath?.methodVersion && !breath.truncated && breath.methodVersion !== 'mixed_methods'];
    hasData ||= Boolean(heart || breath);
    for (const { blockId, startMs, endMs } of blocks) {
      const key = JSON.stringify([row.participant_id, blockId]);
      if (!matrix.has(key)) {
        if (matrix.size >= MAX_CELLS) { truncated = true; continue; }
        matrix.set(key, { participantId: String(row.participant_id), blockId, durationMs: 0,
          heart: PROFILE_IDS.map(() => ({ observed: 0, duration: 0 })), breath: [{ observed: 0, duration: 0 }],
          provenance: [new Set(), new Set()], mixed: [false, false] });
      }
      const cell = matrix.get(key);
      const duration = endMs - startMs;
      cell.durationMs += duration;
      for (const [i, method, count] of [[0, heart?.methodVersion, heart?.profiles[0].count], [1, breath?.methodVersion, breath?.count]]) {
        if (count > 0 && (method === 'mixed_methods' || data.sampleScope === 'mixed_scope')) cell.mixed[i] = true;
      }
      const add = (total, series) => {
        total.duration += duration;
        total.observed += covered(series.rows, startMs, endMs);
      };
      if (usable[0]) {
        cell.provenance[0].add(JSON.stringify([heart.methodVersion, data.sampleScope ?? null]));
        cell.heart.forEach((total, i) => add(total, heart.profiles[i]));
      }
      if (usable[1]) {
        cell.provenance[1].add(JSON.stringify([breath.methodVersion, data.sampleScope ?? null]));
        add(cell.breath[0], breath);
      }
    }
  }
  if (!hasData || !matrix.size) return null;
  return { truncated, entries: Array.from(matrix.values(), cell => {
    const mixed = cell.mixed.map((value, i) => value || cell.provenance[i].size > 1);
    return {
      participantId: cell.participantId, blockId: cell.blockId, durationMs: cell.durationMs,
      heartRate: Object.fromEntries(channelCoverage(cell.heart, cell.durationMs, mixed[0]).map((value, i) => [PROFILE_IDS[i], value])),
      respiration: channelCoverage(cell.breath, cell.durationMs, mixed[1])[0],
      ...(mixed.some(Boolean) ? { mixedChannels: ['heartRate', 'respiration'].filter((_channel, i) => mixed[i]) } : {})
    };
  }) };
}

module.exports = { groupPhysiologyCoverage };
