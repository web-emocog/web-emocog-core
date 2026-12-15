import { TorsoPilot, WIDTH, HEIGHT, FS, boundedMultiscaleRate }
    from '../../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/torso-expansion.mjs?v=20261214-return3';

import { chestFraming } from './physiology-capture-policy.mjs?v=20261214-return3';

export function chestRegions(landmarks) {
    return chestFraming(landmarks, WIDTH, HEIGHT)?.regions ?? null;
}

function displaced(a, b) {
    const height = a[0][3] - a[0][1];
    return a.some((r,i) => r.some((v,j) => Math.abs(v - b[i][j]) > .42 * height));
}

export class TorsoRespirationCollector {
    constructor() {
        this.cfg = Object.freeze({ updateEveryMs: 1000, minWindowSec: 20 });
        this.rgba = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
        this.columns = new Uint32Array(WIDTH);
        this.sourceWidth = null;
        // Per pipeline, not per window: a framing reset must not erase the denominator.
        this.eligibleFrames = 0;
        this.sampledFrames = 0;
        this.reset();
    }

    samplingSummary() {
        return { targetHz: FS, eligibleFrames: this.eligibleFrames, sampledFrames: this.sampledFrames };
    }

    reset() {
        this.pilot = null; this.regions = null; this.lastFailureTick = -Infinity;
        this.coverageReason = 'warming_up';
    }

    update(t, landmarks, pixels) {
        if (!Number.isFinite(t)) return null;
        const { width, height, data } = pixels || {};
        const regions = chestRegions(landmarks);
        if (!regions || !Number.isInteger(width) || !Number.isInteger(height) || width < WIDTH || height < HEIGHT
            || !(data instanceof Uint8ClampedArray) || data.length !== width * height * 4) {
            if (this.pilot) this.reset();
            this.coverageReason = regions ? 'analysis_unavailable' : 'chest_out_of_frame';
            if (t - this.lastFailureTick < 1000) return null;
            this.lastFailureTick = t;
            return { estimatedAtMs: t, rate: null, score: null };
        }
        if (!this.pilot || displaced(this.regions, regions)) {
            this.regions = regions;
            this.pilot = new TorsoPilot(regions, { mode: 'multiscale' });
            this.coverageReason = 'warming_up';
        }
        this.eligibleFrames++;
        if (!this.pilot.wantsFrame(t)) return null;
        if (width !== this.sourceWidth) {
            for (let x = 0; x < WIDTH; x++) this.columns[x] = 4 * Math.floor((x + .5) * width / WIDTH);
            this.sourceWidth = width;
        }
        // Only the two regions and their one-pixel gradient margins are sampled.
        const x0 = this.regions[0][0] - 1, x1 = this.regions[1][2], y0 = this.regions[0][1] - 1, y1 = this.regions[0][3];
        for (let y = y0; y <= y1; y++) {
            const src = 4 * width * Math.floor((y + .5) * height / HEIGHT);
            for (let x = x0; x <= x1; x++) {
                const from = src + this.columns[x], to = 4 * (y * WIDTH + x);
                this.rgba[to] = data[from]; this.rgba[to+1] = data[from+1]; this.rgba[to+2] = data[from+2];
            }
        }
        const row = this.pilot.push(t, this.rgba);
        this.sampledFrames++;
        if (!row) return null;
        const rate = boundedMultiscaleRate(row.estimate?.rate, row.arms?.multiscale) ?? null;
        // A missing 20 s source window after motion is not a rejected spectral peak.
        this.coverageReason = rate !== null ? null : row.windowReady ? 'no_estimate' : 'warming_up';
        return { estimatedAtMs: t, rate,
            score: row.estimate?.confidence ?? null };
    }
}
