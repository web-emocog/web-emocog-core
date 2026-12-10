import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { ingestValidationDiagnostics, validationPath } from '../../participant-web/js/session-runtime/ingest-validation.mjs';
import { INGEST_FIELD_NAMES, INGEST_ROOT_FIELDS } from '../../participant-web/js/session-runtime/ingest-validation-fields.mjs';
import { SessionDelivery } from '../../participant-web/js/session-runtime/delivery.mjs';
const require = createRequire(import.meta.url);
const { TOP_LEVEL_FIELDS, validateSessionFeaturePayload } = require('../security/payload-policy');

const issue = { path: '/qcSummary/continuity/segmentCount', keyword: 'type' };
const reply = { code: 'payload_schema_invalid', errors: [issue] };

test('diagnostic field names exactly follow the closed contracts, without arbitrary map keys', () => {
    const fields = new Set(['session', 'participant', 'participantAlias', 'invitationCode', 'sequence', 'kind', ...TOP_LEVEL_FIELDS]);
    function collect(rule) {
        for (const [key, child] of Object.entries(rule.properties || {})) { fields.add(key); collect(child); }
        for (const child of Object.values(rule.$defs || {})) collect(child);
        for (const child of rule.anyOf || []) collect(child);
        if (rule.items) collect(rule.items);
        if (typeof rule.additionalProperties === 'object') collect(rule.additionalProperties);
    }
    collect(require('../../../packages/shared/contracts/session-feature-data.v1.schema.json'));
    collect(require('../../../packages/shared/contracts/session-lifecycle.v1.schema.json'));
    collect(require('../../../packages/shared/contracts/physiology-intervals.v1.schema.json'));
    assert.deepEqual(INGEST_FIELD_NAMES, [...fields].sort());
    assert.deepEqual(INGEST_ROOT_FIELDS, [...TOP_LEVEL_FIELDS].sort());
    assert.equal(validationPath(issue.path), issue.path);
    assert.equal(validationPath('/events/249/targeted'), '/events/249/targeted');
    assert.equal(validationPath('/events/5000/targeted'), '/events/*/targeted');
    assert.equal(validationPath('/physiology_intervals/heartRateCandidates/samples/4999/confidence'),
        '/physiology_intervals/heartRateCandidates/samples/4999/confidence');
});

test('only bounded field names and keywords survive an untrusted validation response', () => {
    const body = { ...reply, error: 'PRIVATE-TOKEN', stack: '/private/server',
        errors: [{ ...issue, message: 'PRIVATE-TOKEN', value: 'synthetic-private@example.test' },
            { path: '/meta/tech/synthetic-private@example.test/PRIVATE-TOKEN', keyword: 'PRIVATE-TOKEN' },
            { path: '/meta/tech/1234567890123', keyword: 'required' },
            { path: '<img src=x>', keyword: 'type' }] };
    const before = JSON.stringify(body);
    const result = ingestValidationDiagnostics(422, body);
    assert.deepEqual(result.errors, [issue, { path: '/meta/tech/*/*', keyword: 'invalid' },
        { path: '/meta/tech/*', keyword: 'required' }, { path: '/', keyword: 'type' }]);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private|@|1234567890123|stack|value|message|<img/);
    assert.equal(JSON.stringify(body), before);
    assert.equal(ingestValidationDiagnostics(422, { code: 'pii_forbidden', errors: [issue] }).code, 'pii_forbidden');
    assert.equal(ingestValidationDiagnostics(422, { ...reply, errors: Array(100).fill(issue) }).errors.length, 20);
    assert.equal(ingestValidationDiagnostics(422, { ...reply, errors: Array(100).fill(issue) }).truncated, true);
    for (const code of ['valid_time_not_declared', 'survey_response_not_declared', 'rt_analyzer_input_limit']) {
        assert.deepEqual(ingestValidationDiagnostics(422, { code, details: 'PRIVATE-RESPONSE' }),
            { code, errors: [], truncated: false });
    }
    for (const status of [200, 401, 403, 409, 503, undefined]) assert.equal(ingestValidationDiagnostics(status, body), null);
    assert.equal(ingestValidationDiagnostics(422, { code: 'unknown-private-code', errors: [issue] }), null);
});

