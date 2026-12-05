// Local-only causal filters. Every result still requires a fresh measurement at
// that timestamp; a gap never generates a row or carries a previous result.
const median = values => {
    const ordered = values.toSorted((a, b) => a - b);
    const mid = Math.floor(ordered.length / 2);
    return ordered.length % 2 ? ordered[mid] : (ordered[mid-1] + ordered[mid]) / 2;
};

export class RateQualityPilot {
    constructor({ gapMs, impulse, agreement }) {
        this.gapMs = gapMs;
        this.impulse = impulse;
        this.agreement = agreement;
        this.history = [];
    }

    reset() { this.history.length = 0; }

    push(t, rate, optical = [], confidence = null) {
        const previous = this.history.at(-1);
        if (!Number.isFinite(t) || !Number.isFinite(rate)) {
            this.reset();
            return null;
        }
        if (previous && t <= previous.t) return null;
        if (previous && t - previous.t > this.gapMs) this.reset();
        const history = this.history.map(row => row.rate);
        let guarded = rate, opticalGuarded = rate, opticalAgreement = rate;
        const votes = optical.filter(Number.isFinite);
        const agrees = votes.length >= 2 && Math.max(...votes) - Math.min(...votes) <= this.agreement;
        const alternate = agrees ? median(votes) : null;
        const regionBlend = alternate === null ? rate : (rate + alternate) / 2;
        if (history.length >= 3) {
            const center = median(history);
            const mad = median(history.map(value => Math.abs(center - value)));
            const delta = rate - center;
            const prevDelta = history.at(-1) - center;
            const sustained = Math.sign(delta) === Math.sign(prevDelta) && Math.abs(prevDelta) >= .6 * Math.abs(delta);
            const isImpulse = Math.abs(delta) >= Math.max(this.impulse, 3 * mad) && !sustained;
            const near = optical.filter(value => Number.isFinite(value) && Math.abs(value - center) <= this.agreement);
            // Stronger arm needs a second measurement of the current window.
            if (isImpulse && near.length >= 2 && Math.max(...near) - Math.min(...near) <= this.agreement)
                opticalGuarded = median(near);
            if (isImpulse) guarded = .25 * rate + .75 * center;
            if (!sustained && Number.isFinite(confidence) && confidence < .65) {
                if (alternate !== null && Math.abs(alternate - center) <= this.agreement
                    && Math.abs(alternate - rate) >= 3) opticalAgreement = .2 * rate + .8 * alternate;
            }
        }
        this.history.push({ t, rate });
        if (this.history.length > 5) this.history.shift();
        return { median3: this.history.length >= 3 ? median(this.history.slice(-3).map(row => row.rate)) : rate,
            guarded, opticalGuarded, opticalAgreement, regionBlend };
    }
}
