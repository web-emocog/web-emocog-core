import { BpmPublicationGate } from './bpm-publication-gate.mjs?v=20261204-capacity1';
import { physiologyCaptureReasons, CANDIDATE_POSE_LIMITS } from './physiology-capture-policy.mjs?v=20261214-return3';
import { TorsoRespirationCollector } from './torso-respiration.mjs?v=20261215-signal1';
import { HEART_RATE_METHODS, RESPIRATION_METHODS, resolvePhysiologyMethods } from '../../../shared/physiology-methods.mjs?v=20261215-signal1';

const SAMPLE_CAP = 7200;
// Research POS only. Never feed an excluded frame or credit a measurement gap.
// The engine's observed-window and spectral gates still apply on return.
const HEART_TURN_MS = 100;
export const CANDIDATE_SAMPLING = Object.freeze({
    denseCheekAreaLimit: 4096,
    roiSamplingOverrides: Object.freeze({ forehead: Object.freeze({ sampleStep: 1, denseAreaLimit: 4096 }) })
});

// A ranking heuristic for research candidates, not a probability or a publication gate.
// Never change the estimate or promote a weak score. Keep the >20% series intact.
export class CandidateConfidence {
    reset() {
        this.last = this.reference = this.pending = null;
    }

    score(output, time) {
        const { bpmRaw: bpm, confidence, roiDiagnostics, features } = output;
        if (!Number.isFinite(bpm) || bpm <= 0 || !Number.isFinite(time)
            || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) return null;
        if (confidence <= .2) return confidence;
        if (this.last == null || time <= this.last || time - this.last > 900) this.reset();
        this.last = time;
        const ref = this.reference ?? bpm;
        const jump = Math.abs(bpm-ref) >= Math.max(12, .18*ref);
        if (jump) {
            const ratio = Math.max(bpm,ref)/Math.min(bpm,ref);
            if (!this.pending || Math.abs(bpm-this.pending.bpm) > Math.max(6, .08*bpm)) {
                this.pending = { bpm, time, duration: Math.abs(ratio-2) < .15 ? 6000 : 3000 };
            }
            if (time-this.pending.time < this.pending.duration) return Math.min(confidence, .45);
        }
        this.pending = null;
        this.reference = bpm;
        if (features?.subharmonicBlock || features?.respCouplingBlock) return Math.min(confidence, .45);
        if (roiDiagnostics) {
            const votes = ['forehead', 'cheekL', 'cheekR'].map(key => roiDiagnostics[key])
                .filter(roi => roi?.active && Number.isFinite(roi.bpmHint) && roi.bpmHint > 0);
            const support = votes.filter(roi => Math.abs(roi.bpmHint-bpm) <= Math.max(5, .06*bpm));
            if (votes.length >= 2 && !support.length) return Math.min(confidence, .45);
            if (support.length < 2) return Math.min(confidence, .75);
        }
        return confidence;
    }
}
const stats = () => ({ n: 0, sum: 0, min: null, max: null });
function addStat(acc, value) {
    if (!Number.isFinite(value)) return;
    acc.n++; acc.sum += value;
    acc.min = acc.min === null ? value : Math.min(acc.min, value);
    acc.max = acc.max === null ? value : Math.max(acc.max, value);
}
function observeTechnical(channel, value, timestampMs, cadence) {
    if (!Number.isFinite(value)) { channel.lastFreshMs = null; return; }
    const gap = channel.lastFreshMs === null ? 0 : timestampMs - channel.lastFreshMs;
    if (gap > 0 && gap <= cadence + Math.min(250, cadence / 2)) channel.observedMs += gap;
    channel.lastFreshMs = timestampMs;
    addStat(channel, value);
}
export function publishedRespiration(features = {}) {
    // Use the engine's existing 0.20 publication threshold, never its raw peak.
    return features.respPublished !== false && features.respHeld !== true
        && Number.isFinite(features.respConf) && features.respConf >= 0.20
        && Number.isFinite(features.respRate) && features.respRate >= 6 && features.respRate <= 24
        ? features.respRate : null;
}

