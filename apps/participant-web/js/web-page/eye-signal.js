import { FRAME_SCHEDULE } from '../session-runtime/protocol-profile.mjs?v=20261110-integration1';

const LEFT_EYE_OUTER = 362;
const LEFT_EYE_INNER = 263;
const RIGHT_EYE_OUTER = 33;
const RIGHT_EYE_INNER = 133;

function distance3d(a, b) {
    if (!a || !b) return null;
    const dx = (a.x || 0) - (b.x || 0);
    const dy = (a.y || 0) - (b.y || 0);
    const dz = (a.z || 0) - (b.z || 0);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function finiteOrNull(v) {
    return Number.isFinite(v) ? v : null;
}

function finiteMean(values) {
    const valid = (values || []).filter(Number.isFinite);
    if (valid.length === 0) return null;
    return valid.reduce((acc, value) => acc + value, 0) / valid.length;
}

function getEyeWidth(landmarks, idxA, idxB) {
    if (!Array.isArray(landmarks)) return null;
    const value = distance3d(landmarks[idxA], landmarks[idxB]);
    return Number.isFinite(value) && value > 0 ? value : null;
}

// A global hand flag or an incomplete face mask does not identify a covered eye.
function eyeCovered(segmentation, region, issue) {
    const visibility = segmentation?.faceVisibility;
    return visibility?.regions?.[region]?.reason === 'hand_occlusion'
        || (Array.isArray(visibility?.issues) && visibility.issues.includes(issue))
        || (Array.isArray(segmentation?.issues) && segmentation.issues.includes(issue));
}

export function extractEyeSignalSample(precheckResult, fallbackTimestamp = Date.now(), segmentation = null, segmentAgeMs = 0) {
    if (!precheckResult) return null;
    // A lost face can have zero-valued placeholder EARs. Keep the clock, not a false closure.
    if (precheckResult.face?.detected === false || precheckResult.error || precheckResult.errorMessage) {
        return { t: fallbackTimestamp, frameTimestamp: finiteOrNull(precheckResult.timestamp),
            leftEAR: null, rightEAR: null, earAvg: null, bothOpen: false };
    }

    const eyes = precheckResult.eyes || {};
    const landmarks = Array.isArray(precheckResult.landmarks) ? precheckResult.landmarks : null;

    // The continuous pipeline already supplies only fresh masks. Standalone loops
    // pass the age from capture, not from completion of the async segmenter.
    const mask = segmentAgeMs >= 0 && segmentAgeMs <= FRAME_SCHEDULE.segmentMaxAgeMs
        && !segmentation?.error ? segmentation : null;
    const leftCovered = eyeCovered(mask, 'leftEye', 'left_eye_hand_occluded');
    const rightCovered = eyeCovered(mask, 'rightEye', 'right_eye_hand_occluded');
    const leftEAR = leftCovered ? null : finiteOrNull(eyes?.left?.ear);
    const rightEAR = rightCovered ? null : finiteOrNull(eyes?.right?.ear);
    // Switching from a pair to one eye can itself resemble a closure. Keep
    // the visible eye's independent channel and interrupt the combined one.
    const covered = leftCovered || rightCovered;
    const earAvg = covered ? null : finiteMean([leftEAR, rightEAR]);

    const leftIrisRadius = finiteOrNull(eyes?.left?.iris?.radius);
    const rightIrisRadius = finiteOrNull(eyes?.right?.iris?.radius);
    const leftEyeWidth = getEyeWidth(landmarks, LEFT_EYE_OUTER, LEFT_EYE_INNER);
    const rightEyeWidth = getEyeWidth(landmarks, RIGHT_EYE_OUTER, RIGHT_EYE_INNER);

    const normalizedRadii = [];
    if (Number.isFinite(leftIrisRadius) && Number.isFinite(leftEyeWidth) && leftEyeWidth > 1e-6) {
        normalizedRadii.push(leftIrisRadius / leftEyeWidth);
    }
    if (Number.isFinite(rightIrisRadius) && Number.isFinite(rightEyeWidth) && rightEyeWidth > 1e-6) {
        normalizedRadii.push(rightIrisRadius / rightEyeWidth);
    }

    const pupilProxy = finiteMean(normalizedRadii);
    const hasAnySignal = [
        leftEAR,
        rightEAR,
        earAvg,
        leftIrisRadius,
        rightIrisRadius,
        leftEyeWidth,
        rightEyeWidth,
        pupilProxy
    ].some(Number.isFinite);

    if (!covered && !hasAnySignal && typeof eyes?.bothOpen !== 'boolean') {
        return null;
    }

    return {
        // Session analytics use wall-clock time. MediaPipe frame timestamps are
        // monotonic navigation time and are kept separately.
        t: Number.isFinite(fallbackTimestamp) ? fallbackTimestamp : Date.now(),
        frameTimestamp: Number.isFinite(precheckResult.timestamp)
            ? precheckResult.timestamp
            : null,
        leftEAR,
        rightEAR,
        earAvg,
        bothOpen: !covered && eyes?.bothOpen === true,
        leftIrisRadius,
        rightIrisRadius,
        leftEyeWidth,
        rightEyeWidth,
        pupilProxy
    };
}
