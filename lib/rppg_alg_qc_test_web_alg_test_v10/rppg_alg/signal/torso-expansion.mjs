import { estimateRespirationRate } from './respiration.js?v=20261107-resp1';

export const METHOD = 'research.torso_affine_expansion.v2';
export const CONSERVATIVE_METHOD = 'research.torso_multiscale_bounded.v3';
export const WIDTH = 320, HEIGHT = 180, FS = 15, WINDOW_MS = 20000;
const PERIOD_MS = 1000 / FS;
const MAX_INTERVAL_MS = 135;
// Preserve the old timing tolerance at 15 Hz, but apply it to a fixed grid,
// not the last (possibly late) frame. Never replay a missed frame.
const EARLY_MS = PERIOD_MS - 58;

export function boundedMultiscaleRate(baseline, multiscale) {
    if (!Number.isFinite(baseline) || !Number.isFinite(multiscale)) return baseline;
    return baseline + Math.max(-1, Math.min(1, .75 * (multiscale - baseline)));
}

export function rgbaToLuma(rgba, out) {
    for (let i = 0, j = 0; i < out.length; i++, j += 4) {
        out[i] = (54 * rgba[j] + 183 * rgba[j + 1] + 19 * rgba[j + 2]) / 256;
    }
}

function solve(matrix, n) {
    for (let i = 0; i < n; i++) {
        let p = i;
        for (let j = i + 1; j < n; j++) if (Math.abs(matrix[j][i]) > Math.abs(matrix[p][i])) p = j;
        if (Math.abs(matrix[p][i]) < 1e-8) return null;
        [matrix[i], matrix[p]] = [matrix[p], matrix[i]];
        const v = matrix[i][i];
        for (let j = i; j <= n; j++) matrix[i][j] /= v;
        for (let k = 0; k < n; k++) if (k !== i) {
            const f = matrix[k][i];
            for (let j = i; j <= n; j++) matrix[k][j] -= f * matrix[i][j];
        }
    }
    return matrix.map(row => row[n]);
}

export function estimateExpansion(previous, current, width, height, rect) {
    const [x0, y0, x1, y1] = rect;
    if (![x0, y0, x1, y1].every(Number.isInteger) || x0 < 1 || y0 < 1 || x1 > width - 1
        || y1 > height - 1 || x1 - x0 < 16 || y1 - y0 < 16) return null;
    const center = (y0 + y1) / 2, half = (y1 - y0) / 2;
    const design = new Float64Array(5);
    function fit(initial) {
        const a = Array.from({ length: 5 }, () => new Float64Array(6));
        let support = 0, residual = 0;
        for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
            const i = y * width + x;
            const old = previous[i], fresh = current[i];
            if (old < 12 || old > 247 || fresh < 12 || fresh > 247) continue;
            const dx = (previous[i+1] - previous[i-1] + current[i+1] - current[i-1]) / 4;
            const dy = (previous[i+width] - previous[i-width] + current[i+width] - current[i-width]) / 4;
            if (Math.abs(dx) + Math.abs(dy) < 3) continue;
            design[0] = -dx; design[1] = -dy; design[2] = -dy * (y - center) / half;
            design[3] = 8; design[4] = (old - 128) / 12;
            const change = fresh - old;
            let error = change;
            if (initial) for (let j = 0; j < 5; j++) error -= design[j] * initial[j];
            const weight = initial ? Math.min(1, 4 / Math.max(1e-8, Math.abs(error))) : 1;
            residual += weight * error * error;
            for (let j = 0; j < 5; j++) {
                for (let k = j; k < 5; k++) a[j][k] += weight * design[j] * design[k];
                a[j][5] += weight * design[j] * change;
            }
            support++;
        }
        if (support < 36 || a[2][2] / support < 1) return null;
        for (let j = 0; j < 5; j++) for (let k = 0; k < j; k++) a[j][k] = a[k][j];
        const beta = solve(a, 5);
        if (!beta || !beta.every(Number.isFinite)) return null;
        return { beta, residual: Math.sqrt(residual / support) };
    }
    const coarse = fit(null);
    const measured = coarse && fit(coarse.beta);
    if (!measured || measured.residual > 12) return null;
    const [dx, dy, strain] = measured.beta;
    if (Math.hypot(dx, dy) > 3 || Math.abs(strain) > .75) return null;
    return strain / half;
}

function windowIncrements(points, end, windowMs = WINDOW_MS) {
    const start = end - windowMs;
    if (points.length < 9 * windowMs / 1000 || points[0].t > start + 75) return null;
    let j = 0, total = 0;
    const values = [];
    for (let i = 0; i <= FS * windowMs / 1000; i++) {
        const t = start + i * 1000 / FS;
        while (j + 1 < points.length - 1 && points[j+1].t < t) j++;
        const a = points[j], b = points[j+1];
        if (!b || b.t - a.t > MAX_INTERVAL_MS) return null;
        const w = Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
        total += a.v * (1 - w) + b.v * w;
        values.push(total);
    }
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const center = (values.length - 1) / 2;
    let slope = 0, variance = 0;
    for (let i = 0; i < values.length; i++) {
        slope += (i - center) * (values[i] - mean);
        variance += (i - center) ** 2;
    }
    return values.map((x, i) => x - mean - slope / variance * (i - center));
}

