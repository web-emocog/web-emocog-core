/**
 * Illumination Analyzer
 * 
 * Анализ освещения кадра
 * 
 * @module precheck-analyzer/illumination
 */

import { ILLUMINATION_THRESHOLDS, PARTICIPANT_ILLUMINATION_THRESHOLDS } from './thresholds.js?v=20261214-return3';
import { EYE_LANDMARK_INDICES } from './constants.js';

const MAX_REGION_SAMPLES = 256;
// Engineering heuristics, not calibrated light/skin-tone or clinical measurements.
const REGIONAL_DEFAULTS = {
    maxRegionalRatio: 1.45, maxSideDifference: 0.15, maxClippedFraction: 0.02,
    brightPixelThreshold: 251, minEyeToCheekRatio: 0.70,
    minRegionalPixels: 12, sampleStep: 3
};
const REGION_NAMES = ['leftCheek', 'rightCheek', 'forehead', 'leftPeriocular', 'rightPeriocular'];

function emptyStats() {
    return { mean: null, clippedFraction: null, sampleCount: 0 };
}

function emptyResult() {
    return {
        value: null, rawValue: null, status: 'insufficient_data', issues: [], roi: 'full_frame',
        diagnostics: {
            method: 'regional_skin.v2', sampleCount: 0,
            regions: Object.fromEntries(REGION_NAMES.map(name => [name, emptyStats()])),
            regionalRatio: null, sideDifference: null, leftEyeToCheekRatio: null,
            rightEyeToCheekRatio: null, maxClippedFraction: null
        }
    };
}

function validFrame(frame) {
    if (!frame || !Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height) ||
        frame.width <= 0 || frame.height <= 0) return false;
    const length = frame.width * frame.height * 4;
    return Number.isSafeInteger(length) &&
        (Array.isArray(frame.data) || ArrayBuffer.isView(frame.data)) && frame.data.length === length;
}

function boundingRect(points, width, height, padding) {
    let minX = 1, minY = 1, maxX = 0, maxY = 0;
    for (const point of points || []) {
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
        minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
        minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y);
    }
    if (maxX <= minX || maxY <= minY) return null;
    const padX = (maxX - minX) * padding, padY = (maxY - minY) * padding;
    const sx = Math.max(0, Math.floor((minX - padX) * width));
    const sy = Math.max(0, Math.floor((minY - padY) * height));
    const ex = Math.min(width, Math.ceil((maxX + padX) * width));
    const ey = Math.min(height, Math.ceil((maxY + padY) * height));
    return ex > sx && ey > sy ? { sx, sy, ex, ey } : null;
}

function meanLuma({ width, data }, { sx, sy, ex, ey }) {
    let sum = 0;
    for (let y = sy; y < ey; y++) {
        const end = (y * width + ex) * 4;
        for (let i = (y * width + sx) * 4; i < end; i += 4) {
            sum += 299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2];
        }
    }
    return sum / (1000 * (ex - sx) * (ey - sy));
}

// Participant precheck and trial QC use the pre-December face-average rule.
// Regional measurements remain available to diagnostics, not participant admission.
export function analyzeParticipantIllumination(frame, thresholds = PARTICIPANT_ILLUMINATION_THRESHOLDS,
    landmarks = null, eyes = EYE_LANDMARK_INDICES) {
    const { tooDark, tooBright } = thresholds || {};
    const error = { value: null, rawValue: null, status: 'error', issues: ['illumination_error'] };
    if (!validFrame(frame) || !Number.isFinite(tooDark) || !Number.isFinite(tooBright)
        || tooDark < 0 || tooBright > 255 || tooDark >= tooBright) return error;
    const { width, height } = frame;
    const face = boundingRect(landmarks, width, height, 0.05);
    const mean = meanLuma(frame, face || { sx: 0, sy: 0, ex: width, ey: height });
    if (!Number.isFinite(mean) || mean < 0 || mean > 255) return error;
    const status = mean < tooDark ? 'too_dark' : mean > tooBright ? 'too_bright' : 'optimal';
    const result = { status, value: Math.round(mean / 255 * 100), rawValue: Math.round(mean),
        roi: face ? 'face' : 'full_frame', issues: status === 'optimal' ? [] : [status] };
    if (face && Array.isArray(eyes?.left) && Array.isArray(eyes.right)) {
        const eye = boundingRect([...eyes.left, ...eyes.right].map(i => landmarks[i]), width, height, 0.10);
        if (eye) {
            const eyeMean = meanLuma(frame, eye);
            if (Number.isFinite(eyeMean)) {
                result.eyeValue = Math.round(eyeMean / 255 * 100);
                result.eyeRawValue = Math.round(eyeMean);
            }
        }
    }
    return result;
}

