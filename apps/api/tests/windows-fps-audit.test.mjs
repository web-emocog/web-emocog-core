import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { FrameScheduling } from '../../participant-web/js/session-runtime/frame-scheduling.mjs';
import { FaceDelegateProbe, DELEGATE_PROBE_POLICY } from '../../participant-web/js/precheck-analyzer/delegate-probe.mjs';
import { pairedFpsWindows } from '../../../scripts/reference-data/performance.mjs';

const require = createRequire(import.meta.url);
const { validateSessionFeaturePayload } = require('../security/payload-policy');

test('paired five-second windows keep empty intervals, excluded tail and exact median', () => {
    const stats = new FrameScheduling(1000);
    for (let i = 0; i < 150; i++) {
        const now = 1001 + i * 33;
        stats.source(now, 1);
        if (i < 120) { stats.start(now); stats.complete(now + 1); }
    }
    const atBoundary = stats.snapshot(6000).fiveSecondWindows;
    assert.deepEqual(atBoundary, { windowMs: 5000, fullWindows: 1, partialTailMs: 0,
        analysisFpsMin: 24, sourceFpsMin: 30, sourceFpsAtAnalysisMin: 30, analysisFpsMedian: 24,
        analysisBelow22Windows: 0, analysisBelow25Windows: 1, sourceBelow25Windows: 0 });
    const missing = stats.snapshot(11234).fiveSecondWindows;
    assert.equal(missing.fullWindows, 2); assert.equal(missing.partialTailMs, 234);
    assert.equal(missing.analysisFpsMin, 0); assert.equal(missing.analysisFpsMedian, 12);
    assert.equal(missing.analysisBelow22Windows, 1);
    assert.equal(missing.sourceFpsAtAnalysisMin, 0);
    assert.equal(stats.analysisHistogram.length, 5001);
    assert.equal(stats.snapshot(12000).completedFrames, 120);
});

test('scheduler separates queue, timer and finish-to-start delay without inventing frames', () => {
    const stats = new FrameScheduling(0);
    stats.source(10, 1); stats.start(12); stats.complete(32);
    stats.source(40, 2, true); stats.timer(42, 48); stats.start(48); stats.complete(70);
    const summary = stats.snapshot(70);
    assert.equal(summary.notifications, 2); assert.equal(summary.sourceFrames, 3);
    assert.equal(summary.startedFrames, 2); assert.equal(summary.completedFrames, 2);
    assert.equal(summary.overwrittenNotifications, 1);
    assert.equal(summary.notificationToStart.meanMs, 5);
    assert.equal(summary.endToStart.meanMs, 16); assert.equal(summary.timerLateness.meanMs, 6);
    assert.equal(summary.fiveSecondWindows.analysisFpsMedian, null);
    const before = JSON.stringify(summary);
    for (const invalid of [-1, NaN, Infinity]) {
        stats.source(invalid, 1); stats.start(invalid); stats.complete(invalid);
    }
    assert.equal(JSON.stringify(stats.snapshot(70)), before);
});

test('a long sleep is represented by empty windows in constant memory and without filling time', () => {
    const stats = new FrameScheduling(0);
    stats.source(1, 1); stats.start(2); stats.complete(3);
    const result = stats.snapshot(125 * 60000);
    assert.equal(result.fiveSecondWindows.fullWindows, 1500);
    assert.equal(result.fiveSecondWindows.analysisBelow22Windows, 1500);
    assert.equal(result.fiveSecondWindows.analysisFpsMedian, 0);
    assert.equal(result.completedFrames, 1);
    assert.ok(JSON.stringify(result).length < 1400);
});

test('new scheduler diagnostics round-trip through the closed schema and reject unknown/invalid fields', () => {
    const stats = new FrameScheduling(0); stats.source(1, 1); stats.start(2); stats.complete(3);
    const p = { schemaVersion: 'session_feature.v1', ids: { session: 'synthetic-scheduler' }, events: [],
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' },
        meta: { tech: { framePipeline: { version: 'frame_pipeline.v2', scheduling: stats.snapshot(6000) } } } };
    assert.deepEqual(validateSessionFeaturePayload(p), []);
    assert.deepEqual(validateSessionFeaturePayload(JSON.parse(JSON.stringify(p))), []);
    const legacy = structuredClone(p); delete legacy.meta.tech.framePipeline.scheduling;
    assert.deepEqual(validateSessionFeaturePayload(legacy), []);
    for (const mutate of [s => { s.frames = []; }, s => { s.notifications = -1; },
        s => { s.timerLateness.meanMs = Infinity; }, s => { s.fiveSecondWindows.windowMs = 1000; },
        s => { s.fiveSecondWindows.analysisFpsMedian = -1; }]) {
        const bad = structuredClone(p); mutate(bad.meta.tech.framePipeline.scheduling);
        assert.ok(validateSessionFeaturePayload(bad).some(error => error.path.includes('scheduling')));
    }
});

test('benchmark keeps source and analysis clocks paired and never hides an empty window', () => {
    const analysis = Array.from({ length: 120 }, (_, i) => i * 40 + 1);
    const source = Array.from({ length: 150 }, (_, i) => i * 33 + 1);
    const result = pairedFpsWindows(analysis, source, 10200);
    assert.equal(result.fullWindows, 2); assert.equal(result.partialTailMs, 200);
    assert.equal(result.windows[0].sourceFps, 30); assert.equal(result.windows[0].analysisFps, 24);
    assert.equal(result.windows[1].sourceFps, 0); assert.equal(result.windows[1].analysisFps, 0);
    assert.equal(result.analysisMedianFps, 12); assert.equal(result.engineeringTarget, 'below_target');
    assert.equal(pairedFpsWindows([], [], 2000).engineeringTarget, 'not_measured');
    assert.throws(() => pairedFpsWindows([20, 10], [], 5000), /performance_clock/);
});

