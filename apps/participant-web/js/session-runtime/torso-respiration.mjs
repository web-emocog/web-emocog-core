import { TorsoPilot, WIDTH, HEIGHT, boundedMultiscaleRate }
    from '../../../../lib/rppg_alg_qc_test_web_alg_test_v10/rppg_alg/signal/torso-expansion.mjs?v=20261204-integrate1';

export function chestRegions(landmarks) {
    const nose = landmarks?.[1], top = landmarks?.[10], chin = landmarks?.[152];
    if (![nose, top, chin].every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))) return null;
    const facePx = Math.hypot((chin.x - top.x) * WIDTH, (chin.y - top.y) * HEIGHT);
    if (facePx < 23 || facePx > 105) return null;
    const x = nose.x * WIDTH, y = nose.y * HEIGHT;
    const low = Math.round(y + .5 * facePx), high = Math.round(y + 1.32 * facePx);
    const positions = [[-.61,.11],[-.24,.55]];
    const regions = positions.map(([a,b]) => [Math.round(x + a * facePx), low, Math.round(x + b * facePx), high]);
    return regions.every(([x0,y0,x1,y1]) => x0 >= 1 && y0 >= 1 && x1 < WIDTH && y1 < HEIGHT
        && x1 - x0 >= 16 && y1 - y0 >= 16) ? regions : null;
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
        this.reset();
    }

    reset() {
        this.pilot = null; this.regions = null; this.lastFailureTick = -Infinity;
        this.coverageReason = 'warming_up';
    }

    update(t, landmarks, pixels) {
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
        if (!row) return null;
        const rate = boundedMultiscaleRate(row.estimate?.rate, row.arms?.multiscale) ?? null;
        this.coverageReason = rate === null ? 'no_estimate' : null;
        return { estimatedAtMs: t, rate,
            score: row.estimate?.confidence ?? null };
    }
}
