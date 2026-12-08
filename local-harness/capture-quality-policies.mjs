import { getDistanceStatus, isCapturePoseAcceptable, isCaptureIlluminationAcceptable } from
    '../apps/participant-web/js/precheck-status.mjs?v=20261204-capacity1';

// Local face/light preparation only; no task, calibration or gaze correction.
export function precheckFrameReasons(frame) {
    const reasons = [];
    if (!frame || frame.error || frame.errorMessage) reasons.push('analysis_error');
    if (frame?.face?.detected !== true) return [...reasons, 'face_missing'];
    const distance = getDistanceStatus(frame);
    if (distance.failed) reasons.push('precheck_distance');
    if (!isCapturePoseAcceptable(frame?.pose)) reasons.push(frame?.pose?.eyesCentering?.centered === false
        || frame?.pose?.status === 'off_center' ? 'precheck_centering' : 'precheck_pose');
    if (!isCaptureIlluminationAcceptable(frame?.illumination)) {
        const status = frame?.illumination?.status;
        reasons.push(['too_dark', 'too_bright', 'uneven', 'eye_shadow', 'glare'].includes(status)
            ? `light_${status}` : 'light_unmeasured');
    }
    if (frame?.eyes?.bothOpen !== true) reasons.push('precheck_eyes');
    return reasons;
}
