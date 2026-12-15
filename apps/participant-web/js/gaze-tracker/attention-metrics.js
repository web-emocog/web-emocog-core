const ATTENTION_ALGO_VERSION = '2.5.0';
// Keep v2.5 only for explicit offline before/after comparisons.
const CONTINUOUS_BLINK_VERSION = '2.6.0';
const TRACKING_START_PHASE = 'tracking_test';

const DEFAULTS = Object.freeze({
    baselineWindowMs: 2000,
    baselinePercentile: 0.6,
    warmupMs: 500,
    closeThresholdRel: 0.88,
    openThresholdRel: 0.94,
    minConfirmFrames: 2,
    blinkCloseThresholdRel: 0.9,
    blinkOpenThresholdRel: 0.94,
    blinkMinConfirmFrames: 2,
    blinkMergeGapMs: 180,
    blinkMinMs: 70,
    blinkMaxMs: 700,
    perclosMinDurationMs: 800,
    perclosMinDepthRel: 0.35,
    perclosMinDeepDwellMs: 350,
    perclosMaxRebounds: 0,
    perclosReboundHighRel: 0.8,
    perclosReboundLowRel: 0.45,
    perclosMaxClosureSpeed: 4.0,
    perclosMinOpeningSpeed: 1.5,
    perclosNoBlinkOverlap: true,
    perclosWindowsMs: [30000, 60000],
    maxEyeIntervalMs: 250,
    maxGazeIntervalMs: 250,
    saccadeVelocityThreshold: 1.2,
    minFixationDurationMs: 80,
    maxFixationDispersionNorm: 0.04,
    microShiftMinAmp: 0.003,
    microShiftMaxAmp: 0.012,
    microShiftMinVelocity: 0.25,
    microShiftMaxVelocity: 0.9,
    microShiftMinDurationMs: 40,
    microShiftMaxDurationMs: 240,
    microShiftMinIntervals: 2,
    microShiftMaxIntervals: 6,
    incompleteAmplitudeThreshold: 0.4,
    hippusMinSamples: 32,
    hippusQualityMinSamples: 120,
    hippusStdMin: 1e-4,
    hippusDetrendWindow: 15,
    hippusMinFreq: 0.1,
    hippusMaxFreq: 2.0,
    hippusFreqStep: 0.05
});

