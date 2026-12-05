import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { MAX_INGEST_BODY_BYTES, assertFinalPayloadLimits } from '../../participant-web/js/session-runtime/long-session-build-limits.mjs';
import { CheckpointBuilder } from '../../participant-web/js/session-runtime/checkpoint-builder.mjs';
import { sendSessionFeature, aggregateUploadTimeout } from '../../participant-web/js/session-runtime/ingest-transport.mjs';
import { persistenceErrorCode, persistenceMessage } from '../../participant-web/js/session-runtime/persistence-ui.mjs';
import { buildAggregatesPayload } from '../../participant-web/js/unified-aggregates-new.js';
import { sessionPresentationId } from '../../participant-web/js/session-runtime/presentation-plan.mjs';
import { capacitySession } from './fixtures/capacity-session.mjs';

const require = createRequire(import.meta.url);
const { createRouteAwareJsonParser } = require('../security/http-security');
const { validateSessionFeaturePayload } = require('../security/payload-policy');
const config = require('../config');
const largeResults = require('./fixtures/large-session.cjs');
const packet = () => ({ schemaVersion: 'session_feature.v1', ids: { session: 'synthetic-413', invitationCode: 'synthetic-invitation' },
  lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
    finishAttemptId: 'synthetic-stable-finish', completedAt: '2026-11-30T12:00:00Z' },
  delivery: { schemaVersion: 'session_delivery.v1', sequence: 139, kind: 'final' },
  cognitiveResults: largeResults(), events: [] });

