import { state, recordSessionEvent } from '../web-page/state.js?v=20261025-1';
import {
    ERROR_KINDS,
    EVENT_CATEGORIES,
    SESSION_STATES
} from './contracts.mjs';
import { SessionStateMachine } from './session-state-machine.mjs';
import { SessionCheckpointStore, CheckpointConflictError, matchesCheckpointInvitation } from './checkpoint-store.mjs?v=20261110-integration1';
import { LongSessionContinuity } from './long-session-continuity.mjs';
import { SessionRuntimeUI } from './runtime-ui.js?v=20261210-delivery-boundary1';
import { SessionFramePipeline } from './frame-pipeline.js?v=20261210-delivery-boundary1&atlas=1';
import { prepareNeutralCalibration } from './neutral-calibration-ui.js';
import { atlasPilotMode } from '../../../shared/atlas-pilot-config.mjs';
import { ensureMeasurementStart } from './measurement-clock.mjs';
import { resolveSessionFeatureFlags } from './feature-flags.mjs?v=20261110-integration1';
import { SessionAudioCollector } from '../audio/session-audio.js?v=20261201-recovery1';
import { MultimodalSessionCollector } from '../multimodal/session-collector.js';
import { createMonotonicClock } from '../../../../packages/shared/multimodal/timebase.mjs';
import { SessionDelivery } from './delivery.mjs?v=20261204-capacity1';
import { captureGazeHistory, validateGazeHistory } from './gaze-history.mjs?v=20261204-capacity1';
import { combineSignalSummaries } from './signal-history.mjs?v=20261122-validtime1';
import { PhysiologyIntervals } from './physiology-intervals.mjs?v=20261204-capacity1';
import { CheckpointBuilder } from './checkpoint-builder.mjs?v=20261210-delivery-boundary1';
import { showPersistenceNotice } from './persistence-ui.mjs?v=20261204-capacity1';
import { recordedConsentReceipt, sendSessionFeature } from './ingest-transport.mjs?v=20261204-capacity1';
import '../../../shared/protocol-quality.js?v=20261122-validtime1';

const CHECKPOINT_INTERVAL_MS = 5000;

function replaceObject(target, source) {
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, source);
}

function randomId(prefix) {
    if (globalThis.crypto?.randomUUID) return `${prefix}-${globalThis.crypto.randomUUID()}`;
    if (globalThis.crypto?.getRandomValues) {
        const bytes = new Uint8Array(16);
        globalThis.crypto.getRandomValues(bytes);
        const value = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
        return `${prefix}-${value}`;
    }
    throw new Error('Secure random ID generation is unavailable');
}

class ParticipantSessionRuntime {
    constructor() {
        this.checkpoints = new SessionCheckpointStore();
        this.checkpointTimer = null;
        this.checkpointPromise = null;
        this.checkpointRequested = false;
        this.checkpointBuilder = new CheckpointBuilder();
        this.delivery = new SessionDelivery({
            sessionData: state.sessionData,
            build: async () => {
                state.runtime.captureValidTimeTrial?.();
                captureGazeHistory(state.sessionData, state.runtime);
                this.capturePhysiologyIntervals();
                const current = state.runtime.qcMetrics?.getSummary?.();
                const bpm = this.getBpmSnapshot();
                return this.checkpointBuilder.build({ ...state.sessionData,
                    ...(bpm.ready ? { bpm, continuousSignalState: bpm,
                        bpmRuns: this.framePipeline?.bpm?.finalized ? (state.sessionData.bpmRuns || [])
                            : [...(state.sessionData.bpmRuns || []), { samples: this.framePipeline?.bpm?.samples || [] }] } : {})
                }, current, { activeMeasurement: this.machine.currentBlock?.stage === 'trial' });
            },
            send: packet => sendSessionFeature(packet, { retries: 2, backoffMs: 500,
                onBodySized: bytes => this.delivery.noteBodySize(bytes),
                consentReceipt: recordedConsentReceipt(state.sessionData, packet.ids.session) }),
            changed: async backup => {
                state.sessionData.serverBackup = backup;
                if (this.machine.currentBlock?.stage !== 'trial') {
                    const visible = globalThis.WecogProtocolQuality.showBackupNotifications(state.runtime.invitationProtocolDefinition);
                    if (backup.status === 'failed') showPersistenceNotice('backup', state.currentLang);
                    else if (backup.status === 'saved') {
                        if (visible) showPersistenceNotice('saved', state.currentLang);
                        else {
                            const notice = document.getElementById('sessionPersistenceStatus');
                            if (['saved', 'backup'].includes(notice?.dataset.persistenceCode)) notice.remove();
                        }
                    }
                }
                return this.saveCheckpoint();
            }
        });
        this.protocolQualitySince = new Map();
        this.pendingQualityStop = null;
        this.framePipeline = null;
        this.featureFlags = resolveSessionFeatureFlags();
        this.sessionClock = null;
        this.audioCollector = null;
        this.audioStartPromise = null;
        this.multimodalCollector = null;
        this.stopModulesPromise = null;
        this.startModulesPromise = null;
        this.moduleGeneration = 0;
        this.moduleStatus = {
            gaze: 'idle',
            blinks: 'idle',
            rt: 'idle',
            bpm: 'idle',
            emotion: 'idle',
            bodyPose: 'idle',
            audio: 'idle',
            multimodal: 'idle'
        };
        this.policyShown = false;
        this.reloadRecovery = null;
        this.initialized = false;
        this.rtListenersActive = false;
        this.ui = new SessionRuntimeUI({
            getLanguage: () => state.currentLang,
            onPause: () => this.pause(),
            onResume: () => this.resume()
        });
        this.machine = new SessionStateMachine({
            onTransition: (transition, snapshot) => this._onTransition(transition, snapshot)
        });
        this.boundOffline = () => this.reportIssue({
            kind: ERROR_KINDS.TECHNICAL,
            code: 'network_offline',
            message: 'Соединение с сетью потеряно. Данные сохраняются локально.',
            recoverable: true,
            invalidatesBlock: false
        });
        this.boundOnline = () => { this.resolveIssue('network_offline'); void this.delivery.checkpoint(); };
        this.boundVisibility = () => {
            const hidden = document.visibilityState === 'hidden';
            const gap = this.continuity?.visibility(hidden);
            this._captureContinuity(gap);
            if (hidden && this.machine.currentBlock?.stage === 'trial') {
                this.reportIssue({ kind: ERROR_KINDS.TECHNICAL, code: 'page_backgrounded',
                    message: 'The page was backgrounded during this attempt.', recoverable: true,
                    invalidatesBlock: true });
            } else if (!hidden) this.resolveIssue('page_backgrounded');
            void this.saveCheckpoint();
        };
        this.boundRtInput = event => this._recordRtInput(event);
        this.pageExited = false;
        this.finalRetryListener = null;
        this.finalRetryTimer = null;
    }

