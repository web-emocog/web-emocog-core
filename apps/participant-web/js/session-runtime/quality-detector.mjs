import { ERROR_KINDS } from './contracts.mjs';
import { hasRegionalFaceOcclusion } from '../qc-metrics/frame-analysis.js?v=20261204-capacity1';
import { isCaptureIlluminationAcceptable } from '../precheck-status.mjs?v=20261204-capacity1';
import { getHeadPoseGuideSnapshot } from '../gaze-tracker/head-pose-guide.js?v=20261204-capacity1';
import { evaluateFacePositionWarning, FACE_POSITION_WARNING_LIMITS } from './face-position-warning.mjs?v=20261204-capacity1';

const QUALITY_RULES = Object.freeze({
    face_missing: {
        holdMs: 1500,
        message: 'Лицо не видно. Вернитесь в кадр.'
    },
    low_light: {
        holdMs: 2500,
        message: 'Нужен мягкий равномерный свет спереди, без засветов и теней вокруг глаз.'
    },
    head_pose: {
        holdMs: FACE_POSITION_WARNING_LIMITS.holdMs,
        message: 'Держите лицо прямо и параллельно камере, без поворота и наклона.'
    },
    face_occluded: {
        holdMs: 2000,
        message: 'Часть лица закрыта.'
    },
    low_fps: {
        holdMs: 3000,
        message: 'Частота кадров камеры длительно ниже допустимой.'
    }
});

function hasBadIllumination(frame) {
    return !isCaptureIlluminationAcceptable(frame?.illumination);
}

function hasAnalysisError(frame) {
    return !frame || typeof frame !== 'object'
        || frame?.error === true
        || (typeof frame?.error === 'string' && frame.error.length > 0)
        || (typeof frame?.errorMessage === 'string' && frame.errorMessage.length > 0);
}

export class SessionQualityDetector {
    constructor(options = {}) {
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        this.getPoseReference = typeof options.getPoseReference === 'function'
            ? options.getPoseReference : () => getHeadPoseGuideSnapshot().reference;
        this.rules = { ...QUALITY_RULES, ...(options.rules || {}) };
        this.firstSeen = new Map();
        this.active = new Map();
        this.analysisFailureCount = 0;
    }

    _conditions(frame, segmenterResult, context, now) {
        const cameraFps = Number(context?.cameraFps);
        const available = !hasAnalysisError(frame);
        const faceMeasured = available && typeof frame?.face?.detected === 'boolean';
        const poseWarning = evaluateFacePositionWarning(frame, this.getPoseReference(), now);
        const illuminationMeasured = available && ['optimal', 'good', 'ok', 'normal', 'acceptable', 'too_dark', 'too_bright', 'dark', 'bright', 'uneven', 'eye_shadow', 'glare', 'insufficient_data', 'error']
            .includes(String(frame?.illumination?.status || '').toLowerCase());
        const visibility = segmenterResult?.faceVisibility;
        const occlusionMeasured = available && visibility && !segmenterResult.error
            && segmenterResult.maskAnalysis?.hasData !== false
            && !(Array.isArray(visibility.issues) ? visibility.issues : [])
                .some(code => ['no_segmentation_data', 'face_region_unavailable', 'face_out_of_frame'].includes(code));
        return {
            face_missing: faceMeasured ? frame.face.detected === false : null,
            low_light: illuminationMeasured ? hasBadIllumination(frame) : null,
            head_pose: poseWarning.state === 'unknown' ? null : poseWarning.state === 'bad',
            face_occluded: occlusionMeasured ? hasRegionalFaceOcclusion(segmenterResult) : null,
            low_fps: Number.isFinite(cameraFps) && cameraFps > 0 ? cameraFps < 12 : null
        };
    }

    update(frame, segmenterResult = null, now = this.now(), context = {}) {
        const raised = [];
        const resolved = [];

        if (hasAnalysisError(frame)) {
            this.analysisFailureCount += 1;
        } else {
            this.analysisFailureCount = 0;
        }

        if (this.analysisFailureCount >= 3 && !this.active.has('frame_analysis_failed')) {
            const issue = {
                kind: ERROR_KINDS.TECHNICAL,
                code: 'frame_analysis_failed',
                message: frame?.errorMessage || frame?.error || 'Не удалось обработать видеокадры.',
                recoverable: true,
                timestamp: now
            };
            this.active.set(issue.code, issue);
            raised.push(issue);
        }
        if (this.analysisFailureCount === 0 && this.active.has('frame_analysis_failed')) {
            this.active.delete('frame_analysis_failed');
            resolved.push('frame_analysis_failed');
        }

        const conditions = this._conditions(frame, segmenterResult, context, now);
        for (const [code, isBad] of Object.entries(conditions)) {
            if (isBad === null) { this.firstSeen.delete(code); continue; }
            if (!isBad) {
                this.firstSeen.delete(code);
                if (this.active.has(code)) {
                    this.active.delete(code);
                    resolved.push(code);
                }
                continue;
            }

            if (!this.firstSeen.has(code)) this.firstSeen.set(code, now);
            const rule = this.rules[code];
            if (!this.active.has(code) && now - this.firstSeen.get(code) >= rule.holdMs) {
                const issue = {
                    kind: ERROR_KINDS.QUALITY,
                    code,
                    message: rule.message,
                    recoverable: true,
                    timestamp: now
                };
                this.active.set(code, issue);
                raised.push(issue);
            }
        }

        return { raised, resolved };
    }

    reset(inheritedIssues = []) {
        this.firstSeen.clear();
        this.active.clear();
        // Keep ownership across a camera restart; only fresh evidence resolves QC.
        for (const issue of inheritedIssues) {
            if (Object.hasOwn(this.rules, issue?.code) || issue?.code === 'frame_analysis_failed') {
                this.active.set(issue.code, { ...issue });
            }
        }
        this.analysisFailureCount = 0;
    }
}
