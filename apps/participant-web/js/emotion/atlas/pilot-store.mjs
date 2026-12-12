import { validatePilotRecord, PILOT_POLICY } from './pilot-contract.mjs';
// Separate from participant checkpoint and ingest. No media or arbitrary objects.
export class AtlasPilotStore {
  constructor(db) {
    this.db=db;
    this.timing={attempts:0,completed:0,failed:0,bytesCommitted:0,serializationTotalMs:0,serializationMaxMs:0,
      transactionTotalMs:0,transactionMaxMs:0};
  }
  timingSnapshot() { return {...this.timing}; }
  static open() {
    return new Promise((resolve,reject)=>{
      const request=indexedDB.open('wecog-atlas-pilot-v1',1);
      let expired=false;
      const timer=setTimeout(()=>{expired=true; reject(new Error('storage_timeout'));},3000);
      request.onupgradeneeded=()=>{
        const db=request.result;
        db.createObjectStore('records',{autoIncrement:true}).createIndex('sessionId','sessionId');
        db.createObjectStore('usage');
      };
      request.onerror=()=>{clearTimeout(timer);reject(new Error('storage_unavailable'));};
      request.onblocked=()=>{clearTimeout(timer);expired=true;reject(new Error('storage_blocked'));};
      request.onsuccess=()=>{clearTimeout(timer);if(expired)request.result.close();else resolve(new AtlasPilotStore(request.result));};
    });
  }
  transaction(stores,mode,work) {
    return new Promise((resolve,reject)=>{
      let value,code='storage_failed';
      const tx=this.db.transaction(stores,mode);
      const timer=setTimeout(()=>{code='storage_timeout';try{tx.abort();}catch{}reject(new Error(code));},3000);
      tx.oncomplete=()=>{clearTimeout(timer);resolve(value);};
      tx.onabort=tx.onerror=()=>{clearTimeout(timer);reject(new Error(code));};
      try {work(tx,result=>{value=result;},reason=>{code=reason;tx.abort();});}
      catch {code='storage_failed';tx.abort();}
    });
  }
  append(records) {
    if (!Array.isArray(records)||!records.length||records.length>42||records.some(r=>!validatePilotRecord(r))
        ||records.some(r=>r.sessionId!==records[0].sessionId)) return Promise.reject(new Error('invalid_record'));
    const serializationStart=performance.now();
    const bytes=new TextEncoder().encode(records.map(r=>JSON.stringify(r)+'\n').join('')).length;
    const serializationMs=performance.now()-serializationStart;
    this.timing.attempts++;
    this.timing.serializationTotalMs+=serializationMs;
    this.timing.serializationMaxMs=Math.max(this.timing.serializationMaxMs,serializationMs);
    const transactionStart=performance.now();
    const sessionId=records[0].sessionId;
    return this.transaction(['records','usage'],'readwrite',(tx,done,fail)=>{
      const usage=tx.objectStore('usage'),req=usage.get('total');
      req.onsuccess=()=>{
        const total=req.result??0,session=usage.get('session:'+sessionId);
        session.onsuccess=()=>{
          const used=session.result??0;
          if(used+bytes>PILOT_POLICY.maxSessionBytes||total+bytes>PILOT_POLICY.maxTotalBytes){fail('storage_limit');return;}
          for(const record of records)tx.objectStore('records').add(record);
          usage.put(used+bytes,'session:'+sessionId);usage.put(total+bytes,'total');done(records.length);
        };
      };
    }).then(result=>{this.timing.completed++;this.timing.bytesCommitted+=bytes;return result;},error=>{
      this.timing.failed++;throw error;
    }).finally(()=>{
      const elapsed=performance.now()-transactionStart;
      this.timing.transactionTotalMs+=elapsed;
      this.timing.transactionMaxMs=Math.max(this.timing.transactionMaxMs,elapsed);
    });
  }
  async export(sessionId) {
    const parts=[],segments=new Map();
    await this.transaction(['records'],'readonly',(tx)=>{
      const request=tx.objectStore('records').index('sessionId').openCursor(IDBKeyRange.only(sessionId));
      request.onsuccess=()=>{
        const cursor=request.result;if(!cursor)return;
        const record=cursor.value;
        if(!validatePilotRecord(record)){tx.abort();return;}
        parts.push(JSON.stringify(record)+'\n');
        if(record.type==='header')segments.set(record.segmentId,false);
        if(record.type==='end')segments.set(record.segmentId,true);
        cursor.continue();
      };
    });
    return {blob:new Blob(parts,{type:'application/x-ndjson'}),records:parts.length,
      incompleteSegments:[...segments].filter(([,ended])=>!ended).length};
  }
  remove(sessionId) {
    return this.transaction(['records','usage'],'readwrite',(tx)=>{
      const usage=tx.objectStore('usage'),a=usage.get('session:'+sessionId);
      a.onsuccess=()=>{const b=usage.get('total');b.onsuccess=()=>{
        usage.put(Math.max(0,(b.result??0)-(a.result??0)),'total');usage.delete('session:'+sessionId);
      };};
      const request=tx.objectStore('records').index('sessionId').openCursor(IDBKeyRange.only(sessionId));
      request.onsuccess=()=>{const c=request.result;if(c){c.delete();c.continue();}};
    });
  }
}