    async init() {
        if (this.initialized) return this;
        this.initialized = true;
        this.ui.init();
        state.runtime.sessionRuntime = this;

        let restored = null;
        try {
            restored = await this.checkpoints.load();
            if (restored && matchesCheckpointInvitation(restored.sessionData, window.location.search)
                && !restored.sessionData.pendingFinalUpload?.payload && !restored.sessionData.finalizedPayload) {
                validateGazeHistory(restored.sessionData);
            }
        } catch (error) {
            restored = null;
            if (this.pageExited) return this;
            console.warn('[SessionRuntime] checkpoint restore failed:', error);
            if (this.checkpoints.getActiveSessionId()) {
                this.checkpointRestoreFailed = true;
                showPersistenceNotice('restore', state.currentLang);
            }
        }
        if (this.pageExited) return this;
        // Opening a new invitation must not attach the previous tab's session
        // tuple or results to it. Keep that old checkpoint for explicit recovery.
        if (restored && !matchesCheckpointInvitation(restored.sessionData, window.location.search)) {
            restored = null;
        }

        if (restored?.sessionData && restored?.machineSnapshot?.state !== SESSION_STATES.COMPLETED) {
            const resumeInterruptedFinish = restored.machineSnapshot.state === SESSION_STATES.FINISHING
                || (restored.sessionData.experimentMeta?.protocolProgress?.status === 'ready_to_finish' && !restored.machineSnapshot.currentBlock);
            replaceObject(state.sessionData, restored.sessionData);
            state.runtime.gazeComparisonResumed=true;
            this.restorePhysiologyIntervals();
            this.protocolRecoveryPending = true;
            this.restoredProtocolProgress = state.sessionData.experimentMeta?.protocolProgress || null;
            this.machine.restore(restored.machineSnapshot);
            if (resumeInterruptedFinish) {
                this._scheduleFinalUploadRetry();
            } else {
                const interruptedBlock = this.machine.currentBlock
                    ? { ...this.machine.currentBlock }
                    : null;
                const restoredShellStep = Number(state.sessionData?.shellStep);
                const requiresPrompt = !!interruptedBlock || restoredShellStep >= 5;
                if (requiresPrompt) {
                    this.reportIssue({
                        kind: ERROR_KINDS.TECHNICAL,
                        code: 'page_reloaded',
                        message: 'Страница была перезагружена. Проверка камеры и калибровка будут запущены заново.',
                        recoverable: true
                    });
                }
                let repeatDecision = null;
                if (interruptedBlock) {
                    repeatDecision = this.completeBlock({
                        success: false,
                        reason: 'page_reloaded'
                    });
                    for (const result of state.sessionData.cognitiveResults || []) {
                        if (
                            String(result?.blockId || '') === interruptedBlock.blockId
                            && Number(result?.attempt) === Number(interruptedBlock.attempt)
                        ) {
                            result.qualityValid = false;
                            result.invalidationReason = 'page_reloaded';
                        }
                    }
                }
                this.reloadRecovery = {
                    restoredAt: Date.now(),
                    interruptedBlock,
                    repeatRequired: repeatDecision?.repeatRequired === true,
                    requiresPrompt,
                    shellStep: Number.isFinite(restoredShellStep) ? restoredShellStep : null
                };
                recordSessionEvent('session_restored_after_reload', {
                    category: EVENT_CATEGORIES.LIFECYCLE,
                    severity: 'warning',
                    blockId: interruptedBlock?.blockId || null,
                    repeatRequired: this.reloadRecovery.repeatRequired,
                    requiresPrompt
                });
            }
        } else if (restored?.sessionData && restored?.sessionData?.upload?.ok !== true) {
            replaceObject(state.sessionData, restored.sessionData);
            this.machine.restore(restored.machineSnapshot);
            recordSessionEvent('session_final_upload_restore', {
                category: EVENT_CATEGORIES.UPLOAD,
                severity: 'warning'
            });
            this._scheduleFinalUploadRetry();
        } else {
            this.machine.start();
        }

        if (this.machine.state !== SESSION_STATES.COMPLETED) {
            this.continuity = new LongSessionContinuity(state.sessionData.experimentMeta?.runtimeContinuity);
            this._captureContinuity(this.continuity.visibility(document.visibilityState === 'hidden'));
            this.pendingQualityStop = state.sessionData.pendingQualityStop || null;
            window.addEventListener('offline', this.boundOffline);
            window.addEventListener('online', this.boundOnline);
            document.addEventListener('visibilitychange', this.boundVisibility);
            this._startCheckpointTimer();
        }
        return this;
    }

    _scheduleFinalUploadRetry() {
        this.restoringFinal = true;
        const retry = () => {
            this.finalRetryTimer = null;
            this.finalRetryListener = null;
            if (this.pageExited) return;
            import('../web-page/tests-updated.js?v=20261210-delivery-boundary1&atlas=1')
                .then(module => this.pageExited ? null : module.finishSession())
                .catch(error => console.warn('[SessionRuntime] final upload retry failed:', error));
        };
        if (state.runtime.participantShellReady) this.finalRetryTimer = setTimeout(retry, 0);
        else {
            this.finalRetryListener = retry;
            window.addEventListener('wecog:participant-ready', retry, { once: true });
        }
    }

