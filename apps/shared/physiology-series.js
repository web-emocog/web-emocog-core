(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    root.WecogPhysiologySeries = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
    'use strict';
    const VERSION = 'physiology_series.v1';
    const CHUNK_ROWS = 300;
    const MAX_ROWS = 57600;
    const MAX_TIME = 86400000;
    const SCALE = 1000000;
    const LINK_BIT = 0x100000;
    const MAX_CHUNK_CHARS = CHUNK_ROWS * 12;
    const TORSO_METHOD = 'research.torso_multiscale_bounded.v3';
    const isTorsoMethod = method => method === TORSO_METHOD
        || method === 'research.torso_multiscale_bounded.v2' || method === 'research.torso_multiscale_bounded.v1';
    const GAP_REASONS = Object.freeze(['warming_up','face_missing','face_position','chest_out_of_frame',
        'confidence_below_threshold','no_estimate','analysis_unavailable','paused']);
    const MAX_GAPS = 2000;
    const channels = {
        heartRate: { min: 100, max: 30000, scoreMin: 200001, gap: 750 },
        respiration: { min: 600, max: 2400, scoreMin: 200000, gap: 1500 },
    };
    const exact = (obj, keys, optional = []) => obj && typeof obj === 'object' && !Array.isArray(obj)
        && Object.keys(obj).every(key => keys.includes(key) || optional.includes(key)) && keys.every(key => Object.hasOwn(obj, key));
    const validMethod = value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);
    const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

    function encodeBytes(bytes) {
        return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    }

    function decodeBytes(token) {
        if (typeof token !== 'string' || token.length < 10 || token.length > MAX_CHUNK_CHARS
            || !/^[A-Za-z0-9_-]+$/.test(token) || token.length % 4 === 1) return null;
        const text = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
        const bytes = Uint8Array.from(text, c => c.charCodeAt(0));
        return encodeBytes(bytes) === token ? bytes : null;
    }

    // Big endian: 2-byte clock (4 when high bit is set), centi-rate uint16,
    // confidence uint24 with continuity at bit 20. First clock is absolute.
    function append(bytes, clock, rate, score, connected) {
        if (clock > 0x7fff) bytes.push(0x80 | (clock >>> 24), (clock >>> 16) & 255);
        bytes.push((clock >>> 8) & 255, clock & 255, rate >>> 8, rate & 255);
        const flags = score | (connected ? LINK_BIT : 0);
        bytes.push(flags >>> 16, (flags >>> 8) & 255, flags & 255);
    }

    function walkChannel(channel, name, throughMs, visit) {
        const rule = Object.hasOwn(channels, name) ? channels[name] : null;
        if (!rule || !int(throughMs, 0, MAX_TIME) || !exact(channel, ['truncated', 'chunks'], ['methodVersion'])
            || (Object.hasOwn(channel, 'methodVersion') && !validMethod(channel.methodVersion))
            || typeof channel.truncated !== 'boolean' || !Array.isArray(channel.chunks)
            || channel.chunks.length > Math.ceil(MAX_ROWS / CHUNK_ROWS)) return false;
        let previous = -Infinity, count = 0;
        const scoreMin = name === 'respiration' && (isTorsoMethod(channel.methodVersion)
            || channel.methodVersion === 'mixed_methods') ? 0 : rule.scoreMin;
        for (let j = 0; j < channel.chunks.length; j++) {
            const bytes = decodeBytes(channel.chunks[j]);
            if (!bytes) return false;
            let rows = 0;
            for (let i = 0; i < bytes.length;) {
                const wide = (bytes[i] & 128) !== 0;
                if (bytes.length - i < (wide ? 9 : 7)) return false;
                let clock = bytes[i++] & 127;
                clock = clock * 256 + bytes[i++];
                if (wide) {
                    clock = (clock * 256 + bytes[i++]) * 256 + bytes[i++];
                    if (clock <= 0x7fff) return false;
                }
                const centi = bytes[i++] * 256 + bytes[i++];
                const flags = (bytes[i++] * 256 + bytes[i++]) * 256 + bytes[i++];
                const score = flags & (LINK_BIT - 1), connected = (flags & LINK_BIT) !== 0;
                if (flags >= 2 * LINK_BIT || !int(clock, rows ? 1 : 0, throughMs - 1)
                    || !int(centi, rule.min, rule.max) || !int(score, scoreMin, SCALE)
                    || ++rows > CHUNK_ROWS || ++count > MAX_ROWS) return false;
                const t = rows === 1 ? clock : previous + clock;
                if (t <= previous || t >= throughMs || (connected && t - previous > rule.gap)) return false;
                if (visit) visit(t, centi / 100, score / SCALE, connected);
                previous = t;
            }
            if (j !== channel.chunks.length - 1 && rows !== CHUNK_ROWS) return false;
        }
        return true;
    }

    function validSeries(value, throughMs) {
        return exact(value, ['schemaVersion', 'heartRate', 'respiration']) && value.schemaVersion === VERSION
            && walkChannel(value.heartRate, 'heartRate', throughMs) && walkChannel(value.respiration, 'respiration', throughMs);
    }

    function validGapLog(log, throughMs) {
        if (!exact(log, ['truncated','spans']) || typeof log.truncated !== 'boolean'
            || !Array.isArray(log.spans) || log.spans.length > MAX_GAPS) return false;
        const ends = { heartRate: 0, respiration: 0 };
        let lastStart = 0;
        for (const row of log.spans) {
            if (!exact(row, ['channel','startMs','endMs','reason'])
                || !Object.hasOwn(ends, row.channel) || !GAP_REASONS.includes(row.reason)
                || !int(row.startMs, Math.max(lastStart, ends[row.channel]), throughMs)
                || !int(row.endMs, row.startMs + 1, throughMs)) return false;
            lastStart = row.startMs; ends[row.channel] = row.endMs;
        }
        return true;
    }

    class ChannelRecorder {
        constructor(name, saved, throughMs, incomplete = false) {
            if (!Object.hasOwn(channels, name)) throw new TypeError('Unknown physiology series channel');
            this.rule = channels[name];
            this.name = name;
            this.methodVersion = null;
            this.chunks = [];
            this.tail = [];
            this.lastT = null;
            this.count = 0;
            this.truncated = incomplete;
            if (saved && walkChannel(saved, name, throughMs)) {
                walkChannel(saved, name, throughMs, (t, rate, score, connected) => {
                    this.append(t, Math.round(rate * 100), Math.round(score * SCALE), connected);
                });
                this.truncated = saved.truncated;
                this.methodVersion = saved.methodVersion || null;
            } else if (saved) {
                this.truncated = true;
            }
            this.lastConnectedT = null;
        }

        disconnect() { this.lastConnectedT = null; }

        append(t, rate, score, connected) {
            append(this.tail, this.tail.length ? t - this.lastT : t, rate, score, connected);
            this.lastT = t;
            if (++this.count % CHUNK_ROWS === 0) {
                this.chunks.push(encodeBytes(this.tail));
                this.tail.length = 0;
            }
        }

        record(t, rate, confidence, maxGap = this.rule.gap, methodVersion = null) {
            const method = validMethod(methodVersion) ? methodVersion : null;
            const research = this.name === 'respiration' && isTorsoMethod(method);
            const scoreMin = research ? 0 : this.rule.scoreMin;
            if (!int(t, 0, MAX_TIME - 1) || (this.lastT !== null && t <= this.lastT)
                || !Number.isFinite(rate) || rate < this.rule.min / 100 || rate > this.rule.max / 100
                || !Number.isFinite(confidence) || confidence > 1
                || (this.name === 'heartRate' ? confidence <= .2 : confidence < scoreMin / SCALE)) {
                this.disconnect();
                return;
            }
            if (this.count === MAX_ROWS) {
                this.truncated = true;
                return;
            }
            if (this.count && this.methodVersion !== method && this.methodVersion !== 'mixed_methods') {
                this.methodVersion = 'mixed_methods';
                this.disconnect();
            } else if (!this.count) this.methodVersion = method;
            const connected = this.lastConnectedT !== null && t - this.lastConnectedT <= Math.min(maxGap, this.rule.gap);
            this.append(t, Math.round(rate * 100), Math.max(scoreMin, Math.floor(confidence * SCALE)), connected);
            this.lastConnectedT = t;
        }

        snapshot() {
            return { truncated: this.truncated,
                ...(this.methodVersion ? { methodVersion: this.methodVersion } : {}),
                chunks: this.tail.length ? [...this.chunks, encodeBytes(this.tail)] : this.chunks.slice() };
        }
    }

    return { VERSION, MAX_ROWS, CHUNK_ROWS, TORSO_METHOD, isTorsoMethod, GAP_REASONS, MAX_GAPS,
        walkChannel, validSeries, validGapLog, ChannelRecorder };
});