function percentile(values, p) {
    if (!Array.isArray(values) || values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    if (sorted.length === 1) return sorted[0];
    const idx = Math.max(0, Math.min(sorted.length - 1, (sorted.length - 1) * p));
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    const t = idx - lo;
    return sorted[lo] * (1 - t) + sorted[hi] * t;
}

function mean(values) {
    if (!Array.isArray(values) || values.length === 0) return null;
    const sum = values.reduce((acc, v) => acc + v, 0);
    return sum / values.length;
}

function stdDev(values) {
    if (!Array.isArray(values) || values.length === 0) return null;
    const avg = mean(values);
    if (!Number.isFinite(avg)) return null;
    const sq = values.reduce((acc, v) => acc + ((v - avg) * (v - avg)), 0);
    return Math.sqrt(sq / values.length);
}

function toFiniteNumber(v, fallback = null) {
    return Number.isFinite(v) ? v : fallback;
}

function withDurationMs(startMs, endMs) {
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return 0;
    return Math.max(0, endMs - startMs);
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function clamp01(v) {
    return clamp(v, 0, 1);
}

function round(value, digits = 2) {
    if (!Number.isFinite(value)) return null;
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

function minimumFinite(values) {
    let minimum = null;
    for (const value of values) if (Number.isFinite(value) && (minimum === null || value < minimum)) minimum = value;
    return minimum;
}

function maximumFinite(values) {
    let maximum = null;
    for (const value of values) if (Number.isFinite(value) && (maximum === null || value > maximum)) maximum = value;
    return maximum;
}

function pickScopeStartMs(eyeSignals, gazeSamples) {
    const trackingTimestamps = [
        ...(eyeSignals || [])
            .filter(sample => sample?.phase === TRACKING_START_PHASE && Number.isFinite(sample?.t))
            .map(sample => sample.t),
        ...(gazeSamples || [])
            .filter(sample => sample?.phase === TRACKING_START_PHASE && Number.isFinite(sample?.t))
            .map(sample => sample.t)
    ];

    if (trackingTimestamps.length > 0) {
        return {
            scopeStartPhase: TRACKING_START_PHASE,
            scopeStartMs: minimumFinite(trackingTimestamps),
            scopeFilterApplied: true
        };
    }

    const fallbackTimestamps = [
        ...(eyeSignals || []).filter(sample => Number.isFinite(sample?.t)).map(sample => sample.t),
        ...(gazeSamples || []).filter(sample => Number.isFinite(sample?.t)).map(sample => sample.t)
    ];

    return {
        scopeStartPhase: 'fallback_first_sample',
        scopeStartMs: minimumFinite(fallbackTimestamps),
        scopeFilterApplied: false
    };
}

function filterPostCalibrationSamples(eyeSignals, gazeSamples) {
    const scope = pickScopeStartMs(eyeSignals, gazeSamples);
    const startMs = scope.scopeStartMs;
    if (!scope.scopeFilterApplied || !Number.isFinite(startMs)) {
        return {
            eyeSignals: Array.isArray(eyeSignals) ? eyeSignals : [],
            gazeSamples: Array.isArray(gazeSamples) ? gazeSamples : [],
            scope
        };
    }

    return {
        eyeSignals: (eyeSignals || []).filter(sample => !Number.isFinite(sample?.t) || sample.t >= startMs),
        gazeSamples: (gazeSamples || []).filter(sample => !Number.isFinite(sample?.t) || sample.t >= startMs),
        scope
    };
}

function buildRelativeSignal(samples, valueKey, config) {
    const sorted = (samples || [])
        .filter(s => Number.isFinite(s?.t) && Number.isFinite(s?.[valueKey]))
        .sort((a, b) => a.t - b.t);

    const out = [];
    const windowSamples = [];
    let left = 0;
    let previousTimestamp = null;

    for (const sample of sorted) {
        const t = sample.t;
        const ear = sample[valueKey];
        if (t === previousTimestamp) continue;
        if (previousTimestamp !== null && t - previousTimestamp > config.maxEyeIntervalMs) {
            windowSamples.length = 0; left = 0;
        }
        previousTimestamp = t;

        windowSamples.push({ t, ear });
        while (left < windowSamples.length && (t - windowSamples[left].t) > config.baselineWindowMs) {
            left++;
        }
        if (left > 512) { windowSamples.splice(0, left); left = 0; }

        const active = windowSamples.slice(left);
        const activeEars = active.map(item => item.ear);
        const baselineEar = toFiniteNumber(percentile(activeEars, config.baselinePercentile), ear);
        const observedMs = active.length > 0 ? withDurationMs(active[0].t, t) : 0;
        const baselineReady = observedMs >= config.warmupMs;
        const relativeOpenness = baselineReady && Number.isFinite(baselineEar)
            ? ear / Math.max(baselineEar, 1e-6)
            : null;

        out.push({
            ...sample,
            baselineEar,
            baselineReady,
            relativeOpenness
        });
    }

    return out;
}

function buildRelativeEyeSignal(samples, config) {
    return buildRelativeSignal(samples, 'earAvg', config);
}

function detectClosureEvents(relativeSamples, config) {
    const events = [];
    let state = 'open';
    let closeStreak = 0;
    let openStreak = 0;
    let previousRelative = null;
    // Confirmation is delayed. The endpoint and its amplitude belong to the
    // first sample of the uninterrupted reopening streak, not to the ACK.
    let firstOpen = null;
    let armed = !config.firstOpenEndpoint;

    let candidateStartMs = null;
    let candidatePreOpen = null;
    let minRelative = Infinity;
    let minRelativeTimeMs = null;
    let previousTimestamp = null;
    const resetCandidate = () => {
        state = 'open'; closeStreak = 0; openStreak = 0; previousRelative = null;
        candidateStartMs = null; candidatePreOpen = null;
        firstOpen = null; armed = !config.firstOpenEndpoint;
        minRelative = Infinity; minRelativeTimeMs = null;
    };

    for (let i = 0; i < relativeSamples.length; i++) {
        const sample = relativeSamples[i];
        const rel = sample.relativeOpenness;
        const t = sample.t;
        if (!Number.isFinite(t) || (previousTimestamp !== null && t <= previousTimestamp)) continue;
        // A missing interval is not evidence of a continuously closed eye.
        if (previousTimestamp !== null && t - previousTimestamp > config.maxEyeIntervalMs) resetCandidate();
        previousTimestamp = t;
        if (!Number.isFinite(rel)) { resetCandidate(); continue; }

        // Do not infer the onset of a closure already in progress at warm-up.
        if (!armed) {
            if (rel >= config.openThresholdRel) { armed = true; previousRelative = rel; }
            continue;
        }
        if (state === 'open') {
            if (rel <= config.closeThresholdRel) {
                closeStreak++;
                if (closeStreak === 1) {
                    candidateStartMs = t;
                    candidatePreOpen = Number.isFinite(previousRelative) ? previousRelative : config.openThresholdRel;
                    minRelative = rel;
                    minRelativeTimeMs = t;
                } else if (rel < minRelative) {
                    minRelative = rel;
                    minRelativeTimeMs = t;
                }

                if (closeStreak >= config.minConfirmFrames) {
                    state = 'closed';
                    openStreak = 0;
                }
            } else {
                closeStreak = 0;
                candidateStartMs = null;
                candidatePreOpen = null;
                minRelative = Infinity;
                minRelativeTimeMs = null;
            }
        } else {
            if (rel < minRelative) {
                minRelative = rel;
                minRelativeTimeMs = t;
            }

            if (rel >= config.openThresholdRel) {
                if (openStreak === 0) firstOpen = sample;
                openStreak++;
            } else {
                openStreak = 0;
            }

            if (openStreak >= config.minConfirmFrames && Number.isFinite(candidateStartMs)) {
                const endpoint = config.firstOpenEndpoint ? firstOpen : sample;
                const endMs = endpoint.t;
                const startMs = candidateStartMs;
                const durationMs = withDurationMs(startMs, endMs);
                const minRel = Number.isFinite(minRelative) ? minRelative : rel;
                const minTime = Number.isFinite(minRelativeTimeMs) ? minRelativeTimeMs : startMs;
                const preOpenRel = Number.isFinite(candidatePreOpen) ? candidatePreOpen : config.openThresholdRel;
                const postOpenRel = endpoint.relativeOpenness;
                const downDt = Math.max(1, withDurationMs(startMs, minTime));
                const upDt = Math.max(1, withDurationMs(minTime, endMs));
                const amplitude = clamp01((preOpenRel - minRel) / Math.max(preOpenRel, 1e-6));
                const closureSpeed = (Math.max(0, preOpenRel - minRel) / downDt) * 1000;
                const openingSpeed = (Math.max(0, postOpenRel - minRel) / upDt) * 1000;
                const isBlink = durationMs >= config.blinkMinMs && durationMs <= config.blinkMaxMs;
                const incomplete = amplitude < config.incompleteAmplitudeThreshold;

                events.push({
                    startMs,
                    endMs,
                    durationMs,
                    minRelativeOpenness: round(minRel, 6),
                    preOpenRelative: round(preOpenRel, 6),
                    postOpenRelative: round(postOpenRel, 6),
                    amplitude: round(amplitude, 6),
                    closureSpeed: round(closureSpeed, 6),
                    openingSpeed: round(openingSpeed, 6),
                    isBlink,
                    incomplete
                });

                state = 'open';
                closeStreak = 0;
                openStreak = 0;
                candidateStartMs = null;
                candidatePreOpen = null;
                minRelative = Infinity;
                minRelativeTimeMs = null;
            }
        }

        previousRelative = rel;
    }

    return events;
}

function summarizeBothOpenInEvent(relativeSamples, startMs, endMs) {
    let totalSamples = 0;
    let knownSamples = 0;
    let bothOpenFalseSamples = 0;
    let bothOpenTrueSamples = 0;

    for (const sample of relativeSamples || []) {
        if (!Number.isFinite(sample?.t)) continue;
        if (sample.t < startMs || sample.t > endMs) continue;
        totalSamples += 1;
        if (sample.bothOpen === false) {
            knownSamples += 1;
            bothOpenFalseSamples += 1;
        } else if (sample.bothOpen === true) {
            knownSamples += 1;
            bothOpenTrueSamples += 1;
        }
    }

    return {
        totalSamples,
        knownSamples,
        bothOpenFalseSamples,
        bothOpenTrueSamples,
        bothOpenFalsePct: knownSamples > 0 ? round((bothOpenFalseSamples / knownSamples) * 100, 2) : null
    };
}

function summarizePerclosDynamicsForEvent(relativeSamples, startMs, endMs, config) {
    const segment = (relativeSamples || [])
        .filter(sample =>
            Number.isFinite(sample?.t)
            && sample.t >= startMs
            && sample.t <= endMs
            && Number.isFinite(sample?.relativeOpenness)
        )
        .sort((a, b) => a.t - b.t);

    if (segment.length < 2) {
        return {
            deepDwellMs: 0,
            rebounds: 0
        };
    }

    let deepDwellMs = 0;
    let rebounds = 0;
    let seenPrimaryLow = false;
    let recoveredAfterLow = false;

    for (let i = 1; i < segment.length; i++) {
        const prev = segment[i - 1];
        const curr = segment[i];
        const dtMs = curr.t - prev.t;
        if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > config.maxEyeIntervalMs) continue;

        const rel = curr.relativeOpenness;
        if (rel <= config.perclosMinDepthRel) {
            deepDwellMs += dtMs;
        }

        if (!seenPrimaryLow) {
            if (rel <= config.perclosReboundLowRel) {
                seenPrimaryLow = true;
            }
            continue;
        }

        if (!recoveredAfterLow) {
            if (rel >= config.perclosReboundHighRel) {
                recoveredAfterLow = true;
            }
            continue;
        }

        if (rel <= config.perclosReboundLowRel) {
            rebounds += 1;
            recoveredAfterLow = false;
        }
    }

    return {
        deepDwellMs,
        rebounds
    };
}

function classifyPerclosEvents(closureEvents, relativeSamples, config) {
    const rejectReasons = {};
    const events = [];
    let candidateCount = 0;
    let rejectedCount = 0;

    for (const event of closureEvents || []) {
        candidateCount += 1;
        const reasons = [];

        if (!(event.durationMs >= config.perclosMinDurationMs)) {
            reasons.push('too_short');
        }
        if (!(event.minRelativeOpenness <= config.perclosMinDepthRel)) {
            reasons.push('not_deep_enough');
        }
        const perclosDynamics = summarizePerclosDynamicsForEvent(relativeSamples, event.startMs, event.endMs, config);

        if (!(event.closureSpeed <= config.perclosMaxClosureSpeed)) {
            reasons.push('closure_too_fast');
        }
        if (!(event.openingSpeed >= config.perclosMinOpeningSpeed)) {
            reasons.push('opening_too_slow');
        }
        if (!(perclosDynamics.deepDwellMs >= config.perclosMinDeepDwellMs)) {
            reasons.push('insufficient_deep_dwell');
        }
        if (!(perclosDynamics.rebounds <= config.perclosMaxRebounds)) {
            reasons.push('oscillatory_rebounds');
        }
        if (config.perclosNoBlinkOverlap && event.isBlink === true) {
            reasons.push('blink_overlap');
        }

        const bothOpenDiagnostics = summarizeBothOpenInEvent(relativeSamples, event.startMs, event.endMs);
        const isPerclosEpisode = reasons.length === 0;

        if (!isPerclosEpisode) {
            rejectedCount += 1;
            for (const reason of reasons) {
                rejectReasons[reason] = (rejectReasons[reason] || 0) + 1;
            }
        }

        events.push({
            ...event,
            isPerclosEpisode,
            perclosRejectReasons: reasons,
            deepDwellMs: perclosDynamics.deepDwellMs,
            rebounds: perclosDynamics.rebounds,
            bothOpenFalsePct: bothOpenDiagnostics.bothOpenFalsePct,
            bothOpenDiagnostics
        });
    }

    return {
        events,
        candidateCount,
        rejectedCount,
        rejectReasons
    };
}

function getBlinkDetectionConfig(config) {
    return {
        ...config,
        closeThresholdRel: Number.isFinite(config.blinkCloseThresholdRel) ? config.blinkCloseThresholdRel : config.closeThresholdRel,
        openThresholdRel: Number.isFinite(config.blinkOpenThresholdRel) ? config.blinkOpenThresholdRel : config.openThresholdRel,
        minConfirmFrames: Number.isFinite(config.blinkMinConfirmFrames) ? config.blinkMinConfirmFrames : config.minConfirmFrames
    };
}

function closureEvidence(samples, config) {
    const rows = [], indices = new Map(), labels = new Map();
    for (const sample of samples) {
        if (!Number.isFinite(sample?.t) || indices.has(sample.t)) continue;
        indices.set(sample.t, rows.length);
        rows.push(sample);
    }
    // A single baseline and a single observation mask per channel drive both
    // the blink events and their exposure. PERCLOS retains its own method.
    const continuous = config.firstOpenEndpoint === true;
    const channelEvents = {leftEAR: [], rightEAR: [], earAvg: []};
    const states = { leftEAR: new Uint8Array(rows.length), rightEAR: new Uint8Array(rows.length),
        earAvg: new Uint8Array(rows.length) };
    for (const channel of Object.keys(states)) {
        let segment = [];
        const flush = () => {
            if (segment.length === 0) return;
            const relative = buildRelativeSignal(segment, channel, config);
            if (continuous) {
                for (const event of detectClosureEvents(relative, config)) {
                    if (event.isBlink) channelEvents[channel].push({...event, sourceEye:channel});
                }
            }
            for (const point of relative) {
                if (!Number.isFinite(point.relativeOpenness)) continue;
                states[channel][indices.get(point.t)] = point.relativeOpenness <= config.closeThresholdRel ? 3
                    : point.relativeOpenness >= config.openThresholdRel ? 1 : 2;
            }
            segment = [];
        };
        for (const row of rows) {
            const previous = segment.at(-1);
            if (previous && (row.t - previous.t > config.maxEyeIntervalMs
                || (!continuous && !sameContext(previous, row, EYE_CONTEXT_KEYS)))) flush();
            if (!Number.isFinite(row[channel]) || row[channel] < 0 || row.valid === false) flush();
            else segment.push(row);
        }
        flush();
    }
    // Bit 0 = usable blink link; bit 1 = both eyes observed on that link.
    const links = continuous ? new Uint8Array(rows.length) : null;
    let bothObservedMs = 0, anyObservedMs = 0, rawObservedMs = 0;
    for (let i = 1; i < rows.length; i++) {
        const a = rows[i - 1], b = rows[i], dt = b.t - a.t;
        if (dt > config.maxEyeIntervalMs) continue;
        const same = sameContext(a, b, EYE_CONTEXT_KEYS);
        if (!same && !continuous) continue;
        const left = Boolean(states.leftEAR[i - 1] && states.leftEAR[i]);
        const right = Boolean(states.rightEAR[i - 1] && states.rightEAR[i]);
        if (left && right) bothObservedMs += dt;
        const any = left || right || Boolean(states.earAvg[i - 1] && states.earAvg[i]);
        if (any) anyObservedMs += dt;
        if (links) links[i] = (any ? 1 : 0) | (left && right ? 2 : 0);
        // Keep legacy raw eye exposure for the unrelated PERCLOS denominator.
        if (same && [a.earAvg, b.earAvg].every(Number.isFinite) && a.valid !== false && b.valid !== false) rawObservedMs += dt;
    }
    function classify(group) {
        if (group.length > 2 || group.some(event => !['leftEAR', 'rightEAR'].includes(event.sourceEye))) return 'unknown';
        const start = Math.min(...group.map(event => event.startMs)), end = Math.max(...group.map(event => event.endMs));
        const first = indices.get(start), last = indices.get(end);
        if (first === undefined || last === undefined) return 'unknown';
        let jointClosed = false, unilateralFrames = 0;
        const source = group[0].sourceEye, other = source === 'leftEAR' ? 'rightEAR' : 'leftEAR';
        for (let i = first; i <= last; i++) {
            if (!states.leftEAR[i] || !states.rightEAR[i] || (!continuous && !sameContext(rows[first], rows[i], EYE_CONTEXT_KEYS))
                || (i > first && rows[i].t - rows[i - 1].t > config.maxEyeIntervalMs)) return 'unknown';
            if (states.leftEAR[i] === 3 && states.rightEAR[i] === 3) jointClosed = true;
            if (group.length === 1 && states[source][i] === 3) {
                if (states[other][i] !== 1) return 'unknown';
                unilateralFrames++;
            }
        }
        if (group.length === 2) return group[0].sourceEye !== group[1].sourceEye && jointClosed ? 'bilateral' : 'unknown';
        return unilateralFrames >= config.minConfirmFrames ? 'unilateral' : 'unknown';
    }
    return { labels, classify, bothObservedMs, anyObservedMs, rawObservedMs,
        ...(continuous ? {rows, indices, links, channelEvents, bounds:new Map()} : {}) };
}

function pickBlinkRepresentative(group, evidence) {
    if (!Array.isArray(group) || group.length === 0) return null;
    const sorted = [...group].sort((a, b) => {
        const aAmp = Number.isFinite(a?.amplitude) ? a.amplitude : -Infinity;
        const bAmp = Number.isFinite(b?.amplitude) ? b.amplitude : -Infinity;
        if (bAmp !== aAmp) return bAmp - aAmp;
        const aMin = Number.isFinite(a?.minRelativeOpenness) ? a.minRelativeOpenness : Infinity;
        const bMin = Number.isFinite(b?.minRelativeOpenness) ? b.minRelativeOpenness : Infinity;
        if (aMin !== bMin) return aMin - bMin;
        return (a?.startMs || 0) - (b?.startMs || 0);
    });
    const best = sorted[0];
    const sourceEyes = [...new Set(group.map(event => event?.sourceEye).filter(Boolean))];
    const representative = {
        ...best,
        sourceEyes,
        sourceEye: sourceEyes.length === 1 ? sourceEyes[0] : 'merged'
    };
    evidence.labels.set(representative, evidence.classify(group));
    if (evidence.bounds) {
        const first = group.reduce((t,e) => Math.min(t, e.startMs), Infinity);
        const last = group.reduce((t,e) => Math.max(t, e.endMs), -Infinity);
        evidence.bounds.set(representative, {first, last});
    }
    return representative;
}

function mergeBlinkEvents(rawBlinkEvents, config, evidence) {
    const events = (rawBlinkEvents || [])
        .filter(event => event?.isBlink === true)
        .sort((a, b) => ((a.startMs + a.endMs) / 2) - ((b.startMs + b.endMs) / 2));

    if (events.length === 0) return [];

    const merged = [];
    let group = [events[0]];
    let lastMid = (events[0].startMs + events[0].endMs) / 2;

    const gap = Number.isFinite(config?.blinkMergeGapMs) ? config.blinkMergeGapMs : 180;

    for (let i = 1; i < events.length; i++) {
        const event = events[i];
        const mid = (event.startMs + event.endMs) / 2;
        if ((mid - lastMid) <= gap) {
            group.push(event);
            lastMid = mid;
            continue;
        }

        const representative = pickBlinkRepresentative(group, evidence);
        if (representative) merged.push(representative);
        group = [event];
        lastMid = mid;
    }

    const tail = pickBlinkRepresentative(group, evidence);
    if (tail) merged.push(tail);
    return merged;
}

function detectBlinkEventsDualEye(sortedEye, config, evidenceRows = sortedEye) {
    const blinkConfig = getBlinkDetectionConfig(config);
    const evidence = closureEvidence(evidenceRows, blinkConfig);
    const channels = ['leftEAR', 'rightEAR'];
    const perEyeEvents = [];

    for (const channel of channels) {
        const relative = buildRelativeSignal(sortedEye, channel, blinkConfig);
        if (!Array.isArray(relative) || relative.length === 0) continue;
        const events = detectClosureEvents(relative, blinkConfig)
            .filter(event => event.isBlink === true)
            .map(event => ({
                ...event,
                sourceEye: channel
            }));
        perEyeEvents.push(...events);
    }

    if (perEyeEvents.length === 0) {
        const relativeAvg = buildRelativeEyeSignal(sortedEye, blinkConfig);
        const avgEvents = detectClosureEvents(relativeAvg, blinkConfig)
            .filter(event => event.isBlink === true)
            .map(event => ({
                ...event,
                sourceEye: 'earAvg'
            }));
        for (const event of avgEvents) evidence.labels.set(event, 'unknown');
        return {
            evidence,
            blinkEvents: avgEvents,
            rawBlinkEvents: avgEvents,
            detectionConfig: blinkConfig
        };
    }

    const merged = mergeBlinkEvents(perEyeEvents, blinkConfig, evidence);
    return {
        evidence,
        blinkEvents: merged,
        rawBlinkEvents: perEyeEvents,
        detectionConfig: blinkConfig
    };
}

// Two local half-amplitude crossings around the minimum mean lid aperture.
// Neither the original event boundaries nor eligibility for matching change.
export function halfAmplitudeMs(samples, indices, event, maxGapMs) {
    const from = indices.get(event.startMs), end = indices.get(event.endMs);
    if (!(from > 0 && end > from)) return null;
    const a = from - 1;
    let m = a;
    for (let i = a; i <= end; i++) {
        const row = samples[i], dt = i > a ? row.t - samples[i-1].t : 0;
        if (row.valid === false || !Number.isFinite(row.earAvg) || row.earAvg < 0 ||
            (i > a && !(dt > 0 && dt <= maxGapMs))) return null;
        if (row.earAvg < samples[m].earAvg) m = i;
    }
    if (m === a || m === end) return null;
    function crossing(edge, step) {
        const low = samples[m].earAvg, high = samples[edge].earAvg;
        if (!(high > low)) return null;
        const half = (high + low) / 2;
        for (let i = m; i !== edge; i += step) {
            const u = samples[i], v = samples[i+step];
            if (v.earAvg >= half) return u.t + (v.t-u.t) * (half-u.earAvg) / (v.earAvg-u.earAvg);
        }
        return null;
    }
    const start = crossing(a, -1), finish = crossing(end, 1);
    return start != null && finish > start ? finish - start : null;
}

function bilateralHalfTiming(rows, source, events) {
    const widths = [];
    for (const event of events) {
        if (source.evidence.labels.get(event) !== 'bilateral') continue;
        const width = halfAmplitudeMs(rows, source.evidence.indices, event, source.detectionConfig.maxEyeIntervalMs);
        if (Number.isFinite(width) && round(width, 2) > 0) widths.push(width);
    }
    return {
        version: 'bilateral_ear_half.v1', count: widths.length,
        meanMs: widths.length ? round(mean(widths), 2) : null,
        medianMs: widths.length ? round(percentile(widths, .5), 2) : null
    };
}

// Trial boundaries do not reset eyelid movement. Only select complete events.
export function continuousBlinkSource(samples) {
    const rows = samples.filter(s => Number.isFinite(s?.t)).sort((a,b) => a.t - b.t);
    const detectionConfig = {...getBlinkDetectionConfig(DEFAULTS), firstOpenEndpoint:true};
    const evidence = closureEvidence(rows, detectionConfig);
    const {leftEAR, rightEAR, earAvg} = evidence.channelEvents;
    const both = [...leftEAR, ...rightEAR];
    const events = both.length ? mergeBlinkEvents(both, detectionConfig, evidence) : earAvg;
    // Average-only legacy records can establish an event, never laterality.
    if (!both.length) for (const event of events) evidence.labels.set(event, 'unknown');
    return {evidence, events, detectionConfig};
}

function selectBlinkScope(rows, source, config) {
    const {evidence, events, detectionConfig} = source;
    const {indices, links, bounds, labels} = evidence;
    // Every selected endpoint records the start index of its uninterrupted
    // selected span. Check the entire merged event, including the other eye.
    const starts = new Map();
    let previous = null, lastIndex = -1, span = -1;
    let bothObservedMs = 0, anyObservedMs = 0, rawObservedMs = 0;
    for (const row of rows) {
        const i = indices.get(row.t);
        if (i === lastIndex) continue;
        const dt = previous ? row.t - previous.t : 0;
        if (previous && dt <= config.maxEyeIntervalMs && sameContext(previous, row, EYE_CONTEXT_KEYS)
            && Number.isFinite(previous.earAvg) && Number.isFinite(row.earAvg)
            && previous.valid !== false && row.valid !== false) rawObservedMs += dt;
        if (i === lastIndex + 1 && (links[i] & 1)) {
            anyObservedMs += dt;
            if (links[i] & 2) bothObservedMs += dt;
        } else span = i;
        starts.set(i, span);
        previous = row;
        lastIndex = i;
    }
    const blinkEvents = events.filter(event => {
        const range = bounds.get(event);
        const start = indices.get(range?.first ?? event.startMs);
        const end = indices.get(range?.last ?? event.endMs);
        return starts.has(start) && starts.get(start) === starts.get(end);
    });
    return {blinkEvents, detectionConfig,
        evidence: {labels, bothObservedMs, anyObservedMs, rawObservedMs}};
}

function summarizeClosureClasses(detection) {
    const counts = { bilateral: 0, unilateral: 0, unknown: 0 };
    for (const event of detection.blinkEvents) counts[detection.evidence.labels.get(event) || 'unknown']++;
    const { bothObservedMs, anyObservedMs } = detection.evidence;
    return { blinkObservedMs: anyObservedMs, bilateralEyeObservedMs: bothObservedMs,
        bilateralBlinkCount: bothObservedMs > 0 ? counts.bilateral : null,
        bilateralBlinkRatePerMin: bothObservedMs > 0 ? round(counts.bilateral * 60000 / bothObservedMs, 2) : null,
        unilateralClosureCount: bothObservedMs > 0 ? counts.unilateral : null,
        unclassifiedClosureCount: anyObservedMs > 0 ? counts.unknown : null };
}

export function liveBlinkSnapshot(eyeSignals, now = Date.now(), {continuousBlinks = true}={}) {
    const last = eyeSignals?.at(-1);
    if (!Number.isFinite(last?.t) || !Number.isFinite(now) || last.t > now || now - last.t > DEFAULTS.maxEyeIntervalMs) return null;
    let first = eyeSignals.length - 1;
    while (first > 0 && eyeSignals.length - first < 512 && eyeSignals[first - 1]?.t >= last.t - 5000
        && (continuousBlinks || sameContext(eyeSignals[first - 1], last, EYE_CONTEXT_KEYS))) first--;
    const rows = eyeSignals.slice(first).filter(row => Number.isFinite(row?.t)).sort((a, b) => a.t - b.t);
    const detection = continuousBlinks
        ? selectBlinkScope(rows, continuousBlinkSource(rows), DEFAULTS)
        : detectBlinkEventsDualEye(rows.filter(row => Number.isFinite(row.earAvg)), DEFAULTS, rows);
    return { fromMs: rows[0].t, untilMs: last.t, ...summarizeClosureClasses(detection) };
}

function markClosedSamples(relativeSamples, closureEvents) {
    if (!Array.isArray(relativeSamples) || relativeSamples.length === 0) return [];
    if (!Array.isArray(closureEvents) || closureEvents.length === 0) {
        return relativeSamples.map(sample => ({ ...sample, isClosed: false }));
    }

    const events = [...closureEvents].sort((a, b) => a.startMs - b.startMs);
    let idx = 0;
    return relativeSamples.map(sample => {
        while (idx < events.length && Number.isFinite(events[idx].endMs) && events[idx].endMs < sample.t) {
            idx++;
        }
        const event = events[idx];
        const isClosed = !!event && sample.t >= event.startMs && sample.t <= event.endMs;
        return {
            ...sample,
            isClosed
        };
    });
}

function computeSlidingPERCLOS(samples, windowMs, config) {
    if (!Array.isArray(samples) || samples.length < 2) {
        return { windowMs, values: [], mean: null, max: null };
    }

    const values = [];
    const queue = [];
    let observedMs = 0;
    let closedMs = 0;

    for (let i = 1; i < samples.length; i++) {
        const prev = samples[i - 1];
        const curr = samples[i];
        const dtMs = curr.t - prev.t;
        if (!Number.isFinite(dtMs) || dtMs <= 0 || dtMs > config.maxEyeIntervalMs) continue;

        const interval = {
            endMs: curr.t,
            observedMs: dtMs,
            closedMs: curr.isClosed ? dtMs : 0
        };

        queue.push(interval);
        observedMs += interval.observedMs;
        closedMs += interval.closedMs;

        while (queue.length > 0 && (curr.t - queue[0].endMs) > windowMs) {
            const head = queue.shift();
            observedMs -= head.observedMs;
            closedMs -= head.closedMs;
        }

        const perclosPct = observedMs > 0 ? (closedMs / observedMs) * 100 : 0;
        values.push({
            t: curr.t,
            perclosPct: round(perclosPct, 2)
        });
    }

    const series = values.map(v => v.perclosPct).filter(Number.isFinite);
    return {
        windowMs,
        values,
        mean: toFiniteNumber(mean(series), null),
        max: maximumFinite(series)
    };
}

function summarizePerclosEpisodes(events, eyeDurationMs) {
    const episodes = (events || []).filter(event => event.isPerclosEpisode);
    const durations = episodes.map(event => event.durationMs).filter(Number.isFinite);
    const ratePerMin = eyeDurationMs > 0 ? (episodes.length / eyeDurationMs) * 60000 : 0;
    const bothOpenFalsePctSeries = episodes
        .map(event => event?.bothOpenDiagnostics?.bothOpenFalsePct)
        .filter(Number.isFinite);
    const bothOpenKnownSamplesSeries = episodes
        .map(event => event?.bothOpenDiagnostics?.knownSamples)
        .filter(Number.isFinite);

    return {
        count: episodes.length,
        ratePerMin: round(ratePerMin, 2),
        durationsMs: durations,
        meanDurationMs: round(mean(durations) || 0, 2),
        maxDurationMs: maximumFinite(durations) ?? 0,
        bothOpenDiagnostics: {
            meanBothOpenFalsePct: round(mean(bothOpenFalsePctSeries) || 0, 2),
            maxBothOpenFalsePct: maximumFinite(bothOpenFalsePctSeries) ?? 0,
            meanKnownSamplesPerEpisode: round(mean(bothOpenKnownSamplesSeries) || 0, 2)
        }
    };
}

function summarizeBlinks(closureEvents, blinkEvents, eyeDurationMs, config, blinkDetectionConfig = null) {
    const blinks = Array.isArray(blinkEvents) ? blinkEvents : [];
    const durations = blinks.map(b => b.durationMs);
    const amplitudes = blinks.map(b => b.amplitude);
    const closureSpeeds = blinks.map(b => b.closureSpeed);
    const openingSpeeds = blinks.map(b => b.openingSpeed);
    const incompleteCount = blinks.filter(b => b.incomplete).length;
    const blinkRatePerMin = eyeDurationMs > 0 ? (blinks.length / eyeDurationMs) * 60000 : null;

    return {
        blinkCount: blinks.length,
        blinkRatePerMin: round(blinkRatePerMin, 2),
        durationMs: {
            mean: round(mean(durations) || 0, 2),
            p50: round(percentile(durations, 0.5) || 0, 2),
            p90: round(percentile(durations, 0.9) || 0, 2)
        },
        amplitude: {
            mean: round(mean(amplitudes) || 0, 3),
            p50: round(percentile(amplitudes, 0.5) || 0, 3),
            p90: round(percentile(amplitudes, 0.9) || 0, 3)
        },
        closureSpeed: {
            mean: round(mean(closureSpeeds) || 0, 3)
        },
        openingSpeed: {
            mean: round(mean(openingSpeeds) || 0, 3)
        },
        incompleteBlinkRate: blinks.length > 0 ? round((incompleteCount / blinks.length) * 100, 1) : 0,
        incompleteAmplitudeThreshold: config.incompleteAmplitudeThreshold,
        blinkDetection: {
            mode: 'dual_eye_merge',
            closeThresholdRel: blinkDetectionConfig?.closeThresholdRel ?? config.closeThresholdRel,
            openThresholdRel: blinkDetectionConfig?.openThresholdRel ?? config.openThresholdRel,
            minConfirmFrames: blinkDetectionConfig?.minConfirmFrames ?? config.minConfirmFrames,
            mergeGapMs: config.blinkMergeGapMs
        },
        blinks,
        closureEvents: closureEvents || []
    };
}

function getGazePoints(gazeSamples) {
    const ordered = (gazeSamples || []).filter(sample => Number.isFinite(sample?.t)).sort((a, b) => a.t - b.t);
    const points = []; let continuity = 0, previousTimestamp = null;
    for (const sample of ordered) {
        if (sample.t === previousTimestamp) continue;
        previousTimestamp = sample.t;
        const corrected = 'correctedX' in sample || 'correctedY' in sample;
        const x = corrected ? sample.correctedX : sample.x, y = corrected ? sample.correctedY : sample.y;
        if (sample.valid === false || sample.onScreen === false || !Number.isFinite(x) || !Number.isFinite(y)) {
            continuity++; continue;
        }
        points.push({ ...sample, x, y, continuity });
    }
    return points;
}

function getNormalizedGaze(sample) {
    const fallbackWidth = typeof window !== 'undefined' ? window.innerWidth || 1 : 1;
    const fallbackHeight = typeof window !== 'undefined' ? window.innerHeight || 1 : 1;
    const sw = Number.isFinite(sample?.screenWidth) && sample.screenWidth > 0 ? sample.screenWidth : fallbackWidth;
    const sh = Number.isFinite(sample?.screenHeight) && sample.screenHeight > 0 ? sample.screenHeight : fallbackHeight;
    return {
        nx: clamp01(sample.x / sw),
        ny: clamp01(sample.y / sh)
    };
}

const MOVEMENT_VERSION = 'gaze_movement_stream.v1';
const EYE_CONTEXT_KEYS = ['phase', 'blockId', 'trialId', 'presentationId', 'stimulusId', 'stimulusVersion', 'attempt'];
const MOVEMENT_CONTEXT_KEYS = [...EYE_CONTEXT_KEYS, 'screenWidth', 'screenHeight'];
const sameContext = (a, b, keys) => keys.every(key => (a[key] ?? null) === (b[key] ?? null));

export function validMovementState(saved, sessionId) {
    return saved?.version === MOVEMENT_VERSION && saved.sessionId === sessionId
        && ['since_start', 'retained_from_resume'].includes(saved.scope)
        && (saved.throughMs === null || Number.isFinite(saved.throughMs) && saved.throughMs >= 0
            && saved.throughMs <= Number.MAX_SAFE_INTEGER)
        && [saved.observedMs, saved.peakVelocity, saved.fixationDurationMs, saved.fixationDispersionSum]
            .every(value => Number.isFinite(value) && value >= 0)
        && saved.observedMs <= 86400000
        && [saved.fastRuns, saved.fixationCount].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 10000000)
        && saved.fixationDurationMs <= saved.observedMs + 1e-6
        && saved.fixationDispersionSum <= 2 * saved.fixationCount
        && (saved.fastRuns > 0 || saved.peakVelocity === 0)
        && (saved.fixationCount > 0 || saved.fixationDurationMs === 0)
        && (saved.observedMs > 0 ? saved.throughMs !== null : !saved.fastRuns && !saved.fixationCount);
}

export function createGazeMovementAccumulator(options = {}, saved = null) {
    const config = { ...DEFAULTS, ...options };
    if (saved && !validMovementState(saved, saved.sessionId)) throw new Error('invalid_gaze_movement_state');
    let throughMs = saved?.throughMs ?? null, previous = null, fastRun = false, dwell = null;
    let observedMs = saved?.observedMs ?? 0, fastRuns = saved?.fastRuns ?? 0;
    let peakVelocity = saved?.peakVelocity ?? 0, fixationCount = saved?.fixationCount ?? 0;
    let fixationDurationMs = saved?.fixationDurationMs ?? 0, fixationDispersionSum = saved?.fixationDispersionSum ?? 0;
    const eligibleDwell = () => dwell && dwell.end - dwell.start >= config.minFixationDurationMs;
    function finishDwell() {
        if (eligibleDwell()) {
            fixationCount++;
            fixationDurationMs += dwell.end - dwell.start;
            fixationDispersionSum += dwell.dispersion;
        }
        dwell = null;
    }
    function breakContinuity() { finishDwell(); previous = null; fastRun = false; }
    function add(sample) {
        if (!Number.isFinite(sample?.t) || sample.t < 0) { breakContinuity(); return null; }
        if (throughMs !== null && sample.t <= throughMs) return null;
        throughMs = sample.t;
        const corrected = 'correctedX' in sample || 'correctedY' in sample;
        const x = corrected ? sample.correctedX : sample.x, y = corrected ? sample.correctedY : sample.y;
        const width = sample.screenWidth ?? globalThis.window?.innerWidth;
        const height = sample.screenHeight ?? globalThis.window?.innerHeight;
        if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0
            || sample.valid === false || sample.onScreen === false || x < 0 || x > width || y < 0 || y > height) {
            breakContinuity(); return null;
        }
        const current = { t: sample.t, x: x / width, y: y / height,
            context: Object.fromEntries(MOVEMENT_CONTEXT_KEYS.map(key => [key, sample[key] ?? null])) };
        if (previous && (current.t - previous.t > config.maxGazeIntervalMs
            || !sameContext(previous.context, current.context, MOVEMENT_CONTEXT_KEYS))) breakContinuity();
        const start = previous;
        previous = current;
        if (!start) return null;
        const durationMs = current.t - start.t;
        const distanceNorm = Math.hypot(current.x - start.x, current.y - start.y);
        const velocity = distanceNorm * 1000 / durationMs;
        const fast = velocity >= config.saccadeVelocityThreshold;
        observedMs += durationMs;
        if (fast) {
            finishDwell();
            if (!fastRun) fastRuns++;
            peakVelocity = Math.max(peakVelocity, velocity);
        } else {
            if (!dwell) dwell = { start: start.t, end: start.t, xmin: start.x, xmax: start.x,
                ymin: start.y, ymax: start.y, dispersion: 0 };
            const xmin = Math.min(dwell.xmin, current.x), xmax = Math.max(dwell.xmax, current.x);
            const ymin = Math.min(dwell.ymin, current.y), ymax = Math.max(dwell.ymax, current.y);
            const dispersion = xmax - xmin + ymax - ymin;
            if (dispersion > config.maxFixationDispersionNorm) {
                finishDwell();
                dwell = { start: current.t, end: current.t, xmin: current.x, xmax: current.x,
                    ymin: current.y, ymax: current.y, dispersion: 0 };
            } else Object.assign(dwell, { end: current.t, xmin, xmax, ymin, ymax, dispersion });
        }
        fastRun = fast;
        return { startMs: start.t, endMs: current.t, durationMs, distanceNorm, velocity, isSaccade: fast };
    }
    function checkpoint(sessionId, scope) {
        const pending = eligibleDwell();
        return { version: MOVEMENT_VERSION, sessionId, scope, throughMs, observedMs, fastRuns, peakVelocity,
            fixationCount: fixationCount + (pending ? 1 : 0),
            fixationDurationMs: fixationDurationMs + (pending ? dwell.end - dwell.start : 0),
            fixationDispersionSum: fixationDispersionSum + (pending ? dwell.dispersion : 0) };
    }
    function snapshot() {
        const totals = checkpoint(null, null);
        return { throughMs, gazeDurationMs: observedMs,
            saccadeCount: observedMs > 0 ? fastRuns : null,
            saccadeRatePerMin: observedMs > 0 ? round(fastRuns * 60000 / observedMs, 2) : null,
            peakSaccadeVelocity: fastRuns > 0 ? round(peakVelocity, 3) : null,
            fixationCount: observedMs > 0 ? totals.fixationCount : null,
            fixationMeanDurationMs: totals.fixationCount > 0 ? round(totals.fixationDurationMs / totals.fixationCount, 2) : null,
            fixationDispersion: totals.fixationCount > 0 ? round(totals.fixationDispersionSum / totals.fixationCount, 4) : null };
    }
    return { add, snapshot, checkpoint, breakContinuity };
}

