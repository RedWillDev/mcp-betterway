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

/** Three bounded append-only histories. Only explicitly selected fields reach disk. */
export class HistoryStore {
  #db:DatabaseSync;
  #limits:Record<Kind,number>;
  #retention:number;
  #tables=new Map<Kind,{insert:StatementSync;expire:StatementSync;trim:StatementSync;read:StatementSync}>();
  #closed=false;
  degraded=false;
  constructor(file:string,config:AdministrationConfig){
    this.#db=new DatabaseSync(file);
    this.#retention=config.retentionMs;
    this.#limits={audit:config.maxEvents,http:config.maxEvents,incidents:config.maxIncidents};
    try {
      this.#db.exec("PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF");
      for(const kind of kinds){
        const table="betterway_history_"+kind;
        this.#db.exec("CREATE TABLE IF NOT EXISTS "+table+" (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, payload TEXT NOT NULL CHECK(length(payload)<=2048))");
        this.#tables.set(kind,{
          insert:this.#db.prepare("INSERT INTO "+table+"(at,payload) VALUES (?,?)"),
          trim:this.#db.prepare("DELETE FROM "+table+" WHERE seq<=?"),
          expire:this.#db.prepare("DELETE FROM "+table+" WHERE at<?"),
          read:this.#db.prepare("SELECT payload FROM "+table+" ORDER BY seq DESC LIMIT ?"),
        });
        this.#db.prepare("DELETE FROM "+table+" WHERE seq IN (SELECT seq FROM "+table+" ORDER BY seq DESC LIMIT -1 OFFSET ?)").run(this.#limits[kind]);
      }
      this.#expire();
    }catch(error){this.#db.close();throw error;}
  }
  load<K extends Kind>(kind:K):Events[K][]{
    const rows=this.#tables.get(kind)!.read.all(this.#limits[kind]);
    const events:Events[K][]=[];
    for(const row of rows.reverse()){
      const data=JSON.parse(String(row.payload)) as Record<string,unknown>;
      if(!valid(kind,data))throw new Error("Invalid history record");
      events.push(data as unknown as Events[K]);
    }
    return events;
  }
  append<K extends Kind>(kind:K,event:Events[K]){
    if(this.#closed)return;
    const table=this.#tables.get(kind)!;
    const {timestamp,durationMs}=event as AuditRecord;
    const {profile,toolId,outcome,dispatched,estimatedCostMicrosUsd}=event as AuditRecord;
    const {surface,status}=event as HttpObservation;
    const {server,reason,openedAt,updatedAt,failures,resolvedAt}=event as Incident;
    const data=kind==="audit"?{timestamp,durationMs,profile,toolId,outcome,dispatched,estimatedCostMicrosUsd}:
      kind==="http"?{timestamp,durationMs,surface,status}:{server,reason,openedAt,updatedAt,failures,resolvedAt};
    if(!valid(kind,data)){this.degraded=true;return;}
    try{
      this.#db.exec("BEGIN IMMEDIATE");
      const seq=Number(table.insert.run(kind==="incidents"?resolvedAt!:timestamp,JSON.stringify(data)).lastInsertRowid);
      if(seq>this.#limits[kind])table.trim.run(seq-this.#limits[kind]);
      this.#db.exec("COMMIT");
    }catch{
      if(this.#db.isTransaction)this.#db.exec("ROLLBACK");
      this.degraded=true;
    }
  }
  #expire(){
    const cutoff=Date.now()-this.#retention;
    for(const table of this.#tables.values())table.expire.run(cutoff);
  }
  prune(){
    if(this.#closed)return;
    try{this.#expire();}catch{this.degraded=true;}
  }
  close(){
    if(this.#closed)return;
    this.#closed=true;
    this.#db.close();
  }
}
