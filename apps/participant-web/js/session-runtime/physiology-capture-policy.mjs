// Runtime source checks, not precheck admission or gaze framing/correction.
export const PHYSIOLOGY_CAPTURE_LIMITS = Object.freeze({ yaw: 8, pitch: 8, roll: 6 });
export const CANDIDATE_POSE_LIMITS = Object.freeze({ yaw: 12, pitch: 12, roll: 9 });

// Camera geometry only. Precheck uses this for advice, not for admitting a face.
export function chestFraming(landmarks, width = 320, height = 180) {
    const nose = landmarks?.[1], top = landmarks?.[10], chin = landmarks?.[152];
    if (![nose, top, chin].every(p => p && [p.x,p.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1))
        || !(top.y < nose.y && nose.y < chin.y)) return null;
    const size = Math.hypot((chin.x-top.x)*width, (chin.y-top.y)*height);
    if (size < 23 || size > 105) return null;
    const x = nose.x*width, y = nose.y*height;
    const low = Math.round(y + .5*size), bottom = Math.round(y + 1.32*size);
    // Clip only the lower edge; never pad or shift the patch upward onto the face.
    const high = Math.min(height-1, bottom);
    if (low < 1 || high-low < Math.max(16, .75*(bottom-low))) return null;
    const regions = [[-.61,.11],[-.24,.55]].map(([a,b]) =>
        [Math.round(x+a*size), low, Math.round(x+b*size), high]);
    if (!regions.every(([left,,right]) => left >= 1 && right < width && right-left >= 16)) return null;
    return { regions, cropped: high < bottom };
}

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
