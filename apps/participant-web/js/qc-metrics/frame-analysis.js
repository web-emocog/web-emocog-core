/**
 * Frame Analysis
 * 
 * Анализ кадров и обновление счётчиков
 * 
 * @module qc-metrics/frame-analysis
 */
import { isCapturePoseAcceptable, isCaptureIlluminationAcceptable } from '../precheck-status.mjs?v=20261204-capacity1';
import { isFaceFramingRejected } from '../session-runtime/face-position-warning.mjs?v=20261204-capacity1';

/**
 * Создание счётчиков инструментов
 */
export function createInstrumentCounters() {
    return {
        totalFrames: 0,
        faceVisible: 0,
        faceOk: 0,
        poseOk: 0,
        illuminationOk: 0,
        eyesOpen: 0,
        occlusionDetected: 0,
        gazeValid: 0,
        gazeOnScreen: 0,
        gazeTotal: 0, // общее число кадров когда был вызван addGazePoint
        lowFpsFrames: 0,
        consecutiveLowFpsMs: 0,
        maxConsecutiveLowFpsMs: 0,
        totalLowFpsMs: 0
    };
}

/**
 * Вычисление флагов кадра из данных precheck
 * 
 * @param {Object} precheckResult - результат PrecheckAnalyzer
 * @param {Object} segmenterResult - результат FaceSegmenter (опционально)
 * @returns {Object} флаги кадра
 */
export function hasRegionalFaceOcclusion(segmenterResult) {
    if (!segmenterResult?.faceVisibility) return false;
    const issues = [segmenterResult.issues, segmenterResult.faceVisibility.issues]
        .filter(Array.isArray).flat();
    // A global body-skin mask can include neck/skin or glasses; it is not proof
    // of a hand covering a facial region.
    return issues.some(issue => typeof issue === 'string' && issue.includes('hand_occluded'));
}

export function computeFrameFlags(precheckResult, segmenterResult = null) {
    const flags = {
        faceVisible: false,
        faceOk: false,
        poseOk: false,
        illuminationOk: false,
        eyesOpen: false,
        occlusionDetected: false
    };
    
    if (!precheckResult) return flags;
    
    const isOccluded = hasRegionalFaceOcclusion(segmenterResult);
    
    flags.occlusionDetected = isOccluded;
    
    // === Face detection ===
    if (precheckResult.face) {
        const faceDetected = precheckResult.face.detected === true;
        const faceStatus = precheckResult.face.status;
        
        // faceVisible НЕ зависит от окклюзии - лицо может быть видно даже с частичной окклюзией
        flags.faceVisible = faceDetected;
        // faceOk учитывает окклюзию
        flags.faceOk = faceDetected && !isOccluded && !isFaceFramingRejected(faceStatus);
    }
    
    // === Pose (LEGACY-compatible) ===
    if (precheckResult.pose) {
        flags.poseOk = isCapturePoseAcceptable(precheckResult.pose);
    }
    
    // === Illumination ===
    if (precheckResult.illumination) {
        flags.illuminationOk = isCaptureIlluminationAcceptable(precheckResult.illumination);
    }
    
    // === Eyes ===
    if (precheckResult.eyes) {
        const eyesBothOpen = precheckResult.eyes.bothOpen ?? 
            ((precheckResult.eyes.left?.open ?? true) && (precheckResult.eyes.right?.open ?? true));
        flags.eyesOpen = !!eyesBothOpen;
    }
    
    return flags;
}

/**
 * Обновление счётчиков инструментов
 *
 * ИСПРАВЛЕНО: gazeValid и gazeOnScreen НЕ считаем здесь.
 * Они инкрементируются только в addGazePoint() (см. gaze-tracking.js / QCMetrics.js),
 * чтобы знаменатель gazeTotal соответствовал числителю gazeValid.
 * Иначе при разной частоте processFrame и addGazePoint проценты могут быть >100%.
 *
 * @param {Object} counters - текущие счётчики
 * @param {Object} flags - флаги кадра
 * @param {Object} gazeState - состояние gaze (НЕ используется для gazeValid/gazeOnScreen)
 * @param {boolean} isLowFps - низкий FPS
 * @param {number} deltaMs - время с предыдущего кадра
 * @returns {Object} обновлённые счётчики
 */
export function updateInstrumentCounters(counters, flags, gazeState, isLowFps, deltaMs) {
    const newCounters = { ...counters };

    newCounters.totalFrames++;

    if (flags.faceVisible) newCounters.faceVisible++;
    if (flags.faceOk) newCounters.faceOk++;
    if (flags.poseOk) newCounters.poseOk++;
    if (flags.illuminationOk) newCounters.illuminationOk++;
    if (flags.eyesOpen) newCounters.eyesOpen++;
    if (flags.occlusionDetected) newCounters.occlusionDetected++;

    // FPS tracking
    if (isLowFps) {
        newCounters.lowFpsFrames++;
        newCounters.consecutiveLowFpsMs += deltaMs;
        newCounters.totalLowFpsMs += deltaMs;
        newCounters.maxConsecutiveLowFpsMs = Math.max(
            newCounters.maxConsecutiveLowFpsMs,
            newCounters.consecutiveLowFpsMs
        );
    } else {
        newCounters.consecutiveLowFpsMs = 0;
    }

    return newCounters;
}

/**
 * Расчёт процентов из счётчиков
 * 
 * ИСПРАВЛЕНО: gazeValidPct считается от gazeTotal (сколько раз вызывали addGazePoint),
 * а не от totalFrames. gazeOnScreenPct считается от gazeValid.
 * 
 * @param {Object} counters - счётчики
 * @returns {Object} проценты
 */
export function computePercentages(counters) {
    const total = counters.totalFrames || 1;
    // gazeTotal = количество вызовов addGazePoint; gazeValid = из них валидных
    const gazeTotal = counters.gazeTotal || 0;
    const gazeValid = counters.gazeValid || 0;
    
    return {
        faceVisiblePct: (counters.faceVisible / total) * 100,
        faceOkPct: (counters.faceOk / total) * 100,
        poseOkPct: (counters.poseOk / total) * 100,
        illuminationOkPct: (counters.illuminationOk / total) * 100,
        eyesOpenPct: (counters.eyesOpen / total) * 100,
        occlusionPct: (counters.occlusionDetected / total) * 100,
        // gazeValidPct = gazeValid / gazeTotal (только от вызовов addGazePoint)
        gazeValidPct: gazeTotal > 0 ? (gazeValid / gazeTotal) * 100 : 0,
        // gazeOnScreenPct считается от валидных точек взгляда
        gazeOnScreenPct: gazeValid > 0 ? (counters.gazeOnScreen / gazeValid) * 100 : 0,
        lowFpsPct: (counters.lowFpsFrames / total) * 100
    };
}
