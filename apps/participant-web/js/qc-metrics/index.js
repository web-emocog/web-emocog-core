/**
 * QC Metrics Module - Entry Point
 *
 * @module qc-metrics
 */

export { default, QCMetrics } from './QCMetrics.js?v=20261210-delivery-boundary1';
export { DEFAULT_THRESHOLDS, VIDEO_ELEMENT_IDS, QC_WEIGHTS, QC_PENALTIES, createThresholds } from './constants.js';
export { clamp01, round1, round3, median, percentile, average, stdDev } from './helpers.js';
export { VideoFpsMonitor } from './fps-monitor.js?v=20261204-capacity1';
export {
    createGazeState, addGazePoint,
    inferOnScreenFromPoseAndGaze, accumulateGazeTime
} from './gaze-tracking.js';
export {
    createInstrumentCounters, computeFrameFlags,
    updateInstrumentCounters, computePercentages
} from './frame-analysis.js?v=20261210-delivery-boundary1';
export {
    createValidationState, setValidationData,
    getValidationMetrics, isGazeInAOI,
    createTrackingDeviationState, setTrackingDeviationData, getTrackingDeviationMetrics
} from './validation.js';
export { computeQcScore, getCurrentMetrics, getSummary } from './metrics-calculator.js?v=20261210-delivery-boundary1';
