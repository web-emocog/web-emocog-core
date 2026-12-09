import {GAZE_MODELS} from './participant-gaze-models.mjs?v=20261208-block-choice1';
import {qcGazeSignal} from './qc-signal.mjs';

const arms=Object.keys(GAZE_MODELS);
const pairKeys=['eyePatch','cornerWidth'];
const dict=()=>Object.create(null);
const maxBlocks=250,maxAois=400,maxCalibrationRounds=24,maxWindows=120,windowMs=60_000;
const maxPresentations=5000,maxHeadPoseIntervals=4096;
const validTimeSource='passive_valid_time.v1';
const id=value=>typeof value==='number'&&Number.isSafeInteger(value)?String(value):
    typeof value==='string'&&value.length<=128?value:null;
const fileId=value=>{const s=id(value);return s&&/^[A-Za-z0-9._-]+$/.test(s)?s:null;};
const mapping=(keys,f)=>Object.fromEntries(keys.map(k=>[k,f(k)]));
const stats=()=>({frames:0,blockedFrames:0,geometryFrames:0,primaryFrames:{eyePatch:0,baseline:0},models:mapping(arms,()=>({valid:0,onScreen:0,offScreen:0,missing:0,
    insideStimulus:0})),paired:mapping(pairKeys,()=>({common:0,bothOnScreen:0,disagreeOnScreen:0,distanceSumPx:0}))});

function pointInAoi(x,y,{shape,points:p}){
    if(shape==='rectangle'||shape==='ellipse'){
        const [a,b]=p;
        const dx=(b.x-a.x)/2, dy=(b.y-a.y)/2;
        return shape==='rectangle'?Math.abs(x-a.x-dx)<=Math.abs(dx)&&Math.abs(y-a.y-dy)<=Math.abs(dy):
            dx!==0&&dy!==0&&((x-a.x-dx)/dx)**2+((y-a.y-dy)/dy)**2<=1;
    }
    let inside=false;
    for(let i=0,j=p.length-1;i<p.length;j=i++){
        if((p[i].y>y)!==(p[j].y>y)&&x<(p[j].x-p[i].x)*(y-p[i].y)/(p[j].y-p[i].y)+p[i].x)inside=!inside;
    }
    return inside;
}

function aoisFor(definition,blockId,stimulusId){
    const blocks=definition?.blocks;
    if(!Array.isArray(blocks)||stimulusId===null)return [];
    const block=blocks.find(b=>id(b?.id)===blockId);
    const definitions=block?.blockConfig?.aoiDefinitions??block?.content?.aoiDefinitions;
    const key=stimulusId.replace(/^api:/,'');
    const values=Object.hasOwn(definitions??{},key)?definitions[key]:
        Object.hasOwn(definitions??{},'api:'+key)?definitions['api:'+key]:null;
    if(!Array.isArray(values))return [];
    return values.slice(0,100).flatMap(a=>{
        const p=a?.points,k=id(a?.id),shape=a?.shape;
        if(!k||!Array.isArray(p)||p.length>100||(shape==='polygon'?p.length<3:p.length!==2)||
            !['rectangle','ellipse','polygon'].includes(shape)||
            !p.every(q=>[q?.x,q?.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1)))return [];
        return [{id:k,shape,points:p}];
    });
}

const summarize=s=>({
    frames:s.frames,blockedFrames:s.blockedFrames,geometryFrames:s.geometryFrames,primaryFrames:s.primaryFrames,models:s.models,
    pairedWithBaseline:mapping(pairKeys,k=>{
        const {distanceSumPx,...p}=s.paired[k];
        return {...p,meanDistancePx:p.bothOnScreen?distanceSumPx/p.bothOnScreen:null};
    }),
});

function summarizeHeadPoseExclusions(rows,observedPresentations) {
    const intervals=[], covered=new Set();
    let truncated=false;
    for (const row of Array.isArray(rows)?rows:[]) {
        const presentationId=id(row?.presentationId);
        const observed=observedPresentations.get(presentationId);
        const validTime=row?.validTime;
        if (!observed || observed.blockId!==id(row.blockId) || observed.attempt!==row.attempt
            || covered.has(presentationId) || validTime?.schemaVersion!==validTimeSource
            || !Number.isSafeInteger(validTime.actualMs) || !Array.isArray(validTime.excludedSegments)) continue;
        covered.add(presentationId);
        for (const item of validTime.excludedSegments) {
            if (!Array.isArray(item?.reasons) || !item.reasons.includes('head_pose')) continue;
            const {startMs,endMs}=item;
            if (!Number.isSafeInteger(startMs)||!Number.isSafeInteger(endMs)||
                startMs<0||endMs<=startMs||endMs>validTime.actualMs) continue;
            if (intervals.length===maxHeadPoseIntervals) { truncated=true; break; }
            intervals.push({blockId:observed.blockId,attempt:observed.attempt,presentationId,startMs,endMs});
        }
    }
    return {source:validTimeSource,reason:'head_pose',timeBase:'presentation_onset_ms',
        presentationsWithValidTime:covered.size,truncated,intervals};
}

