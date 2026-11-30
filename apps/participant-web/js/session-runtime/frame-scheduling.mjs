import { FrameLatency } from './frame-latency.mjs?v=20261127-maskrows1';

const WINDOW_MS = 5000;

// Diagnostic counters and fixed histograms only. Never drive scientific QC or
// retain images, model outputs or an unbounded per-frame/per-window timeline.
export class FrameScheduling {
    constructor(startedAt) {
        this.startedAt = startedAt;
        this.throughMs = startedAt;
        this.window = 0;
        this.sourceInWindow = 0;
        this.analysisInWindow = 0;
        this.notifications = 0;
        this.sourceFrames = 0;
        this.startedFrames = 0;
        this.completedFrames = 0;
        this.overwrittenNotifications = 0;
        this.lastNotificationAt = null;
        this.lastCompletedAt = null;
        this.notificationToStart = new FrameLatency();
        this.endToStart = new FrameLatency();
        this.timerLateness = new FrameLatency();
        this.analysisHistogram = new Float64Array(5001);
        this.histogramOverflow = false;
        this.minAnalysis = null;
        this.minSource = null;
        this.sourceAtMinAnalysis = null;
        this.below22 = 0;
        this.below25 = 0;
        this.sourceBelow25 = 0;
    }

    advance(now) {
        if (!Number.isFinite(now) || now < this.throughMs) return false;
        const index = Math.floor((now - this.startedAt) / WINDOW_MS);
        // No loop proportional to a long background/sleep gap.
        if (index > this.window) {
            this._finishWindows(this.analysisInWindow, this.sourceInWindow, 1);
            if (index - this.window > 1) this._finishWindows(0, 0, index - this.window - 1);
            this.window = index;
            this.sourceInWindow = 0;
            this.analysisInWindow = 0;
        }
        this.throughMs = now;
        return true;
    }

    _finishWindows(analysis, source, count) {
        if (analysis < this.analysisHistogram.length) this.analysisHistogram[analysis] += count;
        else this.histogramOverflow = true;
        if (this.minAnalysis === null || analysis < this.minAnalysis) {
            this.minAnalysis = analysis; this.sourceAtMinAnalysis = source;
        }
        this.minSource = this.minSource === null ? source : Math.min(this.minSource, source);
        if (analysis < 22 * 5) this.below22 += count;
        if (analysis < 25 * 5) this.below25 += count;
        if (source < 25 * 5) this.sourceBelow25 += count;
    }

    source(now, count, overwritten = false) {
        if (!Number.isSafeInteger(count) || count < 1 || !this.advance(now)) return;
        this.notifications++;
        this.sourceFrames += count;
        this.sourceInWindow += count;
        this.lastNotificationAt = now;
        if (overwritten) this.overwrittenNotifications++;
    }

    start(now) {
        if (!this.advance(now)) return;
        this.startedFrames++;
        if (this.lastNotificationAt !== null) this.notificationToStart.record(now - this.lastNotificationAt);
        if (this.lastCompletedAt !== null) this.endToStart.record(now - this.lastCompletedAt);
    }

    complete(now) {
        if (!this.advance(now)) return;
        this.completedFrames++;
        this.analysisInWindow++;
        this.lastCompletedAt = now;
    }

    timer(due, now) {
        if (Number.isFinite(due) && Number.isFinite(now) && now >= due) this.timerLateness.record(now - due);
    }

    median() {
        if (!this.window || this.histogramOverflow) return null;
        const lower = Math.floor((this.window + 1) / 2), upper = Math.floor(this.window / 2) + 1;
        let count = 0, a = null;
        for (let i = 0; i < this.analysisHistogram.length; i++) {
            count += this.analysisHistogram[i];
            if (a === null && count >= lower) a = i;
            if (count >= upper) return (a + i) / 10;
        }
        return null;
    }

    snapshot(now) {
        this.advance(now);
        return { schemaVersion: 'frame_scheduling.v1', scope: 'active_pipeline_run',
            notifications: this.notifications, sourceFrames: this.sourceFrames,
            startedFrames: this.startedFrames, completedFrames: this.completedFrames,
            overwrittenNotifications: this.overwrittenNotifications,
            notificationToStart: this.notificationToStart.snapshot(), endToStart: this.endToStart.snapshot(),
            timerLateness: this.timerLateness.snapshot(),
            fiveSecondWindows: { windowMs: WINDOW_MS, fullWindows: this.window,
                partialTailMs: this.throughMs - this.startedAt - this.window * WINDOW_MS,
                analysisFpsMin: this.minAnalysis === null ? null : this.minAnalysis / 5,
                sourceFpsMin: this.minSource === null ? null : this.minSource / 5,
                sourceFpsAtAnalysisMin: this.sourceAtMinAnalysis === null ? null : this.sourceAtMinAnalysis / 5,
                analysisFpsMedian: this.median(), analysisBelow22Windows: this.below22,
                analysisBelow25Windows: this.below25, sourceBelow25Windows: this.sourceBelow25 } };
    }
}
