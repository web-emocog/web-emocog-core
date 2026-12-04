import assert from 'node:assert/strict';
import test from 'node:test';
import { PhysiologyIntervals } from '../../participant-web/js/session-runtime/physiology-intervals.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';
import { CheckpointBuilder } from '../../participant-web/js/session-runtime/checkpoint-builder.mjs';
import { fitHeartRateCandidateBudget } from '../../participant-web/js/session-runtime/long-session-build-limits.mjs';
import passive from '../../shared/passive-metrics.js';
import security from '../security/physiology-intervals.js';
import payload from '../security/payload-policy.js';
import analytics from '../analytics/passive.js';

const candidate = (confidence, hrCandidateBpm = 93.284) => ({
  hrCandidateBpm, confidence, bpm: 76, bpmMethodVersion: 'pos_safe', respRate: 14, published: false, held: true,
});
const record = (collector, ms, sample) => collector.record(ms, sample, 0, 0, 750);

function intervalFixture() {
  const x = new PhysiologyIntervals(null, true);
  record(x, 1000, candidate(.2));
  record(x, 1500, candidate(.20000001));
  record(x, 1750, { ...candidate(.9), heartPending: true });
  record(x, 2000, candidate(.5));
  record(x, 2500, candidate(.8));
  record(x, 3000, candidate(.81));
  record(x, 3500, candidate(.2));
  record(x, 4000, candidate(.5));
  x.breakContinuity();
  record(x, 4500, candidate(.9));
  record(x, 6500, candidate(.9));
  x.beginBlock({ blockId: 'passive' }, 6750);
  record(x, 7000, candidate(.9));
  x.endBlock('accepted', 7250);
  record(x, 7500, { bpm: 82, published: true, confidence: .9 });
  return x.snapshot(10000);
}

test('heart-rate confidence profiles count only connected estimates above the appropriate threshold', () => {
  const packet = intervalFixture();
  const expected = [[1500,false], [2000,true], [2500,true], [3000,true], [4000,false], [4500,false], [6500,false], [7000,false]];
  assert.deepEqual(packet.heartRateCandidates.samples.map(row => [row.tMs, row.connectsPrevious]), expected);
  assert.equal(packet.heartRateCandidates.samples[0].bpm, 93.28);
  assert.equal(packet.heartRateCandidates.samples[0].confidence, .20000001);
  assert.equal(packet.minutes[0].heartRate.count, 1);
  assert.equal(packet.minutes[0].heartRate.mean, 82);
  assert.ok(packet.minutes[0].respiration.count > 0);
  assert.deepEqual(security.validatePhysiologyIntervals(packet), []);
  const profiles = passive.heartRateConfidenceProfiles(packet);
  assert.deepEqual(profiles.profiles.map(p => [p.id, p.rows.length, p.observedMs, p.coveragePct]), [
    ['all', 8, 1500, 15], ['medium', 7, 1000, 10], ['high', 5, 500, 5],
  ]);
  assert.equal(passive.heartRateConfidenceProfiles(new PhysiologyIntervals().snapshot()), null);
});

test('restart breaks coverage, retains previous values, and does not invent old candidate history', () => {
  const previous = intervalFixture();
  const roundtrip = new PhysiologyIntervals(JSON.parse(JSON.stringify(previous)), true);
  record(roundtrip, 10400, candidate(.8));
  const packet = roundtrip.snapshot(12000);
  assert.deepEqual(packet.heartRateCandidates.samples.at(-1), {
    tMs: 10400, bpm: 93.28, confidence: .8, connectsPrevious: false,
  });
  const legacy = structuredClone(previous);
  delete legacy.heartRateCandidates;
  assert.equal(new PhysiologyIntervals(legacy, true).snapshot().heartRateCandidates.truncated, true);
  assert.equal(new PhysiologyIntervals(legacy).snapshot().heartRateCandidates, undefined);
  const unreadable = structuredClone(previous);
  unreadable.heartRateCandidates.samples[0].connectsPrevious = true;
  const repaired = new PhysiologyIntervals(unreadable, true).snapshot();
  assert.equal(repaired.heartRateCandidates.truncated, true);
  assert.deepEqual(repaired.minutes, previous.minutes);
});

