import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicationJournal, freshPublicationValues, observeFresh, JOURNAL_LIMIT, REASON_CODES }
  from '../../../local-harness/capture-quality-journal.mjs';

const source = timestamp => ({ phase: 'measuring', timestamp, wallTimestamp: 1800000000000 + timestamp,
  began: 0, measurementBegan: 1000 });
const fresh = { published: true, held: false, bpm: 72, respRate: 12, confidence: .9, respConf: .8 };
const channel = () => ({ previous: null, last: null, observedMs: 0, fresh: false });
const at = (series, row, key) => series.rows[row][series.columns.indexOf(key)];

test('phase-offset publications are independent of sparse snapshot cadence', () => {
  const journal = createPublicationJournal(), hr = channel(), rr = channel(), snapshots = [];
  for (let t = 1000; t <= 3000; t += 100) {
    const sample = t % 500 === 100 ? fresh : null;
    if (t % 500 === 0) snapshots.push(freshPublicationValues(sample));
    if (!sample) continue;
    const values = freshPublicationValues(sample);
    observeFresh(hr, values.hr, t, 500); observeFresh(rr, values.rr, t, 500);
    journal.recordSample(sample, source(t));
  }
  assert.ok(snapshots.every(row => row.hr === null && row.rr === null));
  const result = journal.snapshot();
  assert.deepEqual(result.hr.rows.map(row => row[0]), [1100, 1600, 2100, 2600]);
  assert.equal(result.rr.total, 4); assert.equal(hr.observedMs, 1500); assert.equal(rr.observedMs, 1500);
  assert.equal(at(result.hr, 0, 'sourceWallTimestampMs'), 1800000001100);
});

test('RR acceptance is independent; holds, pending and nonfinite values never become fresh', () => {
  const journal = createPublicationJournal();
  for (const [i, sample] of [
    { ...fresh, published: false }, { ...fresh, held: true },
    { ...fresh, respirationPending: true }, { ...fresh, bpm: Infinity, respRate: NaN },
    { ...fresh, bpm: '80', respRate: '12' },
  ].entries()) journal.recordSample(sample, source(1000 + i * 500));
  const result = journal.snapshot();
  assert.equal(result.hr.total, 1); assert.equal(result.rr.total, 2);
  assert.equal(at(result.hr, 0, 'value'), 72); // No personalized floor or multiplication.
  assert.deepEqual(result.rr.rows.map(row => row[0]), [1000, 1500]);
});

test('observeFresh keeps existing hold, rejected, gap and no-tail coverage semantics', () => {
  const hr = channel(), rr = channel();
  const feed = (t, sample) => {
    const values = freshPublicationValues(sample);
    observeFresh(hr, values.hr, t, 500); observeFresh(rr, values.rr, t, 500);
  };
  feed(1000, fresh); feed(1500, fresh);
  feed(2000, { ...fresh, held: true, respirationPending: true });
  feed(2500, fresh); feed(4000, fresh);
  feed(4500, { ...fresh, published: false, respRate: null }); feed(5000, fresh);
  assert.equal(hr.observedMs, 500); assert.equal(rr.observedMs, 500);
  assert.equal(hr.last.timestamp, 5000); assert.equal(rr.last.timestamp, 5000);
});

test('preparation and pre-measurement frames cannot enter publication or engine journals', () => {
  const journal = createPublicationJournal();
  for (const input of [{ ...source(1500), phase: 'precheck' }, { ...source(1500), phase: 'starting_measurement' },
    source(999), { ...source(1500), measurementBegan: null }]) {
    journal.recordSample(fresh, input);
    assert.equal(journal.recordEngine({ published: true }, input), null);
  }
  assert.equal(journal.snapshot().hr.total, 0); assert.equal(journal.snapshot().engine.total, 0);
  journal.recordSample(fresh, source(1500)); journal.recordSample(fresh, source(2000));
  assert.equal(journal.snapshot().hr.total, 2);
  assert.equal(createPublicationJournal().snapshot().hr.total, 0);
});

