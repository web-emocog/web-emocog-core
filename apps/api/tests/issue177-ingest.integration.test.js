const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');

describe('issue177: published valid-time policy at real HTTP ingest', { skip: !process.env.S2_TEST_DATABASE_URL }, () => {
  let pool, server, url, organizationId, projectId, userId, staff, uploads;
  const policy = { schemaVersion: 'passive_valid_time.v1', enabled: true, maxExtensionRatio: .5, minSegmentMs: 1000 };
  const consent = { informedConsentVersion: 'informed-consent-v1.0', privacyPolicyVersion: 'privacy-policy-v1.0' };
  async function request(route, method, body, token = staff, headers = {}) {
    return fetch(url + route, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
  }
  async function admit(enabled = true, physiologyMethods, slideCount = 1) {
    const definition = { title: 'Synthetic passive timing', version: 'v2.0_universal', blocks: [
      { id: 'b', type: 'passive', content: { slideDuration: 2000, responseMode: 'none', useRT: false,
        ...(enabled ? { validTime: policy } : {}), slides: Array.from({ length: slideCount },
          () => ({ stimulusId: 'std_simple_black_square', duration: 2000 })) } },
    ], ...(physiologyMethods ? { settings: { physiologyMethods } } : {}) };
    const created = await request('/protocols', 'POST', { project_id: projectId, name: `Synthetic passive timing ${randomUUID()}`, definition });
    assert.equal(created.status, 201, await created.clone().text());
    const protocol = await created.json();
    const publication = await request('/invitations', 'POST', { protocol_id: protocol.id });
    assert.equal(publication.status, 201, await publication.clone().text());
    const invitation = await publication.json(), sessionId = randomUUID();
    const admitted = await fetch(`${url}/invitations/by-code/${invitation.code}/ingest-token`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, consent_receipt: consent }) });
    assert.equal(admitted.status, 200, await admitted.clone().text());
    const token = (await admitted.json()).token;
    const result = { blockId: 'b', trialId: 't', stimulusId: 'std_simple_black_square', presentationId: 'p',
      attempt: 1, sourceTrialIndex: 0, presentationIndex: 1, onsetMs: 1000, responseMode: 'none',
      task_id: 'passive_viewing', qualityValid: true, qualityIssueCodes: [], qualityIssues: [],
      ...(enabled ? { validTime: { schemaVersion: 'passive_valid_time.v1', targetMs: 2000, acceptedMs: 2000,
        actualMs: 2000, maxDurationMs: 3000, extended: false, limitReached: false,
        acceptedSegments: [{ startMs: 0, endMs: 2000 }], excludedSegments: [] } } : {}) };
    const payload = { schemaVersion: 'session_feature.v1', ids: { session: sessionId, invitationCode: invitation.code },
      lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' }, events: [],
      delivery: { schemaVersion: 'session_delivery.v1', sequence: 1, kind: 'checkpoint' }, cognitiveResults: [result] };
    return { protocol, definition, invitation, token, payload, result, sessionId };
  }
  async function stored(sessionId) {
    return (await pool.query('SELECT sf.payload FROM session_features sf JOIN sessions s ON s.id=sf.session_id WHERE s.session_id=$1', [sessionId])).rows[0]?.payload;
  }
  before(async () => {
    process.env.DATABASE_URL = process.env.S2_TEST_DATABASE_URL;
    uploads = await fs.mkdtemp(path.join(os.tmpdir(), 'wecog-177-ingest-'));
    process.env.UPLOADS_ROOT = uploads;
    ({ pool } = require('../db'));
    const config = require('../config');
    organizationId = (await pool.query('INSERT INTO organizations(name,slug) VALUES($1,$2) RETURNING id', ['Synthetic177', randomUUID()])).rows[0].id;
    projectId = (await pool.query('INSERT INTO projects(organization_id,name,slug) VALUES($1,$2,$3) RETURNING id', [organizationId, 'Synthetic177', randomUUID()])).rows[0].id;
    const user = (await pool.query('INSERT INTO users(email,password_hash,role) VALUES($1,$2,$3) RETURNING *',
      [`${randomUUID()}@test.invalid`, 'not-a-login-password', 'researcher'])).rows[0];
    userId = user.id;
    await pool.query('INSERT INTO user_organizations(user_id,organization_id) VALUES($1,$2)', [userId, organizationId]);
    await pool.query('INSERT INTO user_projects(user_id,project_id) VALUES($1,$2)', [userId, projectId]);
    staff = jwt.sign({ sub: userId, email: user.email, role: user.role, ver: 0 }, config.jwt.secret,
      { algorithm: 'HS256', issuer: config.jwt.staffIssuer, audience: config.jwt.staffAudience, expiresIn: '1h' });
    server = require('../app').listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (organizationId) await pool.query('DELETE FROM organizations WHERE id=$1', [organizationId]);
    if (userId) await pool.query('DELETE FROM users WHERE id=$1', [userId]);
    if (server) await new Promise(resolve => server.close(resolve));
    if (pool) await pool.end();
    if (uploads) await fs.rm(uploads, { recursive: true, force: true });
  });

  it('accepts the immutable published policy after the draft changes and retains rejected physical time', async () => {
    const run = await admit();
    const draft = structuredClone(run.definition); delete draft.blocks[0].content.validTime;
    const changed = await request(`/protocols/${run.protocol.id}`, 'PATCH', { definition: draft, save_mode: 'draft' });
    assert.equal(changed.status, 200, await changed.clone().text());
    const failed = structuredClone(run.result);
    Object.assign(failed, { presentationId: 'failed', attempt: 2, qualityValid: false,
      qualityIssueCodes: ['valid_time_limit_reached'], qualityIssues: [{ code: 'valid_time_limit_reached', kind: 'quality' }] });
    Object.assign(failed.validTime, { acceptedMs: 1000, actualMs: 3027, extended: true, limitReached: true,
      acceptedSegments: [{ startMs: 0, endMs: 1000 }], excludedSegments: [
        { startMs: 1000, endMs: 3000, reasons: ['head_pose'] },
        { startMs: 3000, endMs: 3027, reasons: ['valid_time_deadline'] }] });
    run.payload.cognitiveResults.push(failed);
    const accepted = await request('/ingest', 'POST', run.payload, run.token);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.deepEqual((await stored(run.sessionId)).cognitiveResults, run.payload.cognitiveResults);
  });

  it('stores a final aggregate above the old 2 MiB limit and replays its unchanged finish key', async () => {
    const run = await admit(false, { heartRate: 'pos_candidates', respiration: 'torso' });
    const results = require('./fixtures/large-session.cjs')();
    const { FrameScheduling } = await import('../../participant-web/js/session-runtime/frame-scheduling.mjs');
    const { PhysiologyIntervals } = await import('../../participant-web/js/session-runtime/physiology-intervals.mjs');
    const { HEART_RATE_METHODS, RESPIRATION_METHODS } = await import('../../shared/physiology-methods.mjs');
    const intervals = new PhysiologyIntervals(null, true, true);
    const throughMs = 480 * 60000;
    for (let t = 0; t <= 2000 * 20; t += 20) intervals.markGaps(t, {
      heartRate: t % 40 ? 'face_missing' : 'warming_up'
    });
    for (let t = 0; t < throughMs; t += 500) intervals.record(t, {
      hrCandidateBpm: 93.68, confidence: .823456789, hrCandidateMethodVersion: HEART_RATE_METHODS.pos_candidates.methodVersion,
      rrCandidateRate: 14.28, rrCandidateScore: .089123456,
      rrCandidateMethodVersion: RESPIRATION_METHODS.torso.methodVersion, respirationEstimatedAtMs: t,
    }, 5000, 10000, 750);
    const scheduling = new FrameScheduling(0);
    scheduling.source(1, 1); scheduling.start(2); scheduling.complete(12);
    const finishAttemptId = randomUUID();
    const payload = { ...run.payload, cognitiveResults: results, physiology_intervals: intervals.snapshot(throughMs),
      meta: { tech: { framePipeline: { version: 'frame_pipeline.v2', scheduling: scheduling.snapshot(5000),
        faceDelegateProbe: { schemaVersion: 'face_delegate_probe.v1', scope: 'precheck_same_frame',
          decision: 'gpu_kept', samples: 8, gpuMeanMs: 42, cpuMeanMs: 25, cpuMaxMs: 27,
          modelBudgetMs: 20, creationMs: 100, warmupMs: 30, totalMs: 666,
          failedStage: null, deadlineExceeded: false } } } },
      lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
        completedAt: new Date().toISOString(), finishAttemptId },
      delivery: { schemaVersion: 'session_delivery.v1', sequence: 2, kind: 'final' } };
    payload.quality_assessment = require('../../shared/metric-quality').build(payload);
    for (const channel of ['heart_rate_candidates','respiration_candidates']) {
      const signal = payload.quality_assessment.signals.find(row => row.channel === channel);
      assert.equal(signal.sampleCount, 57600);
      assert.equal(signal.observedMs, throughMs - 500);
    }
    const wire = JSON.stringify(payload);
    assert.ok(Buffer.byteLength(wire) > 2 * 1024 ** 2 && Buffer.byteLength(wire) < 4 * 1024 ** 2);
    const headers = { 'Idempotency-Key': finishAttemptId };
    const missingCredential = await request('/ingest', 'POST', payload, 'not-a-token', headers);
    assert.equal(missingCredential.status, 401);
    for (const idempotent of [false, true]) {
      const response = await request('/ingest', 'POST', payload, run.token, headers);
      assert.equal(response.status, 200, await response.clone().text());
      const acknowledgement = await response.json();
      assert.equal(acknowledgement.idempotent, idempotent);
      assert.equal(acknowledgement.idempotency_key, finishAttemptId);
      assert.equal(acknowledgement.lifecycle_status, 'completed');
    }
    const saved = await stored(run.sessionId);
    assert.deepEqual(saved.cognitiveResults, results);
    assert.deepEqual(saved.physiology_intervals, payload.physiology_intervals);
    assert.equal(payload.quality_assessment.recordingIntegrity.storage, 'local_prepared');
    assert.deepEqual(saved.quality_assessment, {
      ...payload.quality_assessment,
      recordingIntegrity: { ...payload.quality_assessment.recordingIntegrity, storage: 'server_acknowledged' },
    });
    assert.deepEqual(saved.delivery, payload.delivery);
    assert.deepEqual(saved.meta.tech.framePipeline, payload.meta.tech.framePipeline,
      'new diagnostics must survive real HTTP/schema/DB persistence without removing scientific results');
    assert.equal(JSON.stringify(payload), wire);
  });

  it('retains a full 5000-trial aggregate above the previous 4 MiB limit through authenticated HTTP and PostgreSQL', async () => {
    const run = await admit(false);
    const { capacitySession } = await import('./fixtures/capacity-session.mjs');
    const { buildAggregatesPayload } = await import('../../participant-web/js/unified-aggregates-new.js');
    const source = capacitySession();
    source.ids = run.payload.ids;
    const payload = buildAggregatesPayload(source, { forIngest: true });
    payload.delivery = { schemaVersion: 'session_delivery.v1', sequence: 1, kind: 'final' };
    const response = await request('/ingest', 'POST', payload, run.token,
      { 'Idempotency-Key': source.lifecycle.finishAttemptId });
    assert.equal(response.status, 200, await response.clone().text());
    const saved = await stored(run.sessionId);
    assert.deepEqual(saved.cognitiveResults, source.cognitiveResults);
    assert.deepEqual(saved.experimentMeta.presentationPlan, source.experimentMeta.presentationPlan);
    assert.deepEqual(saved.physiology_intervals, source.physiologyIntervals);
  });

  it('rejects missing metadata and spoofed totals without writing, then accepts the unchanged delivery sequence', async () => {
    const run = await admit();
    const omitted = structuredClone(run.payload); delete omitted.cognitiveResults[0].validTime;
    let response = await request('/ingest', 'POST', omitted, run.token);
    assert.equal(response.status, 422, await response.clone().text());
    assert.equal((await response.json()).code, 'valid_time_not_declared');
    assert.equal(await stored(run.sessionId), undefined);
    const spoofed = structuredClone(run.payload); spoofed.cognitiveResults[0].validTime.acceptedMs = 1;
    response = await request('/ingest', 'POST', spoofed, run.token);
    assert.equal(response.status, 422, await response.clone().text());
    assert.equal(await stored(run.sessionId), undefined);
    response = await request('/ingest', 'POST', run.payload, run.token);
    assert.equal(response.status, 200, await response.clone().text());
  });

  it('uploads a published long passive protocol with valid-time partitions and replays its final receipt exactly once', async () => {
    const run = await admit(true, null, 320);
    const rows = Array.from({ length: 320 }, (_, i) => ({
      ...run.result, trialId: 'slide-' + (i + 1), presentationId: 'p:' + (i + 1),
      sourceTrialIndex: i, presentationIndex: i + 1, onsetMs: 1000 + i * 3200,
      validTime: { ...run.result.validTime, actualMs: 2400, extended: true,
        acceptedSegments: [{ startMs: 0, endMs: 1000 }, { startMs: 1400, endMs: 2400 }],
        excludedSegments: [{ startMs: 1000, endMs: 1400, reasons: ['face_missing'] }] }
    }));
    const checkpoint = { ...run.payload, cognitiveResults: rows.slice(0, 240) };
    const staged = await request('/ingest', 'POST', checkpoint, run.token);
    assert.equal(staged.status, 200, await staged.clone().text());
    const key = 'synthetic-long-passive-finish';
    const packet = { ...run.payload, cognitiveResults: rows,
      delivery: { ...run.payload.delivery, kind: 'final', sequence: 2 },
      lifecycle: { ...run.payload.lifecycle, state: 'completed', status: 'completed', finishAttemptId: key, completedAt: Date.now() } };
    const headers = { 'Idempotency-Key': key };
    const first = await request('/ingest', 'POST', packet, run.token, headers);
    assert.equal(first.status, 200, await first.clone().text());
    // Discard the first receipt, just as a tab losing the ACK would.
    await first.body?.cancel();
    const replay = await request('/ingest', 'POST', JSON.parse(JSON.stringify(packet)), run.token, headers);
    assert.equal(replay.status, 200, await replay.clone().text());
    assert.equal((await replay.json()).idempotent, true);
    assert.deepEqual((await stored(run.sessionId)).cognitiveResults, rows);
    assert.equal((await pool.query('SELECT used_runs FROM invitations WHERE id=$1', [run.invitation.id])).rows[0].used_runs, 1);
  });

  it('keeps old non-opted-in trials supported but rejects invented validTime on that publication', async () => {
    const run = await admit(false), invented = structuredClone(run.payload);
    invented.cognitiveResults[0].validTime = { schemaVersion: 'passive_valid_time.v1', targetMs: 2000, acceptedMs: 2000,
      actualMs: 2000, maxDurationMs: 3000, extended: false, limitReached: false,
      acceptedSegments: [{ startMs: 0, endMs: 2000 }], excludedSegments: [] };
    const rejected = await request('/ingest', 'POST', invented, run.token);
    assert.equal(rejected.status, 422, await rejected.clone().text());
    assert.equal(await stored(run.sessionId), undefined);
    const accepted = await request('/ingest', 'POST', run.payload, run.token);
    assert.equal(accepted.status, 200, await accepted.clone().text());
  });

  it('recovers a legacy checkpoint and the unchanged final request without counting an overhanging fixation', async () => {
    const run = await admit();
    run.payload.gaze_analytics = { schemaVersion: 'gaze_analytics.v1',
      coordinateSpace: 'stimulus_normalized_0_1', summary: {}, presentations: [{
      blockId: 'b', trialId: 't', presentationId: 'p', stimulusId: 'std_simple_black_square',
      presentationStartMs: 1000, validObservationDurationMs: 2000, fixationCountTotal: 2,
      grid: { width: 2, height: 2, values: [0, 0, 0, 433] },
      algorithm: { id: 'idt-fixation-heatmap', version: '1.2.0', parameters: {
        dispersionNorm: .04, minDurationMs: 100, maxGapMs: 100, qualityWeighting: 'latest_validated_segment' } },
      fixationPoints: [{ x: .5, y: .5, startMs: 100, durationMs: 200 },
        { x: .5, y: .5, startMs: 1800, durationMs: 233 }] }] };
    const strict = structuredClone(run.payload);
    strict.gaze_analytics.presentations[0].algorithm.version = '1.3.0';
    const invalid = await request('/ingest', 'POST', strict, run.token);
    assert.equal(invalid.status, 422, await invalid.clone().text());
    assert.equal((await invalid.json()).code, 'valid_time_not_declared');
    assert.equal(await stored(run.sessionId), undefined);
    const checkpoint = await request('/ingest', 'POST', run.payload, run.token);
    assert.equal(checkpoint.status, 200, await checkpoint.clone().text());
    const saved = await stored(run.sessionId);
    assert.deepEqual(saved.gaze_analytics, run.payload.gaze_analytics);
    const { presentationAttempts } = require('../analytics/attempts');
    const analytics = presentationAttempts({ features_payload: saved });
    assert.equal(analytics[0].fixationCountTotal, 1);
    assert.equal(analytics[0].validObservationDurationMs, 200);
    run.payload.delivery = { ...run.payload.delivery, sequence: 2, kind: 'final' };
    run.payload.lifecycle = { ...run.payload.lifecycle, state: 'completed', status: 'completed',
      completedAt: Date.now(), finishAttemptId: 'legacy-finish' };
    const wire = JSON.stringify(run.payload);
    for (const replay of [false, true]) {
      const finished = await request('/ingest', 'POST', run.payload, run.token, { 'Idempotency-Key': 'legacy-finish' });
      assert.equal(finished.status, 200, await finished.clone().text());
      const ack = await finished.json();
      assert.equal(ack.ingested, true);
      assert.equal(ack.idempotent, replay);
      assert.equal(ack.lifecycle_status, 'completed');
      assert.equal(JSON.stringify(run.payload), wire);
    }
    assert.deepEqual((await stored(run.sessionId)).cognitiveResults, run.payload.cognitiveResults);
    assert.deepEqual((await stored(run.sessionId)).gaze_analytics, run.payload.gaze_analytics);
  });
});
