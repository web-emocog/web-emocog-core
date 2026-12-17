import { isCaptureFrameFresh, precheckContourStatus, PRECHECK_FRAMING_LIMITS } from '../precheck-status.mjs?v=20261214-return3';
import { facePositionWarningDeviation } from '../session-runtime/face-position-warning.mjs?v=20261209-pre-dec04-checks1';
import { outlineBox } from './head-alignment.mjs?v=20261216-oval1';

const IDEAL_REFERENCE = Object.freeze({
    centerX: 0.5,
    centerY: 0.5,
    width: PRECHECK_FRAMING_LIMITS.guideWidth,
    height: PRECHECK_FRAMING_LIMITS.guideHeight,
    yaw: 0,
    pitch: 0,
    roll: 0
});

const FIXED_GUIDE_MODES = new Set(['calibration', 'instruction', 'paused', 'locked']);
const POSE_KEYS = ['centerX', 'centerY', 'width', 'height', 'yaw', 'pitch', 'roll'];

let referencePose = null;
let lastPose = null;
let guideMode = 'hidden';
let precheckStatus = 'pending';
let paintedPrecheckCanvas = null;

function normalizeFrame(frame) {
    const bbox = outlineBox(frame?.landmarks) ?? frame?.face?.bbox;
    if (!isCaptureFrameFresh(frame) || frame.face?.detected !== true || !bbox || frame.pose?.status === 'unknown'
        || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bbox[key]))
        || !['yaw', 'pitch', 'roll'].every(key => Number.isFinite(frame?.pose?.[key]))) return null;
    const width = bbox.width;
    const height = bbox.height;
    if (!(width > 0) || !(height > 0)) return null;
    return {
        // The participant preview is mirrored, so the overlay must be mirrored too.
        centerX: 1 - bbox.x - width / 2,
        centerY: bbox.y + height / 2,
        width,
        height,
        yaw: frame.pose.yaw,
        pitch: frame.pose.pitch,
        roll: frame.pose.roll
    };
}

function smoothPose(current) {
    if (!current) return null;
    if (!lastPose) return { ...current };
    const next = {};
    for (const key of POSE_KEYS) {
        const alpha = ['yaw', 'pitch', 'roll'].includes(key) ? 0.34 : 0.24;
        next[key] = lastPose[key] + alpha * (current[key] - lastPose[key]);
    }
    return next;
}

function deviation(current, reference) {
    return facePositionWarningDeviation(current, reference);
}

function prepareCanvas(canvas) {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const cssWidth = Math.max(1, Math.round(rect.width || canvas.width || 160));
    const cssHeight = Math.max(1, Math.round(rect.height || canvas.height || 112));
    const pixelRatio = Math.min(2, globalThis.devicePixelRatio || 1);
    const targetWidth = Math.round(cssWidth * pixelRatio);
    const targetHeight = Math.round(cssHeight * pixelRatio);
    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
        canvas.width = targetWidth;
        canvas.height = targetHeight;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    return { ctx, width: cssWidth, height: cssHeight };
}

function drawContour(ctx, pose, width, height, options) {
    const cx = pose.centerX * width;
    const cy = pose.centerY * height;
    const rx = Math.max(14, pose.width * width * 0.5);
    const ry = Math.max(20, pose.height * height * 0.5);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate((-pose.roll * Math.PI) / 180);
    ctx.strokeStyle = options.color;
    ctx.lineWidth = options.lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.setLineDash(options.dashed ? [6, 6] : []);

    // A restrained head silhouette communicates translation, scale and roll.
    ctx.beginPath();
    ctx.moveTo(-rx * 0.55, -ry * 0.92);
    ctx.bezierCurveTo(-rx, -ry * 0.64, -rx, ry * 0.48, -rx * 0.46, ry * 0.9);
    ctx.bezierCurveTo(-rx * 0.16, ry * 1.05, rx * 0.16, ry * 1.05, rx * 0.46, ry * 0.9);
    ctx.bezierCurveTo(rx, ry * 0.48, rx, -ry * 0.64, rx * 0.55, -ry * 0.92);
    ctx.bezierCurveTo(rx * 0.2, -ry * 1.04, -rx * 0.2, -ry * 1.04, -rx * 0.55, -ry * 0.92);
    ctx.stroke();
    ctx.restore();
}

function statusColor(current, reference) {
    const currentDeviation = deviation(current, reference);
    if (currentDeviation.status === 'aligned') return '#22d3ee';
    if (currentDeviation.status === 'near') return '#f59e0b';
    return '#ef4444';
}

function drawFixedGuide(canvas, current) {
    const prepared = prepareCanvas(canvas);
    if (!prepared) return;
    const { ctx, width, height } = prepared;
    const reference = referencePose || IDEAL_REFERENCE;
    drawContour(ctx, reference, width, height, {
        color: 'rgba(74, 222, 128, 0.78)',
        lineWidth: 1.5,
        dashed: true
    });
    if (current) {
        drawContour(ctx, current, width, height, {
            color: statusColor(current, reference),
            lineWidth: 2.25,
            dashed: false
        });
    }
}

