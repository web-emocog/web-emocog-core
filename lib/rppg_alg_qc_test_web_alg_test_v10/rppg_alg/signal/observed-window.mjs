// Pick a measured, contiguous tail; never pad a short history into a full window.
export function observedWindowStart(series, endMs, maximumSec, minimumSec, maxGapMs, timeKey = 'tMs', cadenceAware = false) {
    if (!Array.isArray(series) || !Number.isFinite(endMs) || !Number.isFinite(maximumSec)
        || !Number.isFinite(minimumSec) || minimumSec <= 0 || maximumSec < minimumSec
        || !Number.isFinite(maxGapMs) || maxGapMs <= 0) return null;
    let earliest = Infinity;
    for (const points of series) {
        if (!Array.isArray(points) || points.length < 2) continue;
        let allowedGapMs = maxGapMs;
        if (cadenceAware) {
            const intervals = [];
            for (let i = 1; i < points.length; i++) {
                const gap = points[i]?.[timeKey] - points[i - 1]?.[timeKey];
                if (!Number.isFinite(gap) || gap <= 0) { intervals.length = 0; break; }
                intervals.push(gap);
            }
            if (!intervals.length) continue;
            intervals.sort((a, b) => a - b);
            const half = intervals.length >> 1;
            const cadence = intervals.length % 2 ? intervals[half] : (intervals[half - 1] + intervals[half]) / 2;
            if (cadence > maxGapMs) continue;
            allowedGapMs = 3 * Math.max(maxGapMs / 3, cadence);
        }
        let index = points.length - 1;
        const last = points[index]?.[timeKey];
        if (!Number.isFinite(last) || last > endMs || endMs - last > allowedGapMs) continue;
        let start = last;
        while (index > 0) {
            const previous = points[index - 1]?.[timeKey], current = points[index]?.[timeKey];
            if (!Number.isFinite(previous) || !Number.isFinite(current)
                || current - previous <= 0 || current - previous > allowedGapMs) break;
            start = previous;
            index--;
            if (start <= endMs - maximumSec * 1000) break;
        }
        if (last - start >= minimumSec * 1000) earliest = Math.min(earliest, start);
    }
    return Number.isFinite(earliest) ? Math.max(endMs - maximumSec * 1000, earliest) : null;
}
