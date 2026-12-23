export interface AuditEvent {
  profile: string;
  toolId: string;
  outcome: string;
  durationMs: number;
}
export type AuditSink = (event:AuditEvent)=>void;

/** Expurgated and bounded; no arguments, results, errors or credentials. */
export class AuditLog {
  #events:AuditEvent[]=[];
  #limit:number;
  constructor(limit=1000){if(!Number.isInteger(limit)||limit<1||limit>10_000)throw new Error("Invalid audit limit");this.#limit=limit;}
  record:AuditSink=(event)=>{
    this.#events.push({...event});
    if(this.#events.length>this.#limit)this.#events.shift();
  };
  list(){return this.#events.map(event=>({...event}));}
}