export function movementStreamSummary(saved, sessionId) {
    if (!validMovementState(saved, sessionId)) return null;
    return { version: MOVEMENT_VERSION, scope: saved.scope, coordinateSpace: 'viewport_normalized_0_1',
        ...createGazeMovementAccumulator({}, saved).snapshot() };
}

function computeSaccadeFixationMetrics(gazeSamples, config) {
    const accumulator = createGazeMovementAccumulator(config), intervals = [];
    for (const sample of (gazeSamples || []).filter(sample => Number.isFinite(sample?.t)).sort((a, b) => a.t - b.t)) {
        const interval = accumulator.add(sample);
        if (interval) intervals.push(interval);
    }
    return { ...accumulator.snapshot(), intervals };
}

function computeMicroShiftProxy(intervals, gazeDurationMs, config) {
    if (!Array.isArray(intervals) || intervals.length === 0) {
        return {
            microShiftRatePerMin: 0,
            microShiftCount: 0,
            microShiftAmplitude: 0
        };
    }

    const events = [];
    let currentEvent = null;

    function flushCurrentEvent() {
        if (!currentEvent) return;
        const durationMs = withDurationMs(currentEvent.startMs, currentEvent.endMs);
        if (
            currentEvent.intervalCount >= config.microShiftMinIntervals
            && currentEvent.intervalCount <= config.microShiftMaxIntervals
            && durationMs >= config.microShiftMinDurationMs
            && durationMs <= config.microShiftMaxDurationMs
        ) {
            events.push({
                startMs: currentEvent.startMs,
                endMs: currentEvent.endMs,
                durationMs,
                peakAmplitudeNorm: currentEvent.peakAmplitudeNorm
            });
        }
        currentEvent = null;
    }

    for (const interval of intervals) {
        if (currentEvent && currentEvent.endMs !== interval.startMs) flushCurrentEvent();
        const amp = interval.distanceNorm;
        const vel = interval.velocity;
        const isCandidate = interval.isSaccade === false
            && amp >= config.microShiftMinAmp
            && amp <= config.microShiftMaxAmp
            && vel >= config.microShiftMinVelocity
            && vel < config.microShiftMaxVelocity;

        if (!isCandidate) {
            flushCurrentEvent();
            continue;
        }

        if (!currentEvent) {
            currentEvent = {
                startMs: interval.startMs,
                endMs: interval.endMs,
                intervalCount: 1,
                peakAmplitudeNorm: amp
            };
        } else {
            currentEvent.endMs = interval.endMs;
            currentEvent.intervalCount += 1;
            currentEvent.peakAmplitudeNorm = Math.max(currentEvent.peakAmplitudeNorm, amp);
        }
    }
    flushCurrentEvent();

    const ratePerMin = gazeDurationMs > 0 ? (events.length / gazeDurationMs) * 60000 : 0;
    const ampMean = mean(events.map(event => event.peakAmplitudeNorm)) || 0;
    return {
        microShiftRatePerMin: round(ratePerMin, 2),
        microShiftCount: events.length,
        microShiftAmplitude: round(ampMean, 4)
    };
}