// Local, bounded diagnostic only. This object must never be attached to sessionData.
export function createGazeComparison({definition,participantId,sessionId,resumed=false}){
    participantId=fileId(participantId);sessionId=id(sessionId);
    if(!participantId||!sessionId)return null;
    const total=stats(), blocks=new Map(), calibration=[], aois=new Map(), windows=new Map();
    const observedPresentations=new Map();
    let lastTimestamp=-Infinity, firstMeasurement=null, truncated=false, final=null, cache=null;
    function modelFrame(bucket,frame,signals,rect){
        bucket.frames++; if(frame.blocked)bucket.blockedFrames++;if(rect)bucket.geometryFrames++;
        if(Object.hasOwn(bucket.primaryFrames,frame.primary))bucket.primaryFrames[frame.primary]++;
        const normalized=dict();
        for(const k of arms){
            const s=signals[k],m=bucket.models[k];
            if(!s){m.missing++;continue;}
            m.valid++;m[s.onScreen?'onScreen':'offScreen']++;
            if(rect&&s.onScreen){
                const x=(s.x-rect.left)/rect.width,y=(s.y-rect.top)/rect.height;
                if(x>=0&&x<=1&&y>=0&&y<=1){normalized[k]={x,y};m.insideStimulus++;}
            }
        }
        for(const k of pairKeys){
            const a=signals.baseline,b=signals[k],p=bucket.paired[k];
            if(!a||!b)continue;
            p.common++;
            if(a.onScreen!==b.onScreen)p.disagreeOnScreen++;
            if(a.onScreen&&b.onScreen){p.bothOnScreen++;p.distanceSumPx+=Math.hypot(a.x-b.x,a.y-b.y);}
        }
        return normalized;
    }
    return {
        calibration(result){
            if(final)return;
            if(calibration.length>=maxCalibrationRounds){truncated=true;return;}
            calibration.push({round:calibration.length+1,primary:result.primary,fallbackReason:result.fallbackReason,models:result.models,
                ...(result.blockCalibration?{blockCalibration:result.blockCalibration}:{})});
        },
        observe(frame,context,viewport,rect){
            if(final||!Number.isFinite(frame?.t)||frame.t<=lastTimestamp)return;
            lastTimestamp=frame.t;
            const blockId=id(context?.blockId),attempt=Number.isSafeInteger(context?.attempt)?context.attempt:null;
            // Only a task-owned measurement can enter block/AOI counts.
            if(!blockId)return;
            const presentationId=id(context.presentationId);
            if (presentationId && attempt!==null && !observedPresentations.has(presentationId)) {
                if (observedPresentations.size<maxPresentations) observedPresentations.set(presentationId,{blockId,attempt});
                else truncated=true;
            }
            const blockKey=JSON.stringify([blockId,attempt]);
            let block=blocks.get(blockKey);
            if(!block&&blocks.size<maxBlocks){block={blockId,attempt,data:stats()};blocks.set(blockKey,block);}
            if(!block)truncated=true;
            const media=rect&&[rect.left,rect.top,rect.width,rect.height].every(Number.isFinite)&&rect.width>0&&rect.height>0?rect:null;
            const signals=mapping(arms,k=>frame[k]?.frameTimestamp===frame.t?qcGazeSignal(frame[k],viewport):null);
            firstMeasurement??=frame.t;
            const startOffsetMs=Math.floor((frame.t-firstMeasurement)/windowMs)*windowMs;
            let window=windows.get(startOffsetMs);
            if(!window&&windows.size<maxWindows){window=stats();windows.set(startOffsetMs,window);}
            if(window)modelFrame(window,frame,signals,media);
            else truncated=true;
            const normalized=modelFrame(total,frame,signals,media);
            if(block)modelFrame(block.data,frame,signals,media);
            const stimulusId=id(context.stimulusId);
            if(!media||!stimulusId||!presentationId)return;
            if(!cache||cache.blockId!==blockId||cache.stimulusId!==stimulusId){
                cache={blockId,stimulusId,defs:aoisFor(definition,blockId,stimulusId)};
            }
            for(const a of cache.defs){
                const key=JSON.stringify([blockId,attempt,stimulusId,a.id]);
                let summary=aois.get(key);
                if(!summary){
                    if(aois.size>=maxAois){truncated=true;break;}
                    summary={blockId,attempt,stimulusId,aoiId:a.id,geometryFrames:0,
                        inAoi:mapping(arms,()=>0),onStimulus:mapping(arms,()=>0)};
                    aois.set(key,summary);
                }
                summary.geometryFrames++;
                for(const k of arms){
                    const p=normalized[k];
                    if(!p)continue;
                    summary.onStimulus[k]++;
                    if(pointInAoi(p.x,p.y,a))summary.inAoi[k]++;
                }
            }
        },
        finish(cognitiveResults){
            if (final) return final;
            // These are already-recorded QC exclusions, not evidence that a
            // warning was shown, nor a new per-frame pose or camera log.
            const headPoseExclusions=summarizeHeadPoseExclusions(cognitiveResults,observedPresentations);
            observedPresentations.clear();
            return final={schemaVersion:'gaze_on_target_comparison.v1',participantId,sessionId,
                comparisonScope:resumed?'since_page_restore':'single_page_run',truncated:truncated||headPoseExclusions.truncated,
                methods:{...GAZE_MODELS},primary:calibration.at(-1)?.primary??null,fallbackReason:calibration.at(-1)?.fallbackReason??null,
                calibration,session:summarize(total),blocks:[...blocks.values()].map(({blockId,attempt,data})=>({blockId,attempt,...summarize(data)})),
                windows:[...windows].map(([startOffsetMs,data])=>({startOffsetMs,durationMs:windowMs,...summarize(data)})),
                aoiMeasure:'corrected_frame_membership_not_fixation_or_accuracy',aois:[...aois.values()],headPoseExclusions};
        },
    };
}

export function gazeComparisonFilename(report){
    const participantId=fileId(report?.participantId);
    return participantId?`gaze_coparation_id-${participantId}.json`:null;
}
