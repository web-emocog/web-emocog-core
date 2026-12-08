import GazeTracker from './GazeTracker.js?v=20261208-block-calib1';
import {EYE_PATCH_METHOD,eyePatchFeaturesForFrame} from './eye-patch-features.mjs?v=20261107-143';
import {fitValidationCorrection,assessCorrectionBenchmark,calculateValidationMetrics,validationMeetsTargetLimits} from './validation-metrics.mjs?v=20261204-capacity1';
import {createValidationSamplingWindow,validationTargetCoverage} from './validation-sampling.mjs?v=20261204-capacity1';

export const PARTICIPANT_EYE_PATCH_METHOD='eye_patch_ridge.v1';
export const PARTICIPANT_MIXED_GAZE_METHOD='mixed_session_gaze.v1';
export const GAZE_MODELS=Object.freeze({
    baseline:'same_eye_iris.v2',eyePatch:PARTICIPANT_EYE_PATCH_METHOD,cornerWidth:'corner_width_iris.experimental.v1',
});
const controls=['eyePatch','cornerWidth'];
const scalar=n=>Number.isFinite(n)?n:null;
const fitSize=f=>[f?.frameSize?.width,f?.frameSize?.height].every(n=>Number.isSafeInteger(n)&&n>1&&n<=16384);
const samplesFor=(stage,s)=>stage==='correction'?[s?.rawX,s?.rawY]:[s?.correctedX,s?.correctedY];

export function chooseBlockCalibration(currentPoints,challenger,viewport,minimums) {
    // Same raw-signal trimming as the challenger, but evaluate the old fit's
    // existing correction as-is: no tuning on the independent benchmark.
    const evaluated=assessCorrectionBenchmark(currentPoints,viewport,false);
    const points=evaluated.correctedCandidatePoints,metrics=evaluated.correctedCandidateMetrics;
    const coverage=validationTargetCoverage(points,minimums.length,minimums);
    const current={coverage,metrics,points,rawMetrics:evaluated.rawMetrics,
        passed:coverage.complete&&validationMeetsTargetLimits(points,viewport)};
    if (!current.passed) return {winner:challenger.passed?'new':null,reason:challenger.passed?'current_failed':'both_failed',current};
    if (!challenger.passed) return {winner:'current',reason:'new_failed',current};
    const candidateUsesCorrection=challenger.postCalibrationCorrection?.applied===true;
    const oldByTarget=new Map(currentPoints.map(point=>[point.pointIndex,point.samples]));
    const pairedCurrent=[], pairedNew=[];
    for (const point of challenger.benchmarkPoints??[]) {
        const oldByTime=new Map((oldByTarget.get(point.pointIndex)??[]).map(sample=>[sample.frameTimestamp,sample]));
        const oldSamples=[], newSamples=[];
        for (const sample of point.samples) {
            const old=oldByTime.get(sample.frameTimestamp);
            const x=candidateUsesCorrection?sample.gazeX:sample.rawX;
            const y=candidateUsesCorrection?sample.gazeY:sample.rawY;
            if (!Number.isFinite(sample.frameTimestamp)||!old||!Number.isFinite(x)||!Number.isFinite(y)) continue;
            oldByTime.delete(sample.frameTimestamp);
            oldSamples.push(old);newSamples.push({...sample,gazeX:x,gazeY:y});
        }
        pairedCurrent.push({...point,samples:oldSamples});
        pairedNew.push({...point,samples:newSamples});
    }
    if (!validationTargetCoverage(pairedNew,minimums.length,minimums).complete)
        return {winner:'current',reason:'insufficient_common_captures',current};
    const before=calculateValidationMetrics(pairedCurrent,viewport),after=calculateValidationMetrics(pairedNew,viewport);
    const better=after.accuracyPx<before.accuracyPx&&after.precisionPx<=before.precisionPx
        &&validationMeetsTargetLimits(pairedNew,viewport);
    return {winner:better?'new':'current',reason:better?'new_better':'no_paired_improvement',current};
}