function detrendMovingAverage(values, win = 15) {
    if (!Array.isArray(values) || values.length === 0) return [];
    const out = [];
    let sum = 0;
    const queue = [];
    for (let i = 0; i < values.length; i++) {
        const value = values[i];
        queue.push(value);
        sum += value;
        if (queue.length > win) sum -= queue.shift();
        const avg = sum / queue.length;
        out.push(value - avg);
    }
    return out;
}

function spectralStats(timesMs, signal, minFreq = 0.1, maxFreq = 2.0, step = 0.05) {
    if (!Array.isArray(timesMs) || !Array.isArray(signal) || timesMs.length !== signal.length || signal.length < 64) {
        return { dominantFreq: null, bandPower: null };
    }

    const n = signal.length;
    let maxPower = -Infinity;
    let dominantFreq = null;
    let bandPower = 0;

    for (let f = minFreq; f <= maxFreq + 1e-9; f += step) {
        let re = 0;
        let im = 0;
        for (let i = 0; i < n; i++) {
            const tSec = timesMs[i] / 1000;
            const phi = 2 * Math.PI * f * tSec;
            re += signal[i] * Math.cos(phi);
            im -= signal[i] * Math.sin(phi);
        }
        const power = (re * re + im * im) / (n * n);
        if (power > maxPower) {
            maxPower = power;
            dominantFreq = f;
        }
        if (f >= 0.1 && f <= 1.0) {
            bandPower += power;
        }
    }

    return {
        dominantFreq: Number.isFinite(dominantFreq) ? round(dominantFreq, 3) : null,
        bandPower: Number.isFinite(bandPower) ? round(bandPower, 8) : null
    };
}