    _removeSessionListeners() {
        window.removeEventListener('offline', this.boundOffline);
        window.removeEventListener('online', this.boundOnline);
        document.removeEventListener('visibilitychange', this.boundVisibility);
    }

    suspendForPageExit() {
        if (this.pageExited) return;
        this.pageExited = true;
        void this.atlasPilotModule?.stopAtlasPilot('page_exit');
        clearInterval(this.checkpointTimer);
        clearInterval(this.serverCheckpointTimer);
        this.checkpointTimer = null;
        this.serverCheckpointTimer = null;
        clearTimeout(this.finalRetryTimer);
        this.finalRetryTimer = null;
        if (this.finalRetryListener) window.removeEventListener('wecog:participant-ready', this.finalRetryListener);
        this.finalRetryListener = null;
        this._removeSessionListeners();
        this._removeRtListeners();
        this.ui.suspend();
        // Leaving is not completion: do not allocate a final sequence or ingest.
        this.delivery.closed = true;
        this.checkpointBuilder.stop();
        void this.saveCheckpoint();
    }

    _onTransition(transition, snapshot) {
        if (this.pageExited) return;
        const intervalTime = this.physiologyTime();
        if (transition.reason === 'block_start') {
            this.physiologyIntervals?.beginBlock(transition.details, intervalTime);
        } else if (transition.reason === 'block_complete') {
            const status = transition.details.repeatRequired ? 'repeat_required' : 'accepted';
            this.physiologyIntervals?.endBlock(status, intervalTime);
        }
        if (transition.state === SESSION_STATES.PAUSED) {
            this.physiologyIntervals?.breakContinuity();
            this.physiologyIntervals?.markPause(intervalTime, true);
            this.protocolQualitySince.clear();
            this.audioCollector?.pause?.().catch(error => {
                console.warn('[SessionRuntime] audio pause failed:', error);
            });
        } else if (transition.previousState === SESSION_STATES.PAUSED) {
            this.physiologyIntervals?.markPause(intervalTime, false);
            this.audioCollector?.resume?.().catch(error => {
                console.warn('[SessionRuntime] audio resume failed:', error);
            });
        }
        state.sessionData.lifecycle = this.machine.lifecycle({
            modules: { ...this.moduleStatus },
            finishAttemptId: state.sessionData.lifecycle?.finishAttemptId || null
        });
        recordSessionEvent('session_state_transition', {
            category: EVENT_CATEGORIES.LIFECYCLE,
            previousState: transition.previousState,
            state: transition.state,
            reason: transition.reason,
            details: transition.details
        });
        this.ui.updateState(state.runtime.validTimeBlock && this.machine.currentBlock?.stage === 'trial'
            ? { ...snapshot, state: SESSION_STATES.RUNNING } : snapshot);
        this.saveCheckpoint();
    }

    _startCheckpointTimer() {
        if (this.checkpointTimer) return;
        this.checkpointTimer = setInterval(() => {
            const gap = this.continuity?.tick(Date.now(), CHECKPOINT_INTERVAL_MS);
            this._captureContinuity(gap);
            if (gap && this.machine.currentBlock?.stage === 'trial') {
                this.reportIssue({ kind: ERROR_KINDS.TECHNICAL, code: 'session_scheduler_gap',
                    message: 'A scheduler interruption occurred during this attempt.', details: gap,
                    recoverable: true, invalidatesBlock: true });
                this.resolveIssue('session_scheduler_gap');
            }
            void this.saveCheckpoint();
        }, CHECKPOINT_INTERVAL_MS);
        this.serverCheckpointTimer = setInterval(() => { void this.delivery.checkpoint({ periodic: true }); }, 30000);
    }

    stopServerCheckpoints() {
        clearInterval(this.serverCheckpointTimer);
        this.serverCheckpointTimer = null;
        if (!state.sessionData.finalDelivery) state.sessionData.finalDelivery = this.delivery.finish();
        this.delivery.closed = true;
        this.checkpointBuilder.stop();
    }

    _captureContinuity(gap) {
        if (!this.continuity) return;
        state.sessionData.experimentMeta = { ...(state.sessionData.experimentMeta || {}),
            runtimeContinuity: { ...this.continuity.snapshot } };
        if (gap) {
            this.physiologyIntervals?.breakContinuity();
            recordSessionEvent('session_continuity_gap', { category: EVENT_CATEGORIES.TECHNICAL,
                severity: 'warning', ...gap });
        }
    }

    updateProtocolQuality(metrics, now = Date.now()) {
        if (!this.machine.currentBlock) {
            this.clearProtocolQualityIssues();
            return;
        }
        if (!state.sessionData.experimentMeta?.protocolProgress || [SESSION_STATES.COMPLETED, SESSION_STATES.FINISHING, SESSION_STATES.PAUSED].includes(this.machine.state)
            || !metrics || metrics.durationMs < 10000 || metrics.totalFrames < 10) return;
        const definition = state.runtime.invitationProtocolDefinition;
        if (!this.protocolQualityEvaluator || this.protocolQualityDefinition !== definition) {
            this.protocolQualityDefinition = definition;
            this.protocolQualityEvaluator = globalThis.WecogProtocolQuality.createEvaluator(definition);
        }
        const report = this.protocolQualityEvaluator(metrics);
        if (!report) return;
        state.sessionData.protocolQc = report;
        for (const [key, check] of Object.entries(report.checks)) {
            const code = `protocol_qc_${key}`;
            if (check.status !== 'failed') {
                this.protocolQualitySince.delete(key); this.resolveIssue(code); continue;
            }
            if (!this.protocolQualitySince.has(key)) this.protocolQualitySince.set(key, now);
            if (now - this.protocolQualitySince.get(key) < 3000) continue;
            this.reportIssue({ kind: ERROR_KINDS.QUALITY, code,
                message: globalThis.WecogProtocolQuality.describeCheck(key, check, state.currentLang),
                details: { rule: key, metric: globalThis.WecogProtocolQuality.METRICS[key],
                    value: check.value, threshold: check.threshold, method: report.method,
                    durationMs: metrics.durationMs, totalFrames: metrics.totalFrames,
                    ...(key === 'fpsStable' ? { fpsDiagnostics: metrics.fpsDiagnostics || null } : {}) },
                recoverable: true });
            // Opt-in passive trials account for excluded intervals and decide at
            // their own bounded deadline; ordinary trials retain hard-stop policy.
            if (check.hardStop && !this.pendingQualityStop && !state.runtime.validTimeBlock) this.pendingQualityStop = { reason: 'quality_stopped', metric: key, threshold: check.threshold, value: check.value };
            if (this.pendingQualityStop) state.sessionData.pendingQualityStop = { ...this.pendingQualityStop };
        }
    }

