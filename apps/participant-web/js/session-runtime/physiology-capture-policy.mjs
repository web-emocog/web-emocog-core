// Runtime source checks, not precheck admission or gaze framing/correction.
export const PHYSIOLOGY_CAPTURE_LIMITS = Object.freeze({ yaw: 8, pitch: 8, roll: 6 });
export const CANDIDATE_POSE_LIMITS = Object.freeze({ yaw: 12, pitch: 12, roll: 9 });

export function physiologyCaptureReasons(frame, limits = PHYSIOLOGY_CAPTURE_LIMITS) {
    const reasons = [];
    if (!frame || frame.error || frame.errorMessage) reasons.push('analysis_error');
    if (frame?.face?.detected !== true) reasons.push('face_missing');
    const pose = frame?.pose;
    const measured = pose && ['yaw', 'pitch', 'roll'].every(axis => Number.isFinite(pose[axis]));
    if (!measured || !['stable', 'ok', 'normal', 'off_center', 'unstable', 'tilted'].includes(pose.status)) {
        reasons.push('pose_unmeasured');
    }
    if (measured && ['yaw', 'pitch', 'roll'].some(axis =>
        Math.abs(pose[axis]) > limits[axis])) reasons.push('pose_tilted');
    // Skin support/exposure/specular/motion/confidence remain the optical engine's
    // responsibility. Precheck stability/light labels and eye centering do not reset it.
    return reasons;
}
