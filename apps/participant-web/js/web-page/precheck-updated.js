// Фаза 1.1: pre-check как gate (paper Table 1) — sessionData.precheck.pass_fail / fail_reason
import { participantDebug as dbg, participantDebugError as dbgErr } from '../session-runtime/participant-diagnostic.mjs?v=20261110-integration1';
import { state, LOCAL_ANALYSIS_CONFIG } from './state.js?v=20261025-1';
import { translations } from '../../translations.js?v=20261216-oval1';
import { measureCameraFPS } from './camera.js?v=20261104-4';
import { protocolCameraConstraints } from '../session-runtime/protocol-profile.mjs?v=20261110-integration1';
import { getFramePixels } from '../session-runtime/frame-pixels.mjs';
import { confirmChin } from '../precheck-chin.mjs?v=20261216-oval1';
import { outlineBox } from '../gaze-tracker/head-alignment.mjs?v=20261216-oval1';
import { resolveSignalProfile } from '../session-runtime/protocol-profile.mjs?v=20261110-integration1';
import { PrecheckWindow } from '../session-runtime/precheck-window.mjs';
import { chestFraming } from '../session-runtime/physiology-capture-policy.mjs?v=20261214-return3';
import { FrameLatency, assessFrameHeadroom } from '../session-runtime/frame-latency.mjs?v=20261127-maskrows1';
import '../../../shared/protocol-quality.js?v=20261122-validtime1';
import { getDistanceStatus, precheckPoseStatus, PRECHECK_FRAMING_LIMITS } from '../precheck-status.mjs?v=20261214-return3';
import {
    captureHeadPoseReference,
    resetHeadPoseReference,
    setHeadPoseGuideMode,
    updateHeadPoseGuide
} from '../gaze-tracker/head-pose-guide.js?v=20261216-oval1';

let _precheckFrameLogN = 0;
let precheckSetup = null;
let precheckAnalysisRun = null;

function releaseSetupStream(setup) {
    if (!setup?.stream || setup.released) return;
    setup.released = true;
    for (const track of setup.stream.getTracks()) {
        try { track.stop(); } catch (_) {}
    }
    if (setup.video?.srcObject === setup.stream) setup.video.srcObject = null;
    if (state.runtime.cameraStream === setup.stream) state.runtime.cameraStream = null;
}

function waitForPrecheckVideo(video, signal) {
    return new Promise((resolve, reject) => {
        let timeout, settled = false, playing = false;
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            video.removeEventListener('loadedmetadata', ready);
            video.removeEventListener('error', failed);
            signal.removeEventListener('abort', cancelled);
            if (error) reject(error); else resolve();
        };
        const ready = () => {
            if (settled || playing) return;
            playing = true;
            try { Promise.resolve(video.play()).then(() => finish(), finish); }
            catch (error) { finish(error); }
        };
        const failed = () => finish(new Error('Camera video metadata could not be loaded'));
        const cancelled = () => finish(new DOMException('Precheck cancelled', 'AbortError'));
        if (signal.aborted) { cancelled(); return; }
        video.addEventListener('loadedmetadata', ready);
        video.addEventListener('error', failed);
        signal.addEventListener('abort', cancelled, { once: true });
        timeout = setTimeout(() => finish(new Error('Camera video preparation timed out')), 15000);
        if (video.readyState >= 1) ready();
    });
}

const PRECHECK_TEXT_FALLBACK = {
    status_optimal: 'Optimal',
    status_too_dark: 'Too dark',
    status_too_bright: 'Too bright',
    status_too_small: 'Too small',
    status_too_large: 'Too large',
    status_out_of_zone: 'Out of zone',
    status_tilted: 'Tilted',
    status_stable: 'Stable',
    status_unstable: 'Unstable',
    status_off_center: 'Off center',
    status_no_face: 'No face',
    status_partial_face: 'Partial face',
    status_face_visible: 'Face visible',
    status_face_occluded: 'Face occluded',
    status_hair_occlusion: 'Hair occlusion',
    tip_hand_on_face: 'Remove hand from face',
    status_all_good: 'All checks passed',
    status_needs_fix: 'Adjust setup',
    status_technical_failure: 'Visual analysis is unavailable. Check that your browser supports WebGL, or use another browser. This is a technical failure, not a face-position warning.',
    status_checking: 'Checking...'
};

function tt(key) {
    const langPack = translations[state.currentLang] || {};
    const value = langPack[key];
    if (typeof value !== 'undefined' && value !== null && value !== '') return value;
    if (key.startsWith('tip_') && langPack.precheck_generic_tip) {
        return langPack.precheck_generic_tip;
    }
    logMissingI18nOnce(key, 'tt');
    return PRECHECK_TEXT_FALLBACK[key] || key;
}

function ensurePrecheckLayoutStyles() {
    if (document.getElementById('precheck-layout-fix-v1')) return;
    const style = document.createElement('style');
    style.id = 'precheck-layout-fix-v1';
    style.textContent = `
      .precheck-container { display:flex; flex-direction:column; gap:14px; }
      .camera-preview { position:relative; width:100%; aspect-ratio:4/3; max-height:62vh; border:1px solid var(--stroke, var(--border)); border-radius:16px; overflow:hidden; background:#0a0a0f; }
      #precheckVideo { width:100%; height:100%; object-fit:contain; transform:scaleX(-1); display:block; }
      #overlayCanvas { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; }
      .face-guide { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); width:${PRECHECK_FRAMING_LIMITS.guideWidth * 100}%; height:${PRECHECK_FRAMING_LIMITS.guideHeight * 100}%; border:3px solid rgba(16,185,129,.75); border-radius:10px; pointer-events:none; }
      .guide-text { position:absolute; left:50%; bottom:10px; transform:translateX(-50%); color:#fff; font-size:13px; text-shadow:0 1px 2px rgba(0,0,0,.7); }
      .indicators { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
      .indicator { display:flex; flex-direction:column; gap:6px; padding:10px; border:1px solid var(--stroke, var(--border)); border-radius:12px; background:var(--card-bg); }
      .progress-container { width:100%; height:6px; background:rgba(148,163,184,.25); border-radius:99px; overflow:hidden; }
      .progress-bar { height:100%; width:0%; background:linear-gradient(90deg,var(--accent),var(--accent2)); }
      .status-message { color:var(--text-secondary); }
      .action-buttons { display:flex; gap:10px; margin-top:8px; }
      @media (max-width: 800px) { .indicators { grid-template-columns:1fr; } }
    `;
    document.head.appendChild(style);
}