    clearProtocolQualityIssues() {
        this.protocolQualitySince.clear();
        for (const key of Object.keys(globalThis.WecogProtocolQuality?.METRICS || {})) {
            this.resolveIssue(`protocol_qc_${key}`);
        }
    }

    async saveCheckpoint() {
        if (this.checkpointRestoreFailed) return false;
        const sessionId = state.sessionData?.ids?.session;
        if (!sessionId || this.machine.state === SESSION_STATES.COMPLETED) return false;
        this.checkpointRequested = true;
        if (this.checkpointPromise) return this.checkpointPromise;

        this.checkpointPromise = (async () => {
            let saved = false;
            while (this.checkpointRequested) {
                this.checkpointRequested = false;
                const currentSessionId = state.sessionData?.ids?.session;
                if (!currentSessionId || this.machine.state === SESSION_STATES.COMPLETED) continue;
                state.runtime.captureValidTimeTrial?.();
                captureGazeHistory(state.sessionData, state.runtime);
                this.getBpmSnapshot();
                this.capturePhysiologyIntervals();
                const qc = state.runtime.qcMetrics?.getSummary?.();
                if (qc) state.sessionData.qcSummary = qc;
                await this.checkpoints.save(
                    currentSessionId,
                    state.sessionData,
                    this.machine.snapshot()
                );
                if (this.checkpoints.lastRetention) state.sessionData.experimentMeta = {
                    ...(state.sessionData.experimentMeta || {}), checkpointRetention: this.checkpoints.lastRetention };
                if (this.checkpoints.lastPersistenceMode === 'memory') throw new Error('durable_storage_unavailable');
                if (this.checkpoints.getActiveSessionId() !== String(currentSessionId)) throw new Error('checkpoint_reference_unavailable');
                saved = true;
                if (this.checkpoints.lastPersistenceMode === 'session_storage_compact' && this.machine.currentBlock?.stage !== 'trial') showPersistenceNotice('compact', state.currentLang);
            }
            return saved;
        })().catch(error => {
            if (error instanceof CheckpointConflictError) this.checkpointRestoreFailed = true;
            console.warn('[SessionRuntime] checkpoint save failed:', error);
            if (this.machine.currentBlock?.stage !== 'trial') showPersistenceNotice('checkpointLocal', state.currentLang);
            return false;
        }).finally(() => {
            this.checkpointPromise = null;
        });
        return this.checkpointPromise;
    }

    enterInstruction(details = {}) {
        return this.machine.enterInstruction(details);
    }

    beginBlock(block) {
        document.getElementById('sessionPersistenceStatus')?.remove();
        if (!this.machine.currentBlock) this.clearProtocolQualityIssues();
        const run = this.machine.beginBlock(block);
        recordSessionEvent('session_block_attempt_start', {
            category: EVENT_CATEGORIES.BLOCK,
            blockId: run.blockId,
            blockType: run.blockType,
            attempt: run.attempt
        });
        return run;
    }

    completeBlock(result = {}) {
        const decision = this.machine.completeBlock(result);
        if (decision.completed) {
            recordSessionEvent('session_block_attempt_complete', {
                category: EVENT_CATEGORIES.BLOCK,
                blockId: decision.block.blockId,
                blockType: decision.block.blockType,
                attempt: decision.block.attempt,
                accepted: !decision.repeatRequired,
                repeatRequired: decision.repeatRequired,
                issueIds: decision.block.issueIds
            });
        }
        return decision;
    }

    getCurrentBlock() {
        return this.machine.snapshot().currentBlock;
    }

    getActiveIssues() {
        const issues = [...this.machine.activeIssues.values()]
            .filter(issue => issue.invalidatesBlock !== false)
            .map(issue => JSON.parse(JSON.stringify(issue)));
        if (this.requiresGazeCalibration()) issues.push({ code: 'gaze_recalibration_required', invalidatesBlock: true });
        return issues;
    }

    requiresGazeCalibration() {
        return state.sessionData.calibrationRecovery?.pending === true;
    }

    plannedGazeCalibrationId(scheduledBlock) {
        const definition = state.runtime.invitationProtocolDefinition;
        const completed = state.sessionData.completedBlockGazeCalibrations;
        return definition?.settings?.additionalGazeCalibration === true
            && state.runtime.invitationParticipantShell?.calibration !== false
            && scheduledBlock?.type === 'cognitive_task'
            && typeof scheduledBlock.id === 'string' && scheduledBlock.id
            && !(Array.isArray(completed) && completed.includes(scheduledBlock.id)) ? scheduledBlock.id : null;
    }

