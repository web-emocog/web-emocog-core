// Experimental sample flags, not validated AU events. Capture clock only.
export const DIRECTIONAL_POLICY = Object.freeze({version:'directional-hold.experimental.v2',
    holdsMs:[0,100,200], exitRatios:[1,0.7], maxGapMs:150,
    neutralWindowMs:5000, neutralMinCoverage:0.8, neutralWarningFraction:0.2});

export function createDirectionalTracker(exitRatio = 0.7, legacyZero = true) {
    if (![1,0.7].includes(exitRatio)) throw new TypeError('Invalid exit ratio');
    const states = new Map();
    return function update(channel, timestamp, delta, threshold) {
        const valid = [timestamp,delta,threshold].every(Number.isFinite) && threshold > 0;
        const result = {};
        for (const [direction, sign] of [['increase',1],['decrease',-1]]) {
            result[direction] = {};
            for (const hold of DIRECTIONAL_POLICY.holdsMs) {
                const key = `${channel}:${direction}:${hold}`;
                let state = states.get(key);
                if (!valid) { states.delete(key); result[direction][hold]=null; continue; }
                if (!state || timestamp <= state.last || timestamp-state.last > DIRECTIONAL_POLICY.maxGapMs) {
                    state={start:null,active:false,last:timestamp};
                }
                const value=sign*delta;
                if (hold === 0 && legacyZero) state.active=value>threshold;
                else if (state.active) {
                    if (value<=threshold*exitRatio) {state.active=false; state.start=null;}
                } else if (value>threshold) {
                    state.start ??= timestamp;
                    state.active=timestamp-state.start>=hold;
                } else state.start=null;
                state.last=timestamp; states.set(key,state);
                result[direction][hold]=state.active;
            }
        }
        return result;
    };
}

export function assessNeutral(samples, channels, start, now, expectedFps) {
    const p=DIRECTIONAL_POLICY, end=start+p.neutralWindowMs;
    if (!Number.isFinite(start)) return {status:'not_requested',channels:{}};
    if (now<end) return {status:'collecting',channels:{}};
    if (!channels.length) return {status:'not_requested',channels:{}};
    const stats={};
    const median = values => { const a=values.filter(Number.isFinite).sort((a,b)=>a-b);
        return a.length ? (a[(a.length-1)>>1]+a[a.length>>1])/2 : null; };
    for (const name of channels) {
        const all=samples.filter(r=>r.timestampMs>=start&&r.timestampMs<end);
        const usable=all.map(r=>({t:r.timestampMs,o:r.sensitivity.find(o=>o.channel===name)}))
            .filter(r=>r.o?.exceeds!=null);
        const times=[start,...usable.map(r=>r.t),end];
        const maxGap=Math.max(...times.slice(1).map((t,i)=>t-times[i]));
        const n=usable.length, coverage=n/(expectedFps*5);
        const fraction=n?usable.filter(r=>r.o.exceeds).length/n:null;
        const medianDelta=median(usable.map(r=>r.o.delta)), threshold=median(usable.map(r=>r.o.threshold));
        stats[name]={n,coverage,maxGapMs:maxGap,exceedFraction:fraction,medianDelta,threshold,
            signedShiftToThreshold:threshold>0&&medianDelta!==null?medianDelta/threshold:null,
            status:coverage<p.neutralMinCoverage||maxGap>300?'insufficient_data':
                fraction>p.neutralWarningFraction?'baseline_mismatch':'consistent'};
    }
    const values=Object.values(stats);
    return {status:values.some(v=>v.status==='baseline_mismatch')?'baseline_mismatch':
        values.some(v=>v.status==='insufficient_data')?'insufficient_data':'consistent',channels:stats};
}
