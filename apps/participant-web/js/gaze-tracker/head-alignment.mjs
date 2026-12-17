// Camera coordinates only. Nothing here enters the gaze predictor or its validation.
import { FACE_OVAL_INDICES } from '../face-segmenter/face-support.mjs?v=20261028-139';

const references = new WeakMap();
const fields = ['x', 'y', 'w', 'h', 'eyeX', 'eyeY', 'yaw', 'pitch', 'roll', 'aspect'];
export const GUIDE_ID = 'std_head_alignment';

export function outlineBox(landmarks) {
    let left = 1, top = 1, right = 0, bottom = 0;
    for (const index of FACE_OVAL_INDICES) {
        const p = landmarks?.[index];
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)
            || p.x < 0 || p.y < 0 || p.x > 1 || p.y > 1) return null;
        left = Math.min(left,p.x);
        right = Math.max(right,p.x);
        top = Math.min(top,p.y);
        bottom = Math.max(bottom,p.y);
    }
    if (right <= left || bottom <= top) return null;
    return { x:left, y:top, width:right-left, height:bottom-top };
}

// Neither the live contour nor the stability gate needs an eye measurement.
export function livePose(frame) {
    const box = outlineBox(frame?.landmarks);
    if (frame?.face?.detected !== true || frame.error || frame.errorMessage || !box) return null;
    if (['unknown', 'no_face', 'error'].includes(frame.pose?.status)) return null;
    const { x, y, width: w, height: h } = box;
    const { yaw, pitch, roll } = frame.pose || {};
    const aspect = frame.frameSize?.width / frame.frameSize?.height;
    if (![x,y,w,h,yaw,pitch,roll,aspect].every(Number.isFinite) || !(aspect > 0 && w > 0 && h > 0)
        || x < 0 || y < 0 || x + w > 1 || y + h > 1) return null;
    return { x: 1 - x - w / 2, y: y + h / 2, w, h, yaw, pitch, roll, aspect };
}

// Only accepted calibration captures define the fixed fixation dot.
export function cameraPose(frame) {
    const pose = livePose(frame);
    if (!pose) return null;
    const corners = [33, 133, 362, 263].map(i => frame.landmarks[i]);
    if (!corners.every(p => p && [p.x,p.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1))) return null;
    const center = k => corners.reduce((sum,p) => sum + p[k], 0) / 4;
    return { ...pose, eyeX: 1 - center('x'), eyeY: center('y') };
}

// Each accepted click has equal weight regardless of the camera's frame rate.
export function medianPose(poses) {
    if (!poses.length) return null;
    return Object.fromEntries(fields.map(key => {
        const values = poses.map(p => p[key]).sort((a,b) => a-b);
        const mid = Math.floor(values.length / 2);
        return [key, values.length % 2 ? values[mid] : (values[mid-1] + values[mid]) / 2];
    }));
}

export function acceptReference(tracker, poses) {
    if (!tracker) return;
    references.delete(tracker);
    if (!poses || poses.length < 3) return;
    const center = medianPose(poses);
    // Don't ask for an imaginary midpoint between two different seating positions.
    const inliers = poses.filter(p => aligns(p, center));
    if (inliers.length >= 3 && inliers.length > poses.length / 2) references.set(tracker, medianPose(inliers));
}
export const referenceFor = tracker => references.get(tracker);
export const alignmentStimulus = trial => String(trial?.stimulusId ?? trial?.stimulus?.stimulusId).replace(/^api:/,'') === GUIDE_ID;
export const needsGuide = block => {
    const modes = block?.blockConfig?.headGuide;
    return !!(modes?.before || modes?.during || modes?.between || block?.trials?.some(alignmentStimulus));
};

function centerOffset(a, b) {
    return Math.hypot((a.x-b.x)/b.w, (a.y-b.y)/b.h);
}

export function aligns(current, ref) {
    return !!current && !!ref && Math.abs(current.aspect - ref.aspect) < .01
        && centerOffset(current,ref) <= .08
        && Math.abs(current.w/ref.w - 1) <= .10 && Math.abs(current.h/ref.h - 1) <= .10
        && Math.abs(current.yaw-ref.yaw) <= 6 && Math.abs(current.pitch-ref.pitch) <= 6
        && Math.abs(current.roll-ref.roll) <= 5;
}

export function alignmentWindow(ref, start) {
    let first = null, previous = -Infinity, anchor = null;
    return (frame, now, visible) => {
        const t = frame?.timestamp;
        const pose = livePose(frame);
        if (!visible || !Number.isFinite(t) || t < start || t < previous || t > now || now-t > 150
            || !aligns(pose,ref)) {
            first = null;
            return false;
        }
        if (t === previous) return false;
        // A slow sweep across the acceptance zone is not a stable return.
        if (first === null || t-previous > 150 || centerOffset(pose,anchor) > .04
            || Math.abs(pose.w/anchor.w - 1) > .05 || Math.abs(pose.h/anchor.h - 1) > .05
            || ['yaw','pitch','roll'].some(k => Math.abs(pose[k]-anchor[k]) > 3)) {
            first = t;
            anchor = pose;
        }
        previous = t;
        return t-first >= 400;
    };
}

