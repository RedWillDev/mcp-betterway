import { randomUUID } from "node:crypto";
import { closeSync,fsyncSync,lstatSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AdministrationConfig } from "../config.ts";
import type { AuditRecord } from "./audit.ts";
import type { HttpObservation, Incident } from "./observability.ts";
import { HistoryReserve } from "./history-reserve.ts";

type Events = {audit:AuditRecord;http:HttpObservation;incidents:Incident};
type Kind = keyof Events;
const kinds:Kind[]=["audit","http","incidents"];
const names=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const tools=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}:[a-zA-Z0-9_.-]{1,128}$/;
const outcomes=new Set(["ok","NOT_AVAILABLE","APPROVAL_REQUIRED","INVALID_ARGUMENTS","BUSY","RATE_LIMIT","TIMEOUT","UPSTREAM_ERROR","OUTPUT_TOO_LARGE","SCRIPT_ERROR"]);

function valid(kind:Kind,v:Record<string,unknown>){
  const number=(x:unknown)=>typeof x==="number"&&Number.isFinite(x)&&x>=0;
  const fields=kind==="audit"?["timestamp","durationMs","profile","toolId","outcome","dispatched","estimatedCostMicrosUsd"]:
    kind==="http"?["timestamp","durationMs","surface","status"]:["server","reason","openedAt","updatedAt","failures","resolvedAt"];
  if(!v||Object.keys(v).some(key=>!fields.includes(key)))return false;
  if(kind==="incidents")return typeof v.server==="string"&&names.test(v.server)&&
    typeof v.reason==="string"&&["refresh_failed","connection_closed","credentials_expired"].includes(v.reason)&&
    [v.openedAt,v.updatedAt,v.resolvedAt,v.failures].every(number);
  if(!number(v.timestamp)||!number(v.durationMs))return false;
  if(kind==="http")return typeof v.surface==="string"&&["native","discovery","codemode","admin","other"].includes(v.surface)&&
    Number.isInteger(v.status)&&Number(v.status)>=100&&Number(v.status)<=599;
  return typeof v.profile==="string"&&names.test(v.profile)&&typeof v.toolId==="string"&&
    (tools.test(v.toolId)||["[denied]","[resource]","[prompt]","execute_code"].includes(v.toolId))&&
    typeof v.outcome==="string"&&outcomes.has(v.outcome)&&(v.dispatched===undefined||typeof v.dispatched==="boolean")&&
    (v.estimatedCostMicrosUsd==null||number(v.estimatedCostMicrosUsd));
}

type Pending={seq:number;kind:Kind;at:number;payload:string};

function decode<K extends Kind>(kind:K,payload:string):Events[K]{
  const data=JSON.parse(payload) as Record<string,unknown>;
  if(!valid(kind,data))throw new Error("Invalid history record");
  return data as unknown as Events[K];
}

function transaction(db:DatabaseSync,write:()=>void){
  db.exec("BEGIN IMMEDIATE");
  try{
    write();
    db.exec("COMMIT");
  }catch(error){
    if(db.isTransaction)db.exec("ROLLBACK");
    throw error;
  }
}

type Batch={id:string;rows:Pending[]};
const busy=(error:unknown)=>[5,6].includes(((error as {errcode?:number}).errcode??0)&255);

function readBatch(file:string):Batch|undefined{
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return;
  if(!stat.isFile()||stat.size>48*1024*1024)throw new Error("Invalid recovery file");
  return parseBatch(readFileSync(file,"utf8"));
}

function parseBatch(json:string):Batch{
  const batch=JSON.parse(json) as Batch;
  if(!batch||typeof batch.id!=="string"||!/^[-a-f0-9]{36}$/.test(batch.id)||
    !Array.isArray(batch.rows)||batch.rows.length>21000)throw new Error("Invalid recovery batch");
  let previous=0;
  for(const row of batch.rows){
    if(!row||!Number.isSafeInteger(row.seq)||row.seq<=previous||!kinds.includes(row.kind)||
      !Number.isFinite(row.at)||typeof row.payload!=="string"||row.payload.length>2048)throw new Error("Invalid recovery event");
    const data=decode(row.kind,row.payload);
    const at="resolvedAt" in data?data.resolvedAt:"timestamp" in data?data.timestamp:undefined;
    if(at!==row.at)throw new Error("Invalid recovery timestamp");
    previous=row.seq;
  }
  return batch;
}

