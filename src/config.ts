import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname,resolve } from "node:path";
import { AccessPolicy } from "./core/policy.ts";
import { toolId } from "./core/registry.ts";
import type { Effect, ToolDefinition } from "./core/types.ts";

export type OAuthConfig = {issuer:string;clientId:string;scope:string} & (
  {flow:"client_credentials";clientSecretEnv:string} |
  {flow:"authorization_code";keyEnv:string;redirectPort:number});
export type UpstreamConfig = ({ transport:"stdio"; command:string; args:string[]; envFrom:string[]; cwd?:string } |
  { transport:"http"; url:string; tokenEnv?:string; oauth?:OAuthConfig }) & { credentialsExpireAt?:number };
export interface ToolRule { id:string; groups:string[]; tags:string[]; effect:Effect; direct:boolean }
export interface ProfileConfig { groups:string[]; deny:string[]; tokenEnv?:string; tokenExpiresAt?:number; maxCalls:number; maxConcurrent:number }
export interface WebSearchProviderConfig {
  id: string;
  toolId: string;
  adapter: "exa" | "purili";
  estimatedCostMicrosUsd: number | null;
}
export interface WebSearchConfig { providers: WebSearchProviderConfig[]; allowFallback: boolean }
export interface CodeModeConfig { image: string; profiles: string[] }
export interface ContentRule { server:string; key:string; profiles:string[] }
export interface TelemetryConfig { prometheus:boolean; otlpEndpoint?:string }
export interface AdministrationConfig { retentionMs:number; maxEvents:number; maxIncidents:number; approvalTtlMs:number; historyFile?:string }
export const defaultAdministration:AdministrationConfig={retentionMs:86_400_000,maxEvents:1000,maxIncidents:256,approvalTtlMs:120_000};
export interface Config { servers:Record<string,UpstreamConfig>; tools:ToolRule[]; profiles:Record<string,ProfileConfig>;
  resources?:ContentRule[]; prompts?:ContentRule[]; telemetry?:TelemetryConfig;
  pollIntervalMs:number; database:string; http:{port:number;adminTokenEnv?:string;adminTokenExpiresAt?:number}; webSearch?: WebSearchConfig; codeMode?: CodeModeConfig; administration?:AdministrationConfig }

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
function expiry(value:unknown,configured:boolean):number|undefined{if(value===undefined)return; if(!configured)throw new Error("Credential expiration requires a configured credential");return int(value,1,8_640_000_000_000_000,"credential expiration");}
function ruleId(v:unknown):string{const s=str(v,"tool id",193);const [server,name,...rest]=s.split(":");if(rest.length||!server||!name||toolId(server,name)!==s)throw new Error("Invalid tool id");return s;}

function parseOAuth(value:unknown):OAuthConfig{
  const o=rec(value,"OAuth");
  const issuer=new URL(str(o.issuer,"OAuth issuer",2048));
  if(issuer.username||issuer.password||issuer.search||issuer.hash||
    !(issuer.protocol==="https:"||(issuer.protocol==="http:"&&["127.0.0.1","[::1]","localhost"].includes(issuer.hostname))))throw new Error("Invalid OAuth issuer");
  const clientId=str(o.clientId,"OAuth client ID",256),scope=str(o.scope,"OAuth scope",512);
  if(!/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(scope)||/[\s\p{Cc}]/u.test(clientId))throw new Error("Invalid OAuth client or scope");
  const base={issuer:issuer.href.replace(/\/$/,""),clientId,scope};
  if(o.flow==="client_credentials"){
    keys(o,["issuer","clientId","scope","flow","clientSecretEnv"],"OAuth");
    return {...base,flow:o.flow,clientSecretEnv:envName(o.clientSecretEnv)};
  }
  if(o.flow==="authorization_code"){
    keys(o,["issuer","clientId","scope","flow","keyEnv","redirectPort"],"OAuth");
    return {...base,flow:o.flow,keyEnv:envName(o.keyEnv),redirectPort:int(o.redirectPort,1024,65535,"redirect port")};
  }
  throw new Error("Unsupported OAuth flow");
}

