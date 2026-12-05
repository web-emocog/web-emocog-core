export const BPM_PUBLICATION_LIMITS = Object.freeze({
    hardMin: 45,
    hardMax: 180,
    cautionLow: 50,
    cautionHigh: 120,
    cautionConfidence: 0.70,
    cautionStreak: 8,
    cautionMaxSpread: 6,
    holdLastMs: 2500
});

export class BpmPublicationGate {
    constructor(limits = {}) {
        this.limits = { ...BPM_PUBLICATION_LIMITS, ...limits };
        this.reset();
    }

    reset() {
        this.lastConfirmed = null;
        this.lastEvaluationMs = null;
        this.resetCaution();
    }

    resetCaution() {
        this.cautionValues = [];
        this.cautionZone = null;
    }

    evaluate(output, timestampMs = performance.now()) {
        const bpm = output?.bpmPublished;
        const confidence = output?.confidence;
        if (!Number.isFinite(timestampMs) || timestampMs < 0
            || (this.lastEvaluationMs !== null && timestampMs <= this.lastEvaluationMs)) {
            this.resetCaution();
            return { accepted: false, bpm: null, reason: 'publication_clock_invalid', confidence: null };
        }
        this.lastEvaluationMs = timestampMs;
        const isHeldEngineValue = /^hold_/.test(String(output?.publishReason || ''));
        if ((output?.published !== true && !isHeldEngineValue) || !Number.isFinite(bpm)) {
            this.resetCaution();
            return { accepted: false, bpm: null, reason: output?.publishReason || 'engine_rejected', confidence: Number.isFinite(confidence) ? confidence : null };
        }
        if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
            this.resetCaution();
            return { accepted: false, bpm: null, reason: 'publication_confidence_invalid', confidence: null };
        }
        // A hold may retain a confirmed display value, but cannot contradict a fresh vote.
        if (output.published === true && ((output.publishReason != null && output.publishReason !== 'ok')
            || (output.valid != null && output.valid !== true)
            || (output.gatePass01 != null && output.gatePass01 !== 1) || output.gateFailReason != null
            || (output.safeGate != null && (output.safeGate.ok !== true || output.safeGate.reason != null))
            || (output.features?.hrSmoothingHeld != null
                && output.features.hrSmoothingHeld !== false && output.features.hrSmoothingHeld !== 0)
            || (output.features?.subharmonicBlock != null && output.features.subharmonicBlock !== 0))) {
            this.resetCaution();
            return { accepted: false, bpm: null, reason: 'publication_quality_conflict', confidence };
        }
        if (bpm < this.limits.hardMin || bpm > this.limits.hardMax) {
            this.resetCaution();
            return { accepted: false, bpm: null, reason: 'outside_physiological_range', confidence: Number.isFinite(confidence) ? confidence : null };
        }
        if (isHeldEngineValue) {
            this.resetCaution();
            const age = timestampMs - this.lastConfirmed?.timestampMs;
            const ttl = output.holdLastMs ?? this.limits.holdLastMs;
            if (!Number.isFinite(age) || age < 0 || !Number.isFinite(ttl) || ttl <= 0 || age > ttl
                || this.lastConfirmed.bpm !== bpm) {
                return { accepted: false, bpm: null, reason: 'hold_without_current_confirmation', confidence };
            }
            return { accepted: true, bpm, reason: 'held_last_valid', confidence,
                classification: 'held', held: true };
        }

        const zone = bpm < this.limits.cautionLow ? 'low' : (bpm > this.limits.cautionHigh ? 'high' : null);
        if (!zone) {
            this.resetCaution();
            this.lastConfirmed = { bpm, timestampMs };
            return { accepted: true, bpm, reason: 'ok', confidence: Number.isFinite(confidence) ? confidence : null, classification: 'typical', held: false };
        }
        if (!Number.isFinite(confidence) || confidence < this.limits.cautionConfidence) {
            this.resetCaution();
            return { accepted: false, bpm: null, reason: `${zone}_confidence`, confidence: Number.isFinite(confidence) ? confidence : null };
        }
        if (this.cautionZone !== zone) {
            this.cautionZone = zone;
            this.cautionValues = [];
        }
        this.cautionValues.push(bpm);
        if (this.cautionValues.length > this.limits.cautionStreak) this.cautionValues.shift();
        const spread = this.cautionValues.length
            ? Math.max(...this.cautionValues) - Math.min(...this.cautionValues)
            : Infinity;
        if (this.cautionValues.length < this.limits.cautionStreak || spread > this.limits.cautionMaxSpread) {
            return {
                accepted: false,
                bpm: null,
                reason: `${zone}_requires_confirmation`,
                confidence,
                confirmationCount: this.cautionValues.length
            };
        }
        this.lastConfirmed = { bpm, timestampMs };
        return { accepted: true, bpm, reason: `${zone}_confirmed`, confidence, classification: zone === 'high' ? 'elevated' : 'low' };
    }
}
