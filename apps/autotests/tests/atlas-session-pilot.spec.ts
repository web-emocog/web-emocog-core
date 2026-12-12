import {test,expect} from '@playwright/test';

test('pilot UI uses one pipeline; IDB export survives reload and enforces limits',async({page})=>{
  await page.route('http://127.0.0.1:4186/',route=>route.fulfill({contentType:'text/html',body:'<main id="step7"></main>'}));
  await page.goto('/');
  await page.evaluate(async()=>{
    const root='/apps/participant-web/js/emotion/atlas/';
    const {prepareAtlasPilot} = await import(root+'session-pilot.mjs');
    const catalog=await(await fetch(root+'catalog.json')).json();
    const pipeline:any={};
    const state={currentLang:'ru',runtime:{invitationProtocolDefinition:{settings:{atlasPilot:{version:'atlas_pilot.v1',mode:'record'}}}},sessionData:{ids:{session:'browser-pilot'}}};
    (window as any).pilot={pipeline,state,done:false};
    (window as any).pilot.preparing=prepareAtlasPilot(pipeline,state,()=>true).then(()=>{(window as any).pilot.done=true;});
    (window as any).pilot.frame=(t:number,value=.1)=>({timestamp:t,frameSize:{width:640,height:480},
      face:{detected:true,status:'optimal'},illumination:{status:'optimal'},pose:{status:'stable',isTilted:false,yaw:0,pitch:0,roll:0},
      landmarks:Array.from({length:478},(_,i)=>({x:.2+.6*((i*31)%478)/478,y:.2+.6*((i*7)%478)/478})),
      blendShapes:{sdkRaw:Object.fromEntries(catalog.channels.map((c:any)=>[c.name,value]))}});
    (window as any).pilot.timer=setInterval(()=>pipeline.onAtlasFrame?.((window as any).pilot.frame(performance.now()),true,
      {phase:'instruction',blockId:'block',trialId:null,presentationId:null,stimulusId:null,attempt:null}),50);
  });
  await expect(page.locator('dialog')).toBeVisible();
  await expect(page.locator('#atlasPilotVersion')).toHaveText('Версия атласа: atlas-pilot-subset.v2');
  await page.setViewportSize({width:390,height:844});
  const bounds=await page.locator('dialog').boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(390);
  const side=page.getByRole('combobox',{name:'Коэффициент при закрытии своего левого глаза',exact:true});
  await side.focus();await side.press('ArrowDown');await side.press('Tab');
  await expect(page.getByRole('button',{name:'Начать нейтральную запись',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Начать нейтральную запись',exact:true}).click();
  await expect(page.locator('dialog')).toHaveCount(0,{timeout:21000});
  await page.evaluate(async()=>{
    const {stopAtlasPilot}=await import('/apps/participant-web/js/emotion/atlas/session-pilot.mjs');
    await stopAtlasPilot('test_complete');clearInterval((window as any).pilot.timer);
  });
  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:'Скачать атлас JSONL',exact:true}).click();
  expect((await download).suggestedFilename()).toBe('wecog-atlas-browser-pilot.jsonl');
  await page.reload();
  const result=await page.evaluate(async()=>{
    const root='/apps/participant-web/js/emotion/atlas/';
    const {AtlasPilotStore}=await import(root+'pilot-store.mjs');
    const {validatePilotRecord}=await import(root+'pilot-contract.mjs');
    const store=await AtlasPilotStore.open();
    const exported=await store.export('browser-pilot');
    const rows=(await exported.blob.text()).trim().split('\n').map(JSON.parse);
    const diagnostic=rows.find((r:any)=>r.type==='recording');
    const storage=diagnostic.storage;
    const timingOk=storage.completed>0&&storage.failed===0&&storage.attempts===storage.completed
      &&storage.bytesCommitted>0&&storage.serializationTotalMs>=storage.serializationMaxMs
      &&storage.transactionTotalMs>=storage.transactionMaxMs&&storage.transactionTotalMs>0;
    const neutralOnly=rows.filter((r:any)=>r.type==='sample').every((r:any)=>r.phase==='neutral');
    const bad={...rows[0],imageData:[]};let rejected=false;
    try{await store.append([bad]);}catch{rejected=true;}
    // Simulate storage limit without filling disk. Transaction must commit no records.
    await store.transaction(['usage'],'readwrite',(tx:any)=>tx.objectStore('usage').put(128*1024*1024,'total'));
    let limited=false;
    try{await store.append([rows[0]]);}catch(e:any){limited=e.message==='storage_limit';}
    const after=await store.export('browser-pilot');
    await store.remove('browser-pilot');
    await store.transaction(['usage'],'readwrite',(tx:any)=>tx.objectStore('usage').put(0,'total'));
    return {valid:rows.every(validatePilotRecord),ended:rows.at(-1).type,baseline:rows.some((r:any)=>r.type==='baseline'),
      rejected,limited,sameSize:exported.records===after.records,removed:(await store.export('browser-pilot')).records,
      incomplete:exported.incompleteSegments,timingOk,neutralOnly};
  });
  expect(result).toEqual({valid:true,ended:'end',baseline:true,rejected:true,limited:true,sameSize:true,removed:0,incomplete:0,timingOk:true,neutralOnly:true});
});
