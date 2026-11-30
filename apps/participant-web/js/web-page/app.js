// DEPRECATED: use mvp_with_precheck_1-updated.html with app-updated.js / tests-updated.js
console.warn('[DEPRECATED] js/web-page/app.js — official entrypoint: mvp_with_precheck_1-updated.html + app-updated.js');

// 1. Импорты всех модулей
import { state, getCurrentTaskContext, getRelativeSessionTimeMs } from './state.js?v=20261025-1';
import { 
    setLanguage, 
    nextStep, 
    toggleConsent, 
    generateIdsAndProceed, 
    copyIds, 
    checkForm, 
    validateEmailField, 
    collectTechDataAndProceed, 
    updateFinalStepWithQC,
    stopPreCheckOnLeave,
    downloadData 
} from './ui.js?v=20261127-maskrows1';

import { 
    startPreCheck, 
    stopPreCheck
} from './precheck.js?v=20261127-maskrows1';

import { 
    startCalibration, 
    finishSession 
} from './tests.js?v=20261130-fixations1';

// Функции доступные для HTML
window.setLanguage = setLanguage;
window.nextStep = nextStep;
window.copyIds = copyIds;
window.validateEmailField = validateEmailField;
window.downloadData = downloadData;

/**
 * Принимает данные взгляда
 * Необходимо вызывает при получении новых координат 
 * handleGazeUpdate({ 
 * x: 100, 
 * y: 200, 
 * t: Date.now()
 * });
 * Если лицо потеряно или взгляд не определен handleGazeUpdate(null);
 */
export function handleGazeUpdate(gazeData) {
    const customDot = document.getElementById('customGazeDot');
    
    if (!gazeData || gazeData.x === null || gazeData.y === null) {
        state.runtime.currentGaze = { x: null, y: null };
        if (customDot) customDot.style.display = 'none';
        
        if (state.runtime.qcMetrics && state.runtime.qcMetrics.isRunning()) {
            state.runtime.qcMetrics.addGazePoint(null, state.runtime.lastPoseData);
        }
        return;
    }

    // Обработка валидных данных
    const x = Math.round(gazeData.x);
    const y = Math.round(gazeData.y);
    const t = gazeData.t || gazeData.timestamp || Date.now();

    state.runtime.currentGaze = { x, y };
    const phase = state.runtime.currentPhase || null;
    const taskContext = getCurrentTaskContext();
    const screenWidth = window.innerWidth || 1;
    const screenHeight = window.innerHeight || 1;
    // Берём честный onScreen из gaze-tracker (считается по correctedX/correctedY до clamp).
    const onScreen = typeof gazeData.onScreen === 'boolean'
        ? gazeData.onScreen
        : (x >= 0 && x <= screenWidth && y >= 0 && y <= screenHeight);
    const clipped = typeof gazeData.clipped === 'boolean' ? gazeData.clipped : !onScreen;
    const confidence = Number.isFinite(gazeData.confidence) ? gazeData.confidence : null;

    // Визуализация 
    if (customDot && (state.flags.isRecording || state.flags.isValidating)) {
        customDot.style.display = 'block';
        customDot.style.left = `${x}px`;
        customDot.style.top = `${y}px`;
    } else if (customDot) {
        customDot.style.display = 'none';
    }

    // Запись сырых данных в сессию
    if (state.flags.isRecording) {
        state.sessionData.eyeTracking.push({
            x,
            y,
            t,
            tRelMs: getRelativeSessionTimeMs(t),
            phase,
            blockId: taskContext.blockId ?? null,
            trialId: taskContext.trialId ?? null,
            stimulusId: taskContext.stimulusId ?? null,
            stimulusType: taskContext.stimulusType ?? null,
            expectedResponse: taskContext.expectedResponse ?? null,
            onScreen,
            clipped,
            confidence,
            modelX: Number.isFinite(gazeData.modelX) ? gazeData.modelX : null,
            modelY: Number.isFinite(gazeData.modelY) ? gazeData.modelY : null,
            correctedX: Number.isFinite(gazeData.correctedX) ? gazeData.correctedX : null,
            correctedY: Number.isFinite(gazeData.correctedY) ? gazeData.correctedY : null,
            screenWidth,
            screenHeight
        });
    }

    // Отправка в QC Metrics (с данными позы для pose-based offscreen inference).
    // Передаём честный onScreen, чтобы счётчики не пересчитывались на зажатых координатах.
    if (state.runtime.qcMetrics && state.runtime.qcMetrics.isRunning()) {
        state.runtime.qcMetrics.addGazePoint({ x, y, onScreen }, state.runtime.lastPoseData);
    }
}

window.handleGazeUpdate = handleGazeUpdate;

/**
 * Принимает eye-signal sample (EAR / iris proxy) из кадрового анализа.
 */
