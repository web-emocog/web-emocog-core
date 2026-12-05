import { createPresentationPlan, createPresentationRecord, sessionPresentationId } from '../../../participant-web/js/session-runtime/presentation-plan.mjs';
import { PhysiologyIntervals } from '../../../participant-web/js/session-runtime/physiology-intervals.mjs';

export function capacitySession() {
    const startTime = 1760000000000, trialCount = 5000, interval = 5400, through = 480 * 60000;
    const long = (key, n) => `${key}-${n}-`.padEnd(96, key[0]);
    const blocks = Array.from({ length: 200 }, (_, b) => ({
        id: 'block-' + b, type: 'cognitive_task', blockConfig: { responseMode: 'keyboard' },
        trials: Array.from({ length: 25 }, (_, i) => ({
            id: long('trial', b * 25 + i),
            stimulus: { stimulusId: long('stimulus', b * 25 + i), stimulusVersion: '1' },
            condition: 'Многоязычное условие для длинного протокола', correctResponse: 'Space', duration: 5000, iti: 400
        }))
    }));
    const plan = createPresentationPlan({ blocks, seed: 42 });
    const cognitiveResults = [];
    for (const block of plan.blocks) for (const entry of block.entries) {
        const sequence = cognitiveResults.length + 1, ms = (sequence - 1) * interval;
        const presentationId = sessionPresentationId(sequence);
        const record = createPresentationRecord(plan, { blockId: block.blockId, planItemId: entry.planItemId,
            presentationId, sequence, attempt: 1, epochMs: startTime + ms, perfMs: ms,
            timeOriginMs: startTime, sessionStartEpochMs: startTime });
        Object.assign(record, { status: 'completed', stimulusOnEpochMs: startTime + ms,
            stimulusOffEpochMs: startTime + ms + 5000, stimulusOnPerfMs: ms, stimulusOffPerfMs: ms + 5000,
            effectiveStimulusDurationMs: 5000, actualItiMs: 400 });
        plan.actual.push(record);
        cognitiveResults.push({
            trialId: entry.trialId, presentationId, presentationIndex: sequence, onsetMs: ms,
            block: block.blockId, blockId: block.blockId, task_id: 'simple_rt', stimulusId: entry.stimulusId,
            stimulusType: 'shape', expectedResponse: 'Space', rt: 400, condition: entry.condition, response: 'Space',
            responseMode: 'keyboard', inputType: 'keyboard', decisionTimestampMs: ms + 400, pointerSummary: null,
            correct: true, attempt: 1, qualityValid: true, skippedMedia: false, qualityIssueCodes: [], qualityIssues: [],
            sourceTrialIndex: entry.sourceIndex, repeatSequenceIndex: entry.orderIndex, timestamp: startTime + ms + 5000
        });
    }
    const ledger = new PhysiologyIntervals(null, true, true);
    for (let ms = 0; ms <= 40000; ms += 20) ledger.markGaps(ms, { heartRate: ms % 40 ? 'face_missing' : 'warming_up' });
    for (let ms = 0; ms < through; ms += 500) ledger.record(ms, {
        hrCandidateBpm: 78.5, confidence: .85, hrCandidateMethodVersion: 'research.pos_candidate_envelope.v1',
        rrCandidateRate: 14.5, rrCandidateScore: .4, rrCandidateMethodVersion: 'research.torso_multiscale_bounded.v1',
        respirationEstimatedAtMs: ms
    }, 5000, 20000, 750);
    return { startTime, ids: { session: 'synthetic-capacity' },
        lifecycle: { schemaVersion: 'session_lifecycle.v1', state: 'completed', status: 'completed',
            completedAt: startTime + through, finishAttemptId: 'capacity-finish' },
        cognitiveResults, physiologyIntervals: ledger.snapshot(through),
        experimentMeta: { presentationPlan: plan, presentationSequence: trialCount }, events: [] };
}