/** Strict, bounded parser for an operator-supplied local config; rejects unknown fields. */
export function parseConfig(value:unknown):Config{
  const raw=rec(value,"configuration");keys(raw,["servers","tools","profiles","pollIntervalMs","database","http","webSearch","codeMode","administration","resources","prompts","telemetry"],"configuration");
  const servers:Record<string,UpstreamConfig>=Object.create(null);
  for(const [name,v] of Object.entries(rec(raw.servers,"servers"))){
    id(name,"server name");const s=rec(v,"server");
    if(s.transport==="stdio"){
      keys(s,["transport","command","args","envFrom","cwd","credentialsExpireAt"],"stdio server");
      servers[name]={transport:"stdio",command:str(s.command,"command",1024),args:arr(s.args??[],x=>str(x,"argument",4096),64),envFrom:arr(s.envFrom??[],envName,32),...(s.cwd===undefined?{}:{cwd:str(s.cwd,"cwd",1024)})};
    }else if(s.transport==="http"){
      keys(s,["transport","url","tokenEnv","credentialsExpireAt","oauth"],"HTTP server");
      const url=new URL(str(s.url,"server URL",2048));
      if(url.username||url.password||url.hash||!(url.protocol==="https:"||(url.protocol==="http:"&&["localhost","127.0.0.1","[::1]"].includes(url.hostname))))throw new Error("Upstream URL must use HTTPS or loopback HTTP without embedded credentials");
      if(s.oauth!==undefined&&(s.tokenEnv!==undefined||url.search||url.href.includes("?")))throw new Error("Conflicting OAuth configuration");
      servers[name]={transport:"http",url:url.toString(),...(s.tokenEnv===undefined?{}:{tokenEnv:envName(s.tokenEnv)}),...(s.oauth===undefined?{}:{oauth:parseOAuth(s.oauth)})};
    }else throw new Error("Unsupported upstream transport");
    const server=servers[name];const expires=expiry(s.credentialsExpireAt,server.transport==="stdio"?server.envFrom.length>0:!!(server.tokenEnv||server.oauth));
    if(expires!==undefined)server.credentialsExpireAt=expires;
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
    id(name,"profile name");const p=rec(v,"profile");keys(p,["groups","deny","tokenEnv","tokenExpiresAt","maxCalls","maxConcurrent"],"profile");
    profiles[name]={groups:arr(p.groups??[],x=>id(x,"group"),32),deny:arr(p.deny??[],ruleId,10_000),maxCalls:int(p.maxCalls??120,1,10000,"maxCalls"),maxConcurrent:int(p.maxConcurrent??8,1,64,"maxConcurrent"),...(p.tokenEnv===undefined?{}:{tokenEnv:envName(p.tokenEnv)})};
    const expires=expiry(p.tokenExpiresAt,!!profiles[name].tokenEnv);if(expires!==undefined)profiles[name].tokenExpiresAt=expires;
  }
  if(Object.keys(profiles).length>64)throw new Error("Too many profiles");
  const h=rec(raw.http??{},"http");keys(h,["port","adminTokenEnv","adminTokenExpiresAt"],"http");
  const adminExpiry=expiry(h.adminTokenExpiresAt,h.adminTokenEnv!==undefined);
  function content(kind:"resources"|"prompts") {
    const field=kind==="resources"?"uri":"name";
    const seen=new Set<string>();
    return arr(raw[kind]??[],value=>{
      const rule=rec(value,kind);keys(rule,["server",field,"profiles"],kind);
      const server=id(rule.server,"server"), key=str(rule[field],field,2048);
      if(!servers[server]||seen.has(server+"\0"+key))throw new Error("Unknown server or duplicate content rule");
      if(kind==="prompts")toolId(server,key);
      else if(!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(key)||/[\s\p{Cc}]/u.test(key))throw new Error("Invalid resource URI");
      seen.add(server+"\0"+key);
      const allowed=arr(rule.profiles,v=>id(v,"profile"),64);
      if(!allowed.length||new Set(allowed).size!==allowed.length||allowed.some(p=>!profiles[p]))throw new Error("Invalid content profiles");
      return {server,key,profiles:allowed};
    },1000);
  }
  let telemetry:TelemetryConfig|undefined;
  if(raw.telemetry!==undefined){
    const t=rec(raw.telemetry,"telemetry");keys(t,["prometheus","otlpEndpoint"],"telemetry");
    if(t.prometheus!==undefined&&typeof t.prometheus!=="boolean")throw new Error("Invalid Prometheus flag");
    if(t.prometheus&&!h.adminTokenEnv)throw new Error("Prometheus requires an administrator token");
    telemetry={prometheus:t.prometheus===true};
    if(t.otlpEndpoint!==undefined){
      const url=new URL(str(t.otlpEndpoint,"OTLP endpoint",2048));
      if(url.username||url.password||url.search||url.hash||url.pathname!=="/v1/traces"||
        !(url.protocol==="https:"||(url.protocol==="http:"&&["127.0.0.1","[::1]","localhost"].includes(url.hostname))))throw new Error("Invalid OTLP endpoint");
      telemetry.otlpEndpoint=url.href;
    }
  }
  const a=rec(raw.administration??{},"administration");keys(a,["retentionMs","maxEvents","maxIncidents","approvalTtlMs","historyFile"],"administration");
  const database=str(raw.database??":memory:","database",1024);
  if(a.historyFile===":memory:")throw new Error("History requires a file");
  if(database===":memory:"&&Object.values(servers).some(s=>s.transport==="http"&&s.oauth?.flow==="authorization_code"))throw new Error("OAuth login requires a persistent database");
  const administration={retentionMs:int(a.retentionMs??defaultAdministration.retentionMs,1000,30*86_400_000,"retentionMs"),maxEvents:int(a.maxEvents??defaultAdministration.maxEvents,1,10_000,"maxEvents"),maxIncidents:int(a.maxIncidents??defaultAdministration.maxIncidents,1,1000,"maxIncidents"),approvalTtlMs:int(a.approvalTtlMs??defaultAdministration.approvalTtlMs,1000,600_000,"approvalTtlMs")};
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
  return {servers,tools,profiles,resources:content("resources"),prompts:content("prompts"),...(telemetry?{telemetry}:{}),pollIntervalMs:int(raw.pollIntervalMs??30_000,1000,300_000,"pollIntervalMs"),database,http:{port:int(h.port??8765,1,65535,"port"),...(h.adminTokenEnv===undefined?{}:{adminTokenEnv:envName(h.adminTokenEnv)}),...(adminExpiry===undefined?{}:{adminTokenExpiresAt:adminExpiry})},...(webSearch?{webSearch}:{}),...(codeMode?{codeMode}:{}),administration:{...administration,...(a.historyFile===undefined?{}:{historyFile:str(a.historyFile,"history file",1024)})}};
}
export function loadConfig(path:string):Config{
  if(statSync(path).size>1024*1024)throw new Error("Configuration exceeds 1 MiB");
  const config=parseConfig(JSON.parse(readFileSync(path,"utf8")));
  // MCP clients may launch the same configuration from different project directories.
  const base=dirname(resolve(path));
  for(const server of Object.values(config.servers))if(server.transport==="stdio")server.cwd=resolve(base,server.cwd??".");
  if(config.database!==":memory:")config.database=resolve(base,config.database);
  if(config.administration?.historyFile)config.administration.historyFile=resolve(base,config.administration.historyFile);
  return config;
}
export function policyFor(config:Config,profile:string):AccessPolicy{
  const p=config.profiles[profile];if(!p)throw new Error("Unknown profile");
  return new AccessPolicy(config.tools.filter(t=>t.groups.some(g=>p.groups.includes(g))&&!p.deny.includes(t.id)).map(t=>({toolId:t.id,effect:t.effect,direct:t.direct})));
}
/** Unknown upstream tools remain indexed but cannot become visible absent a trusted rule. */
export function metadataFor(config:Config,server:string,tool:ToolDefinition,rules?:ReadonlyMap<string,ToolRule>):ToolDefinition{
  const id=toolId(server,tool.name),r=rules?rules.get(id):config.tools.find(t=>t.id===id);
  return {...tool,tags:r?.tags??[],groups:r?.groups??[]};
}

