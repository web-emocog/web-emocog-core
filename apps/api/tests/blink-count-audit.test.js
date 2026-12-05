const test = require('node:test');
const assert = require('node:assert/strict');
const { reportedBlinkCount } = require('../proxy_metrics/blink-count');
const { metricsFromProxyRow } = require('../proxy_metrics/contract');

test('session blink count prefers the global observed total, not a mean over blocks', () => {
  assert.deepEqual(reportedBlinkCount({ attentionMetrics: { global: { blinkDynamics: { blinkCount: 20 }, eyeDurationMs: 120000 } },
    blocks: [{ blinks: 2 }, { blinks: 6 }] }), { value: 20, scope: 'global' });
  assert.deepEqual(reportedBlinkCount({ blocks: [{ blinks: 2 }, { blinks: 6 }] }), { value: 8, scope: 'reported_blocks' });
});

test('unknown, partial, fractional, overflowing and absent-eye counts cannot become zero or a valid total', () => {
  for (const blocks of [[], [{ blinks: 0 }, { blinks: 0 }], [{ blinks: 2 }, {}], [{ blinks: 2.5 }], [{ blinks: -1 }],
    [{ blinks: Number.MAX_SAFE_INTEGER }, { blinks: 1 }], [null]])
    assert.deepEqual(reportedBlinkCount({ blocks }), { value: null, scope: 'incomplete' });
  for (const global of [{}, { eyeDurationMs: null }, { eyeDurationMs: 0 }, { sampleCount: 0 }, { sampleCount: 1 }])
    assert.deepEqual(reportedBlinkCount({ attentionMetrics: { global: { ...global, blinkDynamics: { blinkCount: 0 } } } }),
      { value: null, scope: 'no_eye_observation' });
  assert.deepEqual(reportedBlinkCount({ attentionMetrics: { global: { eyeDurationMs: 1000, blinkDynamics: { blinkCount: 0 } } } }),
    { value: 0, scope: 'global' });
});

test('recovered incomplete eye data is not reported as a whole-session count', () => {
  for (const addition of [{ attentionMetrics: { coverage: { eyeSignals: 'incomplete_recovered_series' } } },
    { experimentMeta: { storageRecovery: { signalSeriesIncomplete: true } } }])
    assert.deepEqual(reportedBlinkCount({ blocks: [{ blinks: 10 }], ...addition }),
      { value: null, scope: 'incomplete_recovered_series' });
});

test('known retained or unknown eye coverage cannot masquerade as a whole-session total', () => {
  for (const eyeSignals of ['retained_window', 'unknown', 'rebased']) {
    assert.deepEqual(reportedBlinkCount({ attentionMetrics: { coverage: { eyeSignals },
      global: { eyeDurationMs: 1000, blinkDynamics: { blinkCount: 2 } } }, blocks: [{ blinks: 10 }] }),
    { value: null, scope: 'partial_eye_observation' });
  }
});

test('new count is explicit while the historical blink_rate scalar remains compatible', () => {
  const row = { blink_count: 8, payload: { blink_count_method: 'reported_count.v2', blink_count_scope: 'reported_blocks', legacy_blink_scalar: 4 } };
  const next = metricsFromProxyRow(row);
  assert.equal(next.blink_count.value, 8); assert.equal(next.blink_count.unit, 'count');
  assert.equal(next.blink_rate.value, 4); assert.equal(next.blink_rate.meta.legacy_count_alias, true);
  const old = metricsFromProxyRow({ blink_count: 4 });
  assert.equal(old.blink_rate.value, 4); assert.equal(old.blink_count, undefined);
  const withRt = metricsFromProxyRow({ ...row, metrics: { rt_mean: { value: 300, unit: 'ms' } } });
  assert.equal(withRt.blink_rate.value, 4); assert.equal(withRt.blink_count.value, 8);
  assert.equal(withRt.rt_mean.value, 300);
  assert.equal(metricsFromProxyRow({ ...row, metrics: { blink_rate: { value: 7 } } }).blink_rate.value, 7);
});
