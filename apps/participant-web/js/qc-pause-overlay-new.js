/**
 * Неблокирующие подсказки по QC, без остановки активной пробы.
 * При падении QC ниже порога или потере лица показывается overlay
 * «Верните лицо в кадр» / «Улучшите освещение».
 *
 * @module qc-pause-overlay-new
 */

import { isCaptureFrameFresh, isCaptureIlluminationAcceptable, isCapturePoseAcceptable,
    isFaceFramingRejected } from './precheck-status.mjs?v=20261210-delivery-boundary1';

const DEFAULT_CONFIG = {
    /** Порог QC score (0–1). Ниже — показываем overlay. */
    qcScoreThreshold: 0.6,
    /** Секунд без лица — показываем overlay «Верните лицо в кадр». */
    faceLostSec: 3,
    /** Compatibility field: quality guidance must never pause stimuli. */
    autoPauseStimulus: false
};

const REASON_MESSAGES = {
    ru: {
        face_lost: 'Верните лицо в кадр',
        low_qc: 'Улучшите условия: освещение и положение лица',
        low_light: 'Улучшите освещение'
    },
    en: {
        face_lost: 'Return your face to the frame',
        low_qc: 'Improve conditions: lighting and face position',
        low_light: 'Improve lighting'
    }
};

let overlayEl = null;
let visible = false;
let config = { ...DEFAULT_CONFIG };
let faceLostSince = null;
let getLang = () => 'ru';
let hideDebounceTimer = null;
let acceptableFrameStreak = 0;
let lastAcceptableFrameAt = null;
const HIDE_DEBOUNCE_MS = 400;
const ACCEPTABLE_STREAK_TO_HIDE = 3;
const MAX_RECOVERY_FRAME_AGE_MS = 1000;
let lastVisibleReason = null;

/**
 * @param {Object} options
 * @param {number} [options.qcScoreThreshold]
 * @param {number} [options.faceLostSec]
 * @param {boolean} [options.autoPauseStimulus]
 * @param {function(): string} [options.getLang]
 */
export function init(options = {}) {
    config = { ...DEFAULT_CONFIG, ...options, autoPauseStimulus: false };
    if (options.getLang) getLang = options.getLang;
    ensureOverlay();
}

function ensureOverlay() {
    if (overlayEl) return overlayEl;
    overlayEl = document.createElement('div');
    overlayEl.id = 'qc-pause-overlay';
    overlayEl.setAttribute('aria-live', 'polite');
    overlayEl.style.cssText = [
        'position:fixed;right:1rem;bottom:1rem;z-index:9999;',
        'display:none;align-items:center;justify-content:center;',
        'background:rgba(0,0,0,0.75);color:#fff;font-size:1rem;',
        'max-width:min(24rem,calc(100vw - 2rem));border-radius:0.5rem;pointer-events:none;'
    ].join('');
    const inner = document.createElement('div');
    inner.id = 'qc-pause-overlay-message';
    inner.style.cssText = 'text-align:center;padding:1.5rem;max-width:90%;';
    overlayEl.appendChild(inner);
    document.body.appendChild(overlayEl);
    return overlayEl;
}

/**
 * @param {'face_lost'|'low_qc'|'low_light'} reason
 */
function logOverlayTransition(action, reason, extra) {
    try {
        const d = typeof window !== 'undefined' ? window.WECOG_DEBUG : null;
        if (d && d.enabled && d.recordOverlayTransition) {
            d.recordOverlayTransition(action, reason, extra);
        } else if (d && d.enabled) {
            d.mark('qc', 'overlay:' + action, { reason, ...(extra || {}) });
        }
    } catch (_) { /* ignore */ }
}

function clearHideDebounce() {
    if (hideDebounceTimer) {
        clearTimeout(hideDebounceTimer);
        hideDebounceTimer = null;
    }
}

export function show(reason) {
    ensureOverlay();
    clearHideDebounce();
    acceptableFrameStreak = 0;
    const lang = getLang();
    const messages = REASON_MESSAGES[lang] || REASON_MESSAGES.en;
    const text = messages[reason] || messages.low_qc;
    const msgEl = document.getElementById('qc-pause-overlay-message');
    if (msgEl && msgEl.textContent !== text) msgEl.textContent = text;
    const wasVisible = visible;
    if (overlayEl.style.display !== 'flex') overlayEl.style.display = 'flex';
    visible = true;
    lastVisibleReason = reason;
    if (!wasVisible) logOverlayTransition('show', reason);
}

