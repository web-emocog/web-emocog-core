import { FACE_THRESHOLDS, POSE_THRESHOLDS } from './precheck-analyzer/thresholds.js?v=20261210-delivery-boundary1';

export const PRECHECK_FRAMING_LIMITS = Object.freeze({
    minHeight: 0.17, maxHeight: 0.52, minAreaPct: FACE_THRESHOLDS.minSize, guideWidth: 0.36, guideHeight: 0.54
});

const BAD_LIGHT_STATUSES = new Set(['too_dark', 'too_bright', 'dark', 'bright', 'error']);
const BAD_POSE_STATUSES = new Set(['tilted', 'unstable', 'off_center', 'error']);
const FRAMING_REJECTIONS = new Set(['too_small', 'too_large', 'out_of_bounds', 'not_found']);

export const isFaceFramingRejected = status => FRAMING_REJECTIONS.has(status);

export function isCaptureFrameFresh(frame, now = Date.now()) {
    return Boolean(frame && !frame.error && !frame.errorMessage && (frame.wallTimestamp === undefined
        || Number.isFinite(frame.wallTimestamp) && now >= frame.wallTimestamp && now - frame.wallTimestamp <= 1000));
}

export function hasBadCaptureIllumination(illumination) {
    return BAD_LIGHT_STATUSES.has(String(illumination?.status || '').toLowerCase());
}

export function hasBadCapturePose(pose) {
    return Boolean(pose && (pose.isTilted === true || pose.isStable === false
        || BAD_POSE_STATUSES.has(String(pose.status || '').toLowerCase())
        || ['yaw', 'pitch', 'roll'].some(axis => Number.isFinite(pose[axis])
            && Math.abs(pose[axis]) > POSE_THRESHOLDS[`max${axis[0].toUpperCase()}${axis.slice(1)}`])));
}

export function isCapturePoseAcceptable(pose, limits = POSE_THRESHOLDS) {
    if (!pose || pose.isTilted === true || pose.isStable === false
        || !['stable', 'ok', 'normal'].includes(pose.status)) return false;
    return ['yaw', 'pitch', 'roll'].every(axis => typeof pose[axis] === 'number'
        && Number.isFinite(pose[axis]) && Math.abs(pose[axis]) <= limits[`max${axis[0].toUpperCase()}${axis.slice(1)}`])
        && pose.eyesCentering?.centered !== false;
}

export function isCaptureIlluminationAcceptable(illumination) {
    return illumination?.status === 'optimal';
}

// Distance is a face-size proxy, not a calibrated physical camera-height measurement.
export function getDistanceStatus(frame, limits = PRECHECK_FRAMING_LIMITS) {
    const face = frame?.face;
    const height = face?.bbox?.height;
    if (!face?.detected || !face.bbox) {
        return { available: false, failed: true, status: 'no_face', estimateCm: null };
    }
    if (!Number.isFinite(height) || height <= 0) {
        return { available: false, failed: true, status: 'unknown', estimateCm: null };
    }
    if (height < limits.minHeight || (limits.minAreaPct && Number.isFinite(face.bbox.width)
        && face.bbox.width * height * 100 + 1e-6 < limits.minAreaPct))
        return { available: true, failed: true, status: 'too_far', estimateCm: null };
    if (height > limits.maxHeight) return { available: true, failed: true, status: 'too_close', estimateCm: null };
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