function validThresholds(t) {
    return Object.keys(REGIONAL_DEFAULTS).every(key => Number.isFinite(t[key])) &&
        Number.isFinite(t.tooDark) && Number.isFinite(t.tooBright) &&
        t.tooDark >= 0 && t.tooBright <= 255 && t.tooDark < t.tooBright &&
        t.maxRegionalRatio >= 1 && t.maxRegionalRatio <= 255 &&
        t.maxSideDifference >= 0 && t.maxSideDifference <= 1 &&
        t.maxClippedFraction >= 0 && t.maxClippedFraction <= 1 &&
        t.brightPixelThreshold > 0 && t.brightPixelThreshold <= 255 &&
        t.minEyeToCheekRatio > 0 && t.minEyeToCheekRatio <= 1 &&
        Number.isSafeInteger(t.minRegionalPixels) && t.minRegionalPixels > 0 &&
        t.minRegionalPixels <= MAX_REGION_SAMPLES &&
        Number.isSafeInteger(t.sampleStep) && t.sampleStep > 0;
}

function validPoint(p) {
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) &&
        p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1;
}

function pixelRect(x0, y0, x1, y1, width, height) {
    const sx = Math.ceil(x0 * width), sy = Math.ceil(y0 * height);
    const ex = Math.floor(x1 * width), ey = Math.floor(y1 * height);
    return sx >= 0 && sy >= 0 && ex <= width && ey <= height && ex > sx && ey > sy
        ? { sx, sy, ex, ey } : null;
}

function faceRect(landmarks, width, height) {
    if (!Array.isArray(landmarks)) return null;
    const points = [10, 152, 234, 454].map(i => landmarks[i]);
    if (!points.every(validPoint)) return null;
    const [top, chin, sideA, sideB] = points;
    return pixelRect(Math.min(sideA.x, sideB.x), top.y,
        Math.max(sideA.x, sideB.x), chin.y, width, height);
}

function skinRects(landmarks, eyes, width, height, face) {
    if (!face || landmarks.length < 468 || landmarks.length > 478) return null;
    // Validate a fixed-size mesh; never expand a malformed ROI into a ready full frame.
    for (let i = 0; i < landmarks.length; i++) if (!validPoint(landmarks[i])) return null;
    const eyeBounds = indices => {
        if (!Array.isArray(indices) || indices.length < 4 || indices.length > 16 ||
            indices.some(i => !Number.isInteger(i) || i < 0 || i >= 468)) return null;
        const points = indices.map(i => landmarks[i]);
        const x0 = Math.min(...points.map(p => p.x)), x1 = Math.max(...points.map(p => p.x));
        return { x0, x1, y0: Math.min(...points.map(p => p.y)), y1: Math.max(...points.map(p => p.y)),
            width: x1 - x0, center: (x0 + x1) / 2 };
    };
    const left = eyeBounds(eyes?.left), right = eyeBounds(eyes?.right);
    if (!left || !right) return null;
    const faceWidth = (face.ex - face.sx) / width;
    const separation = Math.abs(left.center - right.center);
    if ([left, right].some(eye => eye.width < faceWidth * 0.06 || eye.width > faceWidth * 0.35 ||
        eye.y1 < eye.y0 || eye.y1 - eye.y0 > eye.width * 0.8) ||
        separation < Math.max(left.width, right.width) * 1.2) return null;

    const mouthY = Math.min(landmarks[61].y, landmarks[291].y);
    const rects = {};
    for (const [side, eye] of [['left', left], ['right', right]]) {
        // Start below the entire lid bbox with a margin: no iris, eyeball or lash pixels.
        rects[`${side}Periocular`] = pixelRect(eye.x0 + eye.width * 0.12,
            eye.y1 + eye.width * 0.18, eye.x1 - eye.width * 0.12,
            eye.y1 + eye.width * 0.48, width, height);
        rects[`${side}Cheek`] = pixelRect(eye.x0 + eye.width * 0.12,
            eye.y1 + eye.width * 0.65, eye.x1 - eye.width * 0.12,
            Math.min(eye.y1 + eye.width * 1.35, mouthY - eye.width * 0.1), width, height);
    }
    const eyeTop = Math.min(left.y0, right.y0), top = landmarks[10].y;
    if (eyeTop <= top || mouthY >= landmarks[152].y) return null;
    rects.forehead = pixelRect(Math.min(left.center, right.center) + separation * 0.15,
        top + (eyeTop - top) * 0.2, Math.max(left.center, right.center) - separation * 0.15,
        top + (eyeTop - top) * 0.65, width, height);
    return REGION_NAMES.every(name => {
        const r = rects[name];
        return r && r.sx >= face.sx && r.sy >= face.sy && r.ex <= face.ex && r.ey <= face.ey;
    }) ? rects : null;
}

