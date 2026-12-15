import '../../../shared/physiology-series.js?v=20261214-return3';

const { VERSION: SERIES_VERSION, ChannelRecorder, GAP_REASONS, MAX_GAPS, validGapLog } = globalThis.WecogPhysiologySeries;
export const PHYSIOLOGY_INTERVAL_VERSION = 'physiology_intervals.v1';
const MINUTE_MS = 60000;
const MAX_MINUTES = 480;
const MAX_BLOCKS = 400;
const MAX_GAP_MS = 250;
const MAX_MS = 86400000;
const MAX_HR_CANDIDATES = 5000;
const MAX_CANDIDATE_GAP_MS = 750;
const HR_CANDIDATE_VERSION = 'heart_rate_candidates.v1';
const HR_CANDIDATE_METHOD = 'rppg_raw_engine_score.v1';
const BLOCK_STATUSES = new Set(['in_progress', 'accepted', 'repeat_required', 'interrupted']);
const SAMPLE_SCOPES = new Set(['independent_optical', 'mixed_scope']);

const counter = () => ({ sum: 0, count: 0, observedMs: 0 });
const channels = () => ({ heartRate: counter(), respiration: counter() });
const methodCode = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : null;
const eligibleCandidate = (bpm, confidence) => Number.isFinite(bpm) && bpm >= 1 && bpm <= 300
    && Number.isFinite(confidence) && confidence > .2 && confidence <= 1;

function restoreCandidates(data, throughMs) {
    if (data?.schemaVersion !== HR_CANDIDATE_VERSION || data.methodVersion !== HR_CANDIDATE_METHOD
        || typeof data.truncated !== 'boolean' || !Array.isArray(data.samples)
        || data.samples.length > MAX_HR_CANDIDATES) return null;
    let previous = -Infinity;
    const samples = [];
    for (const row of data.samples) {
        if (!Number.isSafeInteger(row?.tMs) || row.tMs < 0 || row.tMs >= throughMs || row.tMs <= previous
            || !eligibleCandidate(row.bpm, row.confidence) || typeof row.connectsPrevious !== 'boolean'
            || (row.connectsPrevious && row.tMs - previous > MAX_CANDIDATE_GAP_MS)) return null;
        const { tMs, bpm, confidence, connectsPrevious } = row;
        samples.push({ tMs, bpm, confidence, connectsPrevious });
        previous = tMs;
    }
    return { truncated: data.truncated, samples };
}
function restoreChannel(channel, min, max, duration) {
    if (!Number.isSafeInteger(channel?.count) || channel.count < 0 || channel.count > 10000000
        || channel.count > duration + 1 || !Number.isSafeInteger(channel.observedMs)
        || channel.observedMs < 0 || channel.observedMs > duration
        || (channel.count ? !Number.isFinite(channel.mean) || channel.mean < min || channel.mean > max
            : channel.mean !== null || channel.observedMs !== 0)
        || (Object.hasOwn(channel, 'methodVersion') && !methodCode(channel.methodVersion))) throw new Error('Invalid physiology checkpoint channel');
    return { sum: channel.count ? channel.mean * channel.count : 0, count: channel.count,
        observedMs: channel.observedMs, ...(channel.methodVersion ? { methodVersion: channel.methodVersion } : {}) };
}

function add(channel, value, method) {
    if (value !== null) {
        const incoming = methodCode(method);
        if (channel.methodVersion || incoming) {
            const previous = channel.count > 0 ? channel.methodVersion || 'legacy_summary' : incoming;
            channel.methodVersion = previous === (incoming || 'legacy_summary') ? previous : 'mixed_methods';
        }
        channel.sum += value;
        channel.count++;
    }
}

function describe(channel, duration) {
    return { mean: channel.count ? channel.sum / channel.count : null, count: channel.count,
        observedMs: Math.min(duration, channel.observedMs), ...(channel.methodVersion ? { methodVersion: channel.methodVersion } : {}) };
}

function describeChannels(row, duration) {
    return { heartRate: describe(row.heartRate, duration), respiration: describe(row.respiration, duration) };
}

