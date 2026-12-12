export const PILOT_SCHEMA = 'atlas_local.v1';
export const PILOT_CHANNELS = Object.freeze(['mouthSmileLeft','mouthSmileRight','mouthPressLeft','mouthPressRight',
  'browInnerUp','browOuterUpLeft','browOuterUpRight']);
export const PILOT_POLICY = Object.freeze({version:'atlas-pilot-subset.v2', targetHz:20, neutralMs:15000,
  minNeutralSamples:25, maxNeutralGapMs:300, holdMs:100, exitRatio:0.7,
  maxSessionBytes:32*1024*1024, maxTotalBytes:128*1024*1024, chunkSamples:40});
export function channelThreshold(channel, mad) {
  if (!Number.isFinite(mad)) return null;
  const [k,floor] = channel==='mouthPressLeft'?[2,0.01]:channel==='mouthPressRight'?[2,0.005]:
    channel==='browInnerUp'?[3,0.01]:[3,0.0001];
  return Math.max(floor,k*mad);
}
const text = v => typeof v==='string' && v.length>0 && v.length<=160;
const num = v => typeof v==='number' && Number.isFinite(v);
const nullable = check => v => v===null || check(v);
const nonnegative = v => num(v)&&v>=0;
const integer = v => Number.isSafeInteger(v)&&v>=0;
const bool = v => typeof v==='boolean';
const list = check => v => Array.isArray(v)&&v.length<=32&&v.every(check);
function exact(value, shape) {
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
    && Object.keys(value).length===Object.keys(shape).length
    && Object.entries(shape).every(([key,check])=>Object.hasOwn(value,key)&&check(value[key]));
}
const contextShape = {phase:nullable(text),blockId:nullable(text),trialId:nullable(text),
  presentationId:nullable(text),stimulusId:nullable(text),attempt:nullable(integer)};
const channelShape = {channel:v=>PILOT_CHANNELS.includes(v),absolute:nullable(v=>num(v)&&v>=0&&v<=1),
  baseline:nullable(v=>num(v)&&v>=0&&v<=1),mad:nullable(nonnegative),delta:nullable(num),
  threshold:nullable(nonnegative),increase:nullable(bool),decrease:nullable(bool),reasons:list(text)};
const baseShape = {channel:v=>PILOT_CHANNELS.includes(v),n:integer,startMs:nullable(num),endMs:nullable(num),
  largestGapMs:nullable(nonnegative),median:nullable(num),mad:nullable(nonnegative),reasons:list(text)};
const coverageShape = {channel:v=>PILOT_CHANNELS.includes(v),valid:integer,expected:integer,
  coverage:nullable(v=>num(v)&&v>=0&&v<=1),maxGapMs:nonnegative};
const pipelineShape = {scope:v=>v==='whole_pipeline_since_start',frames:nullable(integer),
  analysisFpsMin:nullable(nonnegative),analysisFpsMedian:nullable(nonnegative),sourceFpsMin:nullable(nonnegative),
  meanMs:nullable(nonnegative),p95Ms:nullable(nonnegative),p99Ms:nullable(nonnegative)};
const uniqueChannels = (v,shape) => Array.isArray(v)&&v.length===PILOT_CHANNELS.length
  && new Set(v.map(o=>o.channel)).size===v.length&&v.every(o=>exact(o,shape));
export function validatePilotRecord(record) {
  const common={schema:v=>v===PILOT_SCHEMA,sessionId:text,segmentId:text};
  const shapes={
    header:{type:v=>v==='header',mode:v=>['compute','record'].includes(v),timeOrigin:nonnegative,
      startMs:nonnegative,protocolHash:v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),
      modelHash:v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),catalogVersion:text,algorithmVersion:text,
      policyVersion:v=>['atlas-pilot-subset.v1',PILOT_POLICY.version].includes(v),inputMirrored:bool,neutralMs:v=>v===15000,targetHz:v=>v===20},
    recording:{type:v=>v==='recording',scope:v=>v==='neutral_and_cognitive_stimulus.v1',
      timingScope:v=>v==='before_recording_and_end',recordedSamples:integer,omittedSamples:integer,maxQueuedRecords:integer,
      storage:v=>exact(v,{attempts:integer,completed:integer,failed:integer,bytesCommitted:integer,
        serializationTotalMs:nonnegative,serializationMaxMs:nonnegative,transactionTotalMs:nonnegative,transactionMaxMs:nonnegative})},
    sample:{type:v=>v==='sample',timestampMs:nonnegative,phase:v=>['neutral','task'].includes(v),
      context:v=>exact(v,contextShape),quality:list(text),channels:v=>uniqueChannels(v,channelShape)},
    baseline:{type:v=>v==='baseline',timestampMs:nonnegative,channels:v=>uniqueChannels(v,baseShape)},
    end:{type:v=>v==='end',timestampMs:nonnegative,reason:text,samples:integer,
      meanComputeMs:nonnegative,maxComputeMs:nonnegative,pipeline:v=>exact(v,pipelineShape),channelCoverage:v=>uniqueChannels(v,coverageShape)}
  };
  if (!shapes[record?.type]||!exact(record,{...common,...shapes[record.type]})) return false;
  if(record.type==='sample') return record.channels.every(o=>
    o.reasons.length===0 || (o.delta===null&&o.increase===null&&o.decrease===null));
  return true;
}
export function shouldRecordSample(phase,context) {
  return phase==='neutral' || (phase==='task'&&context?.phase==='cognitive_stimulus'
    && text(context.blockId)&&text(context.trialId)&&text(context.presentationId));
}
export function pipelineSummary(source) {
  const windows=source?.scheduling?.fiveSecondWindows;
  const latency=source?.latency?.primary;
  const values={scope:'whole_pipeline_since_start',frames:source?.frames,
    analysisFpsMin:windows?.analysisFpsMin,analysisFpsMedian:windows?.analysisFpsMedian,sourceFpsMin:windows?.sourceFpsMin,
    meanMs:latency?.meanMs,p95Ms:latency?.p95Ms,p99Ms:latency?.p99Ms};
  return Object.fromEntries(Object.entries(pipelineShape).map(([k,check])=>[k,check(values[k])?values[k]:null]));
}
export function captureContext(context={}) {
  return Object.fromEntries(Object.entries(contextShape).map(([key,check])=>[key,check(context[key])?context[key]:null]));
}
