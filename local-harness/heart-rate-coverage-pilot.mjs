import { physiologyCaptureReasons } from '../apps/participant-web/js/session-runtime/physiology-capture-policy.mjs?v=20261204-capacity1';

const WIDE = Object.freeze({ yaw: 12, pitch: 12, roll: 9 });

export function heartCaptureDecision(frame, t, collector, mode) {
    const strict = physiologyCaptureReasons(frame);
    if (!strict.length) return { admitted: true, reason: 'strict' };
    const poseOnly = strict.length === 1 && strict[0] === 'pose_tilted';
    if (poseOnly && mode === 'short_skip' && collector.captureQualityAllowed === true
        && Number.isFinite(t) && Number.isFinite(collector.lastFrameTimestamp)
        && t > collector.lastFrameTimestamp && t - collector.lastFrameTimestamp < 100) {
        return { admitted: false, reason: 'pose_short_skipped' };
    }
    if (poseOnly && mode === 'candidate_envelope' && Object.entries(WIDE)
        .every(([axis, limit]) => Math.abs(frame.pose[axis]) <= limit)) {
        return { admitted: true, reason: 'pose_shadow_only' };
    }
    return { admitted: false, reason: strict[0] };
}

// Used only by the private replay. Never forward its estimates to participant
// publication, summaries or API. The actual pose and images are not rewritten.
export function applyHeartPilotAdmission(frame, t, collector, mode) {
    const result = heartCaptureDecision(frame, t, collector, mode);
    if (result.reason !== 'pose_short_skipped') collector._applyCaptureAdmission(result.admitted);
    return result;
}
