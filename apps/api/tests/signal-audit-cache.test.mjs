import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { moduleReferences } from '../../../docker/web/stage-public.mjs';

const root = new URL('../../../', import.meta.url);
const tag = '20261204-capacity1';
const gazeTag = '20261208-block-calib1';
const blockChoiceTag = '20261208-block-choice1';
const participantChecksTag = '20261209-pre-dec04-checks1';
const deliveryBoundaryTag = '20261214-return3';
const signalCaptureTag = '20261215-signal1';
const signalCaptureSeeds = [
    'apps/participant-web/js/session-runtime/continuous-bpm.js',
    'apps/participant-web/js/session-runtime/gaze-history.mjs',
    'apps/participant-web/js/session-runtime/local-gaze-export.mjs',
    'apps/participant-web/js/session-runtime/torso-respiration.mjs',
    'apps/participant-web/js/web-page/heatmap.js',
    'apps/participant-web/js/web-page/ui-updated.js',
    'apps/shared/physiology-methods.mjs',
    'apps/shared/physiology-series.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/torso-expansion.mjs',
];
const deliveryBoundarySeeds = [
    'apps/shared/physiology-methods.mjs',
    'apps/shared/physiology-series.js',
    'apps/shared/passive-metrics.js',
    'apps/shared/metric-quality.js',
    'apps/web/researcher-analytics-production.js',
    'apps/participant-web/js/session-runtime/physiology-capture-policy.mjs',
    'apps/participant-web/js/session-runtime/torso-respiration.mjs',
    'apps/participant-web/js/session-runtime/ingest-validation-fields.mjs',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/torso-expansion.mjs',
    'apps/participant-web/js/session-runtime/local-gaze-export.mjs',
    'apps/participant-web/js/gaze-tracker/attention-metrics.js',
    'apps/participant-web/js/gaze-tracker/head-alignment.mjs',
    'apps/participant-web/js/gaze-tracker/head-pose-guide.js',
    'apps/participant-web/js/precheck-analyzer.js',
    'apps/participant-web/js/precheck-analyzer/illumination.js',
    'apps/participant-web/js/precheck-analyzer/thresholds.js',
    'apps/participant-web/js/precheck-status.mjs',
    'apps/participant-web/js/session-runtime/continuous-bpm.js',
    'apps/participant-web/js/session-runtime/frame-pipeline.js',
    'apps/participant-web/js/session-runtime/index.js',
    'apps/participant-web/js/session-runtime/passive-valid-time.mjs',
    'apps/participant-web/js/session-runtime/physiology-intervals.mjs',
    'apps/participant-web/js/unified-aggregates-new.js',
    'apps/participant-web/js/web-page/app-updated.js',
    'apps/participant-web/js/web-page/experimental_task-updated.js',
    'apps/participant-web/js/web-page/eye-signal.js',
    'apps/participant-web/js/web-page/heatmap.js',
    'apps/participant-web/js/web-page/precheck-updated.js',
    'apps/participant-web/js/web-page/stimulus-geometry.mjs',
    'apps/participant-web/js/web-page/tests-updated.js',
    'apps/shared/protocol-preflight.mjs',
    'apps/shared/standard-stimuli.js',
    'apps/web/developer/gaze-continuous-aoi.mjs',
    'apps/web/researcher-builder.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js',
];
const participantChecksSeeds = [
    'apps/participant-web/js/gaze-tracker/head-pose-guide.js',
    'apps/participant-web/js/precheck-analyzer.js',
    'apps/participant-web/js/precheck-analyzer/PrecheckAnalyzer.js',
    'apps/participant-web/js/precheck-analyzer/illumination.js',
    'apps/participant-web/js/precheck-analyzer/pose-analyzer.js',
    'apps/participant-web/js/precheck-analyzer/thresholds.js',
    'apps/participant-web/js/precheck-status.mjs',
    'apps/participant-web/js/qc-metrics/frame-analysis.js',
    'apps/participant-web/js/qc-pause-overlay-new.js',
    'apps/participant-web/js/session-runtime/face-position-warning.mjs',
    'apps/participant-web/js/session-runtime/passive-valid-time.mjs',
    'apps/participant-web/js/session-runtime/quality-detector.mjs',
    'apps/participant-web/js/web-page/precheck-updated.js',
    'apps/participant-web/translations.js',
];
const blockChoiceSeeds = [
    'apps/participant-web/js/gaze-tracker/gaze-session-comparison.mjs',
    'apps/participant-web/js/gaze-tracker/participant-gaze-models.mjs',
    'apps/participant-web/js/web-page/tests-updated.js',
];
const gazeSeeds = [
    'apps/shared/protocol-preflight.mjs',
    'apps/web/researcher-builder.js',
    'apps/participant-web/js/gaze-tracker/calibration-capture.mjs',
    'apps/participant-web/js/gaze-tracker/GazeTracker.js',
    'apps/participant-web/js/qc-metrics/QCMetrics.js',
    'apps/participant-web/js/gaze-tracker/participant-gaze-models.mjs',
    'apps/participant-web/js/gaze-tracker/gaze-session-comparison.mjs',
    'apps/participant-web/js/gaze-tracker/gaze-tests/common/analysis-loop.js',
    'apps/participant-web/js/session-runtime/frame-pipeline.js',
    'apps/participant-web/js/session-runtime/index.js',
    'apps/participant-web/js/web-page/app-updated.js',
    'apps/participant-web/js/web-page/experimental_task-updated.js',
    'apps/participant-web/js/web-page/tests-updated.js',
    'apps/participant-web/js/web-page/ui-updated.js',
    'apps/participant-web/translations.js',
];
const analyticsEntry = 'apps/web/researcher-analytics-production.js';
const analyticsTag = '20261204-coverage2';
const helper = 'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/roi-rgb-continuity.mjs';
const seeds = [
    'apps/participant-web/js/session-runtime/face-position-warning.mjs',
    'apps/participant-web/js/session-runtime/physiology-capture-policy.mjs',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/observed-window.mjs',
    'apps/participant-web/js/precheck-status.mjs',
    'apps/participant-web/js/precheck-analyzer/thresholds.js',
    'apps/participant-web/js/precheck-analyzer/illumination.js',
    'apps/participant-web/js/precheck-analyzer/recommendations.js',
    'apps/participant-web/js/precheck-analyzer/pose-analyzer.js',
    'apps/participant-web/js/precheck-analyzer/PrecheckAnalyzer.js',
    'apps/participant-web/js/precheck-analyzer.js',
    'apps/participant-web/js/qc-metrics/frame-analysis.js',
    'apps/participant-web/js/qc-metrics.js',
    'apps/participant-web/js/qc-pause-overlay-new.js',
    'apps/participant-web/js/gaze-tracker/head-pose-guide.js',
    'apps/participant-web/js/web-page/precheck-updated.js',
    'apps/participant-web/js/session-runtime/quality-detector.mjs',
    'apps/participant-web/translations.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/roi/roiFromLandmarks_v4.js',
    'apps/participant-web/js/gaze-tracker/attention-metrics.js',
    'apps/participant-web/js/gaze-tracker/calibration-capture.mjs',
    'apps/participant-web/js/gaze-tracker/validation-metrics.mjs',
    'apps/participant-web/js/gaze-tracker/validation-sampling.mjs',
    'apps/participant-web/js/qc-metrics/fps-monitor.js',
    'apps/participant-web/js/qc-metrics/metrics-calculator.js',
    'apps/participant-web/js/session-runtime/bpm-publication-gate.mjs',
    'apps/participant-web/js/session-runtime/continuous-bpm.js',
    'apps/participant-web/js/session-runtime/frame-pipeline.js',
    'apps/participant-web/js/session-runtime/passive-valid-time.mjs',
    'apps/participant-web/js/session-runtime/physiology-intervals.mjs',
    'apps/participant-web/js/session-runtime/gaze-history.mjs',
    'apps/participant-web/js/session-runtime/aggregate-worker.mjs',
    'apps/participant-web/js/session-runtime/checkpoint-builder.mjs',
    'apps/participant-web/js/session-runtime/ingest-validation-fields.mjs',
    'apps/participant-web/js/unified-aggregates-new.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/RppgEngine.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/config.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/session/SessionReporter.js',
    'lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/respiration-motion.js',
    helper,
];

