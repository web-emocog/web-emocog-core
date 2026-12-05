/**
 * PreCheck Analyzer Thresholds
 * 
 * Engineering capture-condition limits; not a certification of signal accuracy.
 * 
 * @module precheck-analyzer/thresholds
 */

/**
 * Пороги освещения
 */
export const ILLUMINATION_THRESHOLDS = {
    tooDark: 55,
    tooBright: 205,
    maxRegionalRatio: 1.45,
    maxSideDifference: 0.15,
    maxClippedFraction: 0.02,
    brightPixelThreshold: 251,
    minEyeToCheekRatio: 0.70,
    minRegionalPixels: 12,
    sampleStep: 3
};

/**
 * Пороги для лица
 */
export const FACE_THRESHOLDS = {
    minSize: 1.5,      // % от кадра; дополнительно проверяется высота лица
    maxSize: 72,       // % от кадра (чуть выше — комфортная дистанция + предчек)
    minConfidence: 0.5,
    validZone: {
        minX: 0.15,
        maxX: 0.85,
        minY: 0.10,
        maxY: 0.90
    }
};

/**
 * Пороги для позы головы
 */
export const POSE_THRESHOLDS = {
    maxYaw: 8,
    maxPitch: 8,
    maxRoll: 6,
    stabilityThreshold: 0.05,
    stabilityWindow: 500,  // ms
    // Пороги для центрирования глаз
    eyesCenterMaxDeviation: 0.10,
    eyesCenterOptimalDeviation: 0.06
};

/**
 * Пороги для глаз
 */
export const EYES_THRESHOLDS = {
    earThreshold: 0.2,    // Eye Aspect Ratio
    minOpenRatio: 0.25
};

/**
 * Размер истории для анализа стабильности
 */
export const HISTORY_SIZE = 15;

/**
 * Создание объекта порогов с пользовательскими значениями
 * @param {Object} options - пользовательские пороги
 * @returns {Object} объединённые пороги
 */
export function createThresholds(options = {}) {
    return {
        illumination: {
            ...ILLUMINATION_THRESHOLDS,
            tooDark: options.illuminationTooDark ?? ILLUMINATION_THRESHOLDS.tooDark,
            tooBright: options.illuminationTooBright ?? ILLUMINATION_THRESHOLDS.tooBright
        },
        face: {
            minSize: options.faceMinSize ?? FACE_THRESHOLDS.minSize,
            maxSize: options.faceMaxSize ?? FACE_THRESHOLDS.maxSize,
            minConfidence: FACE_THRESHOLDS.minConfidence,
            validZone: { ...FACE_THRESHOLDS.validZone }
        },
        pose: {
            maxYaw: options.maxYaw ?? POSE_THRESHOLDS.maxYaw,
            maxPitch: options.maxPitch ?? POSE_THRESHOLDS.maxPitch,
            maxRoll: options.maxRoll ?? POSE_THRESHOLDS.maxRoll,
            stabilityThreshold: POSE_THRESHOLDS.stabilityThreshold,
            stabilityWindow: POSE_THRESHOLDS.stabilityWindow,
            eyesCenterMaxDeviation: POSE_THRESHOLDS.eyesCenterMaxDeviation,
            eyesCenterOptimalDeviation: POSE_THRESHOLDS.eyesCenterOptimalDeviation
        },
        eyes: { ...EYES_THRESHOLDS }
    };
}