test('real probe failure summaries and legacy summaries fit the same additive closed contract', async () => {
    const probe = new FaceDelegateProbe();
    for (let i = 0; i < DELEGATE_PROBE_POLICY.samples; i++) probe.observe(42, true);
    await probe.compare({ createCpu: async () => { throw new Error('PRIVATE-PATH'); } });
    const payload = { schemaVersion: 'session_feature.v1', ids: { session: 'synthetic-probe' }, events: [],
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'running', status: 'in_progress' },
        meta: { tech: { framePipeline: { version: 'frame_pipeline.v2', faceDelegateProbe: probe.summary } } } };
    assert.deepEqual(validateSessionFeaturePayload(JSON.parse(JSON.stringify(payload))), []);
    for (const key of ['creationMs', 'warmupMs', 'totalMs', 'failedStage', 'deadlineExceeded']) delete probe.summary[key];
    assert.deepEqual(validateSessionFeaturePayload(payload), []);
    probe.summary.privateException = 'PRIVATE-PATH';
    assert.ok(validateSessionFeaturePayload(payload).some(error => error.path.includes('faceDelegateProbe')));
});

test('replay matches v2 face output policy before initialization and keeps body-loaded controls', () => {
    const page = readFileSync(new URL('../../../scripts/reference-data/pipeline-benchmark-page.mjs', import.meta.url), 'utf8');
    const script = readFileSync(new URL('../../../scripts/reference-data/compare-pipeline.mjs', import.meta.url), 'utf8');
    assert.match(page, /new PrecheckAnalyzer\(\{ outputFaceBlendshapes: profile !== 'v2' \}\)/);
    assert.match(script, /id: 'before-v2-body', root: baseline, profile: 'v2', body: true/);
    assert.match(page, /faceRoundTripByAuxiliaryOverlap/);
    assert.match(page, /synchronousPostMessageMs/);
});

test('changed model loaders and transport owners invalidate their entire public cache chain', () => {
    const root = new URL('../../../', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('docker/web/public-files.json', root), 'utf8'));
    assert.ok(manifest.files.includes('apps/participant-web/js/session-runtime/frame-scheduling.mjs'));
    const owners = ['precheck-analyzer.js', 'face-segmenter.js', 'PrecheckAnalyzer.js', 'FaceSegmenter.js',
        'precheck-analyzer/index.js', 'face-segmenter/index.js', 'vision-worker-client.mjs', 'vision-worker.js',
        'continuous-body-pose.js', 'frame-pipeline.js', 'frame-scheduling.mjs', 'delegate-probe.mjs',
        'ingest-transport.mjs', 'ingest-validation.mjs', 'ingest-validation-fields.mjs', 'delivery.mjs',
        'data-sender.js', 'researcher-analytics-production.js'];
    const restoredCaptureOwners = new Set([
        'apps/participant-web/js/precheck-analyzer.js',
        'apps/participant-web/js/face-segmenter.js',
        'apps/participant-web/js/precheck-analyzer/PrecheckAnalyzer.js',
        'apps/participant-web/js/face-segmenter/FaceSegmenter.js',
        'apps/participant-web/js/precheck-analyzer/index.js',
        'apps/participant-web/js/face-segmenter/index.js',
        'apps/participant-web/js/session-runtime/vision-worker-client.mjs',
        'apps/participant-web/js/session-runtime/vision-worker.js',
        'apps/participant-web/js/session-runtime/continuous-body-pose.js',
        'apps/participant-web/js/session-runtime/frame-pipeline.js',
    ].map(file => new URL(file, root).href));
    const captureOwners = new Set([
        'apps/participant-web/js/session-runtime/ingest-transport.mjs',
        'apps/participant-web/js/session-runtime/ingest-validation.mjs',
        'apps/participant-web/js/session-runtime/ingest-validation-fields.mjs',
        'apps/participant-web/js/session-runtime/delivery.mjs',
        'apps/participant-web/js/web-page/data-sender.js',
        'apps/web/researcher-analytics-production.js',
    ].map(file => new URL(file, root).href));
    let checked = 0;
    for (const file of manifest.files.filter(file => /\.(?:html|js|mjs)$/.test(file) && !file.includes('/vendor/'))) {
        const source = readFileSync(new URL(file, root), 'utf8');
        for (const [, ref, version] of source.matchAll(/([A-Za-z0-9_./-]+\.(?:mjs|js))\?v=([A-Za-z0-9_.-]+)/g)) {
            if (!owners.some(name => ref === name || ref.endsWith('/' + name))) continue;
            const target = new URL(ref, new URL(file, root));
            target.search = ''; target.hash = '';
            const expected = restoredCaptureOwners.has(target.href) || target.href.endsWith('/apps/participant-web/js/web-page/data-sender.js')
                ? '20261210-delivery-boundary1'
                : target.href.endsWith('/apps/web/researcher-analytics-production.js') ? '20261204-coverage2'
                : captureOwners.has(target.href) ? '20261204-capacity1' : '20261201-recovery1';
            assert.equal(version, expected, `${file}: cached ${ref} must not retain old imports`);
            checked++;
        }
    }
    assert.ok(checked > 25, 'cover classic loaders, ESM owners, Worker and transport entries');
});
