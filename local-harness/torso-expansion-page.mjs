import { METHOD, CONSERVATIVE_METHOD, TorsoPilot, WIDTH, HEIGHT, boundedMultiscaleRate } from './torso-expansion-pilot.mjs';

const $ = id => document.getElementById(id);
const video = $('video'), status = $('status'), download = $('download');
const canvas = document.createElement('canvas');
canvas.width = WIDTH;
canvas.height = HEIGHT;
const context = canvas.getContext('2d', { willReadFrequently: true });
const estimates = [];
const MAX_ROWS = 28800;
let pilot, sourceUrl, handle = null, truncated = false;
let observed = 0, last = null;
const selectedMethod = () => $('method').value === 'multiscale' ? CONSERVATIVE_METHOD : METHOD;

function reset() {
    const x = $('x').valueAsNumber, y = $('y').valueAsNumber;
    pilot = new TorsoPilot([[137+x,115+y,176+x,160+y], [157+x,115+y,200+x,160+y]],
        { comparison: selectedMethod() === CONSERVATIVE_METHOD });
    $('regions').setAttribute('transform', `translate(${x} ${y})`);
    last = null;
}

function stop() {
    if (handle !== null) video.cancelVideoFrameCallback(handle);
    handle = null;
    reset();
}

function schedule() {
    if (handle !== null || video.paused || video.ended || document.hidden) return;
    if (typeof video.requestVideoFrameCallback !== 'function') {
        status.textContent = 'Для пилота нужен браузер с requestVideoFrameCallback.';
        return;
    }
    handle = video.requestVideoFrameCallback((_now, meta) => {
        handle = null;
        if (video.paused || video.seeking || document.hidden) return;
        try {
            const t = meta.mediaTime * 1000;
            if (pilot.wantsFrame(t)) {
                context.drawImage(video, 0, 0, WIDTH, HEIGHT);
                const row = pilot.push(t, context.getImageData(0, 0, WIDTH, HEIGHT).data);
                if (row) {
                    const base = row.estimate;
                    const estimate = base && selectedMethod() === CONSERVATIVE_METHOD
                        ? { tMs: base.tMs, rate: boundedMultiscaleRate(base.rate, row.arms?.multiscale),
                            methodVersion: CONSERVATIVE_METHOD, baselineScore: base.confidence }
                        : base;
                    if (estimate && t > (estimates.at(-1)?.tMs ?? -Infinity)) {
                        const gap = last === null ? 0 : t - last;
                        const connected = gap > 0 && gap <= 1300;
                        if (estimates.length < MAX_ROWS) {
                            if (connected) observed += gap;
                            estimates.push({ ...estimate, connectsPrevious: connected });
                            last = t;
                        } else truncated = true;
                        download.disabled = false;
                        status.textContent = `Свежая оценка: ${estimate.rate.toFixed(1)} дых/мин. Точек: ${estimates.length}.`;
                    } else {
                        last = null;
                        status.textContent = 'Нет свежей оценки: накопление окна или недостаточно движения в выделенных областях.';
                    }
                }
            }
        } catch (_) {
            stop();
            status.textContent = 'Не удалось обработать кадр. Выберите локальный видеофайл другой кодировки.';
            return;
        }
        schedule();
    });
}

function clearMeasure() {
    estimates.length = 0;
    observed = 0;
    truncated = false;
    download.disabled = true;
}

$('file').addEventListener('change', () => {
    const file = $('file').files[0];
    if (!file) return;
    video.pause();
    stop();
    clearMeasure();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = URL.createObjectURL(file);
    video.src = sourceUrl;
    status.textContent = 'Настройте области и запустите видео.';
});
$('method').addEventListener('change', () => {
    video.pause();
    stop();
    clearMeasure();
    if (sourceUrl) video.currentTime = 0;
    status.textContent = sourceUrl ? 'Режим изменён. Запустите видео с начала.' : 'Видео не выбрано.';
});
for (const id of ['x','y']) $(id).addEventListener('input', reset);
for (const event of ['pause','seeking','ended','error']) video.addEventListener(event, stop);
for (const event of ['play','seeked']) video.addEventListener(event, schedule);
document.addEventListener('visibilitychange', () => document.hidden ? stop() : schedule());
window.addEventListener('pagehide', () => { stop(); if (sourceUrl) URL.revokeObjectURL(sourceUrl); });

download.addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify({ methodVersion: selectedMethod(),
        clock: 'media_timestamp_ms', truncated, observedMs: observed, samples: estimates })], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'torso-expansion-research.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
});
reset();
