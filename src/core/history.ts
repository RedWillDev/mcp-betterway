import { randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AdministrationConfig } from "../config.ts";
import type { AuditRecord } from "./audit.ts";
import type { HttpObservation, Incident } from "./observability.ts";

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

/** The independent journal remains writable when the history database is locked. */
export class HistoryStore {
  #db:DatabaseSync;
  #journal:DatabaseSync;
  #id:string;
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
    this.#journal=new DatabaseSync(file+".pending.sqlite");
    try{
      this.#journal.exec(`PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
        CREATE TABLE IF NOT EXISTS identity (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
          at INTEGER NOT NULL, payload TEXT NOT NULL CHECK(length(payload)<=2048));
        CREATE INDEX IF NOT EXISTS pending_kind ON pending(kind,seq)`);
      this.#journal.prepare("INSERT INTO identity SELECT ? WHERE NOT EXISTS (SELECT 1 FROM identity)").run(randomUUID());
      this.#id=String(this.#journal.prepare("SELECT id FROM identity").get()!.id);
      this.#db=new DatabaseSync(file);
      try{
        this.#db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF");
        this.prune();
      }catch(error){this.#db.close();throw error;}
    }catch(error){this.#journal.close();throw error;}
  }

  #exists(table:string){
    return !!this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  }

  #checkpoint(){
    if(!this.#readCheckpoint&&!this.#exists("betterway_history_checkpoint"))return 0;
    this.#readCheckpoint??=this.#db.prepare("SELECT seq FROM betterway_history_checkpoint WHERE id=?");
    return Number(this.#readCheckpoint.get(this.#id)?.seq??0);
  }

  load<K extends Kind>(kind:K,restore:(rows:Events[K][])=>void):Events[K][]{
    const table="betterway_history_"+kind;
    const cutoff=Date.now()-this.#retention;
    const limit=this.#limits[kind];
    let rows:Record<string,unknown>[]=[];
    let checkpoint=0;
    try{
      checkpoint=this.#checkpoint();
      if(this.#exists(table))rows=this.#db.prepare("SELECT payload FROM "+table+" WHERE at>=? ORDER BY seq DESC LIMIT ?").all(cutoff,limit);
    }catch(error){
      // An exclusive lock blocks even reads. Reload the full view after recovery.
      if((error as {errcode?:number}).errcode!==5)throw error;
      this.#restore.push(()=>restore(this.load(kind,restore)));
    }
    const pending=this.#journal.prepare("SELECT payload FROM pending WHERE kind=? AND seq>? AND at>=? ORDER BY seq DESC LIMIT ?")
      .all(kind,checkpoint,cutoff,limit);
    return [...pending,...rows].slice(0,limit).reverse().map(row=>decode(kind,String(row.payload)));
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
    try{
      transaction(this.#journal,()=>{
        this.#journal.prepare("INSERT INTO pending(kind,at,payload) VALUES (?,?,?)")
          .run(kind,kind==="incidents"?resolvedAt!:timestamp,JSON.stringify(data));
        this.#trimPending(kind);
      });
    }catch{
      this.#failed=this.degraded=true;
      return;
    }
    this.#flush(false);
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

  #flush(prune:boolean){
    clearTimeout(this.#retry);
    try{
      let applied=0;
      if(!this.#tables.size)this.#db.exec("PRAGMA synchronous=FULL");
      transaction(this.#db,()=>{
        if(!this.#tables.size)this.#initialize();
        const cutoff=Date.now()-this.#retention;
        const previous=this.#checkpoint();
        const rows=this.#journal.prepare("SELECT seq,kind,at,payload FROM pending WHERE seq>? ORDER BY seq").all(previous) as Pending[];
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
        applied=rows.at(-1)?.seq??previous;
        if(applied>previous)this.#saveCheckpoint!.run(this.#id,applied);
      });
      if(applied)this.#journal.prepare("DELETE FROM pending WHERE seq<=?").run(applied);
      if(!this.#failed)for(const restore of this.#restore.splice(0))restore();
      this.degraded=this.#failed;
    }catch{
      this.#tables.clear();
      this.#readCheckpoint=undefined;
      this.#saveCheckpoint=undefined;
      this.degraded=true;
      this.#retry=setTimeout(()=>this.#flush(true),1000);
      this.#retry.unref();
    }
  }

  prune(){
    if(this.#closed)return;
    try{
      transaction(this.#journal,()=>{
        this.#journal.prepare("DELETE FROM pending WHERE at<?").run(Date.now()-this.#retention);
        for(const kind of kinds)this.#trimPending(kind);
      });
    }catch{
      this.#failed=this.degraded=true;
      return;
    }
    this.#flush(true);
  }

  close(){
    if(this.#closed)return;
    this.#closed=true;
    clearTimeout(this.#retry);
    this.#db.close();
    this.#journal.close();
  }
}