function auditGraph() {
    const manifest = JSON.parse(readFileSync(new URL('docker/web/public-files.json', root), 'utf8'));
    const files = [...manifest.files, 'apps/participant-web/test-qc-metrics.html',
        'apps/participant-web/tools/session-report.js', 'apps/participant-web/tools/session-report.html']
        .filter(file => /\.(?:html|js|mjs)$/.test(file) && !file.includes('/vendor/'));
    const allowed = new Set(files), edges = [];
    for (const file of files) {
        const source = readFileSync(new URL(file, root), 'utf8');
        const refs = moduleReferences(source);
        if (file.endsWith('.html')) {
            refs.push(...[...source.matchAll(/<(?:script|link)\b[^>]*(?:src|href)\s*=\s*['"]([^'"\n]+)['"]/gi)]
                .map(match => match[1]));
        }
        for (const ref of refs) {
            if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref) || ref.includes('${')) continue;
            const clean = ref.split(/[?#]/)[0];
            const target = path.posix.normalize(clean.startsWith('/') ? clean.slice(1)
                : path.posix.join(path.posix.dirname(file), clean));
            if (allowed.has(target)) edges.push({ file, target, ref });
        }
    }
    function closure(entries) {
        const result = new Set(entries);
        let previousSize;
        do {
            previousSize = result.size;
            for (const edge of edges) if (result.has(edge.target)) result.add(edge.file);
        } while (result.size !== previousSize);
        return result;
    }
    return { manifest, affected: closure(seeds), gazeAffected: closure(gazeSeeds),
        blockChoiceAffected: closure(blockChoiceSeeds), participantChecksAffected: closure(participantChecksSeeds),
        deliveryBoundaryAffected: closure(deliveryBoundarySeeds), signalCaptureAffected: closure(signalCaptureSeeds), edges };
}

