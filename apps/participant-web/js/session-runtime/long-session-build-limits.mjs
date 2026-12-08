// Transport/schema limits only, never scientific/QC thresholds. Never truncate accepted trials.
import '../../../shared/session-delivery-limits.js?v=20261204-capacity1';

export const MAX_INGEST_BODY_BYTES = globalThis.WecogSessionDeliveryLimits.ingestBodyBytes;

export function fitHeartRateCandidateBudget(packet, maxBytes = MAX_INGEST_BODY_BYTES) {
    const series = packet.physiology_intervals?.heartRateCandidates;
    if (!series) return packet;
    const encoder = new TextEncoder();
    const bytes = value => encoder.encode(JSON.stringify(value)).byteLength;
    if (bytes(packet) <= maxBytes) return packet;

    // Fit only the optional diagnostic tail, before freezing the final upload.
    // The full local record retains its own candidate history.
    const { heartRateCandidates, ...intervals } = packet.physiology_intervals;
    const fit = { ...packet, physiology_intervals: intervals };
    const samples = [];
    intervals.heartRateCandidates = { ...heartRateCandidates, truncated: true, samples };
    let remaining = maxBytes - bytes(fit);
    if (remaining < 0) {
        delete intervals.heartRateCandidates;
        return fit;
    }
    for (const row of series.samples) {
        remaining -= bytes(row) + (samples.length ? 1 : 0);
        if (remaining < 0) break;
        samples.push(row);
    }
    return fit;
}

export class SessionBuildLimitError extends Error {
    constructor(code, details) { super(code); this.name = 'SessionBuildLimitError'; this.details = details; }
}

export function assertSessionSourceLimits(source, maxSamples = 1000000) {
    const samples = ['eyeTracking', 'eyeSignals', 'emotionSamples', 'bodyPoseSamples', 'emotionEvents', 'events']
        .reduce((sum, key) => sum + (Array.isArray(source[key]) ? source[key].length : 0), 0);
    if (samples > maxSamples) throw new SessionBuildLimitError('checkpoint_source_resource_limit', { samples, maxSamples });
    if (source.cognitiveResults?.length > 5000) throw new SessionBuildLimitError('session_cognitive_result_limit',
        { count: source.cognitiveResults.length, max: 5000 });
}

export function assertFinalPayloadLimits(packet, maxBytes = MAX_INGEST_BODY_BYTES) {
    for (const [key, max] of [['cognitiveResults', 5000], ['blocks', 200], ['events', 250]]) {
        if (packet[key]?.length > max) throw new SessionBuildLimitError('session_payload_item_limit', { key, count: packet[key].length, max });
    }
    const bytes = new Blob([JSON.stringify(packet)]).size;
    if (bytes > maxBytes) throw new SessionBuildLimitError('session_payload_byte_limit', { bytes, maxBytes });
    return packet;
}