    async ensureGazeCalibration({ scheduledBlock = null } = {}) {
        const plannedId = this.plannedGazeCalibrationId(scheduledBlock);
        const recoveryRequired = this.requiresGazeCalibration();
        if (!recoveryRequired && !plannedId) return true;
        if (this.machine.currentBlock?.stage === 'trial') throw new Error('calibration_requires_trial_boundary');
        if (this.calibrationRecoveryPromise) return this.calibrationRecoveryPromise;
        const pending = (async () => {
            if (!(await this.saveCheckpoint())) throw new Error('calibration_checkpoint_unavailable');
            if (recoveryRequired) await this.ui.showCalibrationRecovery();
            if (this.pageExited || state.runtime.participantPageExited) throw new Error('calibration_recovery_cancelled');
            const { runBoundaryRecalibration } = await import('../web-page/tests-updated.js?v=20261210-delivery-boundary1&atlas=1');
            if (await runBoundaryRecalibration({ scheduledBlockId: plannedId }) !== true)
                throw new Error('calibration_recovery_incomplete');
            if (plannedId) {
                const completed = state.sessionData.completedBlockGazeCalibrations;
                state.sessionData.completedBlockGazeCalibrations = [
                    ...(Array.isArray(completed) ? completed : []), plannedId
                ].slice(-200);
            }
            if (this.requiresGazeCalibration()) state.sessionData.calibrationRecovery = {
                ...state.sessionData.calibrationRecovery, pending: false, completedAt: Date.now()
            };
            await this.saveCheckpoint();
            return true;
        })();
        this.calibrationRecoveryPromise = pending;
        try { return await pending; }
        finally { if (this.calibrationRecoveryPromise === pending) this.calibrationRecoveryPromise = null; }
    }

    pause() {
        const phase = state.runtime?.currentPhase
            || document.documentElement?.dataset?.sessionPhase
            || null;
        if (phase !== 'cognitive_instruction' && phase !== 'protocol_instruction') {
            recordSessionEvent('session_pause_rejected', {
                category: EVENT_CATEGORIES.LIFECYCLE,
                severity: 'warning',
                reason: 'pause_not_allowed_in_phase',
                phase
            });
            return { accepted: false, reason: 'pause_not_allowed_in_phase' };
        }
        const result = this.machine.requestPause();
        if (!result.accepted) {
            recordSessionEvent('session_pause_rejected', {
                category: EVENT_CATEGORIES.LIFECYCLE,
                severity: 'warning',
                reason: result.reason
            });
        }
        return result;
    }

    resume() {
        return this.machine.resume();
    }

    reportIssue(issue) {
        if (
            this.machine.state === SESSION_STATES.COMPLETED
            || this.machine.state === SESSION_STATES.FAILED
            || this.machine.state === SESSION_STATES.FINISHING
        ) {
            return null;
        }
        const existing = [...this.machine.activeIssues.values()]
            .find(activeIssue => activeIssue.code === issue?.code);
        if (existing) return existing;
        const created = this.machine.reportIssue(issue);
        if (!created) return null;
        if (created.code === 'face_missing' && state.runtime.gazeTracker?.isCalibrated?.()
            && !['precheck', 'calibration', 'validation'].includes(state.runtime.currentPhase)) {
            const recovery = state.sessionData.calibrationRecovery || {};
            state.sessionData.calibrationRecovery = { pending: true, reason: 'face_missing',
                requestedAt: recovery.pending ? recovery.requestedAt : Date.now() };
            void this.saveCheckpoint();
        }
        recordSessionEvent('session_issue_raised', {
            category: created.kind === ERROR_KINDS.TECHNICAL
                ? EVENT_CATEGORIES.TECHNICAL
                : EVENT_CATEGORIES.QUALITY,
            severity: created.severity,
            issue: created
        });
        const duringTrial = created.invalidatesBlock !== false && this.machine.currentBlock?.stage === 'trial';
        // Keep QC active but avoid altering stimuli or distracting the participant.
        // The repeat dialog uses the recorded cause even if the rate recovers.
        if (!state.runtime.validTimeTrial && (!duringTrial || created.code !== 'protocol_qc_fpsStable')) {
            this.ui.showIssue(created, duringTrial, this.machine.currentBlock?.blockType);
        }
        return created;
    }

    resolveIssue(issueIdOrCode) {
        const issue = [...this.machine.activeIssues.values()]
            .find(item => item.issueId === issueIdOrCode || item.code === issueIdOrCode);
        const resolved = this.machine.resolveIssue(issueIdOrCode);
        if (!resolved) return false;
        recordSessionEvent('session_issue_resolved', {
            category: issue?.kind === ERROR_KINDS.TECHNICAL
                ? EVENT_CATEGORIES.TECHNICAL
                : EVENT_CATEGORIES.QUALITY,
            issueIdOrCode
        });
        if (this.machine.activeIssues.size === 0) this.ui.hideIssue();
        return true;
    }

    async requireQualityInstruction() {
        if (this.policyShown) return;
        this.enterInstruction({ source: 'quality_policy' });
        await this.ui.showPolicy();
        this.policyShown = true;
        recordSessionEvent('quality_policy_acknowledged', {
            category: EVENT_CATEGORIES.LIFECYCLE
        });
    }

    async promptBlockInstruction(details = {}) {
        this.enterInstruction({
            source: 'block_instruction',
            blockId: details.blockId || null,
            blockType: details.blockType || null
        });
        await this.ensureGazeCalibration();
        await this.ui.showBlockInstruction(details);
        recordSessionEvent('session_block_instruction_acknowledged', {
            category: EVENT_CATEGORIES.BLOCK,
            blockId: details.blockId || null,
            blockType: details.blockType || null
        });
        return true;
    }

    async notifyBlockComplete(details = {}) {
        void this.delivery.checkpoint();
        this.enterInstruction({
            source: 'block_complete_message',
            blockId: details.blockId || null,
            blockType: details.blockType || null
        });
        await this.ui.showBlockComplete(details);
        recordSessionEvent('session_block_complete_acknowledged', {
            category: EVENT_CATEGORIES.BLOCK,
            blockId: details.blockId || null,
            blockType: details.blockType || null
        });
        return true;
    }

    async promptRepeat(blockId) {
        const repeat = this.machine.snapshot().repeatQueue.find(item => item.blockId === String(blockId));
        if (!repeat) return false;
        this.enterInstruction({ source: 'block_repeat', blockId });
        await this.ensureGazeCalibration();
        await this.ui.showRepeat(repeat);
        this.machine.consumeRepeat(blockId);
        recordSessionEvent('session_block_repeat_acknowledged', {
            category: EVENT_CATEGORIES.BLOCK,
            blockId,
            failedAttempt: repeat.failedAttempt,
            reason: repeat.reason,
            repeatItemCount: repeat.repeatItemCount || 0,
            repeatItems: repeat.repeatItems || []
        });
        return repeat;
    }

