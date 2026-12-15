import vm from 'node:vm';
import { FrameLatency, assessFrameHeadroom } from '../../../participant-web/js/session-runtime/frame-latency.mjs';
import { FrameScheduling } from '../../../participant-web/js/session-runtime/frame-scheduling.mjs';
import { resolveSignalProfile, frameBudget } from '../../../participant-web/js/session-runtime/protocol-profile.mjs';
import { observeVideoFrames } from '../../../participant-web/js/session-runtime/video-frames.mjs';
import { ContinuousBpmCollector } from '../../../participant-web/js/session-runtime/continuous-bpm.js';
import { SessionQualityDetector } from '../../../participant-web/js/session-runtime/quality-detector.mjs';
import { NeutralCalibration } from '../../../participant-web/js/emotion/neutral-calibration.mjs';
import * as emotion from '../../../participant-web/js/emotion-stub-new.js?v=20261112-emotion2';
import { extractEyeSignalSample } from '../../../participant-web/js/web-page/eye-signal.js';
import { MultimodalSessionCollector } from '../../../participant-web/js/multimodal/session-collector.js';
import { validTimeFrameReasons } from '../../../participant-web/js/session-runtime/passive-valid-time.mjs';
import { DEFAULT_PHYSIOLOGY_METHODS } from '../../../shared/physiology-methods.mjs';
import { predictParticipantFrame } from '../../../participant-web/js/gaze-tracker/participant-gaze-models.mjs';

const BASE = 1900000000000;
function mesh() {
    const points = Array.from({ length: 478 }, () => ({ x: .5, y: .5, z: 0 }));
    const positions = { 234: [.3, .5], 454: [.7, .5], 10: [.5, .25], 152: [.5, .75],
        33: [.42, .42], 133: [.46, .42], 362: [.54, .42], 263: [.58, .42],
        159: [.42, .40], 145: [.42, .44], 386: [.58, .40], 374: [.58, .44],
        61: [.44, .62], 291: [.56, .62], 13: [.5, .61], 14: [.5, .63], 0: [.5, .60],
        17: [.5, .65], 1: [.5, .55], 107: [.44, .37], 336: [.56, .37],
        70: [.38, .37], 300: [.62, .37], 117: [.38, .52], 346: [.62, .52],
        203: [.47, .57], 423: [.53, .57], 127: [.35, .65], 356: [.65, .65] };
    for (const [id, [x, y]] of Object.entries(positions)) points[id] = { x, y, z: 0 };
    return points;
}

