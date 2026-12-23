import type { Config } from "./config.ts";
import { policyFor } from "./config.ts";
import { Gateway } from "./core/gateway.ts";
import { ToolRegistry } from "./core/registry.ts";
import { ApprovalQueue } from "./core/approvals.ts";
import { AuditLog } from "./core/audit.ts";
import { Upstreams } from "./mcp/upstream.ts";
import { createValidator } from "./mcp/validator.ts";

/** One connection pool, catalog and policy-bound Gateway per configured identity. */
export class Runtime {
  readonly config:Config;
  readonly approvals=new ApprovalQueue();
  readonly audit=new AuditLog();
  readonly upstreams:Upstreams;
  #registry:ToolRegistry;
  #gateways=new Map<string,Gateway>();
  #closed=false;
  constructor(config:Config,enableApprovals=false){
    this.config=config;this.#registry=new ToolRegistry(config.database);
    this.upstreams=new Upstreams(config,this.#registry);
    const adapters=this.upstreams.adapters(), validate=createValidator();
    for(const [profile,p] of Object.entries(config.profiles))this.#gateways.set(profile,new Gateway({profile,registry:this.#registry,policy:policyFor(config,profile),adapters,validate,maxCalls:p.maxCalls,maxConcurrent:p.maxConcurrent,approvals:enableApprovals?this.approvals:undefined,audit:this.audit.record}));
  }
  async start(){await this.upstreams.start();}
  gateway(profile:string):Gateway{const gateway=this.#gateways.get(profile);if(!gateway)throw new Error("Unknown profile");return gateway;}
  async close(){if(this.#closed)return;this.#closed=true;await this.upstreams.close();this.#registry.close();}
}
