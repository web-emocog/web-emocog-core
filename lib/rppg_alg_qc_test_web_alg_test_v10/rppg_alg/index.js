// Оптимизированный rPPG алгоритм — единая версия (SAFE)
export { RppgEngine } from "./RppgEngine.js?v=20261204-capacity1";
export { DEFAULTS } from "./config.js?v=20261204-capacity1";
export { MotionRespirationEstimator, MOTION_RESPIRATION_METHOD_VERSION } from "./signal/respiration-motion.js?v=20261204-capacity1";
export { SessionReporter } from "./session/SessionReporter.js?v=20261204-capacity1";
export {
  getVideoFrameStub,
  getLandmarksStub,
  sendSessionJsonStub,
} from "./integration/io_stubs.js";
