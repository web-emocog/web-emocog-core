import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { analyzeIllumination, analyzeParticipantIllumination } from '../../participant-web/js/precheck-analyzer/illumination.js';
import { EYE_LANDMARK_INDICES } from '../../participant-web/js/precheck-analyzer/constants.js';
import { PrecheckAnalyzer } from '../../participant-web/js/precheck-analyzer/PrecheckAnalyzer.js';
import { computeFrameFlags } from '../../participant-web/js/qc-metrics/frame-analysis.js';
import { SessionQualityDetector } from '../../participant-web/js/session-runtime/quality-detector.mjs';
import { validTimeFrameReasons } from '../../participant-web/js/session-runtime/passive-valid-time.mjs';
import { checkReadiness, getRecommendations, CATEGORY, PRIORITY } from '../../participant-web/js/precheck-analyzer/recommendations.js';

// Frozen v1 caller overrides retain backwards-compatible analyzer behavior.
const THRESHOLDS = Object.freeze({
    tooDark: 45, tooBright: 205, maxRegionalRatio: 1.6, maxSideDifference: 0.25,
    maxClippedFraction: 0.02, brightPixelThreshold: 245, minEyeToCheekRatio: 0.55,
    minRegionalPixels: 12, sampleStep: 3
});

function mesh() {
    const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
    for (const [i, x, y] of [[10, .5, .1], [152, .5, .9], [234, .15, .5], [454, .85, .5],
        [61, .35, .7], [291, .65, .7]]) points[i] = { x, y, z: 0 };
    for (const [indices, x0, x1] of [[EYE_LANDMARK_INDICES.left, .625, .75],
        [EYE_LANDMARK_INDICES.right, .25, .375]]) {
        const [outer, upperA, upperB, inner, lowerA, lowerB] = indices;
        points[outer] = { x: x0, y: .37 };
        points[inner] = { x: x1, y: .37 };
        points[upperA] = { x: x0 + .03, y: .35 };
        points[upperB] = { x: x1 - .03, y: .35 };
        points[lowerA] = { x: x0 + .03, y: .3875 };
        points[lowerB] = { x: x1 - .03, y: .3875 };
    }
    return points;
}

function frame(color = [160, 160, 160], width = 400, height = width) {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) data.set([...color, 255], i);
    return { width, height, data };
}

function paint(image, x0, y0, x1, y1, color, alpha = 255) {
    for (let y = Math.floor(y0 * image.height); y < Math.ceil(y1 * image.height); y++) {
        for (let x = Math.floor(x0 * image.width); x < Math.ceil(x1 * image.width); x++) {
            image.data.set([...color, alpha], (y * image.width + x) * 4);
        }
    }
    return image;
}

function analyze(image, landmarks = mesh(), thresholds = THRESHOLDS, eyes = EYE_LANDMARK_INDICES) {
    return analyzeIllumination(image, thresholds, landmarks, eyes);
}

function finiteDiagnostics(value) {
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `nonfinite diagnostic: ${value}`);
    if (value && typeof value === 'object') {
        assert.ok(!ArrayBuffer.isView(value), 'must not retain pixel buffers');
        for (const [key, nested] of Object.entries(value)) {
            assert.ok(!['data', 'pixels', 'landmarks'].includes(key), 'must not retain biometric inputs');
            finiteDiagnostics(nested);
        }
    }
}

test('participant exposure uses the previous inclusive 30..220 mean range and still rejects technical errors', () => {
    for (const [luma, status] of [[29, 'too_dark'], [30, 'optimal'], [54, 'optimal'],
        [205, 'optimal'], [220, 'optimal'], [221, 'too_bright']]) {
        const result = analyzeParticipantIllumination(frame([luma, luma, luma]), undefined, mesh());
        assert.equal(result.status, status);
        assert.equal(result.rawValue, luma);
        assert.equal(result.roi, 'face');
    }
    assert.equal(analyzeParticipantIllumination(null).status, 'error');
    assert.equal(analyzeParticipantIllumination(frame(), { tooDark: 170, tooBright: 220 }, mesh()).status, 'too_dark');
});

