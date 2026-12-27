import type { ArgumentValidator, Json, JsonObject, ToolAdapter } from "./types.ts";
import { GatewayError } from "./errors.ts";
import { AccessPolicy } from "./policy.ts";
import { ToolRegistry,toolAlias } from "./registry.ts";
import type { ApprovalQueue } from "./approvals.ts";
import type { AuditSink } from "./audit.ts";
import { createCallQuota } from "./accelerator.ts";
import type { CallQuota } from "./accelerator.ts";
import { McpWireResult } from "./wire-result.ts";
import type { ProfileContent } from "../mcp/content.ts";
import type { Telemetry } from "./telemetry.ts";

const MAX_INPUT_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024;

function jsonSnapshot(value: unknown, limit: number, error: GatewayError): Json {
  try {
    const active = new Set<object>();
    const inspect = (v: unknown, depth: number): void => {
      if (depth > 64) throw error;
      if (v === null || typeof v === "string" || typeof v === "boolean" ||
        (typeof v === "number" && Number.isFinite(v))) return;
      if (typeof v !== "object" || !v || active.has(v)) throw error;
      if (!Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw error;
      active.add(v);
      for (const entry of Object.values(v)) inspect(entry, depth + 1);
      active.delete(v);
    };
    inspect(value, 0);
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > limit) throw error;
    return JSON.parse(text) as Json;
  } catch { throw error; }
}

/** Shared core for future native, discovery and code-mode surfaces. Local process only. */
export class Gateway {
  readonly content?:ProfileContent;
  readonly telemetry?:Telemetry;
  #registry: ToolRegistry;
  #policy: AccessPolicy;
  #adapters: ReadonlyMap<string, ToolAdapter>;
  #validate: ArgumentValidator;
  #maxConcurrent: number;
  #timeoutMs: number;
  #active = 0;
  #profile: string;
  #approval?: ApprovalQueue;
  #audit?: AuditSink;
  #canDispatch?:()=>boolean;
  #maxCalls: number;
  #windowMs: number;
  #clock: ()=>number;
  #quota: CallQuota;
  #aliases?:Map<string,string>;
  #directIds:Set<string>;

