(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WecogPhysiologyExplorer = api;
})(globalThis, function () {
    'use strict';
    function lowerBound(rows, at) {
        let left = 0, right = rows.length;
        while (left < right) {
            const middle = (left + right) >>> 1;
            if (rows[middle].tMs < at) left = middle + 1;
            else right = middle;
        }
        return left;
    }
    function covered(rows, start, end, visit) {
        let total = 0;
        for (let i = Math.max(1, lowerBound(rows, start)); i < rows.length; i++) {
            const current = rows[i], previous = rows[i - 1];
            if (previous.tMs >= end) break;
            const a = Math.max(start, previous.tMs), b = Math.min(end, current.tMs);
            if (current.connectsPrevious && b > a) {
                total += b - a;
                visit?.(a, b, previous, current);
            }
        }
        return total;
    }
    function missing(rows, start, end) {
        const gaps = [];
        let at = start;
        covered(rows, start, end, (a, b) => {
            if (a > at) gaps.push({ startMs: at, endMs: a });
            at = b;
        });
        if (at < end) gaps.push({ startMs: at, endMs: end });
        return gaps;
    }
    function attributedGaps(rows, start, end, diagnosed = [], rejectedEdges = []) {
        // The recorded reason takes precedence over a threshold-derived reason.
        const sources = [diagnosed, rejectedEdges];
        const positions = [0, 0];
        const result = [];
        for (const gap of missing(rows, start, end)) {
            let at = gap.startMs;
            while (at < gap.endMs) {
                const next = sources.map((list, i) => {
                    while (positions[i] < list.length && list[positions[i]].endMs <= at) positions[i]++;
                    return list[positions[i]];
                });
                const reason = next.find(row => row?.startMs <= at)?.reason ?? 'unknown';
                const boundary = Math.min(gap.endMs, ...next.map(row => !row ? Infinity
                    : row.startMs > at ? row.startMs : row.endMs));
                const last = result.at(-1);
                if (last?.endMs === at && last.reason === reason) last.endMs = boundary;
                else result.push({ startMs: at, endMs: boundary, reason });
                at = boundary;
            }
        }
        return result;
    }
    function rejectedEdges(all, profile, start, end) {
        const gaps = [];
        if (profile.threshold > .2) covered(all, start, end, (startMs, endMs, a, b) => {
            if (a.confidence < profile.threshold || b.confidence < profile.threshold)
                gaps.push({ startMs, endMs, reason: 'profile_threshold' });
        });
        return gaps;
    }
    function slice(rows, start, end) {
        return rows.slice(lowerBound(rows, start), lowerBound(rows, end));
    }
    function zoomRange(through, anchor, duration) {
        const width = Math.min(through, duration);
        const start = Math.max(0, Math.min(through - width, Math.round(anchor - width / 2)));
        return { start, end: start + width };
    }
    function coverageOrder(values) {
        let duration = 0, observed = 0;
        for (const value of values) {
            if (!Number.isFinite(value?.percent) || !(value.measuredDurationMs > 0)) continue;
            duration += value.measuredDurationMs;
            observed += value.observedMs ?? value.percent / 100 * value.measuredDurationMs;
        }
        return duration ? observed / duration : Infinity;
    }
    function csvCell(value) {
        if (value == null) return '';
        const string = String(value);
        const safe = typeof value === 'string' && /^[\s]*[=+@-]|^[\t\r\n]/.test(string) ? "'" + string : string;
        return /[",\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
    }
    function csv({ start, end, profile, channels, sampleScope, incomplete, gapLogIncomplete }) {
        const header = ['kind','channel','profile','method','unit','start_ms','end_ms','value','score','connected_to_previous',
            'gap_reason','slice_start_ms','slice_end_ms','sample_scope','series_incomplete','gap_log_incomplete'];
        const result = [header.join(',')];
        for (const { id, method, unit, rows, gaps, truncated } of channels) {
            const prefix = [id, id === 'heartRate' ? profile : '', method, unit];
            const suffix = [start, end, sampleScope, Boolean(incomplete || truncated), gapLogIncomplete];
            const boundaries = [];
            covered(rows, start, end, (a, b, previous, current) => {
                if (previous.tMs < start || current.tMs >= end) boundaries.push({ startMs: a, endMs: b });
            });
            let i = 0, j = 0, k = 0;
            const points = slice(rows, start, end);
            while (i < points.length || j < gaps.length || k < boundaries.length) {
                const nextGap = gaps[j]?.startMs ?? Infinity;
                const nextBoundary = boundaries[k]?.startMs ?? Infinity;
                let row;
                if (i < points.length && points[i].tMs <= Math.min(nextGap, nextBoundary)) {
                    const point = points[i];
                    row = ['estimate', ...prefix, point.tMs, '', point.bpm, point.confidence, i > 0 && point.connectsPrevious, ''];
                    i++;
                } else if (nextBoundary < nextGap) {
                    const edge = boundaries[k++];
                    row = ['covered_boundary', ...prefix, edge.startMs, edge.endMs, '', '', '', ''];
                } else {
                    const gap = gaps[j++];
                    row = ['gap', ...prefix, gap.startMs, gap.endMs, '', '', '', gap.reason];
                }
                result.push([...row, ...suffix].map(csvCell).join(','));
            }
        }
        return result.join('\r\n') + '\r\n';
    }
    return { lowerBound, covered, missing, attributedGaps, rejectedEdges, slice, zoomRange, coverageOrder, csv };
});