    async notifyRepeatLimit(repeat) {
        this.enterInstruction({
            source: 'block_repeat_limit',
            blockId: repeat?.blockId || null
        });
        await this.ui.showRepeatLimit(repeat);
        recordSessionEvent('session_block_repeat_limit_reached', {
            category: EVENT_CATEGORIES.BLOCK,
            blockId: repeat?.blockId || null,
            failedAttempt: repeat?.failedAttempt || null,
            repeatItemCount: repeat?.repeatItemCount || 0
        });
        return true;
    }

    async promptReloadRecovery() {
        if (!this.reloadRecovery) return false;
        const recovery = this.reloadRecovery;
        if (recovery.requiresPrompt !== false) {
            await this.ui.showReloadRecovery();
            this.resolveIssue('page_reloaded');
            this.enterInstruction({ source: 'reload_recovery_acknowledged' });
        }
        recordSessionEvent('session_reload_recovery_acknowledged', {
            category: EVENT_CATEGORIES.LIFECYCLE,
            blockId: recovery.interruptedBlock?.blockId || null,
            repeatRequired: recovery.repeatRequired,
            requiresPrompt: recovery.requiresPrompt !== false
        });
        this.reloadRecovery = null;
        await this.saveCheckpoint();
        return true;
    }

    discardRepeat(blockId) {
        return this.machine.consumeRepeat(blockId);
    }

    _ensureSessionPlugins() {
        this.featureFlags = resolveSessionFeatureFlags(
            state.runtime?.invitationProtocolDefinition || null
        );
        ensureMeasurementStart(state.sessionData);
        if (!Number.isFinite(this.physiologyOriginMs)) this.restorePhysiologyIntervals();
        if (!this.sessionClock) {
            this.sessionClock = createMonotonicClock({
                startedMonotonicMs: Number(state.sessionData.startTime) || undefined
            });
            state.runtime.sessionClock = this.sessionClock;
            state.runtime.sessionFeatureFlags = this.featureFlags;
        }
        if (!this.audioCollector) {
            this.audioCollector = new SessionAudioCollector({
                state,
                clock: this.sessionClock,
                enabled: this.featureFlags.audio,
                recordEvent: (type, payload) => recordSessionEvent(type, {
                    category: EVENT_CATEGORIES.MODULE,
                    ...payload
                })
            });
        }
        if (!this.multimodalCollector) {
            this.multimodalCollector = new MultimodalSessionCollector({
                state,
                clock: this.sessionClock,
                enabled: this.featureFlags.multimodal,
                bodyEnabled: this.featureFlags.bodyMovement,
                gamerMode: this.featureFlags.gamerMode
            });
            const started = this.multimodalCollector.start();
            this.setModuleStatus('multimodal', started ? 'running' : 'disabled');
        }
    }

    startAudioModule() {
        this._ensureSessionPlugins();
        if (this.audioStartPromise) return this.audioStartPromise;
        this.setModuleStatus('audio', this.featureFlags.audio ? 'initializing' : 'disabled');
        const generation = this.moduleGeneration;
        const starting = this.audioCollector.stopRequested
            ? this.audioCollector.restart(() => generation === this.moduleGeneration && !this.pageExited && !this.stopModulesPromise)
            : this.audioCollector.start();
        this.audioStartPromise = starting.then(started => {
            if (this.stopModulesPromise || generation !== this.moduleGeneration) return started;
            const status = started
                ? 'running'
                : (this.audioCollector.status || (this.featureFlags.audio ? 'failed' : 'disabled'));
            this.setModuleStatus('audio', status);
            return started;
        });
        return this.audioStartPromise;
    }

    captureMultimodalFrame(input) {
        return this.multimodalCollector?.captureFrame(input) || null;
    }

    async startContinuousModules() {
        if (this.pageExited || [SESSION_STATES.FINISHING, SESSION_STATES.COMPLETED, SESSION_STATES.FAILED].includes(this.machine.state)) return false;
        if (this.startModulesPromise) return this.startModulesPromise;
        const generation = this.framePipeline?.isRunning() && !this.stopModulesPromise
            ? this.moduleGeneration : ++this.moduleGeneration;
        const pending = this._startContinuousModules(generation);
        this.startModulesPromise = pending;
        try { return await pending; }
        finally { if (this.startModulesPromise === pending) this.startModulesPromise = null; }
    }