test('the local lab explicitly keeps its regional lighting diagnostics and stricter pose', () => {
    const participant = new PrecheckAnalyzer();
    const lab = new PrecheckAnalyzer({ strictCaptureDiagnostics: true });
    const image = frame([250, 140, 110]);
    paint(image, .635, .47, .66, .52, [255, 110, 90]);
    const analyze = owner => owner.analyzeLight(image, owner.thresholds.illumination, mesh());
    assert.equal(analyze(participant).status, 'optimal');
    assert.equal(analyze(lab).status, 'glare');
    assert.equal(analyze(lab).diagnostics.method, 'regional_skin.v2');
    assert.equal(participant.thresholds.pose.maxYaw, 10);
    assert.equal(lab.thresholds.pose.maxYaw, 8);
});

test('regional shadows and glare remain diagnosable but no longer disqualify an adequately lit trial', () => {
    const image = paint(paint(frame(), .62, .4, .76, .45, [55, 55, 55]), .635, .47, .66, .52, [255, 110, 90]);
    const landmarks = mesh();
    const diagnostic = analyzeIllumination(image, undefined, landmarks);
    assert.ok(diagnostic.issues.includes('glare'));
    assert.ok(diagnostic.issues.includes('eye_shadow'));
    const observation = {
        face: { detected: true, status: 'ok' },
        pose: { status: 'stable', isStable: true, yaw: 9, pitch: 0, roll: 0 },
        illumination: analyzeParticipantIllumination(image, undefined, landmarks)
    };
    const reasons = currentFrame => validTimeFrameReasons({
        frame: currentFrame, gaze: { valid: true, correctedX: 400, correctedY: 300 },
        viewport: { width: 800, height: 600 }, segmentation: { isComplete: true, faceVisibility: { isComplete: true } },
        definition: { settings: { qualityControl: { rules: { lighting: { enabled: true, threshold: 60 } } } } }
    });
    const qc = new SessionQualityDetector();
    assert.equal(computeFrameFlags(observation).illuminationOk, true);
    assert.deepEqual(reasons(observation), []);
    qc.update(observation, null, 0);
    assert.deepEqual(qc.update(observation, null, 2500).raised, []);
    const dark = { ...observation, illumination: analyzeParticipantIllumination(frame([20, 20, 20]), undefined, landmarks) };
    assert.deepEqual(reasons(dark), ['low_light', 'protocol_qc_lighting']);
    qc.update(dark, null, 3000);
    assert.deepEqual(qc.update(dark, null, 5500).raised.map(issue => issue.code), ['low_light']);
});

test('uniform moderate brightness and multiple skin-like RGB tones pass only with regional support', () => {
    for (const color of [[45, 45, 45], [50, 50, 50], [70, 70, 70], [100, 100, 100],
        [150, 150, 150], [200, 200, 200], [205, 205, 205], [75, 55, 45], [130, 90, 65],
        [190, 140, 110], [225, 185, 155]]) {
        const result = analyze(frame(color));
        assert.equal(result.status, 'optimal', JSON.stringify(color));
        assert.deepEqual(result.issues, []);
        assert.equal(result.roi, 'face');
        assert.equal(result.faceValue, result.value);
        assert.equal(result.eyeValue, result.value);
        assert.equal(result.faceRawValue, result.rawValue);
        assert.ok(result.diagnostics.sampleCount > 0);
        for (const stats of Object.values(result.diagnostics.regions)) {
            assert.ok(stats.sampleCount >= 12 && stats.sampleCount <= 256);
            assert.equal(stats.clippedFraction, 0);
        }
        finiteDiagnostics(result);
    }
});

test('moderate local skin variation is not automatically a shadow or uneven illumination', () => {
    const image = frame();
    paint(image, .24, .45, .39, .58, [145, 145, 145]);
    paint(image, .38, .14, .62, .28, [170, 170, 170]);
    paint(image, .24, .4, .39, .45, [125, 125, 125]);
    paint(image, .62, .4, .76, .45, [130, 130, 130]);
    const result = analyze(image);
    assert.equal(result.status, 'optimal');
    assert.ok(result.diagnostics.leftEyeToCheekRatio > .55);
    assert.ok(result.diagnostics.rightEyeToCheekRatio > .55);
});

test('v2 defaults separate near highlights from the optical sampler near-rail limit', () => {
    for (const r of [245, 248, 250]) {
        const result = analyzeIllumination(frame([r, 176, 145]), undefined, mesh());
        assert.equal(result.status, 'optimal', `non-clipped warm highlight R=${r}`);
        assert.equal(result.diagnostics.method, 'regional_skin.v2');
        assert.equal(result.diagnostics.maxClippedFraction, 0);
    }
    for (const r of [251, 254, 255]) {
        const result = analyzeIllumination(frame([r, 140, 110]), undefined, mesh());
        assert.equal(result.status, 'glare');
        assert.equal(result.diagnostics.maxClippedFraction, 1);
    }
    assert.equal(analyzeIllumination(frame([222, 222, 222]), undefined, mesh()).status, 'too_bright',
        'do not admit exposure the unchanged optical engine would reject');
});