export class PhysiologyIntervals {
    constructor(saved = null, independentOptical = false, compactSeries = false) {
        this.minutes = [];
        this.blocks = [];
        this.throughMs = 0;
        this.lastRecordedMs = null;
        this.truncated = false;
        this.active = null;
        this.compactSeries = compactSeries || saved?.physiologySeries?.schemaVersion === SERIES_VERSION;
        this.hrCandidates = independentOptical && !this.compactSeries ? [] : null;
        this.hrSeries = this.compactSeries ? new ChannelRecorder('heartRate') : null;
        this.rrSeries = this.compactSeries ? new ChannelRecorder('respiration') : null;
        this.hrCandidatesTruncated = false;
        this.gapSpans = [];
        this.activeGaps = { heartRate: null, respiration: null };
        this.gapThrough = null;
        this.gapLogTruncated = false;
        this.sampleScope = independentOptical ? 'independent_optical' : null;
        this.breakContinuity();
        if (saved?.schemaVersion !== PHYSIOLOGY_INTERVAL_VERSION) return;
        if (!Array.isArray(saved.minutes) || saved.minutes.length > MAX_MINUTES
            || !Array.isArray(saved.blocks) || saved.blocks.length > MAX_BLOCKS
            || !Number.isSafeInteger(saved.throughMs) || saved.throughMs < 0 || saved.throughMs > MAX_MS
            || typeof saved.truncated !== 'boolean'
            || saved.minutes.length !== Math.min(MAX_MINUTES, Math.ceil(saved.throughMs / MINUTE_MS))
            || (saved.throughMs > MAX_MINUTES * MINUTE_MS && !saved.truncated)) {
            throw new Error('Invalid physiology checkpoint');
        }
        this.throughMs = saved.throughMs;
        if (saved.gapLog && validGapLog(saved.gapLog, this.throughMs)) {
            this.gapSpans = saved.gapLog.spans.map(row => ({ ...row }));
            this.gapLogTruncated = saved.gapLog.truncated;
        }
        if (this.compactSeries) {
            const packed = saved.physiologySeries?.schemaVersion === SERIES_VERSION ? saved.physiologySeries : null;
            const legacy = !packed ? restoreCandidates(saved.heartRateCandidates, this.throughMs) : null;
            this.hrSeries = new ChannelRecorder('heartRate', packed?.heartRate, this.throughMs, this.throughMs > 0);
            this.rrSeries = new ChannelRecorder('respiration', packed?.respiration, this.throughMs, this.throughMs > 0);
            if (legacy) {
                for (const row of legacy.samples) {
                    if (!row.connectsPrevious) this.hrSeries.disconnect();
                    this.hrSeries.record(row.tMs, row.bpm, row.confidence, undefined, HR_CANDIDATE_METHOD);
                }
                this.hrSeries.disconnect();
                this.hrSeries.truncated = legacy.truncated;
            }
        } else if (Object.hasOwn(saved, 'heartRateCandidates')) {
            const candidates = restoreCandidates(saved.heartRateCandidates, this.throughMs);
            this.hrCandidates = candidates?.samples ?? [];
            this.hrCandidatesTruncated = candidates?.truncated ?? true;
        } else if (this.hrCandidates && this.throughMs > 0) {
            this.hrCandidatesTruncated = true;
        }
        if (saved.sampleScope !== undefined && !SAMPLE_SCOPES.has(saved.sampleScope)) throw new Error('Invalid physiology scope');
        if (independentOptical && saved.throughMs > 0 && saved.sampleScope !== 'independent_optical') this.sampleScope = 'mixed_scope';
        else if (!independentOptical) this.sampleScope = saved.sampleScope ?? null;
        this.truncated = saved.truncated === true;
        const restoreChannels = row => ({
            heartRate: restoreChannel(row.heartRate, 45, 180, row.endMs - row.startMs),
            respiration: restoreChannel(row.respiration, 6, 24, row.endMs - row.startMs)
        });
        this.minutes = saved.minutes.map((row, index) => {
            if (row?.startMs !== index * MINUTE_MS
                || row.endMs !== Math.min((index + 1) * MINUTE_MS, this.throughMs)) {
                throw new Error('Invalid physiology checkpoint minute');
            }
            return restoreChannels(row);
        });
        const attempts = new Map();
        let previousEnd = 0;
        this.blocks = saved.blocks.map((row, index) => {
            if (!Number.isSafeInteger(row?.startMs) || !Number.isSafeInteger(row.endMs)
                || row.startMs < previousEnd || row.endMs < row.startMs || row.endMs > this.throughMs
                || typeof row.blockId !== 'string' || !row.blockId.trim() || row.blockId.length > 128
                || !Number.isSafeInteger(row.attempt) || row.attempt <= (attempts.get(row.blockId) || 0)
                || row.attempt > 10000000 || !BLOCK_STATUSES.has(row.status)
                || (row.status === 'in_progress' && (index !== saved.blocks.length - 1 || row.endMs !== this.throughMs))) {
                throw new Error('Invalid physiology checkpoint block');
            }
            previousEnd = row.endMs;
            attempts.set(row.blockId, row.attempt);
            return { ...row,
            // An interrupted block ends at the last durable checkpoint, not at reload time.
            status: row.status === 'in_progress' ? 'interrupted' : row.status,
            ...restoreChannels(row) };
        });
    }