    async _startContinuousModules(generation) {
        const stopping = this.stopModulesPromise;
        if (stopping) await stopping;
        const ownsStart = () => !this.pageExited && generation === this.moduleGeneration;
        if (!ownsStart()) return false;
        if (this.stopModulesPromise === stopping) this.stopModulesPromise = null;
        if (this.framePipeline?.isRunning()) {
            if (!await prepareNeutralCalibration(this.framePipeline, state.currentLang) || !ownsStart()) return false;
            await this.prepareAtlasPilot(this.framePipeline, ownsStart);
            return ownsStart();
        }
        // A stopped generation is a cumulative baseline, not a cached final stop.
        this.signalBaseline = { ...(state.sessionData.continuousSignalState || {}) };
        this.physiologyEndedAt = null;
        this.lastPhysiologyFrame = null;
        this.physiologyIntervals?.breakContinuity();
        this.audioStartPromise = null;
        const previousMultimodal = this.multimodalCollector;
        this._ensureSessionPlugins();
        if (previousMultimodal) {
            const started = previousMultimodal.start();
            this.setModuleStatus('multimodal', started ? 'running' : 'disabled');
        }
        // Start the permission request before the first await so this method can
        // be called directly from the participant's click gesture.
        this.startAudioModule();
        const video = document.getElementById('precheckVideo');
        const pipeline = this.framePipeline = new SessionFramePipeline({
            state,
            controller: this,
            video
        });
        // Microphone permission is optional and its browser prompt may remain
        // unanswered. It must never delay camera analysis or protocol progress.
        const started = await pipeline.start();
        if (!ownsStart()) return false;
        if (!started) {
            this.reportIssue({
                kind: ERROR_KINDS.TECHNICAL,
                code: 'continuous_modules_not_started',
                message: 'Continuous camera analysis could not start.',
                recoverable: true,
                invalidatesBlock: false,
                details: {
                    hasVideoStream: Boolean(video?.srcObject),
                    hasAnalyzer: Boolean(state.runtime.localAnalyzer)
                }
            });
            return false;
        }
        if (!await prepareNeutralCalibration(pipeline, state.currentLang) || !ownsStart()) return false;
        await this.prepareAtlasPilot(pipeline, ownsStart);
        if (!ownsStart()) return false;
        this.resolveIssue('continuous_modules_not_started');
        this.setModuleStatus('gaze', 'running');
        this.setModuleStatus('blinks', 'running');
        this.setModuleStatus('rt', 'running');
        this._startRtListener();
        recordSessionEvent('continuous_modules_started', {
            category: EVENT_CATEGORIES.MODULE,
            modules: [
                'gaze',
                'blinks',
                'rt',
                'bpm',
                'emotion',
                'bodyPose',
                'audio',
                'multimodal'
            ],
            featureFlags: this.featureFlags
        });
        return true;
    }

    isAnalysisRunning() {
        return this.framePipeline?.isRunning() === true;
    }

    async prepareAtlasPilot(pipeline, ownsStart) {
        if (atlasPilotMode(state.runtime.invitationProtocolDefinition) === 'off') return;
        try {
            this.atlasPilotModule = await import('../emotion/atlas/session-pilot.mjs');
            if (ownsStart()) await this.atlasPilotModule.prepareAtlasPilot(pipeline, state, ownsStart);
        } catch (_) {
            // Pilot failure must not alter session lifecycle or the typed ingest packet.
            const box = document.createElement('p');
            box.textContent = state.currentLang === 'en' ? 'Atlas pilot unavailable; no atlas data was recorded.'
                : 'Пилот атласа недоступен; данные атласа не записаны.';
            document.getElementById('step7')?.append(box);
        }
    }

    setModuleStatus(moduleName, status) {
        this.moduleStatus[moduleName] = status;
        state.sessionData.lifecycle = this.machine.lifecycle({
            modules: { ...this.moduleStatus },
            finishAttemptId: state.sessionData.lifecycle?.finishAttemptId || null
        });
    }

    getBpmSnapshot() {
        const current = this.framePipeline?.getBpmSnapshot() || {
            ready: false,
            sampleCount: 0,
            bpmMean: null,
            respRateMean: null,
            lastSample: null
        };
        if (!current.ready) return current;
        if (!this.signalBaseline) this.signalBaseline = { ...(state.sessionData.continuousSignalState || {}) };
        const combined = combineSignalSummaries(this.signalBaseline, current);
        const { lastSample, ...summary } = combined;
        state.sessionData.continuousSignalState = summary;
        return { ...combined, lastSample };
    }

    restorePhysiologyIntervals() {
        try {
            this.physiologyIntervals = new PhysiologyIntervals(state.sessionData.physiologyIntervals, true, true);
            if (!state.sessionData.physiologyIntervals && state.sessionData.continuousSignalState?.sampleCount) {
                this.physiologyIntervals.truncated = true;
            }
        } catch (_) {
            this.physiologyIntervals = new PhysiologyIntervals(null, true, true);
            this.physiologyIntervals.truncated = true;
        }
        const start = state.sessionData.startTime;
        this.physiologyOriginMs = Number.isFinite(start) && start > 0
            ? Math.max(0, Date.now() - start, this.physiologyIntervals.throughMs) - performance.now()
            : null;
    }

    physiologyTime(timestamp = performance.now()) {
        return Number.isFinite(this.physiologyOriginMs) ? Math.round(this.physiologyOriginMs + timestamp) : null;
    }

    beginPhysiologyOnlyBlock(blockId) {
        this.physiologyIntervals?.beginBlock({ blockId: String(blockId) }, this.physiologyTime());
    }

    endPhysiologyOnlyBlock() {
        this.physiologyIntervals?.endBlock('accepted', this.physiologyTime());
    }

    recordPhysiologyFrame(timestamp, sample, config, hasLandmarks, reasons) {
        const paused = this.machine.state === SESSION_STATES.PAUSED;
        const at = Number.isFinite(timestamp) ? this.physiologyTime(timestamp) : null;
        if (!paused && at !== null && reasons) this.physiologyIntervals?.markGaps(at, reasons);
        if (at === null || paused || !config || !hasLandmarks) {
            this.physiologyIntervals?.breakContinuity();
            this.lastPhysiologyFrame = null;
            return;
        }
        if (this.lastPhysiologyFrame != null && timestamp - this.lastPhysiologyFrame > 250) {
            this.physiologyIntervals?.breakContinuity();
        }
        this.lastPhysiologyFrame = timestamp;
        // The engine emits estimates, not a measurement for every captured frame.
        if (sample === null) return;
        const cadence = config.updateEveryMs ?? 500;
        this.physiologyIntervals?.record(at, sample,
            (config.windowSec ?? 10) * 1000, (config.respiration?.windowSec ?? 20) * 1000,
            cadence + Math.min(250, cadence / 2));
    }

    capturePhysiologyIntervals() {
        const now = this.physiologyEndedAt ?? this.physiologyTime();
        if (now !== null && this.physiologyIntervals) {
            state.sessionData.physiologyIntervals = this.physiologyIntervals.snapshot(now);
        }
    }

    _startRtListener() {
        if (this.rtListenersActive) return;
        this.rtListenersActive = true;
        document.addEventListener('keydown', this.boundRtInput, true);
        document.addEventListener('pointerdown', this.boundRtInput, true);
    }