test('v2 defaults reject dim skin and previously tolerated directional and eye shadows', () => {
    assert.equal(analyzeIllumination(frame([54, 54, 54]), undefined, mesh()).status, 'too_dark');
    for (const color of [[55, 55, 55], [75, 55, 45], [130, 90, 65], [190, 140, 110], [225, 185, 155]]) {
        assert.equal(analyzeIllumination(frame(color), undefined, mesh()).status, 'optimal');
    }
    const sideShadow = paint(frame([128, 128, 128]), .62, .45, .76, .58, [162, 162, 162]);
    assert.equal(analyze(sideShadow).status, 'optimal', 'frozen v1 accepted this asymmetry');
    const corrected = analyzeIllumination(sideShadow, undefined, mesh());
    assert.equal(corrected.status, 'uneven');
    assert.ok(corrected.diagnostics.sideDifference > .15);
    assert.ok(corrected.diagnostics.sideDifference < .25);
    const eyeShadow = paint(frame(), .62, .4, .76, .45, [105, 105, 105]);
    assert.equal(analyze(eyeShadow).status, 'optimal');
    assert.equal(analyzeIllumination(eyeShadow, undefined, mesh()).status, 'eye_shadow');
});

test('one-sided shadow fails even while the average face brightness remains moderate', () => {
    const image = frame();
    paint(image, .15, .1, .49, .9, [80, 80, 80]);
    const result = analyze(image);
    assert.equal(result.status, 'uneven');
    assert.ok(result.rawValue > THRESHOLDS.tooDark && result.rawValue < THRESHOLDS.tooBright);
    assert.ok(result.issues.includes('uneven_lighting'));
    assert.ok(result.diagnostics.sideDifference > .25);
    assert.ok(result.diagnostics.regionalRatio > 1.6);
});

test('forehead/cheek regional contrast fails even when both cheeks match', () => {
    const image = paint(frame(), .38, .14, .62, .28, [80, 80, 80]);
    const result = analyze(image);
    assert.equal(result.status, 'uneven');
    assert.equal(result.diagnostics.sideDifference, 0);
    assert.ok(result.diagnostics.regionalRatio > 1.6);
});

test('skin under either lower eyelid is compared to its own cheek, without averaging the eyes together', () => {
    for (const [x0, x1, key] of [[.62, .76, 'leftEyeToCheekRatio'], [.24, .39, 'rightEyeToCheekRatio']]) {
        const result = analyze(paint(frame(), x0, .4, x1, .45, [55, 55, 55]));
        assert.equal(result.status, 'eye_shadow');
        assert.deepEqual(result.issues, ['eye_shadow']);
        assert.ok(result.diagnostics[key] < .55);
        assert.equal(result.rawValue, 160, 'skin shadow must not be hidden in a whole-face average');
    }
});

test('dark irises, eyeballs, eyelids and lash margin do not manufacture a skin-shadow issue', () => {
    const image = frame();
    for (const [x0, x1] of [[.245, .38], [.62, .755]]) {
        paint(image, x0, .345, x1, .4, [0, 0, 0]);
    }
    const result = analyze(image);
    assert.equal(result.status, 'optimal');
    assert.equal(result.eyeRawValue, 160);
    assert.deepEqual(result.issues, []);
});

test('small local clipping in ANY channel fails even with a normal luminance mean', () => {
    for (const color of [[255, 110, 90], [110, 255, 90], [110, 90, 255]]) {
        const image = paint(frame(), .635, .47, .66, .52, color);
        const result = analyze(image);
        assert.equal(result.status, 'glare', JSON.stringify(color));
        assert.ok(result.issues.includes('glare'));
        assert.ok(result.rawValue > 100 && result.rawValue < 205);
        assert.ok(result.diagnostics.regions.leftCheek.clippedFraction > .02);
    }
});

test('clipped red skin-light channel is not lost by luminance conversion', () => {
    const result = analyze(frame([255, 140, 110]));
    assert.equal(result.status, 'glare');
    assert.ok(result.rawValue < 205);
    assert.equal(result.diagnostics.maxClippedFraction, 1);
});