test('engine candidates, collector rejections and actual acceptance stay distinct', () => {
  const journal = createPublicationJournal();
  const output = { published: true, publishReason: 'ok', bpmCandidate: 150, bpmRaw: 149,
    bpmSmoothed: 150, bpmPublished: 150, confidence: .9, pqiUsed: .8, halfFreqRescue: true,
    gatePass01: 1, gateFailReason: 'streak', gateStreakCount: 8, gateStd3: 1, gateMaxStep3: 2,
    valid: true, safeGate: { ok: false, reason: 'high_motion', cfg: { secret: 'never-copy' } },
    features: { respRateRaw: 12, respRate: 12, respConf: .8, respPublished: true,
      subharmonicAltBpm: 75, subharmonicAltScoreRatio: .8, subharmonicAltPowerRatio: .7,
      subharmonicAltSnrDelta: -1, subharmonicBlock: 0, fftAcDelta: 1.1, nsqi: .9,
      snrDb: 5, signal01: .8, motionAvg: .01, lumaMeanAvg: 140 } };
  const candidate = journal.recordEngine(output, source(1000));
  journal.completeEmission(candidate, { ...fresh, published: false, bpm: null, publicationReason: 'high_requires_confirmation' });
  journal.recordSample({ ...fresh, published: false }, source(1000));
  const accepted = journal.recordEngine(output, source(1500));
  journal.completeEmission(accepted, { ...fresh, publicationReason: 'ok' });
  journal.recordSample(fresh, source(1500));
  journal.recordEngine(output, source(2000)); // Warmup/no collector return is not an acceptance.
  const result = journal.snapshot(), engine = result.engine;
  assert.equal(result.hr.total, 1); assert.equal(result.rr.total, 2);
  assert.equal(at(engine, 0, 'enginePublished'), 1);
  assert.equal(at(engine, 0, 'hrCandidateState'), result.stateCodes.candidate);
  assert.equal(at(engine, 0, 'collectorHrState'), result.stateCodes.rejected);
  assert.equal(at(engine, 1, 'collectorHrState'), result.stateCodes.accepted);
  assert.equal(at(engine, 2, 'collectorHrState'), result.stateCodes.no_collector_sample);
  assert.equal(result.reasonCodes[at(engine, 0, 'collectorHrReasonCode')], 'high_requires_confirmation');
  for (const key of ['bpmCandidate', 'bpmRaw', 'bpmSmoothed', 'bpmPublished', 'pqiUsed',
    'gatePass01', 'gateStreakCount', 'gateStd3', 'gateMaxStep3']) assert.equal(at(engine, 0, key), output[key]);
  assert.equal(at(engine, 0, 'halfFreqRescue'), 1);
  assert.equal(at(engine, 0, 'engineValid'), 1);
  assert.equal(at(engine, 0, 'safeGatePresent'), 1);
  assert.equal(at(engine, 0, 'safeGateOk'), 0);
  assert.equal(result.reasonCodes[at(engine, 0, 'safeGateReasonCode')], 'high_motion');
  assert.equal(result.reasonCodes[at(engine, 0, 'gateFailReason')], 'streak');
  for (const [key, value] of Object.entries(output.features)) {
    if (!['respRateRaw', 'respRate', 'respConf', 'respPublished'].includes(key)) assert.equal(at(engine, 0, key), value);
  }
});

test('parent gate rejection codes remain visible and wall time cannot retain nonnumeric data', () => {
  const journal = createPublicationJournal();
  for (const reason of ['publication_clock_invalid', 'publication_confidence_invalid', 'publication_quality_conflict']) {
    const emission = journal.recordEngine({ published: true, publishReason: 'ok', safeGate: { ok: true, reason: null } }, source(1000));
    journal.completeEmission(emission, { published: false, publicationReason: reason });
  }
  const result = journal.snapshot();
  for (const [i, reason] of ['publication_clock_invalid', 'publication_confidence_invalid', 'publication_quality_conflict'].entries()) {
    assert.equal(result.reasonCodes[at(result.engine, i, 'collectorHrReasonCode')], reason);
    assert.equal(at(result.engine, i, 'safeGateOk'), 1);
    assert.equal(at(result.engine, i, 'collectorHrState'), result.stateCodes.rejected);
  }
  journal.recordSample(fresh, { ...source(1500), wallTimestamp: 'private-wall-time' });
  assert.equal(at(journal.snapshot().hr, 0, 'sourceWallTimestampMs'), null);
  assert.doesNotMatch(JSON.stringify(journal.snapshot()), /private-wall-time|never-copy/);
});

test('each journal is bounded, chronological and reports exact counts and truncation', () => {
  const journal = createPublicationJournal();
  for (let i = 0; i < JOURNAL_LIMIT + 7; i++) {
    journal.recordSample(fresh, source(1000 + i));
    journal.recordEngine({ published: false, bpmRaw: 72 }, source(1000 + i));
  }
  const result = journal.snapshot();
  for (const key of ['hr', 'rr', 'engine']) {
    assert.equal(result[key].total, 1807); assert.equal(result[key].retained, 1800);
    assert.equal(result[key].rows.length, 1800); assert.equal(result[key].dropped, 7);
    assert.equal(result[key].truncated, true);
    assert.equal(result[key].rows[0][0], 1007); assert.equal(result[key].rows.at(-1)[0], 2806);
  }
  assert.equal(journal.latest().hr[0], 2806);
  result.hr.rows[0][3] = 999;
  assert.equal(journal.snapshot().hr.rows[0][3], 72);
});

test('diagnostic allowlist copies only finite primitives and fixed reason codes, never private input', () => {
  const journal = createPublicationJournal(), secret = 'private-person-ERROR';
  const output = { published: true, publishReason: secret, gateFailReason: secret,
    bpmCandidate: NaN, bpmRaw: Infinity, bpmPublished: { secret }, error: secret, stack: secret,
    landmarks: [{ x: 1 }], imageData: { data: [1, 2] }, pixels: [1, 2],
    safeGate: { ok: 'private', reason: secret, cfg: { secret } },
    features: { signal01: .5, snrDb: Infinity, motionAvg: { secret }, arbitrary: secret } };
  const emission = journal.recordEngine(output, source(1000));
  journal.completeEmission(emission, { published: false, publicationReason: secret });
  output.features.signal01 = 99;
  const result = journal.snapshot(), json = JSON.stringify(result);
  assert.equal(at(result.engine, 0, 'signal01'), .5);
  assert.equal(at(result.engine, 0, 'snrDb'), null);
  assert.equal(at(result.engine, 0, 'engineReasonCode'), 0);
  assert.equal(at(result.engine, 0, 'safeGateOk'), null);
  assert.equal(at(result.engine, 0, 'safeGateReasonCode'), 0);
  assert.equal(new Set(REASON_CODES).size, REASON_CODES.length);
  assert.doesNotMatch(json, /private-person|landmarks|imageData|"pixels"|"error"|"stack"|arbitrary/);
  for (const key of ['hr', 'rr', 'engine']) for (const row of result[key].rows) {
    assert.equal(row.length, result[key].columns.length);
    assert.ok(row.every(value => value === null || (typeof value === 'number' && Number.isFinite(value))));
  }
});
