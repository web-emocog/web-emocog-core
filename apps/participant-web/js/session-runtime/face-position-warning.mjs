// Participant guidance only: never use these limits to correct gaze or gate rPPG.
export const FACE_POSITION_WARNING_LIMITS = Object.freeze({
    method: 'face_position_warning.v1',
    yaw: 8,
    pitch: 8,
    roll: 6,
    centerDisplacement: 0.035,
    relativeHeightChange: 0.08,
    holdMs: 750,
    maxFrameAgeMs: 1000
});

const ANGLES = ['yaw', 'pitch', 'roll'];
const GOOD_STATUSES = new Set(['stable', 'ok', 'normal']);
const BAD_STATUSES = new Set(['tilted', 'unstable', 'off_center', 'error']);
const BAD_FACE_STATUSES = new Set(['too_small', 'too_large', 'out_of_zone', 'out_of_bounds', 'not_found']);
export const isFaceFramingRejected = status => BAD_FACE_STATUSES.has(status);
const finite = value => typeof value === 'number' && Number.isFinite(value);

export function facePositionWarningDeviation(current, reference = null) {
    if (!current || !ANGLES.every(axis => finite(current[axis]))) {
        return { status: 'missing', score: Infinity };
    }
    let score = Math.max(...ANGLES.map(axis => Math.abs(current[axis]) / FACE_POSITION_WARNING_LIMITS[axis]));
    if (reference) {
        const geometryKeys = ['centerX', 'centerY', 'height'];
        if (![current, reference].every(pose => [...ANGLES, ...geometryKeys].every(key => finite(pose[key]))
            && pose.height > 0)) return { status: 'missing', score: Infinity };
        score = Math.max(score,
            ...ANGLES.map(axis => Math.abs(current[axis] - reference[axis]) / FACE_POSITION_WARNING_LIMITS[axis]),
            Math.hypot(current.centerX - reference.centerX, current.centerY - reference.centerY)
                / FACE_POSITION_WARNING_LIMITS.centerDisplacement,
            Math.abs(current.height / reference.height - 1) / FACE_POSITION_WARNING_LIMITS.relativeHeightChange);
    }
    return { status: score <= 1 + 1e-12 ? 'aligned' : (score <= 1.55 ? 'near' : 'away'), score };
}

export function evaluateFacePositionWarning(frame, reference = null, now = Date.now()) {
    const unknown = { state: 'unknown', status: 'missing', score: Infinity };
    if (!frame || frame.error || frame.errorMessage || frame.face?.detected !== true) return unknown;
    // Capture wall time is comparable to now; monotonic frame timestamps are not.
    if (frame.wallTimestamp !== undefined && (!finite(frame.wallTimestamp)
        || now < frame.wallTimestamp || now - frame.wallTimestamp > FACE_POSITION_WARNING_LIMITS.maxFrameAgeMs)) return unknown;
    const pose = frame.pose;
    const status = String(pose?.status || '').toLowerCase();
    if (isFaceFramingRejected(frame.face.status) || pose?.isTilted === true || pose?.isStable === false
        || BAD_STATUSES.has(status) || pose?.eyesCentering?.centered === false) {
        return { state: 'bad', status: 'away', score: Infinity };
    }
    if (!GOOD_STATUSES.has(status) || !ANGLES.every(axis => finite(pose?.[axis]))) return unknown;
    const bbox = frame.face.bbox;
    // Match the mirrored guide reference, not the gaze coordinate space.
    const current = { ...pose };
    if (bbox) {
        if (!['x', 'y', 'width', 'height'].every(key => finite(bbox[key]))
            || bbox.width <= 0 || bbox.height <= 0) return unknown;
        current.centerX = 1 - bbox.x - bbox.width / 2;
        current.centerY = bbox.y + bbox.height / 2;
        current.height = bbox.height;
    }
    const deviation = facePositionWarningDeviation(current, reference);
    return { ...deviation, state: deviation.status === 'missing' ? 'unknown'
        : (deviation.status === 'aligned' ? 'good' : 'bad') };
}