test('periocular skin glare is checked independently of cheeks and forehead', () => {
    const result = analyze(paint(frame(), .62, .4, .76, .45, [255, 120, 110]));
    assert.equal(result.status, 'glare');
    assert.equal(result.diagnostics.regions.leftPeriocular.clippedFraction, 1);
    assert.equal(result.diagnostics.regions.leftCheek.clippedFraction, 0);
});

test('all-zero and all-white images fail with finite/null diagnostics, not ratio NaN', () => {
    for (const [value, status] of [[0, 'too_dark'], [255, 'too_bright']]) {
        const result = analyze(frame([value, value, value]));
        assert.equal(result.status, status);
        assert.ok(result.issues.includes(status));
        if (value === 255) assert.ok(result.issues.includes('glare'));
        assert.equal(result.rawValue, value);
        finiteDiagnostics(result);
    }
});

test('missing, empty, incomplete, malformed or off-frame meshes cannot pass on frame brightness', () => {
    const sparse = mesh(); delete sparse[100];
    const missingEye = mesh(); missingEye[373] = null;
    const nan = mesh(); nan[10].x = NaN;
    const infinite = mesh(); infinite[385].y = Infinity;
    const offFrame = mesh(); offFrame[234].x = -.1;
    const invalidUnused = mesh(); invalidUnused[200].x = '0.5';
    const collapsed = Array.from({ length: 478 }, () => ({ x: .5, y: .5 }));
    const overlappingEyes = mesh();
    for (const [i, idx] of EYE_LANDMARK_INDICES.left.entries()) {
        overlappingEyes[idx] = { ...overlappingEyes[EYE_LANDMARK_INDICES.right[i]] };
    }
    for (const points of [null, [], {}, mesh().slice(0, 20), sparse, missingEye, nan, infinite,
        offFrame, invalidUnused, collapsed, overlappingEyes, [...mesh(), { x: .5, y: .5 }]]) {
        const result = analyze(frame(), points);
        assert.equal(result.status, 'insufficient_data');
        assert.ok(result.issues.includes('illumination_insufficient_data'));
        finiteDiagnostics(result);
    }
});

test('bad caller-provided eye indices fail closed; iris indices cannot become skin support', () => {
    for (const eyes of [{}, { left: [], right: [] }, { left: [468, 469, 470, 471], right: [473, 474, 475, 476] },
        { left: [33, 133, 153, -1], right: EYE_LANDMARK_INDICES.right }]) {
        assert.equal(analyze(frame(), mesh(), THRESHOLDS, eyes).status, 'insufficient_data');
    }
    assert.equal(analyzeIllumination(frame(), THRESHOLDS, mesh()).status, 'optimal');
});

test('no-landmark brightness is diagnostic only, including extreme brightness', () => {
    for (const [value, issue] of [[0, 'too_dark'], [160, null], [255, 'too_bright']]) {
        const result = analyze(frame([value, value, value]), null);
        assert.equal(result.status, 'insufficient_data');
        assert.equal(result.roi, 'full_frame');
        assert.equal(result.rawValue, value);
        assert.ok(result.issues.includes('illumination_insufficient_data'));
        if (issue) assert.ok(result.issues.includes(issue));
        assert.equal(checkReadiness(result.issues).isReady, false);
    }
});

test('invalid dimensions, buffers and sampled pixels return a bounded error, never throw or pass', () => {
    for (const image of [null, {}, { width: 0, height: 1, data: [] }, { width: -1, height: 1, data: [] },
        { width: 2.5, height: 1, data: new Uint8Array(10) },
        { width: Infinity, height: 1, data: [] }, { width: 1, height: NaN, data: [] },
        { width: Number.MAX_SAFE_INTEGER, height: 10, data: [] },
        { width: 400, height: 400, data: new Uint8Array(4) },
        { width: 1, height: 1, data: new Uint8Array(8) }, { width: 1, height: 1, data: 'rgba' },
        { width: 1, height: 1, data: [NaN, 160, 160, 255] },
        { width: 1, height: 1, data: [160, Infinity, 160, 255] },
        { width: 1, height: 1, data: [-1, 160, 160, 255] },
        { width: 1, height: 1, data: [256, 160, 160, 255] }]) {
        const result = analyze(image, null);
        assert.equal(result.status, 'error');
        assert.deepEqual(result.issues, ['illumination_error']);
        assert.equal(result.value, null);
        finiteDiagnostics(result);
        assert.ok(JSON.stringify(result).length < 1500);
    }
});