function computeHippusProxy(eyeSignals, config) {
    const samples = (eyeSignals || [])
        .filter(s => Number.isFinite(s?.t) && Number.isFinite(s?.pupilProxy))
        .sort((a, b) => a.t - b.t);

    if (samples.length === 0) {
        return {
            hippusStd: 0,
            hippusBandPower: null,
            hippusDominantFreq: null,
            qualityFlag: false,
            qualityReason: 'missing_pupil_proxy'
        };
    }

    if (samples.length < config.hippusMinSamples) {
        return {
            hippusStd: 0,
            hippusBandPower: null,
            hippusDominantFreq: null,
            qualityFlag: false,
            qualityReason: 'insufficient_samples'
        };
    }

    const times = samples.map(s => s.t);
    const values = samples.map(s => s.pupilProxy);
    const detrended = detrendMovingAverage(values, config.hippusDetrendWindow);
    const hippusStd = stdDev(detrended) || 0;
    const spectrum = spectralStats(times, detrended, config.hippusMinFreq, config.hippusMaxFreq, config.hippusFreqStep);
    const qualityFlag = samples.length >= config.hippusQualityMinSamples
        && hippusStd > config.hippusStdMin
        && Number.isFinite(spectrum.dominantFreq);

    let qualityReason = null;
    if (!qualityFlag) {
        if (samples.length < config.hippusQualityMinSamples) {
            qualityReason = 'short_signal';
        } else if (!(hippusStd > config.hippusStdMin)) {
            qualityReason = 'low_variability';
        } else {
            qualityReason = 'spectrum_unstable';
        }
    }

    return {
        hippusStd: round(hippusStd, 6),
        hippusBandPower: spectrum.bandPower,
        hippusDominantFreq: spectrum.dominantFreq,
        qualityFlag,
        qualityReason
    };
}