export function handleEyeSignalUpdate(signalData) {
    if (!signalData || !Number.isFinite(signalData.t)) return;

    const phase = state.runtime.currentPhase || null;
    const taskContext = getCurrentTaskContext();
    const sample = {
        t: signalData.t,
        tRelMs: getRelativeSessionTimeMs(signalData.t),
        phase,
        blockId: taskContext.blockId ?? null,
        trialId: taskContext.trialId ?? null,
        stimulusId: taskContext.stimulusId ?? null,
        stimulusType: taskContext.stimulusType ?? null,
        expectedResponse: taskContext.expectedResponse ?? null,
        leftEAR: Number.isFinite(signalData.leftEAR) ? signalData.leftEAR : null,
        rightEAR: Number.isFinite(signalData.rightEAR) ? signalData.rightEAR : null,
        earAvg: Number.isFinite(signalData.earAvg) ? signalData.earAvg : null,
        bothOpen: signalData.bothOpen === true,
        leftIrisRadius: Number.isFinite(signalData.leftIrisRadius) ? signalData.leftIrisRadius : null,
        rightIrisRadius: Number.isFinite(signalData.rightIrisRadius) ? signalData.rightIrisRadius : null,
        leftEyeWidth: Number.isFinite(signalData.leftEyeWidth) ? signalData.leftEyeWidth : null,
        rightEyeWidth: Number.isFinite(signalData.rightEyeWidth) ? signalData.rightEyeWidth : null,
        pupilProxy: Number.isFinite(signalData.pupilProxy) ? signalData.pupilProxy : null
    };

    state.runtime.lastEyeSignal = sample;
    if (state.flags.isRecording) {
        state.sessionData.eyeSignals.push(sample);
    }
}

window.handleEyeSignalUpdate = handleEyeSignalUpdate;


document.addEventListener('DOMContentLoaded', () => {
    console.log('App initialized');

    // Кнопка "Начать исследование" (шаг 1)
    const btnStartIntro = document.getElementById('btnStartIntro');
    if (btnStartIntro) {
        btnStartIntro.addEventListener('click', () => nextStep(2));
    }

    // Переключатель согласия (чекбокс)
    const consentCheck = document.getElementById('consentCheck');
    if (consentCheck) {
        consentCheck.addEventListener('change', toggleConsent);
    }

    // Кнопка подтверждения согласия (шаг 2)
    const consentBtn = document.getElementById('consentBtn');
    if (consentBtn) {
        consentBtn.addEventListener('click', generateIdsAndProceed);
    }
    
    const emailInput = document.getElementById('userEmail');
    if (emailInput) {
        emailInput.addEventListener('blur', validateEmailField);
    }

    // Кнопка сбора тех. данных (шаг 3)
    const step3Btn = document.getElementById('step3NextBtn');
    if (step3Btn) {
        step3Btn.addEventListener('click', collectTechDataAndProceed);
    }

    const userForm = document.getElementById('userForm');
    if (userForm) {
        userForm.addEventListener('input', checkForm);
        userForm.addEventListener('change', checkForm);
    }

    // Кнопка отправки анкеты (шаг 4)
    const formBtn = document.getElementById('formBtn');
    if (formBtn) {
        formBtn.addEventListener('click', (e) => {
            e.preventDefault();
            
            const isValid = checkForm();
            
            if (isValid) {
                nextStep(5);
            }
        });
    }

    // Кнопка запуска проверки камеры (шаг 5)
    const startPrecheckBtn = document.getElementById('startPrecheckBtn');
    if (startPrecheckBtn) {
        startPrecheckBtn.addEventListener('click', startPreCheck);
    }

    // Кнопка перехода к калибровке (появляется после успешного пречека)
    const startCalibBtn = document.getElementById('startCalibBtn');
    if (startCalibBtn) {
        startCalibBtn.addEventListener('click', startCalibration);
    }

    // Кнопка скачивания JSON (шаг 6)
    const downloadBtn = document.getElementById('downloadBtn');
    if (downloadBtn) {
        downloadBtn.addEventListener('click', () => {
            downloadData();
        });
    }

    // Кнопка перезапуска (шаг 6)
    const restartBtn = document.getElementById('restartBtn');
    if (restartBtn) {
        restartBtn.addEventListener('click', () => {
            window.location.reload();
        });
    }

    // Обработчики для кнопок переключения языка (если у них нет onclick)
    const langRu = document.getElementById('langRu');
    const langEn = document.getElementById('langEn');
    if (langRu) langRu.addEventListener('click', () => setLanguage('ru'));
    if (langEn) langEn.addEventListener('click', () => setLanguage('en'));

    // Устанавливаем начальный язык из состояния
    setLanguage(state.currentLang);
});

// 4. Очистка ресурсов при закрытии страницы
window.addEventListener('beforeunload', () => {
    stopPreCheckOnLeave();
});