export function createParticipantGazeModels({Tracker=GazeTracker, readPatch=eyePatchFeaturesForFrame}={}){
    let models={}, endStatus={}, reasons={}, features=new WeakMap(), size=null, results=null, point=null, validation={}, applied={};
    let acceptedClicks={}, missedClicks={};
    let primary='baseline', fallbackReason=null;
    function reject(k,reason){
        models[k]?.reset();delete models[k];
        reasons[k]=reason;
    }
    function predictSide(k,frame,viewport){
        const key=frame?.landmarks,t=frame?.timestamp;
        if(!models[k]?.isCalibrated()||!Number.isFinite(t)||!Array.isArray(key))return null;
        try{
            if(k==='eyePatch'){
                if(frame.frameSize?.width!==size?.width||frame.frameSize?.height!==size?.height)return null;
                const patch=readPatch(frame);
                if(!patch)return null;
                features.set(key,patch);
            }
            models[k].updateScreenSize(viewport.width,viewport.height);
            const gaze=models[k].predict(key,{timestamp:t,wallTimestamp:frame.wallTimestamp,pose:frame.pose,frameSize:frame.frameSize});
            return gaze?.frameTimestamp===t?gaze:null;
        }catch(_){return null; /* a comparison arm never stops the participant pipeline */}
        finally{if(k==='eyePatch')features.delete(key);}
    }
    return {
        open(targeted,viewport){
            for(const model of Object.values(models))model.clearPostCalibrationCorrection?.();
            if(!targeted){
                for(const model of Object.values(models))model.reset();
                models={cornerWidth:new Tracker({screenWidth:viewport.width,screenHeight:viewport.height,experimentalGeometry:'corner_width'})};
                features=new WeakMap();size=null;reasons={};
            }else if(!models.eyePatch)reasons.eyePatch??='no_eye_patch_fit_to_revalidate';
            primary='baseline';fallbackReason=null;results=null;endStatus={};
            acceptedClicks={};missedClicks={};
        },
        capture(frame,copy){
            if(reasons.eyePatch||models.eyePatch?.isCalibrated()||!fitSize(frame))return;
            try{
                if(!size){
                    size={...frame.frameSize};
                    models.eyePatch=new Tracker({experimentalEyePatch:{region:'full',frameWidth:size.width,frameHeight:size.height,
                        readFeatures:key=>features.get(key)}});
                }
                if(frame.frameSize.width!==size.width||frame.frameSize.height!==size.height){reject('eyePatch','calibration_frame_size_changed');return;}
                const values=readPatch(frame);
                if(values)features.set(copy,values);
            }catch(_){reject('eyePatch','eye_patch_extraction_failed');}
        },
        click(frames,x,y,minFrames){
            for(const k of controls){
                if(k==='eyePatch'&&models[k]?.isCalibrated())continue; // targeted repair revalidates the old fit; it does not retain training features.
                if(!models[k]){missedClicks[k]=(missedClicks[k]??0)+1;continue;}
                try{
                    const counts=models[k].addAveragedCalibrationPoint(frames,x,y,{minFrames})?acceptedClicks:missedClicks;
                    counts[k]=(counts[k]??0)+1;
                }catch(_){missedClicks[k]=(missedClicks[k]??0)+1;}
            }
            for(const f of frames)features.delete(f);
        },
        fit(viewport,targeted,{scheduled=false}={}){
            for(const k of controls){
                const model=models[k];
                if(!model)continue;
                try{
                    model.updateScreenSize(viewport.width,viewport.height);
                    if(k==='eyePatch'&&targeted&&model.isCalibrated())continue;
                    if(!model.calibrate({scheduled}))reject(k,missedClicks[k]?'insufficient_calibration_features':'calibration_fit_failed');
                }catch(_){reject(k,'calibration_fit_failed');}
            }
            features=new WeakMap();
        },
        startValidation(){
            results=point=null;validation={};applied={};
            for(const model of Object.values(models))model.clearPostCalibrationCorrection();
        },
        openPoint(stage,pointIndex,targetX,targetY,clock){
            point={stage,pointIndex,targetX,targetY,streams:Object.fromEntries(controls.map(k=>[k,{
                samples:[],clock:createValidationSamplingWindow(clock),
            }]))};
        },
        poll(){
            if(!point||!results)return;
            for(const k of controls){
                const s=results[k],[x,y]=samplesFor(point.stage,s), target=point.streams[k];
                if(s?.valid!==true||![x,y].every(Number.isFinite)||!target.clock.accept(s))continue;
                target.samples.push({gazeX:x,gazeY:y,rawX:s.rawX,rawY:s.rawY,displayX:s.displayX,displayY:s.displayY,
                    frameTimestamp:s.frameTimestamp,
                    targetX:point.targetX,targetY:point.targetY});
            }
        },
        closePoint(){
            if(!point)return;
            for(const k of controls){
                const bucket=validation[k]??={correction:[],benchmark:[]};
                bucket[point.stage].push({stage:point.stage,pointIndex:point.pointIndex,targetX:point.targetX,targetY:point.targetY,
                    samples:point.streams[k].samples,sampling:point.streams[k].clock.summary()});
            }
            point=null;
        },
        correct(viewport){
            for(const k of controls){
                try{
                    if(!models[k]?.isCalibrated()||!validation[k])continue;
                    const fit=fitValidationCorrection(validation[k].correction,viewport);
                    applied[k]=fit.postCalibrationCorrection.applied&&models[k].setPostCalibrationCorrection(fit.correction);
                }catch(_){models[k]?.clearPostCalibrationCorrection();applied[k]=false;}
            }
        },
        finishValidation(baseline,viewport,minFrames){
            const summaries={baseline:formatValidation(baseline,null)}, details={};
            for(const k of controls){
                if(!models[k]?.isCalibrated()||!validation[k]){
                    summaries[k]=formatValidation(null,reasons[k]??'shared_calibration_frames_unavailable');
                    continue;
                }
                try{
                    const benchmarkPoints=validation[k].benchmark;
                    const b=assessCorrectionBenchmark(benchmarkPoints,viewport,applied[k]===true);
                    const useCorrected=applied[k]===true&&b.independentDecision.accepted;
                    if(!useCorrected)models[k].clearPostCalibrationCorrection();
                    const points=useCorrected?b.correctedCandidatePoints:b.baselinePoints;
                    const metrics=useCorrected?b.correctedCandidateMetrics:b.rawMetrics;
                    const coverage=validationTargetCoverage(points,minFrames.length,minFrames);
                    const passed=coverage.complete&&validationMeetsTargetLimits(points,viewport);
                    const postCalibrationCorrection={applied:useCorrected,independentBenchmark:b.independentDecision};
                    const detail={benchmarkPoints,points,metrics,coverage,passed,postCalibrationCorrection,
                        rawMetrics:b.rawMetrics,correctedCandidateMetrics:b.correctedCandidateMetrics,displayMetrics:b.displayMetrics,
                        baselineVsNew:{independent:true,targetsUsedForFit:0,targetCount:benchmarkPoints.length,
                            baselineRaw:b.rawMetrics,candidateCorrected:b.correctedCandidateMetrics,selected:metrics,selectedSignal:useCorrected?'corrected':'raw'},
                        samplingVersion:'unique_capture.v1',coordinateSpace:'content_viewport',targetBlindPrediction:true,
                        sampling:[...validation[k].correction,...benchmarkPoints].map(({stage,pointIndex,sampling})=>({stage,pointIndex,...sampling}))};
                    details[k]=detail;
                    summaries[k]=formatValidation(detail,passed?null:coverage.complete?'validation_accuracy_or_precision_failed':'validation_coverage_incomplete');
                }catch(_){models[k]?.clearPostCalibrationCorrection();summaries[k]=formatValidation(null,'validation_failed');}
            }
            for(const k of controls){
                summaries[k].acceptedCalibrationClicks=acceptedClicks[k]??0;
                summaries[k].missedCalibrationClicks=missedClicks[k]??0;
            }
            primary=summaries.eyePatch.passed?'eyePatch':'baseline';
            fallbackReason=primary==='baseline'?summaries.eyePatch.reason:null;
            endStatus=summaries;results=point=null;validation={};
            return {primary,fallbackReason,models:summaries,primaryValidation:details[primary]??baseline};
        },
        frame(frame,baseline,viewport,blocked=false){
            const t=frame?.timestamp;
            const out={t,blocked,primary,baseline:!blocked&&baseline?.frameTimestamp===t?baseline:null,eyePatch:null,cornerWidth:null};
            if(!blocked)for(const k of controls)out[k]=predictSide(k,frame,viewport);
            results=out;
            return out;
        },
        pick(frameResults,validating){
            if(validating||primary==='baseline')return frameResults.baseline;
            const eye=frameResults.eyePatch;
            return eye?.featureMethod===EYE_PATCH_METHOD?{...eye,featureMethod:PARTICIPANT_EYE_PATCH_METHOD}:null;
        },
        status(){return {primary,fallbackReason,models:endStatus};},
        predictPrimary(frame,viewport,tracker){
            return primary==='eyePatch'?predictSide('eyePatch',frame,viewport):predictBaseline(tracker,frame,viewport);
        },
        hasValidatedPrimary(){return endStatus[primary]?.passed===true;},
        resetSmoothing(){
            for(const model of Object.values(models))model.resetSmoothingState();
            results=null;
        },
        dispose(){
            for(const model of Object.values(models))model.reset();
            models={};results=point=null;validation={};features=new WeakMap();
            endStatus={};reasons={};acceptedClicks={};missedClicks={};size=null;
        },
    };
}
function formatValidation(detail,reason){
    return {passed:detail?.passed===true,coverageComplete:detail?.coverage?.complete===true,reason,
        accuracyPx:scalar(detail?.metrics?.accuracyPx),precisionPx:scalar(detail?.metrics?.precisionPx),
        correctionApplied:detail?.postCalibrationCorrection?.applied===true};
}

// Keep the fallback and legacy loops on the same captured frame path.
function predictBaseline(tracker,frame,viewport){
    if(tracker?.isCalibrated?.()&&Array.isArray(frame?.landmarks)){
        tracker.updateScreenSize?.(viewport.width,viewport.height);
        return tracker.predict(frame.landmarks,{timestamp:frame.timestamp,wallTimestamp:frame.wallTimestamp,
            pose:frame.pose,frameSize:frame.frameSize});
    }
    return null;
}

export function predictParticipantFrame(runtime,frame,viewport,{blocked=false,validating=false}={}){
    const baseline=blocked?null:predictBaseline(runtime.gazeTracker,frame,viewport);
    if(validating&&!blocked)runtime.observePreviousCalibrationFrame?.(frame,viewport);
    if(!runtime.gazeModels)return {prediction:baseline,comparison:null};
    const models=runtime.gazeModels;
    const comparison=models.frame(frame,baseline,viewport,blocked);
    return {prediction:models.pick(comparison,validating),comparison};
}
