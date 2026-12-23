export interface AuditEvent {
  profile: string;
  toolId: string;
  outcome: string;
  durationMs: number;
  dispatched?: boolean;
  estimatedCostMicrosUsd?: number | null;
}
export type AuditSink = (event:AuditEvent)=>void;
export type AuditRecord=AuditEvent&{timestamp:number};

/** Expurgated and bounded; no arguments, results, errors or credentials. */
export class AuditLog {
  #events:AuditRecord[]=[];
  #limit:number;
  #retentionMs:number;
  #clock:()=>number;
  constructor(limit=1000,retentionMs=86_400_000,clock:()=>number=Date.now){if(!Number.isInteger(limit)||limit<1||limit>10_000||!Number.isInteger(retentionMs)||retentionMs<1)throw new Error("Invalid audit limit");this.#limit=limit;this.#retentionMs=retentionMs;this.#clock=clock;}
  record:AuditSink=(event)=>{
    this.#events.push({timestamp:this.#clock(),profile:event.profile,toolId:event.toolId,outcome:event.outcome,durationMs:event.durationMs,...(event.dispatched===undefined?{}:{dispatched:event.dispatched}),...(event.estimatedCostMicrosUsd===undefined?{}:{estimatedCostMicrosUsd:event.estimatedCostMicrosUsd})});
    if(this.#events.length>this.#limit)this.#events.shift();
  };
  prune(){const cutoff=this.#clock()-this.#retentionMs;this.#events=this.#events.filter(event=>event.timestamp>=cutoff);}
  list(){this.prune();return this.#events.map(event=>({...event}));}
}
