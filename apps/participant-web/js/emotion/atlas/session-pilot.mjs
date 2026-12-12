import { atlasPilotMode } from '../../../../shared/atlas-pilot-config.mjs';
import { createAtlas, ALGORITHM_VERSION } from './engine.mjs';
import { assessZones } from './regions.mjs';
import { frameQuality } from './wecog-frame.mjs';
import { createDirectionalTracker } from './directional.mjs';
import { PILOT_CHANNELS, PILOT_POLICY, PILOT_SCHEMA, channelThreshold, captureContext, pipelineSummary, shouldRecordSample } from './pilot-contract.mjs';
import { AtlasPilotStore } from './pilot-store.mjs';
import { MODEL_ASSETS } from '../../session-runtime/protocol-profile.mjs?v=20261110-integration1';

export class AtlasPilotRun {
  constructor({catalog,store,sessionId,mode,inputMirrored,protocolHash,startMs,timeOrigin=performance.timeOrigin}) {
    this.store=store;this.mode=mode;this.startMs=startMs;this.lastSlot=-1;this.stopped=false;
    this.queue=[];this.pending=null;this.error=null;this.samples=0;this.totalMs=0;this.maxMs=0;
    this.recordedSamples=0;this.omittedSamples=0;this.maxQueuedRecords=0;
    this.taskStart=null;this.lastTimestamp=startMs;
    this.identity={schema:PILOT_SCHEMA,sessionId,segmentId:crypto.randomUUID()};
    this.catalog={...catalog,channels:PILOT_CHANNELS.map(name=>catalog.channels.find(c=>c.name===name))};
    this.catalog.zones=catalog.zones.filter(z=>this.catalog.channels.some(c=>c.zone===z.id));
    this.engine=createAtlas(this.catalog,{participantId:sessionId,blockId:this.identity.segmentId,
      inputMirrored,extractorId:`mediapipe.face_landmarker:sha256:${MODEL_ASSETS.face.sha256}/sdk-full-precision`,
      expectedFps:PILOT_POLICY.targetHz,neutralDurationMs:PILOT_POLICY.neutralMs,
      minNeutralSamples:PILOT_POLICY.minNeutralSamples,maxNeutralGapMs:PILOT_POLICY.maxNeutralGapMs});
    this.direction=createDirectionalTracker(PILOT_POLICY.exitRatio,false);
    this.coverage=Object.fromEntries(PILOT_CHANNELS.map(c=>[c,{valid:0,last:null,maxGapMs:0}]));
    this.header={...this.identity,type:'header',mode,timeOrigin,startMs,protocolHash,
      modelHash:MODEL_ASSETS.face.sha256,catalogVersion:catalog.version,algorithmVersion:ALGORITHM_VERSION,
      policyVersion:PILOT_POLICY.version,inputMirrored,neutralMs:PILOT_POLICY.neutralMs,targetHz:PILOT_POLICY.targetHz};
  }
  async initialize(){await this.store.append([this.header]);}
  enqueue(record) {
    if(this.error)return;
    this.queue.push(record);
    this.maxQueuedRecords=Math.max(this.maxQueuedRecords,this.queue.length);
    if(this.queue.length>=PILOT_POLICY.chunkSamples){
      if(this.pending){this.error='storage_backpressure';this.queue=[];return;}
      this.flush();
    }
  }
  flush() {
    if(this.pending||!this.queue.length)return this.pending;
    const records=this.queue.splice(0);
    this.pending=this.store.append(records).catch(e=>{this.error=e.message;this.queue=[];})
      .finally(()=>{this.pending=null;});
    return this.pending;
  }
  async drain(){await this.pending;await this.flush();}
  observe(frame,segmentationComplete,context={},now=performance.now(),visible=!document.hidden) {
    if(this.stopped||this.error)return;
    const t=frame?.timestamp;
    if(!Number.isFinite(t)||t<this.startMs)return;
    const slot=Math.floor((t-this.startMs)/(1000/PILOT_POLICY.targetHz));
    if(slot<=this.lastSlot)return;
    this.lastSlot=slot;this.lastTimestamp=t;
    const start=performance.now();
    const phase=this.taskStart!==null&&t>=this.taskStart?'task':'neutral';
    // Drop a late neutral capture after freezing the baseline; never relabel it as task data.
    if(this.taskStart!==null&&phase==='neutral')return;
    const quality=frameQuality(frame,segmentationComplete,visible,now);
    const zones=assessZones(this.catalog,frame?.landmarks,{inputMirrored:this.header.inputMirrored,
      width:frame?.frameSize?.width,height:frame?.frameSize?.height,paddingFraction:0.08});
    const result=this.engine.observe({timestampMs:t,phase,blendshapes:frame?.blendShapes?.sdkRaw,
      qualityOk:!quality.length,zoneQuality:zones.zoneQuality});
    const bases=this.engine.calibration().channels;
    const channels=result.observations.map(o=>{
      const mad=bases?.[o.channel]?.mad??null,threshold=channelThreshold(o.channel,mad);
      const flags=this.direction(o.channel,t,o.delta,threshold);
      if(phase==='task'&&o.status==='ok'){
        const c=this.coverage[o.channel];c.valid++;
        c.maxGapMs=Math.max(c.maxGapMs,t-(c.last??this.taskStart));c.last=t;
      }
      return {channel:o.channel,absolute:o.absolute,baseline:o.baseline,mad,delta:o.delta,threshold,
        increase:flags.increase[100],decrease:flags.decrease[100],reasons:o.reasons};
    });
    if(this.mode==='record'&&shouldRecordSample(phase,context)) {
      this.recordedSamples++;
      this.enqueue({...this.identity,type:'sample',timestampMs:t,phase,context:captureContext(context),quality,channels});
    } else this.omittedSamples++;
    this.samples++;
    const elapsed=performance.now()-start;this.totalMs+=elapsed;this.maxMs=Math.max(this.maxMs,elapsed);
  }
  ready(now){return this.engine.readiness(now).readyAll;}
  async beginTask(now) {
    if(!this.ready(now)||this.error)return false;
    // Freeze at the explicit boundary. No fabricated sample is added to the export.
    const ready=this.engine.readiness(now);
    this.taskStart=now;
    this.enqueue({...this.identity,type:'baseline',timestampMs:now,channels:PILOT_CHANNELS.map(channel=>{
      const s=ready.channels[channel];return {channel,n:s.n,startMs:s.startMs,endMs:s.endMs,
        largestGapMs:s.largestGapMs,median:s.median,mad:s.mad,reasons:s.reasons};
    })});
    // The engine freezes on the first task capture. Keep the same boundary statistics:
    this.engine.freezeCalibration(now);
    await this.drain();return !this.error;
  }
  stop(reason,now=performance.now()) {
    this.stopPromise ??= this.finishStop(reason,now);
    return this.stopPromise;
  }
  async finishStop(reason,now) {
    this.stopped=true;
    const end=Math.max(now,this.lastTimestamp),duration=this.taskStart===null?0:end-this.taskStart;
    const expected=Math.ceil(duration*PILOT_POLICY.targetHz/1000);
    let metrics=null;
    try { metrics=this.pipelineMetrics?.(); } catch { /* Optional telemetry cannot prevent teardown. */ }
    // Include the final sample batch; diagnostic/end writes themselves are explicitly excluded.
    await this.drain();
    this.enqueue({...this.identity,type:'recording',scope:'neutral_and_cognitive_stimulus.v1',
      timingScope:'before_recording_and_end',recordedSamples:this.recordedSamples,omittedSamples:this.omittedSamples,
      maxQueuedRecords:this.maxQueuedRecords,storage:this.store.timingSnapshot?.()??{
        attempts:0,completed:0,failed:0,bytesCommitted:0,serializationTotalMs:0,serializationMaxMs:0,
        transactionTotalMs:0,transactionMaxMs:0}});
    this.enqueue({...this.identity,type:'end',timestampMs:end,reason:this.error||reason,samples:this.samples,
      meanComputeMs:this.samples?this.totalMs/this.samples:0,maxComputeMs:this.maxMs,pipeline:pipelineSummary(metrics),
      channelCoverage:PILOT_CHANNELS.map(channel=>{
        const c=this.coverage[channel];return {channel,valid:c.valid,expected,
          coverage:expected?Math.min(1,c.valid/expected):null,
          maxGapMs:duration?Math.max(c.maxGapMs,end-(c.last??this.taskStart)):0};
      })});
    await this.drain();
  }
}

