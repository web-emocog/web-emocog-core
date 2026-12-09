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

export const PARTICIPANT_ILLUMINATION_THRESHOLDS = Object.freeze({ tooDark: 30, tooBright: 220 });

/**
 * Пороги для лица
 */
export const FACE_THRESHOLDS = {
    minSize: 5,        // % от кадра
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
    maxYaw: 10,
    maxPitch: 10,
    maxRoll: 8,
    stabilityThreshold: 0.05,
    stabilityAngleStd: 3,
    stabilityPositionStd: 0.03,
    stabilityWindow: 500,  // ms
    // Пороги для центрирования глаз
    eyesCenterMaxDeviation: 0.15,
    eyesCenterOptimalDeviation: 0.08
};

export const DIAGNOSTIC_POSE_THRESHOLDS = Object.freeze({
    ...POSE_THRESHOLDS,
    maxYaw: 8, maxPitch: 8, maxRoll: 6,
    stabilityAngleStd: 2, stabilityPositionStd: 0.02,
    eyesCenterMaxDeviation: 0.10, eyesCenterOptimalDeviation: 0.06
});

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
    const strict = options.strictCaptureDiagnostics === true;
    const light = strict ? ILLUMINATION_THRESHOLDS : PARTICIPANT_ILLUMINATION_THRESHOLDS;
    const pose = strict ? DIAGNOSTIC_POSE_THRESHOLDS : POSE_THRESHOLDS;
    return {
        illumination: {
            ...light,
            tooDark: options.illuminationTooDark ?? light.tooDark,
            tooBright: options.illuminationTooBright ?? light.tooBright
        },
        face: {
            minSize: options.faceMinSize ?? (strict ? 1.5 : FACE_THRESHOLDS.minSize),
            maxSize: options.faceMaxSize ?? FACE_THRESHOLDS.maxSize,
            minConfidence: FACE_THRESHOLDS.minConfidence,
            validZone: { ...FACE_THRESHOLDS.validZone }
        },
        pose: {
            ...pose,
            maxYaw: options.maxYaw ?? pose.maxYaw,
            maxPitch: options.maxPitch ?? pose.maxPitch,
            maxRoll: options.maxRoll ?? pose.maxRoll
        },
        eyes: { ...EYES_THRESHOLDS }
    };
}