function drawPrecheckOverlay(canvas, current) {
    if (paintedPrecheckCanvas && paintedPrecheckCanvas !== canvas) clearPrecheckOverlay();
    const prepared = prepareCanvas(canvas);
    if (!prepared) return;
    paintedPrecheckCanvas = canvas;
    const { ctx, width, height } = prepared;
    canvas.dataset.precheckStatus = precheckStatus;
    const video = document.getElementById('precheckVideo');
    const videoWidth = video?.videoWidth || width;
    const videoHeight = video?.videoHeight || height;
    const fit = video && typeof getComputedStyle === 'function' ? getComputedStyle(video).objectFit : 'cover';
    const scale = (fit === 'contain' ? Math.min : Math.max)(width / videoWidth, height / videoHeight);
    const renderedWidth = videoWidth * scale;
    const renderedHeight = videoHeight * scale;
    ctx.save();
    // Keep source-space contours aligned with either letterboxing or legacy cover.
    ctx.translate((width - renderedWidth) / 2, (height - renderedHeight) / 2);
    if (referencePose) {
        drawContour(ctx, referencePose, renderedWidth, renderedHeight, {
            color: 'rgba(74, 222, 128, 0.72)',
            lineWidth: 2,
            dashed: true
        });
    }
    if (current) {
        drawContour(ctx, current, renderedWidth, renderedHeight, {
            color: precheckStatus === 'passed' ? '#22d3ee' : (precheckStatus === 'failed' ? '#ef4444' : '#f59e0b'),
            lineWidth: 3,
            dashed: false
        });
    }
    ctx.restore();
}

function clearPrecheckOverlay(force = false) {
    // Once cleared on mode exit, a hidden preview needs no per-frame canvas work.
    const canvas = paintedPrecheckCanvas || (force ? document.getElementById('overlayCanvas') : null);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
    paintedPrecheckCanvas = null;
}

function ensureCalibrationGuide() {
    let root = document.getElementById('calibrationHeadPoseGuide');
    if (root) return root;
    root = document.createElement('div');
    root.id = 'calibrationHeadPoseGuide';
    root.className = 'calibration-head-pose-guide';
    root.dataset.corner = 'bottom-right';
    root.setAttribute('aria-hidden', 'true');
    root.innerHTML = '<canvas id="calibrationHeadPoseCanvas"></canvas>';
    document.body.appendChild(root);
    return root;
}

function renderCurrentMode() {
    const currentDeviation = referencePose
        ? deviation(lastPose, referencePose)
        : { status: 'missing' };
    const fixedVisible = FIXED_GUIDE_MODES.has(guideMode)
        && !document.getElementById('wecogHeadGuide')
        && Boolean(referencePose)
        && currentDeviation.status !== 'aligned';
    if (fixedVisible) {
        const root = ensureCalibrationGuide();
        if (!root.classList.contains('active')) root.classList.add('active');
        drawFixedGuide(document.getElementById('calibrationHeadPoseCanvas'), lastPose);
    } else {
        const root = document.getElementById('calibrationHeadPoseGuide');
        if (root?.classList.contains('active')) root.classList.remove('active');
    }
    if (guideMode === 'precheck') {
        drawPrecheckOverlay(document.getElementById('overlayCanvas'), lastPose);
    } else {
        clearPrecheckOverlay();
    }
}

export function updateHeadPoseGuide(frame) {
    precheckStatus = precheckContourStatus(frame);
    const normalized = normalizeFrame(frame);
    lastPose = normalized ? smoothPose(normalized) : null;
    renderCurrentMode();
    return getHeadPoseGuideSnapshot();
}

export function captureHeadPoseReference(frame, stableFrames = []) {
    const normalized = normalizeFrame(frame);
    if (!normalized) return null;
    const poses = stableFrames.slice(-5).map(normalizeFrame).filter(Boolean);
    referencePose = poses.length >= 3 ? Object.fromEntries(POSE_KEYS.map(key => {
        const values = poses.map(pose => pose[key]).sort((a, b) => a - b);
        const i = Math.floor(values.length / 2);
        return [key, values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2];
    })) : { ...normalized };
    lastPose = { ...referencePose };
    renderCurrentMode();
    return { ...referencePose };
}

// Instruction/pause hints should point to the active model, not to the earlier precheck.
// The original precheck snapshot stays unchanged in the session.
export function useCalibrationPose(pose) {
    referencePose = pose ? { centerX: pose.x, centerY: pose.y, width: pose.w, height: pose.h,
        yaw: pose.yaw, pitch: pose.pitch, roll: pose.roll } : null;
    renderCurrentMode();
}

export function resetHeadPoseReference() {
    referencePose = null;
    lastPose = null;
    guideMode = 'hidden';
    precheckStatus = 'pending';
    clearPrecheckOverlay(true);
    document.getElementById('calibrationHeadPoseGuide')?.classList.remove('active');
}

export function setHeadPoseGuideMode(mode = 'hidden') {
    guideMode = String(mode || 'hidden');
    renderCurrentMode();
}

// Backward-compatible calibration API used by the current page shell and tests.
export function showCalibrationHeadPoseGuide(visible = true) {
    setHeadPoseGuideMode(visible ? 'calibration' : 'hidden');
}

export function setCalibrationGuideTarget(xPercent, yPercent) {
    const root = ensureCalibrationGuide();
    const horizontal = Number(xPercent) < 50 ? 'right' : 'left';
    const vertical = Number(yPercent) < 50 ? 'bottom' : 'top';
    root.dataset.corner = `${vertical}-${horizontal}`;
}

export function getHeadPoseGuideSnapshot() {
    return {
        mode: guideMode,
        precheckStatus,
        reference: referencePose ? { ...referencePose } : null,
        current: lastPose ? { ...lastPose } : null,
        deviation: deviation(lastPose, referencePose || IDEAL_REFERENCE)
    };
}