function logMissingI18nOnce(key, context) {
    if (!state.runtime._missingI18nPrecheck) state.runtime._missingI18nPrecheck = {};
    if (state.runtime._missingI18nPrecheck[key]) return;
    const langPack = translations[state.currentLang] || {};
    if (typeof langPack[key] === 'undefined') {
        state.runtime._missingI18nPrecheck[key] = true;
    }
}

function setCalibrationButtonState(button, { visible, enabled = false }) {
    if (!button) return;
    button.classList.toggle('hidden', !visible);
    button.style.removeProperty('display');
    button.disabled = !enabled;
}

function renderCameraCadence(fps, pending = false) {
    // Keep the legacy integer cameraFPS in the session. Compare counted frames
    // over the measured duration before rounding, reserving rounding for display.
    const sample = state.sessionData?.tech?.cameraFPSDetails;
    const measured = Number.isFinite(fps) && sample?.fps === fps && sample.method !== 'media-time-estimate'
        && Number.isSafeInteger(sample.frames) && sample.frames >= 0
        && Number.isFinite(sample.duration) && sample.duration > 0 ? sample.frames / sample.duration : fps;
    const check = globalThis.WecogProtocolQuality.cameraCadence(state.runtime.invitationProtocolDefinition, measured, { pending });
    const status = document.querySelector('.precheck-status');
    if (!status) return check;
    let hint = document.getElementById('precheckCameraCadence');
    if (!hint) {
        hint = document.createElement('p');
        hint.id = 'precheckCameraCadence';
        hint.setAttribute('role', 'status');
        hint.style.cssText = 'margin:8px 0 0;font-size:.9em;color:var(--text-secondary)';
        status.append(hint);
    }
    const ru = state.currentLang === 'ru';
    const subject = ru ? 'Частота кадров камеры' : 'Camera frame rate';
    const minimum = check.threshold == null ? '' : (ru ? `; нужно не меньше ${check.threshold}` : `; minimum ${check.threshold}`);
    const rounded = check.fps === null ? null : Number(check.fps.toFixed(2));
    const displayed = check.low && rounded >= check.threshold ? `< ${check.threshold}` : rounded;
    const processing = precheckAnalysisRun?.faceTimes;
    const recentLatency = new FrameLatency();
    for (const ms of processing || []) recentLatency.record(ms);
    const margin = assessFrameHeadroom(recentLatency.snapshot(), 8);
    const overBudget = check.threshold !== null && check.fps !== null && !check.low
        && (margin === 'over_budget'
            || (processing?.length >= 8 && processing.filter(ms => ms > 1000 / check.threshold).length >= 6));
    const text = (check.pending ? (ru ? `${subject}: измеряем…` : `${subject}: measuring…`)
        : check.fps === null ? (ru ? `${subject}: не удалось измерить.` : `${subject}: unavailable.`)
        : `${subject}: ${displayed} ${ru ? 'к/с' : 'fps'}${minimum}.` + (check.low
            ? ' ' + globalThis.WecogProtocolQuality.describeFpsAdvice(check.threshold,
                { camera: { status: 'measured', fps: check.fps } }, state.currentLang) : ''))
        + (overBudget ? (ru ? ' Для обработки лица не хватает запаса скорости. Закройте лишние приложения и вкладки; при длительной записи часть заданий может потребовать повтора.'
            : ' Face processing has too little speed headroom. Close other apps and tabs; longer recordings may require repeated trials.') : '');
    if (hint.textContent !== text) hint.textContent = text;
    hint.style.fontWeight = check.low || overBudget ? '700' : '';
    return check;
}

export function startPreCheck() {
    if (state.runtime.participantPageExited) return Promise.resolve(false);
    if (precheckSetup) return precheckSetup.promise;
    if (state.flags.isPrecheckRunning) return Promise.resolve(true);
    if (state.runtime.sessionRuntime?.isAnalysisRunning?.()) return Promise.resolve(false);
    const setup = { controller: new AbortController(), stream: null, video: null, released: false, promise: null };
    precheckSetup = setup;
    setup.promise = preparePrecheck(setup).finally(() => {
        if (precheckSetup === setup) precheckSetup = null;
    });
    return setup.promise;
}

