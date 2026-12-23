import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { AccessPolicy } from "./core/policy.ts";
import { toolId } from "./core/registry.ts";
import type { Effect, ToolDefinition } from "./core/types.ts";

export type UpstreamConfig = { transport:"stdio"; command:string; args:string[]; envFrom:string[]; cwd?:string } |
  { transport:"http"; url:string; tokenEnv?:string };
export interface ToolRule { id:string; groups:string[]; tags:string[]; effect:Effect; direct:boolean }
export interface ProfileConfig { groups:string[]; deny:string[]; tokenEnv?:string; maxCalls:number; maxConcurrent:number }
export interface WebSearchProviderConfig {
  id: string;
  toolId: string;
  adapter: "exa" | "purili";
  estimatedCostMicrosUsd: number | null;
}
export interface WebSearchConfig { providers: WebSearchProviderConfig[]; allowFallback: boolean }
export interface CodeModeConfig { image: string; profiles: string[] }
export interface Config { servers:Record<string,UpstreamConfig>; tools:ToolRule[]; profiles:Record<string,ProfileConfig>;
  pollIntervalMs:number; database:string; http:{port:number;adminTokenEnv?:string}; webSearch?: WebSearchConfig; codeMode?: CodeModeConfig }

const ID=/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV=/^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
function rec(v:unknown,where:string):Record<string,unknown>{
  if(v===null||typeof v!=="object"||Array.isArray(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))throw new Error(`Invalid ${where}`);
  return v as Record<string,unknown>;
}
function keys(obj:Record<string,unknown>,allowed:string[],where:string){if(Object.keys(obj).some(k=>!allowed.includes(k)))throw new Error(`Unknown property in ${where}`);}
function str(v:unknown,name:string,max=256):string{if(typeof v!=="string"||!v.length||v.length>max||v.includes("\0"))throw new Error(`Invalid ${name}`);return v;}
function id(v:unknown,name:string):string{const s=str(v,name,64); if(!ID.test(s))throw new Error(`Invalid ${name}`);return s;}
function envName(v:unknown):string{const s=str(v,"environment variable",128);if(!ENV.test(s))throw new Error("Invalid environment variable name");return s;}
function arr<T>(v:unknown,parse:(x:unknown)=>T,max=256):T[]{if(!Array.isArray(v)||v.length>max)throw new Error("Invalid array");return v.map(parse);}
function int(v:unknown,min:number,max:number,name:string):number{if(typeof v!=="number"||!Number.isInteger(v)||v<min||v>max)throw new Error(`Invalid ${name}`);return v;}
function ruleId(v:unknown):string{const s=str(v,"tool id",193);const [server,name,...rest]=s.split(":");if(rest.length||!server||!name||toolId(server,name)!==s)throw new Error("Invalid tool id");return s;}