function paint(canvas, ref, live) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0,0,w,h);
    function oval(p, color, dashed) {
        ctx.beginPath();
        ctx.ellipse(p.x*w,p.y*h,p.w*w/2,p.h*h/2,-p.roll*Math.PI/180,0,Math.PI*2);
        ctx.setLineDash(dashed ? [10,7] : []);
        ctx.strokeStyle = color;
        ctx.lineWidth = dashed ? 4 : 3;
        ctx.stroke();
    }
    if (live) {
        oval(live,aligns(live,ref) ? '#07836b' : '#b14d1b',false);
    }
    oval(ref,'#183e38',true);
    ctx.beginPath();
    ctx.arc(ref.eyeX*w,ref.eyeY*h,6,0,Math.PI*2);
    ctx.fillStyle = '#122822';
    ctx.fill();
}

// One canvas and one frame listener per running task. A wait never pauses a started trial.
export function createHeadGuide(runtime, language = 'ru') {
    let canvas, raf, resolveWait, retry, onVisibility;
    function hide() {
        if (canvas) document.documentElement.classList.remove('cognitive-aligning');
        if (raf) cancelAnimationFrame(raf);
        if (onVisibility) document.removeEventListener('visibilitychange',onVisibility);
        onVisibility = null;
        retry?.remove();
        retry = null;
        canvas?.remove();
        canvas = null;
        raf = null;
        resolveWait?.(false);
        resolveWait = null;
    }
    function show(mode) {
        hide();
        if (mode !== 'wait' && mode !== 'full') return Promise.resolve(false);
        const ref = referenceFor(runtime.gazeTracker);
        if (!ref) return Promise.resolve(false);
        const start = performance.now(), check = alignmentWindow(ref,start);
        const waiting = mode === 'wait';
        const result = waiting ? new Promise(resolve => { resolveWait = resolve; }) : Promise.resolve(true);
        canvas = document.createElement('canvas');
        canvas.id = 'wecogHeadGuide';
        canvas.dataset.mode = mode;
        canvas.width = 900;
        canvas.height = Math.round(canvas.width / ref.aspect);
        canvas.setAttribute('aria-hidden','true');
        canvas.style.cssText = 'position:fixed;object-fit:contain;pointer-events:none;background:#f6f5ef;z-index:10001;inset:0;width:100%;height:100%;';
        if (waiting) canvas.style.pointerEvents = 'auto';
        document.documentElement.classList.add('cognitive-aligning');
        document.body.appendChild(canvas);
        let last = -Infinity, fresh = null, deadline = start + 30000;
        const restartWindow = () => {
            check(null,performance.now(),false);
            deadline = performance.now() + 30000;
        };
        if (waiting) {
            onVisibility = restartWindow;
            document.addEventListener('visibilitychange',onVisibility);
        }
        function tick() {
            const frame = runtime.lastPrecheckResult, now = performance.now();
            const visible = !document.hidden && runtime.sessionRuntime?.machine?.state !== 'paused';
            if (waiting && !visible) deadline = now + 30000;
            const usable = visible && frame?.timestamp >= start && now >= frame.timestamp && now-frame.timestamp <= 150;
            if (fresh !== usable || last !== frame?.timestamp) {
                paint(canvas,ref,usable ? livePose(frame) : null);
                fresh = usable;
                last = frame?.timestamp;
            }
            if (waiting && check(frame,now,visible)) {
                resolveWait(true);
                hide();
                return;
            }
            if (waiting && visible && now >= deadline) {
                // Leave the guide before explaining the timeout. No automatic pass.
                retry = document.createElement('button');
                retry.type = 'button';
                retry.style.cssText = 'position:fixed;inset:0;z-index:10001;background:#f6f5ef;color:#183e38;padding:10%;font-size:20px;';
                retry.textContent = language === 'ru'
                    ? 'Вернитесь в положение калибровки и смотрите прямо. Нажмите, чтобы повторить совмещение.'
                    : 'Return to your calibration position and look straight ahead. Click to retry alignment.';
                canvas.replaceWith(retry);
                retry.onclick = () => {
                    const resume = resolveWait;
                    resolveWait = null;
                    show('wait').then(resume);
                };
                retry.focus();
                return;
            }
            raf = requestAnimationFrame(tick);
        }
        tick();
        return result;
    }
    return { hide, show };
}