let active=null,preparation=null,activeLang='ru';
const preparedPipelines=new WeakSet();
const ru = lang=>lang!=='en';
function exportPanel(store,sessionId,lang) {
  document.getElementById('atlasPilotExport')?.remove();
  const panel=document.createElement('section');panel.id='atlasPilotExport';
  const title=document.createElement('p');title.textContent=ru(lang)?'Пилот атласа: данные хранятся только в этом браузере.':'Atlas pilot: data stays in this browser.';
  const status=document.createElement('p');status.setAttribute('role','status');
  const button=document.createElement('button');button.type='button';button.textContent=ru(lang)?'Скачать атлас JSONL':'Download atlas JSONL';
  button.onclick=async()=>{
    button.disabled=true;
    try{
      await active?.drain();const data=await store.export(sessionId);
      if(!data.records){status.textContent=ru(lang)?'Сохранённых записей нет.':'No saved records.';return;}
      const url=URL.createObjectURL(data.blob),a=document.createElement('a');
      a.href=url;a.download=`wecog-atlas-${sessionId.replace(/[^a-zA-Z0-9_-]/g,'_')}.jsonl`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
      status.textContent=(ru(lang)?'Скачан локальный файл. Незавершённых сегментов: ':'Local file downloaded. Incomplete segments: ')+data.incompleteSegments;
    }catch{status.textContent=ru(lang)?'Не удалось прочитать локальную запись. Повторите скачивание.':'Local read failed. Retry download.';}
    finally{button.disabled=false;}
  };
  const remove=document.createElement('button');remove.type='button';remove.textContent=ru(lang)?'Удалить локальную копию атласа':'Delete local atlas copy';
  remove.onclick=async()=>{
    if(active&&!active.stopped)return;
    if(!confirm(ru(lang)?'Удалить локальные данные атласа этой сессии? Сначала скачайте файл.':'Delete local atlas data for this session? Download first.'))return;
    try{await store.remove(sessionId);status.textContent=ru(lang)?'Локальная копия удалена.':'Local copy deleted.';}catch{status.textContent=ru(lang)?'Не удалось удалить запись.':'Deletion failed.';}
  };
  panel.append(title,button,remove,status);document.getElementById('step7')?.append(panel);
  return {panel,status,button};
}
export async function prepareAtlasPilot(pipeline,state,ownsStart) {
  if(atlasPilotMode(state.runtime.invitationProtocolDefinition)==='off')return;
  if(preparedPipelines.has(pipeline))return;
  preparedPipelines.add(pipeline);
  if(active&&!active.stopped)return;
  active=null;
  const lang=state.currentLang,sessionId=state.sessionData.ids?.session;
  activeLang=lang;
  if(!sessionId)return;
  let store,ui;
  try{
    store=await AtlasPilotStore.open();ui=exportPanel(store,sessionId,lang);
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),3000);
    let catalog;
    try{const response=await fetch(new URL('./catalog.json',import.meta.url),{signal:controller.signal});
      if(!response.ok)throw new Error('catalog');catalog=await response.json();}finally{clearTimeout(timeout);}
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(state.runtime.invitationProtocolDefinition)));
    const protocolHash=Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
    if(!ownsStart())return;
    await new Promise(resolve=>{
      const dialog=document.createElement('dialog');dialog.style.cssText='max-width:620px;padding:24px;color:#172222;background:white';
      dialog.setAttribute('aria-label',ru(lang)?'Подготовка атласа':'Atlas preparation');
      const version=document.createElement('p');version.id='atlasPilotVersion';
      version.textContent=(ru(lang)?'Версия атласа: ':'Atlas version: ')+PILOT_POLICY.version;
      version.style.fontWeight='700';
      const text=document.createElement('p');text.textContent=ru(lang)?
        'Пилот атласа. Закройте только свой левый глаз. Сравните Left / Right и укажите, какой коэффициент увеличивается. Затем откройте глаза и начните 15 секунд спокойного нейтрального лица. Данные не отправляются на сервер.':
        'Atlas pilot. Close only your left eye. Compare Left / Right and select the increasing coefficient. Then open your eyes and start 15 seconds of relaxed neutral expression. Data is not sent to the server.';
      const values=document.createElement('p'),status=document.createElement('p');status.setAttribute('role','status');
      // Reserve both readings before opening the centered dialog. The first
      // camera update must not move the start button during a pointer click.
      values.style.cssText='display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;font-variant-numeric:tabular-nums';
      const left=document.createElement('span'),right=document.createElement('span');
      function showReadings(raw){
        left.textContent='Left: '+(Number.isFinite(raw?.eyeBlinkLeft)?raw.eyeBlinkLeft.toFixed(4):'—');
        right.textContent='Right: '+(Number.isFinite(raw?.eyeBlinkRight)?raw.eyeBlinkRight.toFixed(4):'—');
      }
      values.append(left,right);
      showReadings(null);
      const select=document.createElement('select');
      select.setAttribute('aria-label',ru(lang)?'Коэффициент при закрытии своего левого глаза':'Coefficient when closing your left eye');
      for(const [value,label] of [['',ru(lang)?'Выберите сторону':'Select side'],['false','Left'],['true','Right']]){
        const o=document.createElement('option');o.value=value;o.textContent=label;select.append(o);
      }
      const start=document.createElement('button');start.type='button';start.textContent=ru(lang)?'Начать нейтральную запись':'Start neutral recording';
      start.disabled=true;select.onchange=()=>{start.disabled=!select.value;};
      const skip=document.createElement('button');skip.type='button';skip.textContent=ru(lang)?'Продолжить без атласа':'Continue without atlas';
      let latest=null,busy=false,closed=false;
      const finish=()=>{if(closed)return;closed=true;clearInterval(timer);preparation=null;dialog.close();dialog.remove();resolve();};
      preparation=()=>{pipeline.onAtlasFrame=null;void active?.stop('preparation_cancelled');finish();};
      const skipPilot=()=>{pipeline.onAtlasFrame=null;void active?.stop('atlas_skipped');ui.status.textContent=ru(lang)?'Атлас пропущен.':'Atlas skipped.';finish();};
      skip.onclick=skipPilot;dialog.oncancel=e=>{e.preventDefault();skipPilot();};
      pipeline.onAtlasFrame=(frame,seg,context)=>{
        latest=frame;
        try{active?.observe(frame,seg,context);}catch{if(active)active.error='processing_failed';}
      };
      start.onclick=async()=>{
        if(!select.value||busy)return;
        busy=true;start.disabled=true;select.disabled=true;
        try{
          active=new AtlasPilotRun({catalog,store,sessionId,protocolHash,mode:atlasPilotMode(state.runtime.invitationProtocolDefinition),
            inputMirrored:select.value==='true',startMs:performance.now()});
          active.pipelineMetrics=()=>{pipeline._publishDiagnostics?.(true);return state.sessionData.tech?.framePipeline;};
          await active.initialize();
          if(closed||!ownsStart()){await active.stop('preparation_cancelled');return;}
          busy=false;
        }catch{status.textContent=ru(lang)?'Запись недоступна. Продолжите без атласа.':'Recording unavailable. Continue without atlas.';}
      };
      const timer=setInterval(async()=>{
        if(!ownsStart()){preparation?.();return;}
        showReadings(latest?.blendShapes?.sdkRaw);
        if(!active||busy)return;
        if(active.error){status.textContent=ru(lang)?'Ошибка записи атласа. Продолжите без атласа.':'Atlas recording error. Continue without atlas.';return;}
        const elapsed=performance.now()-active.startMs;
        status.textContent=(ru(lang)?'Нейтральное лицо: ':'Neutral face: ')+Math.min(15,Math.floor(elapsed/1000))+'/15 s';
        if(active.ready(performance.now())){
          busy=true;
          if(await active.beginTask(performance.now())){if(closed)return;ui.status.textContent=ru(lang)?'Атлас записывается локально.':'Atlas running locally.';finish();}
          else{busy=false;status.textContent=ru(lang)?'Не удалось сохранить базу. Продолжите без атласа.':'Baseline save failed. Continue without atlas.';}
        }else if(elapsed>30000){status.textContent=ru(lang)?'Недостаточно качественной нейтрали. Продолжите без атласа и проверьте условия.':'Insufficient usable neutral data. Continue without atlas and check conditions.';}
      },200);
      dialog.append(version,text,values,select,start,status,skip);document.body.append(dialog);dialog.showModal();
    });
  }catch{
    pipeline.onAtlasFrame=null;
    void active?.stop('preparation_failed');
    if(ui)ui.status.textContent=ru(lang)?'Пилот атласа недоступен. Основной протокол продолжен.':'Atlas pilot unavailable. Main protocol continues.';
    else {
      const notice=document.createElement('p');notice.textContent=ru(lang)?'Пилот атласа недоступен: локальное хранилище не открылось.':'Atlas pilot unavailable: local storage could not open.';
      document.getElementById('step7')?.append(notice);
    }
  }
}
export async function restoreAtlasExport(state) {
  if(atlasPilotMode(state.runtime.invitationProtocolDefinition)==='off'||!state.sessionData.ids?.session
      ||document.getElementById('atlasPilotExport'))return;
  try{
    const store=await AtlasPilotStore.open();
    if(!document.getElementById('atlasPilotExport'))exportPanel(store,state.sessionData.ids.session,state.currentLang);
    else store.db.close();
  }catch{ /* Existing unavailable notice remains; no effect on primary final delivery. */ }
}
export function stopAtlasPilot(reason) {
  preparation?.();
  const run=active;
  const stopped=run?.stop(reason);
  return Promise.resolve(stopped).finally(()=>{
    const status=document.querySelector('#atlasPilotExport [role="status"]');
    if(status)status.textContent=run?.error?(ru(activeLang)?`Атлас: ${run.error}. Экспорт содержит только сохранённые пакеты.`:
      `Atlas: ${run.error}. Export contains only committed records.`):(ru(activeLang)?
      'Атлас остановлен. Скачайте локальный JSONL: он не включён в результаты на сервере.':
      'Atlas: stopped. Download the local JSONL file; it is not included in the server results.');
  });
}