/** Strict, bounded parser for an operator-supplied local config; rejects unknown fields. */
export function parseConfig(value:unknown):Config{
  const raw=rec(value,"configuration");keys(raw,["servers","tools","profiles","pollIntervalMs","database","http","webSearch","codeMode"],"configuration");
  const servers:Record<string,UpstreamConfig>=Object.create(null);
  for(const [name,v] of Object.entries(rec(raw.servers,"servers"))){
    id(name,"server name");const s=rec(v,"server");
    if(s.transport==="stdio"){
      keys(s,["transport","command","args","envFrom","cwd"],"stdio server");
      servers[name]={transport:"stdio",command:str(s.command,"command",1024),args:arr(s.args??[],x=>str(x,"argument",4096),64),envFrom:arr(s.envFrom??[],envName,32),...(s.cwd===undefined?{}:{cwd:str(s.cwd,"cwd",1024)})};
    }else if(s.transport==="http"){
      keys(s,["transport","url","tokenEnv"],"HTTP server");
      const url=new URL(str(s.url,"server URL",2048));
      if(url.username||url.password||url.hash||!(url.protocol==="https:"||(url.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(url.hostname))))throw new Error("Upstream URL must use HTTPS or loopback HTTP without embedded credentials");
      servers[name]={transport:"http",url:url.toString(),...(s.tokenEnv===undefined?{}:{tokenEnv:envName(s.tokenEnv)})};
    }else throw new Error("Unsupported upstream transport");
  }
  if(Object.keys(servers).length>64)throw new Error("Too many servers");
  const tools=arr(raw.tools??[],v=>{
    const t=rec(v,"tool rule");keys(t,["id","groups","tags","effect","direct"],"tool rule");
    const key=ruleId(t.id);if(!servers[key.split(":")[0]])throw new Error("Tool rule refers to unknown server");
    if(t.effect!=="read"&&t.effect!=="write"&&t.effect!=="destructive")throw new Error("Invalid tool effect");
    if(t.direct!==undefined&&typeof t.direct!=="boolean")throw new Error("Invalid direct flag");
    return {id:key,groups:arr(t.groups,x=>id(x,"group"),32),tags:arr(t.tags??[],x=>str(x,"tag",64),32),effect:t.effect,direct:t.direct===true} as ToolRule;
  },10_000);
  if(new Set(tools.map(t=>t.id)).size!==tools.length)throw new Error("Duplicate tool rule");
  const profiles:Record<string,ProfileConfig>=Object.create(null);
  for(const [name,v] of Object.entries(rec(raw.profiles,"profiles"))){
    id(name,"profile name");const p=rec(v,"profile");keys(p,["groups","deny","tokenEnv","maxCalls","maxConcurrent"],"profile");
    profiles[name]={groups:arr(p.groups??[],x=>id(x,"group"),32),deny:arr(p.deny??[],ruleId,10_000),maxCalls:int(p.maxCalls??120,1,10000,"maxCalls"),maxConcurrent:int(p.maxConcurrent??8,1,64,"maxConcurrent"),...(p.tokenEnv===undefined?{}:{tokenEnv:envName(p.tokenEnv)})};
  }
  if(Object.keys(profiles).length>64)throw new Error("Too many profiles");
  const h=rec(raw.http??{},"http");keys(h,["port","adminTokenEnv"],"http");
  let webSearch: WebSearchConfig | undefined;
  if(raw.webSearch!==undefined){
    const search=rec(raw.webSearch,"webSearch");keys(search,["providers","allowFallback"],"webSearch");
    if(search.allowFallback!==undefined&&typeof search.allowFallback!=="boolean")throw new Error("Invalid web search fallback flag");
    const providers=arr(search.providers,v=>{
      const p=rec(v,"web search provider");keys(p,["id","toolId","adapter","estimatedCostMicrosUsd"],"web search provider");
      const providerId=id(p.id,"provider id");if(providerId==="auto")throw new Error("Reserved provider id");
      const target=ruleId(p.toolId);
      if(!tools.some(t=>t.id===target&&t.effect==="read"))throw new Error("Web search requires an explicit read tool rule");
      if(p.adapter!=="exa"&&p.adapter!=="purili")throw new Error("Unknown web search adapter");
      return {id:providerId,toolId:target,adapter:p.adapter,estimatedCostMicrosUsd:p.estimatedCostMicrosUsd==null?null:int(p.estimatedCostMicrosUsd,0,1_000_000_000,"estimated cost")} satisfies WebSearchProviderConfig;
    },8);
    if(!providers.length||new Set(providers.map(p=>p.id)).size!==providers.length||new Set(providers.map(p=>p.toolId)).size!==providers.length)throw new Error("Invalid or duplicate web search providers");
    webSearch={providers,allowFallback:search.allowFallback===true};
  }
  let codeMode: CodeModeConfig | undefined;
  if(raw.codeMode!==undefined){
    const c=rec(raw.codeMode,"codeMode");keys(c,["image","profiles"],"codeMode");
    const image=str(c.image,"sandbox image",71);
    if(!/^sha256:[a-f0-9]{64}$/.test(image))throw new Error("Code Mode requires a locally built immutable image ID");
    const enabled=arr(c.profiles,v=>id(v,"Code Mode profile"),64);
    if(!enabled.length||new Set(enabled).size!==enabled.length||enabled.some(p=>!profiles[p]))throw new Error("Invalid Code Mode profiles");
    codeMode={image,profiles:enabled};
  }
  return {servers,tools,profiles,pollIntervalMs:int(raw.pollIntervalMs??30_000,1000,300_000,"pollIntervalMs"),database:str(raw.database??":memory:","database",1024),http:{port:int(h.port??8765,1,65535,"port"),...(h.adminTokenEnv===undefined?{}:{adminTokenEnv:envName(h.adminTokenEnv)})},...(webSearch?{webSearch}:{}),...(codeMode?{codeMode}:{})};
}
export function loadConfig(path:string):Config{
  if(statSync(path).size>1024*1024)throw new Error("Configuration exceeds 1 MiB");
  return parseConfig(JSON.parse(readFileSync(path,"utf8")));
}
export function policyFor(config:Config,profile:string):AccessPolicy{
  const p=config.profiles[profile];if(!p)throw new Error("Unknown profile");
  return new AccessPolicy(config.tools.filter(t=>t.groups.some(g=>p.groups.includes(g))&&!p.deny.includes(t.id)).map(t=>({toolId:t.id,effect:t.effect,direct:t.direct})));
}
/** Unknown upstream tools remain indexed but cannot become visible absent a trusted rule. */
export function metadataFor(config:Config,server:string,tool:ToolDefinition):ToolDefinition{
  const r=config.tools.find(t=>t.id===toolId(server,tool.name));
  return {...tool,tags:r?.tags??[],groups:r?.groups??[]};
}

export class TokenAuth {
  #tokens:{principal:string;hash:Buffer}[]=[];
  constructor(config:Config,env:NodeJS.ProcessEnv=process.env){
    const bind=(principal:string,key:string|undefined)=>{
      if(!key)return;const secret=env[key];
      if(!secret||secret.length<24||secret.length>1024||/\s/.test(secret))throw new Error(`Missing or invalid token environment variable: ${key}`);
      const hash=createHash("sha256").update(secret).digest();
      if(this.#tokens.some(t=>timingSafeEqual(t.hash,hash)))throw new Error("Tokens must be unique per principal");
      this.#tokens.push({principal,hash});
    };
    for(const [profile,p] of Object.entries(config.profiles))bind(`profile:${profile}`,p.tokenEnv);
    bind("admin",config.http.adminTokenEnv);
  }
  authenticate(header:string|undefined):string|undefined{
    if(!header||header.length>1100||!/^Bearer [^\s]+$/i.test(header))return undefined;
    const hash=createHash("sha256").update(header.slice(7)).digest();
    let principal:string|undefined;
    for(const entry of this.#tokens)if(timingSafeEqual(entry.hash,hash))principal=entry.principal;
    return principal;
  }
}