test('signal audit publishes the RGB continuity helper exactly once', () => {
    const { manifest } = auditGraph();
    assert.equal(manifest.files.filter(file => file === helper).length, 1);
    assert.equal(new Set(manifest.files).size, manifest.files.length);
});

test('signal audit invalidates every transitive public importer and affected HTML entrypoint', () => {
    const { affected, gazeAffected, blockChoiceAffected, participantChecksAffected, deliveryBoundaryAffected, signalCaptureAffected, edges } = auditGraph();
    for (const entry of [
        'apps/participant-web/mvp_with_precheck_1-updated.html',
        'apps/participant-web/test-qc-metrics.html',
        'apps/participant-web/tools/gaze-benchmark.html',
        'apps/participant-web/tools/session-report.html',
        'apps/web/developer/body-pose-test.html',
        'apps/web/developer/bpm-test.html',
        'apps/web/developer/emotion-test.html',
        'apps/web/researcher.html',
    ]) assert.ok(affected.has(entry), `missing signal-audit dependency path from ${entry}`);
    let checked = 0;
    for (const edge of edges) {
        if (!affected.has(edge.target) && !gazeAffected.has(edge.target) && !blockChoiceAffected.has(edge.target)
            && !participantChecksAffected.has(edge.target) && !deliveryBoundaryAffected.has(edge.target)
            && !signalCaptureAffected.has(edge.target)) continue;
        const expected = signalCaptureAffected.has(edge.target) ? signalCaptureTag
            : deliveryBoundaryAffected.has(edge.target) ? deliveryBoundaryTag
            : participantChecksAffected.has(edge.target) ? participantChecksTag
            : blockChoiceAffected.has(edge.target) ? blockChoiceTag
            : gazeAffected.has(edge.target) ? gazeTag : edge.target === analyticsEntry ? analyticsTag : tag;
        assert.equal(new URL(edge.ref, new URL(edge.file, root)).searchParams.get('v'), expected,
            `${edge.file}: stale or unversioned dependency ${edge.ref}`);
        checked++;
    }
    assert.ok(checked > 70, 'cover classic loaders, ESM imports, dynamic imports, Workers and HTML');
});

test('signal audit preserves unrelated recovery, state, model and heatmap versions', () => {
    const { affected, gazeAffected, blockChoiceAffected, participantChecksAffected, deliveryBoundaryAffected, signalCaptureAffected, edges } = auditGraph();
    const preserved = new Map([
        ['apps/participant-web/js/precheck-analyzer.js', '20261201-recovery1'],
        ['apps/participant-web/js/face-segmenter.js', '20261201-recovery1'],
        ['apps/participant-web/js/session-runtime/vision-worker-client.mjs', '20261201-recovery1'],
        ['apps/participant-web/js/session-runtime/vision-worker.js', '20261201-recovery1'],
        ['apps/participant-web/js/session-runtime/continuous-body-pose.js', '20261201-recovery1'],
        ['apps/participant-web/js/session-runtime/frame-scheduling.mjs', '20261201-recovery1'],
        ['apps/participant-web/js/precheck-analyzer/delegate-probe.mjs', '20261201-recovery1'],
        ['apps/participant-web/js/web-page/precheck-updated.js', '20261201-recovery1'],
        ['apps/participant-web/js/web-page/state.js', '20261025-1'],
        ['apps/participant-web/js/web-page/heatmap.js', '20261130-fixations1'],
    ]);
    const checked = new Set();
    for (const edge of edges) {
        if (!preserved.has(edge.target)) continue;
        const expected = signalCaptureAffected.has(edge.target) ? signalCaptureTag
            : deliveryBoundaryAffected.has(edge.target) ? deliveryBoundaryTag
            : participantChecksAffected.has(edge.target) ? participantChecksTag
            : blockChoiceAffected.has(edge.target) ? blockChoiceTag
            : gazeAffected.has(edge.target) ? gazeTag : affected.has(edge.target) ? tag : preserved.get(edge.target);
        assert.equal(new URL(edge.ref, new URL(edge.file, root)).searchParams.get('v'), expected,
            `${edge.file}: unrelated dependency version changed for ${edge.target}`);
        checked.add(edge.target);
    }
    assert.equal(checked.size, preserved.size);
});