async function preparePrecheck(setup) {
    const isCurrent = () => precheckSetup === setup && !setup.controller.signal.aborted;
    dbg('precheck', 'startPreCheck:clicked', {});
    ensurePrecheckLayoutStyles();
    resetHeadPoseReference();
    setHeadPoseGuideMode('precheck');
    state.runtime.headPoseReference = null;
    state.runtime.precheckStablePoseFrames = [];

    const startPrecheckBtn = document.getElementById('startPrecheckBtn');
    const startCalibBtn = document.getElementById('startCalibBtn');
    const statusMessage = document.getElementById('statusMessage');
    const precheckStatus = document.querySelector('.precheck-status');
    
    startPrecheckBtn.style.display = 'none';
    setCalibrationButtonState(startCalibBtn, { visible: true });
    state.sessionData.tech.cameraFPS = null;
    state.sessionData.tech.cameraFPSDetails = null;
    renderCameraCadence(null, true);
    
    statusMessage.textContent = translations[state.currentLang].precheck_requesting;
    precheckStatus.className = 'precheck-status waiting-bg';

    try {
        const streamConstraints = protocolCameraConstraints();
        dbg('precheck', 'camera:permission:requested', { constraints: streamConstraints });
        // Запрос доступа к камере с ЯВНЫМ указанием высокого frameRate
        setup.stream = await navigator.mediaDevices.getUserMedia(streamConstraints);
        if (!isCurrent()) return false;
        state.runtime.cameraStream = setup.stream;
        dbg('precheck', 'camera:permission:granted', {});
        
        const video = setup.video = document.getElementById('precheckVideo');
        video.srcObject = state.runtime.cameraStream;
        await waitForPrecheckVideo(video, setup.controller.signal);
        if (!isCurrent()) return false;
        dbg('precheck', 'video:dimensions', {
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight
        });
        const videoTrack = setup.stream.getVideoTracks()[0];
        if (videoTrack) {
            const settings = videoTrack.getSettings();
            state.sessionData.tech.camera = {
                width: settings.width,
                height: settings.height,
                frameRate: settings.frameRate,
                facingMode: settings.facingMode
            };
        }
        const canvas = document.getElementById('overlayCanvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        
        // Измеряем реальный FPS камеры (2 секунды)
        const cameraFpsResult = await measureCameraFPS(video, 2000, { signal: setup.controller.signal });
        if (!isCurrent()) return false;
        dbg('precheck', 'camera:fps:measured', {
            fps: cameraFpsResult.fps,
            frames: cameraFpsResult.frames,
            durationSec: cameraFpsResult.duration
        });
        
        // Сохраняем измеренный FPS
        state.sessionData.tech.cameraFPS = cameraFpsResult.fps;
        state.sessionData.tech.cameraFPSDetails = cameraFpsResult;
        
        statusMessage.textContent = translations[state.currentLang].precheck_checking;
        
        // Запускаем анализ
        startContinuousAnalysis();
        return true;

    } catch (error) {
        if (!isCurrent()) return false;
        releaseSetupStream(setup);
        document.getElementById('precheckCameraCadence')?.remove();
        dbgErr('precheck', 'camera:setup-failed');
        statusMessage.textContent = translations[state.currentLang].precheck_camera_error_help
            || translations.en.precheck_camera_error_help;
        precheckStatus.className = 'precheck-status error-bg';
        
        startPrecheckBtn.style.display = 'block';
        setCalibrationButtonState(startCalibBtn, { visible: false });
        return false;
    } finally {
        if (!isCurrent()) releaseSetupStream(setup);
    }
}

export function stopPreCheck() {
    const setup = precheckSetup;
    precheckSetup = null;
    setup?.controller.abort();
    releaseSetupStream(setup);
    retirePrecheckAnalysis();
    // Navigation cleanup must not reset an analyzer already owned by the session.
    if (state.runtime.localAnalyzer && !state.runtime.sessionRuntime?.isAnalysisRunning?.()) {
        state.runtime.localAnalyzer.reset();
    }
    if (!state.runtime.sessionRuntime?.isAnalysisRunning?.()) state.runtime.faceSegmenter?.reset?.();
}

function retirePrecheckAnalysis() {
    precheckAnalysisRun?.cadenceController.abort();
    clearTimeout(precheckAnalysisRun?.cadenceTimer);
    precheckAnalysisRun = null;
    state.flags.isPrecheckRunning = false;
    if (state.runtime.analysisFrameId != null) {
        clearTimeout(state.runtime.analysisFrameId);
        state.runtime.analysisFrameId = null;
    }
}

export function startContinuousAnalysis() {
    if (precheckAnalysisRun && state.flags.isPrecheckRunning) return true;
    if (state.runtime.sessionRuntime?.isAnalysisRunning?.()) return false;
    const run = precheckAnalysisRun = { cadenceController: new AbortController(), cadenceTimer: null, faceTimes: [] };
    const isCurrent = () => {
        if (precheckAnalysisRun !== run || !state.flags.isPrecheckRunning) return false;
        if (state.runtime.sessionRuntime?.isAnalysisRunning?.()) {
            retirePrecheckAnalysis();
            return false;
        }
        return true;
    };
    state.flags.isPrecheckRunning = true;
    state.runtime.successFrames = 0;
    state.runtime.precheckGate = null;
    state.runtime.precheckFramesHistory = []; // Сбрасываем историю
    
    const video = document.getElementById('precheckVideo');
    async function refreshCameraCadence() {
        if (!isCurrent() || !video?.srcObject) return;
        try {
            const result = await measureCameraFPS(video, 2000, { signal: run.cadenceController.signal });
            if (isCurrent() && !document.hidden) {
                state.sessionData.tech.cameraFPS = result.fps;
                state.sessionData.tech.cameraFPSDetails = result;
                if (renderCameraCadence(result.fps).blocked) {
                    setCalibrationButtonState(document.getElementById('startCalibBtn'), { visible: true });
                }
            }
        } catch (error) {
            if (error?.name !== 'AbortError' && isCurrent()) {
                state.sessionData.tech.cameraFPS = null;
                state.sessionData.tech.cameraFPSDetails = null;
                renderCameraCadence(null);
            }
        }
        if (isCurrent()) run.cadenceTimer = setTimeout(refreshCameraCadence, 300);
    }
    renderCameraCadence(state.sessionData.tech.cameraFPS);
    if (video?.srcObject) run.cadenceTimer = setTimeout(refreshCameraCadence, 300);

    async function analyzeFrame() {
        if (!isCurrent()) return;
        
        try {
            // Используем ЛОКАЛЬНЫЙ анализатор вместо бэкенда
            const results = await runLocalPrecheckAnalysis(video, isCurrent, ms => {
                run.faceTimes.push(ms);
                if (run.faceTimes.length > 120) run.faceTimes.shift();
            });
            if (!isCurrent()) return;

            _precheckFrameLogN += 1;
            if (window.WECOG_DEBUG && window.WECOG_DEBUG.enabled && _precheckFrameLogN % 30 === 0) {
                const failReasons = [];
                if (state.indicatorsStatus.illumination === 'failed') failReasons.push('illumination');
                if (state.indicatorsStatus.face === 'failed') failReasons.push('face');
                if (state.indicatorsStatus.pose === 'failed') failReasons.push('pose');
                if (state.indicatorsStatus.visibility === 'failed') failReasons.push('visibility');
                const distanceStatus = getDistanceStatus(results);
                if (distanceStatus.failed) failReasons.push('distance');
                dbg('precheck', 'frame:sample', {
                    frameCount: _precheckFrameLogN,
                    faceDetected: !!(results?.face?.detected),
                    illuminationScore: results?.illumination?.score ?? null,
                    illuminationStatus: results?.illumination?.status ?? null,
                    poseScore: results?.pose?.score ?? null,
                    poseStatus: results?.pose?.status ?? null,
                    visibilityScore: results?.visibility?.score ?? null,
                    visibilityStatus: results?.visibility?.status ?? null,
                    pass_fail: state.sessionData?.precheck?.pass_fail ?? null,
                    failReasons
                });
            }
            
            // Обновляем индикаторы с реальными данными
            updateIndicators(results);
            
            state.runtime.precheckData = results;
            state.runtime.lastPrecheckResult = results;
            
            // Проверяем все индикаторы
            checkAllIndicators();
        } catch (error) {
            if (isCurrent()) dbgErr('precheck', 'frame:analysis-failed');
        }
        
        // Интервал анализа 
        if (isCurrent()) {
            state.runtime.analysisFrameId = setTimeout(
                analyzeFrame,
                LOCAL_ANALYSIS_CONFIG.FRAME_INTERVAL_MS
            );
        }
    }

    // Запускаем цикл анализа
    analyzeFrame();
    return true;
}

export function updateIndicators(data) {
    updateIlluminationIndicator(data.illumination);
    updateFaceIndicator(data.face);
    updatePoseIndicator(data.pose);
    updateVisibilityIndicator(data.visibility);

    updateHeadPoseGuide(data);
}

/**
 * Причина неудачи pre-check для sessionData.precheck.fail_reason (Фаза 1.1).
 * @returns {string|null} 'low_light' | 'face_not_found' | 'pose_out' | 'visibility' | null
 */
function getPrecheckFailReason(hasFailed) {
    if (!hasFailed) return null;
    if (hasPrecheckAnalysisError(state.runtime.precheckData)) return 'technical_analysis_failed';
    const s = state.indicatorsStatus;
    if (state.runtime.precheckData?.face?.detected === false) return 'face_not_found';
    const distance = getDistanceStatus(state.runtime.precheckData);
    if (distance.failed) return 'distance_out_of_range';
    if (s.illumination === 'failed') return 'low_light';
    if (s.face === 'failed') return 'face_not_found';
    if (s.pose === 'failed') return 'pose_out';
    if (s.visibility === 'failed') return 'visibility';
    return 'unknown';
}

function hasPrecheckAnalysisError(frame) {
    return Boolean(frame?.error || frame?.errorMessage || frame?.visibility?.error);
}

function renderChestHint(frame) {
    const hint = document.getElementById('chestFramingHint');
    if (!hint) return false;
    if (!frame?.face?.detected || !frame.landmarks) {
        hint.hidden = true;
        return false;
    }
    const area = chestFraming(frame.landmarks);
    const lang = state.currentLang;
    const messages = lang === 'ru'
        ? ['Дыхание не измеряется при таком положении. Отодвиньтесь или поправьте наклон камеры, чтобы были видны плечи и верх груди.',
            'Дыхание: область груди видна частично. По возможности немного отодвиньтесь.',
            'Дыхание: область груди в кадре.']
        : lang === 'es'
            ? ['No se puede medir la respiración con este encuadre. Aléjate o inclina la cámara para mostrar los hombros y el pecho.',
                'Respiración: pecho parcialmente visible. Si puedes, aléjate un poco.', 'Respiración: zona del pecho en el encuadre.']
            : ['Breathing cannot be measured with this framing. Move back or adjust the camera angle to show your shoulders and upper chest.',
                'Breathing: chest partly in frame. Move back slightly if possible.', 'Breathing: chest region in frame.'];
    const text = messages[!area ? 0 : area.cropped ? 1 : 2];
    if (hint.textContent !== text) hint.textContent = text;
    hint.hidden = false;
    return !area;
}

export function checkAllIndicators() {
    const cameraPreview = document.getElementById('cameraPreview');
    const startCalibBtn = document.getElementById('startCalibBtn');
    const statusMessage = document.getElementById('statusMessage');
    const precheckStatus = document.querySelector('.precheck-status');
    
    // проверка: все passed или есть failed
    const analysisFailed = hasPrecheckAnalysisError(state.runtime.precheckData);
    let allPassed = !analysisFailed;
    let hasFailed = analysisFailed;
    const distanceStatus = getDistanceStatus(state.runtime.precheckData);
    
    Object.values(state.indicatorsStatus).forEach(status => {
        if (status === 'failed') {
            hasFailed = true;
            allPassed = false;
        } else if (status !== 'passed') {
            allPassed = false;
        }
    });

    if (distanceStatus.failed) {
        hasFailed = true;
        allPassed = false;
    }
    
    // Обновляем рамку
    cameraPreview.className = 'camera-preview'; 
    
    if (hasFailed) {
        cameraPreview.classList.add('red-border');
    } else if (allPassed) {
        cameraPreview.classList.add('green-border');
    }
    
    if (allPassed) {
        state.runtime.successFrames++;
    } else {
        state.runtime.successFrames = 0;
        state.runtime.precheckStablePoseFrames = [];
    }
    
    const profile = resolveSignalProfile(state.runtime.invitationProtocolDefinition);
    let gate = null;
    let isConsistentSuccess = state.runtime.successFrames >= profile.precheck.required;
    if (profile.precheck.method === 'recent-window.v2') {
        state.runtime.precheckGate ||= new PrecheckWindow(profile.precheck);
        const frame = state.runtime.precheckData;
        gate = state.runtime.precheckGate.update({
            frameId: frame?.sourceVideoTime, capturedAt: frame?.timestamp, now: performance.now(),
            passed: allPassed,
            criticalFailure: !!frame?.error || frame?.face?.detected !== true || distanceStatus.failed
        });
        isConsistentSuccess = gate.passed;
    }
    // Фаза 1.1: gate — записываем в sessionData.precheck для калибровки и отчётов
    const cadence = renderCameraCadence(state.sessionData.tech.cameraFPS, Boolean(precheckSetup && !precheckAnalysisRun));
    const pass_fail = allPassed && isConsistentSuccess && !cadence.blocked;
    const frame = state.runtime.precheckData;
    if (allPassed && !state.runtime.headPoseReference && Number.isFinite(frame?.timestamp)) {
        const history = state.runtime.precheckStablePoseFrames ||= [];
        if (!history.length || frame.timestamp > history.at(-1).timestamp) {
            // Keep only geometry; the frame can own transient shared pixels.
            const bbox = outlineBox(frame.landmarks) ?? frame.face.bbox;
            history.push({ timestamp: frame.timestamp, pose: frame.pose, face: { ...frame.face, bbox } });
            if (history.length > 5) history.shift();
        }
    }
    if (pass_fail && !state.runtime.headPoseReference) {
        state.runtime.headPoseReference = captureHeadPoseReference(frame, state.runtime.precheckStablePoseFrames);
        state.runtime.precheckStablePoseFrames = [];
    }
    const fail_reason = pass_fail ? null : cadence.blocked && allPassed ? 'camera_fps_low' : getPrecheckFailReason(hasFailed);
    state.sessionData.precheck = {
        pass_fail,
        ...(gate ? { gate, signalProfileId: profile.id } : {}),
        fail_reason,
        head_pose_reference: state.runtime.headPoseReference
            ? { ...state.runtime.headPoseReference }
            : null,
        timestamp: Date.now()
    };
    // Логируем только переходы precheck-состояний (без спама каждый кадр).
    const snapshot = {
        allPassed,
        hasFailed,
        isConsistentSuccess,
        pass_fail,
        disabled: !!startCalibBtn?.disabled,
        successFrames: gate ? gate.successes : Number(state.runtime.successFrames || 0),
        requiredSuccessFrames: gate ? profile.precheck.minSuccess : profile.precheck.required,
        distanceStatus: distanceStatus?.status || null,
        distanceFailed: !!distanceStatus?.failed
    };
    const prev = state.runtime._precheckLogSnapshot;
    const changed = !prev ||
        prev.pass_fail !== snapshot.pass_fail ||
        prev.disabled !== snapshot.disabled ||
        prev.hasFailed !== snapshot.hasFailed ||
        prev.allPassed !== snapshot.allPassed ||
        prev.isConsistentSuccess !== snapshot.isConsistentSuccess ||
        prev.distanceStatus !== snapshot.distanceStatus;
    if (changed) {
        state.runtime._precheckLogSnapshot = snapshot;
    }
    
    // статусное сообщение
    let statusHTML = '';
    const missingChest = renderChestHint(analysisFailed || distanceStatus.failed ? null : frame);
    
    if (analysisFailed) {
        statusHTML = tt('status_technical_failure');
        statusMessage.className = 'status-message';
        precheckStatus.className = 'precheck-status error-bg';
        startCalibBtn.disabled = true;
    } else if (pass_fail && !cadence.low && missingChest) {
        // The breathing area is separate from face admission and must not block gaze-only work.
        statusHTML = state.currentLang === 'ru' ? 'Проверка лица пройдена. Можно продолжить без измерения дыхания.'
            : state.currentLang === 'es' ? 'Rostro verificado. Puedes continuar sin medir la respiración.'
                : 'Face check passed. You can continue without breathing measurements.';
        statusMessage.className = 'status-message';
        precheckStatus.className = 'precheck-status waiting-bg';
    } else if (allPassed && isConsistentSuccess) {
        // Все проверки пройдены стабильно
        statusHTML = cadence.low
            ? (state.currentLang === 'ru' ? 'Камера не достигает нужной частоты кадров' : 'Camera frame rate is below the required minimum')
            : tt('status_all_good');
        statusMessage.className = 'status-message';
        precheckStatus.className = cadence.low ? 'precheck-status waiting-bg' : 'precheck-status success-bg';
    } else if (hasFailed) {
        // Есть проблемы — показываем подсказки
        const tips = collectTips();
        if (tips.length > 0) {
            statusHTML = `
                <div class="status-header">${tt('status_needs_fix')}</div>
                <ul class="tips-list">
                    ${tips.map(tip => `<li class="tip-item">${tip}</li>`).join('')}
                </ul>
            `;
        } else {
            statusHTML = `<div class="status-header">${tt('status_needs_fix')}</div>`;
        }
        statusMessage.className = 'status-message';
        precheckStatus.className = 'precheck-status error-bg';
        startCalibBtn.disabled = true;
    } else {
        // Ожидание стабильности
        statusHTML = tt('status_checking');
        statusMessage.className = 'status-message';
        precheckStatus.className = 'precheck-status waiting-bg';
        startCalibBtn.disabled = true;
    }
    
    statusMessage.innerHTML = statusHTML;
    
    setCalibrationButtonState(startCalibBtn, { visible: true, enabled: pass_fail });
}

export function resetIndicatorsToWaiting() {
    renderChestHint(null);
    const indicators = document.querySelectorAll('.indicator');
    indicators.forEach(ind => {
        ind.classList.remove('passed', 'failed');
    });
    
    document.getElementById('LightProgress').style.width = '0%';
    document.getElementById('FaceProgress').style.width = '0%';
    document.getElementById('PoseProgress').style.width = '0%';
    document.getElementById('VisibilityProgress').style.width = '0%';
    
    document.getElementById('LightStatus').textContent = translations[state.currentLang].status_waiting;
    document.getElementById('FaceStatus').textContent = translations[state.currentLang].status_waiting;
    document.getElementById('PoseStatus').textContent = translations[state.currentLang].status_waiting;
    document.getElementById('VisibilityStatus').textContent = translations[state.currentLang].status_waiting;

    const cameraPreview = document.getElementById('cameraPreview');
    cameraPreview.className = 'camera-preview';
    
    const canvas = document.getElementById('overlayCanvas');
    if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    
    state.indicatorsStatus = {
        illumination: null,
        face: null,
        pose: null,
        visibility: null
    };
    
    state.runtime.successFrames = 0;
    state.runtime.precheckGate = null;
    state.runtime.headPoseReference = null;
    state.runtime.precheckStablePoseFrames = [];
    resetHeadPoseReference();
    
    const guideText = document.querySelector('.guide-text');
    if (guideText) {
        guideText.textContent = translations[state.currentLang].guide_text;
    }
    
    const statusMessage = document.getElementById('statusMessage');
    const precheckStatus = document.querySelector('.precheck-status');
    if (statusMessage) {
        statusMessage.textContent = translations[state.currentLang].precheck_initial;
        statusMessage.className = 'status-message';
        precheckStatus.className = 'precheck-status'; // Сбрасываем цвет фона
    }
    
    // управление кнопками
    const startPrecheckBtn = document.getElementById('startPrecheckBtn');
    const startCalibBtn = document.getElementById('startCalibBtn');
    
    if (startPrecheckBtn) {
        startPrecheckBtn.style.display = 'block';
        startPrecheckBtn.disabled = false;
    }
    
    setCalibrationButtonState(startCalibBtn, { visible: false });
}

function obstructionHint(issues) {
    if (issues.includes('left_eye_hand_occluded') || issues.includes('right_eye_hand_occluded')) return tt('tip_eyes_area_covered');
    if (issues.includes('forehead_hand_occluded')) return tt('tip_forehead_covered');
    if (issues.includes('nose_hand_occluded') || issues.includes('nose_occluded')) return tt('tip_nose_covered');
    if (issues.includes('mouth_hand_occluded') || issues.includes('mouth_occluded')) return tt('tip_mouth_covered');
    if (issues.includes('chin_hand_occluded') || issues.includes('chin_occluded')) return tt('tip_chin_covered');
    return issues.includes('hand_on_face') ? tt('tip_hand_on_face') : null;
}

export function collectTips() {
    const tips = [];
    const distanceStatus = getDistanceStatus(state.runtime.precheckData);
    const anyFailed =
        Object.values(state.indicatorsStatus).includes('failed') || distanceStatus.failed;
    if (anyFailed && translations[state.currentLang].tip_precheck_camera_eye_level) {
        tips.push(translations[state.currentLang].tip_precheck_camera_eye_level);
    }

    // проверка освещения (только для failed)
    if (state.indicatorsStatus.illumination === 'failed' && state.runtime.precheckData.illumination) {
        if (state.runtime.precheckData.illumination.status === 'too_dark') {
            tips.push(translations[state.currentLang].tip_light_dark);
        } else if (state.runtime.precheckData.illumination.status === 'too_bright') {
            tips.push(translations[state.currentLang].tip_light_bright);
        } else {
            tips.push(state.currentLang === 'ru'
                ? 'Не удалось оценить яркость лица. Убедитесь, что лицо целиком видно в кадре.'
                : 'Could not measure face brightness. Keep your entire face in view.');
        }
    }
    
    // проверка размера лица (только для failed)
    if (state.indicatorsStatus.face === 'failed' && state.runtime.precheckData.face) {
        if (!state.runtime.precheckData.face.detected) {
            tips.push(translations[state.currentLang].tip_face_not_found);
        } else if (state.runtime.precheckData.face.status === 'too_small') {
            tips.push(translations[state.currentLang].tip_face_too_small);
        } else if (state.runtime.precheckData.face.status === 'too_large') {
            tips.push(translations[state.currentLang].tip_face_too_large);
        } else if (state.runtime.precheckData.face.status === 'out_of_zone') {
            tips.push(translations[state.currentLang].tip_face_out_of_zone);
        } else if (state.runtime.precheckData.face.status === 'tilted') {
            tips.push(translations[state.currentLang].tip_face_tilted);
        }
    }

    if (distanceStatus.status === 'too_far') {
        tips.push(translations[state.currentLang].tip_face_too_small);
    } else if (distanceStatus.status === 'too_close') {
        tips.push(translations[state.currentLang].tip_face_too_large);
    }
    
    // проверка позы (расширенная логика для всех новых статусов)
    if (state.indicatorsStatus.pose === 'failed' && state.runtime.precheckData.pose) {
        const pose = state.runtime.precheckData.pose;
        
        if (pose.status === 'no_face') {
            tips.push(translations[state.currentLang].tip_pose_no_face);
        } else if (pose.status === 'partial_face') {
            // Часть лица не видна
            tips.push(translations[state.currentLang].tip_pose_partial_face);
        } else if (pose.status === 'off_center') {
            // Глаза не по центру экрана
            tips.push(translations[state.currentLang].tip_pose_eyes_off_center);
            
            // Добавляем конкретные подсказки о направлении смещения
            if (pose.eyesCentering && pose.eyesCentering.hint) {
                pose.eyesCentering.hint.forEach(hint => {
                    if (hint === 'move_right') tips.push(translations[state.currentLang].tip_pose_move_right);
                    if (hint === 'move_left') tips.push(translations[state.currentLang].tip_pose_move_left);
                    if (hint === 'move_up') tips.push(translations[state.currentLang].tip_pose_move_up);
                    if (hint === 'move_down') tips.push(translations[state.currentLang].tip_pose_move_down);
                });
            }
        } else if (pose.status === 'tilted' || pose.isTilted) {
            // Голова наклонена — даём конкретные подсказки
            if (pose.issues) {
                if (pose.issues.includes('yaw_exceeded')) {
                    // yaw > 0 — голова повёрнута вправо, нужно повернуть влево
                    if (pose.yaw > 0) {
                        tips.push(translations[state.currentLang].tip_pose_turn_left);
                    } else {
                        tips.push(translations[state.currentLang].tip_pose_turn_right);
                    }
                }
                if (pose.issues.includes('pitch_exceeded')) {
                    // pitch > 0 — голова опущена, нужно поднять
                    if (pose.pitch > 0) {
                        tips.push(translations[state.currentLang].tip_pose_raise_head);
                    } else {
                        tips.push(translations[state.currentLang].tip_pose_lower_head);
                    }
                }
                if (pose.issues.includes('roll_exceeded')) {
                    tips.push(translations[state.currentLang].tip_pose_straighten);
                }
            } else {
                tips.push(translations[state.currentLang].tip_face_tilted);
            }
        } else if (!pose.isStable) {
            tips.push(translations[state.currentLang].tip_pose_unstable);
        }
    }
    
    // Проверка глаз (если закрыты)
    if (state.runtime.precheckData.eyes && !state.runtime.precheckData.eyes.bothOpen) {
        tips.push(translations[state.currentLang].tip_eyes_closed);
    }
    
    // Проверка видимости лица (FaceSegmenter)
    if (state.indicatorsStatus.visibility === 'failed' && state.runtime.precheckData.visibility) {
        const visibility = state.runtime.precheckData.visibility;
        
        if (visibility.issues && visibility.issues.length > 0) {
            const issues = visibility.issues;
            
            // Волосы закрывают лицо
            if (issues.includes('hair_occlusion') || issues.includes('forehead_occluded')) {
                tips.push(translations[state.currentLang].tip_hair_covers_face);
            }
            
            // Левая сторона лица закрыта
            if (issues.includes('left_side_occluded') || issues.includes('left_cheek_occluded')) {
                tips.push(translations[state.currentLang].tip_left_side_occluded);
            }
            
            // Правая сторона лица закрыта
            if (issues.includes('right_side_occluded') || issues.includes('right_cheek_occluded')) {
                tips.push(translations[state.currentLang].tip_right_side_occluded);
            }
            
            // Общая проблема с видимостью (руки, предметы)
            if (issues.includes('face_occluded') || issues.includes('insufficient_face_visibility')) {
                tips.push(translations[state.currentLang].tip_face_occluded);
            }
            
            // рука на лице
            const hint = obstructionHint(issues);
            if (hint) tips.push(hint);
        }
    }
    
    return tips.filter(Boolean).filter(t => t !== 'undefined');
}

export function updateIlluminationIndicator(data) {
    const indicator = document.getElementById('LightIndicator');
    const progressBar = document.getElementById('LightProgress');
    const statusEl = document.getElementById('LightStatus');
    
    if (data.status === "error") {
        progressBar.style.width = '0%';
        statusEl.textContent = translations[state.currentLang].status_error;
        indicator.className = 'indicator failed';
        state.indicatorsStatus.illumination = 'failed';
        return;
    }
    
    progressBar.style.width = (Number.isFinite(data.value) ? Math.max(0, Math.min(100, data.value)) : 0) + '%';
    
    let statusText, indicatorClass;
    switch(data.status) {
        case 'too_dark':
        case 'too_bright':
            statusText = data.status === 'too_dark'
                ? tt('status_too_dark')
                : tt('status_too_bright');
            indicatorClass = 'failed';
            break;
        case 'optimal':
            statusText = tt('status_optimal');
            indicatorClass = 'passed';
            break;
        case 'uneven':
        case 'eye_shadow':
        case 'glare':
            statusText = ({
                uneven: state.currentLang === 'ru' ? 'Неравномерный свет' : 'Uneven lighting',
                eye_shadow: state.currentLang === 'ru' ? 'Тени вокруг глаз' : 'Shadows around eyes',
                glare: state.currentLang === 'ru' ? 'Засвет на лице' : 'Face glare'
            })[data.status];
            indicatorClass = 'failed';
            break;
        default:
            statusText = state.currentLang === 'ru' ? 'Освещение не проверено' : 'Lighting not verified';
            if (data.diagnostics?.minimum) {
                const { regions, minimum } = data.diagnostics;
                const labels = { leftCheek: ['левая щека','left cheek'], rightCheek: ['правая щека','right cheek'],
                    forehead: ['лоб','forehead'], leftPeriocular: ['левый глаз','left eye'], rightPeriocular: ['правый глаз','right eye'] };
                const missing = Object.keys(labels).filter(name => regions?.[name]?.sampleCount < minimum);
                if (missing.length) statusText += ': ' + missing.map(name =>
                    labels[name][state.currentLang === 'ru' ? 0 : 1] + ' ' + regions[name].sampleCount + '/' + minimum).join(', ');
            }
            indicatorClass = 'failed';
    }
    if (typeof statusText === 'undefined') {
        const missingKey = data.status === 'too_dark' ? 'status_too_dark'
            : data.status === 'too_bright' ? 'status_too_bright'
            : 'status_optimal';
        logMissingI18nOnce(missingKey, 'updateIlluminationIndicator');
    }
    
    statusEl.textContent = statusText;
    indicator.className = `indicator ${indicatorClass}`;
    state.indicatorsStatus.illumination = indicatorClass;
}

export function updateFaceIndicator(data) {
    const indicator = document.getElementById('FaceIndicator');
    const progressBar = document.getElementById('FaceProgress');
    const statusEl = document.getElementById('FaceStatus');
    
    if (data.status === "error") {
        progressBar.style.width = '0%';
        statusEl.textContent = translations[state.currentLang].status_error;
        indicator.className = 'indicator failed';
        state.indicatorsStatus.face = 'failed';
        return;
    }
    
    let progressValue, statusText, indicatorClass;
    
    if (!data.detected) {
        progressValue = 0;
        statusText = translations[state.currentLang].status_not_found;
        indicatorClass = 'failed';
    } else {
        progressValue = Math.min(data.size / 40 * 100, 100);
        
        switch(data.status) {
            case 'too_small':
            case 'too_large':
                statusText = data.status === 'too_small'
                    ? tt('status_too_small')
                    : tt('status_too_large');
                indicatorClass = 'failed';
                break;
            case 'out_of_zone':
                statusText = tt('status_out_of_zone');
                indicatorClass = 'failed';
                break;
            case 'tilted':
                statusText = tt('status_tilted');
                indicatorClass = 'failed';
                break;
            default: 
                statusText = tt('status_optimal');
                indicatorClass = 'passed';
        }
    }
    if (typeof statusText === 'undefined') {
        const keyByStatus = {
            too_small: 'status_too_small',
            too_large: 'status_too_large',
            out_of_zone: 'status_out_of_zone',
            tilted: 'status_tilted'
        };
        logMissingI18nOnce(keyByStatus[data.status] || 'status_optimal', 'updateFaceIndicator');
    }
    
    progressBar.style.width = progressValue + '%';
    statusEl.textContent = statusText;
    indicator.className = `indicator ${indicatorClass}`;
    state.indicatorsStatus.face = indicatorClass;
}

export function updatePoseIndicator(data) {
    const indicator = document.getElementById('PoseIndicator');
    const progressBar = document.getElementById('PoseProgress');
    const statusEl = document.getElementById('PoseStatus');
    
    if (data.status === "error") {
        progressBar.style.width = '0%';
        statusEl.textContent = translations[state.currentLang].status_error;
        indicator.className = 'indicator failed';
        state.indicatorsStatus.pose = 'failed';
        return;
    }
    
    const poseStatus = precheckPoseStatus(data);
    const measuredStatus = poseStatus === 'passed' ? 'stable'
        : data.status === 'stable' ? 'unknown' : data.status;
    let progressValue, statusText;
    
    switch(measuredStatus) {
        case 'no_face':
            progressValue = 0;
            statusText = tt('status_no_face');
            break;
        case 'partial_face':
            progressValue = 30;
            statusText = tt('status_partial_face');
            break;
        case 'off_center':
            progressValue = 50;
            statusText = tt('status_off_center');
            break;
        case 'tilted':
            progressValue = 60;
            statusText = tt('status_tilted');
            break;
        case 'unstable':
            progressValue = 70;
            statusText = tt('status_unstable');
            break;
        case 'stable':
            progressValue = 100;
            statusText = tt('status_stable');
            break;
        default:
            progressValue = 0;
            statusText = tt('status_checking');
    }
    if (typeof statusText === 'undefined') {
        const keyByStatus = {
            no_face: 'status_no_face',
            partial_face: 'status_partial_face',
            off_center: 'status_off_center',
            tilted: 'status_tilted',
            unstable: 'status_unstable',
            stable: 'status_stable'
        };
        logMissingI18nOnce(keyByStatus[data.status] || 'status_stable', 'updatePoseIndicator');
    }
    
    progressBar.style.width = progressValue + '%';
    statusEl.textContent = statusText;
    indicator.className = `indicator ${poseStatus}`;
    state.indicatorsStatus.pose = poseStatus;
}

export function updateVisibilityIndicator(data) {
    const indicator = document.getElementById('VisibilityIndicator');
    const progressBar = document.getElementById('VisibilityProgress');
    const statusEl = document.getElementById('VisibilityStatus');
    
    // Если нет данных о видимости
    if (!data) {
        progressBar.style.width = '0%';
        statusEl.textContent = translations[state.currentLang].status_waiting;
        indicator.className = 'indicator';
        state.indicatorsStatus.visibility = null;
        return;
    }
    
    // Если ошибка
    if (data.error) {
        progressBar.style.width = '0%';
        statusEl.textContent = translations[state.currentLang].status_error;
        indicator.className = 'indicator failed';
        state.indicatorsStatus.visibility = 'failed';
        return;
    }
    
    let progressValue, statusText, indicatorClass;
    
    // Используем score из FaceSegmenter (0-100)
    // The aggregate score does not penalize nose, mouth or chin occlusion.
    progressValue = data.score || 0;
    if (!data.isComplete && progressValue >= 100) progressValue = 0;
    
    if (data.isComplete) {
        // Лицо видно полностью
        statusText = tt('status_face_visible');
        indicatorClass = 'passed';
    } else if (data.issues && data.issues.length > 0) {
        // Есть проблемы с видимостью
        const issues = data.issues;
        
        if (issues.includes('hair_occlusion') || issues.includes('forehead_occluded')) {
            statusText = tt('status_hair_occlusion');
            indicatorClass = 'failed';
        } else if (issues.includes('left_side_occluded') || issues.includes('right_side_occluded')) {
            statusText = tt('status_face_occluded');
            indicatorClass = 'failed';
        } else if (issues.includes('left_cheek_occluded') || issues.includes('right_cheek_occluded')) {
            statusText = tt('status_partial_face');
            indicatorClass = 'failed';
        } else if (issues.includes('insufficient_face_visibility') || issues.includes('low_skin_visibility')) {
            statusText = tt('status_partial_face');
            indicatorClass = 'failed';
        } else {
            statusText = obstructionHint(issues) || tt('status_face_occluded');
            indicatorClass = 'failed';
        }
    } else {
        // Нет данных или неопределённый статус
        statusText = translations[state.currentLang].status_waiting;
        indicatorClass = '';
    }
    if (typeof statusText === 'undefined') {
        let key = 'status_waiting';
        if (data.isComplete) key = 'status_face_visible';
        else if (data.issues && data.issues.includes('hair_occlusion')) key = 'status_hair_occlusion';
        else if (data.issues && data.issues.includes('hand_on_face')) key = 'tip_hand_on_face';
        else if (data.issues && data.issues.length > 0) key = 'status_face_occluded';
        logMissingI18nOnce(key, 'updateVisibilityIndicator');
    }
    
    progressBar.style.width = progressValue + '%';
    statusEl.textContent = statusText;
    indicator.className = `indicator ${indicatorClass}`;
    state.indicatorsStatus.visibility = indicatorClass || null;
}

/**
 * Локальный анализ кадра (без бэкенда)
 * Использует PrecheckAnalyzer для анализа освещения, лица, позы и шеи
 * Использует FaceSegmenter для проверки видимости областей лица
 */
async function runLocalPrecheckAnalysis(videoElement, isCurrent, onFaceTime) {
    // Инициализируем анализатор если ещё не создан
    if (!state.runtime.localAnalyzer) {
        const paReady = !!window.PrecheckAnalyzerReady;
        if (window.PrecheckAnalyzerReady) {
            await window.PrecheckAnalyzerReady;
        }
        if (!isCurrent()) return null;
        dbg('precheck', 'PrecheckAnalyzerReady:resolved', { hadPromise: paReady });
        state.runtime.localAnalyzer = new PrecheckAnalyzer({
            // Emotion/FACS use the same landmarks, not the optional SDK classifier.
            outputFaceBlendshapes: resolveSignalProfile(state.runtime.invitationProtocolDefinition).id !== 'protocol_signals.v2',
            onError: () => dbgErr('precheck', 'face:initialization-failed')
        });
        dbg('precheck', 'PrecheckAnalyzer:instance:created', {});
    }

    // Инициализируем FaceSegmenter если ещё не создан
    if (!state.runtime.faceSegmenter) {
        const fsReady = !!window.FaceSegmenterReady;
        if (window.FaceSegmenterReady) {
            await window.FaceSegmenterReady;
        }
        if (!isCurrent()) return null;
        dbg('precheck', 'FaceSegmenterReady:resolved', { hadPromise: fsReady });
        state.runtime.faceSegmenter = new FaceSegmenter({
            segmentationType: 'selfie_multiclass',
            onError: () => dbgErr('precheck', 'segmentation:initialization-failed')
        });
        dbg('precheck', 'FaceSegmenter:instance:created', {});
    }
    
    try {
        // Анализируем кадр локально
        const sourceVideoTime = videoElement.currentTime;
        const faceStartedAt = performance.now();
        const results = await state.runtime.localAnalyzer.analyzeFrame(videoElement, { allowDelegateProbe: true });
        if (isCurrent() && !results?.error && results?.face?.detected === true) onFaceTime(performance.now() - faceStartedAt);
        results.sourceVideoTime = sourceVideoTime;
        if (!isCurrent()) return null;
        
        // Анализируем видимость областей лица через FaceSegmenter
        let visibilityResults = null;
        if (results.error || results.errorMessage) {
            results.visibility = { isComplete: false, score: 0, error: true, issues: ['analysis_error'] };
        } else {
            try {
                // Передаём landmarks из результатов Face Landmarker для более точного анализа
                const faceLandmarks = results.landmarks || null;
                visibilityResults = await state.runtime.faceSegmenter.segmentFrame(
                    getFramePixels(results) || videoElement, faceLandmarks, results.timestamp, true
                );
                if (!isCurrent()) return null;
                if (visibilityResults.issues?.includes('chin_hand_occluded')) {
                    // A previously enabled button cannot authorize an unresolved frame.
                    const button = document.getElementById('startCalibBtn');
                    if (button) button.disabled = true;
                    visibilityResults = await confirmChin(visibilityResults, results,
                        getFramePixels(results), state.runtime.faceSegmenter);
                    if (!isCurrent()) return null;
                }

                // Добавляем результаты видимости в общие результаты
                results.visibility = {
                    isComplete: visibilityResults.isComplete,
                    score: visibilityResults.score,
                    issues: visibilityResults.issues || [],
                    regions: visibilityResults.faceVisibility?.regions || {},
                    error: Boolean(visibilityResults.error),
                    timestamp: visibilityResults.timestamp
                };
            } catch (_) {
                if (!isCurrent()) return null;
                dbgErr('precheck', 'segmentation:failed');
                results.visibility = {
                    isComplete: false,
                    score: 0,
                    issues: (visibilityResults && visibilityResults.issues) || ['segmenter_error'],
                    error: true
                };
            }
        }
        
        // Сохраняем в историю для QC-метрик
        // Live calibration/segmentation still receives the complete frame. The
        // bounded diagnostic history has no landmark/blendshape consumers.
        const { landmarks, blendShapes, ...historyResult } = results;
        state.runtime.precheckFramesHistory.push(historyResult);
        
        // Ограничиваем размер истории (последние 100 кадров)
        if (state.runtime.precheckFramesHistory.length > 100) {
            state.runtime.precheckFramesHistory.shift();
        }
        
        return results;
        
    } catch (error) {
        if (!isCurrent()) return null;
        dbgErr('precheck', 'local-analysis:failed');
        return {
            error: true,
            errorMessage: 'local_analysis_failed',
            illumination: { value: 0, status: 'error' },
            face: { detected: false, size: 0, status: 'error' },
            pose: { status: 'error', isStable: false },
            neck: { visible: false, status: 'error' },
            visibility: { isComplete: false, score: 0, issues: ['analysis_error'], error: true },
            timestamp: Date.now()
        };
    }
}

function checkCalibrationReadiness() {
    if (!state.runtime.localAnalyzer || !state.runtime.precheckData) {
        return { ready: false, issues: ['analyzer_not_ready'] };
    }
    return state.runtime.localAnalyzer.checkCalibrationReadiness(state.runtime.precheckData);
}
