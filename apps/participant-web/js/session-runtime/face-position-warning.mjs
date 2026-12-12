// Relative guide only: do not use this score to gate trials or physiology.
const FIELDS = ['centerX', 'centerY', 'height', 'yaw', 'pitch', 'roll'];
const measured = pose => pose && pose.height > 0 && FIELDS.every(key => Number.isFinite(pose[key]));

export function facePositionWarningDeviation(current, reference) {
    if (!measured(current) || !measured(reference)) return { status: 'missing', score: Infinity };
    const center = Math.hypot(current.centerX - reference.centerX, current.centerY - reference.centerY);
    const height = Math.abs(current.height / Math.max(reference.height, 0.01) - 1);
    const score = Math.max(center / 0.10, height / 0.22,
        Math.abs(current.yaw - reference.yaw) / 18,
        Math.abs(current.pitch - reference.pitch) / 18,
        Math.abs(current.roll - reference.roll) / 14);
    return { status: score <= 1 + 1e-12 ? 'aligned' : score <= 1.55 ? 'near' : 'away', score };
}
