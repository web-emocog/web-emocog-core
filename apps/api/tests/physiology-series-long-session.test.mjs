import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PhysiologyIntervals } from '../../participant-web/js/session-runtime/physiology-intervals.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';
import { CheckpointBuilder } from '../../participant-web/js/session-runtime/checkpoint-builder.mjs';
import { MAX_INGEST_BODY_BYTES } from '../../participant-web/js/session-runtime/long-session-build-limits.mjs';
import codec from '../../shared/physiology-series.js';
import passive from '../../shared/passive-metrics.js';
import analytics from '../analytics/passive.js';
import policy from '../security/payload-policy.js';
import httpSecurity from '../security/http-security.js';
import largeResults from './fixtures/large-session.cjs';

const valid = { hrCandidateBpm: 93.68, confidence: .823456789, bpm: 85, published: true,
  respRate: 14.28, respConf: .789123456, respPublished: true };
const push = (ledger, t, data = valid) => ledger.record(t, data, 5000, 10000, 750);
const decode = (series, name, throughMs) => {
  const values = [];
  assert.equal(codec.walkChannel(series[name], name, throughMs, (...row) => values.push(row)), true);
  return values;
};

test('packed series decodes both channels at chunk edges and wide gaps, and reads the old HR format', () => {
  const legacy = new PhysiologyIntervals(null, true);
  push(legacy, 0);
  push(legacy, 500);
  const old = JSON.parse(JSON.stringify(legacy.snapshot(1000)));
  const newLedger = new PhysiologyIntervals(old, true, true);
  for (let t = 1000; t <= 160000; t += 500) push(newLedger, t);
  newLedger.breakContinuity();
  push(newLedger, 500000);
  push(newLedger, 500500, { ...valid, confidence: .2, respHeld: true });
  push(newLedger, 501000, { ...valid, confidence: .5, respHeld: true });
  push(newLedger, 501500, { ...valid, confidence: .8 });
  const result = JSON.parse(JSON.stringify(newLedger.snapshot(502000)));
  const packed = result.physiologySeries;
  const heart = decode(packed, 'heartRate', result.throughMs);
  const breath = decode(packed, 'respiration', result.throughMs);
  assert.equal(result.heartRateCandidates, undefined);
  assert.deepEqual(heart.slice(0, 3), [[0, 93.68, .823456, false], [500, 93.68, .823456, true], [1000, 93.68, .823456, false]]);
  assert.deepEqual(heart[300], [150000, 93.68, .823456, true]);
  assert.deepEqual(heart.slice(-3), [[500000, 93.68, .823456, false], [501000, 93.68, .5, false], [501500, 93.68, .8, true]]);
  assert.deepEqual(breath.slice(-2), [[500000, 14.28, .789123, false], [501500, 14.28, .789123, false]]);
  assert.equal(packed.respiration.truncated, true, 'an earlier legacy RR history cannot be invented');
  assert.equal(passive.heartRateConfidenceProfiles(result).profiles[1].rows.at(-2).confidence, .5);
  assert.equal(passive.heartRateConfidenceProfiles(result).profiles[2].rows.at(-1).confidence, .8);
  assert.equal(passive.respirationSeriesSummary(result).count, breath.length);
  assert.equal(passive.respirationSeriesSummary(result).truncated, true);
  assert.ok(passive.heartRateConfidenceProfiles(old));
  const resumed = new PhysiologyIntervals(result, true, true);
  assert.deepEqual(new PhysiologyIntervals(result, true).snapshot(), result);
  push(resumed, 502000);
  const next = resumed.snapshot(503000);
  assert.equal(decode(next.physiologySeries, 'heartRate', next.throughMs).at(-1)[3], false);
  assert.deepEqual(decode(next.physiologySeries, 'heartRate', next.throughMs).slice(0, -1), heart);
  const row = { features_payload: { physiology_intervals: result } };
  assert.deepEqual(analytics.intervalData(row, {}).physiologySeries, packed);
  assert.equal(analytics.intervalData(row, { filters: { blockIds: ['b'] } }).physiologySeries, undefined);
});