    _removeRtListeners() {
        if (!this.rtListenersActive) return;
        document.removeEventListener('keydown', this.boundRtInput, true);
        document.removeEventListener('pointerdown', this.boundRtInput, true);
        this.rtListenersActive = false;
    }

    _recordRtInput(event) {
        const block = this.machine.currentBlock;
        if (!block || block.stage !== 'trial') return;
        recordSessionEvent('rt_input_observed', {
            category: EVENT_CATEGORIES.INPUT,
            blockId: block.blockId,
            attempt: block.attempt,
            inputType: event.type === 'keydown' ? 'keyboard' : 'pointer',
            code: event.type === 'keydown' ? event.code : null,
            button: event.type === 'pointerdown' ? event.button : null,
            clientX: event.type === 'pointerdown' ? event.clientX : null,
            clientY: event.type === 'pointerdown' ? event.clientY : null
        });
    }

    async stopContinuousModules(reason = 'session_finish') {
        ++this.moduleGeneration;
        this.startModulesPromise = null;
        if (this.stopModulesPromise) return this.stopModulesPromise;
        const atlasShutdown = this.atlasPilotModule?.stopAtlasPilot(reason);
        const pipeline = this.framePipeline;
        this.stopModulesPromise = (async () => {
            this._removeRtListeners();
            let audioShutdown;
            try { audioShutdown = this.audioCollector?.stop(reason); }
            catch (error) { audioShutdown = Promise.reject(error); }
            let bpmRun = null;
            try {
                try {
                    this.getBpmSnapshot();
                    this.physiologyEndedAt = this.physiologyTime();
                    this.physiologyIntervals?.endBlock('interrupted', this.physiologyEndedAt);
                    this.capturePhysiologyIntervals();
                } finally {
                    bpmRun = pipeline?.stop(reason) || null;
                    if (bpmRun) {
                        if (!Array.isArray(state.sessionData.bpmRuns)) state.sessionData.bpmRuns = [];
                        state.sessionData.bpmRuns.push(bpmRun);
                        if (!Array.isArray(state.sessionData.respirationRuns)) state.sessionData.respirationRuns = [];
                        state.sessionData.respirationRuns.push({
                            mode: bpmRun.mode,
                            reason: bpmRun.reason,
                            durationMs: bpmRun.durationMs,
                            sampleCount: bpmRun.validRespSampleCount,
                            respRateMean: bpmRun.respRateMean
                        });
                    }
                }
            } finally {
                try { this.multimodalCollector?.stop(); }
                finally {
                    try { await audioShutdown; }
                    finally {
                        for (const name of Object.keys(this.moduleStatus)) this.setModuleStatus(name, 'stopped');
                    }
                }
            }
            await atlasShutdown;
            return bpmRun;
        })();
        return this.stopModulesPromise;
    }

    beginFinish() {
        document.getElementById('sessionPersistenceStatus')?.remove();
        const finishAttemptId = state.sessionData.lifecycle?.finishAttemptId || randomId('finish');
        const accepted = this.machine.beginFinish(finishAttemptId);
        state.sessionData.lifecycle = this.machine.lifecycle({
            modules: { ...this.moduleStatus },
            finishAttemptId
        });
        return { accepted, finishAttemptId };
    }

    async completeFinish(details = {}, options = {}) {
        state.runtime.stopCognitiveStimulusPlayback?.();
        state.runtime.invitationMediaPreparation?.dispose();
        state.runtime.invitationStimulusObjectUrls = [];
        this.stopServerCheckpoints();
        this.machine.completeFinish(details);
        state.sessionData.lifecycle = this.machine.lifecycle({
            modules: { ...this.moduleStatus },
            finishAttemptId: state.sessionData.lifecycle?.finishAttemptId || null,
            completedAt: new Date(this.machine.completedAt).toISOString()
        });
        if (this.checkpointTimer) clearInterval(this.checkpointTimer);
        this.checkpointTimer = null;
        this._removeSessionListeners();
        if (options.clearCheckpoint === false) {
            await this.persistCompletedCheckpoint();
        } else {
            await this.clearCompletedCheckpoint();
        }
    }

    async persistCompletedCheckpoint() {
        const sessionId = state.sessionData?.ids?.session;
        if (!sessionId) return;
        if (this.checkpointPromise) {
            try {
                await this.checkpointPromise;
            } catch (_) {
                // Still attempt the terminal checkpoint after a periodic write failure.
            }
        }
        try {
            await this.checkpoints.save(sessionId, state.sessionData, this.machine.snapshot());
            if (this.checkpoints.lastPersistenceMode === 'memory') throw new Error('durable_storage_unavailable');
            if (this.checkpoints.getActiveSessionId() !== String(sessionId)) throw new Error('checkpoint_reference_unavailable');
            return true;
        } catch (error) {
            // Local persistence must not prevent the final screen or network ingest.
            console.warn('[SessionRuntime] terminal checkpoint save failed:', error);
            state.sessionData.storageRecovery = { ...(state.sessionData.storageRecovery || {}), terminalCheckpointFailed: true };
            showPersistenceNotice('finalLocal', state.currentLang);
            return false;
        }
    }

    async clearCompletedCheckpoint() {
        if (this.checkpointTimer) clearInterval(this.checkpointTimer);
        this.checkpointTimer = null;
        this._removeSessionListeners();
        if (this.checkpointPromise) {
            try {
                await this.checkpointPromise;
            } catch (_) {
                // Clearing stale state remains required after a failed write.
            }
        }
        await this.checkpoints.clear(state.sessionData?.ids?.session);
    }

    failFinish(error) {
        this.machine.failFinish(error);
    }
}

let singleton = null;

export async function initSessionRuntime() {
    if (!singleton) singleton = new ParticipantSessionRuntime();
    await singleton.init();
    return singleton;
}

export function getSessionRuntime() {
    return singleton || state.runtime.sessionRuntime || null;
}

export function isContinuousSessionAnalysisRunning() {
    return getSessionRuntime()?.isAnalysisRunning() === true;
}
