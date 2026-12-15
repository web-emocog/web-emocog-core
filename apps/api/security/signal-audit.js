'use strict';

// Additive technical summaries remain distinct from accepted trial observations.
function validateSignalAudit(payload) {
  const errors = [];
  const invalid = path => errors.push({ path, keyword: 'contract', message: 'Inconsistent signal summary' });
  const grouped = payload.attentionMetrics?.global?.blinkDynamics;
  for (const [summary, path] of [[payload.blink_summary, '/blink_summary'], [grouped, '/attentionMetrics/global/blinkDynamics']]) {
    const half = summary?.bilateralHalfDuration;
    if (!half) continue;
    if (half.count > 0 && !(Number.isSafeInteger(summary.bilateralBlinkCount)
        && half.count <= summary.bilateralBlinkCount && summary.bilateralBlinkCount <= summary.blinkCount))
      invalid(path + '/bilateralHalfDuration/count');
    for (const key of ['meanMs','medianMs']) {
      if (half.count === 0 ? half[key] !== null : !(half[key] > 0)) invalid(path + '/bilateralHalfDuration/' + key);
    }
    if (summary !== grouped && grouped?.bilateralHalfDuration &&
        ['count', 'meanMs', 'medianMs'].some(key => grouped.bilateralHalfDuration[key] !== half[key]))
      invalid(path + '/bilateralHalfDuration');
  }
  const technical = payload.meta?.tech?.framePipeline?.gazeLossPhysiology;
  if (technical && typeof technical === 'object') {
    const root = '/meta/tech/framePipeline/gazeLossPhysiology';
    for (const [count, observed, mean] of [
      ['heartCount', 'heartObservedMs', 'meanBpm'],
      ['respirationCount', 'respirationObservedMs', 'meanBreathsPerMin'],
    ]) {
      if (technical[count] > technical.frames) invalid(`${root}/${count}`);
      if (technical[observed] > technical.captureMs) invalid(`${root}/${observed}`);
      if (technical[count] === 0 && (technical[mean] !== null || technical[observed] !== 0)) invalid(`${root}/${mean}`);
      if (technical[count] > 0 && !Number.isFinite(technical[mean])) invalid(`${root}/${mean}`);
    }
  }
  const movements = payload.gaze_analytics?.streamMovements;
  if (movements && typeof movements === 'object') {
    const root = '/gaze_analytics/streamMovements';
    if (movements.gazeDurationMs === 0) {
      for (const key of ['saccadeCount', 'saccadeRatePerMin', 'fixationCount', 'peakSaccadeVelocity',
        'fixationMeanDurationMs', 'fixationDispersion']) if (movements[key] !== null) invalid(`${root}/${key}`);
    } else if (movements.gazeDurationMs > 0) {
      if (!Number.isFinite(movements.throughMs)) invalid(`${root}/throughMs`);
      for (const key of ['saccadeCount', 'saccadeRatePerMin', 'fixationCount'])
        if (!Number.isFinite(movements[key])) invalid(`${root}/${key}`);
    }
    if (movements.saccadeCount === 0 && movements.peakSaccadeVelocity !== null) invalid(`${root}/peakSaccadeVelocity`);
    if (movements.fixationCount === 0 && (movements.fixationMeanDurationMs !== null
      || movements.fixationDispersion !== null)) invalid(`${root}/fixationMeanDurationMs`);
  }
  return errors;
}

module.exports = { validateSignalAudit };