  constructor(options: { registry: ToolRegistry; policy: AccessPolicy;
    content?:ProfileContent; telemetry?:Telemetry;
    adapters: ReadonlyMap<string, ToolAdapter>; validate: ArgumentValidator;
    maxConcurrent?: number; timeoutMs?: number; profile?:string; approvals?:ApprovalQueue;
    audit?:AuditSink; canDispatch?:()=>boolean; maxCalls?:number; windowMs?:number; clock?:()=>number }) {
    this.#registry = options.registry;
    this.content=options.content;
    this.telemetry=options.telemetry;
    this.#policy = options.policy;
    this.#directIds=new Set(options.policy.directIds());
    this.#adapters = new Map(options.adapters);
    this.#validate = options.validate;
    this.#maxConcurrent = options.maxConcurrent ?? 8;
    this.#timeoutMs = options.timeoutMs ?? 10_000;
    this.#profile=options.profile??"local";
    this.#approval=options.approvals;
    this.#audit=options.audit;
    this.#canDispatch=options.canDispatch;
    this.#maxCalls=options.maxCalls??120;
    this.#windowMs=options.windowMs??60_000;
    this.#clock=options.clock??Date.now;
    if (!Number.isInteger(this.#maxConcurrent) || this.#maxConcurrent < 1 || this.#maxConcurrent > 64 ||
        !Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 120_000 ||
        !Number.isInteger(this.#maxCalls)||this.#maxCalls<1||this.#maxCalls>10_000||
        !Number.isInteger(this.#windowMs)||this.#windowMs<1||this.#windowMs>3_600_000) {
      throw new Error("Invalid gateway limits");
    }
    this.#quota = createCallQuota(this.#maxCalls, this.#windowMs);
  }

  searchTools(query: string, limit = 10, filters:{server?:string;group?:string}={}) {
    return this.#registry.search(query, this.#policy.discoverableIds(), limit,filters);
  }

  listTools(directOnly=false){return this.#registry.listGranted(directOnly?this.#policy.directIds():this.#policy.discoverableIds());}
  resolveAlias(alias:string,directOnly=false){
    this.#aliases??=new Map(this.#policy.discoverableIds().map(id=>[toolAlias(id),id]));
    const id=this.#aliases.get(alias);
    if(!id||(directOnly&&!this.#directIds.has(id)))return undefined;
    return this.#registry.get(id);
  }

  /** Universal read-only capabilities must use a trusted read grant. */
  hasReadGrant(id: string): boolean { return this.#policy.effect(id) === "read"; }

  getToolSchema(id: string) {
    this.#policy.assertDiscoverable(id);
    const tool = this.#registry.get(id);
    if (!tool) throw new GatewayError("NOT_AVAILABLE", "Tool not available");
    return tool;
  }

  async callTool(id: string, args: unknown, signal?: AbortSignal): Promise<Json> {
    const start=this.#clock(); let outcome="ok",dispatched=false;
    try {
      const result=await this.#execute(id,args,signal,()=>{dispatched=true;});
      // Preserve MCP tool errors for callers while recording their failed outcome.
      if(result!==null&&typeof result==="object"&&!Array.isArray(result)&&result.isError===true)outcome="UPSTREAM_ERROR";
      return result;
    }
    catch(error){outcome=error instanceof GatewayError?error.code:"UPSTREAM_ERROR";throw error;}
    finally{
      // Unknown identifiers are untrusted strings and are never logged.
      try{this.#audit?.({profile:this.#profile,toolId:this.#policy.effect(id)?id:"[denied]",outcome,durationMs:Math.max(0,this.#clock()-start),dispatched});}catch{/* audit must not expose errors */}
    }
  }

  async #execute(id:string,args:unknown,signal:AbortSignal|undefined,onDispatch:()=>void):Promise<Json>{
    this.#policy.assertDiscoverable(id);
    if(signal?.aborted)throw new GatewayError("TIMEOUT","Tool call canceled");
    const tool = this.getToolSchema(id);
    const adapter = this.#adapters.get(tool.server);
    if (!adapter) throw new GatewayError("NOT_AVAILABLE", "Tool not available");
    const invalid = new GatewayError("INVALID_ARGUMENTS", "Arguments do not match tool input schema or exceed limits");
    const snapshot = jsonSnapshot(args, MAX_INPUT_BYTES, invalid);
    if (snapshot === null || Array.isArray(snapshot) || typeof snapshot !== "object") throw invalid;
    let valid = false;
    try { valid = this.#validate(tool.inputSchema, snapshot) === true; } catch { /* fail closed */ }
    if (!valid) throw invalid;
    return this.#dispatch(signal, cancel=>adapter.call(tool.name,snapshot as JsonObject,cancel,tool),onDispatch,()=>{
      if(this.#approval) this.#approval.authorize(this.#profile,id,this.#policy.effect(id)!,tool.inputSchema,snapshot as JsonObject);
      else this.#policy.assertCallable(id);
    });
  }

  /** ProfileContent has already checked the exact grant and declared arguments. */
  async read<T>(kind:"resource"|"prompt",signal:AbortSignal,work:(signal:AbortSignal)=>Promise<T>):Promise<T>{
    const start=this.#clock();
    let outcome="ok",dispatched=false;
    try {
      return await this.#dispatch(signal,async cancel=>new McpWireResult(await work(cancel)),()=>{dispatched=true;}) as T;
    } catch(error) {
      outcome=error instanceof GatewayError?error.code:"UPSTREAM_ERROR";
      throw error;
    } finally {
      try{this.#audit?.({profile:this.#profile,toolId:"["+kind+"]",outcome,durationMs:Math.max(0,this.#clock()-start),dispatched});}catch{/* redact */ }
    }
  }

  async #dispatch(signal:AbortSignal|undefined,work:(signal:AbortSignal)=>Promise<Json|McpWireResult>,onDispatch:()=>void,authorize?:()=>void):Promise<Json>{
    if(signal?.aborted)throw new GatewayError("TIMEOUT","Call canceled");
    const now=this.#clock();
    if(!this.#quota.available(now))throw new GatewayError("RATE_LIMIT","Profile call quota exhausted");
    if (this.#active >= this.#maxConcurrent) throw new GatewayError("BUSY", "Too many active calls");
    // Refuse before consuming an approval or quota while the audit backlog is volatile.
    if(this.#canDispatch?.()===false)throw new GatewayError("BUSY","History storage temporarily unavailable");
    // A grant's effect is administrator-defined, never accepted from upstream tool annotations.
    authorize?.();
    if(!this.#quota.record(now))throw new GatewayError("RATE_LIMIT","Profile call quota exhausted");

    // Keep timed-out calls counted until the adapter actually settles. Never retry automatically.
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    this.#active++;
    const operation = Promise.resolve().then(() => {
      if(controller.signal.aborted)throw new GatewayError("TIMEOUT","Tool call canceled");
      onDispatch();
      return work(controller.signal);
    })
      .then((result) => result instanceof McpWireResult ? result.decode() : jsonSnapshot(result, MAX_OUTPUT_BYTES,
        new GatewayError("OUTPUT_TOO_LARGE", "Tool result exceeds limits or is not JSON")),
        () => { throw new GatewayError("UPSTREAM_ERROR", "Tool call failed"); })
      .finally(() => { this.#active--; });
    let cancel: (()=>void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
      cancel=()=>{reject(new GatewayError("TIMEOUT","Tool call canceled"));controller.abort();};
      signal?.addEventListener("abort",cancel,{once:true});
      if(signal?.aborted)cancel();
      timeout = setTimeout(() => {
        reject(new GatewayError("TIMEOUT", "Tool call timed out; cancellation requested"));
        controller.abort();
      }, this.#timeoutMs);
    });
    try { return await Promise.race([operation, deadline]); }
    finally { clearTimeout(timeout);if(cancel)signal?.removeEventListener("abort",cancel); }
  }
}