export class TokenAuth {
  #tokens:{principal:string;hash:Buffer;expiresAt?:number}[]=[];
  #clock:()=>number;
  constructor(config:Config,env:NodeJS.ProcessEnv=process.env,clock:()=>number=Date.now){
    this.#clock=clock;
    const bind=(principal:string,key:string|undefined,expiresAt?:number)=>{
      if(!key)return;const secret=env[key];
      if(!secret||secret.length<24||secret.length>1024||/\s/.test(secret))throw new Error(`Missing or invalid token environment variable: ${key}`);
      const hash=createHash("sha256").update(secret).digest();
      if(this.#tokens.some(t=>timingSafeEqual(t.hash,hash)))throw new Error("Tokens must be unique per principal");
      this.#tokens.push({principal,hash,expiresAt});
    };
    for(const [profile,p] of Object.entries(config.profiles))bind(`profile:${profile}`,p.tokenEnv,p.tokenExpiresAt);
    bind("admin",config.http.adminTokenEnv,config.http.adminTokenExpiresAt);
  }
  authenticate(header:string|undefined):string|undefined{
    if(!header||header.length>1100||!/^Bearer [^\s]+$/i.test(header))return undefined;
    const hash=createHash("sha256").update(header.slice(7)).digest();
    let principal:string|undefined;
    for(const entry of this.#tokens)if(timingSafeEqual(entry.hash,hash)&&(entry.expiresAt===undefined||entry.expiresAt>this.#clock()))principal=entry.principal;
    return principal;
  }
}