function sampleRect(frame, rect, thresholds) {
    const stats = emptyStats();
    let total = 0, clipped = 0, step = thresholds.sampleStep;
    const w = rect.ex - rect.sx, h = rect.ey - rect.sy;
    let count = Math.ceil(w / step) * Math.ceil(h / step);
    while (step > 1 && count < thresholds.minRegionalPixels) {
        step--;
        count = Math.ceil(w / step) * Math.ceil(h / step);
    }
    while (count > MAX_REGION_SAMPLES) {
        step = Math.max(step + 1, Math.ceil(step * Math.sqrt(count / MAX_REGION_SAMPLES)));
        count = Math.ceil(w / step) * Math.ceil(h / step);
    }
    for (let y = rect.sy; y < rect.ey; y += step) {
        for (let x = rect.sx; x < rect.ex; x += step) {
            const i = (y * frame.width + x) * 4;
            const r = frame.data[i], g = frame.data[i + 1], b = frame.data[i + 2], a = frame.data[i + 3];
            if (![r, g, b, a].every(v => Number.isFinite(v) && v >= 0 && v <= 255)) {
                throw new Error('invalid_pixel');
            }
            if (a !== 255) continue;
            total += (299 * r + 587 * g + 114 * b) / 1000;
            // Match the optical sampler's near-rail limit, not ordinary 245-250 highlights.
            // A saturated single channel can disappear in the luminance mean.
            if (r >= thresholds.brightPixelThreshold || g >= thresholds.brightPixelThreshold ||
                b >= thresholds.brightPixelThreshold) clipped++;
            stats.sampleCount++;
        }
    }
    if (stats.sampleCount) {
        stats.mean = Math.min(255, Math.max(0, total / stats.sampleCount));
        stats.clippedFraction = clipped / stats.sampleCount;
    }
    return stats;
}

function combinedMean(stats) {
    const count = stats.reduce((sum, s) => sum + s.sampleCount, 0);
    return count ? stats.reduce((sum, s) => sum + (s.mean ?? 0) * s.sampleCount, 0) / count : null;
}

function addBrightness(result, mean, prefix = null) {
    const raw = mean === null ? null : Math.round(mean);
    const value = mean === null ? null : Math.round(mean / 255 * 100);
    if (prefix) {
        result[`${prefix}RawValue`] = raw;
        result[`${prefix}Value`] = value;
    } else {
        result.rawValue = raw;
        result.value = value;
    }
}

/**
 * Same-frame, bounded skin-patch heuristics. Eye values now describe skin BELOW
 * the lids, not the combined eye bbox. Face values aggregate cheeks and forehead.
 * Frame/face-only brightness is diagnostic, never sufficient for an optimal status.
 */