/** Replace the snapshot only after its contents are durable. A partial write leaves the prior batch intact. */
function saveBatch(file:string,batch:Batch){
  const temp=file+"."+randomUUID()+".tmp";
  const fd=openSync(temp,"wx",0o600);
  try{
    try{
      writeFileSync(fd,JSON.stringify(batch));
      fsyncSync(fd);
    }finally{closeSync(fd);}
    renameSync(temp,file);
  }catch(error){
    unlinkSync(temp);
    throw error;
  }
  if(process.platform!=="win32"){
    const dir=openSync(dirname(file),"r");
    try{fsyncSync(dir);}finally{closeSync(dir);}
  }
}
export class HistoryStore {
  #db:DatabaseSync;
  #journal:DatabaseSync;
  #id?:string;
  #journalReady=false;
  #recoveryFile:string;
  #reserve:HistoryReserve;
  #reserveReady=false;
  #batch?:Batch;
  #sequence=0;
  // The persisted snapshot may lag behind the current in-memory queue.
  #saved?:Batch;
  #limits:Record<Kind,number>;
  #retention:number;
  #tables=new Map<Kind,{insert:StatementSync;expire:StatementSync;trim:StatementSync}>();
  #readCheckpoint?:StatementSync;
  #saveCheckpoint?:StatementSync;
  #closed=false;
  #retry?:ReturnType<typeof setTimeout>;
  #restore:(()=>void)[]=[];
  #failed=false;
  degraded=false;