function buildSubsetMeta(config, scopeMeta = null) {
    return {
        algorithmVersion: config.blinkSource ? CONTINUOUS_BLINK_VERSION : ATTENTION_ALGO_VERSION,
        baselineWindowMs: config.baselineWindowMs,
        baselinePercentile: config.baselinePercentile,
        warmupMs: config.warmupMs,
        closeThresholdRel: config.closeThresholdRel,
        openThresholdRel: config.openThresholdRel,
        minConfirmFrames: config.minConfirmFrames,
        maxEyeIntervalMs: config.maxEyeIntervalMs,
        missingIntervalPolicy: 'reset_baseline_and_closure',
        duplicateTimestampPolicy: 'first_sample_only',
        maxGazeIntervalMs: config.maxGazeIntervalMs,
        gazeMissingIntervalPolicy: 'split_events',
        gazeSignal: 'valid_corrected_or_explicit_legacy_xy',
        blinkCloseThresholdRel: config.blinkCloseThresholdRel,
        blinkOpenThresholdRel: config.blinkOpenThresholdRel,
        blinkMinConfirmFrames: config.blinkMinConfirmFrames,
        blinkMergeGapMs: config.blinkMergeGapMs,
        blinkMinMs: config.blinkMinMs,
        blinkMaxMs: config.blinkMaxMs,
        perclosEpisodeMinMs: config.perclosMinDurationMs,
        perclosCriteria: {
            minDurationMs: config.perclosMinDurationMs,
            minDepthRel: config.perclosMinDepthRel,
            minDeepDwellMs: config.perclosMinDeepDwellMs,
            maxRebounds: config.perclosMaxRebounds,
            reboundHighRel: config.perclosReboundHighRel,
            reboundLowRel: config.perclosReboundLowRel,
            maxClosureSpeed: config.perclosMaxClosureSpeed,
            minOpeningSpeed: config.perclosMinOpeningSpeed,
            noBlinkOverlap: config.perclosNoBlinkOverlap
        },
        perclosWindowsMs: config.perclosWindowsMs,
        microShift: {
            minAmp: config.microShiftMinAmp,
            maxAmp: config.microShiftMaxAmp,
            minVelocity: config.microShiftMinVelocity,
            maxVelocity: config.microShiftMaxVelocity,
            minDurationMs: config.microShiftMinDurationMs,
            maxDurationMs: config.microShiftMaxDurationMs
        },
        scopeStartPhase: scopeMeta?.scopeStartPhase ?? null,
        scopeStartMs: Number.isFinite(scopeMeta?.scopeStartMs) ? scopeMeta.scopeStartMs : null,
        scopeFilterApplied: scopeMeta?.scopeFilterApplied === true
    };
}