export function hide() {
    if (!overlayEl) return;
    const wasVisible = visible;
    if (overlayEl.style.display !== 'none') overlayEl.style.display = 'none';
    visible = false;
    if (wasVisible) logOverlayTransition('hide', lastVisibleReason);
    lastVisibleReason = null;
}

/** Сброс таймера потери лица (например, при старте tracking test). */
export function resetFaceLostTimer() {
    faceLostSince = null;
    acceptableFrameStreak = 0;
    lastAcceptableFrameAt = null;
    clearHideDebounce();
}

/**
 * Текущий кадр приемлем для overlay-гейта (не путать с session-cumulative qcScore).
 */
export function isCurrentFrameAcceptable(precheckResult) {
    if (!isCaptureFrameFresh(precheckResult)) return false;
    const pr = precheckResult;
    if (!pr.face || pr.face.detected !== true) return false;
    return !isFaceFramingRejected(pr.face.status)
        && isCapturePoseAcceptable(pr.pose) && isCaptureIlluminationAcceptable(pr.illumination);
}

export function isVisible() {
    return visible;
}

/**
 * Обновить состояние overlay по текущим метрикам и результату кадра.
 * Вызывать из цикла анализа (experimental_task / tests).
 *
 * @param {Object} metrics - результат getCurrentMetrics() QCMetrics
 * @param {Object} [precheckResult] - результат analyzeFrame (face.detected и т.д.)
 */
export function updateFromMetrics(metrics, precheckResult) {
    const now = Date.now();
    const faceDetected = precheckResult?.face?.detected === true;

    if (!faceDetected) {
        acceptableFrameStreak = 0;
        clearHideDebounce();
        if (faceLostSince == null) faceLostSince = now;
        const lostSec = (now - faceLostSince) / 1000;
        if (lostSec >= config.faceLostSec) {
            show('face_lost');
            return;
        }
    } else {
        faceLostSince = null;
    }

    const qcScore = metrics?.qcScore;
    if (typeof qcScore === 'number' && qcScore < config.qcScoreThreshold) {
        // Session-cumulative qcScore может оставаться низким после калибровки,
        // даже когда текущий кадр уже нормальный — не «залипаем» на overlay.
        if (!isCurrentFrameAcceptable(precheckResult)) {
            acceptableFrameStreak = 0;
            clearHideDebounce();
            const illumOk = isCaptureIlluminationAcceptable(precheckResult?.illumination);
            show(illumOk ? 'low_qc' : 'low_light');
            return;
        }
    }

    if (!isCurrentFrameAcceptable(precheckResult)) {
        acceptableFrameStreak = 0;
        clearHideDebounce();
        return;
    }

    acceptableFrameStreak += 1;
    lastAcceptableFrameAt = precheckResult.wallTimestamp ?? now;
    if (!visible) {
        clearHideDebounce();
        return;
    }
    if (acceptableFrameStreak < ACCEPTABLE_STREAK_TO_HIDE) return;
    if (hideDebounceTimer) return;
    hideDebounceTimer = setTimeout(() => {
        hideDebounceTimer = null;
        if (acceptableFrameStreak >= ACCEPTABLE_STREAK_TO_HIDE && lastAcceptableFrameAt != null
            && Date.now() - lastAcceptableFrameAt <= MAX_RECOVERY_FRAME_AGE_MS) hide();
    }, HIDE_DEBOUNCE_MS);
}

export function getConfig() {
    return { ...config };
}

export function shouldAutoPause() {
    return false;
}

/**
 * Compatibility API. QC warnings cannot enable automatic stimulus pauses.
 * @param {boolean} enabled
 */
export function setAutoPauseStimulus(enabled) {
    config = { ...config, autoPauseStimulus: false };
}

// Глобальный доступ из других модулей (без прямого импорта),
// чтобы можно было гарантированно скрывать оверлей при выходе в меню/хаб.
if (typeof window !== 'undefined') {
    window.qcPauseOverlay = {
        show,
        hide,
        isVisible,
        isCurrentFrameAcceptable,
        updateFromMetrics,
        resetFaceLostTimer,
        getConfig,
        shouldAutoPause,
        setAutoPauseStimulus
    };
}
