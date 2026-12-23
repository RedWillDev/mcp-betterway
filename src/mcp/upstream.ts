import { Client,StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { Config,UpstreamConfig } from "../config.ts";
import { metadataFor } from "../config.ts";
import type { Json,JsonObject,ToolAdapter,ToolDefinition } from "../core/types.ts";
import type { ToolRegistry } from "../core/registry.ts";
import type { IncidentLog, IncidentReason } from "../core/observability.ts";

interface State { config:UpstreamConfig;client?:Client;pending?:Promise<void>;failures:number;nextRetry:number;state:"offline"|"ready";tools:number;lastRefresh:number|null;expired?:boolean;expiryTimer?:ReturnType<typeof setTimeout> }
const TIMEOUT=10_000;
function secret(name:string):string{const value=process.env[name];if(!value)throw new Error("Required upstream credential is missing");return value;}

function transport(config:UpstreamConfig){
  if(config.transport==="stdio"){
    const env=Object.fromEntries(config.envFrom.map(name=>[name,secret(name)]));
    return new StdioClientTransport({command:config.command,args:config.args,cwd:config.cwd,env,stderr:"ignore",maxBufferSize:4*1024*1024});
  }
  const headers:Record<string,string>=config.tokenEnv?{Authorization:`Bearer ${secret(config.tokenEnv)}`}:{ };
  return new StreamableHTTPClientTransport(new URL(config.url),{requestInit:{headers,redirect:"error"}});
}

/** Manages MCP sessions, paginated lists, notifications and bounded retry polling. */
export class Upstreams{
  #config:Config;#registry:ToolRegistry;#states=new Map<string,State>();#timer?:ReturnType<typeof setInterval>;#closed=false;#incidents?:IncidentLog;
  constructor(config:Config,registry:ToolRegistry,incidents?:IncidentLog){
    this.#config=config;this.#registry=registry;
    this.#incidents=incidents;
    for(const [name,server] of Object.entries(config.servers)){
      // Stale tools from a previous process must never be exposed before negotiation.
      registry.replaceServer(name,[]);
      this.#states.set(name,{config:server,failures:0,nextRetry:0,state:"offline",tools:0,lastRefresh:null});
    }
  }
  adapters():Map<string,ToolAdapter>{return new Map([...this.#states.keys()].map(server=>[server,{call:(name,args,signal)=>this.#call(server,name,args,signal)}]));}
  async start(){for(const [name,state] of this.#states)this.#scheduleExpiry(name,state);await Promise.all([...this.#states.keys()].map(name=>this.refresh(name)));this.#timer=setInterval(()=>{void Promise.all([...this.#states.keys()].map(name=>this.refresh(name)));},this.#config.pollIntervalMs);this.#timer.unref();}
  health(){return [...this.#states].map(([server,s])=>({server,state:s.state,tools:s.tools,lastRefresh:s.lastRefresh,failures:s.failures}));}
  #offline(name:string,s:State,reason:IncidentReason){if(s.state!=="offline"||s.tools)this.#registry.replaceServer(name,[]);s.state="offline";s.tools=0;this.#incidents?.offline(name,reason);}
  async #expire(name:string,s:State){
    if(s.expired)return;
    s.expired=true;const client=s.client;s.client=undefined;this.#offline(name,s,"credentials_expired");await client?.close().catch(()=>{});
  }
  #expired(s:State){return s.config.credentialsExpireAt!==undefined&&Date.now()>=s.config.credentialsExpireAt;}
  #scheduleExpiry(name:string,s:State){
    if(this.#closed||s.expired||s.config.credentialsExpireAt===undefined)return;
    const remaining=s.config.credentialsExpireAt-Date.now();
    if(remaining<=0){void this.#expire(name,s);return;}
    s.expiryTimer=setTimeout(()=>this.#scheduleExpiry(name,s),Math.min(remaining,2_147_483_647));s.expiryTimer.unref();
  }
  async refresh(name:string):Promise<void>{
    const s=this.#states.get(name);if(!s||this.#closed)return;
    if(this.#expired(s)){await this.#expire(name,s);return;}
    if(Date.now()<s.nextRetry)return;
    if(s.pending){await s.pending;return;}
    s.pending=this.#refresh(name,s).finally(()=>{s.pending=undefined;});await s.pending;
  }
  async #refresh(name:string,s:State){
    try{
      if(!s.client){
        const client=new Client({name:"mcp-betterway",version:"0.1.0"},{listMaxPages:64});
        s.client=client;
        client.onclose=()=>{if(s.client!==client)return;s.client=undefined;if(!this.#closed)this.#offline(name,s,"connection_closed");};
        client.setNotificationHandler("notifications/tools/list_changed",()=>{void this.refresh(name);});
        await client.connect(transport(s.config),{timeout:TIMEOUT});
      }
      const client=s.client;
      const {tools}=await client.listTools(undefined,{timeout:TIMEOUT,cacheMode:"bypass"});
      if(this.#closed||s.client!==client)return;
      if(this.#expired(s)){await this.#expire(name,s);return;}
      const definitions=tools.map(t=>metadataFor(this.#config,name,JSON.parse(JSON.stringify({name:t.name,description:t.description,inputSchema:t.inputSchema,outputSchema:t.outputSchema})) as ToolDefinition));
      this.#registry.replaceServer(name,definitions);
      s.tools=definitions.length;s.state="ready";s.lastRefresh=Date.now();s.failures=0;s.nextRetry=0;
      this.#incidents?.ready(name);
    }catch{
      if(s.expired||this.#closed)return;
      const client=s.client;s.client=undefined;s.failures++;
      s.nextRetry=Date.now()+Math.min(60_000,1000*2**Math.min(6,s.failures));
      this.#offline(name,s,"refresh_failed");await client?.close().catch(()=>{});
    }
  }
  async #call(server:string,name:string,args:JsonObject,signal:AbortSignal):Promise<Json>{
    const s=this.#states.get(server);if(s&&this.#expired(s)){await this.#expire(server,s);throw new Error("Upstream credentials expired");}
    if(!s?.client||s.state!=="ready")throw new Error("Upstream unavailable");
    const result=await s.client.callTool({name,arguments:args},{signal,timeout:TIMEOUT});
    // Drop protocol metadata rather than making it model-visible. Preserve result content and isError.
    const content=result.content.map(item=>{
      const copy={...item};
      delete copy._meta;
      return copy;
    });
    return JSON.parse(JSON.stringify({content,structuredContent:result.structuredContent,isError:result.isError})) as Json;
  }
  async close(){this.#closed=true;clearInterval(this.#timer);for(const s of this.#states.values())clearTimeout(s.expiryTimer);await Promise.all([...this.#states.values()].map(s=>s.pending));await Promise.all([...this.#states.values()].map(s=>s.client?.close().catch(()=>{})));}
}