test('transparent pixels and sub-minimum patches are not measured lighting support', () => {
    const transparent = frame();
    for (let i = 3; i < transparent.data.length; i += 4) transparent.data[i] = 0;
    const partial = paint(frame(), .62, .4, .76, .45, [160, 160, 160], 0);
    for (const image of [transparent, partial, frame([160, 160, 160], 40)]) {
        const result = analyze(image);
        assert.equal(result.status, 'insufficient_data');
        assert.ok(result.issues.includes('illumination_insufficient_data'));
        finiteDiagnostics(result);
    }
});

test('threshold overrides affect measured regions, but invalid thresholds never permit readiness', () => {
    const shadow = paint(frame(), .62, .4, .76, .45, [80, 80, 80]);
    assert.equal(analyze(shadow).status, 'eye_shadow');
    assert.equal(analyze(shadow, mesh(), { ...THRESHOLDS, minEyeToCheekRatio: .45 }).status, 'optimal');
    for (const options of [{ minRegionalPixels: 0 }, { minRegionalPixels: 257 }, { sampleStep: 0 },
        { sampleStep: 1.5 }, { maxRegionalRatio: Infinity }, { maxClippedFraction: NaN },
        { maxSideDifference: -1 }, { tooDark: 210, tooBright: 205 }]) {
        assert.equal(analyze(frame(), mesh(), { ...THRESHOLDS, ...options }).status, 'error');
    }
});

test('regional checks ignore bright or dark backgrounds outside the measured face support', () => {
    for (const background of [0, 255]) {
        const image = frame([background, background, background]);
        paint(image, .15, .1, .85, .9, [160, 160, 160]);
        assert.equal(analyze(image).status, 'optimal');
    }
});

test('five-region and fallback sampling stay capped at 1280/256 pixels, independent of resolution', () => {
    for (const [width, height] of [[400, 400], [1920, 1080], [7680, 4320]]) {
        let reads = 0;
        // A virtual RGBA buffer measures actual accesses without allocating full-frame pixels.
        const data = new Proxy(new Array(width * height * 4), {
            get(target, key) {
                if (key === 'length') return target.length;
                if (/^\d+$/.test(String(key))) { reads++; return Number(key) % 4 === 3 ? 255 : 160; }
                return Reflect.get(target, key);
            }
        });
        const image = { width, height, data };
        for (const points of [mesh(), null]) {
            reads = 0;
            const result = analyze(image, points);
            assert.equal(result.status, points ? 'optimal' : 'insufficient_data');
            assert.ok(reads <= (points ? 1280 : 256) * 4, `${width}x${height}: ${reads} reads`);
            assert.equal(reads, result.diagnostics.sampleCount * 4);
            assert.ok(JSON.stringify(result).length < 2000);
            finiteDiagnostics(result);
        }
    }
});

test('bounded sampling remains synchronous, same-frame and within a generous synthetic CPU budget', () => {
    const image = frame(), points = mesh();
    const originalPixel = image.data[0], originalPoint = { ...points[10] };
    const start = performance.now();
    for (let i = 0; i < 250; i++) assert.equal(analyze(image, points).status, 'optimal');
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 5000, `250 synthetic frames took ${elapsed.toFixed(1)} ms`);
    assert.equal(image.data[0], originalPixel);
    assert.deepEqual(points[10], originalPoint);
});

test('new lighting issues block readiness and produce actionable neutral Russian recommendations', () => {
    for (const issue of ['too_dark', 'too_bright', 'uneven_lighting', 'eye_shadow', 'glare',
        'illumination_insufficient_data', 'illumination_error']) {
        const [rec] = getRecommendations([issue, issue]);
        assert.equal(getRecommendations([issue, issue]).length, 1);
        assert.equal(rec.category, CATEGORY.LIGHTING);
        assert.equal(rec.priority, PRIORITY.HIGH);
        assert.match(rec.message, /камер[аыу]|камеру/);
        assert.match(rec.message, /уровне глаз/);
        assert.match(rec.message, /спереди/);
        assert.equal(checkReadiness([issue]).isReady, false);
    }
    assert.doesNotMatch(getRecommendations(['glasses_glare'])[0].message, /[Пп]оверните голову/);
});
