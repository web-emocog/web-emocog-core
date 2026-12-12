/** Local pilot only. Never a member of SessionFeature or POST /ingest. */
export type AtlasPilotChannel = 'mouthSmileLeft' | 'mouthSmileRight' | 'mouthPressLeft' | 'mouthPressRight'
  | 'browInnerUp' | 'browOuterUpLeft' | 'browOuterUpRight';
export interface AtlasPilotSetting { version:'atlas_pilot.v1'; mode:'compute'|'record' }
interface Identity { schema:'atlas_local.v1'; sessionId:string; segmentId:string }
export interface AtlasPilotHeader extends Identity {
  type:'header'; mode:'compute'|'record'; timeOrigin:number; startMs:number; protocolHash:string;
  modelHash:string; catalogVersion:string; algorithmVersion:string; policyVersion:'atlas-pilot-subset.v1'|'atlas-pilot-subset.v2';
  inputMirrored:boolean; neutralMs:15000; targetHz:20;
}
export interface AtlasPilotSample extends Identity {
  type:'sample'; timestampMs:number; phase:'neutral'|'task'; quality:string[];
  context:{phase:string|null;blockId:string|null;trialId:string|null;presentationId:string|null;stimulusId:string|null;attempt:number|null};
  channels:Array<{channel:AtlasPilotChannel;absolute:number|null;baseline:number|null;mad:number|null;
    delta:number|null;threshold:number|null;increase:boolean|null;decrease:boolean|null;reasons:string[]}>;
}
export interface AtlasPilotBaseline extends Identity {
  type:'baseline';timestampMs:number;
  channels:Array<{channel:AtlasPilotChannel;n:number;startMs:number|null;endMs:number|null;
    largestGapMs:number|null;median:number|null;mad:number|null;reasons:string[]}>;
}
export interface AtlasPilotEnd extends Identity {
  type:'end';timestampMs:number;reason:string;samples:number;meanComputeMs:number;maxComputeMs:number;
  pipeline:{scope:'whole_pipeline_since_start';frames:number|null;analysisFpsMin:number|null;
    analysisFpsMedian:number|null;sourceFpsMin:number|null;meanMs:number|null;p95Ms:number|null;p99Ms:number|null};
  channelCoverage:Array<{channel:AtlasPilotChannel;valid:number;expected:number;coverage:number|null;maxGapMs:number}>;
}
/** A segment without end is incomplete; absence is never evidence of zero movement. */
export interface AtlasPilotRecording extends Identity {
  type:'recording';scope:'neutral_and_cognitive_stimulus.v1';timingScope:'before_recording_and_end';
  recordedSamples:number;omittedSamples:number;maxQueuedRecords:number;
  storage:{attempts:number;completed:number;failed:number;bytesCommitted:number;
    serializationTotalMs:number;serializationMaxMs:number;transactionTotalMs:number;transactionMaxMs:number};
}
export type AtlasLocalRecord = AtlasPilotHeader | AtlasPilotSample | AtlasPilotBaseline | AtlasPilotEnd | AtlasPilotRecording;