// Выход метода motion подменяет поля дыхания движка; дыхание по яркости кожи
// при этом не публикуется, чтобы в сессии был ровно один метод.
export function motionFeatures(features, motion) {
    return {
        ...features,
        respRate: motion?.published ? motion.rate : null,
        respRateRaw: motion?.rate ?? null,
        respConf: Number.isFinite(motion?.conf) ? motion.conf : 0,
        respPublished: motion?.published === true,
        respHeld: false,
        respReason: motion?.reason ?? null,
        respMotionAgreeing: motion?.agreeing ?? 0,
        respMotionThirdSource: motion?.thirdSource ?? null,
        respMethodVersion: RESPIRATION_METHODS.motion.methodVersion
    };
}

const MODULE_URL = new URL(
    '../../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/index.js?v=20261214-return3',
    import.meta.url
);

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function updateDiagnostics(patch) {
    if (typeof window === 'undefined') return;
    window.__WECOG_BPM_DIAG__ = {
        ...(window.__WECOG_BPM_DIAG__ || {}),
        ...patch,
        updatedAt: Date.now()
    };
}

function copyLandmarks(landmarks, target) {
    target.length = landmarks.length;
    for (let index = 0; index < landmarks.length; index += 1) {
        const source = landmarks[index];
        const point = target[index] || {};
        point.x = Number(source?.x) || 0;
        point.y = Number(source?.y) || 0;
        point.z = Number(source?.z) || 0;
        point.visibility = Number.isFinite(source?.visibility)
            ? Number(source.visibility)
            : undefined;
        point.presence = Number.isFinite(source?.presence)
            ? Number(source.presence)
            : undefined;
        target[index] = point;
    }
    return target;
}

export class ContinuousBpmCollector {
    constructor(options = {}) {
        this.getFps = options.getFps || (() => 30);
        // Методы из настроек протокола (options.definition) или явных опций; неизвестное значение = прежний метод.
        const fromProtocol = resolvePhysiologyMethods(options.definition || null);
        const heartRate = options.heartRateMethod ?? fromProtocol.heartRate;
        const respiration = options.respirationMethod ?? fromProtocol.respiration;
        this.heartRateMethod = Object.hasOwn(HEART_RATE_METHODS, heartRate) ? heartRate : 'pos';
        this.respirationMethod = Object.hasOwn(RESPIRATION_METHODS, respiration) ? respiration : 'luma';
        this.hrCandidatesOnly = this.heartRateMethod === 'pos_candidates';
        this.candidateConfidence = new CandidateConfidence();
        this.candidateMethodVersion = this.hrCandidatesOnly ? HEART_RATE_METHODS.pos_candidates.methodVersion : 'rppg_raw_engine_score.v1';
        // SAFE publishes POS regardless of the requested diagnostic algorithm.
        this.publishedHeartRateMethod = 'pos';
        this.bpmMethodVersion = HEART_RATE_METHODS.pos.methodVersion;
        this.motionRespiration = null;
        this.torsoRespiration = this.respirationMethod === 'torso' ? new TorsoRespirationCollector() : null;
        this.onError = options.onError || (() => {});
        this.onRecovered = options.onRecovered || (() => {});
        this.onRespirationError = options.onRespirationError || (() => {});
        this.onRespirationRecovered = options.onRespirationRecovered || (() => {});
        this.engine = null;
        this.reporter = null;
        this.canvas = null;
        this.context = null;
        this.samples = [];
        this.startedAt = null;
        this.ready = false;
        this.finalized = false;
        this.lastSample = null;
        this.landmarkBuffer = [];
        this.consecutiveErrors = 0;
        this.respirationErrors = 0;
        this.lastChannelFailureSample = { heart: -Infinity, respiration: -Infinity };
        this.presentationStartMs = null;
        this.publicationGate = new BpmPublicationGate();
        this.rejectedSampleCount = 0;
        this.sampleCount = 0;
        this.lastFrameTimestamp = null;
        this.bpmStats = stats(); this.respStats = stats();
        this.respMethodVersion = null;
        this.validTimeContext = null;
        this.validTrialStartMs = null;
        this.gazeLossOnly = false;
        this.gazeLossStats = null;
        this.lastGazeLossCapture = null;
        this.freshWindowRequired = false;
        this.freshWindowStartMs = null;
        this.captureQualityAllowed = null;
        this.roiTotals = {};
        this.turnStartedAt = null;
        this.poseSkipped = 0;
        this.shortReturns = 0;
        this.turnResets = 0;
        updateDiagnostics({
            requestedHeartRateMethod: this.heartRateMethod,
            publishedHeartRateMethod: this.publishedHeartRateMethod,
            moduleLoaded: false,
            reporterAvailable: false,
            lastImportUrl: MODULE_URL.href,
            importAttempts: 0,
            lastError: null
        });
    }