// Routing/publication regression fixture, NOT model inference or sensor accuracy.
// Model adapters are controlled; the orchestrator, emotion/eye/multimodal code,
// quality detector, physiology collector and publication gates are real.
export async function frameCoverage(source, { profile = 'protocol_signals.v2', fps = 30,
    durationMs = 60000, latencyMs = 5, interruptions = false, shorterMinimums = false, segmentationAt } = {}) {
    let now = 0, sequence = 0, callback, peak = 0, pending = 0;
    const timers = new Map(), rows = { gaze: [], eyes: [], quality: [], physiology: [], engine: [], body: [], segment: [], validTime: [] };
    const setTimeout = (fn, delay = 0) => { const id = ++sequence; timers.set(id, { fn, at: now + delay + 1 }); return id; };
    const clearTimeout = id => timers.delete(id);
    const capturedPixels = { width: 2, height: 2, data: new Uint8ClampedArray(16) };
    const points = mesh();
    const definition = { settings: { signalProfileId: profile } };
    const state = { sessionData: { ids: { session: 'synthetic-coverage' }, events: [], tech: { cameraFPS: fps } },
        runtime: { currentPhase: 'cognitive_stimulus', taskContext: { blockId: 'fixture' }, invitationProtocolDefinition: definition } };
    const clock = { now: ({ performanceNowMs } = {}) => ({ sessionTimeMs: performanceNowMs ?? now, wallTimeMs: BASE + (performanceNowMs ?? now) }),
        snapshot: () => ({ schemaVersion: 'synthetic_clock.v1' }) };
    const multimodal = new MultimodalSessionCollector({ state, clock, bodyEnabled: true }); multimodal.start();
    state.runtime.localAnalyzer = { async analyzeFrame() {
        const stamp = now, missing = interruptions && stamp >= 20000 && stamp < 22000;
        peak = Math.max(peak, ++pending); await new Promise(resolve => setTimeout(resolve, latencyMs)); pending--;
        return { timestamp: stamp, wallTimestamp: BASE + stamp, landmarks: missing ? [] : points,
            face: { detected: !missing, confidence: 1 }, frameSize: { width: 2, height: 2 },
            pose: { yaw: 0, pitch: 0, roll: 0, isTilted: false, status: 'stable' },
            illumination: { value: 100, status: 'optimal' },
            eyes: missing ? {} : { left: { ear: .3, iris: { radius: .01 } }, right: { ear: .3, iris: { radius: .01 } } } };
    } };
    state.runtime.faceSegmenter = { async segmentFrame(_source, _points, stamp) {
        rows.segment.push(stamp);
        return segmentationAt ? segmentationAt(stamp) : { isComplete: true, faceVisibility: { isComplete: true } };
    } };
    state.runtime.gazeTracker = { isCalibrated: () => true, updateScreenSize() {},
        predict: (_points, context) => ({ timestamp: context.timestamp, correctedX: 500, correctedY: 400,
            valid: _points.length >= 468, onScreen: true, confidence: 1 }) };
    state.runtime.qcMetrics = { isRunning: () => true,
        processFrame: frame => rows.quality.push([frame.timestamp, frame.face.detected]),
        getCurrentMetrics: () => ({ analysisFps: fps, cameraFps: fps }) };
    const issues = [];
    const controller = { featureFlags: { bodyMovement: true }, sessionClock: clock,
        setModuleStatus() {}, resolveIssue() {}, reportIssue: issue => issues.push(issue.code),
        captureMultimodalFrame: input => multimodal.captureFrame(input),
        recordPhysiologyFrame: (stamp, sample, _config, allowed) => rows.physiology.push([stamp, allowed,
            sample?.published === true, sample?.bpm ?? null, sample?.respRate ?? null]) };
    const video = { readyState: 4, videoWidth: 2, videoHeight: 2, srcObject: { getVideoTracks: () => [] },
        requestVideoFrameCallback(fn) { callback = fn; return 1; }, cancelVideoFrameCallback() { callback = null; } };
    class FixtureEngine {
        constructor(cfg = {}) { this.cfg = cfg; this.last = -Infinity; }
        update({ timestampMs, imageData, landmarks }) {
            if (imageData !== capturedPixels || landmarks.length < 468) throw Error('fixture_input_changed');
            rows.engine.push(timestampMs);
            if (timestampMs - this.last < 1000) return null;
            this.last = timestampMs;
            return { published: true, bpmPublished: 72, confidence: .95, publishReason: 'ok',
                features: { respRate: 14, respConf: .9, respPublished: true } };
        }
    }
    class BodyAdapter {
        constructor() { this.enabled = true; this.ready = true; }
        start() { return Promise.resolve(true); }
        process(_pixels, stamp) { rows.body.push(stamp); return Promise.resolve({ valid: true, confidence: 1, movementVelocity: 0 }); }
        stop() { return { sampleCount: rows.body.length }; }
    }
    const context = vm.createContext({ performance: { now: () => now },
        Date: class extends Date { static now() { return BASE + now; } }, setTimeout, clearTimeout,
        window: { handleGazeUpdate: sample => rows.gaze.push([sample?.timestamp, sample?.valid === true]),
            handleEyeSignalUpdate: sample => rows.eyes.push(sample) },
        ...emotion, FrameLatency, FrameScheduling, assessFrameHeadroom, resolveSignalProfile, frameBudget,
        // The golden compares legacy accepted channels; the new pair has its own integration tests.
        ACTIVE_PHYSIOLOGY_METHODS: DEFAULT_PHYSIOLOGY_METHODS,
        observeVideoFrames, ContinuousBpmCollector, ContinuousBodyPoseCollector: BodyAdapter, SessionQualityDetector,
        NeutralCalibration, extractEyeSignalSample, predictParticipantFrame, validTimeFrameReasons, ERROR_KINDS: { TECHNICAL: 'technical' },
        getFramePixels: () => capturedPixels, updateHeadPoseGuide() {}, updateQcOverlay() {},
        getContentViewport: () => ({ width: 1000, height: 800, offsetLeft: 0, offsetTop: 0 }) });
    vm.runInContext(source.replace(/^import[\s\S]*?;\n/gm, '').replace('export class SessionFramePipeline', 'class SessionFramePipeline')
        + '\nglobalThis.Subject = SessionFramePipeline;', context);
    const pipeline = new context.Subject({ state, video, controller });
    // Pin historical windows for the routing golden; test the requested minima separately.
    Object.assign(pipeline.bpm, { ready: true, context: {}, engine: new FixtureEngine({ windowSec: 10,
        minWindowSec: shorterMinimums ? 5 : 10,
        respiration: { windowSec: 20, minWindowSec: shorterMinimums ? 10 : 20 } }), start: async () => true });
    // Controlled valid-time pause still uses the real collector's segment reset,
    // fresh-window warmup and independent heart/respiration publication rules.
    if (interruptions) state.runtime.validTimeTrial = { observe: (stamp, reasons) => rows.validTime.push([stamp, reasons]), context: () => ({
        allowed: !(now >= 20000 && now < 22000), segmentStartMs: now >= 22000 ? 22000 : 0 }) };
    await pipeline.start(); pipeline.neutralCalibration?.begin(0);
    const delivered = Math.floor(durationMs * fps / 1000);
    for (let i = 1; i <= delivered; i++) timers.set(++sequence,
        { at: i * 1000 / fps, fn: () => callback?.(now, { presentedFrames: i }) });
    let steps = 0;
    while (timers.size) {
        if (++steps > 200000) throw Error('fixture_timer_loop');
        const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (next.at > durationMs + latencyMs + 100) break;
        timers.delete(id); now = next.at; next.fn();
        for (let i = 0; i < 16; i++) await Promise.resolve();
    }
    const physiology = pipeline.bpm.snapshot();
    pipeline.stop(); multimodal.stop();
    return { profile, fps, delivered, frames: pipeline.diagnostics.frames, peak,
        timersRemaining: timers.size, issues, rows,
        emotionSamples: state.sessionData.emotionSamples?.length || 0,
        emotionValidFrames: pipeline.diagnostics.emotionValidFrames,
        neutral: state.runtime.emotionCalibration?.status || 'automatic',
        multimodal: { ...multimodal.accumulator },
        physiology: { samples: physiology.sampleCount, heart: physiology.validSampleCount,
            respiration: physiology.validRespSampleCount, rejected: physiology.rejectedSampleCount } };
}