test('422 details survive checkpoint/reload as a sidecar, never as a changed ingest payload or QC', async () => {
    const { buildAggregatesPayload } = await import('../../participant-web/js/unified-aggregates-new.js');
    const data = { ids: { session: 'diagnostic-session', invitationCode: 'synthetic-invitation' },
        consent: { informed_consent: { accepted: true } }, qcSummary: { overallPass: false, analysisFps: 16 },
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' }, events: [] };
    const packetBefore = JSON.stringify(buildAggregatesPayload(data, { forIngest: true }));
    let now = 1000;
    const options = { sessionData: data, now: () => now,
        build: async () => buildAggregatesPayload(data, { forIngest: true }),
        send: async () => ({ ok: false, status: 422, code: reply.code, validation: reply }) };
    await new SessionDelivery(options).checkpoint();
    const restored = JSON.parse(JSON.stringify(data));
    assert.deepEqual(restored.serverBackup.validation, { ...reply, truncated: false });
    assert.equal(JSON.stringify(buildAggregatesPayload(restored, { forIngest: true })), packetBefore);
    assert.deepEqual(validateSessionFeaturePayload(buildAggregatesPayload(restored, { forIngest: true })), []);
    assert.equal(restored.qcSummary.overallPass, false);
    now += 300001;
    await new SessionDelivery({ ...options, sessionData: restored, send: async () => ({ ok: true, status: 200 }) }).checkpoint();
    assert.equal(restored.serverBackup.validation, null);
});

test('transport preserves the exact rejected bytes and bounds 422 retries, including after token expiry', async t => {
    const { sendSessionFeature } = await import('../../participant-web/js/session-runtime/ingest-transport.mjs');
    const saved = { fetch: globalThis.fetch, sessionStorage: globalThis.sessionStorage };
    t.after(() => Object.assign(globalThis, saved));
    const body = { schemaVersion: 'session_feature.v1', ids: { session: 'long-diagnostic', invitationCode: 'synthetic-long' },
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' },
        startTime: Date.UTC(2026, 10, 30), qcSummary: { overallPass: false, analysisFps: 16 }, events: [] };
    const wire = JSON.stringify(body), map = new Map([['wecog_ingest_token:long-diagnostic:synthetic-long', 'expired-token']]);
    globalThis.sessionStorage = { getItem: key => map.get(key) || null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) };
    let requests = 0, renewals = 0;
    globalThis.fetch = async (url, options) => {
        assert.ok(url.startsWith('https://api.wecog.test/'));
        if (url.endsWith('/ingest-token')) {
            renewals++;
            assert.deepEqual(JSON.parse(options.body), { session_id: body.ids.session });
            return new Response(JSON.stringify({ token: 'fresh-token' }), { status: 200 });
        }
        assert.equal(url, 'https://api.wecog.test/ingest');
        assert.equal(options.body, wire);
        requests++;
        return new Response(JSON.stringify(requests === 1 ? { error: 'expired' } : { ...reply, secret: 'PRIVATE-TOKEN' }),
            { status: requests === 1 ? 401 : 422 });
    };
    const result = await sendSessionFeature(body, { apiBase: 'https://api.wecog.test', retries: 4,
        backoffMs: 0, sleep: async () => {}, random: () => 0 });
    assert.equal(requests, 2); assert.equal(renewals, 1);
    assert.equal(result.status, 422);
    assert.deepEqual(result.validation, { ...reply, truncated: false });
    assert.equal(JSON.stringify(body), wire);
    assert.doesNotMatch(JSON.stringify(result.validation), /PRIVATE-TOKEN|fresh-token/);
});

test('precheck lighting and legacy upload telemetry serialize to the closed ingest contract', async () => {
    const { buildAggregatesPayload } = await import('../../participant-web/js/unified-aggregates-new.js');
    const { validateSessionFeaturePayload } = require('../security/payload-policy.js');
    const clock = Date.UTC(2026, 11, 10);
    const data = {
        ids: { session: 'synthetic-422-precheck' }, events: [
            { schemaVersion: 'session_event.v1', eventId: 'legacy-upload-1', category: 'upload',
                severity: 'info', timestamp: clock, type: 'upload_success', status: 201, attempt: 1 }
        ],
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress', startedAt: clock },
        precheck: { illumination: { value: 55, rawValue: 140, eyeValue: 50, eyeRawValue: 128,
            status: 'optimal', roi: 'face', issues: ['synthetic'], diagnostics: { method: 'regional_skin.v2' } } },
        gazeComparisonReport: { schemaVersion: 'gaze_on_target_comparison.v1', privateTestMarker: true }
    };
    const local = buildAggregatesPayload(data);
    const packet = buildAggregatesPayload(data, { forIngest: true });
    assert.deepEqual(validateSessionFeaturePayload(JSON.parse(JSON.stringify(packet))), []);
    assert.deepEqual(packet.precheck.illumination,
        { value: 55, rawValue: 140, eyeValue: 50, eyeRawValue: 128, status: 'optimal', roi: 'face' });
    assert.equal(packet.events[0].httpStatus, 201);
    assert.equal(Object.hasOwn(packet.events[0], 'status'), false);
    assert.equal(Object.hasOwn(packet, 'gazeComparisonReport'), false);
    assert.equal(local.precheck.illumination.diagnostics.method, 'regional_skin.v2');
    assert.equal(data.events[0].status, 201);
});

