import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ContinuousBpmCollector } from '../../participant-web/js/session-runtime/continuous-bpm.js';
import { createGazeMovementAccumulator, movementStreamSummary, buildAttentionMetrics } from '../../participant-web/js/gaze-tracker/attention-metrics.js';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';

const require = createRequire(import.meta.url);
const { validateSessionFeaturePayload } = require('../security/payload-policy');
const packet = () => ({ schemaVersion: 'session_feature.v1', ids: { session: 'signal-audit' }, events: [],
  lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' } });

function technicalSummary() {
  const collector = new ContinuousBpmCollector();
  collector.gazeLossStats = { segmentStartMs: 1800000000000, frames: 40, captureMs: 1300,
    heart: { n: 2, sum: 144, observedMs: 500 }, breath: { n: 1, sum: 12, observedMs: 0 } };
  return collector.gazeLossSnapshot();
}

function movements() {
  const accumulator = createGazeMovementAccumulator();
  for (let i = 0; i < 30; i++) accumulator.add({ t: 1800000000000 + i * 40,
    correctedX: 400, correctedY: 300, valid: true, onScreen: true, screenWidth: 1000, screenHeight: 800 });
  return movementStreamSummary(accumulator.checkpoint('signal-audit', 'since_start'), 'signal-audit');
}

test('real technical and movement producers survive JSON and the closed ingest contract', () => {
  const p = { ...packet(), meta: { tech: { framePipeline: { gazeLossPhysiology: technicalSummary() } } },
    gaze_analytics: { schemaVersion: 'gaze_analytics.v1', coordinateSpace: 'stimulus_normalized_0_1',
      summary: {}, presentations: [], streamMovements: movements() } };
  assert.deepEqual(validateSessionFeaturePayload(JSON.parse(JSON.stringify(p))), []);
  assert.equal(p.meta.tech.framePipeline.gazeLossPhysiology.scope, 'current_segment');
  assert.equal(p.gaze_analytics.streamMovements.fixationCount, 1);
  assert.deepEqual(validateSessionFeaturePayload(packet()), []);
});

test('technical summaries reject unknown fields, wrong units, fabricated observations and missing scope', () => {
  for (const change of [s => { s.cameraFrame = 'base64'; }, s => { s.scope = 'whole_session'; },
    s => { delete s.segmentStartMs; }, s => { s.frames = -1; }, s => { s.heartCount = 99; },
    s => { s.heartObservedMs = 1400; }, s => { s.meanBpm = Infinity; },
    s => { s.heartCount = 0; }, s => { s.respirationMethod = 'forecast'; }]) {
    const data = technicalSummary(); change(data);
    const errors = validateSessionFeaturePayload({ ...packet(), meta: { tech: { framePipeline: { gazeLossPhysiology: data } } } });
    assert.ok(errors.length, JSON.stringify(data));
    assert.ok(errors.some(e => e.path.includes('/gazeLossPhysiology')));
  }
});

test('movement summaries reject unversioned, partial-shaped and invented zero-observation totals', () => {
  for (const change of [s => { s.version = 'unknown'; }, s => { s.scope = 'whole_session'; },
    s => { s.coordinateSpace = 'degrees'; }, s => { s.gazeDurationMs = 0; },
    s => { s.fixationCount = -1; }, s => { s.trace = []; }, s => { delete s.throughMs; }]) {
    const data = movements(); change(data);
    const errors = validateSessionFeaturePayload({ ...packet(), gaze_analytics: {
      schemaVersion: 'gaze_analytics.v1', coordinateSpace: 'stimulus_normalized_0_1',
      summary: {}, presentations: [], streamMovements: data } });
    assert.ok(errors.length, JSON.stringify(data));
  }
});

test('builder preserves technical metadata without adding accepted trial physiology', () => {
  const source = { ids: packet().ids, user: {}, lifecycle: packet().lifecycle,
    tech: { framePipeline: { gazeLossPhysiology: technicalSummary() } } };
  const p = buildAggregatesPayload(source, { forIngest: true });
  assert.deepEqual(p.meta.tech.framePipeline.gazeLossPhysiology, source.tech.framePipeline.gazeLossPhysiology);
  assert.deepEqual(validateSessionFeaturePayload(p), []);
  assert.equal(p.physiology_intervals, undefined);
});

test('new eye classifications survive compaction and remain compatible with closed ingest', () => {
  const eyeSignals = Array.from({ length: 61 }, (_, i) => {
    const closed = i >= 24 && i < 28;
    return { t: i * 50, leftEAR: closed ? .08 : .3, rightEAR: closed ? .08 : .3, earAvg: closed ? .08 : .3 };
  });
  const attentionMetrics = buildAttentionMetrics({ eyeSignals });
  const p = buildAggregatesPayload({ ids: packet().ids, user: {}, lifecycle: packet().lifecycle,
    attentionMetrics, blinkSummary: attentionMetrics.global.blinkDynamics }, { forIngest: true });
  assert.equal(p.attentionMetrics.version, '2.5.0');
  assert.equal(p.blink_summary.bilateralBlinkCount, 1);
  assert.deepEqual(validateSessionFeaturePayload(p), []);
});
