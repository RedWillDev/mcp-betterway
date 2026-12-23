import { createHash, randomUUID } from "node:crypto";
import { GatewayError } from "./errors.ts";
import type { Effect, Json, JsonObject } from "./types.ts";

function canonical(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

export interface ApprovalRequest {
  id: string;
  profile: string;
  toolId: string;
  effect: Effect;
  arguments: JsonObject;
  expiresAt: number;
  status: "pending" | "approved";
}

/** Local, memory-only approval queue. Only the authenticated operator route may approve. */
export class ApprovalQueue {
  #entries = new Map<string,{key:string; request:ApprovalRequest}>();
  #clock: () => number;
  #ttl: number;
  #max: number;
  constructor(options: { ttlMs?:number; maxEntries?:number; clock?:()=>number } = {}) {
    this.#clock=options.clock ?? Date.now;
    this.#ttl=options.ttlMs ?? 120_000;
    this.#max=options.maxEntries ?? 64;
    if(!Number.isInteger(this.#ttl)||this.#ttl<1||this.#ttl>600_000||!Number.isInteger(this.#max)||this.#max<1||this.#max>256) throw new Error("Invalid approval limits");
  }
  prune() { const now=this.#clock();for(const [id,e] of this.#entries) if(e.request.expiresAt<=now) this.#entries.delete(id); }

  authorize(profile:string, toolId:string, effect:Effect, schema:JsonObject, args:JsonObject): void {
    if(effect==="read") return;
    this.prune();
    const key=createHash("sha256").update(canonical({profile,toolId,effect,schema,args})).digest("hex");
    const match=[...this.#entries.values()].find(e=>e.key===key);
    if(match?.request.status==="approved") {
      this.#entries.delete(match.request.id); // single-use, before dispatch
      return;
    }
    if(match) throw new GatewayError("APPROVAL_REQUIRED","Operator approval required",match.request.id);
    if(this.#entries.size>=this.#max) throw new GatewayError("BUSY","Approval queue is full");
    const id=randomUUID();
    this.#entries.set(id,{key,request:{id,profile,toolId,effect,arguments:structuredClone(args),expiresAt:this.#clock()+this.#ttl,status:"pending"}});
    throw new GatewayError("APPROVAL_REQUIRED","Operator approval required",id);
  }
  /** Never expose this list to ordinary MCP clients or logs. */
  list():ApprovalRequest[]{ this.prune(); return [...this.#entries.values()].map(e=>structuredClone(e.request)); }
  decide(id:string,allow:boolean):boolean{
    this.prune(); const entry=this.#entries.get(id);
    if(!entry||entry.request.status!=="pending")return false;
    if(allow) entry.request.status="approved"; else this.#entries.delete(id);
    return true;
  }
}