    breakHeartContinuity() {
        this.hrSeries?.disconnect();
        this.lastCandidateMs = null;
        this.previousHeartRate = false;
        this.previousBlockHeartRate = false;
    }

    breakContinuity() {
        this.breakHeartContinuity();
        this.rrSeries?.disconnect();
        this.previousTime = null;
        this.previousMinute = null;
        this.previousBlock = null;
        this.lastRespirationObservation = null;
        this.lastRespirationEstimateMs = null;
    }

    advance(ms) {
        if (!Number.isSafeInteger(ms) || ms < 0) return;
        this.throughMs = Math.max(this.throughMs, Math.min(ms, MAX_MS));
        if (ms > MAX_MINUTES * MINUTE_MS) this.truncated = true;
    }

    beginBlock({ blockId, attempt }, ms) {
        if (!Number.isSafeInteger(ms) || ms < this.throughMs || ms >= MAX_MS) return;
        // Duplicate/stale delivery is not a new attempt and must not end a live one.
        if (attempt != null && this.blocks.some(row => row.blockId === blockId && row.attempt === attempt)) return;
        const last = this.blocks.findLast(row => row.blockId === blockId)?.attempt ?? 0;
        attempt ??= last + 1;
        if (this.blocks.length >= MAX_BLOCKS || typeof blockId !== 'string' || !blockId.trim().length
            || blockId.length > 128 || !Number.isSafeInteger(attempt) || attempt <= last || attempt > 10000000) {
            this.truncated = true;
            return;
        }
        this.advance(ms);
        if (this.active) this.endBlock('interrupted', ms);
        this.hrSeries?.disconnect();
        this.rrSeries?.disconnect();
        this.lastCandidateMs = null;
        this.active = { blockId, attempt, startMs: this.throughMs, status: 'in_progress', ...channels() };
        this.blocks.push(this.active);
    }

    endBlock(status, ms) {
        if (!this.active || !BLOCK_STATUSES.has(status) || status === 'in_progress'
            || !Number.isSafeInteger(ms) || ms < this.throughMs || ms > MAX_MS) return;
        this.advance(ms);
        this.active.endMs = this.throughMs;
        this.active.status = status;
        this.active = null;
        this.hrSeries?.disconnect();
        this.rrSeries?.disconnect();
        this.lastCandidateMs = null;
    }

    recordHeartCandidate(ms, sample, maxEstimateGapMs) {
        if (sample?.heartPending === true) return;
        if (this.hrSeries) {
            this.hrSeries.record(ms, sample?.hrCandidateBpm, sample?.confidence, maxEstimateGapMs,
                sample?.hrCandidateMethodVersion ?? HR_CANDIDATE_METHOD);
            return;
        }
        if (!this.hrCandidates) return;
        if (!eligibleCandidate(sample?.hrCandidateBpm, sample?.confidence)) {
            this.lastCandidateMs = null;
            return;
        }
        if (this.hrCandidates.length >= MAX_HR_CANDIDATES) {
            this.hrCandidatesTruncated = true;
            return;
        }
        const { hrCandidateBpm, confidence } = sample;
        const connectsPrevious = this.lastCandidateMs !== null && ms - this.lastCandidateMs > 0
            && ms - this.lastCandidateMs <= Math.min(MAX_CANDIDATE_GAP_MS, maxEstimateGapMs);
        this.hrCandidates.push({ tMs: ms, bpm: Math.round(hrCandidateBpm * 100) / 100, confidence, connectsPrevious });
        this.lastCandidateMs = ms;
    }

    finishGap(channel, endMs) {
        const active = this.activeGaps[channel];
        if (active && endMs > active.startMs) {
            if (this.gapSpans.length < MAX_GAPS) this.gapSpans.push({ channel, ...active, endMs });
            else this.gapLogTruncated = true;
        }
        this.activeGaps[channel] = null;
    }

