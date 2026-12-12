// Read-only replay of the December pilot. Prints aggregates; never rewrites captures.
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createDirectionalTracker} from '../apps/participant-web/js/emotion/atlas/directional.mjs';

const directory=process.argv[2];
if (!directory) throw new Error('Usage: node tools/atlas-threshold-comparison.mjs <capture-directory>');
const sessions=[];
for (const kind of ['neutral','smile','lips','brows','frowning']) for(let repeat=1;repeat<=3;repeat++) {
    const [header,...frames]=(await readFile(join(directory,`wecog-atlas-${kind}03_${repeat}.jsonl`),'utf8'))
        .trim().split(/\r?\n/).map(JSON.parse);
    if(header.adapterVersion!=='wecog-atlas-recording/1.2.0-pilot') throw new Error('Unexpected pilot version');
    sessions.push({kind,repeat,header,frames:frames.filter(f=>f.phase==='task')});
}
const targets={mouthSmileLeft:'smile',mouthSmileRight:'smile',mouthPressLeft:'lips',mouthPressRight:'lips',
    browInnerUp:'brows',browOuterUpLeft:'brows',browOuterUpRight:'brows',browDownLeft:'frowning',browDownRight:'frowning'};
const mean=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:null;
const grid=[];
for(const k of [2,3,5]) for(const floor of [.0001,.0005,.001,.005,.01]) for(const hold of [0,100,200]) grid.push({k,floor,hold});
const output={schema:'atlas.threshold-comparison/1',
    limitations:'One person; held-out repeats, not held-out people. Sample fractions, not accuracy or event rates. No automatic deployment.',
    annotations:['brows03_1 excluded from action evaluation: mixed frown/raise',
        'smile03_2 last neutral excluded: sustained smile; action-session neutral steps are not used in any fold'],
    selection:'Equal-weight block-mean neutral positive fraction + missed weak-action fraction; ties prefer lower neutral fraction. Tune two repeats, evaluate third.',
    channels:{}};
for(const [channel,kind] of Object.entries(targets)) {
    const available=sessions.filter(s=>s.kind==='neutral'||s.kind===kind)
        .filter(s=>!(s.kind==='brows'&&s.repeat===1));
    const evaluated=grid.map(config=>{
        const blocks=available.map(s=>{
            const tracker=createDirectionalTracker(); let n=0,positive=0;
            for(const f of s.frames) {
                const o=f.sensitivity?.find(o=>o.channel===channel);
                const valid=o?.status==='ok'&&Number.isFinite(o.delta)&&Number.isFinite(o.mad);
                const flags=tracker(channel,f.timestampMs,valid?o.delta:null,valid?Math.max(config.floor,config.k*o.mad):null);
                const action=s.header.actionEvents?.[1];
                const include=s.kind==='neutral'||(f.instructionIndex===1&&action&&
                    f.timestampMs>=action.timestampMs+1000&&f.timestampMs<action.timestampMs+4500);
                if(include&&flags.increase[config.hold]!=null) {n++;positive+=+flags.increase[config.hold];}
            }
            return {kind:s.kind,repeat:s.repeat,n,rate:n?positive/n:null};
        });
        return {config,blocks};
    });
    const score=(item,repeats)=>{
        const b=item.blocks.filter(b=>repeats.includes(b.repeat)&&b.rate!==null);
        const neutral=mean(b.filter(b=>b.kind==='neutral').map(b=>b.rate));
        const weak=mean(b.filter(b=>b.kind!=='neutral').map(b=>b.rate));
        return {neutralPositiveFraction:neutral,weakPositiveFraction:weak,
            loss:neutral===null||weak===null?null:neutral+1-weak};
    };
    output.channels[channel]=[1,2,3].map(heldOut=>{
        const train=[1,2,3].filter(r=>r!==heldOut);
        const ranked=evaluated.map(e=>({e,s:score(e,train)})).filter(x=>x.s.loss!==null)
            .sort((a,b)=>a.s.loss-b.s.loss||a.s.neutralPositiveFraction-b.s.neutralPositiveFraction);
        const best=ranked[0];
        return {heldOut,chosen:best.e.config,training:best.s,validation:score(best.e,[heldOut]),
            referenceK3:score(evaluated.find(e=>e.config.k===3&&e.config.floor===.0001&&e.config.hold===0),[heldOut])};
    });
}
console.log(JSON.stringify(output,null,2));