function computeMetricsForSubset(eyeSignals, gazeSamples, config = DEFAULTS, scopeMeta = null) {
    const evidenceRows = (eyeSignals || []).filter(s => Number.isFinite(s?.t)).sort((a, b) => a.t - b.t);
    const sortedEye = evidenceRows.filter(s => Number.isFinite(s?.earAvg));
    const blinkDetection = config.blinkSource
        ? selectBlinkScope(evidenceRows, config.blinkSource, config)
        : detectBlinkEventsDualEye(sortedEye, config, evidenceRows);
    const eyeDurationMs = blinkDetection.evidence.rawObservedMs;

    const relativeSamples = buildRelativeEyeSignal(sortedEye, config);
    const rawClosureEvents = detectClosureEvents(relativeSamples, config);
    const perclosClassification = classifyPerclosEvents(rawClosureEvents, relativeSamples, config);
    const closureEvents = perclosClassification.events;
    const perclosEvents = closureEvents.filter(event => event.isPerclosEpisode);
    const markedSamples = markClosedSamples(relativeSamples, perclosEvents);
    const perclos30 = computeSlidingPERCLOS(markedSamples, config.perclosWindowsMs[0], config);
    const perclos60 = computeSlidingPERCLOS(markedSamples, config.perclosWindowsMs[1], config);
    const perclosEpisodes = summarizePerclosEpisodes(closureEvents, eyeDurationMs);
    const blinkSummary = summarizeBlinks(
        closureEvents,
        blinkDetection.blinkEvents,
        blinkDetection.evidence.anyObservedMs,
        config,
        blinkDetection.detectionConfig
    );
    Object.assign(blinkSummary, summarizeClosureClasses(blinkDetection));

    const saccFix = computeSaccadeFixationMetrics(gazeSamples || [], config);
    const gazeDurationMs = saccFix.gazeDurationMs;
    const micro = computeMicroShiftProxy(saccFix.intervals, gazeDurationMs, config);
    const hippus = computeHippusProxy(sortedEye, config);

    return {
        sampleCount: sortedEye.length,
        durationMs: eyeDurationMs,
        eyeDurationMs,
        gazeDurationMs,
        meta: buildSubsetMeta(config, scopeMeta),
        perclos: {
            closedThresholdNorm: config.closeThresholdRel,
            closedThresholdRel: config.closeThresholdRel,
            openThresholdRel: config.openThresholdRel,
            criteria: {
                minDurationMs: config.perclosMinDurationMs,
                minDepthRel: config.perclosMinDepthRel,
                minDeepDwellMs: config.perclosMinDeepDwellMs,
                maxRebounds: config.perclosMaxRebounds,
                reboundHighRel: config.perclosReboundHighRel,
                reboundLowRel: config.perclosReboundLowRel,
                maxClosureSpeed: config.perclosMaxClosureSpeed,
                minOpeningSpeed: config.perclosMinOpeningSpeed,
                noBlinkOverlap: config.perclosNoBlinkOverlap
            },
            candidateCount: perclosClassification.candidateCount,
            rejectedCount: perclosClassification.rejectedCount,
            rejectReasons: { ...perclosClassification.rejectReasons },
            windows: {
                '30s': {
                    meanPct: perclos30.mean,
                    maxPct: perclos30.max,
                    values: perclos30.values
                },
                '60s': {
                    meanPct: perclos60.mean,
                    maxPct: perclos60.max,
                    values: perclos60.values
                }
            },
            episodes: perclosEpisodes
        },
        blinkDynamics: {
            ...blinkSummary
        },
        saccadesAndFixations: {
            saccadeRatePerMin: saccFix.saccadeRatePerMin,
            saccadeCount: saccFix.saccadeCount,
            peakVelocity: saccFix.peakSaccadeVelocity,
            fixationCount: saccFix.fixationCount,
            fixationMeanDurationMs: saccFix.fixationMeanDurationMs,
            fixationDispersion: saccFix.fixationDispersion
        },
        microShiftProxy: micro,
        hippusProxy: hippus
    };
}