test('rejects broken, out-of-range and noncanonical binary chunks', () => {
  const ledger = new PhysiologyIntervals(null, true, true);
  for (let t = 0; t < 151000; t += 500) push(ledger, t);
  const state = ledger.snapshot(152000);
  for (const bad of [
    ch => { ch.chunks[0] = 'ZmFrZS1yYXRl'; },
    ch => { ch.chunks[0] += '='; },
    ch => { ch.chunks.reverse(); },
    ch => { ch.chunks.push(ch.chunks.at(-1)); },
    ch => { ch.chunks[0] = ch.chunks[0].replace(/^......../, '________'); },
    ch => { ch.chunks[0] = 'A'.repeat(3601); },
  ]) {
    const data = structuredClone(state);
    bad(data.physiologySeries.heartRate);
    assert.equal(codec.validSeries(data.physiologySeries, data.throughMs), false);
  }
  assert.equal(codec.validSeries(state.physiologySeries, 150500), false);
});

test('15, 125 and 480 minute dual series survive the real HTTP parser, payload middleware and JSON reopen', async t => {
  const app = express();
  app.use(httpSecurity.createRouteAwareJsonParser({ auth: '16kb', ingest: MAX_INGEST_BODY_BYTES, default: '64kb' }));
  const posted = new Map();
  app.post('/ingest', policy.requireSessionFeaturePayload, (req, res) => {
    posted.set(req.body.ids.session, JSON.stringify(req.body));
    res.json({ ok: true });
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/ingest`;
  const send = body => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  for (const m of [15, 125, 480]) {
    const throughMs = m * 60000;
    const ledger = new PhysiologyIntervals(null, true, true);
    for (let t = 0; t < throughMs; t += 500) push(ledger, t);
    const sessionId = `synthetic-dual-series-${m}`;
    const source = { ids: { session: sessionId }, physiologyIntervals: ledger.snapshot(throughMs),
      cognitiveResults: largeResults(2500), events: [], lifecycle: { schemaVersion: 'session_lifecycle.v1',
        state: 'completed', status: 'completed', completedAt: 1760000000000, finishAttemptId: 'synthetic-finish' } };
    const reopened = JSON.parse(JSON.stringify(source, null, 2));
    const packet = buildAggregatesPayload(reopened, { forIngest: true });
    const text = JSON.stringify(packet);
    const res = await send(text);
    assert.equal(res.status, 200, await res.clone().text());
    await res.arrayBuffer();
    const saved = JSON.parse(posted.get(sessionId));
    assert.deepEqual(saved.physiology_intervals, source.physiologyIntervals);
    assert.equal(saved.cognitiveResults.length, source.cognitiveResults.length);
    for (const channel of ['heartRate', 'respiration']) {
      const row = decode(saved.physiology_intervals.physiologySeries, channel, throughMs);
      assert.equal(row.length, m * 120);
      assert.equal(row.at(-1)[0], throughMs - 500);
      assert.equal(saved.physiology_intervals.physiologySeries[channel].truncated, false);
    }
    const checkpoint = await new CheckpointBuilder().build(reopened, null, { activeMeasurement: true });
    assert.equal(checkpoint.physiology_intervals.physiologySeries, undefined);
    assert.deepEqual(checkpoint.physiology_intervals.minutes, source.physiologyIntervals.minutes);
    t.diagnostic(`${m} min: ${Buffer.byteLength(text)} final HTTP bytes, ${m * 120} estimates per channel`);
  }
  const rejected = await send('{"oversize":"' + 'a'.repeat(MAX_INGEST_BODY_BYTES) + '"}');
  assert.equal(rejected.status, 413);
  await rejected.arrayBuffer();
});