export function analyzeIllumination(imageData, thresholds = ILLUMINATION_THRESHOLDS, landmarks = null, eyeLandmarkIndices = null) {
    let result = emptyResult();
    try {
        const t = { ...REGIONAL_DEFAULTS, ...ILLUMINATION_THRESHOLDS, ...thresholds };
        if (!validFrame(imageData) || !validThresholds(t)) throw new Error('invalid_input');
        const { width, height } = imageData;
        const face = faceRect(landmarks, width, height);
        result.roi = face ? 'face' : 'full_frame';
        const rects = skinRects(landmarks, eyeLandmarkIndices ?? EYE_LANDMARK_INDICES, width, height, face);
        const d = result.diagnostics;
        if (!rects) {
            const stats = sampleRect(imageData, face ?? { sx: 0, sy: 0, ex: width, ey: height }, t);
            d.sampleCount = stats.sampleCount;
            addBrightness(result, stats.mean);
            if (face) addBrightness(result, stats.mean, 'face');
            result.issues.push('illumination_insufficient_data');
            if (stats.mean !== null && stats.mean < t.tooDark) result.issues.push('too_dark');
            if (stats.mean !== null && stats.mean > t.tooBright) result.issues.push('too_bright');
            return result;
        }
        for (const name of REGION_NAMES) {
            d.regions[name] = sampleRect(imageData, rects[name], t);
            d.sampleCount += d.regions[name].sampleCount;
        }
        const { leftCheek, rightCheek, forehead, leftPeriocular, rightPeriocular } = d.regions;
        const skin = [leftCheek, rightCheek, forehead];
        const mean = combinedMean(skin);
        addBrightness(result, mean);
        addBrightness(result, mean, 'face');
        addBrightness(result, combinedMean([leftPeriocular, rightPeriocular]), 'eye');
        if (REGION_NAMES.some(name => d.regions[name].sampleCount < t.minRegionalPixels)) {
            d.minimum = t.minRegionalPixels;
            result.issues.push('illumination_insufficient_data');
            return result;
        }

        const darkest = Math.min(...skin.map(s => s.mean)), brightest = Math.max(...skin.map(s => s.mean));
        d.regionalRatio = brightest > 0 ? brightest / Math.max(darkest, 1) : null;
        d.sideDifference = Math.abs(leftCheek.mean - rightCheek.mean) / Math.max(leftCheek.mean, rightCheek.mean, 1);
        d.leftEyeToCheekRatio = leftCheek.mean > 0 ? leftPeriocular.mean / Math.max(leftCheek.mean, 1) : null;
        d.rightEyeToCheekRatio = rightCheek.mean > 0 ? rightPeriocular.mean / Math.max(rightCheek.mean, 1) : null;
        d.maxClippedFraction = Math.max(...REGION_NAMES.map(name => d.regions[name].clippedFraction));
        if (darkest < t.tooDark) result.issues.push('too_dark');
        if (brightest > t.tooBright) result.issues.push('too_bright');
        if (d.maxClippedFraction > t.maxClippedFraction) result.issues.push('glare');
        if ([d.leftEyeToCheekRatio, d.rightEyeToCheekRatio].some(r => r !== null && r < t.minEyeToCheekRatio)) {
            result.issues.push('eye_shadow');
        }
        if (d.regionalRatio > t.maxRegionalRatio || d.sideDifference > t.maxSideDifference) {
            result.issues.push('uneven_lighting');
        }
        const first = result.issues[0];
        result.status = first === 'uneven_lighting' ? 'uneven' : first ?? 'optimal';
        return result;
    } catch {
        // Do not leak exception details or partially measured pixels to consumers.
        result = emptyResult();
        result.status = 'error';
        result.issues = ['illumination_error'];
        return result;
    }
}

/**
 * Проверка контрастности изображения
 * 
 * @param {ImageData} imageData - данные изображения
 * @returns {Object} результат {contrast, isGood}
 */
export function analyzeContrast(imageData) {
    const data = imageData.data;
    let min = 255, max = 0;
    
    for (let i = 0; i < data.length; i += 4) {
        const brightness = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        min = Math.min(min, brightness);
        max = Math.max(max, brightness);
    }
    
    const contrast = max - min;
    
    return {
        contrast: Math.round(contrast),
        min: Math.round(min),
        max: Math.round(max),
        isGood: contrast > 50  // Минимальный контраст
    };
}