function uniq(values) {
    return [...new Set(values)];
}

export function buildAttentionMetrics(sessionData, {continuousBlinks = true}={}) {
    const rawEyeSignals = Array.isArray(sessionData?.eyeSignals) ? sessionData.eyeSignals : [];
    const rawGazeSamples = Array.isArray(sessionData?.eyeTracking) ? sessionData.eyeTracking : [];
    const eyeSignals = rawEyeSignals;
    const gazeSamples = rawGazeSamples;
    const config = continuousBlinks ? {...DEFAULTS, blinkSource:continuousBlinkSource(eyeSignals)} : DEFAULTS;
    const firstTimestamp = minimumFinite([
        ...eyeSignals.map(sample => sample?.t),
        ...gazeSamples.map(sample => sample?.t)
    ]);
    const scopeMeta = {
        scopeStartPhase: 'session_first_measured_frame',
        scopeStartMs: firstTimestamp,
        scopeFilterApplied: false
    };
    const global = computeMetricsForSubset(eyeSignals, gazeSamples, config, scopeMeta);
    // Separate, whole-session measure. Do not overwrite detection durations,
    // change the historical algorithm, or pool incompletely observed eyelids.
    if (continuousBlinks) {
        global.blinkDynamics.bilateralHalfDuration = bilateralHalfTiming(
            config.blinkSource.evidence.rows, config.blinkSource, global.blinkDynamics.blinks);
    }
    const postCalibrationSamples = filterPostCalibrationSamples(rawEyeSignals, rawGazeSamples);
    const postCalibration = computeMetricsForSubset(
        postCalibrationSamples.eyeSignals,
        postCalibrationSamples.gazeSamples,
        config,
        postCalibrationSamples.scope
    );

    const phases = uniq([
        ...eyeSignals.map(s => s?.phase).filter(Boolean),
        ...gazeSamples.map(s => s?.phase).filter(Boolean)
    ]);
    const perPhase = {};
    for (const phase of phases) {
        perPhase[phase] = computeMetricsForSubset(
            eyeSignals.filter(s => s?.phase === phase),
            gazeSamples.filter(s => s?.phase === phase),
            config,
            scopeMeta
        );
    }

    const blocks = uniq([
        ...eyeSignals.map(s => s?.blockId).filter(v => v != null),
        ...gazeSamples.map(s => s?.blockId).filter(v => v != null)
    ]);
    const perBlock = {};
    for (const blockId of blocks) {
        perBlock[String(blockId)] = computeMetricsForSubset(
            eyeSignals.filter(s => s?.blockId === blockId),
            gazeSamples.filter(s => s?.blockId === blockId),
            config,
            scopeMeta
        );
    }

    const focus = {
        cognitiveStimulus: computeMetricsForSubset(
            eyeSignals.filter(s => s?.phase === 'cognitive_stimulus'),
            gazeSamples.filter(s => s?.phase === 'cognitive_stimulus'),
            config,
            scopeMeta
        )
    };

    return {
        version: continuousBlinks ? CONTINUOUS_BLINK_VERSION : ATTENTION_ALGO_VERSION,
        computedAt: Date.now(),
        scope: 'whole_measured_session',
        coverage: { gaze: (sessionData.heatmaps?.accumulation?.summary?.sampleCountTotal
            ?? sessionData.heatmapState?.summary?.sampleCountTotal) > rawGazeSamples.length
            ? 'retained_window' : 'whole_measured_session',
            eyeSignals: sessionData.experimentMeta?.storageRecovery?.signalSeriesIncomplete
                ? 'incomplete_recovered_series'
                : sessionData.experimentMeta?.checkpointRetention?.eyeSignals?.sourceWindowEvictedCount > 0
                    || sessionData.experimentMeta?.checkpointRetention?.eyeSignals?.coverage === 'source_retained_window'
                    ? 'retained_window' : 'whole_measured_session' },
        windows: ['30s', '60s'],
        sampleCounts: {
            eyeSignals: eyeSignals.length,
            gazeSamples: gazeSamples.length
        },
        rawSampleCounts: {
            eyeSignals: rawEyeSignals.length,
            gazeSamples: rawGazeSamples.length
        },
        scopeStartPhase: scopeMeta.scopeStartPhase,
        scopeStartMs: scopeMeta.scopeStartMs,
        scopeFilterApplied: scopeMeta.scopeFilterApplied,
        global,
        postCalibration,
        perPhase,
        perBlock,
        focus
    };
}
