const zones = ['chin','mouth','nose','forehead','leftEye','rightEye','leftCheek','rightCheek'];

// Only precheck may ask for a second view. Never reinterpret the runtime QC mask.
export function ambiguousChin(result) {
    const issues = result?.issues;
    const { chin, mouth, nose } = result?.faceVisibility?.regions ?? {};
    return !result?.error && result?.isComplete === false && Array.isArray(issues)
        && issues.length === 2 && issues.includes('chin_hand_occluded') && issues.includes('hand_on_face')
        && mouth?.isVisible === true && nose?.isVisible === true && chin?.reason === 'hand_occlusion'
        && chin.pixelCounts?.total > 0 && chin.pixelCounts.bodySkin > 0
        && chin.pixelCounts.faceSkin / chin.pixelCounts.total >= chin.thresholds?.minFaceSkin
        && chin.pixelCounts.hair / chin.pixelCounts.total < chin.thresholds.maxHair;
}

export async function confirmChin(result, frame, pixels, segmenter) {
    if (!ambiguousChin(result) || !pixels || !frame?.face?.detected || !frame.landmarks
        || !Number.isFinite(frame.timestamp)) return result;
    const { width, height } = pixels;
    const box = frame.face.bbox;
    if (!box || ![box.x,box.y,box.width,box.height,width,height].every(Number.isFinite)
        || box.width <= 0 || box.height <= 0) return result;

    // Aim for ~43% face extent in the square, keeping context and the same capture.
    const side = Math.round(Math.min(width, height, Math.max(box.width*width, box.height*height)*2.3));
    if (side <= 0) return result;
    const offset = (center, size) => Math.max(0, Math.min(size-side, Math.round(center*size-side/2)));
    const left = offset(box.x + box.width/2, width);
    const top = offset(box.y + box.height/2, height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = side;
    canvas.getContext('2d').putImageData(pixels, -left, -top);
    const points = frame.landmarks.map(p => ({x:(p.x*width-left)/side, y:(p.y*height-top)/side}));
    // VIDEO mode requires strictly increasing model timestamps, even for this same capture.
    const retry = await segmenter.segmentFrame(canvas, points, frame.timestamp + 1, true);
    const regions = retry?.faceVisibility?.regions;
    if (retry?.error || retry?.isComplete !== true || retry.issues?.length !== 0
        || !zones.every(k => regions?.[k]?.isVisible === true)) return result;
    // The session describes the original camera frame, not the transient square.
    const original = result.faceVisibility.regions;
    const restored = { ...regions };
    for (const name of zones) {
        if (!original[name]?.bounds) return result;
        restored[name] = { ...regions[name], bounds: original[name].bounds };
    }
    return { ...retry, timestamp: result.timestamp,
        faceVisibility: { ...retry.faceVisibility, regions: restored } };
}