    markGaps(ms, reasons) {
        if (!this.compactSeries || !Number.isSafeInteger(ms) || ms < this.throughMs || ms >= MAX_MS
            || (this.gapThrough !== null && ms <= this.gapThrough)) return;
        for (const channel of Object.keys(this.activeGaps)) {
            const reason = GAP_REASONS.includes(reasons?.[channel]) ? reasons[channel] : null;
            if (this.gapThrough !== null && ms - this.gapThrough > MAX_GAP_MS) this.finishGap(channel, this.gapThrough);
            if (this.activeGaps[channel]?.reason === reason) continue;
            this.finishGap(channel, ms);
            if (reason) this.activeGaps[channel] = { startMs: ms, reason };
        }
        this.gapThrough = ms;
    }

    markPause(ms, paused) {
        if (!this.compactSeries || !Number.isSafeInteger(ms) || ms < this.throughMs || ms < (this.gapThrough ?? 0)
            || ms >= MAX_MS) return;
        for (const channel of Object.keys(this.activeGaps)) {
            this.finishGap(channel, paused ? Math.min(ms, this.gapThrough ?? ms) : ms);
            if (paused) this.activeGaps[channel] = { startMs: ms, reason: 'paused' };
        }
        this.gapThrough = ms;
    }

    record(ms, sample, heartWindowMs, respirationWindowMs, maxEstimateGapMs = MAX_GAP_MS, measurementAllowed = true) {
        if (!Number.isSafeInteger(ms) || ms < 0 || ms >= MAX_MS
            || ms < this.throughMs || (this.lastRecordedMs !== null && ms <= this.lastRecordedMs)) return;
        this.advance(ms);
        if (measurementAllowed !== true) {
            this.breakContinuity();
            return;
        }
        this.lastRecordedMs = ms;
        this.recordHeartCandidate(ms, sample, maxEstimateGapMs);
        const index = Math.floor(ms / MINUTE_MS);
        const minute = index < MAX_MINUTES ? (this.minutes[index] ||= channels()) : null;
        if (!minute) this.truncated = true;
        const block = this.active;
        const hr = sample?.published === true && sample.held !== true
            && Number.isFinite(sample.bpm) && sample.bpm >= 45 && sample.bpm <= 180 ? sample.bpm : null;
        // Legacy internal samples had no respiration flags; explicit rejection always wins.
        const source = sample?.respirationEstimatedAtMs;
        const invalidSource = Object.hasOwn(sample || {}, 'respirationEstimatedAtMs') && (!Number.isFinite(source) || source < 0);
        const pending = !invalidSource && (sample?.respirationPending === true
            || (Number.isFinite(source) && this.lastRespirationEstimateMs !== null && source <= this.lastRespirationEstimateMs));
        if (Number.isFinite(source) && !pending && !invalidSource) this.lastRespirationEstimateMs = source;
        const rr = !invalidSource && !pending && sample?.respPublished !== false && sample?.respHeld !== true
            && (!Object.hasOwn(sample || {}, 'respConf') || (Number.isFinite(sample.respConf) && sample.respConf >= .20))
            && Number.isFinite(sample?.respRate) && sample.respRate >= 6 && sample.respRate <= 24 ? sample.respRate : null;
        const blockHr = block && ms - block.startMs >= heartWindowMs ? hr : null;
        const blockRr = block && ms - block.startMs >= respirationWindowMs ? rr : null;
        if (minute) { add(minute.heartRate, hr, sample?.bpmMethodVersion); add(minute.respiration, rr, sample?.respMethodVersion); }
        if (block) { add(block.heartRate, blockHr, sample?.bpmMethodVersion); add(block.respiration, blockRr, sample?.respMethodVersion); }

