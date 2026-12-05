import { FACE_THRESHOLDS, POSE_THRESHOLDS } from './precheck-analyzer/thresholds.js?v=20261204-capacity1';

export const PRECHECK_FRAMING_LIMITS = Object.freeze({
    minHeight: 0.15, maxHeight: 0.52, guideWidth: 0.28, guideHeight: 0.40
});

export function isCapturePoseAcceptable(pose) {
    if (!pose || pose.isTilted === true || pose.isStable === false
        || !['stable', 'ok', 'normal'].includes(pose.status)) return false;
    return ['yaw', 'pitch', 'roll'].every(axis => typeof pose[axis] === 'number'
        && Number.isFinite(pose[axis]) && Math.abs(pose[axis]) <= POSE_THRESHOLDS[`max${axis[0].toUpperCase()}${axis.slice(1)}`])
        && pose.eyesCentering?.centered !== false;
}

export function isCaptureIlluminationAcceptable(illumination) {
    return illumination?.status === 'optimal';
}

// Distance is a face-size proxy, not a calibrated physical camera-height measurement.
export function getDistanceStatus(frame) {
    const face = frame?.face;
    const height = face?.bbox?.height;
    if (!face?.detected || !face.bbox) {
        return { available: false, failed: true, status: 'no_face', estimateCm: null };
    }
    if (!Number.isFinite(height) || height <= 0) {
        return { available: false, failed: true, status: 'unknown', estimateCm: null };
    }
    const width = face.bbox.width;
    if (height + 1e-6 < PRECHECK_FRAMING_LIMITS.minHeight
        || (Number.isFinite(width) && width * height * 100 + 1e-6 < FACE_THRESHOLDS.minSize))
        return { available: true, failed: true, status: 'too_far', estimateCm: null };
    if (height > PRECHECK_FRAMING_LIMITS.maxHeight) return { available: true, failed: true, status: 'too_close', estimateCm: null };
    return { available: true, failed: false, status: 'ok', estimateCm: null };
}

export function precheckPoseStatus(pose) {
    if (!pose) return 'pending';
    if (!pose.status || pose.status === 'unknown') return 'pending';
    return isCapturePoseAcceptable(pose) ? 'passed' : 'failed';
}

export function precheckContourStatus(frame) {
    if (frame?.error || frame?.errorMessage || frame?.visibility?.error || getDistanceStatus(frame).failed) return 'failed';
    return precheckPoseStatus(frame?.pose);
}
