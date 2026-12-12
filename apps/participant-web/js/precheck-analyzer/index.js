/**
 * PreCheck Analyzer Module - Entry Point
 * 
 * @module precheck-analyzer
 */

export { default, PrecheckAnalyzer } from './PrecheckAnalyzer.js?v=20261210-delivery-boundary1&atlas=1';
export { LANDMARKS, MIN_LANDMARKS_FULL, MIN_LANDMARKS_BASIC } from './constants.js';
export { 
    ILLUMINATION_THRESHOLDS, FACE_THRESHOLDS, POSE_THRESHOLDS, 
    EYES_THRESHOLDS, HISTORY_SIZE, createThresholds 
} from './thresholds.js?v=20261210-delivery-boundary1';
export { analyzeIllumination, analyzeContrast } from './illumination.js?v=20261210-delivery-boundary1';
export { parseFaceResults, extractBlendShapes } from './face-parser.js?v=20261210-delivery-boundary1&atlas=1';
export { analyzePose, checkStability, checkEyesCentering, addToHistory } from './pose-analyzer.js?v=20261210-delivery-boundary1';
export { analyzeEyes, calculateEAR, getIrisPosition, estimateGazeDirection } from './eyes-analyzer.js?v=20261210-delivery-boundary1';
export { analyzeMouth } from './mouth-analyzer.js?v=20261210-delivery-boundary1';

// Рекомендации (отдельный модуль согласно архитектуре)
export { getRecommendations, checkReadiness, getMainRecommendation, PRIORITY, CATEGORY } from './recommendations.js?v=20261204-capacity1';
