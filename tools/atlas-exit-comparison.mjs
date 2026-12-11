// Select thresholds only on series 03; evaluate frozen choices on series 04.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDirectionalTracker} from '../apps/participant-web/js/emotion/atlas/directional.mjs';
const [oldDir,newDir]=process.argv.slice(2);
if(!oldDir||!newDir) throw new Error('Usage: node tools/atlas-exit-comparison.mjs <series03-dir> <series04-dir>');
const load=async(dir,name)=>{
    const [header,...frames]=(await readFile(join(dir,`wecog-atlas-${name}.jsonl`),'utf8')).trim().split(/\r?\n/).map(JSON.parse);
    return {name,header,frames:frames.filter(f=>f.phase==='task')};
};
const old=[];
for(const kind of ['neutral','brows','lips'])for(let i=1;i<=3;i++) {
    if(kind==='brows'&&i===1)continue; // User reported mixed actions.
    old.push({...await load(oldDir,`${kind}03_${i}`),kind});
}
const fresh={};for(const kind of ['neutral','brows','lips'])fresh[kind]=await load(newDir,`${kind}04`);
const mean=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:null;
function replay(s,channel,c,hold,exitRatio) {
    const update=createDirectionalTracker(exitRatio,false), bins=Array.from({length:5},()=>({n:0,positive:0}));
    for(const f of s.frames) {
        const o=f.sensitivity?.find(o=>o.channel===channel);
        const valid=o?.status==='ok'&&Number.isFinite(o.delta)&&Number.isFinite(o.mad);
        const flag=update(channel,f.timestampMs,valid?o.delta:null,valid?Math.max(c.floor,c.k*o.mad):null).increase[hold];
        const i=f.instructionIndex,e=s.header.actionEvents?.[i];
        if(!e||!bins[i]||f.timestampMs<e.timestampMs+1000||f.timestampMs>=e.timestampMs+4500||flag===null)continue;
        bins[i].n++; bins[i].positive+=+flag;
    }
    return bins.map(b=>({...b,fraction:b.n?b.positive/b.n:null}));
}
const output={schema:'atlas.exit-comparison/1',
    method:'Fit k/floor on series03 only using 100ms, exit=1. Equal block weighting: neutral positive fraction + missed weak fraction. Neutral includes steps 0/2/4 of action blocks. Series04 is held out. Compare all six hold/exit combinations with frozen thresholds.',
    limitations:'One person. Instructions are not movement ground truth; sample fractions, not accuracy or event rates. No automatic application.',
    exclusions:['brows03_1 excluded entirely from action training; mixed movements'],channels:{}};
for(const [channel,kind] of Object.entries({mouthPressLeft:'lips',mouthPressRight:'lips',
    browInnerUp:'brows',browOuterUpLeft:'brows',browOuterUpRight:'brows'})) {
    const candidates=[];
    for(const k of [2,3,5])for(const floor of [.0001,.001,.005,.01]) {
        const c={k,floor}, neutral=[], weak=[];
        for(const s of old.filter(s=>s.kind==='neutral'||s.kind===kind)) {
            const b=replay(s,channel,c,100,1);
            const a=(s.kind==='neutral'?b:[b[0],b[2],b[4]]).map(v=>v.fraction).filter(v=>v!==null);
            if(a.length)neutral.push(mean(a));
            if(s.kind===kind&&b[1].fraction!==null)weak.push(b[1].fraction);
        }
        const nr=mean(neutral),wr=mean(weak);
        candidates.push({config:c,neutral:nr,weak:wr,loss:nr===null||wr===null?Infinity:nr+1-wr});
    }
    candidates.sort((a,b)=>a.loss-b.loss||a.neutral-b.neutral);
    const selected=candidates[0], variants=[];
    for(const config of [{k:3,floor:.0001},selected.config])for(const exitRatio of [1,.7])for(const hold of [0,100,200]) {
        variants.push({config,exitRatio,hold,neutral:replay(fresh.neutral,channel,config,hold,exitRatio),
            action:replay(fresh[kind],channel,config,hold,exitRatio)});
    }
    output.channels[channel]={selected,variants};
}
console.log(JSON.stringify(output,null,2));