test('candidate rows survive final JSON and canonical ingestion, without inflating periodic uploads', async () => {
  const x = new PhysiologyIntervals(null, true);
  for (let i = 0; i < 5002; i++) record(x, i * 500, candidate(.8123456789012345));
  const series = x.snapshot();
  assert.equal(series.heartRateCandidates.samples.length, 5000);
  assert.equal(series.heartRateCandidates.truncated, true);
  assert.ok(JSON.stringify(series.heartRateCandidates).length < 800000);
  const source = { ids: { session: 'hr-test-session' }, physiologyIntervals: series,
    lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
      completedAt: '2026-01-01T00:00:00.000Z', finishAttemptId: 'confidence-test-finish' } };
  const full = buildAggregatesPayload(source);
  const wire = JSON.parse(JSON.stringify(buildAggregatesPayload(source, { forIngest: true })));
  assert.deepEqual(wire.physiology_intervals.heartRateCandidates, series.heartRateCandidates);
  assert.deepEqual(full.physiology_intervals.heartRateCandidates, series.heartRateCandidates);
  assert.deepEqual(payload.validateSessionFeaturePayload(wire), []);
  const checkpoint = await new CheckpointBuilder().build(source, null, { activeMeasurement: true });
  assert.equal(checkpoint.physiology_intervals.heartRateCandidates, undefined);
  assert.equal(source.physiologyIntervals.heartRateCandidates.samples.length, 5000);
});

test('only a whole-session response includes the confidence series; schema rejects invalid or nonnumeric rows', () => {
  const packet = intervalFixture();
  const row = { features_payload: { physiology_intervals: packet } };
  assert.deepEqual(analytics.intervalData(row, {}).heartRateCandidates, packet.heartRateCandidates);
  assert.equal(analytics.intervalData(row, { filters: { blockIds: ['passive'] } }).heartRateCandidates, undefined);
  assert.equal(analytics.intervalData(row, { filters: { stimulusIds: ['slide'] } }), null);
  for (const corrupt of [
    s => { s.samples[0].confidence = .2; }, s => { s.samples[1].confidence = '0.5'; },
    s => { s.samples[0].bpm = NaN; }, s => { s.samples[0].connectsPrevious = true; },
    s => { s.samples[1].tMs = s.samples[0].tMs; }, s => { s.samples[4].connectsPrevious = true; s.samples[4].tMs += 1200; },
    s => { s.samples.at(-1).tMs = packet.throughMs; }, s => { s.samples[0].extra = []; },
    s => { s.samples = Array(5001).fill(s.samples[0]); }, s => { s.methodVersion = 'unsupported'; },
  ]) {
    const bad = structuredClone(packet);
    corrupt(bad.heartRateCandidates);
    assert.deepEqual(security.validatePhysiologyIntervals(bad).map(error => error.path), ['/physiology_intervals/heartRateCandidates']);
  }
});

test('a packet near the size limit trims only the candidate series before it freezes', () => {
  const intervals = intervalFixture();
  const packet = { physiology_intervals: intervals, note: 'кириллица', cognitiveResults: [{ trialId: 'original' }] };
  const size = value => Buffer.byteLength(JSON.stringify(value));
  assert.equal(fitHeartRateCandidateBudget(packet, size(packet)), packet);
  const empty = fitHeartRateCandidateBudget(packet, size(packet) - 300);
  assert.ok(size(empty) <= size(packet) - 300);
  assert.deepEqual(empty.cognitiveResults, packet.cognitiveResults);
  assert.deepEqual(empty.physiology_intervals.minutes, intervals.minutes);
  assert.equal(empty.physiology_intervals.heartRateCandidates.truncated, true);
  assert.ok(empty.physiology_intervals.heartRateCandidates.samples.length < intervals.heartRateCandidates.samples.length);
  assert.equal(packet.physiology_intervals.heartRateCandidates.samples.length, 8);
  const noMarker = { ...packet, physiology_intervals: { ...intervals } };
  delete noMarker.physiology_intervals.heartRateCandidates;
  assert.deepEqual(fitHeartRateCandidateBudget(packet, size(noMarker)), noMarker);
});