    async start() {
        if (this.finalized) return false;
        if (this.ready) return true;
        let lastError = null;
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            const retryUrl = new URL(MODULE_URL);
            if (attempt > 1) retryUrl.searchParams.set('bpm_retry', String(attempt));
            const importUrl = retryUrl.href;
            updateDiagnostics({
                lastImportUrl: importUrl,
                importAttempts: Number(globalThis.__WECOG_BPM_DIAG__?.importAttempts || 0) + 1,
                lastError: lastError?.message || null
            });
            try {
                const module = await import(importUrl);
                if (this.finalized) return false;
                this.engine = new module.RppgEngine({
                    algorithm: HEART_RATE_METHODS[this.heartRateMethod].algorithm, mode: 'safe',
                    ...(this.hrCandidatesOnly ? CANDIDATE_SAMPLING : {})
                });
                if (this.respirationMethod === 'motion') {
                    try {
                        this.motionRespiration = new module.MotionRespirationEstimator();
                    } catch (error) {
                        // Keep HR available; the requested RR method must not silently fall back.
                        this.motionRespiration = null;
                        this.respirationErrors = 3;
                        this.onRespirationError(error);
                    }
                }
                this.reporter = module.SessionReporter ? new module.SessionReporter({ maxSamples: SAMPLE_CAP }) : null;
                this.canvas = document.createElement('canvas');
                this.context = this.canvas.getContext('2d', { willReadFrequently: true });
                this.startedAt = Date.now();
                this.ready = true;
                updateDiagnostics({
                    moduleLoaded: true,
                    reporterAvailable: !!this.reporter,
                    consecutiveErrors: 0,
                    lastError: null
                });
                return true;
            } catch (error) {
                lastError = error;
                updateDiagnostics({
                    moduleLoaded: false,
                    lastError: error?.message || String(error)
                });
                if (attempt < 3 && !this.finalized) await delay(attempt * 200);
            }
        }
        if (!this.finalized) this.onError(lastError);
        return false;
    }

    setValidTimeContext(context, trialStartMs = null, gazeLossOnly = false) {
        if (this.finalized) return;
        const independent = context?.allowed === false && gazeLossOnly === true
            && Number.isFinite(trialStartMs) && trialStartMs >= 0;
        const next = independent ? { allowed: true, segmentStartMs: trialStartMs } : context == null ? null : {
            allowed: context.allowed === true && Number.isFinite(context.segmentStartMs) && context.segmentStartMs >= 0,
            segmentStartMs: Number.isFinite(context.segmentStartMs) ? context.segmentStartMs : null
        };
        const previous = this.validTimeContext;
        const sameTrial = this.validTrialStartMs === trialStartMs;
        const keepOpticalHistory = independent && !this.gazeLossOnly && sameTrial && previous?.allowed === true;
        const changed = this.gazeLossOnly !== independent || !sameTrial || (previous === null) !== (next === null)
            || (previous && next && (previous.allowed !== next.allowed
                || (next.allowed && previous.segmentStartMs !== next.segmentStartMs)));
        this.validTimeContext = next;
        this.validTrialStartMs = trialStartMs;
        this.gazeLossOnly = independent;
        if (changed) {
            this._breakTechnicalContinuity();
            this.lastSample = null;
            if (keepOpticalHistory) updateDiagnostics({ bpmEstimate: null, signalQuality: null, confidence: null });
            else this._resetMeasurementSegment();
        }
    }

    setPresentationBoundary(startMs = null) {
        if (this.finalized || this.presentationStartMs === startMs) return;
        this.presentationStartMs = startMs;
        this._resetMeasurementSegment();
    }

    _runChannel(channel, operation) {
        const hr = channel === 'heart';
        const field = hr ? 'consecutiveErrors' : 'respirationErrors';
        try {
            const value = operation();
            if (value != null && this[field] > 0) {
                this[field] = 0;
                (hr ? this.onRecovered : this.onRespirationRecovered)();
            }
            return { value, failed: false };
        } catch (error) {
            if (hr) this.publicationGate.reset();
            else (this.torsoRespiration || this.motionRespiration)?.reset?.();
            if (++this[field] === 3) (hr ? this.onError : this.onRespirationError)(error);
            return { value: null, failed: true };
        }
    }

    _shouldRecordChannelFailure(channel, timestamp, cadence) {
        if (timestamp - this.lastChannelFailureSample[channel] < cadence) return false;
        this.lastChannelFailureSample[channel] = timestamp;
        return true;
    }

    gazeLossSnapshot() {
        const data = this.gazeLossStats;
        if (!data) return null;
        return { scope: 'current_segment', segmentStartMs: data.segmentStartMs,
            frames: data.frames, captureMs: Math.round(data.captureMs),
            heartCount: data.heart.n, heartObservedMs: Math.round(data.heart.observedMs),
            meanBpm: data.heart.n ? data.heart.sum / data.heart.n : null,
            respirationCount: data.breath.n, respirationObservedMs: Math.round(data.breath.observedMs),
            meanBreathsPerMin: data.breath.n ? data.breath.sum / data.breath.n : null,
            respirationMethod: this.respirationMethod };
    }

    _breakTechnicalContinuity() {
        this.lastGazeLossCapture = null;
        if (this.gazeLossStats) {
            this.gazeLossStats.heart.lastFreshMs = null;
            this.gazeLossStats.breath.lastFreshMs = null;
        }
    }

    // Bounded counters, not image/landmark histories. Count rejected regions too.
    _observeRegions() {
        for (const key of this.engine.roiKeys || []) {
            const region = this.engine.state[key];
            const totals = this.roiTotals[key] ??= { frames: 0, accepted: 0, skin: 0, tooFew: 0, lowRatio: 0, unavailable: 0 };
            totals.frames++;
            if (!region.lastCenter || !Number.isFinite(region.skinPixels)) { totals.unavailable++; continue; }
            totals.skin += region.skinPixels;
            const cfg = this.engine.cfg;
            const settings = cfg.roiSamplingOverrides?.[key];
            if (region.active) totals.accepted++;
            else if (region.skinPixels < (settings?.minSkinPixels ?? cfg.minSkinPixels)) totals.tooFew++;
            else totals.lowRatio++;
        }
    }

    regionSummary() {
        return { version: 'optical_support.v2', scope: 'pipeline_run', poseRejected: this.poseSkipped,
            ...(this.torsoRespiration && this.hrCandidatesOnly ? {
                poseHistory: { limitMs: HEART_TURN_MS, shortReturns: this.shortReturns, resets: this.turnResets }
            } : {}),
            torsoSampling: this.torsoRespiration?.samplingSummary?.() ?? null,
            regions: Object.fromEntries(Object.entries(this.roiTotals).map(([name, count]) => [name,
                { ...count, meanSkinPixels: count.frames > count.unavailable
                    ? Math.round(count.skin / (count.frames - count.unavailable)) : null }])) };
    }

    _resetMeasurementSegment() {
        this._breakTechnicalContinuity();
        this.heartOnlyStartMs = null;
        this.turnStartedAt = null;
        this.freshWindowRequired = true;
        this.freshWindowStartMs = null;
        this.lastFrameTimestamp = null;
        this.lastSample = null;
        this.publicationGate.reset();
        this.motionRespiration?.reset();
        this.torsoRespiration?.reset();
        this.hrCoverageReason = 'warming_up';
        this.strictRespirationStartMs = null;
        this._resetHeartEngine();
    }

    _resetHeartEngine() {
        this.candidateConfidence.reset();
        // Clear only reporter hold state, not the accepted history or its statistics.
        if (this.reporter) this.reporter._lastPublished = null;
        try {
            if (this.engine) {
                const Engine = this.engine.constructor;
                if (Engine === Object) throw new Error('physiology_engine_reset_unavailable');
                this.engine = new Engine(this.engine.cfg);
            }
        } catch (error) {
            this.engine = null;
            this.ready = false;
            this.onError(error);
        }
        updateDiagnostics({ bpmEstimate: null, signalQuality: null, confidence: null });
    }

    setCaptureQuality(frame) {
        const reasons = physiologyCaptureReasons(frame);
        const strict = reasons.length === 0;
        if (!strict) {
            this.strictRespirationStartMs = null;
            if (this.strictCaptureAllowed !== false && this.hrCandidatesOnly) this.motionRespiration?.reset();
        }
        this.strictCaptureAllowed = strict;
        const optical = this.hrCandidatesOnly ? physiologyCaptureReasons(frame, CANDIDATE_POSE_LIMITS) : reasons;
        // A measured turn is not loss of the chest. The torso collector still
        // rejects missing/displaced regions. Never feed an out-of-limit face to POS.
        this.skipHeart = !!this.torsoRespiration && this.hrCandidatesOnly
            && optical.length === 1 && optical[0] === 'pose_tilted';
        if (this.skipHeart) this.poseSkipped++;
        if (this.skipHeart || (this.turnStartedAt != null && !optical.length)) {
            const t = frame?.timestamp;
            this.turnStartedAt ??= t;
            // Also check the first good capture: the camera may have stalled
            // after a single rejected frame. Do not restart on every bad frame.
            const expired = !Number.isFinite(t) || t < this.turnStartedAt
                || t - this.turnStartedAt >= HEART_TURN_MS;
            if (expired && this.heartOnlyStartMs !== -1) {
                this._resetHeartEngine();
                this.heartOnlyStartMs = -1;
                this.hrCoverageReason = 'warming_up';
                this.turnResets++;
            }
            if (!this.skipHeart && this.heartOnlyStartMs !== -1) this.shortReturns++;
        }
        if (!this.skipHeart) this.turnStartedAt = null;
        const allowed = this._applyCaptureAdmission(this.skipHeart || optical.length === 0);
        this.captureCoverageReason = allowed ? null : reasons.includes('analysis_error') ? 'analysis_unavailable'
            : reasons.includes('face_missing') ? 'face_missing' : 'face_position';
        return allowed;
    }

    coverageReasons(hasLandmarks) {
        const source = this.captureCoverageReason ?? (!hasLandmarks || !this.ready ? 'analysis_unavailable' : null);
        return {
            heartRate: source ?? (this.skipHeart ? 'face_position' : null) ?? (this.hrCoverageReason === undefined ? 'warming_up' : this.hrCoverageReason),
            respiration: source ?? (this.respirationCoverageFailed ? 'analysis_unavailable' : this.torsoRespiration?.coverageReason)
        };
    }

    _applyCaptureAdmission(allowed) {
        // Reset once on loss, not on every rejected frame or again on recovery.
        // The first valid frame immediately starts a new complete source window.
        if (!allowed && this.captureQualityAllowed !== false) this._resetMeasurementSegment();
        this.captureQualityAllowed = allowed;
        if (!allowed) updateDiagnostics({ bpmEstimate: null, confidence: null, signalQuality: null,
            bpmRejectedReason: 'capture_conditions_reacquiring' });
        return allowed;
    }

    process(video, landmarks, timestampMs = performance.now(), sharedPixels = null, captureWallTime = null) {
        if (this.captureQualityAllowed === false) return null;
        if (this.presentationStartMs !== null && timestampMs < this.presentationStartMs) return null;
        if (this.validTimeContext && (!this.validTimeContext.allowed || timestampMs < this.validTimeContext.segmentStartMs)) return null;
        if (this.finalized || !this.ready || !this.engine || !this.context || !Array.isArray(landmarks)) return null;
        if (!Number.isFinite(timestampMs) || (this.lastFrameTimestamp !== null && timestampMs <= this.lastFrameTimestamp)) return null;
        const wallTime = Number.isFinite(captureWallTime) ? captureWallTime : Date.now();
        const width = sharedPixels?.width || video?.videoWidth || 0;
        const height = sharedPixels?.height || video?.videoHeight || 0;
        if (!width || !height || landmarks.length < 468) return null;
        // Confirmation must describe consecutive capture, not two bursts around a stall.
        if (this.lastFrameTimestamp !== null && timestampMs - this.lastFrameTimestamp > 250) {
            this._breakTechnicalContinuity();
            if (this.freshWindowRequired) this._resetMeasurementSegment();
            else this.publicationGate.reset();
        }
        if (!this.engine) return null;
        this.lastFrameTimestamp = timestampMs;
        if (!this.skipHeart && this.heartOnlyStartMs === -1) this.heartOnlyStartMs = timestampMs;
        if (this.freshWindowRequired && this.freshWindowStartMs === null) this.freshWindowStartMs = timestampMs;
        if (this.strictCaptureAllowed !== false && this.strictRespirationStartMs == null) this.strictRespirationStartMs = timestampMs;

        try {
            let imageData = sharedPixels;
            if (!imageData || imageData.width !== width || imageData.height !== height) {
                if (this.canvas.width !== width || this.canvas.height !== height) {
                    this.canvas.width = width;
                    this.canvas.height = height;
                }
                this.context.drawImage(video, 0, 0, width, height);
                imageData = this.context.getImageData(0, 0, width, height);
            }
            // MediaPipe may expose immutable landmark objects (notably in WebKit).
            // rPPG receives an owned plain-data snapshot so downstream processing
            // cannot trip over readonly host objects.
            const ownedLandmarks = copyLandmarks(landmarks, this.landmarkBuffer);
            // Движение головы копится на каждом кадре с лицом, независимо от выхода rPPG.
            const respirationCall = this.torsoRespiration ? this._runChannel('respiration',
                () => this.torsoRespiration.update(timestampMs, ownedLandmarks, imageData))
                : this.motionRespiration && (!this.hrCandidatesOnly || this.strictCaptureAllowed !== false) ? this._runChannel('respiration', () => {
                this.motionRespiration.pushFace(timestampMs, ownedLandmarks, imageData, width, height);
                return this.motionRespiration.estimate(timestampMs);
            }) : null;
            const heartCall = this.skipHeart ? { value: null, failed: false } : this._runChannel('heart', () => this.engine.update({
                timestampMs,
                frameW: width,
                frameH: height,
                imageData,
                landmarks: ownedLandmarks,
                fps: this.getFps()
            }));
            if (!heartCall.failed && !this.skipHeart && this.hrCandidatesOnly) this._observeRegions();
            const output = heartCall.value;
            if (heartCall.failed) this.hrCoverageReason = 'analysis_unavailable';
            this.respirationCoverageFailed = respirationCall?.failed === true;
            if (this.gazeLossOnly) {
                const data = this.gazeLossStats ??= { segmentStartMs: Math.round(wallTime), frames: 0, captureMs: 0,
                    heart: { ...stats(), observedMs: 0, lastFreshMs: null },
                    breath: { ...stats(), observedMs: 0, lastFreshMs: null } };
                data.frames++;
                if (this.lastGazeLossCapture !== null) data.captureMs += timestampMs - this.lastGazeLossCapture;
                this.lastGazeLossCapture = timestampMs;
            }
            const motion = this.torsoRespiration ? null : respirationCall?.value;
            const torso = this.torsoRespiration ? respirationCall?.value : null;
            const respirationEstimator = this.torsoRespiration || this.motionRespiration;
            const heartPending = !output && (!heartCall.failed ||
                !this._shouldRecordChannelFailure('heart', timestampMs, this.engine.cfg?.updateEveryMs ?? 500));
            const respirationFailureDue = respirationCall?.failed === true &&
                this._shouldRecordChannelFailure('respiration', timestampMs, respirationEstimator?.cfg?.updateEveryMs ?? 1000);
            const respirationPending = this.torsoRespiration ? !torso && !respirationFailureDue
                : Number.isFinite(motion?.estimatedAtMs) && motion.estimatedAtMs !== timestampMs;
            if (heartPending && !respirationFailureDue && ((!motion && !torso) || respirationPending)) return null;
            let features = this.motionRespiration || this.respirationMethod === 'motion'
                ? motionFeatures(output?.features || {}, respirationPending ? null : motion)
                : (output?.features || {});
            if (this.torsoRespiration) features = { ...features, respRate: null, respRateRaw: torso?.rate ?? null,
                respConf: null, respPublished: false, respHeld: false, respMethodVersion: RESPIRATION_METHODS.torso.methodVersion };
            const strictRespirationReady = !this.hrCandidatesOnly || this.respirationMethod !== 'luma'
                || (this.strictRespirationStartMs != null
                    && timestampMs - this.strictRespirationStartMs >= 1000 * (this.engine.cfg?.respiration?.windowSec ?? 20));
            if (!strictRespirationReady) features = { ...features, respRate: null, respConf: null, respPublished: false, respHeld: false };
            this.respMethodVersion = features.respMethodVersion || this.respMethodVersion;
            const freshMs = this.freshWindowRequired ? timestampMs - this.freshWindowStartMs : Infinity;
            const heartMinimum = Math.max(5000, (this.engine.cfg?.minWindowSec ?? this.engine.cfg?.windowSec ?? 5) * 1000);
            const heartReady = !this.skipHeart && freshMs >= heartMinimum
                && (this.heartOnlyStartMs == null || timestampMs - this.heartOnlyStartMs >= heartMinimum);
            const respirationReady = !this.freshWindowRequired
                || freshMs >= Math.max(10000, (this.engine.cfg?.respiration?.minWindowSec ?? this.engine.cfg?.respiration?.windowSec ?? 10) * 1000,
                    (this.motionRespiration?.cfg?.minWindowSec ?? this.motionRespiration?.cfg?.windowSec ?? 10) * 1000);
            const score = this.hrCandidatesOnly && heartReady && output && !this.gazeLossOnly
                ? this.candidateConfidence.score(output, timestampMs) : output?.confidence;
            if (output && this.hrCandidatesOnly) this.hrCoverageReason = !heartReady ? 'warming_up'
                : !Number.isFinite(output.bpmRaw) || !Number.isFinite(score) ? 'no_estimate'
                    : score <= .2 ? 'confidence_below_threshold' : null;
            if (!heartReady && !respirationReady) return null;
            if (!respirationReady) features = { ...features, respRate: null, respConf: 0, respPublished: false, respHeld: false };
            const publication = heartReady && output && !this.hrCandidatesOnly ? this.publicationGate.evaluate(output, timestampMs)
                : { accepted: false, bpm: null, reason: !heartReady ? 'valid_time_warmup'
                    : !heartPending && heartCall.failed ? 'heart_module_error' : this.hrCandidatesOnly
                        ? 'candidate_only' : 'heart_update_pending' };
            const measuredBpm = publication.accepted && publication.held !== true;
            const respiration = publishedRespiration(features);
            if (this.gazeLossOnly) {
                const cadence = this.engine.cfg?.updateEveryMs ?? 500;
                if (!heartPending) observeTechnical(this.gazeLossStats.heart, measuredBpm ? publication.bpm : null, timestampMs, cadence);
                if (!respirationPending) observeTechnical(this.gazeLossStats.breath, respiration, timestampMs,
                    Math.max(cadence, this.motionRespiration?.cfg?.updateEveryMs ?? cadence));
                // This stream must not enter accepted histories, reporter holds or lastSample.
                return null;
            }
            if (!heartPending && !publication.accepted) this.rejectedSampleCount += 1;
            if (this.reporter) {
                this.reporter.push({
                    ...output,
                    published: measuredBpm,
                    bpmPublished: measuredBpm ? publication.bpm : null,
                    bpmHold: publication.bpm,
                    ...(!heartReady ? { bpmSmoothed: null } : {}),
                    features: { ...features, respRate: respiration },
                    evaluation: { heartPending, respirationPending, respirationFailed: respirationCall?.failed === true,
                        motionEstimatedAtMs: motion?.estimatedAtMs ?? null },
                    publishReason: publication.reason
                }, timestampMs);
            }
            const sample = {
                t: wallTime,
                monotonicMs: performance.timeOrigin + timestampMs,
                bpm: publication.bpm,
                published: measuredBpm,
                held: publication.held === true,
                publicationReason: publication.reason,
                classification: publication.classification || null,
                confidence: Number.isFinite(score) ? score : null,
                respRate: respiration,
                bpmMethodVersion: this.bpmMethodVersion,
                respMethodVersion: this.respMethodVersion,
                respConf: Number.isFinite(features.respConf) ? features.respConf : null
            };
            this.lastSample = sample;
            this.sampleCount++;
            if (measuredBpm) addStat(this.bpmStats, sample.bpm);
            addStat(this.respStats, respiration);
            if (sample.bpm != null || sample.respRate != null) {
                this.samples.push(sample);
                if (this.samples.length > SAMPLE_CAP) this.samples.splice(0, this.samples.length - SAMPLE_CAP);
            }
            const roiDiagnostics = output?.roiDiagnostics || {};
            updateDiagnostics({
                moduleLoaded: true,
                roiDetected: Object.values(roiDiagnostics).some(roi => roi?.active),
                signalQuality: sample.confidence,
                confidence: sample.confidence,
                bpmEstimate: sample.bpm,
                bpmRejectedReason: publication.accepted ? null : publication.reason,
                bufferLength: this.samples.length,
                sampleCount: this.samples.length,
                consecutiveErrors: this.consecutiveErrors,
                respirationErrors: this.respirationErrors,
                lastError: heartCall.failed ? 'heart_module_error' : null
            });
            // These source-clock markers are internal, not part of retained/wire samples.
            let observation = heartReady && Number.isFinite(output?.bpmRaw)
                ? { ...sample, hrCandidateBpm: output.bpmRaw, hrCandidateMethodVersion: this.candidateMethodVersion } : sample;
            if (this.torsoRespiration) observation = { ...observation, heartPending, respirationPending,
                respirationCadenceMs: this.torsoRespiration.cfg.updateEveryMs,
                ...(respirationReady && torso ? { respirationEstimatedAtMs: torso.estimatedAtMs,
                    rrCandidateRate: torso.rate, rrCandidateScore: torso.score, rrCandidateMethodVersion: RESPIRATION_METHODS.torso.methodVersion } : {}) };
            return Number.isFinite(motion?.estimatedAtMs) ? { ...observation, heartPending, respirationPending,
                respirationEstimatedAtMs: motion.estimatedAtMs,
                respirationCadenceMs: Math.max(this.engine.cfg?.updateEveryMs ?? 500,
                    this.motionRespiration.cfg?.updateEveryMs ?? 1000) }
                : heartPending ? { ...observation, heartPending } : observation;
        } catch (error) {
            if (this.freshWindowRequired) this._resetMeasurementSegment();
            else this.publicationGate.reset();
            this.consecutiveErrors += 1;
            updateDiagnostics({
                lastError: error?.message || String(error),
                consecutiveErrors: this.consecutiveErrors
            });
            if (this.consecutiveErrors >= 3) this.onError(error);
            return null;
        }
    }

    // Плечи из модели позы (если модуль корпуса включён); используются только методом motion.
    recordShoulders(timestampMs, left, right) {
        if (this.finalized || !this.motionRespiration) return false;
        if (this.validTimeContext && (!this.validTimeContext.allowed || !Number.isFinite(timestampMs)
            || timestampMs < this.validTimeContext.segmentStartMs)) return false;
        if (this.freshWindowRequired && (this.freshWindowStartMs === null || timestampMs < this.freshWindowStartMs)) return false;
        return this.motionRespiration.pushShoulders(timestampMs, left, right);
    }

    snapshot() {
        return {
            ready: this.ready,
            methodVersion: this.bpmMethodVersion,
            respMethodVersion: this.respMethodVersion,
            sampleCount: this.sampleCount,
            retainedSampleCount: this.samples.length,
            validSampleCount: this.bpmStats.n,
            bpmMin: this.bpmStats.min,
            bpmMax: this.bpmStats.max,
            bpmMean: this.bpmStats.n ? this.bpmStats.sum / this.bpmStats.n : null,
            respRateMean: this.respStats.n ? this.respStats.sum / this.respStats.n : null,
            validRespSampleCount: this.respStats.n,
            respRateMin: this.respStats.min,
            respRateMax: this.respStats.max,
            lastSample: this.lastSample ? { ...this.lastSample } : null,
            rejectedSampleCount: this.rejectedSampleCount
        };
    }

    finalize(reason = 'session_finish') {
        if (this.finalized) return null;
        this.finalized = true;
        const summary = this.snapshot();
        return {
            mode: 'continuous_session',
            methodVersion: this.bpmMethodVersion,
            reason,
            startedAt: this.startedAt,
            completedAt: Date.now(),
            durationMs: this.startedAt ? Date.now() - this.startedAt : 0,
            sampleCount: summary.sampleCount,
            validSampleCount: summary.validSampleCount,
            retainedSampleCount: summary.retainedSampleCount,
            rejectedSampleCount: summary.rejectedSampleCount,
            bpmMean: Number.isFinite(summary.bpmMean) ? summary.bpmMean : null,
            respRateMean: Number.isFinite(summary.respRateMean) ? summary.respRateMean : null,
            validRespSampleCount: summary.validRespSampleCount,
            respMethodVersion: summary.respMethodVersion,
            respRateMin: summary.respRateMin,
            respRateMax: summary.respRateMax,
            bpmMin: this.bpmStats.min,
            bpmMax: this.bpmStats.max,
            rppgSession: this.reporter ? this.reporter.finalize() : null,
            samples: [...this.samples]
        };
    }
}
