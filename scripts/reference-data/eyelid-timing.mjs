// Offline comparison only. Never fit a clock to the blink events under test.
export function releaseAnchors(sync, trackerClicks, coarse) {
    if (sync?.version !== 'navigation_releases.v1') return null;
    const times = sync.releasesMs;
    if (!Array.isArray(times) || times.length > 512 || times.some((t, i) =>
        !Number.isSafeInteger(t) || t < 0 || (i && t <= times[i - 1]))) return { error: 'invalid_sync' };
    const pairs = times.map(t => trackerClicks.filter(c => Math.abs(c - coarse - t) <= 100));
    const unique = times.filter((t, i) => pairs[i].length === 1 &&
        !pairs.some((other, j) => j !== i && other.includes(pairs[i][0])));
    if (unique.length < 4) return null;
    return { fit: unique.filter((_, i) => i % 2 === 0), check: unique.filter((_, i) => i % 2 !== 0) };
}
