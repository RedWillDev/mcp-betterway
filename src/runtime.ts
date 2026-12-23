import type { Config } from "./config.ts";
import { policyFor } from "./config.ts";
import { Gateway } from "./core/gateway.ts";
import { ToolRegistry } from "./core/registry.ts";
import { ApprovalQueue } from "./core/approvals.ts";
import { AuditLog } from "./core/audit.ts";
import { Upstreams } from "./mcp/upstream.ts";
import { createValidator } from "./mcp/validator.ts";
import { WebSearchRouter } from "./core/web-search.ts";
import { CodeModeService } from "./core/codemode.ts";

/** One connection pool, catalog and policy-bound Gateway per configured identity. */
export class Runtime {
  readonly config:Config;
  readonly approvals=new ApprovalQueue();
  readonly audit=new AuditLog();
  readonly upstreams:Upstreams;
  #registry:ToolRegistry;
  #gateways=new Map<string,Gateway>();
  #webSearch=new Map<string,WebSearchRouter>();
  #codeMode?:CodeModeService;
  #closed=false;
  constructor(config:Config,enableApprovals=false){
    this.config=config;this.#registry=new ToolRegistry(config.database);
    if(config.codeMode)this.#codeMode=new CodeModeService(config.codeMode,this.audit.record);
    this.upstreams=new Upstreams(config,this.#registry);
    const adapters=this.upstreams.adapters(), validate=createValidator();
    for(const [profile,p] of Object.entries(config.profiles)){
      const gateway=new Gateway({profile,registry:this.#registry,policy:policyFor(config,profile),adapters,validate,maxCalls:p.maxCalls,maxConcurrent:p.maxConcurrent,approvals:enableApprovals?this.approvals:undefined,audit:this.audit.record});
      this.#gateways.set(profile,gateway);
      if(config.webSearch)this.#webSearch.set(profile,new WebSearchRouter(gateway,config.webSearch));
    }
  }
  async start(){await this.upstreams.start();}
  gateway(profile:string):Gateway{const gateway=this.#gateways.get(profile);if(!gateway)throw new Error("Unknown profile");return gateway;}
  webSearch(profile:string):WebSearchRouter|undefined{return this.#webSearch.get(profile);}
  codeMode(profile:string){return this.#codeMode?.executor(profile,this.gateway(profile),this.webSearch(profile));}
  async close(){if(this.#closed)return;this.#closed=true;await this.#codeMode?.close();await this.upstreams.close();this.#registry.close();}
}