        // Count time only between adjacent fresh estimates; never bridge capture/reload gaps.
        if (sample?.heartPending !== true) {
            const dt = this.previousTime === null ? 0 : ms - this.previousTime;
            if (dt > 0 && Number.isFinite(maxEstimateGapMs) && dt <= maxEstimateGapMs) {
                const boundary = index * MINUTE_MS;
                const earlier = Math.max(0, boundary - this.previousTime);
                if (hr !== null && this.previousHeartRate) {
                    if (earlier && this.previousMinute) this.previousMinute.heartRate.observedMs += earlier;
                    if (minute) minute.heartRate.observedMs += dt - earlier;
                }
                if (block && block === this.previousBlock) {
                    if (blockHr !== null && this.previousBlockHeartRate) block.heartRate.observedMs += dt;
                }
            }
            this.previousTime = ms;
            this.previousMinute = minute;
            this.previousBlock = block;
            this.previousHeartRate = hr !== null;
            this.previousBlockHeartRate = blockHr !== null;
        }
        // Intermediate HR updates carry no new RR vote, but can preserve physical continuity.
        if (pending) return;
        const last = this.lastRespirationObservation;
        const gap = last ? ms - last.ms : 0;
        const cadence = Number.isFinite(sample?.respirationCadenceMs) && sample.respirationCadenceMs > 0
            ? sample.respirationCadenceMs : 0;
        const maxRrGap = Math.max(maxEstimateGapMs, cadence + Math.min(250, cadence / 2));
        if (globalThis.WecogPhysiologySeries.isTorsoMethod(sample?.rrCandidateMethodVersion)
            && !invalidSource && Number.isFinite(source)) {
            this.rrSeries?.record(ms, sample.rrCandidateRate, sample.rrCandidateScore, maxRrGap, sample.rrCandidateMethodVersion);
        } else if (rr === null) this.rrSeries?.disconnect();
        else this.rrSeries?.record(ms, rr, sample?.respConf, maxRrGap, sample?.respMethodVersion);
        if (rr !== null && gap > 0 && gap < MINUTE_MS && Number.isFinite(maxRrGap) && gap <= maxRrGap) {
            const earlier = Math.max(0, index * MINUTE_MS - last.ms);
            if (earlier && last.minute) last.minute.respiration.observedMs += earlier;
            if (minute) minute.respiration.observedMs += gap - earlier;
            if (block && last.block === block && blockRr !== null) block.respiration.observedMs += gap;
        }
        this.lastRespirationObservation = rr === null ? null : { ms, minute, block: blockRr === null ? null : block };
    }

    snapshot(nowMs = this.throughMs) {
        if (!Number.isSafeInteger(nowMs) || nowMs < 0) nowMs = this.throughMs;
        const throughMs = Math.min(MAX_MS, Math.max(this.throughMs, nowMs, this.gapThrough ?? 0, (this.lastRecordedMs ?? -1) + 1));
        const length = Math.min(MAX_MINUTES, Math.ceil(throughMs / MINUTE_MS));
        const minutes = Array.from({ length }, (_, index) => {
            const startMs = index * MINUTE_MS;
            const endMs = Math.min(startMs + MINUTE_MS, throughMs);
            return { startMs, endMs, ...describeChannels(this.minutes[index] || channels(), endMs - startMs) };
        });
        const blocks = this.blocks.map(row => {
            const { blockId, attempt, startMs, status } = row;
            const endMs = row.endMs ?? throughMs;
            return { blockId, attempt, startMs, endMs, status, ...describeChannels(row, endMs - startMs) };
        });
        const gapSpans = this.gapSpans.concat(Object.entries(this.activeGaps).flatMap(([channel, active]) => {
            const endMs = active?.reason === 'paused' ? throughMs : this.gapThrough;
            return active && endMs > active.startMs ? [{ channel, ...active, endMs }] : [];
        }))
            .sort((a,b) => a.startMs - b.startMs || a.endMs - b.endMs);
        return { schemaVersion: PHYSIOLOGY_INTERVAL_VERSION, throughMs,
            ...(this.sampleScope ? { sampleScope: this.sampleScope } : {}),
            ...(this.compactSeries ? { physiologySeries: { schemaVersion: SERIES_VERSION,
                heartRate: this.hrSeries.snapshot(), respiration: this.rrSeries.snapshot() } } : {}),
            ...(this.hrCandidates ? { heartRateCandidates: { schemaVersion: HR_CANDIDATE_VERSION,
                methodVersion: HR_CANDIDATE_METHOD, truncated: this.hrCandidatesTruncated,
                samples: this.hrCandidates.slice() } } : {}),
            ...(gapSpans.length || this.gapLogTruncated ? { gapLog: { truncated: this.gapLogTruncated || gapSpans.length > MAX_GAPS,
                spans: gapSpans.slice(0, MAX_GAPS) } } : {}),
            truncated: this.truncated || nowMs > MAX_MINUTES * MINUTE_MS, minutes, blocks };
    }
}