// Windowed sine/cosine regression estimates a fresh periodic component without
// the bandpass roll-off of the baseline. This is only an offline pilot arm.
export function harmonicRespiration(values, fs = FS) {
    if (!values || values.length < fs * 10 || !values.every(Number.isFinite)) return null;
    const n = values.length, center = (n - 1) / 2;
    const weights = values.map((_v, i) => .5 - .5 * Math.cos(2 * Math.PI * i / (n - 1)));
    const energy = values.reduce((sum, v, i) => sum + weights[i] * v * v, 0);
    if (energy <= 1e-14) return null;
    const coherence = rate => {
        const omega = 2 * Math.PI * rate / (60 * fs);
        let c = 0, s = 0, cc = 0, ss = 0;
        // Even window weights and centered times make sin and cos orthogonal.
        for (let i = 0; i < n; i++) {
            const x = Math.cos(omega * (i - center)), y = Math.sin(omega * (i - center)), w = weights[i];
            c += w * values[i] * x; s += w * values[i] * y;
            cc += w * x * x; ss += w * y * y;
        }
        return (c * c / cc + s * s / ss) / energy;
    };
    const step = .25;
    let best = 6, score = -Infinity;
    for (let rate = 6; rate <= 24; rate += step) {
        const q = coherence(rate);
        if (q > score) { best = rate; score = q; }
    }
    if (best > 6 && best < 24) {
        const left = coherence(best - step), right = coherence(best + step);
        const curve = left - 2 * score + right;
        if (curve < -1e-8) best += step * Math.max(-.5, Math.min(.5, .5 * (left - right) / curve));
    }
    return { rate: best, confidence: Math.min(1, score) };
}

function agreeOrBest(candidates, radius = 2) {
    const sorted = candidates.toSorted((a, b) => b.confidence - a.confidence);
    if (!sorted.length) return null;
    const [a, b] = sorted;
    if (!b || Math.abs(a.rate - b.rate) > radius) return a;
    const wa = .2 + a.confidence, wb = .2 + b.confidence;
    return { rate: (wa * a.rate + wb * b.rate) / (wa + wb), confidence: a.confidence };
}

export class TorsoPilot {
    constructor(regions, { comparison = false, mode = 'baseline' } = {}) {
        this.regions = regions.map(rect => rect.slice());
        this.buffers = this.regions.map(() => []);
        this.previous = null;
        this.previousT = null;
        this.nextDue = null;
        this.lastEstimateT = -Infinity;
        this.scratch = new Float32Array(WIDTH * HEIGHT);
        this.comparison = comparison || mode === 'multiscale';
        this.earlyComparison = comparison;
    }

    wantsFrame(t) {
        return Number.isFinite(t) && (this.previousT === null ||
            (t - this.previousT >= PERIOD_MS / 2 - 1 && t >= this.nextDue - EARLY_MS));
    }

    push(t, rgba) {
        if (!this.wantsFrame(t) || rgba?.length !== 4 * WIDTH * HEIGHT) return null;
        const dt = this.previousT === null ? Infinity : t - this.previousT;
        const restart = dt > MAX_INTERVAL_MS;
        this.nextDue = restart || t >= this.nextDue + PERIOD_MS ? t + PERIOD_MS : this.nextDue + PERIOD_MS;
        rgbaToLuma(rgba, this.scratch);
        for (let k = 0; k < this.regions.length; k++) {
            const v = this.previous && !restart
                ? estimateExpansion(this.previous, this.scratch, WIDTH, HEIGHT, this.regions[k]) : null;
            const points = this.buffers[k];
            if (v === null) points.length = 0;
            // Strain measures displacement over dt. Convert to one 15 Hz step
            // before integration, e.g. for alternating 50/100 ms at 20 fps.
            else points.push({ t, v: v * PERIOD_MS / dt });
            while (points[0]?.t < t - (this.comparison ? 28000 : WINDOW_MS) - 140) points.shift();
        }
        const swap = this.previous;
        this.previous = this.scratch;
        this.scratch = swap || new Float32Array(WIDTH * HEIGHT);
        this.previousT = t;
        if (t - this.lastEstimateT < 975) return null;
        this.lastEstimateT = t;
        const results = [];
        let windowReady = false;
        const harmonic20 = [], harmonic28 = [], early = [];
        for (const points of this.buffers) {
            const span = windowIncrements(points, t);
            if (!span) {
                if (this.earlyComparison) {
                    const short = harmonicRespiration(windowIncrements(points, t, 14000));
                    if (short?.confidence >= .75 && short.rate * 14 / 60 >= 2.5) early.push(short);
                }
                continue;
            }
            windowReady = true;
            const out = estimateRespirationRate(span, FS, [.10, .40]);
            if (Number.isFinite(out?.bpm) && out.bpm >= 6 && out.bpm <= 24 && Number.isFinite(out.conf))
                results.push({ tMs: t, rate: out.bpm, confidence: out.conf, methodVersion: METHOD });
            if (this.comparison) {
                const short = harmonicRespiration(span);
                const long = harmonicRespiration(windowIncrements(points, t, 28000));
                if (short) harmonic20.push(short);
                if (long) harmonic28.push(long);
            }
        }
        const estimate = results.sort((a, b) => b.confidence - a.confidence)[0] || null;
        const row = { tMs: t, estimate, windowReady };
        if (!this.comparison) return row;
        if (!estimate) {
            return early.length === 2 && Math.abs(early[0].rate - early[1].rate) <= 1.2
                ? { ...row, earlyRate: (early[0].rate + early[1].rate) / 2 } : row;
        }
        const dual20 = agreeOrBest(results);
        const short = agreeOrBest(harmonic20) ?? estimate;
        const long = agreeOrBest(harmonic28);
        return { ...row, arms: { dual20: dual20.rate, harmonic20: short.rate, harmonic28: long?.rate ?? short.rate,
            multiscale: long && Math.abs(long.rate - short.rate) <= 2.5
                ? (short.rate + long.rate) / 2 : short.rate } };
    }
}
