import { createHeatmapAccumulator } from '../web-page/heatmap.js?v=20261214-return3';

// Preserve the exact rolling-window prefix for the participant's local download.
// Never attach Blobs, promises or raw samples to the aggregate/checkpoint payload.
const prefixes = new WeakMap();
const syncBySession = new WeakMap();
const releaseTargets = new Set(['calibrationIntroStartBtn', 'validationIntroStartBtn',
    'cogStartBtn', 'hubFinishSessionBtn', 'downloadBtn']);

// Only trusted primary releases over navigation controls can be anchors.
export function observeLabRelease(session, event) {
    if (!session?.ids?.session || !Number.isFinite(session.startTime) || session.startTime <= 0
        || !event?.isTrusted || event.button !== 0 || event.isPrimary === false) return;
    // Some Firefox pointer events have no device type. Exclude touch-capable
    // devices in that case, and label these anchors in the local export.
    const unknown = event.pointerType === '' && event.type === 'pointerup'
        && event.isPrimary && globalThis.navigator?.maxTouchPoints === 0;
    if (event.pointerType !== 'mouse' && !unknown) return;
    const target = event.target?.closest?.('button');
    if (!target || target.disabled || !releaseTargets.has(target.id)) return;
    const now = performance.now();
    if (!Number.isFinite(event.timeStamp) || event.timeStamp < 0) return;
    // WebKit can use a non-page origin. Don't silently convert that clock.
    const dispatch = event.timeStamp > now + 1;
    const t = Math.round(performance.timeOrigin + (dispatch ? now : event.timeStamp) - session.startTime);
    if (!Number.isSafeInteger(t) || t < 0) return;
    let data = syncBySession.get(session);
    if (!data || data.id !== session.ids.session || data.start !== session.startTime) {
        data = {id: session.ids.session, start: session.startTime, times: [], dispatch: [], unknown: []};
        syncBySession.set(session, data);
    }
    if (t <= data.times.at(-1)) return;
    // Keep early anchors and the most recent release even on very long runs.
    const index = Math.min(data.times.length, 511);
    data.times[index] = t;
    for (const [indices, flag] of [[data.dispatch, dispatch], [data.unknown, unknown]]) {
        if (indices.at(-1) === index) indices.pop();
        if (flag) indices.push(index);
    }
}

const MAX_BYTES = 128 * 1024 * 1024;
const BATCH = 64;

function encode(rows) {
    return new Blob([JSON.stringify(rows).slice(1,-1)]);
}

function flush(prefix) {
    const rows = prefix.pending.splice(0, BATCH);
    if (!rows.length) return;
    try {
        const part = encode(rows);
        if (prefix.bytes + part.size > MAX_BYTES) throw new RangeError('gaze_local_cap');
        prefix.parts.push(part);
        prefix.count += rows.length;
        prefix.bytes += part.size;
    } catch {
        prefix.dropped += rows.length + prefix.pending.length;
        prefix.pending.length = 0;
    }
}

export function archiveGazePrefix(session, removed) {
    if (!removed.length) return;
    const series = session.eyeTracking, id = session.ids?.session;
    let prefix = prefixes.get(series);
    if (!prefix || prefix.id !== id) {
        prefix = { id, pending: [], parts: [], count: 0, bytes: 0, dropped: 0, scheduled: false };
        prefixes.set(series, prefix);
    }
    if (prefix.dropped) { prefix.dropped += removed.length; return; }
    prefix.pending.push(...removed);
    if (prefix.scheduled) return;
    prefix.scheduled = true;
    // Keep serialization off the frame path; a download drains any pending tail.
    setTimeout(function next() {
        flush(prefix);
        if (prefix.pending.length) setTimeout(next, 0);
        else prefix.scheduled = false;
    }, 0);
}

export function localSessionBlob(session, opticalSupport = null, history = null) {
    const { eyeTracking, ...rest } = session;
    const prefix = prefixes.get(eyeTracking);
    const options = { type: 'application/json' };
    const retention = session.experimentMeta?.checkpointRetention?.eyeTracking;
    const restored = session.experimentMeta?.storageRecovery?.signalSeriesIncomplete === true;
    const included = prefix?.id === session.ids?.session ? prefix : null;
    while (included?.pending.length) flush(included);
    const archived = included?.count || 0;
    const unaccounted = Math.max(included?.dropped || 0, (retention?.sourceWindowEvictedCount || 0) - archived);
    const partial = restored || unaccounted > 0 || retention?.unobservedBetweenCheckpointsPossible === true;
    const live = session.ids?.session && history?.sessionId === session.ids.session ? history.accumulator : null;
    if (live || session.heatmapState) {
        try {
            const detail = (live || createHeatmapAccumulator({}, session.heatmapState)).localFixations();
            if (restored || retention?.unobservedBetweenCheckpointsPossible === true) detail.partial = true;
            rest.localFixationExport = detail;
        } catch {
            // A damaged checkpoint must not prevent recovery of the rest of the session.
            rest.localFixationExport = { version: 'local_fixations.v1', partial: true, reason: 'detail_unavailable' };
        }
    }
    if (opticalSupport?.session && opticalSupport.session === session.ids?.session)
        rest.localOpticalSupport = opticalSupport.summary;
    const sync = syncBySession.get(session);
    if (sync && sync.id === session.ids?.session && sync.start === session.startTime)
        rest.localClockSync = { version: 'navigation_releases.v1', releasesMs: sync.times,
            dispatchTimeIndices: sync.dispatch, unknownPointerIndices: sync.unknown };
    if (!Array.isArray(eyeTracking)) return new Blob([JSON.stringify({ ...rest, eyeTracking })], options);
    if (!included && !partial && !rest.localOpticalSupport && !rest.localClockSync && !rest.localFixationExport)
        return new Blob([JSON.stringify(session)], options);
    rest.localGazeExport = { version: 'local_gaze_chunks.v1', archived, exported: archived + eyeTracking.length,
        missingAtLeast: unaccounted, partial };
    const parts = [JSON.stringify(rest).slice(0,-1), ',"eyeTracking":['];
    function append(blob) {
        if (parts.length > 2) parts.push(',');
        parts.push(blob);
    }
    for (const part of included?.parts || []) append(part);
    for (let i=0; i<eyeTracking.length; i+=512) append(encode(eyeTracking.slice(i,i+512)));
    parts.push(']}');
    return new Blob(parts, options);
}
