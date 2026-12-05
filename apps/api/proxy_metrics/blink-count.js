'use strict';

const count = value => Number.isSafeInteger(value) && value >= 0;

// Counts are not rates. Do not average per-block counts or turn absent eye data into zero.
function reportedBlinkCount(payload = {}) {
  const coverage = payload.attentionMetrics?.coverage?.eyeSignals;
  if (coverage === 'incomplete_recovered_series'
    || payload.experimentMeta?.storageRecovery?.signalSeriesIncomplete === true) {
    return { value: null, scope: 'incomplete_recovered_series' };
  }
  if (coverage != null && coverage !== 'whole_measured_session')
    return { value: null, scope: 'partial_eye_observation' };
  const global = payload.attentionMetrics?.global;
  const reported = global?.blinkDynamics?.blinkCount;
  if (count(reported)) {
    const observed = Number.isFinite(global.eyeDurationMs) && global.eyeDurationMs > 0;
    if (!observed || (Number.isFinite(global.sampleCount) && global.sampleCount < 2))
      return { value: null, scope: 'no_eye_observation' };
    return { value: reported, scope: 'global' };
  }
  const blocks = payload.blocks;
  if (Array.isArray(blocks) && blocks.length && blocks.every(block => count(block?.blinks))) {
    const total = blocks.reduce((sum, block) => sum + block.blinks, 0);
    if (count(total) && total > 0) return { value: total, scope: 'reported_blocks' };
  }
  return { value: null, scope: 'incomplete' };
}

module.exports = { reportedBlinkCount };
