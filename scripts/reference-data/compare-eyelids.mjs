// Offline comparison only. Inputs stay on disk; stdout contains counts, not traces.
import { readFileSync } from 'node:fs';
import { releaseAnchors } from './eyelid-timing.mjs';
import { buildAttentionMetrics, continuousBlinkSource, halfAmplitudeMs } from '../../apps/participant-web/js/gaze-tracker/attention-metrics.js';

const median = xs => {
    const ordered = [...xs].sort((a,b) => a-b), n = ordered.length;
    return n ? (ordered[(n-1)>>1] + ordered[n>>1]) / 2 : null;
};
const round = n => Number.isFinite(n) ? +n.toFixed(2) : null;
const [file, tracker, zone = '+03:00'] = process.argv.slice(2);
const { startTime, events, eyeSignals, localClockSync } = JSON.parse(readFileSync(file, 'utf8'));
const lines = readFileSync(tracker, 'utf8').trimEnd().split(/\r?\n/);
const header = lines.shift().split(',');
const clock = header[3].match(/^TIME\((\d{4}\/\d\d\/\d\d) ([\d:.]+)\)$/);
if (!clock || header[16] !== 'CS' || header[28] !== 'BKID' || header[29] !== 'BKDUR') throw Error('Unsupported Gazepoint export');
const start = Date.parse(clock[1].replaceAll('/', '-') + 'T' + clock[2] + zone);
const clicks = [], reference = [];
let prevId = 0, prevTime = -Infinity, first, began, rejected = 0;
for (const line of lines) {
    const fields = line.split(',');
    const t = +fields[3]*1000, id = +fields[28], duration = +fields[29]*1000;
    if (fields.length !== header.length || !(t > prevTime) || !Number.isInteger(id) || !Number.isFinite(duration))
        throw Error('Ambiguous tracker record');
    first ??= t;
    if (+fields[16] === 3) clicks.push(t);
    if (duration > 0) {
        if (prevId > 0 && Math.abs(t-duration-began) <= 30) reference.push([t-duration,t]);
        else rejected++;
    }
    if (id !== prevId) began = t;
    prevId = id;
    prevTime = t;
}
const t = eyeSignals.map(row => row.t - startTime);
if (!Number.isFinite(start) || !t.length || t.some((v,i) => !Number.isFinite(v) || (i && v <= t[i-1]))) throw Error('Invalid timeline');
const source = continuousBlinkSource(eyeSignals);
// The historical JSON cannot reveal rows already discarded by the old recorder.
// Count stored samples, then samples usable for EAR, without joining to gaze.
const finiteLids = eyeSignals.filter(row => row.valid !== false &&
    [row.leftEAR, row.rightEAR, row.earAvg].some(Number.isFinite)).length;
const results = [false,true].map(continuousBlinks => buildAttentionMetrics({eyeSignals},{continuousBlinks}).global.blinkDynamics);
const report = { trackerHz: round(1000*(lines.length-1)/(prevTime-first)), trackerCount: reference.length, rejected,
    lidHz:round(1000*(t.length-1)/(t.at(-1)-t[0])), rows:t.length, usablePct:round(100*results[1].blinkObservedMs/(t.at(-1)-t[0])),
    finiteLids, counts:results.map(b => b.blinkCount), bilateral:results[1].bilateralBlinkCount };
function match(local, ref) {
    let i=0, j=0;
    const diff = [], half = [], standard = [];
    while (i<local.length && j<ref.length) {
        const [u,v] = local[i], [r,s] = ref[j];
        if (Math.abs(u-r)<=100) {
            diff.push((v-u)-(s-r));
            if (Number.isFinite(local[i][2])) {
                half.push(local[i][2]-(s-r));
                standard.push(diff.at(-1));
            }
            i++; j++;
        }
        else if (u<r) i++;
        else j++;
    }
    const mae = xs => round(xs.reduce((sum,v)=>sum+Math.abs(v),0)/xs.length);
    return { matched:diff.length, missed:ref.length-diff.length, extra:local.length-diff.length,
        ...(half.length ? { halfAmplitude: { n:half.length, originalMaeMs:mae(standard),
            maeMs:mae(half), medianAbsMs:round(median(half.map(Math.abs))), biasMs:round(median(half)) } } : {}),
        medianAbsMs:round(median(diff.map(Math.abs))), biasMs:round(median(diff)),
        maeMs:mae(diff) };
}
function compare() {
    const coarse = startTime-start;
    if (t[0]+coarse>prevTime || t.at(-1)+coarse<first) return { error:'no_overlap' };
    const anchors = type => events.filter(e=>e.type===type).map(e=>e.tRelMs);
    let train = anchors('calibration_instruction_acknowledged'), test = anchors('validation_instruction_acknowledged');
    if (train.length===1 && test.length===1) {
        train = [...train,...test];
        test = [...anchors('validation_continue_selected'),...anchors('quality_policy_acknowledged')];
    }
    const direct = releaseAnchors(localClockSync,clicks,coarse);
    if (direct?.error) return direct;
    if (direct) { train = direct.fit; test = direct.check; }
    const selected = new Set();
    const offset = x => {
        const candidates = clicks.filter(c => Math.abs(c-coarse-x)<=100);
        if (candidates.length!==1 || selected.has(candidates[0])) return NaN;
        selected.add(candidates[0]);
        return candidates[0]-x;
    };
    const offsets = train.map(offset), delta = median(offsets);
    const checks = test.map(offset);
    const residual = Math.max(...[...offsets,...checks].map(x=>Math.abs(x-delta)));
    if (train.length<2 || test.length<2 || !(residual<=20)) return { error:'uncertain_alignment' };
    const eyes = t.map(x=>x+delta);
    const within = ([a,b])=>a>=Math.max(first,eyes[0]) && b<=Math.min(prevTime,eyes.at(-1));
    const ref = reference.filter(within);
    const pairs = b => b.blinks.map(e=>[e.startMs-startTime+delta,e.endMs-startTime+delta]).filter(within);
    const complete = (rows,bit) => rows.filter(([a,b])=>{
        let l=0,h=eyes.length;
        while (l<h) { const mid=(l+h)>>1; if(eyes[mid]<=a) l=mid+1; else h=mid; }
        for (let k=l;k<eyes.length;k++) {
            if (!(source.evidence.links[k]&bit)) return false;
            if (eyes[k]>=b) return true;
        }
        return false;
    });
    const bilateral = source.events.filter(e=>source.evidence.labels.get(e)==='bilateral')
        .map(e=>[e.startMs-startTime+delta,e.endMs-startTime+delta,
            halfAmplitudeMs(eyeSignals,source.evidence.indices,e,source.detectionConfig.maxEyeIntervalMs)]).filter(within);
    const span = t.at(-1) - t[0];
    const thirds = [0,0,0];
    for (const x of [...train,...test]) {
        if (x>=t[0] && x<=t.at(-1)) thirds[Math.min(2,Math.floor(3*(x-t[0])/span))]++;
    }
    return { anchors:selected.size, clockSource:direct?'mouse_release':'legacy_ui', anchorsByThird:thirds,
        driftUnverified:thirds.some(n=>n===0), residualMs:round(residual), spanRef:ref.length, before:match(pairs(results[0]),ref),
        after:match(pairs(results[1]),ref), common:match(complete(pairs(results[1]),1),complete(ref,1)),
        bilateralSpan:match(bilateral,ref), bilateralCommon:match(complete(bilateral,2),complete(ref,2)) };
}
console.log(JSON.stringify({...report,...compare()}));