test('final upload persists only projected diagnostics outside pendingFinalUpload', () => {
    const source = fs.readFileSync(new URL('../../participant-web/js/web-page/tests-updated.js', import.meta.url), 'utf8');
    assert.match(source, /validation: uploadResult\.ok \? null : ingestValidationDiagnostics\(uploadResult\.status, uploadResult\.validation\)/);
    assert.doesNotMatch(source, /uploadPayload\.validation\s*=/);
});

test('compact tab recovery retains the safe diagnosis and the exact frozen final packet', async () => {
    const { SessionCheckpointStore } = await import('../../participant-web/js/session-runtime/checkpoint-store.mjs');
    const values = new Map(), storage = { getItem: key => values.get(key) || null,
        setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
    const payload = { schemaVersion: 'session_feature.v1', ids: { session: 'diagnostic-compact' },
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
            finishAttemptId: 'retained-finish', completedAt: Date.UTC(2026, 10, 30) }, events: [] };
    const diagnosis = ingestValidationDiagnostics(422, reply);
    const data = { ids: payload.ids, upload: { ok: false, httpStatus: 422, validation: diagnosis },
        serverBackup: { status: 'failed', validation: diagnosis },
        pendingFinalUpload: { finishAttemptId: 'retained-finish', payload } };
    const store = new SessionCheckpointStore({ indexedDB: null, sessionStorage: storage });
    await store.save('diagnostic-compact', data, { state: 'completed' });
    const restored = await new SessionCheckpointStore({ indexedDB: null, sessionStorage: storage }).load('diagnostic-compact');
    assert.deepEqual(restored.sessionData.upload.validation, diagnosis);
    assert.deepEqual(restored.sessionData.serverBackup.validation, diagnosis);
    assert.equal(JSON.stringify(restored.sessionData.pendingFinalUpload.payload), JSON.stringify(payload));
});

for (const minutes of [30, 125]) test(`synthetic ${minutes}-minute physiology, checkpoint and final packets satisfy the unchanged closed contract`, async () => {
    const { PhysiologyIntervals } = await import('../../participant-web/js/session-runtime/physiology-intervals.mjs');
    const { buildAggregatesPayload } = await import('../../participant-web/js/unified-aggregates-new.js');
    const { assertFinalPayloadLimits } = await import('../../participant-web/js/session-runtime/long-session-build-limits.mjs');
    const duration = minutes * 60000, epoch = Date.UTC(2026, 10, 30);
    const intervals = new PhysiologyIntervals(null, true);
    intervals.beginBlock({ blockId: 'synthetic-long', attempt: 1 }, 0);
    for (let ms = 0; ms < duration; ms += 500) intervals.record(ms, {
        bpm: 80, hrCandidateBpm: 81, confidence: .823456789, published: ms % 2000 !== 0,
        respRate: 12, respConf: .9, respPublished: true
    }, 10000, 20000, 750);
    for (const completed of [false, true]) {
        if (completed) intervals.endBlock('repeat_required', duration);
        const data = { ids: { session: 'synthetic-long-' + minutes }, startTime: epoch, events: [],
            physiologyIntervals: intervals.snapshot(duration), qcSummary: { overallPass: false, analysisFps: 16 },
            cognitiveResults: Array.from({ length: 500 }, (_, i) => ({ blockId: 'synthetic-long', trialId: 'trial-' + i,
                rt: 400, qualityValid: false, timestamp: epoch + i * 1000 })),
            lifecycle: { schemaVersion: 'session_lifecycle.v1', state: completed ? 'completed' : 'running',
                status: completed ? 'completed' : 'in_progress', startedAt: epoch,
                ...(completed ? { completedAt: epoch + duration, finishAttemptId: 'synthetic-final-' + minutes } : {}) } };
        const packet = JSON.parse(JSON.stringify(buildAggregatesPayload(data, { forIngest: true })));
        packet.delivery = { schemaVersion: 'session_delivery.v1', sequence: completed ? 2 : 1, kind: completed ? 'final' : 'checkpoint' };
        assertFinalPayloadLimits(packet);
        assert.deepEqual(validateSessionFeaturePayload(packet), []);
        assert.equal(packet.physiology_intervals.minutes.length, minutes);
        assert.equal(packet.physiology_intervals.heartRateCandidates.samples.length, Math.min(5000, minutes * 120));
        assert.equal(packet.physiology_intervals.heartRateCandidates.truncated, minutes * 120 > 5000);
        assert.equal(packet.cognitiveResults.length, 500);
        assert.equal(packet.qcSummary.overallPass, false);
    }
});