function parse(route, body, limits = config.http.bodyLimits, encoding = null) {
  return new Promise(resolve => {
    const request = Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(body)]);
    Object.assign(request, { method: 'POST', url: route, path: route,
      headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)),
        ...(encoding ? { 'content-encoding': encoding } : {}) } });
    createRouteAwareJsonParser(limits)(request, {}, error => resolve({ error, body: request.body }));
  });
}
function fakeStorage() {
  const map = new Map([['wecog_ingest_token:synthetic-413:synthetic-invitation', 'expired-synthetic-token']]);
  return { getItem: key => map.get(key) || null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
}
const reply = (code, body) => new Response(JSON.stringify(body), { status: code });
const ack = body => ({ ingested: true, session_id: body.ids.session, idempotent: true, proxy_ready: false,
  qc_validity: null, idempotency_key: body.lifecycle.finishAttemptId,
  lifecycle_status: 'completed', completed_at: body.lifecycle.completedAt });

test('default API, browser/checkpoint and production manifest share a bounded 24 MiB aggregate budget', () => {
  assert.equal(MAX_INGEST_BODY_BYTES, 24 * 1024 ** 2);
  assert.equal(new CheckpointBuilder().maxPayloadBytes, MAX_INGEST_BODY_BYTES);
  const defaults = JSON.parse(execFileSync(process.execPath, ['-e',
    "delete process.env.INGEST_BODY_LIMIT; console.log(JSON.stringify(require('./config').http.bodyLimits))"],
  { cwd: new URL('../', import.meta.url), env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8' }));
  assert.equal(defaults.ingest, MAX_INGEST_BODY_BYTES);
  assert.equal(defaults.auth, '32kb'); assert.equal(defaults.default, '256kb');
  assert.match(readFileSync(new URL('../../../compose.production.yaml', import.meta.url), 'utf8'), /INGEST_BODY_LIMIT: "24mb"/);
  assert.match(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'), /INGEST_BODY_LIMIT=24mb/);
  assert.match(readFileSync(new URL('../../../deploy/production/nginx-wecog-container.conf', import.meta.url), 'utf8'), /client_max_body_size 55m;/);
  assert.equal(aggregateUploadTimeout(2 * 1024 ** 2), 30000);
  assert.equal(aggregateUploadTimeout(MAX_INGEST_BODY_BYTES), 106000);
});

test('a schema-valid long session reproduces the old 413 and passes the new byte gate without mutation', async () => {
  const data = packet(), wire = JSON.stringify(data);
  assert.ok(Buffer.byteLength(wire) > 2 * 1024 ** 2 && Buffer.byteLength(wire) < MAX_INGEST_BODY_BYTES);
  assert.deepEqual(validateSessionFeaturePayload(data), []);
  const old = await parse('/ingest', wire, { ...config.http.bodyLimits, ingest: '2mb' });
  assert.equal(old.error?.status, 413);
  const current = await parse('/ingest', wire);
  assert.equal(current.error, undefined);
  assert.deepEqual(current.body, data);
  assert.equal(assertFinalPayloadLimits(data), data);
  assert.equal(JSON.stringify(data), wire);
});

test('5000 actual and planned trials, 200 blocks and eight hours of physiology fit with at least 25% transport headroom', async t => {
  const source = capacitySession();
  const reopened = JSON.parse(JSON.stringify(source));
  const body = buildAggregatesPayload(reopened, { forIngest: true });
  const wire = JSON.stringify(body), bytes = Buffer.byteLength(wire), mib = 1024 ** 2;
  assert.ok(bytes > 12 * mib && bytes < MAX_INGEST_BODY_BYTES * .75);
  assert.equal((await parse('/ingest', wire, { ...config.http.bodyLimits, ingest: '4mb' })).error?.status, 413);
  const sent = await parse('/ingest', wire);
  assert.equal(sent.error, undefined);
  assert.deepEqual(validateSessionFeaturePayload(sent.body), []);
  assert.ok(validateSessionFeaturePayload(sent.body, { maxTrialAndPlanKeys: 100000 })
    .some(error => error.keyword === 'maxProperties'));
  assert.equal(assertFinalPayloadLimits(body), body);
  assert.equal(sent.body.cognitiveResults.length, 5000);
  assert.equal(sent.body.experimentMeta.presentationPlan.actual.length, 5000);
  assert.equal(sent.body.experimentMeta.presentationPlan.blocks.length, 200);
  assert.equal(sent.body.physiology_intervals.physiologySeries.heartRate.chunks.length, 192);
  assert.equal(sent.body.physiology_intervals.physiologySeries.respiration.chunks.length, 192);
  assert.equal(sent.body.physiology_intervals.gapLog.spans.length, 2000);
  assert.equal(sessionPresentationId(5000), 'p:5000');
  assert.throws(() => sessionPresentationId(5001), /presentation_plan_actual_limit/);
  assert.equal(JSON.stringify(sent.body), wire);
  t.diagnostic(`${bytes} bytes, ${(100 * (1 - bytes / MAX_INGEST_BODY_BYTES)).toFixed(1)}% of transport capacity free`);
});

test('strict route limits and decompressed-byte limits remain enforced', async () => {
  const overhead = Buffer.byteLength(JSON.stringify({ value: '' }));
  const atLimit = JSON.stringify({ value: 'x'.repeat(MAX_INGEST_BODY_BYTES - overhead) });
  assert.equal((await parse('/ingest', atLimit)).error, undefined);
  const above = JSON.stringify({ value: 'x'.repeat(MAX_INGEST_BODY_BYTES - overhead + 1) });
  for (const [body, encoding] of [[above, null], [gzipSync(above), 'gzip']]) {
    assert.equal((await parse('/ingest', body, config.http.bodyLimits, encoding)).error?.status, 413);
  }
  assert.equal((await parse('/auth/login', JSON.stringify({ value: 'x'.repeat(32768) }))).error?.status, 413);
  assert.equal((await parse('/protocols', JSON.stringify({ value: 'x'.repeat(256 * 1024) }))).error?.status, 413);
  assert.equal((await parse('/identity/signup', JSON.stringify({ value: 'x'.repeat(8192) }))).error?.status, 413);
  assert.equal((await parse('/invitations/by-code/example/ingest-token',
    JSON.stringify({ value: 'x'.repeat(4 * 1024 ** 2) }))).error?.status, 413);
  const unicode = { events: [], cognitiveResults: [], value: 'я'.repeat(MAX_INGEST_BODY_BYTES / 2) };
  assert.throws(() => assertFinalPayloadLimits(unicode), /session_payload_byte_limit/);
  assert.equal(unicode.value.length, MAX_INGEST_BODY_BYTES / 2);
});

test('dense valid-time partitions fit under both transport and typed-tree key limits', () => {
  const body = buildAggregatesPayload(capacitySession(), { forIngest: true });
  const acceptedSegments = [], excludedSegments = [];
  let at = 0;
  for (let i = 0; i < 10; i++) {
    acceptedSegments.push({ startMs: at, endMs: at += 1000 });
    if (i < 9) excludedSegments.push({ startMs: at, endMs: at += 450, reasons: ['face_missing'] });
  }
  const validTime = { schemaVersion: 'passive_valid_time.v1', targetMs: 10000, acceptedMs: 10000, actualMs: at,
    maxDurationMs: 15000, extended: true, limitReached: false, acceptedSegments, excludedSegments };
  for (const trial of body.cognitiveResults) Object.assign(trial, { validTime, task_id: 'passive_viewing', responseMode: 'none' });
  assert.equal(assertFinalPayloadLimits(body), body);
  assert.ok(validateSessionFeaturePayload(body, { maxTrialAndPlanKeys: 640000 })
    .some(error => error.keyword === 'maxProperties'));
  assert.deepEqual(validateSessionFeaturePayload(body), []);
});

test('401 renewal, 413 refusal, then manual retry use the exact same final bytes and idempotency key', async t => {
  const previous = { fetch: globalThis.fetch, sessionStorage: globalThis.sessionStorage };
  t.after(() => Object.assign(globalThis, previous));
  globalThis.sessionStorage = fakeStorage();
  const data = packet(), wire = JSON.stringify(data), received = [];
  let renewals = 0, serverFixed = false, calls = 0;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/ingest-token')) {
      renewals++; return reply(200, { token: 'fresh-synthetic-token' });
    }
    assert.equal(options.body, wire);
    assert.equal(options.headers['Idempotency-Key'], data.lifecycle.finishAttemptId);
    received.push(options.body); calls++;
    if (calls === 1) return reply(401, { error: 'expired' });
    return serverFixed ? reply(200, ack(data)) : reply(413, { code: 'payload_too_large' });
  };
  const options = { apiBase: 'https://api.wecog.test', retries: 4, backoffMs: 0,
    sleep: async () => {}, idempotencyKey: data.lifecycle.finishAttemptId };
  const rejected = await sendSessionFeature(data, options);
  assert.equal(rejected.status, 413); assert.equal(rejected.attempt, 2);
  assert.equal(calls, 2); assert.equal(renewals, 1);
  serverFixed = true;
  const sent = await sendSessionFeature(data, options);
  assert.equal(sent.ok, true); assert.equal(sent.result.idempotent, true);
  assert.equal(calls, 3); assert.ok(received.every(body => body === wire));
  assert.equal(JSON.stringify(data), wire);
});

test('oversized UTF-8 final bodies are retained and rejected before network/token work, without automatic shrinking', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let calls = 0, failure;
  globalThis.fetch = async () => { calls++; throw new Error('must not fetch'); };
  const data = packet(); data.events = []; data.experimentMeta = { title: 'я'.repeat(MAX_INGEST_BODY_BYTES / 2) };
  const wire = JSON.stringify(data);
  const result = await sendSessionFeature(data, { apiBase: 'https://api.wecog.test', onFailure: error => { failure = error; } });
  assert.equal(result.status, 413); assert.equal(result.attempt, 0); assert.equal(result.code, 'payload_too_large');
  assert.equal(failure.httpStatus, 413); assert.equal(calls, 0); assert.equal(JSON.stringify(data), wire);
});

test('413 has an actionable localised message distinct from malformed data and does not echo server text', () => {
  assert.equal(persistenceErrorCode({ status: 413 }), 'tooLarge');
  assert.equal(persistenceErrorCode({ httpStatus: 413, payload: { error: '<script>private-secret</script>' } }), 'tooLarge');
  assert.equal(persistenceErrorCode({ status: 422 }), 'invalid');
  for (const language of ['ru', 'en']) {
    assert.match(persistenceMessage('tooLarge', language), /413/);
    assert.notEqual(persistenceMessage('tooLarge', language), persistenceMessage('invalid', language));
    assert.doesNotMatch(persistenceMessage('tooLarge', language), /script|private-secret/);
  }
});