  constructor(file:string,config:AdministrationConfig){
    this.#retention=config.retentionMs;
    this.#limits={audit:config.maxEvents,http:config.maxEvents,incidents:config.maxIncidents};
    this.#recoveryFile=file+".pending.recovery";
    this.#reserve=new HistoryReserve(file+".pending.reserve",2*config.maxEvents+config.maxIncidents);
    this.#batch=this.#prepareReserve();
    this.#saved=this.#batch;
    this.#journal=new DatabaseSync(file+".pending.sqlite");
    try{
      this.#journal.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0");
      this.#db=new DatabaseSync(file);
      try{
        this.#db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF");
        this.prune();
      }catch(error){this.#db.close();throw error;}
    }catch(error){this.#journal.close();throw error;}
  }

  #prepareReserve(){
    let reserved:string|undefined;
    try{
      reserved=this.#reserve.prepare();
      this.#reserveReady=true;
    }catch(error){
      if(!(error as NodeJS.ErrnoException).code)throw error;
    }
    const regular=readBatch(this.#recoveryFile);
    if(!reserved)return regular;
    const batch=parseBatch(reserved);
    if(!regular)return batch;
    if(regular.id!==batch.id)throw new Error("Conflicting history recovery batches");
    return (regular.rows.at(-1)?.seq??0)>(batch.rows.at(-1)?.seq??0)?regular:batch;
  }

  #exists(table:string,db=this.#db){
    return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  }

  #checkpoint(id=this.#id){
    if(!id)return 0;
    if(!this.#readCheckpoint&&!this.#exists("betterway_history_checkpoint"))return 0;
    this.#readCheckpoint??=this.#db.prepare("SELECT seq FROM betterway_history_checkpoint WHERE id=?");
    return Number(this.#readCheckpoint.get(id)?.seq??0);
  }

  load<K extends Kind>(kind:K,restore:(rows:Events[K][])=>void):Events[K][]{
    const table="betterway_history_"+kind;
    const cutoff=Date.now()-this.#retention;
    const limit=this.#limits[kind];
    let rows:Record<string,unknown>[]=[];
    let pending:Record<string,unknown>[]=[];
    let recovered=0;
    let checkpoint=0;
    let incomplete=false;
    const defer=(error:unknown)=>{
      if(!busy(error))throw error;
      incomplete=true;
    };
    try{
      if(!this.#id&&this.#exists("identity",this.#journal)){
        this.#id=String(this.#journal.prepare("SELECT id FROM identity").get()!.id);
      }
      recovered=this.#journalReceipt();
    }catch(error){defer(error);}
    try{
      if(this.#batch)recovered=Math.max(recovered,this.#checkpoint("direct:"+this.#batch.id));
      checkpoint=this.#checkpoint();
      if(this.#exists(table))rows=this.#db.prepare("SELECT payload FROM "+table+" WHERE at>=? ORDER BY seq DESC LIMIT ?").all(cutoff,limit);
    }catch(error){defer(error);}
    try{
      if(this.#id)pending=this.#journal.prepare("SELECT payload FROM pending WHERE kind=? AND seq>? AND at>=? ORDER BY seq DESC LIMIT ?")
        .all(kind,checkpoint,cutoff,limit);
    }catch(error){defer(error);}
    // An exclusive lock can hide either database until the next successful replay.
    if(incomplete)this.#restore.push(()=>restore(this.load(kind,restore)));
    const queued=this.#batch?.rows.filter(row=>row.kind===kind&&row.seq>recovered&&row.at>=cutoff).reverse()??[];
    return [...queued,...pending,...rows].slice(0,limit).reverse().map(row=>decode(kind,String(row.payload)));
  }

  get blocked(){
    return !!this.#batch&&this.#batch!==this.#saved;
  }

  append<K extends Kind>(kind:K,event:Events[K]){
    if(this.#closed)return;
    const {timestamp,durationMs}=event as AuditRecord;
    const {profile,toolId,outcome,dispatched,estimatedCostMicrosUsd}=event as AuditRecord;
    const {surface,status}=event as HttpObservation;
    const {server,reason,openedAt,updatedAt,failures,resolvedAt}=event as Incident;
    const data=kind==="audit"?{timestamp,durationMs,profile,toolId,outcome,dispatched,estimatedCostMicrosUsd}:
      kind==="http"?{timestamp,durationMs,surface,status}:{server,reason,openedAt,updatedAt,failures,resolvedAt};
    if(!valid(kind,data)){this.#failed=this.degraded=true;return;}
    this.#sync({kind,at:kind==="incidents"?resolvedAt!:timestamp,payload:JSON.stringify(data)});
  }

  #prepareJournal(){
    if(this.#journalReady)return;
    this.#journal.exec(`CREATE TABLE IF NOT EXISTS identity (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
        at INTEGER NOT NULL, payload TEXT NOT NULL CHECK(length(payload)<=2048));
      CREATE INDEX IF NOT EXISTS pending_kind ON pending(kind,seq);
      CREATE TABLE IF NOT EXISTS recovery_checkpoint (slot INTEGER PRIMARY KEY CHECK(slot=1),id TEXT NOT NULL,seq INTEGER NOT NULL)`);
    this.#journal.prepare("INSERT INTO identity SELECT ? WHERE NOT EXISTS (SELECT 1 FROM identity)").run(randomUUID());
    this.#id=String(this.#journal.prepare("SELECT id FROM identity").get()!.id);
  }

  #journalReceipt(){
    if(!this.#batch||!this.#exists("recovery_checkpoint",this.#journal))return 0;
    return Number(this.#journal.prepare("SELECT seq FROM recovery_checkpoint WHERE id=?").get(this.#batch.id)?.seq??0);
  }

  #stage(event?:Omit<Pending,"seq">){
    if(!this.#journalReady)this.#journal.exec("PRAGMA synchronous=FULL");
    transaction(this.#journal,()=>{
      this.#prepareJournal();
      const insert=this.#journal.prepare("INSERT INTO pending(kind,at,payload) VALUES (?,?,?)");
      if(this.#batch){
        const previous=Math.max(this.#journalReceipt(),this.#checkpoint("direct:"+this.#batch.id));
        const cutoff=Date.now()-this.#retention;
        for(const row of this.#batch.rows){
          if(row.seq>previous&&row.at>=cutoff)insert.run(row.kind,row.at,row.payload);
        }
        // The receipt and the imported rows must survive or roll back together.
        const last=Math.max(previous,this.#batch.rows.at(-1)?.seq??0);
        this.#journal.prepare("INSERT OR REPLACE INTO recovery_checkpoint VALUES (1,?,?)").run(this.#batch.id,last);
      }
      if(event)insert.run(event.kind,event.at,event.payload);
      if(!event||this.#batch){
        this.#journal.prepare("DELETE FROM pending WHERE at<?").run(Date.now()-this.#retention);
        for(const kind of kinds)this.#trimPending(kind);
      }else this.#trimPending(event.kind);
    });
    this.#journalReady=true;
  }

  #queue(event?:Omit<Pending,"seq">){
    const id=this.#batch?.id??randomUUID();
    const rows=[...(this.#batch?.rows??[])];
    const cutoff=Date.now()-this.#retention;
    if(event&&event.at>=cutoff){
      // A stale snapshot may precede a newer transaction committed directly to SQLite.
      if(!this.#sequence&&this.#batch){
        this.#sequence=rows.at(-1)?.seq??0;
        try{this.#sequence=Math.max(this.#sequence,this.#journalReceipt());}
        catch{/* A locked journal may be temporarily unreadable. */}
        try{this.#sequence=Math.max(this.#sequence,this.#checkpoint("direct:"+id));}
        catch{/* A locked history database may be temporarily unreadable. */}
      }
      rows.push({...event,seq:++this.#sequence});
    }
    const remaining={...this.#limits};
    const kept:Pending[]=[];
    for(let i=rows.length-1;i>=0;i--){
      const row=rows[i];
      if(row.at>=cutoff&&remaining[row.kind]>0){
        remaining[row.kind]--;
        kept.push(row);
      }
    }
    // Keep the new bounded batch even if opening, writing or replacing the file fails.
    if(event||kept.length!==rows.length){
      this.#batch=kept.length?{id,rows:kept.reverse()}:undefined;
    }
    if(this.#batch===this.#saved)return;
    if(this.#batch){
      this.#saveSnapshot(this.#batch);
      this.#saved=this.#batch;
    }else this.#removeSnapshot();
  }

  #saveSnapshot(batch:Batch){
    if(this.#reserve.active){
      try{this.#reserve.save(JSON.stringify(batch));}
      catch{saveBatch(this.#recoveryFile,batch);}
    }else{
      try{
        saveBatch(this.#recoveryFile,batch);
      }catch(error){
        if(!this.#reserveReady||!["ENOSPC","EDQUOT"].includes((error as NodeJS.ErrnoException).code??""))throw error;
        this.#reserve.save(JSON.stringify(batch));
      }
    }
  }

  #removeSnapshot(){
    try{
      if(lstatSync(this.#recoveryFile,{throwIfNoEntry:false})?.isFile())unlinkSync(this.#recoveryFile);
    }
    catch(error){
      if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
    }
    this.#reserve.clear();
    this.#saved=undefined;
  }

  #retryLater(){
    this.degraded=true;
    this.#retry??=setTimeout(()=>{
      this.#retry=undefined;
      this.prune();
    },1000);
    this.#retry.unref();
  }

  #sync(event?:Omit<Pending,"seq">){
    if(!this.#reserveReady){
      try{this.#reserveReady=this.#reserve.retryAllocation();}
      catch{/* Independent of the journal and the regular snapshot. */}
    }
    try{
      this.#stage(event);
    }catch{
      if(event||this.#batch||this.#saved){
        try{this.#queue(event);}
        catch{
          // A readable journal and writable main database can still commit the batch.
          if(this.#batch&&this.#batch!==this.#saved)this.#flush(false,this.#batch);
        }
      }
      this.#retryLater();
      return;
    }
    if(this.#batch||this.#saved){
      try{this.#removeSnapshot();}
      catch{this.#flush(!event);this.#retryLater();return;}
      this.#batch=undefined;
    }
    this.#flush(!event);
  }

  #trimPending(kind:Kind){
    this.#journal.prepare("DELETE FROM pending WHERE kind=? AND seq < (SELECT seq FROM pending WHERE kind=? ORDER BY seq DESC LIMIT 1 OFFSET ?)")
      .run(kind,kind,this.#limits[kind]-1);
  }

  #initialize(){
    this.#db.exec("CREATE TABLE IF NOT EXISTS betterway_history_checkpoint (id TEXT PRIMARY KEY,seq INTEGER NOT NULL)");
    this.#saveCheckpoint=this.#db.prepare("INSERT OR REPLACE INTO betterway_history_checkpoint VALUES (?,?)");
    for(const kind of kinds){
      const table="betterway_history_"+kind;
      this.#db.exec("CREATE TABLE IF NOT EXISTS "+table+" (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, payload TEXT NOT NULL CHECK(length(payload)<=2048))");
      this.#tables.set(kind,{
        insert:this.#db.prepare("INSERT INTO "+table+"(at,payload) VALUES (?,?)"),
        expire:this.#db.prepare("DELETE FROM "+table+" WHERE at<?"),
        trim:this.#db.prepare("DELETE FROM "+table+" WHERE seq < (SELECT seq FROM "+table+" ORDER BY seq DESC LIMIT 1 OFFSET ?)"),
      });
    }
  }

  #flush(prune:boolean,direct?:Batch){
    clearTimeout(this.#retry);
    this.#retry=undefined;
    try{
      let applied=0;
      if(!this.#tables.size)this.#db.exec("PRAGMA synchronous=FULL");
      transaction(this.#db,()=>{
        if(!this.#tables.size)this.#initialize();
        const cutoff=Date.now()-this.#retention;
        const previous=this.#checkpoint();
        const rows=this.#journal.prepare("SELECT seq,kind,at,payload FROM pending WHERE seq>? ORDER BY seq").all(previous) as Pending[];
        applied=rows.at(-1)?.seq??previous;
        if(direct){
          const id="direct:"+direct.id;
          const committed=Math.max(this.#journalReceipt(),this.#checkpoint(id));
          rows.push(...direct.rows.filter(row=>row.seq>committed));
          this.#db.exec("DELETE FROM betterway_history_checkpoint WHERE id LIKE 'direct:%'");
          this.#saveCheckpoint!.run(id,Math.max(committed,direct.rows.at(-1)!.seq));
        }
        const touched=new Set<Kind>(prune?kinds:[]);
        for(const row of rows){
          if(!kinds.includes(row.kind))throw new Error("Invalid history kind");
          if(row.at<cutoff)continue;
          decode(row.kind,row.payload);
          this.#tables.get(row.kind)!.insert.run(row.at,row.payload);
          touched.add(row.kind);
        }
        for(const kind of touched){
          const table=this.#tables.get(kind)!;
          table.expire.run(cutoff);
          table.trim.run(this.#limits[kind]-1);
        }
        // A crash after COMMIT but before journal cleanup cannot duplicate events.
        if(applied>previous)this.#saveCheckpoint!.run(this.#id!,applied);
      });
      if(direct){
        this.#saved=direct;
        return;
      }
      if(applied)this.#journal.prepare("DELETE FROM pending WHERE seq<=?").run(applied);
      if(this.#reserveReady)this.#reserve.resize();
      if(!this.#failed)for(const restore of this.#restore.splice(0))restore();
      this.degraded=this.#failed||!this.#reserveReady||!!this.#batch;
      if(!this.#reserveReady||this.#batch)this.#retryLater();
    }catch{
      this.#tables.clear();
      this.#readCheckpoint=undefined;
      this.#saveCheckpoint=undefined;
      this.#retryLater();
    }
  }

  prune(){
    if(!this.#closed)this.#sync();
  }

  close(){
    if(this.#closed)return;
    if(this.#batch!==this.#saved)this.#sync();
    this.#closed=true;
    clearTimeout(this.#retry);
    this.#db.close();
    this.#journal.close();
  }
}
